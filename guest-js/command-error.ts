/** A command of the plugin failed. `code` is the plugin's stable error code. */
export class DockCommandError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'DockCommandError';
    this.code = code;
  }
}

/**
 * What a rejected `invoke` of a plugin command becomes. The plugin's own errors arrive as `{ code, message }`; Tauri's
 * permission check rejects with a bare string that names the missing permission but not where to put it, and the page
 * then stays blank with only an unhandled rejection in DevTools. Both become a `DockCommandError`; anything else is
 * left alone.
 */
export function describeInvokeFailure(e: unknown, windowLabel: string): unknown {
  if (typeof e === 'object' && e !== null && 'code' in e && 'message' in e) {
    return new DockCommandError(String((e as { code: unknown }).code), String((e as { message: unknown }).message));
  }
  if (typeof e === 'string' && /not allowed/i.test(e)) {
    return new DockCommandError(
      'not-allowed',
      `${e} — the window "${windowLabel}" has no capability granting the plugin's permissions. Add "dock:default" to the "permissions" of a capability whose "windows" list matches this window (and the windows the plugin opens, e.g. "dock-*"), for instance in src-tauri/capabilities/default.json.`,
    );
  }
  return e;
}
