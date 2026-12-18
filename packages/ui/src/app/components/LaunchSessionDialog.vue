<script setup lang="ts">
// LaunchSessionDialog: the folder workspace's `+` -> "New session…".
//
// ## Why this is not NewSessionDialog, and why it does not drift from it
//
// NewSessionDialog answers ONE question — *which folder* — by browsing,
// creating or cloning one. Inside a folder workspace that question is already
// answered, and the question left is
// *which agent*. Merging the two would mean the `+` flow re-asks a question it
// already knows the answer to, which is exactly the friction the `+` menu
// existed to avoid.
//
// The drift the merge would have prevented is prevented a different way: both
// dialogs end at the SAME command builder, `src/shared/agentLaunch.ts`, which
// is the only place that knows how to spell a flag, and which is pinned
// against the captured `--help` output. A second dialog cannot invent a
// second command.
//
// ## Why it emits a choice instead of creating the session
//
// The old `+` menu created a session and only THEN discovered the command it
// meant to type was malformed (`pocketshell agent claude` with no `--dir`,
// exit 2), leaving the user with a plain shell and a usage message to read.
// So this dialog owns validation and owns nothing else: `launchBlocker` runs
// on every keystroke, the confirm button is dead while it returns a reason,
// and the parent only starts creating once a launch is known to be
// well-formed. Cancel costs nothing because nothing was created.
//
// ## Shape, versus the phone's `SessionTypePickerSheet`
//
// Ported: the Shell|Agent segmented control, the agent segmented control, the
// skip-permissions row (default ON, hidden for opencode), and the profile
// picker (shown only when the host lists a real choice). Diverged:
//   - the session name is a field of its own, prefilled with the name the
//     create will ask for. It used to be derived host-side with no way to
//     touch it, and on a phone — where this dialog is the only create path —
//     a session could not be named before it existed. The prefill is the
//     folder's own name moved past any this folder's sessions already hold,
//     so the usual case is still nothing to type;
//   - no start-folder field — the workspace already fixes it;
//   - The host engine catalog comes from `a engines --json`. A small static
//     list appears only if that query fails; shell remains a separate choice.
//   - the answers PERSIST (the phone resets every open) — see
//     `AppSettings.agentLaunchDefaults`;
//   - an empty or failed profile fetch says so in a line, where the phone
//     shows nothing at all.
//
// `nameField` is false where an earlier step already named the session (the
// session panel's dialog), so that flow is never asked twice.
import { computed, onMounted, ref, watch } from 'vue';
import AppIcon from '@ui/components/AppIcon.vue';
import OverlayPanel from './OverlayPanel.vue';
import { useAgentsStore } from '../stores/agents';
import { useConnectionStore } from '../stores/connection';
import { useSettingsStore } from '../stores/settings';
import { displayPath, useProjectsStore } from '../stores/projects';
import { useCompact } from '../usePhoneSheet';
import {
  buildLaunchCommand,
  kindLabel,
  kindUnavailableReason,
  launchableKindsFor,
  launchBlocker,
  listingHoldsSessionName,
  nextFreeSessionName,
  normalisePart,
  profileFlagName,
  profilesFor,
  sanitisePart,
  supportsProfiles,
  supportsSkipPermissions,
  type HostAgentSupport,
  type LaunchChoice,
  type LaunchableKind,
  type SessionSummary,
} from '@pocketshell/core';

const props = withDefaults(defineProps<{
  /** The folder the session starts in. Null when the folder has no host path. */
  folderPath: string | null;
  /** What to call it in the header. */
  folderLabel: string;
  /** This folder's session rows: the names a new session here must not land on. */
  sessions?: SessionSummary[];
  /**
   * False when an earlier step already fixed the name, in which case `confirm`
   * carries no name and the caller keeps its own.
   */
  nameField?: boolean;
}>(), { sessions: () => [], nameField: true });

const emit = defineEmits<{
  /**
   * Create a session here and launch this. `choice` is null for a plain shell,
   * which creates a session and types nothing into it. `name` is the session
   * name to ask the host for, or null when this dialog has no name field.
   */
  confirm: [choice: LaunchChoice | null, name: string | null];
  close: [];
}>();

const agents = useAgentsStore();
const connection = useConnectionStore();
const projects = useProjectsStore();
const settings = useSettingsStore();
/** Compact (a phone): the name field keeps the 48px hit minimum. */
const compact = useCompact();

