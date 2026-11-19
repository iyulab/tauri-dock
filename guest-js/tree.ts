import type { GroupId, Node, RootId, Workspace } from '@iyulab/dock-core';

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
