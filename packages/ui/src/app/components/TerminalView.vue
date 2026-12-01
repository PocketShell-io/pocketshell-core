<script setup lang="ts">
// TerminalView: an xterm.js terminal attached to an SSH shell channel.
//
// On mount it asks main for the PTY that should be on screen and wires
// xterm <-> the shell:
//   - shell stdout bytes -> xterm.write
//   - xterm user input   -> shell.input
//   - xterm resize       -> shell.resize
// On unmount it closes the shell.
//
// The MECHANICS of all of that — asking main for the PTY, adopting or
// switching it, binding the byte/exit streams, keeping the far end's geometry
// true, the parse-stall and drift repairs, the reconcile probe loop — live in
// src/renderer/terminalPane.ts, the pane's controller. This component owns
// what a view owns: the xterm instance and its addons, the DOM events,
// clipboard and drop gestures, the input policy, and the DECISIONS about when
// the PTY opens and closes (mount, unmount, session or connection change).
//
// ONE OF THESE PER SESSION TAB, and staying mounted is the whole point. For a
// tmux session it calls `shell.attachSession`, and main answers with a PTY that
// belongs to that session for as long as the tab lives
// (src/main/ssh/TmuxClientPool.ts). Anything else (a bare shell) still goes
// through `shell.open`.
//
// The workspace keeps a TerminalView mounted for every session tab the user has
// visited and merely HIDES the inactive ones, so switching tabs moves no bytes
// and asks the host nothing: each xterm already holds its own session's screen.
// What this replaced was one TerminalView re-pointed by `session-key`, which
// cost a `tmux switch-client` exec plus a full-screen repaint over SSH on every
// click — p50 210 ms on the user's own host, and most attempts failed outright
// and paid a full re-join instead.
//
// `session-key` therefore no longer changes underneath a folder-workspace pane,
// but the watcher on it stays: nothing here assumes it is fixed, and a caller
// with a genuinely re-pointable pane still needs it.
//
// The ask-then-adopt order in showTarget stays too. It costs nothing, and it
// is what stops a re-attach closing a PTY main was about to hand back.
//
// Clipboard: a drag always selects IN THIS PANE — plain or Shift+drag alike
// (terminalMouseSelection.ts forces that even while the remote owns the
// mouse) — and copies on mouse-up (see onDocumentMouseUp). ALT+drag — and a
// tmux keyboard yank — select in tmux instead, and the yank comes back as
// OSC 52 (see the handler in onMounted and shared/osc52.ts). RIGHT-CLICK pastes into the shell. Neither paste
// CHORD does — Ctrl/Cmd-V and Ctrl/Cmd-Shift-V are both claimed for the
// prompt composer and leave as `paste-into-composer` (see onCustomKey). The
// MIDDLE click does nothing at all (see onTerminalAuxClick): xterm's own
// middle-click paste would feed the clipboard to the shell silently.
// Ctrl+Shift+Y / Ctrl+Shift+B copy the pane itself as text — terminalCapture.ts.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Terminal, type IDisposable, type ITerminalOptions } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { applyUnicode11Widths } from '../terminalUnicode';
import AppIcon from '@ui/components/AppIcon.vue';
import { useRouter } from 'vue-router';
import { useShellsStore } from '../stores/shells';
import { useConnectionStore } from '../stores/connection';
import { createPathLinkProvider, createUrlLinkProvider } from '../terminalLinks';
import { LinkHoverPainter } from '../terminalLinkHover';
import { decodeOsc52SetClipboard } from '@pocketshell/core';
import { forceLocalMouseSelection } from '../terminalMouseSelection';
import { captureChord, captureTerminalText, type CaptureScope } from '../terminalCapture';
import { copyToClipboard, pasteFromClipboard } from '../terminalClipboard';
import { useSettingsStore } from '../stores/settings';
import { DEFAULT_MONO_STACK, monoStackFor, remeasureAfterFontLoad, terminalFontSizeFor } from '@ui/fonts';
import { fontProfile } from '../fontProfile';
import { useLayoutClass } from '../layoutClass';
import { resolveTheme } from '@ui/themes';
import { isTypingKey } from '@pocketshell/core/shared/composerText';
import { isShortcut } from '@pocketshell/core/shared/shortcuts';
import { usePaneIdentity } from '../paneIdentity';
import { recordDiagDetail } from '../diag';
import { TerminalPane } from '../terminalPane';
import { createTerminalInputOwnership, mayRestoreTerminalFocus } from '../terminalInputOwnership';
import type { ConnectionId } from '@pocketshell/core';
import '@xterm/xterm/css/xterm.css';

// The PTY this component owns is published to the shells store so other
// surfaces — the prompt composer, first of all — can write to the same pane.
// The open/close DECISIONS deliberately stay with this component (the
// controller only executes them); see the header comment of stores/shells.ts
// for why.
const shells = useShellsStore();
// Typography is a user setting; the two values in TERMINAL_OPTIONS are only
// its defaults. See packages/ui/src/fonts.ts.
const settings = useSettingsStore();

/**
 * The compact (phone) layout gets its own font size and full-width cells
 * (#3157): Termius' density on the same phone is ~58 columns, and every
 * pixel of gutter is a column lost. `--term-padding` shrinks to 2px at the
 * sides (the style block below) and xterm's scrollbar reservation — which
 * FitAddon subtracts from the width even though the scrollbar only overlays
 * the pane while a swipe scrolls it — shrinks from 14px to the same 2px.
 * Width is the only signal: a phone held sideways is not compact, and gets
 * the desktop's 16px and gutters back, exactly as a narrow desktop window
 * gets the phone's.
 */
const layoutClass = useLayoutClass();
const compact = computed(() => layoutClass.value === 'compact');
const fontSize = computed(() => terminalFontSizeFor(settings, compact.value));
/** The scrollbar width xterm reserves in compact; also its rendered width. */
const COMPACT_SCROLLBAR_PX = 2;
const overviewRuler = (isCompact: boolean): ITerminalOptions['overviewRuler'] =>
  isCompact ? { width: COMPACT_SCROLLBAR_PX } : {};
/**
 * Setting `overviewRuler.width` (the only knob for xterm's scrollbar width)
 * also mounts its decoration overview ruler, which paints a 1px border in
 * this colour. Nothing here puts decorations on the ruler, so the border is
 * all it would ever draw: keep it invisible.
 */
const terminalTheme = (choice: string): ITerminalOptions['theme'] => ({
  ...resolveTheme(choice).terminal,
  overviewRulerBorder: 'transparent',
});

