// @vitest-environment jsdom
import { createPinia, setActivePinia } from 'pinia';
import { computed, defineComponent, h, ref, type ComputedRef, type Ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Box } from '@pocketshell/core/shared/popupPlacement';
import { buildWorkspaceTabs, type WorkspaceTab } from '@pocketshell/core/shared/workspaceTabs';
import {
  listingHoldsSessionName,
  nextFreeSessionName,
  type LaunchChoice,
  type SessionSummary,
  type StartSessionResult,
} from '@pocketshell/core';
import { provideApi } from '../src/app/ipc';
import type { PocketShellApi } from '../src/app/api';
import { useSessionLaunch } from '../src/app/useSessionLaunch';
import { useConnectionStore } from '../src/app/stores/connection';
import { useProjectsStore } from '../src/app/stores/projects';
import { useSessionsStore } from '../src/app/stores/sessions';
import { useShellsStore } from '../src/app/stores/shells';

/**
 * PocketShell-io/pocketshell#3246. The phone report: "New session" in a folder
 * whose default session was already open answered "already open in this
 * folder" and created nothing. The name is the dialog's now, and a host that
 * still hands back an open session moves the create on to the next free name.
 *
 * Runs in core's own vitest (`npm test` under packages/ui); it is not part of
 * the app repo's js-unit-test-manifest.
 */
const FOLDER = '/home/u/git/bots-management';
const BASE = 'git-bots-management';
const CHOICE: LaunchChoice = { kind: 'claude', dir: FOLDER, skipPermissions: true, profile: null };

function row(tag: string): SessionSummary {
  return { name: tag, created: 1, activity: 1, attached: false, path: FOLDER, backend: 'aplexer', workspace: FOLDER, tag, aplexerId: `${tag}-id` };
}

function startResult(name: string, reused: boolean): StartSessionResult {
  return { ok: true, sessionName: name, folder: FOLDER, reused, via: 'aplexer', aplexerId: `${name}-id`, error: null, code: null };
}

/**
 * A host whose `sessions create` is attach-or-create and whose free-name walk
 * cannot see aplexer sessions — the phone on the build that reported this.
 * With no requested name it derives the folder's own.
 */
function attachOrCreateHost(live: Set<string>) {
  return vi.fn(async (_id: string, _path: string, customName?: string): Promise<StartSessionResult> => {
    const name = customName ?? BASE;
    if (live.has(name)) return startResult(name, true);
    live.add(name);
    return startResult(name, false);
  });
}

interface Fixture {
  launch: ReturnType<typeof useSessionLaunch>;
  projects: ReturnType<typeof useProjectsStore>;
  sessions: ReturnType<typeof useSessionsStore>;
  selected: Ref<string | null>;
  goToTab: Mock;
  /** The folder's rows, read fresh off the store. */
  folderSessions: ComputedRef<SessionSummary[]>;
  /** The bar over those rows. */
  tabs: ComputedRef<WorkspaceTab[]>;
}

const mounted: VueWrapper[] = [];

/** The composable under a throwaway component, wired the way the folder view wires it. */
async function mountLaunch(): Promise<Fixture> {
  const pinia = createPinia();
  setActivePinia(pinia);
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div/>' } }] });
  const connection = useConnectionStore();
  connection.connectionId = 'conn-1';
  const sessions = useSessionsStore();
  const projects = useProjectsStore();
  const selected = ref<string | null>(null);
  const goToTab = vi.fn();
  const folderSessions = computed(() => sessions.sessions.filter((session) => session.path === FOLDER));
  const tabs = computed(() => buildWorkspaceTabs(folderSessions.value.map((session) => ({ name: session.name, created: session.created }))));
  let launch!: ReturnType<typeof useSessionLaunch>;
  const Host = defineComponent({
    setup() {
      launch = useSessionLaunch({
        connection,
        projects,
        sessions,
        shells: useShellsStore(),
        tabs,
        getActiveTab: () => null,
        sessionMeta: computed(() => new Map()),
        folderPath: computed(() => FOLDER),
        folderSessions,
        selected,
        persist: () => undefined,
        goToTab,
        focusActiveTab: () => undefined,
        addAnchor: ref<Box | null>(null),
      });
      return () => h('div');
    },
  });
  const wrapper = mount(Host, { global: { plugins: [pinia, router] } });
  mounted.push(wrapper);
  await flushPromises();
  return { launch, projects, sessions, selected, goToTab, folderSessions, tabs };
}

