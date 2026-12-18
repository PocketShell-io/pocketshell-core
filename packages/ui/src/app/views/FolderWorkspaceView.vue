<script setup lang="ts">
// FolderWorkspaceView: everything scoped to ONE project FOLDER, rendered in
// the host workspace's right pane. It replaces SessionWorkspaceView, which was
// scoped to one session.
//
// The tab bar is the whole idea:
//
//   [ main ] [ import ] [ main 2 ] [ Files ] [+]
//
// one tab per tmux session in the folder, then one or more Files tabs, session
// tabs first. A session tab IS a terminal — there is no sub-navigation inside
// one, because the Conversation view that used to compete for that space has
// been deleted.
//
// Four structural notes, three of them inherited from the view this replaces
// because the reasons have not changed:
//
//   - ONE TerminalView PER SESSION TAB the user has visited, all of them left
//     mounted, only the active one shown. Main keeps a tmux client per session
//     and holds it for the life of the tab (src/main/ssh/TmuxClientPool.ts), so
//     each pane already holds its own session's screen and moving between tabs
//     is a `v-show` and nothing else — no SSH, no redraw, no bytes.
//
//     This is the reverse of what this file said until now, and the reason is
//     measured. One re-pointed TerminalView meant every tab click cost a
//     `tmux switch-client` exec plus a full-screen repaint over SSH: p50 210 ms
//     on the user's host when it worked, and it mostly did not, falling back to
//     a ~2 s re-join. A switch cannot be made to feel like changing tabs in an
//     editor, because an editor does not ask another machine for the tab.
//
//     Panes are mounted LAZILY — a tab gets its TerminalView the first time it
//     is selected, never before. Mounting one while hidden would have xterm's
//     FitAddon measure a 0x0 box and push its 2x1 minimum at the remote.
//   - The terminals stay mounted (`v-show`, not `v-if`) while a Files tab is
//     showing; unmounting one would close its SSH shell and drop the attach.
//   - Identity and tabs share ONE bar, for the 40px of window it gives back to
//     the pane.
//   - `.workspace-body` is the composer's stage: the card floats over the tab
//     content inside it rather than docking below, so no composer state can
//     change the terminal's row count.
//
// The composer is mounted ONCE, outside `.tab-body` and never behind a `v-if`,
// so a tab switch cannot cost a draft. It follows the ACTIVE SESSION TAB — its
// per-session record is keyed on the session name, so switching session tabs
// swaps the draft and switching back restores it.
//
// The bar itself — the strip, the rename field, the drag, the `+` and the tab
// menu — is components/WorkspaceTabBar.vue, with its styles carried alongside.
// The script clusters moved the same way: the tab model, panes, identities,
// selection and Files tabs to useWorkspaceTabs, and the window chords to
// useWorkspaceChords; the workspace memory, rename, launch, stop and reveal
// were already composables of their own.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type VNode } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { registerWorkspaceFocus, unregisterWorkspaceFocus } from '../workspaceFocus';
import {
  registerTabActions,
  tabActionRowsFor,
  unregisterTabActions,
  type TabActionRow,
} from '../workspaceTabActions';
import { useConnectionStore } from '../stores/connection';
import { useSessionsStore } from '../stores/sessions';
import { useProjectsStore } from '../stores/projects';
import { useFilesStore } from '../stores/files';
import { useComposerStore } from '../stores/composer';
import { useSettingsStore } from '../stores/settings';
import { useShellsStore } from '../stores/shells';
import { api } from '../ipc';
import TerminalView from '../components/TerminalView.vue';
import UsageView from './UsageView.vue';
import PortPanelView from './PortPanelView.vue';
import PromptComposer from '../components/PromptComposer.vue';
import FilesView from './FilesView.vue';
import LaunchSessionDialog from '../components/LaunchSessionDialog.vue';
import WorkspaceTabBar from '../components/WorkspaceTabBar.vue';
import BarErrorStrip from '../components/BarErrorStrip.vue';
import StopSessionDialog from '../components/StopSessionDialog.vue';
import ExtensionSlot from '../components/ExtensionSlot.vue';
import type { Box } from '@pocketshell/core/shared/popupPlacement';
import type { WorkspaceTab } from '@pocketshell/core/shared/workspaceTabs';
import { composerAgentKind } from '@pocketshell/core';
import { normalisePart } from '@pocketshell/core';
import { absoluteRemoteFolder, vscodeHostToken } from '@pocketshell/core/shared/vscodeDeepLink';
import { errorMessage } from '@pocketshell/core/shared/errors';
import { recordDiagDetail } from '../diag';
import { UNTRACKED_PATH } from '../sessionGrouping';
import {
  closeMaintenanceTool,
  isMaintenanceFolder,
  isMaintenanceIdentity,
  maintenanceCommandFor,
  maintenanceKindOf,
  maintenanceToolsFor,
} from '../maintenance';
import { useFolderTree } from '../folderTree';
import { useWorkspaceMemory } from '../useWorkspaceMemory';
import { useSessionRename } from '../useSessionRename';
import { useSessionLaunch } from '../useSessionLaunch';
import { useSessionStop } from '../useSessionStop';
import { useWorkspaceReveal } from '../useWorkspaceReveal';
import { useWorkspaceTabs } from '../useWorkspaceTabs';
import { useWorkspaceChords } from '../useWorkspaceChords';
import { useLayoutClass } from '../layoutClass';
import { terminalLiftPx } from '../terminalLift';