/** Shell or agent — the phone's first control, and its default (Agent). */
const wantsAgent = ref(true);
const kind = ref<LaunchableKind>(settings.agentLaunchDefaults.kind);
const skipPermissions = ref(settings.agentLaunchDefaults.skipPermissions);
/** Wait for the host catalog before showing its offline fallback. */
const launchableKinds = computed(() =>
  agents.agentKindsResolved ? launchableKindsFor(agents.agentKinds) : [],
);
/**
 * The picked profile NAME, per engine, seeded from last time.
 *
 * Per engine rather than one value because switching claude -> codex -> claude
 * must not silently carry a claude profile into codex, where the host would
 * reject it. A copy, not the stored object: nothing is written back until the
 * user confirms.
 */
const pickedProfile = ref<Record<string, string>>({ ...settings.agentLaunchDefaults.profiles });

/** Profiles for the selected engine, in host order (its default first). */
const engineProfiles = computed(() => profilesFor(kind.value, agents.profiles));

/**
 * The profile row currently selected, falling back to the host's default.
 *
 * The fallback is what makes a remembered name that the host dropped harmless:
 * it simply stops matching and the default takes over.
 */
const activeProfile = computed(() => {
  const remembered = pickedProfile.value[kind.value];
  const match = engineProfiles.value.find((p) => p.name === remembered);
  return match ?? engineProfiles.value.find((p) => p.default) ?? engineProfiles.value[0] ?? null;
});

/** Only worth showing a picker when there is something to pick BETWEEN. */
const showProfiles = computed(
  () => wantsAgent.value && supportsProfiles(kind.value) && engineProfiles.value.length > 1,
);

const choice = computed<LaunchChoice | null>(() => {
  if (!wantsAgent.value) return null;
  return {
    kind: kind.value,
    dir: props.folderPath ?? '',
    skipPermissions: skipPermissions.value,
    profile: profileFlagName(activeProfile.value?.name ?? null, engineProfiles.value),
  };
});

/** The available engine IDs and the independent executable-path probe. */
const hostSupport = computed<HostAgentSupport>(() => ({
  engineIds: agents.agentKinds,
  binaries: agents.agentBinaries,
  probing: agents.agentKindsProbing,
}));

/** Why this host cannot start [k], for the dimming and the tooltip on its segment. */
function unavailable(k: LaunchableKind): string | null {
  return kindUnavailableReason(k, hostSupport.value);
}

/**
 * Why confirming would not work, or null. A plain shell needs a folder too —
 * the session is created with `-c <folder>` either way — so the folder check
 * runs for both, which is why the shell branch borrows an agent kind purely to
 * satisfy the shape.
 *
 * `hostSupport` is passed only on the AGENT branch: a plain shell needs no
 * agent engine, and a host whose catalog query failed still gets the static
 * fallback.
 */
const blocker = computed(() =>
  choice.value
    ? launchBlocker(choice.value, hostSupport.value)
    : launchBlocker({ kind: 'claude', dir: props.folderPath ?? '' }),
);

/** The literal line that will be typed, shown so it is never a mystery. */
const preview = computed(() => (choice.value ? buildLaunchCommand(choice.value) : null));

// ---- the session name ------------------------------------------------------
//
// The field shows the name the create will ask for and lets the user change
// it. What it starts from is the HOST's derivation for this folder (the same
// `deriveName` the session panel previews with, so an aplexer host's `main`
// and a tmux host's folder-derived name are both right), moved along the
// `-2`, `-3`… walk past every name one of this folder's sessions holds. So
// the folder whose default session is already open proposes `foo-2` instead of
// proposing a name the host would hand straight back.

/** The name the host derives for this folder, before any suffix. */
const derivedName = ref('');
/** What the user typed, once they type; null until then, so the prefill can still move. */
const nameDraft = ref<string | null>(null);

function taken(candidate: string): boolean {
  return listingHoldsSessionName(props.sessions, candidate);
}

/** The name the create will ask for. */
const proposedName = computed(
  () => nameDraft.value ?? nextFreeSessionName(derivedName.value, taken) ?? derivedName.value,
);

