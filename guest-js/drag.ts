import type { Host, Point } from './host.ts';

/**
 * Dragging a panel between windows.
 *
 * The element that started the drag keeps receiving pointer events after the pointer has left its window; no other
 * window sees anything while the button is held. So the window that started the drag asks the plugin which window is
 * under the cursor and tells that window what to show (an overlay, then the drop). Dropping where no window of the app
 * is takes the panel out into a new window. None of this changes the workspace: a drop becomes an operation only when
 * the window that receives it asks its element to commit it, and a tear-off is a window plus one `detach`.
 */

/** The panel being dragged. Carries identifiers only: the panel itself is in the shared workspace. */
export interface DragSession {
  readonly id: string;
  readonly panel: string;
  readonly fromRoot: string;
  readonly title: string;
}

/** The part of a root element that a drag drives. */
export interface DragPort {
  dragOver(point: Point, session: DragSession): void;
  dragLeave(): void;
  drop(point: Point, session: DragSession): void;
  /**
   * Shows a panel as loading while its new window opens (a `<dock-root>` does: its slot is replaced by a skeleton). Optional:
   * a port that cannot show it is simply not asked.
   */
  setPanelState?(panel: string, state: 'loading' | 'ready'): void;
}

/**
 * A panel is on its way into a window of its own, after the user let go of it over no window. `start`: the window is being
 * opened and the panel is still where it was. `done`: the window is open and the panel is in it. `failed`: the window
 * could not be opened, or the panel was no longer there to move; the panel stays where it was and `message` says why.
 */
export interface WindowPending {
  readonly phase: 'start' | 'done' | 'failed';
  readonly panel: string;
  /** The root of the new window. */
  readonly root: string;
  readonly message?: string;
}

/** What the root element announces while a drag runs (the detail of its `dock-drag` event). */
export interface DragEvent {
  readonly phase: 'start' | 'move' | 'end';
  readonly session: DragSession;
  /** The pointer in this window's viewport. */
  readonly client: Point;
  readonly cancelled: boolean;
}

export interface DragOptions {
  /** Where the new window's top-left corner sits relative to the cursor when a panel is torn off, in physical pixels. */
  readonly tearOffOffset?: Point;
  /** The panel being torn off changes state (see `WindowPending`); for an app that renders the wait itself. */
  readonly onWindowPending?: (event: WindowPending) => void;
  /** Something went wrong that nobody is waiting on. Default: an unhandled rejection. */
  readonly onError?: (error: unknown) => void;
}

export interface DragCoordinator {
  /**
   * Handles one drag event of the local element. Returns `true` when the coordinator has taken the drag over: the caller
   * must then stop the element from handling it itself (prevent the event's default). Returns `false` when windows
   * cannot be told apart on this platform, in which case the element's own handling is all there is.
   */
  handle(event: DragEvent): boolean;
  /** Handles a message another window relayed to this one. */
  receive(message: unknown): void;
  /** `null` until the platform has been asked. */
  readonly supported: boolean | null;
}

type Where = { readonly kind: 'local' } | { readonly kind: 'remote'; readonly label: string } | null;

const TAG = 'dock-drag';

