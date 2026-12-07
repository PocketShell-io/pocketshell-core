import { computed, onBeforeUnmount, ref, watch, type ComputedRef, type Ref } from 'vue';
import { api } from './ipc';
import { useComposerStore } from './stores/composer';
import { useSettingsStore } from './stores/settings';
import { useShellsStore } from './stores/shells';
import { deliverPayload, type ComposerAgentKind } from '@pocketshell/core';
import type { useComposerDraft } from './useComposerDraft';

/** The component's reactive props, as the send paths read them. */
export interface ComposerSendProps {
  readonly agentKind?: ComposerAgentKind | null;
  readonly sessionName: string;
  readonly workspace?: string | null;
}

export interface ComposerSendDeps {
  composer: ReturnType<typeof useComposerStore>;
  shells: ReturnType<typeof useShellsStore>;
  settings: ReturnType<typeof useSettingsStore>;
  /** The model half: the key, the session key, the state record, and focus. */
  draft: Pick<ReturnType<typeof useComposerDraft>, 'key' | 'sessionKey' | 'state' | 'focusDraft'>;
  props: ComposerSendProps;
  /** Hand the keyboard to the terminal after a delivered, closed send. */
  focusTerminal: () => void;
  /** On compact (phone) layouts, a delivered Send collapses the sheet so terminal output is visible. */
  compact?: ComputedRef<boolean>;
}

/**
 * Sending the prompt, and the armed Discard beside it. Extracted from
 * PromptComposer.vue with its reasoning; the controls row binds the returned
 * handlers, and the Escape/Enter keyboard paths call `onSend` and `onDiscard`
 * so no keystroke can drift from its button.
 */
export function useComposerSend(deps: ComposerSendDeps): {
  canSend: ComputedRef<boolean>;
  discardArmed: Ref<boolean>;
  onDiscardClick: () => void;
  onSend: () => Promise<void>;
  onSubmit: (options: { enter: boolean; focus?: boolean }) => Promise<boolean>;
  onDiscard: () => void;
} {
  const composer = deps.composer;
  const settings = deps.settings;
  const { key, sessionKey, state, focusDraft } = deps.draft;

  const canSend = computed(() => {
    const st = state.value;
    return (st.draft.length > 0 || st.attachments.length > 0) && !st.sendInFlight;
  });

  async function onSend(): Promise<void> {
    await onSubmit({ enter: true });
  }

  /**
   * Send (`enter: true`), or Insert (`enter: false`): the same delivery
   * without the submit key, for a platform input source (the phone's
   * dictation panel). An Insert never closes the composer, whatever the
   * close-on-send setting says: the text is at the prompt, not submitted, so
   * the user is still composing. `focus: false` leaves the keyboard focus
   * where it is: a voice source delivers without raising a soft keyboard.
   */
  async function onSubmit(options: { enter: boolean; focus?: boolean }): Promise<boolean> {
    const k = key.value;
    const shellId = deps.shells.shellIdFor(sessionKey.value);
    // The user's Settings → Advanced "Enter-key delay", read per send so a
    // change applies to the next Send. Its default is composerTiming's 250 ms,
    // the gap Codex's TUI needs before Enter (TmuxSessionViewModel.kt:12135),
    // so every route keeps its shipped timing until the user moves it.
    const submitDelayMs = settings.submitEnterDelayMs;
    // The pane's pager probe, read at gesture time. Aplexer's scrollback pager
    // swallows every byte while it is up, so a prompt typed into it is simply
    // lost — the send below asks the pane and leaves the pager first when the
    // answer says so. Null from a bare or probe-less pane: deliver as always.
    const probeScroll = deps.shells.pagerProbeFor(sessionKey.value) ?? undefined;

    const closeAfterSend = options.enter && (settings.closeComposerOnSend || (deps.compact?.value ?? false));
    const delivered = await composer.send(
      k,
      async (payload) => {
        if (!shellId) return false;
        // Every send writes into the pane's PTY and waits submitDelayMs
        // before its separate Enter write.
        return deliverPayload(payload, {
          // Fenced on name AND workspace: the shellId came out of the
          // workspace-qualified registry, and the fence re-checks it main-side
          // so a stale id can refuse instead of writing into a stranger's pane.
          write: (data) => api.shell.input(shellId, data, deps.props.sessionName, deps.props.workspace ?? undefined),
          submitDelayMs,
          probeScroll,
          submit: options.enter,
        });
      },
      { closeOnDelivery: closeAfterSend },
    );
    // The store has already closed it on a delivered send when the setting is on;
    // all that is left here is where the keyboard goes. Sent and shut means the
    // terminal — which is also what makes the next keystroke re-open the panel.
    // A failed send leaves the card up with its banner, so the caret goes back to
    // the draft the user still has to deal with.
    if (options.focus === false) return delivered;
    if (delivered && closeAfterSend) deps.focusTerminal();
    else focusDraft();
    return delivered;
  }

  /**
   * Discard lives in the control row, behind a two-click arm. The reported trap
   * that put it there: the button used to sit inside the error banner, so a user
   * staring at "Attachment upload failed" read Discard as "remove the failed
   * attachment" — and lost a dictated prompt for it. The banner now dismisses
   * (the store's `dismissError`, message only), and the control that genuinely
   * throws work away says so in the place actions live and asks twice. A dictated
   * prompt is expensive to re-speak; one extra click to clear a stray character
   * is not, so the arm is unconditional rather than gated on draft length.
   */
  const DISCARD_ARM_MS = 5000;
  const discardArmed = ref(false);
  let disarmTimer: ReturnType<typeof setTimeout> | null = null;

  function disarmDiscard(): void {
    discardArmed.value = false;
    if (disarmTimer !== null) {
      clearTimeout(disarmTimer);
      disarmTimer = null;
    }
  }

  function onDiscardClick(): void {
    if (!discardArmed.value) {
      discardArmed.value = true;
      disarmTimer = setTimeout(disarmDiscard, DISCARD_ARM_MS);
      return;
    }
    onDiscard();
  }

  /** Content or session moved under the armed click — what it aimed at is gone. */
  watch([() => state.value.draft, () => state.value.attachments.length, key], disarmDiscard);

  function onDiscard(): void {
    disarmDiscard();
    composer.discard(key.value);
    focusDraft(0);
  }

  // The timer is this cluster's own; it dies with the mount.
  onBeforeUnmount(disarmDiscard);

  return { canSend, discardArmed, onDiscardClick, onSend, onSubmit, onDiscard };
}
