import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import type { AgentJournalApprovalItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import { acpPermissionPresentation } from '../acp/requests/acp-timeline-requests'
import { AcpTimelineTranslator } from '../acp/timeline/acp-timeline-translator'
import claudeFrames from '../claude/__fixtures__/claude-subagent-permission-frames.json'
import { claudeApprovalItem } from '../claude/structured/journal/claude-structured-prompt-items'
import { codexApprovalItem } from '../codex/structured/prompts/codex-structured-prompt-items'
import { toConnectorEvent } from '../connector-cloud/connector-event-wire'
import { connectorSnapshot } from '../connector-cloud/connector-snapshot'
import { AnsweredPrompts } from './external-conversation-answered-prompts'
import { chatPaneKey, type ChatNews, type ConversationChat } from './external-conversation-chat'
import { answerChatPrompt, pendingChatPrompt } from './external-conversation-chat-prompts'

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
    respondToPrompt
  } as unknown as ConversationChat
  return { chat, respondToPrompt }
}

function approval(body: AgentJournalApprovalItem) {
  const { chat } = approvalChat(body)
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

async function codexPermission(): Promise<{ method: string; params: Record<string, unknown> }> {
  const fixture = fileURLToPath(
    new URL('../codex/__fixtures__/codex-app-server-scripted-cli.mjs', import.meta.url)
  )
  const child = spawn(process.execPath, [fixture, 'app-server'], {
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const lines = createInterface({ input: child.stdout })
  try {
    child.stdin.write(`${JSON.stringify({ id: 1, method: 'turn/start', params: { input: [] } })}\n`)
    for await (const line of lines) {
      const frame = JSON.parse(line)
      if (frame.method === 'item/commandExecution/requestApproval') {
        return frame
      }
    }
    throw new Error('scripted Codex did not emit an approval')
  } finally {
    lines.close()
    child.kill()
  }
}

describe('self-hosted Slack approval commands', () => {
  it('uses the captured Claude request even when its command is in the description or beside a different code block', () => {
    const inline = approval(claudeBody('Create empty probe file. Run touch c9-probe-fg.txt.'))
    expect(inline.summary).toBe('Create empty probe file. Run touch c9-probe-fg.txt.')
    expect(inline.command).toBe('touch c9-probe-fg.txt')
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
    expect(approval(openCodePermission('opencode-v2-tool'))).not.toHaveProperty('command')
    expect(approval(openCodePermission('opencode-v1-deny'))).not.toHaveProperty('command')
  })

  it('keeps the explicit shell string from the Codex app-server fixture and omits display fallbacks', async () => {
    const frame = await codexPermission()
    const prompt = approval(codexApprovalItem({ ...frame, detail: null }))
    expect(prompt.command).toBe('pwd')
    expect(prompt.options[2]).toEqual({ id: '3:cancel', label: 'Stop' })
    expect(
      approval(
        codexApprovalItem({
          ...frame,
          params: { ...frame.params, cwd: '/elsewhere' },
          detail: null
        })
      )
    ).not.toHaveProperty('command')
    expect(
      approval(
        codexApprovalItem({
          ...frame,
          params: { ...frame.params, command: ['sh', '-c', 'pwd'] },
          detail: null
        })
      )
    ).not.toHaveProperty('command')
    expect(
      approval(
        codexApprovalItem({ ...frame, method: 'item/fileChange/requestApproval', detail: 'pwd' })
      )
    ).not.toHaveProperty('command')
  })

  it('sends identical approval data in the live event and the snapshot, leaving ordinary cloud and local prompts unchanged', () => {
    const { chat } = approvalChat(claudeBody())
    const pending = pendingChatPrompt(chat, link)!
    const event = toConnectorEvent({ kind: 'prompt', ...pane, prompt: pending }, new Set())
    const { snapshot } = connectorSnapshot(
      {
        kind: 'snapshot',
        conversations: [
          { ...pane, agent: 'claude', working: true, prompt: pending, turnId: 1, activeAt: 1 }
        ]
      },
      1
    )
    expect(event).toMatchObject({
      prompt: {
        command: 'touch c9-probe-fg.txt',
        options: [{ id: '3:allow', intent: 'allow_once' }, {}, {}]
      }
    })
    expect(snapshot.conversations[0]?.prompt).toEqual(event?.kind === 'prompt' && event.prompt)

    const local = pendingChatPrompt(chat, { ...link, source: 'telegram' })
    expect(local).not.toHaveProperty('command')
    expect(local).toMatchObject({ options: [{ id: 'allow', label: 'Allow' }, {}, {}] })
    expect(local?.kind === 'approval' && local.options[0]).not.toHaveProperty('intent')
    custom.enabled = false
    try {
      const cloud = approval(claudeBody())
      expect(cloud).not.toHaveProperty('command')
      expect(cloud.options[0]).toEqual({ id: 'allow', label: 'Allow' })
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

  it('rejects a choice sent for the previous revision even if the prompt and provider option ids were reused', async () => {
    const { chat, respondToPrompt } = approvalChat(claudeBody(undefined, { command: 'pwd' }), 4)
    const answer = { promptId: 'prompt-1', signal: new AbortController().signal }
    expect(await answerChatPrompt(chat, link, { ...answer, optionId: '3:allow' })).toMatchObject({
      reason: 'option_not_offered'
    })
    expect(respondToPrompt).not.toHaveBeenCalled()
    expect(await answerChatPrompt(chat, link, { ...answer, optionId: '4:allow' })).toEqual({
      outcome: 'accepted'
    })
    expect(respondToPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ optionId: 'allow', expectedRevision: 4 })
    )
  })
})