/** Said when the typed name is one this folder already holds. */
const takenHint = computed(() => {
  const typed = nameDraft.value;
  if (!typed || !taken(typed)) return null;
  const next = nextFreeSessionName(typed, taken);
  return next && next !== typed
    ? `“${typed}” is already open in this folder, so the new session will be “${next}”.`
    : `“${typed}” is already open in this folder.`;
});

// A later derivation always wins: the folder or the connection can change
// while an earlier `deriveName` is still in flight.
let derivation = 0;
watch(
  () => [props.folderPath, connection.connectionId] as const,
  async ([folder, id]) => {
    const current = ++derivation;
    derivedName.value = '';
    if (!folder || !id) return;
    try {
      const name = await projects.deriveName(id, folder);
      if (current === derivation) derivedName.value = name;
    } catch {
      // Unresolved: the field stays empty and the create lets the host derive it.
    }
  },
  { immediate: true },
);

/**
 * Rewrite the characters a session name could not keep AS THE USER TYPES —
 * and only those: `normalisePart`, not the full `sanitisePart`, because the
 * edge trim cannot run per keystroke (a `-` typed at the end would be eaten
 * on landing, the rename field's own lesson). The commit trims.
 */
function onNameInput(event: Event): void {
  const field = event.target as HTMLInputElement;
  const cleaned = normalisePart(field.value);
  if (cleaned !== field.value) field.value = cleaned;
  nameDraft.value = cleaned;
}

onMounted(() => {
  if (!connection.connectionId) return;
  void agents.loadProfiles(connection.connectionId);
  // Re-asked on every open so current host configuration and availability are
  // reflected immediately.
  void agents.loadAgentKinds(connection.connectionId);
});

watch(launchableKinds, (kinds) => {
  if (kinds.length > 0 && !kinds.includes(kind.value)) kind.value = kinds[0];
}, { immediate: true });

// Switching to an engine that cannot take one drops a stale profile from the
// preview immediately, rather than at confirm time.
watch(kind, () => {
  if (!supportsProfiles(kind.value)) delete pickedProfile.value[kind.value];
});

function pickProfile(name: string): void {
  pickedProfile.value = { ...pickedProfile.value, [kind.value]: name };
}

/**
 * Remember the answers, then hand the choice up.
 *
 * Written on CONFIRM and not on every change: a dialog the user opened, poked
 * at and cancelled should leave the defaults where they were.
 */
function onConfirm(): void {
  if (blocker.value) return;
  settings.agentLaunchDefaults = {
    kind: kind.value,
    skipPermissions: skipPermissions.value,
    profiles: { ...pickedProfile.value },
  };
  // A name that sanitises to nothing (blank, or only `-`) is no override: the
  // create derives one instead of asking the host for ``.
  const name = props.nameField ? sanitisePart(proposedName.value) || null : null;
  emit('confirm', choice.value, name);
}
</script>

