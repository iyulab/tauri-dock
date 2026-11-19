import { apply, createWorkspace, type Op } from '@iyulab/dock-core';
import { defineDockRoot, type DockRoot } from '@iyulab/dock-core/element';
import { attachRoot } from '@iyulab/tauri-dock/element';
import { connect } from '@iyulab/tauri-dock/tauri';

// the layout a fresh install starts with, as operations (a "reset layout" replays the same list)
export const defaultOps: Op[] = [
  { type: 'add-root', root: 'main' },
  { type: 'add-panel', panel: { id: 'files', title: 'Files' }, to: { kind: 'root', root: 'main', ids: { group: 'g-files' } } },
  { type: 'add-panel', panel: { id: 'editor', title: 'Editor' }, to: { kind: 'edge', group: 'g-files', side: 'right', ids: { group: 'g-editor', split: 's-main' } } },
];
const initial = defaultOps.reduce((workspace, op) => apply(workspace, op), createWorkspace());

defineDockRoot();
const element = document.querySelector<DockRoot>('dock-root');
if (!element) throw new Error('the page has no <dock-root>');

// every window runs this same page; `root`, `initial` and `onRestoreError` matter to the primary window only
const host = await connect({
  root: 'main',
  initial, // used when nothing is stored yet
  onRestoreError: (error) => {
    console.warn('the stored layout was not used:', error.message);
    return initial; // start over; an unusable file is kept next to the stored one as <file>.rejected
  },
  onPanelsReturned: (event) => console.info(`${event.panels.map((p) => p.title).join(', ')} moved back from another window`),
});

// panel content is yours: one node per panel, slotted by panel id, in every window that can show it
const syncContent = (): void => {
  const { panels } = host.store.getState();
  const present = new Set<string>();
  for (const child of [...element.children]) {
    const id = child.getAttribute('slot');
    if (id !== null && id in panels) present.add(id);
    else child.remove();
  }
  for (const [id, panel] of Object.entries(panels)) {
    if (present.has(id)) continue;
    const node = document.createElement('div');
    node.slot = id;
    node.textContent = `content of ${panel.title}`; // your component goes here
    element.append(node);
  }
};
syncContent();
host.store.subscribe(syncContent);

attachRoot(element, host); // the element shows host.store, and what the user does in it is submitted