const props = defineProps<{
  connectionId: ConnectionId;
  /**
   * Command to run inside the PTY. Only used for a pane that is NOT a tmux
   * session — a session goes through `shell.attachSession`, which builds its
   * own join command in main so the same code path can also decide to switch
   * instead of joining.
   */
  command?: string;
  /**
   * Run [command] in a PTY of our own and never attach. A bare pane has no
   * session behind it — [sessionKey] is only its registry identity, never a
   * session to join. Why it exists and what it serves: ../maintenance.ts.
   */
  bare?: boolean;
  /** A key that, when changed, re-points the pane (used to switch sessions). */
  sessionKey?: string;
  /**
   * When true, a printable keystroke is NOT sent to the shell: it is emitted as
   * `typed` instead, for the prompt composer to open with. The caller decides
   * when that applies (the setting, and only while the composer is closed) —
   * this component just obeys a boolean, so it needs to know nothing about
   * either the composer or the settings store.
   */
  interceptTyping?: boolean;
  /**
   * The tmux session to display. Falls back to {@link sessionKey}. The
   * separate prop exists for the caller whose key is not a session name — the
   * folder workspace keys its panes by the workspace-qualified identity, so
   * main must not be asked to `switch-client` to something that is not a
   * session.
   */
  sessionName?: string;
  /**
   * Which runtime owns the session. Absent means tmux. An aplexer session
   * joins by UUID ([aplexerId]) or workspace+tag — never by bare tag, which
   * is unique only within its workspace — so the workspace must ride along.
   */
  backend?: 'tmux' | 'aplexer';
  /** Aplexer workspace. Required for an aplexer session without [aplexerId]. */
  workspace?: string | null;
  /** Aplexer UUID. Preferred join selector; survives renames. */
  aplexerId?: string | null;
}>();

/**
 * `typed` carries the character that was withheld from the shell, so whoever
 * opens the composer can plant it in the draft. Losing it would mean retyping
 * the first letter of every prompt, which is the whole point of the feature.
 *
 * `paste-into-composer` carries NOTHING, and that emptiness is the design. The
 * user pressed Ctrl+V at the terminal and meant it for the composer; what is
 * on the clipboard, whether it is stageable, and whether it is worth opening
 * the panel for are all questions the COMPOSER answers, because the composer
 * is where the answer is acted on. Reading the clipboard here and shipping
 * files or text across would put a second clipboard-to-attachment path in
 * this component, which is exactly what this feature was asked not to grow —
 * the composer's `onPaste` already owns that path. So this stays the same
 * shape as `typed`: a statement that a keystroke was withheld, not an
 * instruction about what to do with it.
 */
const emit = defineEmits<{
  (e: 'typed', text: string): void;
  (e: 'paste-into-composer'): void;
  (e: 'drop-into-composer', files: File[]): void;
  /**
   * Where the cursor row ends, in viewport px (null while the cursor is
   * scrolled out of view). Reported on render and cursor moves so a phone
   * workspace can keep the input line visible above its composer (#3128).
   */
  (e: 'cursor-bottom', px: number | null): void;
}>();

// The two identities this pane answers to — which session it shows (never
// one, when bare) and the key its PTY registers under. The reasoning lives
// with them in ../paneIdentity.ts.
const { targetSession, registryKey } = usePaneIdentity(props);

const containerEl = ref<HTMLDivElement | null>(null);
let term: Terminal | null = null;
let fitAddon: FitAddon | null = null;
/** View-side xterm disposables: link provider, highlighter, OSC 52 handler. */
let termDisposables: IDisposable[] = [];
/**
 * Set once the component is being torn down. The mount hook's continuation
 * after the join (`await pane.open()`) reads this: the join is seconds long —
 * an SSH channel, a login shell, an attach — and the workspace can tear the
 * pane down inside it, which releases the template refs and has already run
 * {@link onBeforeUnmount}. Resuming into `pane.observeContainer(null)` then
 * throws (`ResizeObserver: parameter 1 is not of type 'Element'`), leaks the
 * window resize listener, and re-arms a pane that no longer exists.
 */
let unmounted = false;

/** True between mousedown inside the terminal and the mouse-up that ends it. */
let selecting = false;

// The pane's PTY lifecycle controller. The getters keep the controller reading
// the props that are CURRENT whenever a join or repair runs, so a watcher
// re-point needs no re-wiring.
const pane = new TerminalPane({
  shells,
  getConnectionId: () => props.connectionId,
  getCommand: () => props.command,
  getTargetSession: () => targetSession.value,
  getRegistryKey: () => registryKey.value,
  getBackend: () => props.backend,
  getWorkspace: () => props.workspace,
  getAplexerId: () => props.aplexerId,
  isVisible: () => !!containerEl.value?.clientHeight && !!containerEl.value?.clientWidth,
  mayRestoreFocus: () => mayRestoreTerminalFocus(containerEl.value),
  // Read at exit time, not captured: the store is the one place that knows
  // whether this pane's link is up or its recovery owner is at work.
  isLinkUp: () => {
    const connection = useConnectionStore();
    return connection.connectionId === props.connectionId && connection.state === 'connected';
  },
});
/** Drives the join veil in the template; the controller arms and clears it. */
const joinPending = pane.joinPending;
/** The host no longer has this session ("no session named"): show the ended state (#3141). */
const sessionEnded = pane.sessionEnded;
/** The last requested join failed: say why and offer Reconnect (pocketshell#3160). */
const openFailed = pane.openFailed;
const reconnecting = ref(false);
/**
 * One tap: bring the host link back if it is down, then join this tab's
 * session again. A failure leaves the reason and the button on screen.
 */
async function reconnectPane(): Promise<void> {
  if (reconnecting.value) return;
  reconnecting.value = true;
  try {
    const connection = useConnectionStore();
    if (connection.state !== 'connected') await connection.reconnect();
    await pane.open();
  } finally {
    reconnecting.value = false;
  }
}
const router = useRouter();
function backToSessions(): void {
  const name = useConnectionStore().activeHost?.name;
  if (name) void router?.push({ name: 'host-sessions', params: { name } });
}

const inputOwnership = createTerminalInputOwnership({
  getPrefixOwner: currentPrefixOwner,
  getContainer: () => containerEl.value,
  getSessionKey: () => registryKey.value,
  routeKey: routeCustomKey,
  cancelDetachCandidate: () => pane.cancelDetachCandidate(),
  expectIntentionalDetach: () => pane.expectIntentionalDetach(),
});
const clearPrefix = inputOwnership.clearPrefix;
const onCustomKey = inputOwnership.onCustomKey;

function prefixConnection(): ReturnType<typeof useConnectionStore> | null {
  return props.backend === 'aplexer' && !props.bare && props.aplexerId ? useConnectionStore() : null;
}

