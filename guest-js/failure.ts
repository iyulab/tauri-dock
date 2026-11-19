import { joinDock, type Host, type JoinOptions, type Transport } from './host.ts';

/** The part of a document the failure message needs. */
export type PageTarget = Pick<Document, 'createElement' | 'body'>;

/** The options of `connect`: those of `joinDock`, and what to do with a window that cannot join. */
export interface ConnectOptions extends JoinOptions {
  /**
   * When the window cannot join the workspace (a missing capability, a plugin that is not registered, anything the
   * connection throws), put the reason into the page instead of leaving it blank; the returned promise rejects either
   * way. Default `true`. Turn it off if the app renders the failure itself.
   */
  readonly showFailure?: boolean;
}

const BOX_STYLE =
  'position:fixed;inset:0;z-index:2147483647;box-sizing:border-box;padding:20px;overflow:auto;background:#0f1218;color:#f3c9c9;font:13px system-ui,sans-serif';

/** Fills the page with the reason a window could not join: the text a developer needs, in the window they are looking at. */
export function showFailure(page: PageTarget, error: unknown): void {
  if (page.body === null) return;
  const box = page.createElement('div');
  box.setAttribute('role', 'alert');
  box.setAttribute('style', BOX_STYLE);
  const title = page.createElement('div');
  title.setAttribute('style', 'font-weight:600;margin-bottom:8px');
  title.textContent = 'This window could not join the shared workspace';
  const why = page.createElement('pre');
  why.setAttribute('style', 'margin:0;white-space:pre-wrap;font:inherit');
  why.textContent = error instanceof Error ? error.message : String(error);
  box.append(title, why);
  page.body.append(box);
}

/** `joinDock` over a transport that is made inside, so that a failure to even make one is reported the same way. */
export async function joinShowingFailure(makeTransport: () => Transport, options: ConnectOptions = {}, page: PageTarget | undefined = globalThis.document): Promise<Host> {
  const { showFailure: show = true, ...join } = options;
  try {
    return await joinDock(makeTransport(), join);
  } catch (e) {
    if (show && page !== undefined) showFailure(page, e);
    throw e;
  }
}