const route = useRoute();
const router = useRouter();
const connection = useConnectionStore();
const sessions = useSessionsStore();
const projects = useProjectsStore();
const files = useFilesStore();
const composer = useComposerStore();
const settings = useSettingsStore();
const shells = useShellsStore();
const { folders, allFolders } = useFolderTree();

/**
 * The folder key from the route — `~/git/dtc-website`.
 */
const folderKey = computed(() => String(route.params['folder'] ?? ''));

/** The host alias from the route — the stable identity the tab state keys on. */
const hostAlias = computed(() => String(route.params['name'] ?? ''));

/**
 * The remembered tab state — Files tabs, selection, selection history, the
 * hand-arranged order — and the persistence and restore machinery behind it.
 * The state and its why-comments live in useWorkspaceMemory.ts; the bar below
 * derives from these refs.
 */
const memory = useWorkspaceMemory({
  folderKey,
  hostAlias,
  routedTab: () => route.query['tab'] as string | undefined,
  // Lazy by contract: only the commands read these, never setup — the bar they
  // resolve through is derived from the refs this call returns.
  getActiveTab: () => activeTab.value,
  focusActiveTab,
});
const { selected, mru, tabOrder, writeTabOrder, loadFolderState, persist } = memory;

/**
 * The folder node this workspace is showing, out of the same grouping the
 * panel renders.
 *
 * Read from the same projection as the session panel rather than filtering
 * sessions on `path`. The shared projection is where `~/git/foo` and
 * `/home/me/git/foo` are folded into one key, where a session with no cwd
 * becomes a folder of its own, and where a sibling-inferred path has already
 * been applied. Keeping one computed list for both surfaces prevents the
 * panel from showing a folder whose workspace has a different set of tabs.
 */
const folder = computed(() => folders.value.find((dir) => dir.key === folderKey.value) ?? null);

/** The maintenance workspace — a hidden root whose one pane is a tool, not a session. */
const isMaintenance = computed(() => isMaintenanceFolder(folderKey.value));

/** The folder's real path, or null when it names no directory — an untracked
    session's pseudo-folder, or the maintenance root, whose pane runs in `~`
    by being a login shell's own cwd. */
const folderPath = computed(() => {
  if (isMaintenance.value) return null;
  const path = folder.value?.path ?? folderKey.value;
  return path === UNTRACKED_PATH ? null : path;
});

/** The folder's session rows: the names a new session here must not land on. */
const folderSessions = computed(() => (folder.value?.rows ?? []).map((row) => row.session));

/**
 * The tab model — the bar, the panes behind the session tabs, the identities
 * that key them, selection, and the Files tabs — moved whole, comments and
 * all, to ../useWorkspaceTabs.ts.
 */
const {
  tabs,
  activeTab,
  activeSession,
  sessionTabTitle,
  tabMark,
  terminalSession,
  terminalIdentity,
  openPanes,
  terminalPanes,
  toolViewPanes,
  summary,
  activeSessionMeta,
  sessionMeta,
  aplexerRefFor,
  identityFor,
  terminalRefs,
  setTerminalRef,
  captureable,
  captureTitle,
  captureActivePane,
  terminalDockContext,
  selectTab,
  goToTab,
  selectAfterClose,
  addFilesTab,
  onOpenInNewTab,
  closeFilesTab,
} = useWorkspaceTabs({
  folder,
  folderKey,
  folderPath,
  hostAlias,
  allFolders,
  followToFolder: (target, session) => {
    // `void`: an aborted or superseded navigation is not an error here.
    void router.replace({
      name: 'folder',
      params: { name: hostAlias.value, folder: target },
      query: { tab: session },
    });
  },
  sessions,
  files,
  memory,
  focusActiveTab,
});

// The last close while standing in the workspace is an exit: an empty bar
// under a route that names no directory has no honest empty state. Every
// surface closes through the same tool list; this watcher owns only the exit.
watch(
  () => maintenanceToolsFor(hostAlias.value).length,
  (count) => {
    if (count === 0 && isMaintenanceFolder(folderKey.value)) {
      void router.push({ name: 'host-sessions', params: { name: hostAlias.value } });
    }
  },
);

/** A tool tab's ×: close the tool it names. The exit case is the watcher above. */
function onToolClose(tab: Extract<WorkspaceTab, { kind: 'tool' }>): void {
  const kind = maintenanceKindOf(tab.id);
  if (kind) closeMaintenanceTool(hostAlias.value, kind);
}

/**
 * The engine recorded host-side for the active session, narrowed to what the
 * composer can route to. An agent session gets the slash-command catalog, a
 * shell never does.
 */
const agentKind = computed(() => composerAgentKind(summary.value?.agentKind));

onMounted(async () => {
  loadFolderState();
  // Deep-linking straight to a folder (or a reload) can leave the stores empty,
  // and both matter here: without the session list there are no tabs at all,
  // and the home value feeds the panel's path labels.
  if (connection.connectionId) {
    if (!sessions.sessions.length) await sessions.refresh(connection.connectionId);
    await projects.ensureHome(connection.connectionId);
  }
});