function currentPrefixOwner(): string | null {
  const container = containerEl.value;
  const shellId = shells.shellIdFor(registryKey.value);
  const connection = prefixConnection();
  if (
    unmounted || props.bare || props.backend !== 'aplexer' || !props.aplexerId ||
    props.interceptTyping !== true || !shellId ||
    connection?.connectionId !== props.connectionId || connection.state !== 'connected' ||
    document.visibilityState === 'hidden' || !container?.clientWidth || !container.clientHeight
  ) return null;
  return JSON.stringify([
    props.connectionId, registryKey.value, targetSession.value, props.sessionKey,
    props.backend, props.workspace, props.aplexerId, shellId,
  ]);
}

// Synchronous resets also catch an away-and-back transition between two keys.
// Rechecking the receipt at keydown covers geometry and delayed callbacks too.
watch(
  () => [props.connectionId, props.sessionKey, targetSession.value, registryKey.value,
    props.backend, props.workspace, props.aplexerId, props.bare, props.interceptTyping,
    prefixConnection()?.connectionId, prefixConnection()?.state, shells.shellIdFor(registryKey.value)],
  clearPrefix,
  { flush: 'sync' },
);

/**
 * Terminal look & feel, transcribed from the user's Windows Terminal config.
 * Kept as a standalone object so the font/theme can be swapped wholesale
 * without touching the wiring below.
 *
 * Source: %LOCALAPPDATA%\Packages\Microsoft.WindowsTerminal_8wekyb3d8bbwe\
 *         LocalState\settings.json  (font face/size, bellStyle)
 *   plus  Windows Terminal 1.24 defaults.json  (everything the user's file
 *         leaves unset: the Campbell scheme, bar cursor, 8px padding,
 *         9001-line scrollback, grayscale AA, word delimiters).
 * The user's settings.json has "schemes": [] and no `colorScheme` key, so the
 * built-in default scheme — Campbell — is what they actually see.
 */
const TERMINAL_OPTIONS: ITerminalOptions = {
  // profiles.defaults.font.face = "Consolas"
  // Overridden at construction with the resolved stack; the bundled
  // JetBrains Mono (#3138) is first, then the desktop's old faces.
  fontFamily: DEFAULT_MONO_STACK,
  // profiles.defaults.font.size = 16. Windows Terminal reads that as points
  // (16pt = 21.33px at 96 DPI), but the user chose to take the number
  // literally as pixels here, so 16 it is. Mirrored by --term-font-size.
  fontSize: 16,
  fontWeight: 400,
  fontWeightBold: 700,
  // No `font.cellHeight` override, so Consolas' natural cell (~1.0em).
  lineHeight: 1.0,
  letterSpacing: 0,

  // defaults.json: cursorShape "bar". Windows Terminal blinks by default.
  cursorStyle: 'bar',
  cursorBlink: true,
  cursorInactiveStyle: 'outline',

  // defaults.json: historySize 9001, snapOnInput true.
  scrollback: 9001,
  scrollOnUserInput: true,

  // defaults.json: wordDelimiters — makes double-click word selection split
  // paths and punctuation exactly as it does in Windows Terminal.
  wordSeparator: ' /\\()"\'-.,:;<>~!@#$%^&*|+=[]{}~?│',

  drawBoldTextInBrightColors: true,
  // Campbell's dim blue (2.38:1) and magenta (2.44:1) are unreadable on its
  // own background; this lifts only those and leaves the rest untouched.
  minimumContrastRatio: 3,

  // No `theme` here: the palette belongs to the APPLIED THEME, looked up from
  // packages/ui/src/themes.ts at construction and re-assigned by the watcher
  // below. The dark record carries Campbell verbatim, provenance intact.
};

// ---------------------------------------------------------------------------
// Clipboard — the ROUTES live in terminalClipboard.ts (a design-gate payment,
// the way useQuickActions left HostWorkspaceView); what fires each one —
// mouse-up copy, right-click paste, the chords, the capture button — stays
// here, because the when is a pane decision and the how is not.
// ---------------------------------------------------------------------------

/**
 * Arms the mouse-up copy. Bound in the CAPTURE phase (see the addEventListener
 * in onMounted): xterm's own mousedown handling on a forced-local selection —
 * the plain-drag path terminalMouseSelection.ts installs — calls
 * `stopPropagation()`, which would swallow a bubble-phase listener on this
 * container and leave `selecting` unarmed, so a completed drag would select on
 * screen and never reach the clipboard.
 */
function onTerminalMouseDown(e: MouseEvent): void {
  if (e.button === 0) selecting = true;
  // The middle button's own default — autoscroll, and on some platforms the
  // paste itself — is cancelled here; see onTerminalAuxClick for the other
  // half of the gesture.
  else if (e.button === 1) e.preventDefault();
}

/**
 * The middle click does NOTHING in the pane — deliberately, and the user asked
 * for it that way. Left to itself, xterm answers a middle-button `auxclick` by
 * moving its hidden helper textarea under the cursor (CoreBrowserTerminal,
 * gated on Linux), which is exactly what lets the BROWSER'S middle-click paste
 * fire: whatever the clipboard holds lands in the shell as typed input, with
 * no chord and no confirmation. This swallows the event in the capture phase —
 * stopPropagation keeps it from xterm's own listener on the terminal element,
 * and preventDefault keeps it from the browser — so the gesture is inert. The
 * `mousedown` half above cancels the same press's default.
 *
 * Mouse REPORTING is untouched: xterm forwards press and release through
 * `mousedown`/`mouseup`, neither of which this stops or cancels, so a program
 * inside tmux still sees the middle button. Only the LOCAL paste is gone.
 */
function onTerminalAuxClick(e: MouseEvent): void {
  if (e.button !== 1) return;
  e.preventDefault();
  e.stopPropagation();
}

/**
 * Copy on selection *settle*. Listening on the document (gated by `selecting`)
 * means a drag that ends outside the terminal still copies, while unrelated
 * clicks elsewhere in the app do not re-copy a stale selection. Using mouse-up
 * rather than xterm's onSelectionChange avoids hammering the clipboard on every
 * tick of the drag.
 */
function onDocumentMouseUp(): void {
  if (!selecting) return;
  selecting = false;
  if (!term || !term.hasSelection()) return;
  void copyToClipboard(term.getSelection());
}

function onTerminalContextMenu(e: MouseEvent): void {
  e.preventDefault();
  // The prefix fence clears BEFORE the read, exactly as the pre-extraction
  // helper ordered it — the receipt must be gone before the paste's bytes land.
  clearPrefix();
  const t = term;
  if (t) void pasteFromClipboard((text) => t.paste(text));
}

