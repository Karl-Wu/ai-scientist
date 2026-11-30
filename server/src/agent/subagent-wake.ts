/**
 * Legacy sessions from pi-subagents 0.77–0.78 can contain this synthetic user
 * message. Keep it out of history, exports and replay after an upgrade.
 * Current pi-subagents wakes the parent with a triggerTurn custom message.
 */
export const PARENT_WAKE_TEXT =
  "Inspect subagent updates above. Answer pending supervisor requests within your authority. For completed work, read saved results and resume the already-authorized parent task, or report completion. If approval is required, explicitly ask the user. Do not silently yield, rerun completed work, or infer new authorization.";

export function isParentWake(text: string): boolean {
  return text.trim() === PARENT_WAKE_TEXT;
}
