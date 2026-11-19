import type { Op } from '@iyulab/dock-core';
import type { DockRoot } from '@iyulab/dock-core/element';
import type { Host } from './host.ts';

/**
 * Wires a `<dock-root>` to a window's host: the element shows the host's workspace and every intent it raises is
 * submitted, not applied. The element changes only when the operation comes back in the global order.
 * Returns a function that undoes the wiring.
 */
export function attachRoot(element: DockRoot, host: Host): () => void {
  if (host.root !== null) element.root = host.root;
  element.workspace = host.store.getState();
  const off = host.store.subscribe((workspace) => {
    element.workspace = workspace;
  });
  const onIntent = (event: Event): void => {
    void host.submit((event as CustomEvent<{ op: Op }>).detail.op);
  };
  element.addEventListener('dock-intent', onIntent);
  return () => {
    off();
    element.removeEventListener('dock-intent', onIntent);
  };
}
