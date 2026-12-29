import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { AgentJournalApprovalItem } from '#shared/agent-session/journal/agent-session-journal-types'
import { CONNECTOR_PROMPT_LIMITS } from '#shared/connectors/connector-cloud-contract'
import type { ExternalConversationLink } from '#shared/connectors/external-conversation-link'
import { acpPermissionPresentation } from '../acp/requests/acp-timeline-requests'
import { AcpTimelineTranslator } from '../acp/timeline/acp-timeline-translator'
import codexApprovals from '../codex/__fixtures__/codex-command-approval-frames.json'
import claudeFrames from '../claude/__fixtures__/claude-subagent-permission-frames.json'
import { claudeApprovalItem } from '../claude/structured/journal/claude-structured-prompt-items'
import { codexApprovalItem } from '../codex/structured/prompts/codex-structured-prompt-items'
import { toConnectorEvent } from '../connector-cloud/connector-event-wire'
import { connectorSnapshot } from '../connector-cloud/connector-snapshot'
import { AnsweredPrompts } from './external-conversation-answered-prompts'
import { chatPaneKey, type ChatNews, type ConversationChat } from './external-conversation-chat'
import { answerChatPrompt, pendingChatPrompt } from './external-conversation-chat-prompts'
import { approvalOptionId, connectorWireId } from './external-conversation-wire-id'

const custom = vi.hoisted(() => ({ enabled: true }))
vi.mock('../connector-cloud/custom-connector-server', () => ({
  customConnectorServer: () => (custom.enabled ? {} : null)
}))

const link: ExternalConversationLink = {
  source: 'slack',
  externalId: 'T1:C1:1',
  sessionId: 'session-1',
  agent: 'claude',
  paneKey: 'pane:1',
  createdAt: 1
}
const conversation = { source: 'slack', externalId: link.externalId } as const
const pane = { conversation, worktreeId: 'wt', paneKey: link.paneKey }

const capturedClaude = claudeFrames.scenarios['fg-allow'].find(
  ({ frame }) => frame.request?.subtype === 'can_use_tool'
)!.frame.request!

function claudeBody(description?: string, patch: Record<string, unknown> = {}) {
  return claudeApprovalItem({
    requestId: 'req-1',
    promptKey: 'req-1',
    toolUseId: 'tool-1',
    toolName: capturedClaude.tool_name!,
    displayName: 'Bash',
    description,
    input: { ...capturedClaude.input, ...patch },
    kind: 'approval',
    suggestions: [],
    questionIds: [],
    settle: () => undefined
  })
}

function approvalChat(body: AgentJournalApprovalItem, revision = 3) {
  const item = { itemId: 'prompt-1', revision, body }
  const respondToPrompt = vi.fn(async () => ({ ok: true }))
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only prompt reads and the final provider response are stubbed.
  const chat = {
    deps: { store: { getConversation: () => ({ currentFence: 1 }) } },
    currentWork: async () => ({ actionablePrompts: () => [item] }),
    publishedWork: () => ({ actionablePrompts: [item] }),
    mutations: { respondToPrompt }
  } as unknown as ConversationChat
  return { chat, item, respondToPrompt }
}

function approval(body: AgentJournalApprovalItem, revision = 3) {
  const { chat } = approvalChat(body, revision)
  const prompt = pendingChatPrompt(chat, link)
  if (prompt?.kind !== 'approval') {
    throw new Error('expected a pending approval')
  }
  return prompt
}

function openCodePermission(file: string, withAnnouncement = false) {
  const fixture = new URL(`../acp/fixtures/${file}.jsonl`, import.meta.url)
  const frames = readFileSync(fixture, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line).message)
  const permissionIndex = frames.findIndex(
    (message) => message.method === 'session/request_permission'
  )
  const request = frames[permissionIndex]
  const translator = new AcpTimelineTranslator({ sessionId: request.params.sessionId })
  translator.openPrompt('prompt-1', 1)
  for (const frame of withAnnouncement ? frames.slice(0, permissionIndex) : []) {
    if (frame.method === 'session/update') {
      translator.notification(frame.method, frame.params, 2)
    }
  }
  const body = withAnnouncement
    ? translator.request(request.method, request.params, request.id).presentation?.body
    : acpPermissionPresentation(request.params).body
  if (body?.kind !== 'approval') {
    throw new Error('expected an ACP approval')
  }
  return body
}