watch(folderKey, () => {
  cancelRename();
  addAnchor.value = null;
  createError.value = null;
  // The dialog is bound to the OUTGOING folder's path; leaving it open would
  // let a confirm create a session in the folder we just left.
  launching.value = false;
  // A launch armed for the folder we are leaving must not fire a message into
  // the folder we are arriving at.
  cancelPendingLaunch();
  loadFolderState();
});

// The terminal-reveal half of the workspace: watching the files store's parked
// request and routing it to the right Files tab, with a dedicated tab for a
// target outside the folder. The decision records live in
// useWorkspaceReveal.ts; the handlers it closes over are declared below.
useWorkspaceReveal({
  files,
  projects,
  folderKey,
  folderPath,
  tabs,
  getActiveTab: () => activeTab.value,
  selected,
  persist,
  onOpenInNewTab,
  addFilesTab,
});

/**
 * Put the keyboard where the user just looked.
 *
 * Clicking a tab left focus on the tab BUTTON, so the first keystroke went to
 * the button and the user had to click a second time, into the pane, before
 * typing worked. That is the same defect bc86cf7 fixed for the composer, whose
 * comment says it plainly: without it "the feature would have looked broken
 * from the first try". It matters more here because `typingOpensComposer`
 * means a keystroke in a focused terminal is supposed to OPEN the composer with
 * that character in it — a feature that simply never fires if the terminal was
 * not focused, which is exactly the case the user hits first.
 *
 * `nextTick` because the pane that should take focus may not be rendered yet:
 * a session tab visited for the first time is mounted by this very selection.
 *
 * A FILES tab hands focus to its own surface rather than to nothing, so arrow
 * keys work on the tree without a second click — but only through the same
 * ref-and-ask shape used for terminals, so there is ONE path here and the
 * hotkeys below cannot diverge from the click. The Files pane declines the
 * focus when an editor is open with unsaved content: moving the caret out of a
 * dirty buffer to a tree the user did not ask for would be worse than doing
 * nothing, and that judgement belongs to the pane that knows it is dirty.
 */
async function focusActiveTab(): Promise<void> {
  await nextTick();
  const tab = activeTab.value;
  if (!tab) return;
  if (tab.kind === 'session') {
    terminalRefs.get(identityFor(tab.session))?.focus();
    return;
  }
  filesRef.value?.focus?.();
}

/**
 * The host workspace asks for this when the user clicks THIS folder's row in
 * the panel while already inside it: there is no navigation to arrive with
 * (same folder, same route), but the click is still "take me to this
 * workspace", so the keyboard lands the way a fresh arrival's does. Registered
 * for the mount's lifetime (workspaceFocus.ts) — the one channel the host may
 * use, and unmounting it must revoke. The wrapper is one function handed to
 * both ends so the slot can tell its own registration from any other, and it
 * stays `void`: the registry's contract is a synchronous ask.
 */
const requestFocus = (): void => {
  void focusActiveTab();
};
onMounted(() => registerWorkspaceFocus(requestFocus));
onBeforeUnmount(() => unregisterWorkspaceFocus(requestFocus));

// ---------------------------------------------------------------------------
// Rename
// ---------------------------------------------------------------------------
// The field state, the commit, and adoptRenamedSession's one-tick move live in
// useSessionRename.ts. What stays here is the field's DOM: focusing it once on
// mount, and the live character normalisation on input.

const {
  renaming,
  renameText,
  renameError,
  beginRename,
  cancelRename,
  commitRename,
} = useSessionRename({
  connection,
  sessions,
  projects,
  composer,
  aplexerRefFor,
  identityFor,
  openPanes,
  terminalRefs,
  selected,
  terminalSession,
  terminalIdentity,
  mru,
  tabOrder,
  writeTabOrder,
  persist,
});

/**
 * Focus the rename field, once, as it mounts.
 *
 * The `autofocus` attribute is no good here — the browser honours it only for
 * an element present at page load and silently ignores one a framework inserts
 * later — but a FUNCTION ref is no good either: Vue invokes it on every
 * re-render of its owner, not only at mount, and this component re-renders on
 * every keystroke (`renameText` feeds the field). A re-invoked `focus()` is a
 * harmless no-op, but the `select()` that makes typing replace the old name
 * would re-select the whole field after every character, and the next
 * keystroke would overwrite it — one letter per keystroke, the last one
 * winning. `@vnode-mounted` runs exactly once per mount, which is the whole
 * behaviour wanted: the keyboard lands with the old name pre-picked, and
 * typing from there on is the user's.
 */
function onRenameFieldMounted(vnode: VNode): void {
  const el = vnode.el;
  if (el instanceof HTMLInputElement) {
    el.focus();
    el.select();
  }
}

/**
 * Rewrite the characters a session name could not keep AS THE USER TYPES —
 * but only those: `normalisePart`, not the full `sanitisePart`, because the
 * edge trim cannot run per keystroke. A `-` is typed at the END of the field
 * first, and a live trailing-strip ate it on landing, which made `foo-bar`
 * untypable (it arrived as `foobar`). The commit still sanitises through
 * `renamedSessionName`'s `sanitisePart`, so a name that merely ends in `-`
 * commits trimmed — visible on the tab the moment the field closes — and
 * every other keystroke leaves on screen exactly what will be committed.
 */
