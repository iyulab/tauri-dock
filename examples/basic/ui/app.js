import { createWorkspace, tryApply } from '@iyulab/dock-core';
import { defineDockRoot } from '@iyulab/dock-core/element';
import { connect } from '@iyulab/tauri-dock/tauri';
import { attachRoot } from '@iyulab/tauri-dock/element';

defineDockRoot();
const element = document.querySelector('dock-root');

// the layout the primary window starts the workspace with; later windows receive whatever the workspace has become
function initialWorkspace() {
  const ops = [
    { type: 'add-root', root: 'main' },
    { type: 'add-panel', panel: { id: 'files', title: 'Files' }, to: { kind: 'root', root: 'main', ids: { group: 'g1' } } },
    { type: 'add-panel', panel: { id: 'search', title: 'Search' }, to: { kind: 'tabs', group: 'g1' } },
    { type: 'add-panel', panel: { id: 'editor', title: 'Editor' }, to: { kind: 'edge', group: 'g1', side: 'right', ids: { group: 'g2', split: 's1' } } },
    { type: 'add-panel', panel: { id: 'console', title: 'Console' }, to: { kind: 'edge', group: 'g2', side: 'bottom', ids: { group: 'g3', split: 's2' } } },
  ];
  let w = createWorkspace();
  for (const op of ops) {
    const r = tryApply(w, op);
    if (!r.ok) throw new Error(`${op.type}: ${r.error.message}`);
    w = r.workspace;
  }
  return w;
}

const grace = Number(new URLSearchParams(location.search).get('grace'));
const restoreNotes = [];
const returned = [];
const host = await connect({
  initial: initialWorkspace(),
  root: 'main',
  ...(grace > 0 ? { reconcileGraceMs: grace } : {}),
  // a window went away and its panels came back here: an app would tell the user (this one keeps a record)
  onPanelsReturned: (event) => {
    returned.push({ fromRoot: event.fromRoot, panels: event.panels.map((p) => p.title) });
    console.info(`panels came back from ${event.fromRoot}: ${event.panels.map((p) => p.title).join(', ')}`);
  },
  onRejected: (op, error) => console.warn(`refused ${op.type}: ${error.message}`),
  // a stored layout that no longer loads becomes the default layout
  onRestoreError: (error) => {
    console.warn(`the stored layout was not used: ${error.message}`);
    restoreNotes.push(error.message);
    return initialWorkspace();
  },
});

// panel content is the application's: here every window keeps a node for every panel of the workspace
function syncPanels(workspace) {
  const wanted = new Set(Object.keys(workspace.panels));
  for (const child of [...element.children]) {
    const id = child.getAttribute('slot');
    if (!wanted.has(id)) child.remove();
    else wanted.delete(id);
  }
  for (const id of wanted) {
    const node = document.createElement('div');
    node.className = 'content';
    node.slot = id;
    const title = document.createElement('b');
    title.textContent = workspace.panels[id].title;
    const where = document.createElement('div');
    where.textContent = `shown in window ${host.label}`;
    node.append(title, where);
    element.append(node);
  }
}

attachRoot(element, host);
syncPanels(host.store.getState());
const status = () => {
  document.getElementById('seq').textContent = `seq ${host.seq}`;
};
host.store.subscribe((workspace) => {
  syncPanels(workspace);
  status();
});
document.getElementById('who').textContent = `${host.label} · root ${host.root ?? '-'}${host.primary ? ' · primary' : ''}`;
document.title = `${host.label}${host.root ? ` · ${host.root.slice(0, 8)}` : ''}`;
status();

document.getElementById('new-window').addEventListener('click', async () => {
  const root = crypto.randomUUID();
  const added = await host.submit({ type: 'add-root', root });
  if (added.ok) await host.openRootWindow(root);
});

window.dock = { host, element, restoreNotes, returned };
