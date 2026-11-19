import type { Op } from '@iyulab/dock-core';
import type { DockDragDetail, DockRoot } from '@iyulab/dock-core/element';
import { createDragCoordinator, type DragOptions, type WindowPending } from './drag.ts';
import type { Host } from './host.ts';

/**
 * Wires a `<dock-root>` to a window's host:
 *
 * - the element shows the host's workspace, and every intent it raises is submitted, not applied: the element changes
 *   only when the operation comes back in the global order;
 * - a drag that starts in the element is routed by the host: over this or another window it drives that window's
 *   overlay and drop, and released over no window it tears the panel off into a new window. Where the platform cannot
 *   tell windows apart, the element handles the drag by itself.
 *
 * - while a torn-off panel's window opens, the element shows the panel as loading and raises `dock-window-pending` on
 *   itself (`detail` is a `WindowPending`: `phase` `start`, then `done` or `failed`), for an app that draws its own wait.
 *
 * Returns a function that undoes the wiring.
 */
export function attachRoot(element: DockRoot, host: Host, options: DragOptions = {}): () => void {
  if (host.root !== null) element.root = host.root;
  element.workspace = host.store.getState();
  const off = host.store.subscribe((workspace) => {
    element.workspace = workspace;
  });
  const onIntent = (event: Event): void => {
    void host.submit((event as CustomEvent<{ op: Op }>).detail.op);
  };
  element.addEventListener('dock-intent', onIntent);

  const drag = createDragCoordinator(host, element, {
    ...options,
    onWindowPending: (pending: WindowPending) => {
      element.dispatchEvent(new CustomEvent('dock-window-pending', { detail: pending, bubbles: true, composed: true }));
      options.onWindowPending?.(pending);
    },
  });
  const onDrag = (event: Event): void => {
    const detail = (event as CustomEvent<DockDragDetail>).detail;
    if (drag.handle({ phase: detail.phase, session: detail.session, client: detail.client, cancelled: detail.cancelled })) event.preventDefault();
  };
  element.addEventListener('dock-drag', onDrag);
  const relaying = host.transport.onRelay((message) => drag.receive(message));

  return () => {
    off();
    element.removeEventListener('dock-intent', onIntent);
    element.removeEventListener('dock-drag', onDrag);
    void relaying.then((stop) => stop());
  };
}