function onRenameInput(event: Event): void {
  const el = event.target as HTMLInputElement;
  const cleaned = normalisePart(el.value);
  if (cleaned !== el.value) el.value = cleaned;
  renameText.value = cleaned;
}


// ---------------------------------------------------------------------------
// Creating a session in this folder
// ---------------------------------------------------------------------------
// The launch pipeline — the dialog state, the wait for the new session's PTY,
// the deadline, the session panel's parked hand-off, and the create itself —
// lives in useSessionLaunch.ts. What stays here is the `+` menu's anchor,
// which the create and the Files-tab item share, and the error strip, which
// this cluster and the rename's fill.

/**
 * The `+` menu's anchor box, or null when it is shut.
 *
 * A measured rect rather than a boolean, because the menu is teleported out of
 * the tab strip and positioned `fixed`. It has to be: the strip scrolls
 * horizontally, which makes it clip vertically too, and the original
 * `position: absolute; top: 100%` dropdown was laid out exactly at that clip
 * edge — invisible, which is why the user reported that clicking `+` did
 * nothing. See src/shared/popupPlacement.ts for the measurement.
 */
const addAnchor = ref<Box | null>(null);

const { launching, createError, openLaunchDialog, cancelPendingLaunch, createSession } =
  useSessionLaunch({
    connection,
    projects,
    sessions,
    shells,
    tabs,
    getActiveTab: () => activeTab.value,
    sessionMeta,
    folderPath,
    folderSessions,
    selected,
    persist,
    goToTab,
    focusActiveTab,
    addAnchor,
  });

// The window chords live in ../useWorkspaceChords.ts; the call itself sits
// under the stop machinery below, because the close chord's wiring reads
// `stopping` — see `closeActiveTab` there.

/**
 * What the strip under the tab bar shows: the rename's refusal when there is
 * one, otherwise the create's.
 *
 * A refused rename used to surface only as a tooltip on the field and a 1px
 * border tint — a user who pressed Enter and got a host-side refusal saw a
 * field that just stayed there, subtly red, with nothing on screen saying why.
 * Worst on the `@blur` commit, where the field is not even focused any more,
 * so there was nothing to hover and nothing to read. A refused CREATE has been
 * a visible sentence in this strip all along ("a failed create is a sentence,
 * not a dialog" — see `.bar-error` below), and a refused rename is the same
 * shape of news about the same bar, so it borrows the strip rather than
 * growing a second one. The field keeps its `.invalid` tint — the strip says
 * WHY, the tint says WHERE.
 *
 * Rename wins when both are somehow set (a failed create left its sentence up
 * and the user then started a rename that also failed): the rename field is
 * the edit that is open NOW, so its complaint is the one the user can act on.
 */
const barError = computed(() => renameError.value ?? createError.value);

/**
 * Clear the strip by hand. Until now the sentence persisted until the next
 * action or a folder switch — tolerable for the short refusals, but the
 * launch-timeout remedy runs to three lines and otherwise sat there for the
 * life of the folder. Both sources are cleared, not just the one showing:
 * the button's promise is "make this strip go away", and leaving the other
 * message queued behind the first would have the strip survive its own
 * dismissal.
 */
function dismissBarError(): void {
  createError.value = null;
  renameError.value = null;
}

/**
 * The `+`'s click, relayed from the bar with the button's measured rect. The
 * open/close decision stays in this file because the anchor state does — the
 * launch composable closes the menu through the same ref.
 */
function toggleAddMenu(box: Box | null): void {
  if (addAnchor.value) {
    addAnchor.value = null;
    return;
  }
  if (box) addAnchor.value = { left: box.left, top: box.top, width: box.width, height: box.height };
}

/**
 * The bar menu's Redraw, relayed: the pane handles live in this file's
 * `terminalRefs`, keyed by the identity the menu resolved while the row stood.
 */
function redrawFromIdentity(identity: string): void {
  terminalRefs.get(identity)?.resyncDisplay();
}

/**
 * The aplexer address the tab menu's Copy address item offers for [name] —
 * the immutable UUID, which survives the renames "Rename…" performs and is
 * what `a attach` and every machine call prefer. Null is the tmux answer (the
 * bare name needs no copying to be addressable) and hides the item; an
 * aplexer row whose id has not landed hides it too, rather than copying a
 * half address.
 */
function sessionAddressFor(name: string): string | null {
  return aplexerRefFor(name)?.aplexerId ?? null;
}

/**
 * The bar menu's Copy address, relayed: put the session's aplexer id on the
 * clipboard. A denied clipboard is swallowed, not a strip-worthy failure —
 * the same policy copying a path out of the Files tree keeps.
 */
async function copySessionAddress(address: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(address);
  } catch {
    // The id stays available in the next session's own menu; nothing on
    // screen depended on the copy landing.
  }
}

/** "New Files tab" from the `+` menu: shut the menu, then mint the tab. */
function addFilesFromMenu(): void {
  addAnchor.value = null;
  addFilesTab();
}

// ---------------------------------------------------------------------------
// Open in VS Code
// ---------------------------------------------------------------------------

