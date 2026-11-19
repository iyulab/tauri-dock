/**
 * A timer of the host must not keep a Node process alive: a test that fails before `close()` would otherwise stall the
 * runner until the longest timer fires. Browsers' timers have no `unref`, and nothing needs to change there.
 */
export function unref(timer: unknown): unknown {
  (timer as { unref?: () => void } | null)?.unref?.();
  return timer;
}
