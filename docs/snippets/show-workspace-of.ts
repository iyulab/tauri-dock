import type { Workspace } from '@iyulab/dock-core';
import type { DockRoot } from '@iyulab/dock-core/element';
import type { Host } from '@iyulab/tauri-dock';
import { attachRoot } from '@iyulab/tauri-dock/element';
import { connect, openWorkspace } from '@iyulab/tauri-dock/tauri';

export interface Shown {
  readonly host: Host;
  readonly detach: () => void;
}

// a layout for each person, in the primary window: `name` is who signed in, `shown` what this returned the last time
export async function showWorkspaceOf(name: string | null, element: DockRoot, initial: Workspace, shown: Shown | null): Promise<Shown> {
  if (shown === null) {
    await openWorkspace(name); // nothing is joined yet
  } else {
    const { saveError } = await shown.host.switchWorkspace(name); // saves, then ends the other windows and this host
    if (saveError !== null) console.warn('the layout was not saved:', saveError);
    shown.detach();
  }
  const host = await connect({ root: 'main', initial, onRestoreError: () => initial });
  return { host, detach: attachRoot(element, host) };
}