/**
 * Hand the OS the deep link that makes VS Code desktop open THIS folder over
 * its Remote-SSH extension (docs/ARCHITECTURE.md §10).
 *
 * This handler sends two validated FIELDS and main builds the `vscode://`
 * URL — the update:open rule, and the reason no URL is assembled here. The
 * host token is the `~/.ssh/config` alias when the host has one: Remote-SSH
 * dials by resolving the token through that same file, so port, key and
 * ProxyJump all arrive intact. A manually entered host goes as `user@host`,
 * which carries no port — the one thing a deep link cannot say, and the
 * reason a non-default port wants a config entry (shared/vscodeDeepLink.ts
 * records the whole format). The folder goes absolute, because the URL's
 * path is resolved server-side with no shell in front of it: a literal
 * `~/git/foo` would look for a directory NAMED `~`.
 *
 * The button is hidden when the workspace has no real path (an untracked
 * session's pseudo-folder), and when the platform omits the editors
 * capability — the deep link's host token is only as good as the user's
 * LOCAL ~/.ssh/config, which a browser cannot see — so the refusals below
 * are edge-conditions, not UI states.
 */
async function openInVsCode(): Promise<void> {
  const editors = api.editors;
  const path = folderPath.value;
  const host = connection.activeHost;
  if (path === null || !host || !connection.connectionId || !editors) return;
  let absolute = absoluteRemoteFolder(path, projects.home);
  if (absolute === null) {
    // The null can be premature: the ref is only as good as the last
    // mount-time resolution, which may still be in flight (the session list
    // refreshes first) or may have failed once — the store does not cache
    // failures. One await makes a `~/`-spelled folder openable on the very
    // click that needs it; an absolute path never gets here.
    const home = await projects.ensureHome(connection.connectionId);
    absolute = absoluteRemoteFolder(path, home);
  }
  if (absolute === null) {
    // Two dead ends worth telling apart: a tilde path whose anchor never
    // landed (transient — the next click retries), and a path no deep link
    // can carry at all (relative, or another user's `~x`).
    const reason =
      path.startsWith('~')
        ? `the remote $HOME could not be resolved${projects.homeError ? ` (${projects.homeError})` : ''}`
        : 'the path is neither absolute nor home-spelled';
    recordDiagDetail('editor', `No absolute path to open in VS Code for "${path}": ${reason}.`, {});
    return;
  }
  try {
    await editors.openVsCode({ hostToken: vscodeHostToken(host), path: absolute });
  } catch (e) {
    // The OS may have nothing registered for the scheme (VS Code without
    // Remote-SSH, or no VS Code). Visible in the strip, reason in the log.
    recordDiagDetail('editor', `Could not open VS Code: ${errorMessage(e)}`, {});
  }
}

// ---------------------------------------------------------------------------
// The session tab's context menu, and stopping a session
// ---------------------------------------------------------------------------

/**
 * The kill machinery — the named confirmation, the busy latch, and
 * confirmStop's three-piece teardown — lives in useSessionStop.ts. The menu
 * and the `×` (in the bar component) only ever arm it.
 */
const { stopping, stopBusy, confirmStop } = useSessionStop({
  connection,
  projects,
  sessions,
  composer,
  aplexerRefFor,
  identityFor,
  sessionMeta,
  openPanes,
  createError,
  selectAfterClose,
});

/**
 * `Ctrl+F4` — the `×`, on the keyboard, keeping the `×`'s two meanings: a
 * Files tab closes outright, a session tab ARMS the stop — the same named
 * confirmation the `×` and the menu open, never the kill itself, because the
 * one control that can destroy a live process must say so and ask.
 */
function closeActiveTab(tab: WorkspaceTab): void {
  if (tab.kind === 'files') closeFilesTab(tab.id);
  else if (tab.kind === 'session') stopping.value = tab.session;
  // A tool pane has no session to stop and no close of its own — it lives
  // exactly while its workspace is on screen.
}

/**
 * The window chords — `Ctrl+[` / `Ctrl+]`, `Ctrl+Shift+R`, `Ctrl+N`,
 * `Ctrl+F4` — live in ../useWorkspaceChords.ts and register themselves here
 * for the mount's lifetime. Nothing is re-implemented at a second path: the
 * rename chord shares the tab menu's `beginRename`, the close chord shares
 * the `×`'s two meanings through `closeActiveTab` above.
 */
useWorkspaceChords({
  renaming,
  tabs,
  activeTab,
  settings,
  goToTab,
  createSession,
  beginRename,
  closeTab: closeActiveTab,
});

/**
 * The front tab's actions for the compact host overflow sheet (the host view
 * owns the ⋮ but not the tab model — workspaceTabActions.ts). The same
 * handlers the tab menu and the `×` use: Stop arms the named confirm dialog.
 */
const tabActionRows = (): readonly TabActionRow[] => {
  const rows = [...tabActionRowsFor(activeTab.value, {
    rename: beginRename,
    stop: (session) => {
      stopping.value = session;
    },
    closeFiles: closeFilesTab,
    closeTool: onToolClose,
  })];
  if (captureable.value) rows.unshift({ id: 'copy-screen', label: 'Copy terminal text', run: captureActivePane });
  if (folderPath.value !== null && api.editors !== undefined) {
    rows.unshift({ id: 'open-editor', label: 'Open folder in VS Code', run: openInVsCode });
  }
  return rows;
};
onMounted(() => registerTabActions(tabActionRows));
onBeforeUnmount(() => unregisterTabActions(tabActionRows));