export function createDragCoordinator(host: Host, port: DragPort, options: DragOptions = {}): DragCoordinator {
  const offset = options.tearOffOffset ?? { x: 40, y: 20 };
  const reportError = options.onError ?? ((error: unknown) => void Promise.reject(error));
  const transport = host.transport;

  let supported: boolean | null = null;
  let current: Where = null;
  let pendingMove: DragEvent | null = null;
  let ending: DragEvent | null = null;
  let running = false;

  void transport.windowAt().then(
    () => {
      supported = true;
    },
    (e: unknown) => {
      supported = !(typeof e === 'object' && e !== null && 'code' in e && (e as { code: unknown }).code === 'unsupported');
    },
  );

  const sameWhere = (a: Where, b: Where): boolean => (a === null || b === null ? a === b : a.kind === b.kind && (a.kind === 'local' || (b.kind === 'remote' && a.label === b.label)));

  const leave = async (where: Where): Promise<void> => {
    if (where === null) return;
    if (where.kind === 'local') port.dragLeave();
    else await transport.relay(where.label, { [TAG]: 'leave' }).catch(reportError);
  };

  /** The dock window under the cursor, as the place a drag would land. */
  const locate = async (): Promise<{ where: Where; client: Point; point: Point }> => {
    const at = await transport.windowAt();
    const hit = at.hit !== null && at.hit.root !== null ? at.hit : null;
    return { where: hit === null ? null : hit.label === host.label ? { kind: 'local' } : { kind: 'remote', label: hit.label }, client: hit?.client ?? at.point, point: at.point };
  };

  const route = async (event: DragEvent): Promise<void> => {
    const { where, client } = await locate();
    if (!sameWhere(where, current)) await leave(current);
    if (where?.kind === 'local') port.dragOver(event.client, event.session);
    else if (where?.kind === 'remote') await transport.relay(where.label, { [TAG]: 'over', session: event.session, client }).catch(reportError);
    current = where;
  };

  const finish = async (event: DragEvent): Promise<void> => {
    if (event.cancelled) {
      await leave(current);
      current = null;
      return;
    }
    const { where, client, point } = await locate();
    if (!sameWhere(where, current)) await leave(current);
    current = null;
    if (where?.kind === 'local') port.drop(event.client, event.session);
    else if (where?.kind === 'remote') await transport.relay(where.label, { [TAG]: 'drop', session: event.session, client }).catch(reportError);
    else await tearOff(event.session, point);
  };

  const pending = (event: WindowPending): void => {
    port.setPanelState?.(event.panel, event.phase === 'start' ? 'loading' : 'ready');
    try {
      options.onWindowPending?.(event);
    } catch (e) {
      reportError(e);
    }
  };

  /** Window first: the model does not change until the window exists, and the model never needs undoing. */
  const tearOff = async (session: DragSession, point: Point): Promise<void> => {
    const root = host.newId();
    const panel = session.panel;
    pending({ phase: 'start', panel, root });
    try {
      await host.openRootWindow(root, { x: Math.round(point.x - offset.x), y: Math.round(point.y - offset.y) });
    } catch (e) {
      pending({ phase: 'failed', panel, root, message: e instanceof Error ? e.message : String(e) });
      reportError(e);
      return;
    }
    const detached = await host.submit({ type: 'detach', panel, root, ids: { group: host.newId() } });
    if (!detached.ok) {
      // the panel moved or vanished while the window opened: the window has nothing to show
      pending({ phase: 'failed', panel, root, message: detached.error.message });
      await transport.destroyWindow(root).catch(reportError);
      return;
    }
    pending({ phase: 'done', panel, root });
  };

  const pump = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      for (;;) {
        if (pendingMove) {
          const next = pendingMove;
          pendingMove = null;
          await route(next).catch(reportError);
        } else if (ending) {
          const last = ending;
          ending = null;
          await finish(last).catch(reportError);
        } else break;
      }
    } finally {
      running = false;
    }
  };

  return {
    get supported() {
      return supported;
    },
    handle(event) {
      if (supported !== true) return false;
      if (event.phase === 'move') pendingMove = event;
      else if (event.phase === 'end') {
        pendingMove = null;
        ending = event;
      } else return true;
      void pump();
      return true;
    },
    receive(message) {
      if (typeof message !== 'object' || message === null) return;
      const m = message as { [TAG]?: unknown; session?: DragSession; client?: Point };
      switch (m[TAG]) {
        case 'over':
          if (m.session && m.client) port.dragOver(m.client, m.session);
          break;
        case 'leave':
          port.dragLeave();
          break;
        case 'drop':
          if (m.session && m.client) port.drop(m.client, m.session);
          break;
        default:
      }
    },
  };
}
