// The ONE WebviewViewProvider behind the sidebar's marketplace view. The old
// browse/updates/installed native views are internal tabs of it now: every
// refresh computes BOTH card sets — browse (catalog search) and installed
// (snapshot + catalog cache) — and posts them together; the webview slices per
// tab.
//
// Merging them into one view is also what keeps the container a SINGLE-view
// container, where VS Code folds the view header into the container header —
// title icons permanently visible, nothing to collapse. A second native view in
// the container (there used to be one, carrying the update badge) splits that
// header back out, so the badge lives on this view instead: it costs a count
// that only appears once the view has been resolved, and buys one header row.
import * as vscode from 'vscode';
import {
  addArgs,
  initArgs,
  installArgs,
  uninstallNotice,
  uninstallOrRemoveArgs,
  updateArgs,
  type ActionReport,
  type GrimResult,
  type Scope,
  dialogText,
} from '../grim';
import type { CatalogService } from '../catalog';
import type { CachedCardMeta } from '../detailsCache';
import { projectSearchable, searchScopeFor, type ScopeService, type Snapshot } from '../scopes';
import {
  applyCardMeta,
  artifactName,
  authenticatedHosts,
  buildCards,
  buildInstalledCards,
  buildShareLink,
  firstUnknownScope,
  isValidRepo,
  refRepo,
  registryUrlHost,
  repoForInstall,
  updateCount,
  type ScopeStatus,
  type SortMode,
} from '../webview/model';
import {
  MAX_POST_CARDS,
  type CardVM,
  type GrimOrigin,
  type HostToSidebar,
  type PagingState,
  type RegistryVM,
  type SidebarState,
  type SidebarToHost,
  type ViewAction,
  type ViewOptions,
} from '../webview/protocol';
import { guardHandler, notifyError, reportGrimFailure, runWithStatusProgress } from '../notify';
import { webviewHtml } from './html';
import { offerForcedRetry, offerRefusedRetry } from './forceRetry';
import { offerFullUpdate, offerLock } from './staleLock';
import { switchToReplacement } from './switchReplacement';
import { offerInstallRefusal } from './updateRefusal';

/** Buttons for the deduped catalog-error toast. One list for the sidebar and
 *  the details panel, so the toast does not depend on which view fires first. */
export const CATALOG_ERROR_ACTIONS = [
  { label: 'Retry', run: () => vscode.commands.executeCommand('grimoire.refresh') },
  { label: 'Show Output', run: () => vscode.commands.executeCommand('grimoire.showOutput') },
] as const;

/** globalState key for the view preference (density / list-vs-tree / grouping). */
const VIEW_PREFS_KEY = 'grimoire.sidebar.view';

/** globalState key for the last painted round — the cold-window half of the
 *  boot replay (see the `ready` handler). One entry, overwritten: the folder it
 *  was searched in rides inside it, so a different workspace simply misses. */
const LAST_RESULTS_KEY = 'grimoire.sidebar.lastResults';

/** Browse cards persisted. A restored round lives for the second or two the
 *  refresh behind it takes, so the tail nobody can scroll to in that window is
 *  not worth the globalState bytes. `installed` is uncapped — it is bounded by
 *  what the user actually has installed. */
const MAX_PERSISTED_CARDS = 200;

/** Rows seeded into the prefetch the moment results land, before the webview
 *  reports its viewport. Roughly a tall window of compact rows — the real work
 *  list is the `visible` report, which supersedes this within a frame or two. */
const SEED_SWEEP = 24;

/** Sanity ceiling on the webview's viewport report. The webview reports the
 *  rows it renders — the viewport plus 400px either side, at most 200 rows — so
 *  this is far above any real viewport. It exists so a webview that ever posted
 *  a pathological list could not turn it into that many grim spawns, not to
 *  reinstate the fixed top-K the viewport sweep replaced. */
const MAX_VISIBLE_REPOS = 500;

/** Installed artifacts whose catalog row is looked up per refresh when the
 *  loaded pages do not hold it. Each repo costs one local spawn once per
 *  session; past the cap an installed card keeps the fields `grim status`
 *  gave it. */
const MAX_INSTALLED_LOOKUPS = 25;

const SORT_MODES: readonly SortMode[] = ['relevance', 'name', 'updated', 'rating', 'downloads'];

/** The webview's sort, or undefined for anything that is not one of the five. */
function validSort(value: unknown): SortMode | undefined {
  return SORT_MODES.find((mode) => mode === value);
}

/** One successfully painted round. Re-posted verbatim by the boot replay and
 *  the logo repost — neither runs grim again — and the shape the persisted
 *  {@link LAST_RESULTS_KEY} blob restores into. */
interface ReadyResult {
  cards: CardVM[];
  installed: CardVM[];
  snap: Snapshot;
  syncedAt: number | null;
  /** Present only while Browse is paged. Never persisted: its token names a
   *  list that exists only in this session. */
  paging?: PagingState;
}

/** A {@link ReadyResult} on disk, plus what postState needs to redraw it and
 *  the two keys that decide whether it may be restored at all. */
interface PersistedResults extends ReadyResult {
  /** Workspace folder the round was searched in — another one browses a
   *  different registry set, and these cards would be a lie there. */
  folder: string | null;
  /** Search query at save time. Only the empty one is ever written. */
  query: string;
  registries: RegistryVM[];
  defaultRegistry: string | null;
}

/** Shape guard for the stored blob: it is our own write, but a write from an
 *  EARLIER version of this extension, and the restore path indexes straight
 *  into it. A mismatch just paints nothing, exactly as an empty store does. */
function isPersistedResults(value: unknown): value is PersistedResults {
  const blob = value as Partial<PersistedResults> | null | undefined;
  return (
    typeof blob === 'object' &&
    blob !== null &&
    Array.isArray(blob.cards) &&
    Array.isArray(blob.installed) &&
    Array.isArray(blob.registries) &&
    typeof blob.query === 'string' &&
    typeof blob.snap === 'object' &&
    blob.snap !== null
  );
}

/** Cards without their logos. The logo is a data: URI of the whole image, which
 *  has no business in globalState — applyCardMeta puts it back from the details
 *  cache (which owns those bytes already) when the round is restored. */
function stripLogos(cards: CardVM[]): CardVM[] {
  return cards.map((card) => {
    const copy = { ...card };
    delete copy.logoUri;
    return copy;
  });
}

export interface SidebarDelegate {
  openDetails(repo: string, mode: 'preview' | 'permanent'): void;
  installGrim(): Promise<void>;
  refreshAll(): Promise<void>;
  pin(ref: string): Promise<void>;
  pickVersion(repo: string): Promise<void>;
  /** Suspends file watchers for the duration of a mutating action (its own
   *  writes' watcher events are redundant with the completion refresh). */
  suspendWhile<T>(fn: () => Promise<T>): Promise<T>;
  /** Cached logo + latest-version card decorations for the given repos (misses
   *  omitted). */
  cachedCardMeta(repos: string[]): Promise<Map<string, CachedCardMeta>>;
  /** Ages a repo's cached registry snapshot out after an action changed that
   *  artifact, so the refresh that follows re-resolves its version. Expires
   *  rather than deletes — the content stays as the merge base a partly-failed
   *  re-probe folds into, which is the whole point (DetailsManager.expire). */
  expireCached(repo: string): void;
  /** Background-prefetch the top of a fresh browse result list into the cache.
   *  `force` bypasses the cache TTL — an explicit refresh re-resolves versions
   *  rather than repainting yesterday's answer. */
  prefetch(repos: string[], options?: { force?: boolean }): void;
}