// ---------------------------------------------------------------------------
// Drop a file on the pane -> the prompt composer, the same routing the paste
// chords take. TerminalView cancels the gesture and announces it; everything
// from there is the composer's.
//
// Unlike `paste-into-composer` this event CARRIES the payload, and the
// asymmetry is forced: a DataTransfer's `files` exist only inside the event
// that delivered them, so the composer cannot re-read them the way it re-read
// a clipboard. What crosses is the bare `File` objects — nothing is opened,
// decoded or staged here. All of that stays in PromptComposer's `stageFiles`,
// the one path the card's own drop, the draft paste and the clipboard paste
// already share.
//
// Only a drag advertising `Files` is claimed. A tab drag carries the strip's
// own mime type (FolderWorkspaceView's TAB_DRAG_TYPE) and must keep falling
// through — the composer learned the same lesson in its `onDragOver`.
// ---------------------------------------------------------------------------

/** True while a file-carrying drag hovers the pane; drives the dashed outline. */
const dropActive = ref(false);

function onTerminalDragOver(e: DragEvent): void {
  if (!e.dataTransfer) return;
  if (!Array.from(e.dataTransfer.types).includes('Files')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
  dropActive.value = true;
}

function onTerminalDragLeave(e: DragEvent): void {
  // dragleave fires for every xterm child the drag crosses; only leaving the
  // container itself — or the window — ends the affordance. Same latch the
  // composer's onDragLeave uses.
  if (containerEl.value?.contains(e.relatedTarget as Node | null)) return;
  dropActive.value = false;
}

function onTerminalDrop(e: DragEvent): void {
  dropActive.value = false;
  if (!e.dataTransfer) return;
  const files = Array.from(e.dataTransfer.files);
  if (files.length === 0) return;
  e.preventDefault();
  emit('drop-into-composer', files);
}

function routeCustomKey(e: KeyboardEvent, prefixSuffix: boolean): boolean {
  if (e.type !== 'keydown') return true;

  // THE WORKSPACE'S TAB CHORDS. `Ctrl+[` / `Ctrl+]` step one tab left or right
  //. They are handled by a window-level capture
  // listener in FolderWorkspaceView, which stops the event before it can
  // descend this far — so in the folder workspace this branch never runs.
  //
  // It is here anyway, and it is NOT belt-and-braces: it is the answer to what
  // xterm would do with these keys, which is not nothing. Measured against
  // @xterm/xterm 6's `evaluateKeyboardEvent`, the function this handler is
  // consulted from:
  //
  //   Ctrl+[          -> C0.ESC (0x1B) — THE physical escape of older
  //                      keyboards, and readline's meta-prefix. vim users in
  //                      tmux feel this one.
  //   Ctrl+]          -> C0.GS (0x1D).
  //
  // So a pane mounted outside a folder workspace — a future caller, a test —
  // would otherwise turn a tab chord into shell input. Declining it here means
  // the chord's meaning does not depend on who mounted the terminal.
  //
  // ## What is NOT in this list any more
  //
  // `Ctrl+1`..`Ctrl+9` used to be declined here, for the jump-to-Nth-tab
  // family; the user asked for it to go ("remove ctrl 1 2 3 hotkey"). Then the
  // CYCLE went — `Ctrl+Tab` / `Ctrl+Shift+Tab` ("remove these hotkeys let's
  // keep only ctrl left and ctrl right") — and finally the arrows themselves,
  // when the pair moved onto brackets because they collided with word-jump in
  // text fields. Every removal HANDS KEYS BACK to the shell rather than merely
  // tidying up:
  //
  //   Ctrl+3..Ctrl+8  -> `ESC`, `FS`, `GS`, `RS`, `US`, `DEL` (`Ctrl+3` is a
  //                      common stand-in for Escape).
  //   Ctrl+Tab        -> C0.HT (`\t`). `case 9` ignores Ctrl entirely, so at a
  //                      shell prompt this is completion again.
  //   Ctrl+Shift+Tab  -> ESC [ Z (back-tab).
  //   Ctrl+←/Ctrl+→   -> ESC [ 1 ; 5 D / C, readline's backward/forward-word.
  //
  // A chord this app no longer claims must reach the program the user is
  // actually talking to. `Ctrl+Shift+PageUp`/`PageDown` were never declined
  // here in the first place: xterm's own scrollback is what they do.
  //
  // `preventDefault()` AND `return false`, both, for the third time in this
  // function and for the reason the two branches below spell out: returning
  // false stops xterm (`_keyDown` bails at the custom handler and never calls
  // its own `cancel()`) but leaves the DOM event LIVE. One keystroke, two
  // paths, is bc86cf7 and 3628090.
  //
  // `!e.altKey`: Ctrl+Alt is AltGr on European layouts. AltGr+[ and AltGr+] are
  // real characters on several of them and none of it is ours.
  //
  // The chord is DATA (src/shared/shortcuts.ts) and this branch only DECLINES
  // it. Reading the registry rather than restating it here is the point:
  // this copy and FolderWorkspaceView's are the two that would otherwise drift,
  // and a chord chosen against a drifted copy is exactly what produced a
  // keyboard nobody could look up. Shifted ghosts (`Ctrl+{` / `Ctrl+}`) match
  // nothing in the table and fall through here, as the shifted arrows did.
  if (!e.altKey && isShortcut(settings.shortcutBindings, 'tabs.stepLeftRight', e)) {
    e.preventDefault();
    return false;
  }

  // Typing opens the composer instead of reaching the shell. Everything
  // `isTypingKey` rejects — every chord, every named key, a bare space —
  // falls through to xterm untouched; see its contract for where that line is.
  if (!prefixSuffix && props.interceptTyping === true && isTypingKey(e)) {
    // preventDefault IS THE FEATURE, not a precaution. Returning false only
    // tells xterm to stop processing (`_keyDown` bails at the custom handler
    // and, unlike `_keyPress`, never calls its own `cancel()`), so without this
    // line the DOM event is left un-cancelled and the browser still performs
    // the default action. By the time it does, `typed` has already opened the
    // composer and focused its textarea — so the browser typed the character
    // into it a SECOND time, on top of the copy `typeInto` planted. That is the
    // doubled first letter: one keystroke, two paths. Cancelling here closes
    // the native path, and suppresses the keypress event with it, which is why
    // there is no longer a latch spanning keydown and keypress.
    e.preventDefault();
    emit('typed', e.key);
    return false;
  }

  // BOTH paste chords go to the PROMPT COMPOSER, Shift or no Shift — which is
  // why this is one binding with two defaults (`terminal.pasteIntoComposer`)
  // rather than two branches.
  //
  // Ctrl+V was claimed first, and it was affordable only because it was
  // measured: on this exact xterm (3628090) plain Ctrl+V produces a single
  // `\x16` through xterm's own ctrl-letter mapping and pastes NOTHING. What it
  // costs is readline's literal-next (`quoted-insert`, bound to `\x16`), which
  // some people do use at a bash prompt; `Ctrl+Q` is bound to the same command
  // in vi mode and nothing here claims it.
  //
  // Ctrl+SHIFT+V now joins it, and that was the user's report: "when I paste
  // using ctrl+shift+v it goes directly to terminal but should go to prompt
  // composer". It is the chord every terminal emulator trains into people's
  // hands, so it is the one they reach for FIRST — and a pane where one paste
  // chord opens the composer and its twin dumps the clipboard into the shell
  // does not have two features, it has a coin toss. Which of the two fires is
  // not something a user can feel before the paste has already landed
  // somewhere, and one of those landings runs whatever was on the clipboard as
  // shell input.
  //
  // The shell keeps its paste: RIGHT-CLICK (`onTerminalContextMenu`), which is
  // still a chord-free, one-gesture route to the same place and is documented
  // as such. That is deliberate — pasting a command to run at a prompt is a
  // real thing to want, it just no longer sits on the key most likely to be
  // pressed by reflex.
  //
  // `!e.altKey` stays OUTSIDE the chord test, because it is not part of the
  // chord: Ctrl+Alt is how AltGr arrives on European layouts, and AltGr+V is a
  // printable character on several of them. A user typing `@` or `~` must not
  // have it swallowed by the composer, and no chord table can express "and
  // definitely not AltGr".
  //
  // preventDefault IS THE FEATURE here for the third time in this function, and
  // for the third identical reason — returning false stops xterm (`_keyDown`
  // bails at the custom handler and never calls its own `cancel()`) but leaves
  // the DOM event LIVE, so Chromium performs its own default action on top of
  // ours. It has been measured doing exactly that twice: Ctrl+Shift+V is
  // `pasteAndMatchStyle`, which fires a `paste` on xterm's textarea that xterm
  // turns into a second write (3628090), and Ctrl+V is an ordinary paste into
  // whatever holds focus — about to be the composer's draft, which would then
  // receive the clipboard twice. One keystroke, two paths, is bc86cf7 and
  // 3628090; this line is what closes the native one.
  if (!e.altKey && isShortcut(settings.shortcutBindings, 'terminal.pasteIntoComposer', e)) {
    e.preventDefault();
    emit('paste-into-composer');
    return false;
  }
  // TWO chords answer here, and both mean copy-the-selection:
  // `terminal.copySelection` (Ctrl+Shift+C, rebindable) and
  // `terminal.ctrlCCopiesSelection` (bare Ctrl+C, fixed). The second is the
  // Windows-console contract, on the user's request: the pane is "in copying
  // mode" exactly while it holds a selection — the highlight xterm keeps after
  // the drag ends — and while it does, Ctrl+C must copy rather than
  // interrupt. The guard below is the whole safety of that: with nothing
  // selected the branch stands down and the key falls through to xterm,
  // which sends `\x03` — SIGINT, the chord's day job. A fixed binding is
  // what keeps that arrangement out of the rebinding pool: if Ctrl+C could be
  // moved onto, some other command could take it and its no-selection case
  // would stop being an interrupt at all.
  if (
    isShortcut(settings.shortcutBindings, 'terminal.copySelection', e) ||
    isShortcut(settings.shortcutBindings, 'terminal.ctrlCCopiesSelection', e)
  ) {
    // `preventDefault()` sits here and not only at the return, because
    // returning false stops xterm — `_keyDown` bails at the custom handler and
    // never calls its own `cancel()` — but leaves the DOM event LIVE for
    // Chromium to act on (Ctrl+C is the menu's `copy` role, Ctrl+Shift+C is
    // nothing). Both, always: it is the same defect bc86cf7 and 3628090 fixed
    // twice before, in the very function that documents it.
    if (term?.hasSelection()) {
      e.preventDefault();
      void copyToClipboard(term.getSelection());
      return false;
    }
  }

  // The capture chords: the pane as plain text for a bug report — terminalCapture.ts.
  if (term && captureChord(settings.shortcutBindings, e, term, copyToClipboard)) return false;
  return true;
}

onMounted(async () => {
  // The one way any link leaves this pane: the system browser, through main's
  // allow-list, with the scheme checked here so a bad match never leaves the
  // renderer. Shared by the three layers that can carry an http(s) address —
  // the multi-row provider below, WebLinksAddon, and xterm's OSC 8 handler —
  // so all three keep saying the same thing about what a click opens.
  const openExternal = (uri: string): void => {
    if (!/^https?:\/\//i.test(uri)) return;
    window.open(uri, '_blank', 'noopener,noreferrer');
  };
  term = new Terminal({
    ...TERMINAL_OPTIONS,
    fontFamily: monoStackFor(settings.monospaceFontFamily, fontProfile().fallbackStack, compact.value),
    fontSize: fontSize.value,
    overviewRuler: overviewRuler(compact.value),
    theme: terminalTheme(settings.theme),
    // `term.unicode` (the Unicode 11 width provider, terminalUnicode.ts) is
    // proposed API and THROWS without this flag; `term.buffer` is public API
    // despite an old comment here once claiming otherwise.
    allowProposedApi: true,
    // OSC 8 hyperlinks — links a remote program embeds with escape sequences,
    // rather than text the linkifier guessed at — are NOT handled by
    // WebLinksAddon below; xterm core activates them itself, and its default
    // is unusable in Electron twice over: it asks `confirm()` first (the
    // "This link could potentially be dangerous" dialog), then `window.open()`
    // with NO url — which main's window-open handler refuses as `about:blank`,
    // so confirming the dialog still opened nothing. The handler replaces that
    // default with what the addon's callback below does: `window.open` the URI
    // and let main allow-list http(s) into the system browser. The scheme test
    // here mirrors both the addon's and main's; xterm independently drops
    // non-http(s) OSC 8 URIs before a link is even offered, unless
    // `allowNonHttpProtocols` is set (it is not).
    linkHandler: {
      activate: (_event, uri) => openExternal(uri),
    },
  });
  fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  // Emoji measure two columns — in the buffer as well as in the font — before
  // the first output byte is parsed (terminalUnicode.ts).
  applyUnicode11Widths(term);
  // Web links that span rows, registered BEFORE WebLinksAddon below — the
  // opposite of the path provider's ordering, and for the mirror reason. A
  // URL the remote CLI's wrapper broke across rows reaches WebLinksAddon as
  // only its first-row fragment (`https://…/opik/`, underlined, opening a
  // truncated address); this provider reports the reconstructed address, one
  // link per row it covers (each opening the whole address), and xterm's
  // priority rule lets this row's link claim the fragment's cells. On
  // single-row SCHEME-bearing URLs it answers nothing, so the addon keeps
  // every line it always handled; a single-row BARE address (`127.0.0.1:8300`)
  // is the mirror case — the addon's regex cannot see it, so this provider is
  // its only claimant. (createUrlLinkProvider documents the overlap arithmetic;
  // terminalLinks.ts the joins that make the address whole.)
  // One painter for both providers, and the reason it exists: xterm's own
  // hover underline covers only the row under the mouse, so a URL the remote
  // CLI's wrapper broke across rows read as so many half-links, underlined
  // one at a time. Hovering any row of a link now underlines the link's
  // OTHER rows too (terminalLinkHover.ts; the fragments' hover wiring in
  // terminalLinks.ts linksPerRow). Disposed with the rest of termDisposables:
  // hide() unsubscribes the render repaint, dispose() removes the layer.
  const linkHover = new LinkHoverPainter(term);
  termDisposables = [term.registerLinkProvider(createUrlLinkProvider(term, openExternal, linkHover))];
  // An explicit activation handler, not the addon default.
  //
  // WebLinksAddon defaults to `window.open(uri)`, which in Electron reaches
  // the main process window-open handler — and when the addon has nothing
  // usable to open, that arrives as `about:blank` and gets dispatched to the
  // OS, which is the "we can't open this 'about' link" dialog. Main now
  // allow-lists the scheme, but filtering here as well means a bad match
  // never leaves the renderer at all, and the check sits next to the thing
  // that produced the URL. Terminal output is remote bytes; a link in it is
  // a suggestion from another machine, not an instruction.
  term.loadAddon(new WebLinksAddon((_event, uri) => openExternal(uri)));
  term.open(containerEl.value!);
  // The cursor row's position follows every repaint and cursor move (#3128).
  termDisposables.push(term.onRender(scheduleCursorReport), term.onCursorMove(scheduleCursorReport));
  // Hands the terminal to the controller: the initial fit, the parse-stall
  // monitor, and the byte/resize routes — bound ONCE against the terminal's
  // whole lifetime, across session re-points (terminalPane.ts documents why
  // per-shell binding leaked keystrokes).
  pane.attach(term, fitAddon, containerEl.value!);
  // xterm measured its cell against whatever face was ready when it opened.
  // Once the bundled face has loaded, re-measure and refit so the column count
  // never rests on fallback-face metrics (#3138).
  void remeasureAfterFontLoad(
    term, term.options.fontFamily ?? '', fontSize.value,
    () => { if (!unmounted) pane.scheduleFit(); },
    () => unmounted,
  );
  inputOwnership.attachInputAdapters(term, containerEl.value!);
  inputOwnership.attachPrefixResets(containerEl.value!);

  // Path links, registered AFTER WebLinksAddon above, deliberately: xterm
  // gives an EARLIER provider priority over a later one for the same cells
  // and drops intersecting lower-priority links, so a URL stays a web link
  // even if the path detector were fooled by one. It is not — terminalPaths
  // rejects any http(s) token before it peels anything, and a `file://`
  // token is a path for the Files tab, not a web link — but two
  // independent guarantees are worth having for a thing this easy to get
  // subtly wrong.
  //
  // Bound once, like everything else bound against the terminal here and for
  // the same reason: the session the pane shows is read through a getter at
  // CLICK time, so a switch that reuses this terminal needs no re-registration
  // and cannot stack a second provider.
  termDisposables.push(
    term.registerLinkProvider(
      createPathLinkProvider(term, () => ({ sessionName: targetSession.value }), linkHover),
    ),
    linkHover,
    // OSC 52 -> clipboard. The receiving half of the tmux gesture: an
    // ALT+drag (plain and Shift+drag select in THIS pane now —
    // terminalMouseSelection.ts) selects in tmux copy-mode, and releasing
    // yanks and dismisses the highlight, offering the text to this terminal
    // as `ESC ] 52 ; Pc ; Pt BEL`. A tmux keyboard yank (prefix+[ … y) arrives
    // the same way. Answering it is what turns either into a real copy; see
    // osc52.ts for what is refused. Bound once against the terminal's
    // lifetime, like everything else in this array — the handler reads no
    // per-session state.
    term.parser.registerOscHandler(52, (data) => {
      const text = decodeOsc52SetClipboard(data);
      if (text) void copyToClipboard(text);
      return true;
    }),
  );
  term.attachCustomKeyEventHandler(onCustomKey);
  // A plain drag must select in this pane even while the remote owns the
  // mouse — that ownership is exactly what made a selection's highlight
  // vanish under the hand (tmux dismissed it on drag-end), which the user
  // read as "I can't select code". Shift+drag selects here too — the older
  // muscle memory, and the grip that got the vanished highlight back when
  // the first fix handed Shift to tmux. terminalMouseSelection.ts documents
  // the private-API lever and the Alt hand-off to the remote. A patch that
  // could not apply is REPORTED rather than silent, because the failure shape
  // is an xterm upgrade silently handing the old vanishing gesture back.
  if (!forceLocalMouseSelection(term)) {
    recordDiagDetail(
      'terminal-selection',
      'could not force local mouse selection — xterm internals changed',
      { expected: '_core._selectionService.shouldForceSelection' },
    );
  }
  containerEl.value?.addEventListener('mousedown', onTerminalMouseDown, true);
  containerEl.value?.addEventListener('auxclick', onTerminalAuxClick, true);
  containerEl.value?.addEventListener('contextmenu', onTerminalContextMenu);
  document.addEventListener('mouseup', onDocumentMouseUp);

  await pane.open();

  // An unmount landed inside the join: the teardown hook below already ran,
  // and nothing here is this pane's business any more. See the `unmounted`
  // note by the declarations.
  if (unmounted) return;

  // Re-fit on window resize.
  window.addEventListener('resize', onWindowResize);
  pane.observeContainer(containerEl.value!);
  // And watch for the far end moving the geometry under us. Every tick
  // re-checks visibility and liveness, so a hidden or closed pane costs
  // nothing but the timer's own tick.
  pane.startProbing();
});

/** Bytes into this pane's shell, exactly as typed — the `terminal.dock` route. */
function sendInput(data: string): void {
  clearPrefix();
  term?.input(data, true);
}

function onWindowResize(): void {
  pane.scheduleFit();
}

// ---- the cursor row's position (#3128) ----------------------------------
let cursorFrame: number | null = null;
let lastCursorBottom: number | null | undefined;
function scheduleCursorReport(): void {
  if (cursorFrame !== null || typeof requestAnimationFrame === 'undefined') return;
  cursorFrame = requestAnimationFrame(() => {
    cursorFrame = null;
    reportCursorBottom();
  });
}
function reportCursorBottom(): void {
  const screen = term?.element?.querySelector<HTMLElement>('.xterm-screen');
  if (!term || !screen || term.rows <= 0) return;
  const buffer = term.buffer.active;
  const row = buffer.cursorY + buffer.baseY - buffer.viewportY;
  const rect = screen.getBoundingClientRect();
  const bottom = row < 0 || row >= term.rows ? null : Math.round(rect.top + ((row + 1) * rect.height) / term.rows);
  if (bottom === lastCursorBottom) return;
  lastCursorBottom = bottom;
  emit('cursor-bottom', bottom);
}

onBeforeUnmount(() => {
  if (cursorFrame !== null && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(cursorFrame);
  unmounted = true;
  clearPrefix();
  inputOwnership.disposePrefixResets();
  window.removeEventListener('resize', onWindowResize);
  document.removeEventListener('mouseup', onDocumentMouseUp);
  containerEl.value?.removeEventListener('mousedown', onTerminalMouseDown, true);
  containerEl.value?.removeEventListener('auxclick', onTerminalAuxClick, true);
  containerEl.value?.removeEventListener('contextmenu', onTerminalContextMenu);
  for (const d of termDisposables) d.dispose();
  termDisposables = [];
  inputOwnership.disposeInputAdapters();
  pane.detach();
  term?.dispose();
  term = null;
});

// Re-point the pane when the session key changes. Note this no longer says
// "re-open": main answers most of these by switching the tmux client that is
// already attached, and the PTY behind this terminal survives untouched.
/**
 * Font AND zoom settings are live: no restart, and no remount of this
 * component.
 *
 * THE REFIT IS NOT OPTIONAL. Changing the family or the size changes xterm's
 * cell size, so the grid it computed from the old cell is now wrong — rows get
 * clipped or a dead band opens under tmux's status line — and, worse, the PTY
 * on the far end is never told, so tmux keeps drawing to the old geometry.
 * That is the same class of failure as the sliced status line fixed in
 * 7d7cdad, arriving by a different route. Measured on this exact xterm
 * (6.0.0) rather than assumed: 16px -> 24px takes an 800x600 pane from 87x30
 * to 58x20 and the row box from 19px to 28px, and only after the fit.
 *
 * ZOOM gets there differently and still ends up here. A CSS pixel is
 * zoom-invariant, so the cell does NOT change size in CSS px — what changes is
 * how many of them fit, because the window's viewport in CSS px shrinks or
 * grows. The container's ResizeObserver does see that and would usually fit on
 * its own; zoom is watched anyway so the refit is a stated consequence of the
 * setting rather than a side effect of an observer two layers away. It costs
 * one coalesced fit.
 *
 * Reassigning the font options on a zoom-only change is free: xterm's
 * OptionsService compares before it fires, so an identical value is a no-op
 * and does not trigger a re-measure.
 *
 * `scheduleFit()` rather than a bare `fitAddon.fit()`: it coalesces to one fit
 * per frame, which also gives xterm a frame to re-measure the new cell, and it
 * skips the degenerate 0x0 measurement of a hidden pane that a bare fit would
 * push at the remote as a 1x1 terminal. (A pane hidden behind another tab is
 * exactly that case, and it needs no retry latch: `v-show` toggling back on is
 * itself a size change, so the ResizeObserver fires and fits with whatever the
 * settings became while it was hidden.) The resize reaches the shell through
 * the bound `term.onResize` route — there is nothing extra to send.
 */
watch(
  () => [settings.monospaceFontFamily, fontSize.value, settings.zoomPercent, compact.value] as const,
  ([family, size, , isCompact]) => {
    if (!term) return;
    const stack = monoStackFor(family, fontProfile().fallbackStack, isCompact);
    term.options.fontFamily = stack;
    term.options.fontSize = size;
    term.options.overviewRuler = overviewRuler(isCompact);
    pane.scheduleFit();
    // A newly chosen bundled/installed face may not be loaded yet.
    void remeasureAfterFontLoad(term, stack, size, () => { if (!unmounted) pane.scheduleFit(); }, () => unmounted);
  },
);

/**
 * Theme is live like the font settings above, and deliberately a SEPARATE
 * watcher: a palette changes no cell metrics, so this must not drag a refit
 * along with it. Folding it into the font watch would push a pointless resize
 * at the remote on every theme change.
 *
 * `resolveTheme` is reactive on the stored choice and, for `system`, on the OS
 * preference — so flipping Windows between light and dark retints the terminal
 * too. xterm repaints on the options assignment.
 */
watch(
  () => resolveTheme(settings.theme),
  () => {
    if (!term) return;
    term.options.theme = terminalTheme(settings.theme);
  },
);
// The join target moved: re-point. Two shapes reach this watcher, and both
// must open. A session SWITCH moves [sessionKey] — the caller's contract on
// the prop. A RENAME usually does not: an aplexer row's identity is its
// immutable UUID (sessionIdentity.ts), so adoptRenamedSession's one-tick
// rewrite moves `sessionName` while the key — and every pane match — stays
// exactly where it was. Watching only the key made a rename the one target
// change no watcher saw: the pane sat on its client through the rename, and
// when the far end tore that viewer down (the aplexer rename does) nothing
// was awake to re-join — a black pane until the next tab switch. The name is
// watched beside the key so a rename re-points like any other target move;
// against a live pool record that is a free same-PTY re-point, and against a
// dead one it is the fresh join that repaints on its own.
watch(
  () => [props.sessionKey, targetSession.value],
  () => {
    void pane.open();
  },
);

/**
 * Re-attach when the CONNECTION changes underneath the pane, not only the
 * session. A reconnect after a dropped link mints a brand-new connectionId —
 * the store deliberately keeps the dead id alive through 'lost' so the `v-if`
 * gates hold these panes mounted and the scrollback survives — and the
 * workspace then passes the new id down as this prop. Without this watcher the
 * pane never noticed: the join reads `props.connectionId` only inside
 * showTarget, so the component sat on a shellId minted against the dead
 * connection forever, and the tab stayed frozen even though the link was back.
 *
 * showTarget is genuinely the whole fix, because it already handles every
 * shape this can take: main answers with a PTY on the NEW connection, which
 * can never equal the old `shellId`, so the "different PTY came back" branch
 * runs — unbind the dead streams, `reset()` the grid (the dead tmux client
 * never sent its mode-teardown, same reasoning as the reset in that branch),
 * adopt, rebind, re-register with the shells store, and push fresh geometry.
 * Nothing here needs to close the old shell first: it belonged to a connection
 * main has already torn down, and showTarget never closes before asking for
 * the same reason a session switch must not.
 */
watch(
  () => props.connectionId,
  () => {
    void pane.open();
  },
);

/** The menu's on-demand "put the pane and the far end back in agreement". */
function resyncDisplay(): void {
  pane.resyncDisplay();
}

/**
 * The tab bar's capture button (WorkspaceTabBar's `copyScreen`): this pane's
 * text, the scope chosen there — the screen; the buffer stays the chord's.
 */
function capture(scope: CaptureScope): void {
  if (term) void copyToClipboard(captureTerminalText(term, scope));
}

defineExpose({ focus: (): void => term?.focus(), resyncDisplay, sendInput, capture, reportCursorBottom });
</script>

<template>
  <div
    ref="containerEl"
    class="terminal"
    :class="{ 'drop-target': dropActive, compact }"
    @dragover="onTerminalDragOver"
    @dragleave="onTerminalDragLeave"
    @drop="onTerminalDrop"
  >
    <!-- The join veil. A child of the container rather than a sibling under a
         new wrapper so FitAddon's measurement of this box is untouched (its
         arithmetic reads the box the xterm element lands in). Absolutely
         positioned and pointer-transparent: it overlays the pane, passes
         clicks and keystrokes through to xterm, and disappears on the first
         remote byte. -->
    <div v-if="sessionEnded" class="join-veil session-ended" data-testid="session-ended" role="status">
      <span>This session has ended.</span>
      <button type="button" class="btn" data-testid="session-ended-back" @click="backToSessions">Back to sessions</button>
    </div>
    <div v-if="openFailed && !joinPending" class="join-veil session-ended" data-testid="pane-open-failed" role="alert">
      <span>Could not open this session: {{ openFailed }}</span>
      <button type="button" class="btn" data-testid="pane-reconnect" :disabled="reconnecting" @click="reconnectPane">
        {{ reconnecting ? 'Reconnecting…' : 'Reconnect' }}
      </button>
    </div>
    <div v-if="joinPending" class="join-veil" aria-live="polite">
      <AppIcon name="refresh" :size="16" class="spin" />
      <span>{{ targetSession ? `Joining ${targetSession}…` : 'Connecting…' }}</span>
    </div>
  </div>
</template>

<style scoped>
/*
 * The padding lives on `.xterm`, NOT here, and that is load-bearing rather
 * than cosmetic.
 *
 * `App.vue` sets `* { box-sizing: border-box }`, so Chromium returns the
 * BORDER-box height from `getComputedStyle(el).height`. FitAddon then does,
 * in `proposeDimensions()`:
 *
 *     const h = parseInt(getComputedStyle(term.element.parentElement).height)
 *     const avail = h - (padding of term.element)
 *     rows = Math.floor(avail / cellHeight)
 *
 * It subtracts the padding of the element it OWNS, never the padding of the
 * parent it MEASURES. Under `content-box` those are the same number; under
 * `border-box` they are not. With the padding here, it read this box as 684px
 * while the content box was 668px, asked for 36 rows x 19px = 684px, and
 * overflowed by exactly the 16px of `--term-padding` — which `overflow:
 * hidden` then sliced off the bottom row, leaving 3px of tmux's status line.
 * That is the line the user reads constantly to know which session they are
 * in, so the failure was both invisible in code and loud on screen.
 *
 * Moving the padding onto the element FitAddon subtracts from makes its
 * arithmetic true again: 35 rows, 665px, status line whole, and the 8px inset
 * looks identical. The background stays HERE so the black still reaches the
 * container edges rather than leaving an unpainted frame.
 *
 * This is the classic FitAddon slicing defect ("confirm FitAddon runs after
 * final layout so the last row lands whole") and it long predates the
 * floating composer; the composer only moved the sliced row up off the window
 * edge, where it finally became obvious.
 */
.terminal {
  width: 100%;
  height: 100%;
  background: var(--term-bg);
  overflow: hidden;
  /* The veil's positioning context. Layout-inert — no size, padding or border
     changes — so the FitAddon arithmetic documented above still holds. */
  position: relative;
  /* Windows Terminal defaults.json: antialiasingMode "grayscale" */
  -webkit-font-smoothing: antialiased;
}
/* Says what the pane is doing while it waits for the far end's first byte:
   the join is a channel, a PTY and an attach, subjectively seconds on a real
   link, and a black rectangle reads as broken rather than as busy. One row,
   centred, muted — state, not an alarm. Pointer-transparent, so keystrokes
   aimed at the pane during the join are queued, not eaten. */
.join-veil {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--sp-2);
  color: var(--fg-muted);
  font-family: var(--font-ui);
  font-size: var(--fs-300);
  pointer-events: none;
  background: var(--term-bg);
}
.join-veil.session-ended {
  flex-direction: column;
  pointer-events: auto;
}
.join-veil .app-icon {
  color: var(--fg-secondary);
}
/* The file-drop affordance. An outline paints OUTSIDE layout, which matters
   here more than usual: FitAddon measures this box with getComputedStyle on
   every refit, and any border/padding borrowed to draw a frame would cost the
   pane a row. Same dashed treatment the composer's card lights up with. */
.terminal.drop-target {
  outline: 1px dashed var(--border-strong);
  outline-offset: -2px;
  background-color: color-mix(in srgb, var(--accent) 10%, transparent);
}
.terminal :deep(.xterm) {
  height: 100%;
  /* Windows Terminal defaults.json: padding "8, 8, 8, 8" */
  padding: var(--term-padding);
}
/* Compact (#3157): 2px at the left, nothing at the right — the 2px xterm
   reserves for its scrollbar (COMPACT_SCROLLBAR_PX) is the right gutter. Top
   and bottom keep the shared inset. FitAddon subtracts this element's own
   padding, so the arithmetic above still holds. */
.terminal.compact :deep(.xterm) {
  padding: var(--term-padding) 0 var(--term-padding) var(--term-padding-compact-x);
}
/* xterm 6.0.0 injects its runtime theme and dimension sheets as <style>
   children of .xterm-screen — inside the terminal, not document.head — and
   this Electron's Chromium (33.x) does not apply the UA `style { display:
   none }`, so the sheets compute `display: inline` and their ~55 KB of rules
   render as in-flow pane content whenever the rows don't cover them: an
   empty pane mid-join, a pane whose render died. Reported as a pane filled
   top to bottom with `.xterm-dom-renderer-owner-1 …` colour rules. A style
   element's rules apply regardless of its own display, so hiding it here
   costs nothing and cannot come back. (e2e: terminal-style-escape.spec.ts.) */
.terminal :deep(.xterm-screen > style) {
  display: none !important;
}
/* Inverse-video DEFAULT cells: xterm's contrast checker measures the swapped ink against itself and rewrites it inline to a ~3:1 gray — the aplexer status bar's washout. This restates the xterm-fg-257 rule it short-circuits, with var(--term-bg) the theme ink by the parity gate. Mechanism and the audit pinning the 257 constant: tests/terminalInverseContrast.test.ts */
.terminal :deep(.xterm-bg-257:not(.xterm-dim)) {
  color: var(--term-bg) !important;
}
</style>