<template>
  <OverlayPanel title="New session" size="sm" @close="emit('close')">
    <div class="launch" :class="{ compact }">
      <p class="where muted">
        in
        <code :title="folderPath ?? ''">{{
          folderPath ? displayPath(folderPath, projects.home) : folderLabel
        }}</code>
      </p>

      <!-- ---- the name ----
           The name the create will ask for, editable. Prefilled with the
           folder's own name moved past any this folder's sessions hold, so
           the usual case is nothing to type. -->
      <section v-if="nameField" class="field">
        <span class="field-label">Session name</span>
        <input
          class="name-input"
          type="text"
          spellcheck="false"
          autocomplete="off"
          autocapitalize="off"
          aria-label="Session name"
          placeholder="derived from the folder"
          :value="proposedName"
          @input="onNameInput"
          @keydown.enter.prevent="onConfirm"
        />
      </section>
      <p v-if="takenHint" class="hint muted" data-testid="name-taken-hint">{{ takenHint }}</p>

      <!-- ---- shell or agent ---- -->
      <section class="field">
        <span class="field-label">Session type</span>
        <div class="segmented" role="tablist">
          <button
            v-for="opt in [
              { on: false, label: 'Shell' },
              { on: true, label: 'Agent' },
            ]"
            :key="opt.label"
            class="segment"
            :class="{ on: wantsAgent === opt.on }"
            role="tab"
            :aria-selected="wantsAgent === opt.on"
            @click="wantsAgent = opt.on"
          >
            {{ opt.label }}
          </button>
        </div>
      </section>

      <template v-if="wantsAgent">
        <!-- A cataloged engine stays visible, with its availability reason in
             the segment tooltip when this selection cannot launch. -->
        <section class="field">
          <span class="field-label">Agent</span>
          <div class="segmented" role="tablist">
            <button
              v-for="k in launchableKinds"
              :key="k"
              class="segment"
              :class="{ on: kind === k, unavailable: unavailable(k) !== null }"
              role="tab"
              :aria-selected="kind === k"
              :title="unavailable(k) ?? ''"
              @click="kind = k"
            >
              {{ kindLabel(k) }}
            </button>
          </div>
        </section>
        <p v-if="!agents.agentKindsResolved" class="hint muted">Checking this host’s engine catalog…</p>
        <p v-else-if="!launchableKinds.length" class="hint muted">No available agent engines on this host.</p>

        <!-- ---- skip permissions ----
             Absent, not disabled, for opencode: the helper's own help calls
             the flag a "No-op for opencode", and a control that cannot do
             anything is worse than no control. -->
        <section v-if="supportsSkipPermissions(kind)" class="field toggle-field">
          <span class="field-label">Permissions</span>
          <button
            class="toggle"
            :class="{ on: skipPermissions }"
            role="switch"
            :aria-checked="skipPermissions"
            @click="skipPermissions = !skipPermissions"
          >
            <AppIcon :name="skipPermissions ? 'toggle-right' : 'toggle-left'" :size="16" />
            <span>{{ skipPermissions ? 'Skip permission prompts' : 'Ask before each action' }}</span>
          </button>
        </section>

        <!-- ---- which profile ---- -->
        <section v-if="showProfiles" class="field profile-field">
          <span class="field-label">Profile</span>
          <div class="chips">
            <button
              v-for="p in engineProfiles"
              :key="p.name"
              class="chip"
              :class="{ on: activeProfile?.name === p.name }"
              :title="p.configDir ?? 'the agent’s own default config directory'"
              @click="pickProfile(p.name)"
            >
              {{ p.name }}
            </button>
          </div>
        </section>

        <!-- An empty or failed profile list is a NORMAL state: a profile is
             optional and its absence means the engine default, which is what
             omitting `--profile` selects anyway. Said in a line so the user
             knows the picker is not simply missing. -->
        <p v-else-if="agents.profilesError" class="hint muted">
          <AppIcon name="alert-triangle" :size="12" />
          Could not list this host’s agent profiles, so {{ kindLabel(kind) }} will start
          on its default configuration.
        </p>
        <p
          v-else-if="supportsProfiles(kind) && !agents.profilesLoading && !engineProfiles.length"
          class="hint muted"
        >
          This host has no {{ kindLabel(kind) }} profiles configured, so it will start on
          its default configuration.
        </p>

        <p v-if="preview" class="preview">
          <code>{{ preview }}</code>
        </p>
      </template>
      <p v-else class="hint muted">A plain shell in this folder. No agent is started.</p>

      <p v-if="blocker" class="error">{{ blocker }}</p>

      <footer class="actions">
        <button class="btn-secondary" @click="emit('close')">Cancel</button>
        <button class="btn-primary" :disabled="blocker !== null" @click="onConfirm">
          Create session
        </button>
      </footer>
    </div>
  </OverlayPanel>
</template>

<style scoped>
.launch {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
  padding: var(--sp-4);
}
.where {
  margin: 0;
  font-size: var(--fs-200);
}
.where code,
.preview code {
  font-family: var(--font-mono);
}

.field {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  font-size: var(--fs-200);
}
.profile-field {
  align-items: flex-start;
}
.field-label {
  flex: 0 0 auto;
  min-width: 6.5rem;
  color: var(--fg-secondary);
}

/* The session name. Same frame as the session panel's `.text-input`; on a
   phone the 48px hit minimum outranks the control height. */
.name-input {
  flex: 1;
  min-width: 0;
  height: var(--control-h);
  padding: 0 var(--sp-2);
  background: var(--surface-2);
  /* WCAG 1.4.11: --border is 1.49:1 and cannot be a control's sole boundary. */
  border: 1px solid var(--border-strong);
  border-radius: var(--r-md);
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: var(--fs-300);
}
.launch.compact .name-input {
  min-height: var(--hit-min);
}
.name-input::placeholder {
  color: var(--fg-muted);
  font-family: var(--font-ui);
}
.name-input:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

