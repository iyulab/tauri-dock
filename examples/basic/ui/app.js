import { createWorkspace, tryApply } from '@iyulab/dock-core';
import { defineDockRoot } from '@iyulab/dock-core/element';
import { connect } from '@iyulab/tauri-dock/tauri';
import { attachRoot } from '@iyulab/tauri-dock/element';
import { isOutside, pendingText, restoreNoticeText } from './helpers.js';

defineDockRoot();
const element = document.querySelector('dock-root');

// the layout the primary window starts the workspace with, and the one "Reset layout" goes back to; later windows receive
// whatever the workspace has become
const defaultOps = [
  { type: 'add-root', root: 'main' },
  { type: 'add-panel', panel: { id: 'files', title: 'Files' }, to: { kind: 'root', root: 'main', ids: { group: 'g1' } } },
  { type: 'add-panel', panel: { id: 'search', title: 'Search' }, to: { kind: 'tabs', group: 'g1' } },
  { type: 'add-panel', panel: { id: 'editor', title: 'Editor' }, to: { kind: 'edge', group: 'g1', side: 'right', ids: { group: 'g2', split: 's1' } } },
  { type: 'add-panel', panel: { id: 'console', title: 'Console' }, to: { kind: 'edge', group: 'g2', side: 'bottom', ids: { group: 'g3', split: 's2' } } },
];

function initialWorkspace() {
  let w = createWorkspace();
  for (const op of defaultOps) {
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

// what the user sees of a layout that could not be restored: the library reports it (and sets the file aside), the app says so
const notice = document.getElementById('notice');
const noticeText = restoreNoticeText(restoreNotes);
if (noticeText !== null) {
  document.getElementById('notice-text').textContent = noticeText;
  notice.hidden = false;
}
document.getElementById('notice-dismiss').addEventListener('click', () => {
  notice.hidden = true;
});

// back to the default layout, with ordinary operations; only the primary window offers it, because it keeps the root
// that every other window's content goes back to (a click that is not repeated within three seconds does nothing)
async function resetLayout() {
  const { panels, roots } = host.store.getState();
  for (const id of Object.keys(panels)) await host.submit({ type: 'remove-panel', panel: id }); // panels first: a root must be empty to go
  for (const root of Object.keys(roots)) if (root !== host.root) await host.submit({ type: 'remove-root', root }); // their windows close themselves
  for (const op of defaultOps) if (!(op.type === 'add-root' && op.root === host.root)) await host.submit(op);
}
if (host.primary) {
  const reset = document.getElementById('reset-layout');
  reset.hidden = false;
  let armed = null;
  reset.addEventListener('click', async () => {
    if (armed === null) {
      reset.textContent = 'Click again to reset';
      armed = setTimeout(() => {
        armed = null;
        reset.textContent = 'Reset layout';
      }, 3000);
      return;
    }
    clearTimeout(armed);
    armed = null;
    reset.textContent = 'Reset layout';
    await resetLayout();
  });
}

// a drag that leaves the window: the library drops it into another window of the app, or opens a new window for it
const hint = document.getElementById('hint');
element.addEventListener('dock-drag', (event) => {
  const { phase, client } = event.detail;
  hint.hidden = phase === 'end' || !isOutside(client, { width: window.innerWidth, height: window.innerHeight });
});

// the wait while a torn-off panel's window opens: the library marks the panel as loading, the app adds a line of its own
const pending = document.getElementById('pending');
let pendingTimer = null;
element.addEventListener('dock-window-pending', (event) => {
  clearTimeout(pendingTimer);
  pending.textContent = pendingText(event.detail) ?? '';
  if (event.detail.phase === 'failed') pendingTimer = setTimeout(() => (pending.textContent = ''), 5000);
});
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

const newWindow = document.getElementById('new-window');
newWindow.addEventListener('click', async () => {
  const root = crypto.randomUUID();
  // an empty window is not a panel on the move, so the wait is the button's: it is off until the window has opened
  newWindow.disabled = true;
  pending.textContent = pendingText({ phase: 'start' });
  try {
    const added = await host.submit({ type: 'add-root', root });
    if (added.ok) await host.openRootWindow(root);
  } finally {
    newWindow.disabled = false;
    pending.textContent = '';
  }
});

window.dock = { host, element, restoreNotes, returned };
