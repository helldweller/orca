import { isRecord } from '../../../../shared/agent-status/child-work/agent-status-child-work-value-guards'
import { MAX_TOOL_DETAIL_LENGTH } from '../../../../shared/native-chat/tools/native-chat-tool-summary'
import { boundJournalPromptText } from './journal-prompt-body-bounds'

export function completeApprovalCommand(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.endsWith('…') ||
    value.includes('\n[Orca: output truncated — ') ||
    boundJournalPromptText(value) !== value
  ) {
    return undefined
  }
  return value
}

export function shellApprovalCommand(input: unknown): string | undefined {
  if (!isRecord(input)) {
    return undefined
  }
  const { command, description, timeout, run_in_background, ...other } = input
  if (
    Object.keys(other).length ||
    (description !== undefined && typeof description !== 'string') ||
    (timeout !== undefined && typeof timeout !== 'number') ||
    (run_in_background !== undefined && typeof run_in_background !== 'boolean') ||
    typeof command !== 'string' ||
    command.length >= MAX_TOOL_DETAIL_LENGTH
  ) {
    return undefined
  }
  return completeApprovalCommand(command)
}