// Real frames: Codex app-server 0.180.0 with Orca's initialize, a scripted model and no network.
const { method: codexMethod, frames: codexFrames } = codexApprovals

function codexApproval(params: Record<string, unknown>, method = codexMethod) {
  return approval(codexApprovalItem({ method, params, detail: null }))
}

describe('self-hosted Slack approval commands', () => {
  const token = 'xoxe.xoxb-123456789012345678901234'
  it.each([
    ['command', { ...claudeBody(undefined, { command: `printf '%s' '${token}'` }) }],
    ['folder', { ...claudeBody(), executionCwd: `/srv/${token}` }]
  ])('names an approval with a credential in its %s but keeps it in Orca', async (_part, body) => {
    const { chat, item } = approvalChat(body)
    const prompt = approval(body)
    expect(prompt.tool).toBe('Bash')
    expect(prompt).not.toHaveProperty('command')
    expect(prompt).not.toHaveProperty('cwd')
    expect(JSON.stringify(prompt)).not.toContain(token)
    await expect(
      answerChatPrompt(chat, link, {
        promptId: item.itemId,
        optionId: approvalOptionId(item, body, body.options[0]!),
        signal: new AbortController().signal
      })
    ).resolves.toEqual({ outcome: 'refused', reason: 'option_not_offered' })
  })

  it('uses the captured Claude request even when its command is in the description or beside a different code block', () => {
    const inline = approval(claudeBody('Create empty probe file. Run touch c9-probe-fg.txt.'))
    expect(inline.summary).toBe('Create empty probe file. Run touch c9-probe-fg.txt.')
    expect(inline.command).toBe('touch c9-probe-fg.txt')
    expect(inline.tool).toBe('Bash')
    const fenced = approval(claudeBody('Example only:\n\n```\necho different\n```'))
    expect(fenced.summary).toContain('echo different')
    expect(fenced.command).toBe('touch c9-probe-fg.txt')
    expect(fenced.options.map((option) => option.intent)).toEqual([
      'allow_once',
      'allow_always',
      'reject_once'
    ])
    expect(approval(claudeBody(undefined, { command: '  touch c9-probe-fg.txt\n' })).command).toBe(
      '  touch c9-probe-fg.txt\n'
    )
  })

  it('omits a command when it exceeds intact journal detail, has extra arguments, or needs a person', () => {
    expect(approval(claudeBody(undefined, { command: 'x'.repeat(4100) }))).not.toHaveProperty(
      'command'
    )
    expect(approval(claudeBody(undefined, { dangerouslyDisableSandbox: true }))).not.toHaveProperty(
      'command'
    )
    expect(approval({ ...claudeBody(), personOnly: true })).not.toHaveProperty('command')
  })

  it('uses only the structured command from captured OpenCode permission frames', () => {
    const v1 = openCodePermission('opencode-v1-tool')
    expect(v1.title).toBe('printf "TOOL-OK\\n"')
    expect(v1.detail).toBeNull()
    expect(approval(v1).command).toBe('printf "TOOL-OK\\n"')
    expect(approval(openCodePermission('opencode-v1-tool', true))).not.toHaveProperty('command')
    expect(approval(openCodePermission('opencode-v2-reopen'))).not.toHaveProperty('command')
    expect(approval(openCodePermission('opencode-v1-deny'))).not.toHaveProperty('command')
  })

  it('sends the command and folder of a real Codex request', () => {
    const plain = codexApproval(codexFrames.untrusted)
    expect(plain).toMatchObject({
      tool: 'Run a command? May run outside the sandbox.',
      command: "/bin/bash -lc 'touch a'",
      cwd: '/tmp/work'
    })
    expect(plain.options.map(({ id: _id, ...option }) => option)).toEqual([
      { label: 'Allow', intent: 'allow_once', own: 'allow' },
      { label: 'Stop', own: 'stop' }
    ])
    const elsewhere = codexApproval(codexFrames.escalatedInFolder)
    expect(elsewhere).toMatchObject({ command: "/bin/bash -lc 'rm -rf build'", cwd: '/tmp' })
    expect(elsewhere.summary).toBe("Why: Clean the build.\n\n/bin/bash -lc 'rm -rf build'")
    const { cwd: _cwd, ...folderless } = codexFrames.untrusted
    expect(codexApproval(folderless)).toMatchObject({ command: "/bin/bash -lc 'touch a'" })
    expect(codexApproval(folderless)).not.toHaveProperty('cwd')
  })

  it('withholds the command and folder of a Codex request for more than running it here', () => {
    const { additionalPermissions, sandboxRetry, untrusted } = codexFrames
    const withheld = (params: Record<string, unknown>, method?: string) => {
      const prompt = codexApproval(params, method)
      expect(prompt).not.toHaveProperty('command')
      expect(prompt).not.toHaveProperty('cwd')
      expect(prompt.tool).not.toContain('sandbox')
      return prompt
    }
    withheld(additionalPermissions)
    expect(withheld(sandboxRetry).summary).toContain('Why: command failed; retry without sandbox?')
    for (const more of [
      { kind: 'writeStdin' },
      { kind: 'humanCommand' },
      { environmentId: 'remote-1' },
      { networkApprovalContext: { host: 'example.test', protocol: 'https' } },
      { proposedNetworkPolicyAmendments: [{ host: 'example.test', action: 'allow' }] },
      { aFieldFromALaterCodex: null },
      { command: ['sh', '-c', 'pwd'] },
      { cwd: `/${'d'.repeat(200_000)}` },
      { cwd: 7 }
    ]) {
      withheld({ ...untrusted, ...more })
    }
    withheld(untrusted, 'item/fileChange/requestApproval')
    // The schema lets every optional field be null.
    expect(
      codexApproval({
        ...untrusted,
        approvalId: null,
        environmentId: null,
        additionalPermissions: null,
        networkApprovalContext: null,
        proposedNetworkPolicyAmendments: null
      }).command
    ).toBe("/bin/bash -lc 'touch a'")
  })

  it('withholds the command when Codex lists its decisions without a plain accept', () => {
    const [accept, lasting, cancel] = codexFrames.untrusted.availableDecisions
    const listing = (availableDecisions: unknown) =>
      codexApproval({ ...codexFrames.untrusted, availableDecisions })
    for (const without of [[lasting, cancel], [lasting], [], 'accept']) {
      expect(listing(without)).not.toHaveProperty('command')
    }
    for (const withAccept of [[accept], null, undefined]) {
      expect(listing(withAccept)).toHaveProperty('command')
    }
    // Orca's own card keeps its fallback.
    expect(
      codexApprovalItem({
        method: codexMethod,
        params: { ...codexFrames.untrusted, availableDecisions: [lasting] },
        detail: null
      }).options.map(({ id }) => id)
    ).toEqual(['accept', 'acceptForSession', 'decline', 'cancel'])
  })

  it('leads the summary with why Claude asks, within the wire limit', () => {
    const blocked = {
      ...claudeBody('Create empty probe file', { command: 'cat ../secret' }),
      decisionReason: 'Path is outside the working directory',
      blockedPath: '/srv/secret'
    }
    expect(approval(blocked).summary).toBe(
      'Why: Path is outside the working directory\nPath: /srv/secret\n\nCreate empty probe file\n\n```\ncat ../secret\n```'
    )
    const long = approval({
      ...blocked,
      decisionReason: 'r'.repeat(5000),
      description: 'd'.repeat(5000)
    }).summary!
    expect(long).toContain('Path: /srv/secret\n')
    expect(long).toContain('cat ../secret')
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(1500)
  })

  it('names the blocked path on its own line when only the cut end of the text did', () => {
    const body = claudeBody('Create empty probe file', { command: 'cat ../secret' })
    const at = (text: string) => `${text} /work/archive`
    for (const cut of [
      { decisionReason: at('r'.repeat(5000)) },
      { description: at('d'.repeat(5000)) }
    ]) {
      const { summary } = approval({ ...body, ...cut, blockedPath: '/work/archive' })
      expect(summary).toContain('Path: /work/archive\n')
      expect(Buffer.byteLength(summary!)).toBeLessThanOrEqual(1500)
    }
    const whole = { decisionReason: at('Outside the workspace:'), blockedPath: '/work/archive' }
    expect(approval({ ...body, ...whole }).summary).not.toContain('Path:')
  })

  it('sends identical approval data in the live event and the snapshot, leaving ordinary cloud and local prompts unchanged', () => {
    const { chat } = approvalChat(claudeBody())
    const pending = pendingChatPrompt(chat, link)!
    const event = toConnectorEvent({ kind: 'prompt', ...pane, prompt: pending }, new Set())
    const { snapshot } = connectorSnapshot(
      {
        kind: 'snapshot',
        conversations: [
          {
            ...pane,
            agent: 'claude',
            working: true,
            prompt: pendingChatPrompt(chat, link),
            turnId: 1,
            activeAt: 1
          }
        ]
      },
      1
    )
    expect(event).toMatchObject({
      prompt: {
        command: 'touch c9-probe-fg.txt',
        options: [{ intent: 'allow_once' }, {}, {}]
      }
    })
    expect(snapshot.conversations[0]?.prompt).toEqual(event?.kind === 'prompt' && event.prompt)
    expect(
      event?.kind === 'prompt' && event.prompt.kind === 'approval' && event.prompt.options[0]
    ).not.toHaveProperty('own')

    const local = pendingChatPrompt(chat, { ...link, source: 'telegram' })
    expect(local).not.toHaveProperty('command')
    expect(local).toMatchObject({ options: [{ id: 'allow', label: 'Allow' }, {}, {}] })
    expect(local?.kind === 'approval' && local.options[0]).not.toHaveProperty('intent')
    custom.enabled = false
    try {
      const cloud = approval({ ...claudeBody(), decisionReason: 'Why', blockedPath: '/etc' })
      expect(cloud).not.toHaveProperty('command')
      expect(cloud.summary).toBe(
        '```\ntouch c9-probe-fg.txt\n{"description":"Create empty probe file"}\n```'
      )
      const codex = codexApproval(codexFrames.escalatedInFolder)
      expect(codex.summary).toBe("/bin/bash -lc 'rm -rf build'")
      expect(codex.tool).toBe('Run a command?')
      expect(codex).not.toHaveProperty('cwd')
      expect(cloud.options[0]).toEqual({ id: 'allow', label: 'Allow', own: 'allow' })
    } finally {
      custom.enabled = true
    }
  })

  it('republishes a shown approval when its command is withdrawn at the same item id', () => {
    const paneKey = chatPaneKey(link.sessionId!)
    const shown = approval(claudeBody())
    let pending = shown
    const news: ChatNews[] = []
    const prompts = new AnsweredPrompts({
      store: {
        getRepos: () => [],
        getWorktreeMeta: () => undefined,
        setWorktreeMeta: () => {},
        getAllWorktreeMeta: () => ({}),
        getFolderWorkspaces: () => [
          { id: 'folder-1', externalConversations: [{ ...link, paneKey }] }
        ]
      },
      readHookRow: () => null,
      pendingPrompt: () => pending,
      pendingPrompts: () => [{ itemId: shown.promptId, observedAt: 1 }],
      openAsyncQuestionId: () => null,
      resolvedPrompt: () => null,
      now: () => 1,
      emit: () => {},
      news: (entry) => news.push(entry)
    })
    prompts.saw({ kind: 'prompt', ...pane, paneKey, prompt: shown })
    prompts.refreshApproval(link.sessionId!)
    expect(news).toEqual([])

    pending = approval(claudeBody(undefined, { dangerouslyDisableSandbox: true }))
    expect(pending).not.toHaveProperty('command')
    prompts.refreshApproval(link.sessionId!)
    expect(news).toEqual([{ kind: 'prompt', sessionId: link.sessionId, promptId: shown.promptId }])
    prompts.saw({ kind: 'prompt', ...pane, paneKey, prompt: pending })
    prompts.refreshApproval(link.sessionId!)
    expect(news).toHaveLength(1)
  })

  it('accepts a long provider option only with a button issued for the current approval terms', async () => {
    const id = 'allow'.repeat(100)
    const body: AgentJournalApprovalItem = {
      ...claudeBody(),
      executionCommand: 'pwd',
      executionCwd: '/tmp/work',
      options: [{ id, label: 'Allow', intent: 'allow_once' }]
    }
    const { chat, respondToPrompt } = approvalChat(body, 4)
    const { id: optionId } = approval(body, 4).options[0]!
    const answer = { promptId: 'prompt-1', signal: new AbortController().signal }
    expect(optionId.length).toBeLessThanOrEqual(CONNECTOR_PROMPT_LIMITS.maxOpaqueIdLength)
    expect(connectorWireId(optionId)).toBe(optionId)
    for (const invalidId of [
      'x'.repeat(optionId.length),
      approval(body, 3).options[0]!.id,
      approval({ ...body, executionCommand: 'ls' }, 4).options[0]!.id,
      approval({ ...body, executionCwd: '/tmp/other' }, 4).options[0]!.id,
      approval({ ...body, options: [{ id, label: 'Reject', intent: 'reject_once' }] }, 4)
        .options[0]!.id
    ]) {
      expect(await answerChatPrompt(chat, link, { ...answer, optionId: invalidId })).toEqual({
        outcome: 'refused',
        reason: 'option_not_offered'
      })
    }
    expect(respondToPrompt).not.toHaveBeenCalled()
    expect(await answerChatPrompt(chat, link, { ...answer, optionId })).toEqual({
      outcome: 'accepted'
    })
    expect(respondToPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ optionId: id, expectedRevision: 4 })
    )
  })

  it('refuses a button from the previous Orca process and accepts the newly issued button', async () => {
    const body = claudeBody()
    const { chat, respondToPrompt } = approvalChat(body)
    const answer = { promptId: 'prompt-1', signal: new AbortController().signal }
    const optionId = approval(body).options[0]!.id
    vi.resetModules()
    const restarted = await import('./external-conversation-chat-prompts')
    expect(await restarted.answerChatPrompt(chat, link, { ...answer, optionId })).toEqual({
      outcome: 'refused',
      reason: 'option_not_offered'
    })
    expect(respondToPrompt).not.toHaveBeenCalled()
    const fresh = restarted.pendingChatPrompt(chat, link)
    if (fresh?.kind !== 'approval') {
      throw new Error('expected a pending approval')
    }
    expect(
      await restarted.answerChatPrompt(chat, link, { ...answer, optionId: fresh.options[0]!.id })
    ).toEqual({ outcome: 'accepted' })
  })

  it.each([
    ['accept', { outcome: 'accepted' }],
    ['decline', { outcome: 'accepted' }],
    ['cancel', { outcome: 'accepted' }],
    ['acceptForSession', { outcome: 'refused', reason: 'option_not_offered' }],
    ['always-deny', { outcome: 'refused', reason: 'option_not_offered' }]
  ])('enforces the self-hosted Slack answer policy for %s', async (optionId, expected) => {
    const body = codexApprovalItem({
      method: codexMethod,
      params: {
        ...codexFrames.untrusted,
        availableDecisions: ['accept', 'decline', 'cancel', 'acceptForSession']
      },
      detail: null
    })
    const withAlwaysDeny: AgentJournalApprovalItem = {
      ...body,
      options: [
        ...body.options,
        { id: 'always-deny', label: 'Always deny', intent: 'reject_always' }
      ]
    }
    const { chat, respondToPrompt } = approvalChat(withAlwaysDeny)
    const shown = approval(withAlwaysDeny)
    const offered = shown.options[withAlwaysDeny.options.findIndex(({ id }) => id === optionId)]!
    const answer = { promptId: 'prompt-1', signal: new AbortController().signal }
    expect(await answerChatPrompt(chat, link, { ...answer, optionId: offered.id })).toEqual(
      expected
    )
    if (expected.outcome === 'refused') {
      expect(respondToPrompt).not.toHaveBeenCalled()
    }
    custom.enabled = false
    try {
      expect(await answerChatPrompt(chat, link, { ...answer, optionId })).toEqual({
        outcome: 'accepted'
      })
    } finally {
      custom.enabled = true
    }
  })
})
