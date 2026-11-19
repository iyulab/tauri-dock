import type { GroupId, Node, PanelId, RootId, Workspace } from '@iyulab/dock-core';

/** The groups of a root, in layout order. */
export function groupsOf(workspace: Workspace, root: RootId): GroupId[] {
  const out: GroupId[] = [];
  const walk = (node: Node | null | undefined): void => {
    if (!node) return;
    if (node.kind === 'tabs') out.push(node.id);
    else for (const child of node.children) walk(child);
  };
  walk(workspace.roots[root]?.node);
  return out;
}

/** Whether the root exists and holds no panels. */
export function isEmptyRoot(workspace: Workspace, root: RootId): boolean {
  const record = workspace.roots[root];
  return record !== undefined && record.node === null;
}

/** Where a group is: its root, and the panels in it (in tab order). `null` if the workspace has no such group. */
export function locateGroup(workspace: Workspace, group: GroupId): { readonly root: RootId; readonly panels: readonly PanelId[] } | null {
  for (const root of Object.keys(workspace.roots)) {
    let found: readonly PanelId[] | null = null;
    const walk = (node: Node | null | undefined): void => {
      if (!node || found) return;
      if (node.kind === 'tabs') {
        if (node.id === group) found = node.panels;
      } else for (const child of node.children) walk(child);
    };
    walk(workspace.roots[root]?.node);
    if (found) return { root, panels: found };
  }
  return null;
}

/** The root a panel is shown in, or `null` if no group holds it. */
export function rootOfPanel(workspace: Workspace, panel: PanelId): RootId | null {
  for (const root of Object.keys(workspace.roots)) {
    const holds = (node: Node | null | undefined): boolean => {
      if (!node) return false;
      if (node.kind === 'tabs') return node.panels.includes(panel);
      return node.children.some(holds);
    };
    if (holds(workspace.roots[root]?.node)) return root;
  }
  return null;
}
