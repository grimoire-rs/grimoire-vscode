// Host-side user feedback: one shared status-bar progress item for long grim
// runs, and an error toast with opt-in dedupe. Kept out of the webviews (a
// banner on top of the details panel shifts the whole UI) — progress lives in
// the status bar, warnings/errors in the VS Code notification popup.
import * as vscode from 'vscode';
import { failureActions, type FailureActionKind } from './failureActions';
import { dialogText, type GrimResult } from './grim';

let item: vscode.StatusBarItem | undefined;
let refs = 0;
let visible = false;

type BusyListener = (busy: string | null) => void;
const busyListeners = new Set<BusyListener>();

/** Subscribes to "a mutating grim run is in flight" — the running title while
 *  one is, null once the last settles. The views lock their action buttons on
 *  it: grim serializes on its own lock, so a second install started from
 *  another card while a slow one (a bundle) runs just stalls behind it and
 *  reads as a dead button. Driven by the same refcount as the status-bar item
 *  below, which every mutating path already goes through — install, update,
 *  uninstall, switch, forced retry, version pick, update-all. */
export function onBusyChange(listener: BusyListener): vscode.Disposable {
  busyListeners.add(listener);
  return new vscode.Disposable(() => busyListeners.delete(listener));
}

function emitBusy(busy: string | null): void {
  for (const listener of busyListeners) {
    listener(busy);
  }
}

/** The one shared status-bar item, created on first use. Click opens the
 *  Grimoire output channel (command registered in extension.ts). */
function statusItem(): vscode.StatusBarItem {
  if (!item) {
    item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1);
    item.command = 'grimoire.showOutput';
    item.tooltip = 'Click to show Grimoire output';
  }
  return item;
}

/** Registers the shared status-bar item for disposal on deactivate. */
export function initNotify(context: vscode.ExtensionContext): void {
  context.subscriptions.push(statusItem());
}

/** Runs `fn` while a spinning `Grimoire: <title>` shows in the status bar.
 *  Refcounted: concurrent runs show the latest title; the item hides when the
 *  last settles. */
export async function runWithStatusProgress<T>(title: string, fn: () => Promise<T>): Promise<T> {
  const bar = statusItem();
  bar.text = `$(sync~spin) Grimoire: ${title}`;
  refs++;
  visible = true;
  bar.show();
  if (refs === 1) {
    emitBusy(title);
  }
  try {
    return await fn();
  } finally {
    if (--refs === 0) {
      visible = false;
      bar.hide();
      emitBusy(null);
    }
  }
}

// Dedupe window for background error sources: an identical message within the
// window is swallowed — collapses the three-view catalog-error burst and
// file-watch revalidation storms into one popup. Timer-free.
const DEDUPE_MS = 5000;
let lastMessage: string | undefined;
let lastAt = 0;

/** Shows an error notification, optionally with action buttons. A distinct
 *  user action's failure must never be swallowed, so dedupe is OPT-IN: only
 *  background/burst sources (catalog refresh fan-out, watch-driven
 *  revalidation) pass `dedupe: true`; they drop a repeat of the same message
 *  within the window. Every call records the message, so a user-action error
 *  still arms the dedupe for the background echo of the same failure. With
 *  `actions`, a click runs that action's `run` once; a dismissed toast runs
 *  nothing; a failing `run` is swallowed. Returns whether it was shown (test
 *  seam) without awaiting the toast; `windowMs` overrides the window so tests
 *  can cross it in real time. */
export function notifyError(
  message: string,
  opts?: {
    dedupe?: boolean;
    windowMs?: number;
    actions?: readonly { label: string; run: () => unknown }[];
  },
): boolean {
  const now = Date.now();
  const windowMs = opts?.windowMs ?? DEDUPE_MS;
  if (opts?.dedupe === true && message === lastMessage && now - lastAt < windowMs) {
    return false;
  }
  lastMessage = message;
  lastAt = now;
  const actions = opts?.actions ?? [];
  if (actions.length === 0) {
    void vscode.window.showErrorMessage(message);
    return true;
  }
  void Promise.resolve(vscode.window.showErrorMessage(message, ...actions.map((a) => a.label)))
    .then((picked) => {
      const action = actions.find((a) => a.label === picked);
      return action === undefined ? undefined : Promise.resolve().then(() => action.run());
    })
    .catch(() => {
      // the action reports its own failure; an unhandled rejection here would
      // surface as a second, anonymous error
    });
  return true;
}

function actionFor(
  kind: FailureActionKind,
  retry: (() => unknown) | undefined,
): { label: string; run: () => unknown } {
  switch (kind) {
    case 'install-grim':
      return {
        label: 'Install grim',
        run: () => vscode.commands.executeCommand('grimoire.installGrim'),
      };
    case 'init-project':
      return {
        label: 'Initialize Project',
        run: () => vscode.commands.executeCommand('grimoire.initProject'),
      };
    case 'retry':
      return { label: 'Retry', run: () => retry?.() };
    case 'show-output':
      return {
        label: 'Show Output',
        run: () => vscode.commands.executeCommand('grimoire.showOutput'),
      };
  }
}

/** Shared failure-report tail for every action host + recovery helper: logs
 *  a failed GrimResult to the output channel and shows the error toast with
 *  the buttons `failureActions` picks (Retry only when `opts.retry` is given).
 *  `context` (e.g. `grim add`) is named in the toast when the caller wants to
 *  say which command failed; omitted for a bare message. Returns at once. */
export function reportGrimFailure(
  result: Extract<GrimResult<unknown>, { ok: false }>,
  output: vscode.OutputChannel,
  context?: string,
  opts?: { retry?: () => unknown },
): void {
  const message = result.kind === 'not-found' ? 'grim executable not found' : result.message;
  output.appendLine(`error: ${message}`);
  const retry = opts?.retry;
  const { actions, remedy } = failureActions(result, { canRetry: retry !== undefined });
  // grim's message can quote a registry or the workspace's config, and a
  // notification renders `[label](command:…)` as a link. The remedy is a fixed
  // string from the table, so it skips dialogText.
  const body = `Grimoire: ${context ? `${context}: ` : ''}${dialogText(message, 1000)}`;
  const text = remedy === undefined ? body : `${body}${/[.!?]$/.test(body) ? ' ' : '. '}${remedy}`;
  notifyError(text, {
    actions: actions.map((k) =>
      actionFor(k, retry === undefined ? undefined : () => guardHandler(output, 'retry', retry)),
    ),
  });
}

/** Runs a webview message handler so a rejection is logged and shown, not left
 *  unhandled. The toast text is fixed: an exception can quote registry or
 *  config content, and a notification renders `[label](command:…)` as a link,
 *  so the detail goes to the output channel only. */
export function guardHandler(output: vscode.OutputChannel, what: string, run: () => unknown): void {
  const fail = (err: unknown): void => {
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    output.appendLine(`error: ${what}: ${detail}`);
    notifyError(`Grimoire: ${what} failed. See the output for details.`, {
      actions: [
        { label: 'Show Output', run: () => vscode.commands.executeCommand('grimoire.showOutput') },
      ],
    });
  };
  try {
    Promise.resolve(run()).catch(fail);
  } catch (err) {
    fail(err);
  }
}

/** Test seam: observable status-bar state (StatusBarItem exposes no `visible`). */
export function _statusState(): { visible: boolean; text: string; refs: number } {
  return { visible, text: item?.text ?? '', refs };
}