beforeEach(() => {
  setActivePinia(createPinia());
  provideApi({
    ssh: { onState: () => () => undefined },
    shell: { input: vi.fn(async () => true) },
  } as unknown as PocketShellApi);
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
});

describe('useSessionLaunch names', () => {
  it('asks the host for the name the dialog showed', async () => {
    const live = new Set([BASE]);
    const f = await mountLaunch();
    f.sessions.addPending(row(BASE), 0);
    const start = vi.spyOn(f.projects, 'start').mockImplementation(attachOrCreateHost(live));

    await f.launch.createSession(null, `${BASE}-2`);

    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith('conn-1', FOLDER, `${BASE}-2`, 'unique');
    expect(f.launch.createError.value).toBeNull();
    expect(f.selected.value).toBe(`${BASE}-2`);
    expect(f.sessions.sessions.map((session) => session.name).sort()).toEqual([BASE, `${BASE}-2`]);
  });

  it('moves to the next free name when the host answers with an already-open session', async () => {
    // The folder's default session is open and the walk could not see it, so
    // the first ask came back as that session. The refusal used to land here.
    const live = new Set([BASE]);
    const f = await mountLaunch();
    f.sessions.addPending(row(BASE), 0);
    const start = vi.spyOn(f.projects, 'start').mockImplementation(attachOrCreateHost(live));

    await f.launch.createSession(null);

    expect(start.mock.calls.map((call) => call[2])).toEqual([undefined, `${BASE}-2`]);
    expect(f.launch.createError.value).toBeNull();
    expect(f.selected.value).toBe(`${BASE}-2`);
  });

  it('walks a typed name the folder already holds, once', async () => {
    const live = new Set(['faq']);
    const f = await mountLaunch();
    f.sessions.addPending(row('faq'), 0);
    const start = vi.spyOn(f.projects, 'start').mockImplementation(attachOrCreateHost(live));

    await f.launch.createSession(null, 'faq');

    expect(start.mock.calls.map((call) => call[2])).toEqual(['faq', 'faq-2']);
    expect(f.launch.createError.value).toBeNull();
    expect(f.selected.value).toBe('faq-2');
  });

  it('refuses, and arms nothing, when the second answer is already open too', async () => {
    const f = await mountLaunch();
    f.sessions.addPending(row(BASE), 0);
    const start = vi.spyOn(f.projects, 'start').mockImplementation(async () => startResult(BASE, true));

    await f.launch.createSession(CHOICE);

    expect(start).toHaveBeenCalledTimes(2);
    expect(f.launch.createError.value).toContain('already open in this folder');
    expect(f.launch.createError.value).toContain('Claude was not launched');
    expect(f.selected.value).toBeNull();
    expect(f.sessions.sessions.map((session) => session.name)).toEqual([BASE]);
  });

  it('a rename frees the old name: the create after it lands on a new tab', async () => {
    const live = new Set([BASE]);
    const f = await mountLaunch();
    f.sessions.addPending(row(BASE), 0);
    const start = vi.spyOn(f.projects, 'start').mockImplementation(attachOrCreateHost(live));

    // The rename the tab bar commits: the host retags the session and the row
    // moves on that tick, so the old name is free again from here on.
    live.delete(BASE);
    live.add(`${BASE}-old`);
    f.sessions.renameLocal(BASE, `${BASE}-old`, FOLDER);

    // What the dialog prefills: the folder's own name, nothing holding it now.
    const shown = nextFreeSessionName(BASE, (candidate) => listingHoldsSessionName(f.folderSessions.value, candidate));
    expect(shown).toBe(BASE);

    await f.launch.createSession(null, shown ?? undefined);

    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith('conn-1', FOLDER, BASE, 'unique');
    expect(f.launch.createError.value).toBeNull();
    expect(f.selected.value).toBe(BASE);
    expect(f.tabs.value.map((tab) => tab.session).sort()).toEqual([BASE, `${BASE}-old`]);
  });
});