/** The SINGLE producer of render-facing scope status — every "install state
 *  unknown" decision (cards, details rows, the sidebar banner) funnels through
 *  a `status: null` here. Per scope: a real ScopeSnapshot emits its status +
 *  reason; a scope that is ABSENT but whose `grim context` probe failed
 *  (project/globalProbeFailed) is synthesized as a `status: null` /
 *  `'probe-failed'` row so a genuinely unreadable scope suppresses rather than
 *  reads as empty. The ordinary "no grimoire.toml" project (no probe flag) stays
 *  omitted, so an unconfigured project still emits no row. */
export function scopeStatuses(snapshot: Snapshot): ScopeStatus[] {
  const scopes: ScopeStatus[] = [];
  for (const scope of ['project', 'global'] as const) {
    const snap = snapshot[scope];
    if (snap) {
      scopes.push({
        scope,
        status: snap.status,
        ...(snap.statusUnknownReason !== undefined
          ? { unknownReason: snap.statusUnknownReason }
          : {}),
        declared: snap.declared,
      });
    } else if (scope === 'project' ? snapshot.projectProbeFailed : snapshot.globalProbeFailed) {
      scopes.push({ scope, status: null, unknownReason: 'probe-failed', declared: {} });
    }
  }
  return scopes;
}

export class SidebarProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  /** Last published update count — see setUpdateCount. */
  private badgeCount = 0;
  private query = '';
  /** The Browse sort the webview chose, sent to grim only while pages remain. */
  private sort: SortMode | undefined;
  // Last-known default registry host, carried into the loading footer
  // ("Refreshing from <host>…") which is posted before the snapshot lands.
  private lastDefaultRegistry: string | undefined;
  /** Registries of the scope the last search used — see the searchContext
   *  derivation in doRefresh. Rides every post so the webview's grouping and
   *  tree can name them by their configured alias. */
  private lastRegistries: RegistryVM[] = [];
  // Last ready result, kept so a prefetch-driven logo repost can re-render without
  // the loading flash (and without a fresh grim round-trip). Also what a
  // re-resolved webview replays on boot instead of a skeleton (see the `ready`
  // handler): VS Code disposes a hidden view, and the round that painted it is
  // still perfectly good.
  private lastReady: ReadyResult | undefined;
  /** The last round whose catalog search worked, trusted or not. The page
   *  walker extends THIS round's cards: `lastReady` skips a round with unknown
   *  install state, but that round still browses a list that keeps loading. */
  private lastRound: ReadyResult | undefined;
  // Last-known install-state trust, updated the moment a snapshot lands and
  // stamped onto EVERY post by postState. Kept on the provider rather than
  // passed per post because the two posts that most need it don't have a
  // snapshot to read: the `phase:'loading'` post that opens the next refresh
  // (otherwise the banner blinks out and back every watcher round) and a
  // repostCardMeta, whose lastReady predates the failure by construction — it is
  // only ever assigned on a round where status worked.
  private lastUnknown:
    | {
        message: string;
        reason?: 'too-old' | 'status-failed' | 'probe-failed';
        origin?: GrimOrigin;
      }
    | undefined;
  // Last-known "a registry could not be read in full", stamped onto every post
  // for the same reason lastUnknown is: without it the mark blinks out on the
  // `phase:'loading'` post that opens the next watcher round and back in when
  // it settles, which reads as a flicker rather than as a state.
  private lastCatalogIncomplete = false;
  /** The lines last written to the output channel for it, so a refresh that
   *  reports the same set again does not log it again. */
  private loggedIncomplete = '';
  /** What the webview was last told about {@link lastCatalogIncomplete}, so a
   *  page that changes nothing else does not repost (and re-render) the list. */
  private postedCatalogIncomplete = false;
  // In-flight refresh count; repostCardMeta stays quiet while > 0.
  private refreshing = 0;
  /** Set when the results just posted came from an explicit refresh/check, so
   *  the viewport report that follows re-resolves instead of trusting the cache.
   *  One-shot: scrolling afterwards is not a refresh. */
  private forcePrefetch = false;
  // A logo repost that arrived mid-refresh, replayed once the refresh drains.
  // Without it the signal is LOST: the debounce upstream has already fired, and
  // the refresh's own enrichCards may have run before the logo was cached — so
  // the card keeps its codicon tile until some unrelated later refresh.
  private metaRepostPending = false;
  // Monotonic refresh generation. A refresh checks it after every await and
  // bails if a newer one has started, so a slow older refresh can never
  // overwrite a newer refresh's state (stale cards / badge / prefetch).
  private refreshGen = 0;
  // The webview's boot handshake. A resolved postMessage does NOT mean
  // delivered (@types/vscode: "the message can only be delivered if the webview
  // is live"), so a setTab or focusSearch issued while the view was still
  // booting was dropped silently — the Updates row's click-through lost exactly
  // when the click is what opened the container. The `ready` message is the
  // only signal that a post can land; `this.view` is NOT (resolveWebviewView
  // assigns it long before the webview process boots, so guarding on it drops
  // the same messages).
  private ready = false;
  // Posts held until then, ONE PER MESSAGE TYPE — last wins. showTab('installed')
  // then showTab('updates') delivers `updates`: the user's latest intent is the
  // right one, and a queue of N identical setTabs against a webview that may
  // never resolve is not. A `state` post is deliberately NOT held — it keeps
  // going out best-effort exactly as before: the ready handler runs a full
  // refresh of its own, so a held one would only repaint cards that are stale by
  // the time they land.
  private readonly pendingPosts = new Map<HostToSidebar['type'], HostToSidebar>();
  /** The one loop that loads Browse pages after the first (see {@link walk}).
   *  Only one runs: two would fetch the same offset and interleave their posts. */
  private walker: Promise<void> | null = null;
  /** Something asked for loading while the walker ran; it re-checks before exiting. */
  private walkAgain = false;
  /** A page failed and the walker stopped; cleared by Retry or the next refresh. */
  private loadFailed = false;
  /** The refresh in flight ended on a paged list; its last act (once the refresh
   *  count drains) starts the walker, which catches up with whatever landed
   *  after the refresh took its snapshot and ends at once when nothing did. */
  private wantLoading = false;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly scopes: ScopeService,
    private readonly catalog: CatalogService,
    private readonly delegate: SidebarDelegate,
    private readonly output: vscode.OutputChannel,
    /** Where the view preference lives. globalState, not workspaceState: how a
     *  list is drawn is a habit, not a property of one project. */
    private readonly memento: vscode.Memento,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    // Whatever count is already known: this may be the first resolve in the
    // window, and the badge object did not exist when it was published.
    this.applyBadge();
    // A fresh webview process, which has not said `ready` yet. Re-resolution is
    // routine, not a one-off: without retainContextWhenHidden VS Code disposes a
    // hidden view and resolves a new one when it comes back, so leaving the flag
    // set would fire the next boot's posts into a webview that is not listening.
    this.ready = false;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview')],
    };
    view.webview.html = webviewHtml(view.webview, this.extensionUri, 'sidebar');
    // Down again the moment the view is disposed, not only on the next resolve:
    // between the two, `post` would hand messages to a dead webview instead of
    // holding them for the boot that follows.
    view.onDidDispose(() => {
      this.ready = false;
    });
    view.webview.onDidReceiveMessage((message: SidebarToHost) => {
      guardHandler(this.output, 'sidebar action', () => this.handleMessage(message));
    });
  }

  focusSearch(): void {
    this.post({ type: 'focusSearch' });
  }

  /** Locks (title) or unlocks (null) every action control in the view while a
   *  grim run is in flight anywhere — see notify.ts's onBusyChange. */
  setBusy(busy: string | null): void {
    this.post({ type: 'busy', busy });
  }

  /** Switches the webview's internal tab bar (the activity-bar Updates row). */
  showTab(tab: SidebarState['mode']): void {
    this.post({ type: 'setTab', tab });
  }

  /** A view control fired from the title bar (or the command palette). The
   *  webview owns the state — see the `viewAction` message. */
  viewAction(action: ViewAction): void {
    this.post({ type: 'viewAction', action });
  }

  /** Seeds the search box (deep-link handler) so the query + results show. */
  async seedSearch(query: string): Promise<void> {
    this.query = query;
    await this.refresh();
  }

  private post(message: HostToSidebar): void {
    if (message.type === 'append') {
      // Never held: the pending map keeps one message per type, so a queued
      // append would drop the ones before it. A webview that is not live loses
      // nothing, because its boot replay re-posts every card syncList added.
      if (this.ready) {
        void this.view?.webview.postMessage(message);
      }
      return;
    }
    if (!this.ready && message.type !== 'state') {
      this.pendingPosts.set(message.type, message);
      return;
    }
    void this.view?.webview.postMessage(message);
  }

  /** Public for tests: the webview message entry point. */
  async handleMessage(message: SidebarToHost): Promise<void> {
    switch (message.type) {
      case 'ready': {
        // The webview is live from here. The flag goes up FIRST: the drain
        // below posts through post(), which would otherwise put every message
        // straight back in the map and deliver nothing at all.
        this.ready = true;
        // The stored preference first, before any results land: the webview's
        // own setState is workspace-scoped and dies with the view, so this is
        // what carries density/tree/grouping across a restart. Nothing stored
        // (first ever run) leaves the webview on its own defaults.
        const storedView = this.memento.get<ViewOptions>(VIEW_PREFS_KEY);
        if (storedView) {
          this.post({ type: 'viewPrefs', view: storedView });
        }
        // A freshly booted webview has painted nothing, so the refresh below
        // would open on a skeleton for as long as grim takes — and after a long
        // gap that is a full catalog re-pull from the registries. Replay the
        // round this window already has (VS Code disposes a HIDDEN view; the
        // results it painted are still perfectly good), and
        // keepPaintedOnLoading holds it through the refresh that follows. With
        // no round in memory this is a cold window: the previous one's is on
        // disk, and restoring it is the same idea across a restart.
        if (this.lastReady) {
          this.postReady(this.lastReady);
        } else {
          await this.restoreLastResults();
        }
        // Drain before the refresh — these are the posts that raced the boot.
        const pending = [...this.pendingPosts.values()];
        this.pendingPosts.clear();
        for (const message of pending) {
          this.post(message);
        }
        await this.refresh();
        return;
      }
      case 'search':
        this.query = message.query;
        this.sort = validSort(message.sort);
        await this.refresh();
        return;
      case 'retry-load':
        if (
          Number.isSafeInteger(message.token) &&
          this.loadFailed &&
          this.lastRound?.paging?.token === message.token
        ) {
          this.loadFailed = false;
          this.ensureLoading();
        }
        return;
      case 'refresh':
        await this.refresh({ refresh: true });
        return;
      case 'install': {
        // Installing into an unconfigured project needs grimoire.toml first:
        // `grim add` there errors (not-found, exit 79) before any network, so
        // run `grim init` then `grim add` as one step — mirrors the details
        // host (item 2). projectNeedsInit (not !projectConfigured): a FAILED
        // probe must not trigger init — see the method's doc.
        const needsInit = message.scope === 'project' && (await this.scopes.projectNeedsInit());
        const steps = needsInit ? [initArgs(), addArgs(message.ref)] : [addArgs(message.ref)];
        this.delegate.expireCached(refRepo(message.ref));
        await this.runAction(steps, message.scope, `Installing ${message.ref}…`);
        return;
      }
      case 'uninstall':
        this.forgetInstalled(message.kind, message.name, message.scope);
        await this.runAction(
          [uninstallOrRemoveArgs(message.kind, message.name)],
          message.scope,
          message.kind === 'bundle'
            ? `Removing bundle ${message.name}…`
            : `Uninstalling ${message.name}…`,
        );
        return;
      case 'update':
        this.forgetInstalled(message.kind, message.name, message.scope);
        await this.runAction(
          [updateArgs([message.name])],
          message.scope,
          `Updating ${message.name}…`,
          message.name,
        );
        return;
      case 'complete-install':
        // Materialization drift: `grim install` writes the outputs the record
        // does not cover. NOT `grim update` — that would re-resolve floating
        // tags and roll the lock forward, a version change dressed as a repair.
        // No --force affordance either (offerForcedRetry only appends it for
        // add/update): forcing a whole-lock install would discard local edits
        // to unrelated artifacts. A refusal is named by offerInstallRefusal in
        // runActionInner, which lists the modified artifacts and offers a way in.
        await this.runAction([installArgs()], message.scope, 'Completing install…');
        return;
      case 'switch':
        // Per-scope menu entry: the card supplied the install identity + the
        // grim-validated replacement ref (same trust as the install ref above).
        await switchToReplacement({
          scopes: this.scopes,
          targets: [{ scope: message.scope, kind: message.oldKind, name: message.oldName }],
          replacedBy: message.replacedBy,
          output: this.output,
          suspendWhile: (fn) => this.delegate.suspendWhile(fn),
          onDone: () => this.delegate.refreshAll(),
        });
        return;
      case 'pin':
        await this.delegate.pin(message.ref);
        return;
      case 'visible':
        // The rows on screen ARE the prefetch work list. The force flag belongs
        // to the results round that produced this render, not to the scroll —
        // consumed once, so a later scroll re-probes only what is stale.
        //
        // Validated and bounded first: this list is webview-supplied, and every
        // element becomes a grim spawn and a cache filename. isValidRepo is the
        // same check the deep-link handler uses; the cap is a sanity ceiling
        // well above any viewport, NOT a return of the fixed top-K this branch
        // deliberately removed.
        this.delegate.prefetch(
          (Array.isArray(message.repos) ? message.repos : [])
            .filter((repo) => typeof repo === 'string' && isValidRepo(repo))
            .slice(0, MAX_VISIBLE_REPOS),
          { force: this.consumeForcePrefetch() },
        );
        return;
      case 'pickVersion':
        this.delegate.expireCached(message.repo);
        await this.delegate.pickVersion(message.repo);
        return;
      case 'openDetails':
        this.delegate.openDetails(message.repo, message.mode);
        return;
      case 'copyRepoPath':
        await vscode.env.clipboard.writeText(message.repo);
        void vscode.window.showInformationMessage(`Copied ${message.repo}`);
        return;
      case 'copyShareLink':
        await vscode.env.clipboard.writeText(buildShareLink(vscode.env.uriScheme, message.repo));
        void vscode.window.showInformationMessage(
          `Copied share link for ${artifactName(message.repo)}`,
        );
        return;
      case 'initProject':
        await this.runAction([initArgs()], 'project', 'Initializing grimoire.toml…');
        return;
      case 'installGrim':
        await this.delegate.installGrim();
        return;
      case 'viewFlags':
        // Mirror the webview's view state into context keys so the title bar's
        // toggles can pick their icon (`when: grimoire.view.compact`, …). The
        // state itself stays webview-side; these are a rendering input only.
        await vscode.commands.executeCommand(
          'setContext',
          'grimoire.view.compact',
          message.flags.compact,
        );
        await vscode.commands.executeCommand(
          'setContext',
          'grimoire.view.tree',
          message.flags.tree,
        );
        await vscode.commands.executeCommand(
          'setContext',
          'grimoire.view.grouped',
          message.flags.grouped,
        );
        await vscode.commands.executeCommand(
          'setContext',
          'grimoire.view.expanded',
          message.flags.anyExpanded,
        );
        // Updates neither trees nor groups, so its title bar drops both
        // controls rather than showing toggles whose effect never appears.
        await vscode.commands.executeCommand(
          'setContext',
          'grimoire.view.structured',
          message.flags.structured,
        );
        return;
      case 'viewPrefs':
        // Deliberate switches only (see the message doc) — a twisty click or a
        // tab change never gets here, so the stored preference is exactly what
        // the user last chose.
        await this.memento.update(VIEW_PREFS_KEY, message.view);
        return;
      case 'showGrimInfo':
        // Opens the grim-info modal (registered in extension.ts). Executed as a
        // command rather than routed through the delegate — it is pure
        // diagnostics with no state to plumb back.
        await vscode.commands.executeCommand('grimoire.showGrimInfo');
        return;
      case 'showOutput':
        // Same posture: pure diagnostics, straight to the existing command.
        await vscode.commands.executeCommand('grimoire.showOutput');
        return;
    }
  }

  /** Cache-forget for an action that names an install (kind + name + scope)
   *  rather than a repo: the loaded cards carry that mapping, so no grim call
   *  and no protocol change is needed to find the repo. A card set that no
   *  longer holds the artifact (a stale webview click) simply forgets nothing. */
  private forgetInstalled(kind: string, name: string, scope: Scope): void {
    const cards = [...(this.lastReady?.cards ?? []), ...(this.lastReady?.installed ?? [])];
    const repo = repoForInstall(cards, kind, name, scope);
    if (repo !== null) {
      this.delegate.expireCached(repo);
    }
  }

  /** Runs one or more grim commands in sequence (e.g. init then add), stopping
   *  at the first failure; the failing/last step names the toast and drives
   *  the notice. */
  private async runAction(
    steps: string[][],
    scope: Scope,
    title: string,
    /** Artifact name for stale-lock recovery; set only by per-name update. */
    staleLockName?: string,
  ): Promise<void> {
    // Suspend watchers for the whole action: our own grim writes' events are
    // redundant with the delegate.refreshAll() this ends in.
    await this.delegate.suspendWhile(() => this.runActionInner(steps, scope, title, staleLockName));
  }

  private async runActionInner(
    steps: string[][],
    scope: Scope,
    title: string,
    staleLockName?: string,
  ): Promise<void> {
    const { args, result } = await runWithStatusProgress(title, async () => {
      let outcome!: { args: string[]; result: GrimResult<ActionReport> };
      for (const step of steps) {
        outcome = { args: step, result: await this.scopes.run<ActionReport>(step, scope) };
        if (!outcome.result.ok) {
          break;
        }
      }
      return outcome;
    });
    if (!result.ok) {
      // A stale-lock update offers a full re-resolve (which refreshes itself)
      // instead of the plain error toast.
      if (
        staleLockName !== undefined &&
        (await offerFullUpdate(result, staleLockName, scope, this.scopes, this.output, () =>
          this.delegate.refreshAll(),
        ))
      ) {
        return;
      }
      // No lock yet: offer Run grim lock + retry. Falls through to the refresh.
      if (
        offerLock(result, args, scope, this.scopes, this.output, () => this.delegate.refreshAll())
      ) {
        await this.delegate.refreshAll();
        return;
      }
      // A forceable drift refusal offers an Overwrite confirm; an anchor-escape
      // refusal gets a non-modal notice with no override — both handled instead
      // of the plain error toast below.
      if (
        await offerForcedRetry(result, args, scope, this.scopes, this.output, () =>
          this.delegate.refreshAll(),
        )
      ) {
        return;
      }
      // A refused Complete Install: scope-wide, so there is no Overwrite to
      // offer (forcing would discard edits to artifacts the user never touched)
      // and offerForcedRetry declines it. Name the modified artifacts instead of
      // leaving a bare toast about one the user has never heard of. After
      // offerForcedRetry, so an anchor-escape refusal still takes that branch.
      // Falls through rather than returning: the notice is not awaited, and the
      // refreshAll below is owed either way — a scope-wide install that stopped
      // at a modified artifact may already have materialized the ones before it.
      if (!offerInstallRefusal(result, args, scope, this.scopes, this.output)) {
        // Name the failing step — an init→add sequence can fail halfway.
        // Retry resumes at the failing step: an init that already succeeded
        // must not run again before the add it was a prerequisite for.
        const rest = steps.slice(Math.max(0, steps.indexOf(args)));
        reportGrimFailure(result, this.output, `grim ${args[0]}`, {
          retry: () => this.runAction(rest, scope, title, staleLockName),
        });
      }
    } else {
      // grim >= 0.13.0 reports a refused update as a NORMAL report (exit 65,
      // `refused` on the row), so it lands here rather than in offerForcedRetry
      // above — same Overwrite confirm, different wire shape. Falls through
      // rather than returning: the refusal is partial (the pin moved), so the
      // refreshAll below is owed whether or not the user confirms.
      await offerRefusedRetry(result.value, args, scope, this.scopes, this.output);
      const notice = uninstallNotice(result.value);
      if (notice) {
        void vscode.window.showInformationMessage(`Grimoire: ${notice}`);
      }
    }
    await this.delegate.refreshAll();
  }

  /** Recomputes state and posts it to the webview (state posts are no-ops
   *  until the view resolves; the ready message re-triggers a refresh). */
  async refresh(options: { refresh?: boolean; check?: boolean } = {}): Promise<void> {
    this.postState({ phase: 'loading', items: [], installed: [] });
    // Suppress prefetch-driven logo reposts while a refresh is in flight — a
    // stale ready post would cancel the webview's pending refreshing-footer
    // swap. Counter, not boolean: watcher and manual refreshes overlap.
    const gen = ++this.refreshGen;
    this.refreshing++;
    try {
      await this.doRefresh(options, gen);
    } finally {
      this.refreshing--;
      if (this.refreshing === 0 && this.metaRepostPending) {
        this.metaRepostPending = false;
        void this.repostCardMeta(); // replay the signal this refresh swallowed
      }
      // After the count drains: the walker does not run while a refresh does.
      if (this.refreshing === 0 && this.wantLoading) {
        this.ensureLoading();
      }
    }
  }

  private async doRefresh(
    options: { refresh?: boolean; check?: boolean },
    gen: number,
  ): Promise<void> {
    this.loadFailed = false;
    this.wantLoading = false;
    // `check` (network-verified update/deprecation data) threads to
    // `grim status --check`; the search options below stay as-is.
    //
    // The search does NOT depend on the snapshot — only on the project
    // `grim context` probe inside it, which is what picks project-vs-global
    // scope (projectSearchable). So the two run together: after a long gap
    // grim's own catalog cache has expired and the search goes to the
    // registries, and queueing that behind the status calls is exactly when
    // the sidebar stays blank longest. The cached snapshot answers the scope
    // question for free; only the first refresh of a window pays a probe, and
    // `grim context` is a local config walk, not a network call.
    const cachedSnap = this.scopes.cachedSnapshot();
    const searchable = cachedSnap
      ? projectSearchable(cachedSnap)
      : await this.scopes.projectSearchableProbe();
    const [snap, searched] = await Promise.all([
      this.scopes.snapshot(options),
      this.catalog.search(this.query, {
        ...options,
        projectConfigured: searchable,
        ...(this.sort ? { sort: this.sort } : {}),
      }),
    ]);
    if (gen !== this.refreshGen) {
      return; // a newer refresh started while snapshotting — it owns the state
    }
    if (snap.grimMissing) {
      this.lastUnknown = undefined; // no grim at all is its own state, not a degraded one
      this.lastCatalogIncomplete = false;
      // Cleared, not frozen: unlike an unknown install state, "there is no grim"
      // is a definite answer, and a leftover count would keep pointing at an
      // Updates tab that now renders the no-grim state.
      this.setUpdateCount(0);
      this.postState({ phase: 'no-grim', items: [], installed: [] });
      return;
    }
    // Trust verdict for this round, recorded before the catalog search so every
    // post below carries it — and so a round whose status worked CLEARS it (the
    // banner is last-known, not sticky). ONE source: the render funnel's first
    // `status: null` scope, NOT snap.error — so a probe-failed scope (no error
    // string) still trips the banner, and reason + message can never disagree
    // (both come off the same scope). resolvedExecutable's origin gates which
    // remedy the banner may offer; computed only when there IS an unknown, so a
    // healthy refresh pays no PATH scan.
    const scopeStatus = scopeStatuses(snap);
    const firstUnknown = firstUnknownScope(scopeStatus);
    this.lastUnknown = firstUnknown
      ? {
          message: snap.error ?? `Could not determine the ${firstUnknown.scope} install state.`,
          ...(firstUnknown.unknownReason !== undefined
            ? { reason: firstUnknown.unknownReason }
            : {}),
          origin: this.scopes.resolvedExecutable().origin,
        }
      : undefined;
    // One catalog search feeds both card sets: browse cards straight from the
    // results, installed cards from the snapshot enriched by the same items.
    //
    // The scope the search above guessed only misses when a grimoire.toml
    // appeared or disappeared since the cached snapshot — and then those
    // results are the wrong registry set's, so pay for a second search rather
    // than browsing it.
    const catalogState =
      projectSearchable(snap) === searchable
        ? searched
        : await this.catalog.search(this.query, {
            ...options,
            projectConfigured: projectSearchable(snap),
            ...(this.sort ? { sort: this.sort } : {}),
          });
    if (gen !== this.refreshGen) {
      return; // superseded during the search
    }
    if (catalogState.grimMissing) {
      this.lastUnknown = undefined;
      this.lastCatalogIncomplete = false;
      this.setUpdateCount(0); // same definite answer as the snapshot's own no-grim above
      this.postState({ phase: 'no-grim', items: [], installed: [] });
      return;
    }
    // Read the registry set off the scope the search ACTUALLY used, not global:
    // a project with its own `[[registries]]` browses those, and reporting
    // global's set made the view name registries it never read (and miss the
    // ones it did). Falls back to global when project scope has no context —
    // the same fallback searchScopeFor itself makes.
    const searchScope = searchScopeFor(snap.projectFolder, projectSearchable(snap));
    const searchContext =
      (searchScope === 'project' ? snap.project?.context : undefined) ?? snap.global?.context;
    const defaultRegistry = searchContext?.default_registry;
    this.lastDefaultRegistry = defaultRegistry ? registryUrlHost(defaultRegistry) : undefined;
    this.lastRegistries = (searchContext?.registries ?? []).map((r) => ({
      alias: r.alias,
      oci: r.url,
      // grim's kind vocabulary is open; anything that is not the index kind is
      // treated as a plain registry, which is the prefix-matchable case.
      kind: r.kind === 'index' ? ('index' as const) : ('registry' as const),
      isDefault: r.default,
      ...(r.authenticated === true ? { authenticated: true } : {}),
    }));
    const authed = authenticatedHosts(searchContext?.registries ?? []);
    // Default registry host, so a stored credential for it (many users are
    // docker-logged-in to ghcr.io, the default) doesn't lock-mark every card.
    const defaultRegistryHost = this.lastDefaultRegistry ?? null;
    this.cardInputs = { authed, defaultRegistryHost };
    const { cards, installed } = await this.buildCardSets(catalogState.items, scopeStatus);
    if (gen !== this.refreshGen) {
      return; // superseded during logo enrichment — don't clobber newer state
    }
    // A failed status call (snap.error) means install state is unknown — the
    // cards were built from an UNKNOWN status list and would lie "Install" on
    // installed artifacts. The catalog itself is fine, though, so browsing
    // stays available: the state posts `installStateUnknown` and the webview
    // renders a persistent banner, drops every install/update affordance, and
    // says so on the Updates/Installed tabs instead of reading as empty.
    // Blanking the whole view (the old behavior) made one stale binary look
    // like a broken extension.
    //
    // Those cards still must not become lastReady, and the badge stays
    // untouched — clearing it off unknown data is the same lie in miniature.
    // (lastReady may then be an OLDER, healthy round; a later logo repost of it
    // still carries this.lastUnknown, so it repaints with the banner up and the
    // affordances suppressed rather than as a clean, fully-trusted 'ready'.)
    // Gate on the render funnel, not snap.error: a project-probe failure
    // synthesizes a status:null scope WITHOUT setting snap.error, and its cards
    // are just as untrusted — storing them as lastReady or recomputing the badge
    // from a single known scope would undercount updates the banner says are
    // unavailable.
    const round: ReadyResult = {
      cards,
      installed,
      snap,
      syncedAt: catalogState.syncedAt,
      ...(catalogState.paging ? { paging: catalogState.paging } : {}),
    };
    this.lastRound = round;
    if (firstUnknown === undefined) {
      this.lastReady = round;
      // Fire-and-forget: a globalState write that fails is a slower next boot,
      // never a broken refresh. Gated on the same firstUnknown check as
      // lastReady — a round built from an unknown install state must not be
      // what the next window paints.
      void this.persistResults(this.lastReady).catch((error) =>
        this.output.appendLine(`sidebar results persist failed: ${String(error)}`),
      );
      // Off the scopes, not off `installed` — the same one derivation activation
      // publishes from (see webview/model.ts updateCount). The two used to be
      // separate expressions that agreed only because catalog items happen not
      // to touch any field hasUpdate reads.
      this.setUpdateCount(updateCount(scopeStatus));
    }
    // A catalog failure is the one that still has nothing to show: its cards
    // come from a possibly-empty result set, so it keeps the error phase.
    //
    // An EMPTY result set out of a scope grim could not read is the same
    // nothing-to-show wearing a friendlier face. `grim search` reports a source
    // it cannot load as a stderr warning and still exits 0 with the rows it did
    // manage — so a grim older than the config or the catalog cache on disk
    // answers "0 results" where the honest answer is "I could not read your
    // setup". Rendering that as "No results" is what made an old grim look like
    // an empty registry. The contradicting evidence is already in this same
    // round: the search scope's own `grim context` probe failed, or the binary
    // is below the floor. Gated on an empty list, so a scope that still
    // returned rows keeps browsing them.
    const searchProbeFailed =
      searchScope === 'project'
        ? snap.projectProbeFailed === true
        : snap.globalProbeFailed === true;
    const scopeUnusable = searchProbeFailed || firstUnknown?.unknownReason === 'too-old';
    const emptyFromBrokenScope = catalogState.items.length === 0 && scopeUnusable;
    const catalogError =
      catalogState.error ??
      (emptyFromBrokenScope
        ? (snap.error ?? 'grim could not read this scope — the catalog is unavailable.')
        : undefined);
    // grim answered, but a registry could not be read in full — a source did
    // not load, or its listing stopped early — so the rows on screen are a
    // subset of the catalog by an unknown amount. Recorded here, not passed per
    // post, so it survives the next round's loading post rather than blinking
    // out and back on every watcher-driven refresh.
    //
    // Only a SUCCESSFUL search moves it, in either direction. A search that
    // failed outright says nothing about whether the registry came back, and
    // clearing the mark on it would take the warning down on exactly the round
    // that had the least evidence for it. A refetch in flight moves it not at
    // all — the verdict stands until a clean answer replaces it.
    if (catalogState.error === undefined) {
      this.setIncomplete(catalogState.incomplete);
    }
    if (catalogError !== undefined) {
      // Other refresh triggers can race a watcher-driven one and carry the same
      // error; notifyError's dedupe collapses them to one popup.
      notifyError(`Grimoire: ${dialogText(catalogError, 1000)}`, {
        dedupe: true,
        actions: CATALOG_ERROR_ACTIONS,
      });
    }
    this.postState({
      phase: catalogError !== undefined ? 'error' : 'ready',
      items: cards,
      installed,
      ...(catalogError !== undefined ? { error: catalogError } : {}),
      // A registry could not be read in full — the rows on screen are a subset
      // of the catalog by an unknown amount. Not an error (there IS something
      // to browse) and not silence either.
      // The status failure itself rides this.lastUnknown (stamped by postState).
      // The banner is persistent, so it needs no toast of its own — that would
      // re-fire on every refresh for as long as the failure persists.
      syncedAt: catalogState.syncedAt,
      snapshot: snap,
      ...(catalogState.paging ? { paging: catalogState.paging } : {}),
    });
    // Installed artifacts the loaded pages do not hold fill in from a local
    // lookup, after the first paint so the lookups never delay it.
    if (catalogError === undefined && firstUnknown === undefined && catalogState.paging) {
      void this.enrichInstalled(installed, gen);
    }
    // A failed search leaves the previous list in the catalog, and the walker
    // must not keep loading it under an error screen. Not gated on hasMore: a
    // page that landed after the snapshot above may have finished the list, and
    // only the walker's first sync posts the rows this round missed.
    this.wantLoading = catalogError === undefined && catalogState.paging !== undefined;
    // The webview reports which rows are actually on screen and that drives the
    // sweep from here on ('visible' above). Seeding the first screenful anyway
    // costs one superseded queue — the generation guard drops it as soon as the
    // real viewport lands — and keeps logos filling if a webview never reports.
    // Skip on error results.
    if (catalogError === undefined) {
      // An explicit refresh/check re-resolves the cached describes too: they are
      // where an index-backed row's version comes from, and a TTL-fresh entry
      // would otherwise outlive several deliberate refreshes.
      this.forcePrefetch = options.refresh === true || options.check === true;
      this.delegate.prefetch(
        cards.slice(0, SEED_SWEEP).map((c) => c.repo),
        { force: this.forcePrefetch },
      );
    }
  }

  /** Authenticated hosts and default registry of the last round, so a page
   *  loaded later builds its cards exactly as that round did. */
  private cardInputs: { authed: Set<string>; defaultRegistryHost: string | null } = {
    authed: new Set(),
    defaultRegistryHost: null,
  };

  /** Browse cards for `items`, enriched from the details cache. */
  private async buildBrowseCards(
    items: Parameters<typeof buildCards>[0],
    scopeStatus: ScopeStatus[],
  ): Promise<CardVM[]> {
    const { authed, defaultRegistryHost } = this.cardInputs;
    const cards = buildCards(items, scopeStatus, authed, defaultRegistryHost);
    await this.enrichCards(cards);
    return cards;
  }

  /** Installed cards for one round. They borrow catalog fields from every row
   *  seen this session, not only the loaded page: a typed query or an unloaded
   *  page would otherwise strip the description, rating and source alias off an
   *  installed card. */
  private async buildInstalledSet(scopeStatus: ScopeStatus[]): Promise<CardVM[]> {
    const { authed, defaultRegistryHost } = this.cardInputs;
    // Both scopes' installs; the webview slices Updates (outdated) and the
    // Installed tab's SCOPE toggle client-side.
    const installed = buildInstalledCards(
      this.catalog.knownItems(),
      scopeStatus,
      authed,
      defaultRegistryHost,
    );
    await this.enrichCards(installed);
    return installed;
  }

  private async buildCardSets(
    items: Parameters<typeof buildCards>[0],
    scopeStatus: ScopeStatus[],
  ): Promise<{ cards: CardVM[]; installed: CardVM[] }> {
    const cards = await this.buildBrowseCards(items, scopeStatus);
    return { cards, installed: await this.buildInstalledSet(scopeStatus) };
  }

  /** Starts loading the live list's remaining pages, or asks the loop already
   *  running to re-check. */
  private ensureLoading(): void {
    if (this.walker) {
      this.walkAgain = true;
      return;
    }
    this.walker = this.walk().finally(() => {
      this.walker = null;
    });
  }

  /** Follows a successful read's verdict. Each new set of lines goes to the
   *  output channel once: the footer's "Click to see which" opens it, and a
   *  capped source writes nothing to stderr, so this is the only place that
   *  names it. */
  private setIncomplete(lines: string[] | undefined): void {
    this.lastCatalogIncomplete = lines !== undefined;
    const key = lines?.join('\n') ?? '';
    if (key !== this.loggedIncomplete) {
      this.loggedIncomplete = key;
      for (const line of lines ?? []) {
        this.output.appendLine(`sidebar: incomplete results — ${line}`);
      }
    }
  }

  /** Loads the pages after the first, one at a time, and posts each as it
   *  lands. Pauses while the view is not live or a refresh runs (the refresh
   *  that follows restarts it), and stops on a failed page until Retry. A newer
   *  list supersedes the page in flight, which then appends nothing. */
  private async walk(): Promise<void> {
    do {
      this.walkAgain = false;
      await this.syncList(); // catch up with rows loaded before this loop began
      while (this.ready && this.refreshing === 0 && !this.loadFailed && this.catalog.hasMore()) {
        const result = await this.catalog.loadNext();
        if (result.error !== undefined) {
          this.output.appendLine(`sidebar: loading results failed: ${result.error}`);
          if (!result.shadow) {
            this.loadFailed = true;
            await this.syncList(); // posts paging.failed; the loaded rows stay
            break;
          }
          // Shadow: the list on screen stands and its mark is not a verdict to
          // follow. A dropped reload changes nothing the view shows; a failed
          // re-read means the catalog stopped waiting on the loader, so the
          // sync below posts that it has no more to load.
        } else if (!result.superseded) {
          this.setIncomplete(result.incomplete); // same rule as the first page
        }
        await this.syncList();
      }
    } while (this.walkAgain);
  }

  /** Brings the webview's copy of the live list up to the catalog's: builds
   *  cards for the rows it lacks and posts only those. The one place rounds
   *  grow; idempotent, so the walker may call it after every page and again at
   *  its start. Each await is followed by a re-check, because a refresh may
   *  replace the round meanwhile — the later sync catches up. */
  private async syncList(): Promise<void> {
    const round = this.lastRound;
    if (!round?.paging || this.refreshing > 0) {
      return;
    }
    const live = this.catalog.paging();
    if (live && live.token !== round.paging.token) {
      await this.swapList(); // the reload replaced the list: one full post
      return;
    }
    if (!live) {
      return;
    }
    const from = round.paging.loaded;
    const rows = this.catalog.rowsFrom(from);
    const scopeStatus = scopeStatuses(round.snap);
    const cards = rows.length > 0 ? await this.buildBrowseCards(rows, scopeStatus) : [];
    // Installed borrows from every row seen, so it is rebuilt once, when the
    // list is complete and `known` covers the catalog.
    const finishing = round.paging.hasMore && !live.hasMore;
    const installed = finishing ? await this.buildInstalledSet(scopeStatus) : undefined;
    if (
      this.lastRound !== round ||
      this.refreshing > 0 ||
      round.paging.loaded !== from ||
      this.catalog.paging()?.loaded !== from + rows.length
    ) {
      return;
    }
    const offset = round.cards.length;
    const paging = { ...live, ...(this.loadFailed ? { failed: true as const } : {}) };
    // A reload loading behind the list on screen moves none of this.
    if (
      cards.length === 0 &&
      !installed &&
      this.lastCatalogIncomplete === this.postedCatalogIncomplete &&
      JSON.stringify(paging) === JSON.stringify(round.paging)
    ) {
      return;
    }
    round.cards.push(...cards);
    round.paging = paging;
    if (installed) {
      round.installed = installed;
    }
    this.postAppend(round, offset, cards, installed);
  }

  /** Rebuilds the last round from the list that just replaced the one on screen
   *  and posts it whole; the cards cannot be appended, they replace. */
  private async swapList(): Promise<void> {
    const base = this.lastRound;
    const gen = this.refreshGen;
    if (!base) {
      return;
    }
    const catalogState = this.catalog.state();
    const { cards, installed } = await this.buildCardSets(
      catalogState.items,
      scopeStatuses(base.snap),
    );
    if (gen !== this.refreshGen || this.refreshing > 0 || this.lastRound !== base) {
      return; // a newer round owns the view
    }
    const rebuilt: ReadyResult = {
      cards,
      installed,
      snap: base.snap,
      syncedAt: base.syncedAt,
      ...(catalogState.paging ? { paging: catalogState.paging } : {}),
    };
    // A round built from an unknown install state stays out of lastReady here
    // too; postReady stamps the banner on the repost either way.
    if (this.lastReady === base) {
      this.lastReady = rebuilt;
    }
    this.lastRound = rebuilt;
    this.postReady(rebuilt);
  }

  private postAppend(
    round: ReadyResult,
    offset: number,
    cards: CardVM[],
    installed?: CardVM[],
  ): void {
    if (!round.paging) {
      return;
    }
    this.postedCatalogIncomplete = this.lastCatalogIncomplete;
    this.postChunks(round.paging, offset, cards, installed);
  }

  /** Posts `cards` (and, when given, the Installed set) as appends whose arrays
   *  hold at most MAX_POST_CARDS rows, so no message makes the webview or this
   *  host handle a huge list at once. Every chunk carries the real paging, if
   *  the list has any; all but the last are marked `more`, so the webview paints
   *  once, on the last. The Installed set rides the last chunks: it replaces the
   *  set in the first of them and continues it after, `installedFrom` rows in
   *  when the state already holds the head of it. At least one append goes out,
   *  because a paging or installed change can arrive with no cards. */
  private postChunks(
    paging: PagingState | undefined,
    offset: number,
    cards: CardVM[],
    installed?: CardVM[],
    installedFrom = 0,
  ): void {
    const parts = (rows: number): number => Math.ceil(rows / MAX_POST_CARDS);
    const installedParts = installed ? Math.max(parts(installed.length), 1) : 0;
    const total = Math.max(parts(cards.length), installedParts, 1);
    for (let i = 0; i < total; i++) {
      const inInstalled = i - (total - installedParts);
      const rows =
        installed && inInstalled >= 0
          ? installed.slice(inInstalled * MAX_POST_CARDS, (inInstalled + 1) * MAX_POST_CARDS)
          : undefined;
      const at = installedFrom + inInstalled * MAX_POST_CARDS;
      this.post({
        type: 'append',
        offset: offset + Math.min(i * MAX_POST_CARDS, cards.length),
        cards: cards.slice(i * MAX_POST_CARDS, (i + 1) * MAX_POST_CARDS),
        ...(paging ? { token: paging.token, paging } : {}),
        ...(rows ? { installed: rows, ...(at > 0 ? { installedOffset: at } : {}) } : {}),
        catalogIncomplete: this.lastCatalogIncomplete,
        ...(i < total - 1 ? { more: true as const } : {}),
      });
    }
  }

  /** Looks up the catalog row of installed artifacts the loaded pages lack. */
  private async enrichInstalled(installed: CardVM[], gen: number): Promise<void> {
    const missing = [...new Set(installed.map((card) => card.repo))]
      .filter((repo) => this.catalog.row(repo) === null && !this.catalog.looked(repo))
      .slice(0, MAX_INSTALLED_LOOKUPS);
    let resolved = false;
    for (const repo of missing) {
      if (gen !== this.refreshGen) {
        return;
      }
      resolved = (await this.catalog.lookup(repo)) !== null || resolved;
    }
    const round = this.lastRound;
    if (resolved && gen === this.refreshGen && this.refreshing === 0 && round?.paging) {
      const rebuilt = await this.buildInstalledSet(scopeStatuses(round.snap));
      if (gen === this.refreshGen && this.refreshing === 0 && this.lastRound === round) {
        round.installed = rebuilt;
        this.postAppend(round, round.cards.length, [], rebuilt);
      }
    }
  }

  /** The single write point for the outdated count that rolls up into the
   *  activity-bar icon's number — which must mean "updates available", not
   *  "artifacts installed". Cleared at zero. Also the only writer of
   *  `grimoire.updatesAvailable`, the key gating the conditional Update All
   *  toolbar icon, so badge and icon cannot disagree.
   *
   *  The count is held here and re-applied from resolveWebviewView, because a
   *  WebviewView's badge only exists once VS Code resolves the view (deferred
   *  until it first becomes visible): in a window where Grimoire was never
   *  opened there is no badge to show a count on, and opening it later must not
   *  wait for the next refresh to get one. */
  setUpdateCount(count: number): void {
    if (count === this.badgeCount) {
      // Every refresh publishes a count, and most refreshes publish the same
      // one — a watcher storm would otherwise fire a context-key command per
      // event for no visible change.
      return;
    }
    this.badgeCount = count;
    void vscode.commands.executeCommand('setContext', 'grimoire.updatesAvailable', count > 0);
    this.applyBadge();
  }

  /** Test seam: the count currently published (0 = no badge). */
  updateCount(): number {
    return this.badgeCount;
  }

  private applyBadge(): void {
    if (!this.view) {
      return;
    }
    // One wording for the count, shared with the Updates tab's own heading —
    // "1 available" hanging over "1 update available" reads as two counts in
    // two different units.
    this.view.badge =
      this.badgeCount > 0
        ? {
            value: this.badgeCount,
            tooltip:
              this.badgeCount === 1 ? '1 update available' : `${this.badgeCount} updates available`,
          }
        : undefined;
  }

  /** Sets card.logoUri and — for a card the catalog gave no version — its
   *  latestVersion from the details cache (misses stay codicon tiles / blank).
   *
   *  The version fallback is what makes index-backed rows show a version at all:
   *  `grim search` reports null `version`/`latest_tag` for every repo behind an
   *  index (a phone book carries no tags), so the row's only source is the live
   *  describe the prefetch already caches. A catalog-supplied version always
   *  wins — it is the same round's answer, not a snapshot of an older one.
   *
   *  ponytail: rides the existing prefetch, so it reaches its top-K and honors
   *  grimoire.prefetchDetails. Rows past that ceiling stay blank — give them a
   *  describe-only sweep if the catalogs get big enough to notice. */
  private consumeForcePrefetch(): boolean {
    const force = this.forcePrefetch;
    this.forcePrefetch = false;
    return force;
  }

  private async enrichCards(cards: CardVM[]): Promise<void> {
    if (cards.length === 0) {
      return;
    }
    applyCardMeta(cards, await this.delegate.cachedCardMeta(cards.map((c) => c.repo)));
  }

  /** Stores the round just painted so the NEXT window can paint it before grim
   *  answers. Only the unfiltered browse round is written: a keystroke round is
   *  neither what a boot restores nor worth a disk write per character. The
   *  write is skipped when the blob is byte-identical to the stored one, the
   *  same discipline rememberChecks uses (scopes.ts) — which here catches the
   *  repeat rounds, a search that failed and reposted the same items: a round
   *  that really searched carries a fresh `syncedAt` and does write. */
  private async persistResults(ready: ReadyResult): Promise<void> {
    if (this.query !== '') {
      return;
    }
    const blob: PersistedResults = {
      folder: this.scopes.projectFolder() ?? null,
      query: this.query,
      cards: stripLogos(ready.cards.slice(0, MAX_PERSISTED_CARDS)),
      installed: stripLogos(ready.installed),
      snap: ready.snap,
      syncedAt: ready.syncedAt,
      registries: this.lastRegistries,
      defaultRegistry: this.lastDefaultRegistry ?? null,
    };
    const stored = this.memento.get<unknown>(LAST_RESULTS_KEY);
    if (stored !== undefined && JSON.stringify(stored) === JSON.stringify(blob)) {
      return;
    }
    await this.memento.update(LAST_RESULTS_KEY, blob);
  }

  /** Paints the PREVIOUS window's round before grim answers — the cold-window
   *  half of the boot replay. Restored only for the same workspace folder and
   *  the same (empty) query it was saved under: another folder browses another
   *  registry set. The install state in it is last session's, so the post is
   *  marked `stale` — the webview keeps the action affordances suppressed and
   *  shows a progress bar until the refresh behind it lands. */
  private async restoreLastResults(): Promise<void> {
    const stored = this.memento.get<unknown>(LAST_RESULTS_KEY);
    if (!isPersistedResults(stored)) {
      return;
    }
    if (stored.folder !== (this.scopes.projectFolder() ?? null) || stored.query !== this.query) {
      return;
    }
    // The details cache is independent of this blob and never older than it:
    // the logos were stripped before storing, and a version that landed after
    // the save is the newer answer.
    await this.enrichCards(stored.cards);
    await this.enrichCards(stored.installed);
    if (this.refreshing > 0 || this.lastReady) {
      return; // a real round landed during the reads — it owns the state
    }
    this.lastRegistries = stored.registries;
    this.lastDefaultRegistry = stored.defaultRegistry ?? undefined;
    // Deliberately NOT assigned to lastReady: this round was never verified in
    // this session, and lastReady is the healthy-round marker a logo repost
    // re-posts WITHOUT the stale flag.
    this.postReady(stored, { stale: true });
  }

  /** Re-enriches the last ready result's cards and reposts WITHOUT the loading
   *  flash — pops in logos and versions as prefetches land (debounced by the
   *  prefetcher). */
  async repostCardMeta(): Promise<void> {
    if (this.refreshing > 0) {
      this.metaRepostPending = true; // replayed when the refresh drains
      return;
    }
    const ready = this.lastReady;
    if (!ready) {
      return; // nothing painted yet — the first ready post enriches from cache
    }
    await this.enrichCards(ready.cards);
    await this.enrichCards(ready.installed);
    // Re-check after the await gap: a refresh may have started (or replaced
    // lastReady) while the logo reads were in flight — posting now would emit
    // a stale ready state that cancels the webview's refreshing footer.
    if (this.refreshing > 0) {
      this.metaRepostPending = true;
      return;
    }
    if (this.lastReady !== ready) {
      return; // a newer ready post already enriched from the same cache
    }
    this.postReady(ready);
  }

  /** Re-posts an already-computed round as `ready` — no grim call, no loading
   *  flash. `stale` marks a round restored from disk, whose install state has
   *  not been verified in this session yet (see postState's `stale`). */
  private postReady(ready: ReadyResult, options: { stale?: boolean } = {}): void {
    const paging = ready.paging;
    this.postState({
      phase: 'ready',
      items: ready.cards,
      installed: ready.installed,
      syncedAt: ready.syncedAt,
      snapshot: ready.snap,
      ...(options.stale === true ? { stale: true } : {}),
      ...(paging ? { paging } : {}),
    });
  }

  private postState(partial: {
    phase: SidebarState['phase'];
    items: SidebarState['items'];
    installed: SidebarState['installedItems'];
    error?: string;
    syncedAt?: number | null;
    snapshot?: Snapshot;
    stale?: boolean;
    paging?: SidebarState['paging'];
  }): void {
    const snap = partial.snapshot;
    this.postedCatalogIncomplete = this.lastCatalogIncomplete;
    // A list past the bound posts as a head state plus appends, whether or not
    // grim pages it: the bound is about the size of one message.
    const overflow =
      partial.items.length > MAX_POST_CARDS || partial.installed.length > MAX_POST_CARDS;
    const projectName = snap?.projectFolder
      ? (snap.projectFolder.split(/[\\/]/).pop() ?? null)
      : null;
    const state: SidebarState = {
      phase: partial.phase,
      // The wire mode is always 'browse' (`items` are the browse cards); the
      // webview re-stamps the active tab before rendering (model.ts viewForTab).
      mode: 'browse',
      query: this.query,
      items: overflow ? partial.items.slice(0, MAX_POST_CARDS) : partial.items,
      installedItems: overflow ? partial.installed.slice(0, MAX_POST_CARDS) : partial.installed,
      scopes: {
        projectOpen: snap?.projectFolder !== undefined,
        // snap can be undefined here (posted before a snapshot exists, e.g. the
        // 'loading' phase); keep the pre-existing false default in that case.
        projectConfigured: snap ? projectSearchable(snap) : false,
        projectName,
      },
      registries: this.lastRegistries,
      defaultRegistry: this.lastDefaultRegistry ?? null,
      syncedAt: partial.syncedAt ?? null,
      now: Date.now(),
      ...(partial.stale === true ? { stale: true } : {}),
      ...(partial.paging ? { paging: partial.paging } : {}),
      ...(this.lastCatalogIncomplete ? { catalogIncomplete: true } : {}),
      round: this.refreshGen,
      ...(partial.error !== undefined ? { error: partial.error } : {}),
      // Every post carries the current trust verdict — loading, ready and logo
      // repost alike. One source, so no post can silently drop it.
      ...(this.lastUnknown !== undefined
        ? {
            installStateUnknown: this.lastUnknown.message,
            ...(this.lastUnknown.reason !== undefined
              ? { installStateUnknownReason: this.lastUnknown.reason }
              : {}),
            ...(this.lastUnknown.origin !== undefined
              ? { installStateUnknownOrigin: this.lastUnknown.origin }
              : {}),
          }
        : {}),
    };
    this.post({ type: 'state', state, ...(overflow ? { more: true as const } : {}) });
    if (overflow) {
      const moreInstalled = partial.installed.slice(MAX_POST_CARDS);
      this.postChunks(
        partial.paging,
        state.items.length,
        partial.items.slice(MAX_POST_CARDS),
        moreInstalled.length > 0 ? moreInstalled : undefined,
        state.installedItems.length,
      );
    }
  }
}