/**
 * Whether the terminal should withhold printable keystrokes instead of sending
 * them to the shell. The halves of the condition live
 * here rather than in either component: the SETTING is app-level, and "only
 * while the composer is closed" is a fact about the composer.
 *
 * `terminalOwnsTyping` is the short-draft hand-off: the composer just
 * put its draft at the shell prompt, so typing belongs to the pane until the
 * composer is summoned again — re-catching the next keystroke would fight the
 * text it just put there. Opening the panel clears the flag in the store, so
 * this returns on its own.
 */
const interceptTyping = computed(
  () =>
    settings.typingOpensComposer &&
    composer.mode === 'hidden' &&
    !composer.terminalOwnsTyping &&
    activeTab.value?.kind === 'session',
);

/** A keystroke the terminal withheld: it belongs in the draft, not the shell. */
function onTyped(text: string): void {
  composerRef.value?.typeInto(text);
}

/**
 * Ctrl+V at the terminal: the clipboard belongs in the composer, not the shell.
 * The terminal cancelled the chord and withheld the bytes; what the clipboard
 * holds and whether to stage it are the composer's questions, so an EVENT is
 * routed rather than the contents — the composer's `onPaste` owns that path.
 * Deliberately NOT gated on the composer being closed or unsuppressed: an
 * explicit Ctrl+V is a summons, like Ctrl+`, so it lifts a dismissal.
 */
function onPasteIntoComposer(): void {
  void composerRef.value?.pasteFromSystemClipboard();
}

/**
 * A file dropped on the terminal pane routes to the composer for staging, the
 * same join the paste chords use. The File objects must ride the event — a
 * DataTransfer is dead once the drop event returns, so the composer cannot
 * re-read them the way it re-reads a clipboard — but nothing else crosses:
 * opening, naming, mime fallback and the single-flight upload are all the
 * composer's, through the one `stageFiles` path every other entry point uses.
 */
function onDropIntoComposer(dropped: File[]): void {
  void composerRef.value?.acceptDroppedFiles(dropped);
}

/** Put the keyboard back in the pane after a key or button closed the composer. */
function onFocusTerminal(): void {
  if (activeTab.value?.kind !== 'session') return;
  const identity = terminalIdentity.value;
  if (identity) terminalRefs.get(identity)?.focus();
}

/**
 * On a phone the open composer card covers the bottom of the terminal, which
 * is where the cursor and an agent's prompt are. The terminal VIEW is lifted
 * by the card's cover instead (a transform: the pane keeps its size, so the
 * remote terminal is never resized and nothing redraws). The top rows slide
 * under the tab body's clip; closing the card drops the view back. Wider
 * layouts keep the card floating over an unmoved terminal, as before.
 */
const layoutClass = useLayoutClass();
const tabBodyEl = ref<HTMLElement | null>(null);
const terminalAreaEl = ref<HTMLElement | null>(null);
const composerCardTop = ref<number | null>(null);
/** The active terminal's cursor-row bottom as if the view were NOT lifted (viewport px). */
const cursorBottom = ref<number | null>(null);
function onCursorBottom(identity: string, px: number | null): void {
  if (identity !== terminalIdentity.value) return;
  if (px === null || !tabBodyEl.value || !terminalAreaEl.value) {
    cursorBottom.value = null;
    return;
  }
  // The area's layout top is the tab body's; any difference is the lift
  // applied right now, which the report includes and the rule must not.
  const applied = tabBodyEl.value.getBoundingClientRect().top - terminalAreaEl.value.getBoundingClientRect().top;
  cursorBottom.value = px + applied;
}
watch(terminalIdentity, (identity) => {
  cursorBottom.value = null;
  if (identity) void nextTick(() => terminalRefs.get(identity)?.reportCursorBottom?.());
});
const terminalLift = computed(() =>
  terminalLiftPx({
    layout: layoutClass.value,
    sessionTab: activeTab.value?.kind === 'session',
    cardTop: composerCardTop.value,
    paneBottom: tabBodyEl.value ? tabBodyEl.value.getBoundingClientRect().bottom : null,
    cursorBottom: cursorBottom.value,
  }),
);

/** Same reasoning as `terminalRefs`, for the composer, whose `typeInto` the terminal feeds. */
const composerRef = ref<{
  typeInto: (text: string) => void;
  pasteFromSystemClipboard: () => Promise<void>;
  acceptDroppedFiles: (files: File[]) => Promise<void>;
} | null>(null);
/**
 * The Files pane, for {@link focusActiveTab}.
 *
 * Optional `focus` in the type rather than required: this is a `.vue` default
 * export, so the instance type is `any` at the call site and a required member
 * would be checked against nothing anyway. Written as optional so the call
 * reads as what it is — an ask, which the pane may decline.
 */
const filesRef = ref<{ focus?: () => void } | null>(null);

</script>