/* Same segmented register as NewSessionDialog's route selector. */
.segmented {
  flex: 1;
  /* A catalog with every engine installed does not fit one row at the `sm`
     panel width — the row once forced the whole dialog to scroll sideways.
     Segments wrap instead, on a grid so every line keeps the same equal
     columns: no lone engine dangles on its own row, stretched across it.
     The two-segment Shell|Agent row still fills one line, because auto-fit
     collapses the tracks nothing occupies. */
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(6.5rem, 1fr));
  gap: var(--sp-1);
  padding: var(--sp-1);
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
}
.segment {
  white-space: nowrap;
  height: var(--control-h);
  background: transparent;
  border: none;
  border-radius: var(--r-sm);
  color: var(--fg-secondary);
  cursor: pointer;
  font-family: var(--font-ui);
  font-size: var(--fs-300);
  font-weight: var(--fw-medium);
  transition:
    background var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease);
}
.segment:hover:not(.on) {
  background: var(--state-hover);
  color: var(--fg);
}
.segment.on {
  background: var(--accent-soft);
  color: var(--accent);
}
/* Reads as unavailable at a glance, stays clickable so the reason is
   reachable. Selecting one keeps the `on` background, because the user did
   select it and the segmented control must not lie about which tab is
   current — the red blocker line below is what says it cannot be created. */
.segment.unavailable:not(.on) {
  opacity: var(--disabled-opacity);
}

.toggle-field .toggle {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  height: var(--control-h);
  padding: 0 var(--sp-2);
  background: transparent;
  border: 1px solid transparent;
  border-radius: var(--r-md);
  color: var(--fg-secondary);
  cursor: pointer;
  font-family: var(--font-ui);
  font-size: var(--fs-300);
}
.toggle:hover {
  background: var(--state-hover);
  color: var(--fg);
}
.toggle.on {
  color: var(--accent);
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-1);
  flex: 1;
  min-width: 0;
}
.chip {
  height: var(--control-h);
  padding: 0 var(--sp-3);
  background: var(--surface-2);
  border: 1px solid var(--border-strong);
  border-radius: var(--r-md);
  color: var(--fg-secondary);
  cursor: pointer;
  font-family: var(--font-ui);
  font-size: var(--fs-200);
}
.chip:hover:not(.on) {
  color: var(--fg);
  background: var(--state-hover);
}
.chip.on {
  background: var(--accent-soft);
  border-color: transparent;
  color: var(--accent);
}

.hint {
  display: flex;
  align-items: flex-start;
  gap: var(--sp-2);
  margin: 0;
  font-size: var(--fs-200);
}
.hint .app-icon {
  margin-top: 3px;
  color: var(--warning);
}

/* The exact line that gets typed. A launch the user cannot read is a launch
   they cannot report when it goes wrong. Soft-wrapped rather than scrolled:
   `overflow-x` on Windows draws a full scrollbar with arrow buttons just to
   reach the tail of the command. */
.preview {
  margin: 0;
  padding: var(--sp-2);
  border-radius: var(--r-md);
  background: var(--surface-2);
  border: 1px solid var(--border);
  color: var(--fg-secondary);
  font-size: var(--fs-200);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--sp-2);
  padding-top: var(--sp-3);
  border-top: 1px solid var(--border);
}
.btn-primary,
.btn-secondary {
  height: var(--control-h);
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  padding: 0 var(--sp-4);
  border-radius: var(--r-md);
  cursor: pointer;
  font-family: var(--font-ui);
  font-size: var(--fs-300);
  font-weight: var(--fw-semibold);
  transition:
    background var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease);
}
.btn-primary {
  background: var(--accent);
  color: var(--on-accent);
  border: 1px solid var(--border-strong);
}
.btn-primary:hover:not(:disabled) {
  background: var(--accent-dim);
  color: var(--fg);
}
.btn-primary:disabled {
  opacity: var(--disabled-opacity);
  cursor: default;
}
.btn-secondary {
  background: var(--surface-2);
  border: 1px solid var(--border-strong);
  color: var(--fg-secondary);
  font-weight: var(--fw-medium);
}
.btn-secondary:hover {
  color: var(--fg);
}
.error {
  margin: 0;
  color: var(--error);
  font-size: var(--fs-200);
}
</style>
