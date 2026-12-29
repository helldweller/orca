// A prompt's or option's id as the cloud takes it: its ids are opaque and at most maxOpaqueIdLength,
// while an agent's journal ids are not bounded (a relayed opencode2 question's exceeds it).
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type {
  AgentJournalApprovalItem,
  AgentJournalPromptOption,
  AgentJournalRenderItem
} from '#shared/agent-session/journal/agent-session-journal-types'
import { CONNECTOR_PROMPT_LIMITS } from '#shared/connectors/connector-cloud-contract'

export const fitsConnectorId = (id: string): boolean =>
  id.length > 0 && id.length <= CONNECTOR_PROMPT_LIMITS.maxOpaqueIdLength

/** The id itself when it fits, else its digest; an answer names it back by the same. */
export function connectorWireId(id: string): string {
  return fitsConnectorId(id) ? id : `digest:${createHash('sha256').update(id).digest('base64url')}`
}

const approvalOptionKey = randomBytes(32)

export function approvalOptionId(
  { itemId, revision }: Pick<AgentJournalRenderItem, 'itemId' | 'revision'>,
  { executionCommand, executionCwd }: AgentJournalApprovalItem,
  { id, intent }: AgentJournalPromptOption
): string {
  return createHmac('sha256', approvalOptionKey)
    .update(JSON.stringify([itemId, revision, id, executionCommand, executionCwd, intent]))
    .digest('base64url')
}

export function matchesApprovalOptionId(expected: string, received: string): boolean {
  const expectedBytes = Buffer.from(expected)
  const receivedBytes = Buffer.from(received)
  return (
    expectedBytes.length === receivedBytes.length && timingSafeEqual(expectedBytes, receivedBytes)
  )
}