<template>
  <div class="folder-workspace">
    <!-- The bar — strip, rename field, drag, the `+` menu and the tab menu —
         is WorkspaceTabBar.vue, styles carried with it. Everything it renders
         announces through events; everything it needs arrived as props. -->
    <WorkspaceTabBar
      :tabs="tabs"
      :active-tab-id="activeTab?.id ?? null"
      :renaming="renaming"
      :rename-text="renameText"
      :rename-error="renameError"
      :add-anchor="addAnchor"
      :session-tab-title="sessionTabTitle"
      :tab-mark="tabMark"
      :identity-for="identityFor"
      :address-for="sessionAddressFor"
      :vs-code="folderPath !== null && api.editors !== undefined"
      :addable="!isMaintenance"
      :captureable="captureable"
      :capture-title="captureTitle"
      @select="selectTab"
      @begin-rename="beginRename"
      @commit-rename="commitRename"
      @cancel-rename="cancelRename"
      @rename-field-mounted="onRenameFieldMounted"
      @rename-input="onRenameInput"
      @stop="stopping = $event"
      @close-files="closeFilesTab"
      @close-tool="onToolClose"
      @launch="openLaunchDialog"
      @add-files="addFilesFromMenu"
      @add-toggle="toggleAddMenu"
      @add-menu-close="addAnchor = null"
      @redraw="redrawFromIdentity"
      @copy-address="copySessionAddress"
      @reorder="writeTabOrder"
      @open-vs-code="openInVsCode"
      @copy-screen="captureActivePane"
    >
      <template #navigation><slot name="workspace-navigation" /></template>
      <template v-if="$slots['workspace-actions']" #actions><slot name="workspace-actions" /></template>
    </WorkspaceTabBar>

    <!-- Create and rename refusals share this one strip — components/
         BarErrorStrip.vue carries the markup, the styles and the
         mousedown rule; this view owns the `barError` state and the dismiss. -->
    <BarErrorStrip :message="barError" @dismiss="dismissBarError" />

    <div class="workspace-body">
      <div ref="tabBodyEl" :class="['tab-body', { lifted: terminalLift > 0 }]">
        <!-- One terminal per visited session tab, all kept mounted. Hiding
             rather than re-pointing is what makes a tab switch instant, and
             keeping them mounted while a Files tab shows is what stops a tab
             switch dropping an attach. The v-for is over the PANE RECORDS, not
             the tabs, and the key is the record's stable id: a tab's own id is
             the session name, so keying on it would read a rename as "one pane
             gone, another appeared" and pay a full re-join for a relabel.
             `terminalPanes` filters the records against the live identities, so
             a pane whose session is killed on the host — or left behind on the
             folder just navigated away from — stops rendering. The match is by
             the workspace-qualified identity, never the bare name: two
             workspaces' `main` tabs must not show each other's terminal. -->
        <!-- The COMMAND tool pane (the maintenance workspace's htop) shows under the same rule; it binds bare + command instead of a session (maintenance.ts). A VIEW tool's pane mounts its component in the second v-for. -->
        <div
          ref="terminalAreaEl"
          class="terminal-area"
          v-show="activeTab?.kind === 'session' || activeTab?.kind === 'tool'"
          :style="terminalLift > 0 ? { transform: `translateY(-${terminalLift}px)` } : undefined"
          :data-terminal-lift="terminalLift"
        >
          <div
            v-for="pane in terminalPanes"
            :key="pane.id"
            v-show="pane.identity === terminalIdentity"
            class="terminal-slot"
          >
            <TerminalView
              v-if="connection.connectionId"
              :ref="(el) => setTerminalRef(pane.identity, el)"
              :connection-id="connection.connectionId"
              :session-key="pane.identity"
              :bare="isMaintenanceIdentity(pane.identity)"
              :command="maintenanceCommandFor(pane.identity)"
              :session-name="isMaintenanceIdentity(pane.identity) ? undefined : pane.session"
              :backend="sessionMeta.get(pane.session)?.backend"
              :workspace="sessionMeta.get(pane.session)?.workspace"
              :aplexer-id="sessionMeta.get(pane.session)?.aplexerId"
              :intercept-typing="
                !isMaintenanceIdentity(pane.identity) &&
                interceptTyping &&
                pane.identity === terminalIdentity
              "
              @typed="onTyped"
              @paste-into-composer="onPasteIntoComposer"
              @drop-into-composer="onDropIntoComposer"
              @cursor-bottom="(px: number | null) => onCursorBottom(pane.identity, px)"
            />
          </div>
          <!-- A VIEW tool's pane: the workspace mounts the tool's component
               instead of a terminal — the kind decides which (the same
               maintenance.ts table the rows and tabs render from). Same
               lifetime rules as a command tool's pane — kept mounted, shown
               by identity — so switching back to a tool tab is the same view
               with its data, not a remount. No terminal ref: there is nothing
               here for focusActiveTab to focus, and its lookup already
               tolerates that. -->
          <div
            v-for="pane in toolViewPanes"
            :key="pane.id"
            v-show="pane.identity === terminalIdentity"
            class="terminal-slot tool-view-slot"
          >
            <UsageView
              v-if="connection.connectionId && maintenanceKindOf(pane.identity) === 'usage'"
            />
            <PortPanelView
              v-else-if="connection.connectionId && maintenanceKindOf(pane.identity) === 'ports'"
            />
          </div>
          <!-- extensions.ts `terminal.dock`: nothing contributed, nothing drawn. -->
          <ExtensionSlot v-if="terminalDockContext" name="terminal.dock" :context="terminalDockContext" />
        </div>

        <FilesView
          ref="filesRef"
          v-if="activeTab?.kind === 'files' && connection.connectionId"
          :key="activeTab.id"
          :start-path="activeTab.path ?? undefined"
          :root-path="folderPath ?? undefined"
          :session-key="activeTab.id"
          @open-in-new-tab="onOpenInNewTab"
        />

        <!-- No tabs at all. Most often this is just a folder with nothing in
             it — the ordinary entry state now that no Files tab is seeded —
             and it is also where a killed-off session list or an outlived deep
             link lands. There is exactly one useful thing to do here, so the
             empty state IS the create affordance. It opens the same dialog the
             `+` does rather than starting a bare shell, so there is ONE way to
             create a session in a folder and it is the one that can also start
             an agent; browsing files without a session stays on the `+` menu.
             Held off while the session list is still loading, so a deep link
             does not announce "nothing is running" a beat before the tabs
             arrive. -->
        <div v-if="!tabs.length && !sessions.loading" class="empty">
          <p class="muted">{{ folderPath ?? folderKey }}</p>
          <p class="muted">nothing is running in this folder</p>
          <button class="btn-ghost" @click="openLaunchDialog">Start a session here</button>
        </div>
      </div>

      <!-- The prompt composer FLOATS over the tab content rather than docking
           below it. Mounted once, v-show (never v-if) so a tab switch cannot
           cost the user a draft. It follows the ACTIVE SESSION TAB. -->
      <div
        v-if="connection.connectionId && activeSession"
        v-show="activeTab?.kind === 'session'"
        class="composer-dock"
      >
        <PromptComposer
          ref="composerRef"
          :connection-id="connection.connectionId"
          :session-name="activeSession"
          :backend="activeSessionMeta?.backend"
          :workspace="activeSessionMeta?.workspace"
          :aplexer-id="activeSessionMeta?.aplexerId"
          :agent-kind="agentKind"
          :connected="connection.state === 'connected'"
          @focus-terminal="onFocusTerminal"
          @card-top="(top: number | null) => (composerCardTop = top)"
        />
      </div>
    </div>

    <!-- THE ONLY DESTRUCTIVE CONFIRMATION IN THIS APP — components/
         StopSessionDialog.vue, which carries the naming and the aiming
         rules; the state and the kill stay here (useSessionStop). -->
    <StopSessionDialog
      :session="stopping"
      :busy="stopBusy"
      @close="stopping = null"
      @confirm="confirmStop"
    />

    <!-- Nothing is created until `confirm` fires, so Escape, the backdrop and
         Cancel all cost the user exactly nothing. -->
    <LaunchSessionDialog
      v-if="launching"
      :folder-path="folderPath"
      :folder-label="folder?.label ?? folderKey"
      :sessions="folderSessions"
      @confirm="createSession"
      @close="launching = false"
    />
  </div>
</template>

<style scoped>
.folder-workspace {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;

  /* The gap between the floating composer and this pane's edges — what makes
     it read as hovering rather than as a bar welded to the window. Declared
     here rather than in App.vue's :root because it describes THIS pane's
     relationship with the composer, and custom properties inherit, so
     PromptComposer reads the same number without being handed it. */
  --composer-inset: var(--sp-3);
}
/* A failed create is a sentence, not a dialog: the tab bar is still usable and
   the message is about the one action that did not happen. A failed rename
   rents the same line now, for the same reason (see `barError` in the script).
   The strip's own markup and styles are components/BarErrorStrip.vue. */
.workspace-body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  /* Containing block for .composer-dock, which is positioned against it. */
  position: relative;
}
/*
 * NO ROOM IS RESERVED FOR THE COMPOSER, and the terminal is sized once by the
 * pane. That is what keeps opening, closing, dragging and resizing the card
 * free of an SSH window-change and a remote tmux reflow. See the same block in
 * the view this replaced; the reasoning is unchanged.
 */
