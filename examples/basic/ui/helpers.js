// The parts of the example page that need no window: what it says, and when.

/** Whether a pointer position (in this window's viewport) lies outside the window. */
export function isOutside(client, viewport) {
  return client.x < 0 || client.y < 0 || client.x > viewport.width || client.y > viewport.height;
}

/** What to tell the user when the layout stored by the last run could not be used; `null` when there is nothing to tell. */
export function restoreNoticeText(messages) {
  if (messages.length === 0) return null;
  return `The saved layout could not be used, so the default layout is shown. ${messages.join(' ')} A layout that is set aside is kept next to the saved file with the suffix .rejected.`;
}

/** The status line for a torn-off panel's new window (see the `dock-window-pending` event); `null` clears it. */
export function pendingText(pending) {
  if (pending.phase === 'start') return 'Opening a new window…';
  if (pending.phase === 'failed') return `The window could not be opened: ${pending.message ?? 'unknown reason'}`;
  return null;
}