.tab-body {
  display: flex;
  flex: 1;
  min-height: 0;
}
/* The lifted terminal's top rows slide out of view here, not over the bar. */
.tab-body.lifted {
  overflow: hidden;
}
.terminal-area {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column; /* a contributed dock sits under the visible slot */
}
/*
 * One per live session pane; all but one are `display: none`, so the visible
 * one takes the whole area. `min-width`/`min-height: 0` because a flex item
 * defaults to its content size, and an xterm canvas could then grow but never
 * shrink.
 */
.terminal-slot {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
}
.empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--sp-2);
  font-size: var(--fs-300);
}
.empty p {
  margin: 0;
}

/* ---- the composer floats over the tab content --------------------------- */
/*
 * Why an overlay and not a docked row: docked, the composer was a flex sibling
 * of the tab body, so every open, close and resize changed the terminal's pixel
 * height — which changes its ROW COUNT, which is an SSH window-change the
 * remote tmux has to redraw and reflow for. Typing a prompt should not reflow
 * the session behind it.
 *
 * Why the dock is the WHOLE body and not a strip at the bottom: because the
 * card MOVES. Every clamp in src/shared/composerGeometry.ts is measured against
 * this element.
 */
.composer-dock {
  position: absolute;
  /* INSET rather than padded. An absolutely positioned child resolves its
     offsets against its containing block's PADDING box, so padding here would
     not have held the card off the pane's edges — and insetting the dock itself
     makes `right: 0; bottom: 0` mean "the resting corner". */
  inset: var(--composer-inset);
  z-index: 5;
  pointer-events: none;
}
@media (max-width: 640px) {
  .folder-workspace {
    --composer-inset: 0px;
  }
}
</style>
