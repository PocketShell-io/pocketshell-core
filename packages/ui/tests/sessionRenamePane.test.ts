// @vitest-environment jsdom
import { createPinia, setActivePinia } from 'pinia';
import { computed, defineComponent, h, nextTick, onMounted, onBeforeUnmount, ref, type PropType } from 'vue';
import { mount, flushPromises } from '@vue/test-utils';
import { createMemoryHistory, createRouter, RouterView, useRoute, useRouter } from 'vue-router';
import { beforeEach, describe, expect, it } from 'vitest';
import { provideApi } from '../src/app/ipc';
import type { PocketShellApi } from '../src/app/api';
import { useConnectionStore } from '../src/app/stores/connection';
import { useSessionsStore } from '../src/app/stores/sessions';
import { useFilesStore } from '../src/app/stores/files';
import { useProjectsStore } from '../src/app/stores/projects';
import { useComposerStore } from '../src/app/stores/composer';
import { useFolderTree } from '../src/app/folderTree';
import { useWorkspaceMemory } from '../src/app/useWorkspaceMemory';
import { useWorkspaceTabs } from '../src/app/useWorkspaceTabs';
import { useSessionRename, type RenameablePaneRef } from '../src/app/useSessionRename';
import type { WorkspaceTab } from '@pocketshell/core/shared/workspaceTabs';

/**
 * A rename must be a relabel of the OPEN pane, never its teardown.
 *
 * adoptRenamedSession used to drop "the leftover destination record" by
 * filtering `openPanes` on `toIdentity` unconditionally — but an aplexer
 * rename moves only the tag, the identity is the row's immutable UUID, and
 * `toIdentity === fromIdentity`: the filter deleted THE RENAMED PANE ITSELF.
 * The TerminalView unmounted (its closeShell took the pool's live client with
 * it), the workspace rendered the black nothing behind it, and nothing
 * mounted a replacement — the upsert watcher keys on an identity a rename
 * does not change. The user saw a black pane and had to switch tabs away and
 * back to get their session re-attached (reported twice: 2026-12-01 and
 * 2026-12-12).
 *
 * These specs run the REAL rename flow — useWorkspaceMemory + useWorkspaceTabs
 * + useSessionRename over the real stores — against a pane stub that records
 * its mount/unmount and the (identity, session) it is showing, and pin:
 * the pane survives an aplexer rename mounted and re-labelled; the same for a
 * tmux-shaped rename whose identity does move; and the case the leftover drop
 * exists for, renaming onto a stale record, which must end with ONE record.
 */

const ID1 = '538ec222-0384-4393-b9cf-c0e83c365d66';

function aplexerRow(name: string, workspace = '/work/a') {
  return {
    name, created: 1, activity: 2, attached: false, path: workspace,
    backend: 'aplexer' as const, workspace, tag: name, aplexerId: ID1,
  };
}

function tmuxRow(name: string) {
  return {
    name, created: 1, activity: 2, attached: false, path: '/work/a',
    backend: undefined, workspace: undefined, tag: undefined, aplexerId: undefined,
  };
}

const lifecycle: string[] = [];
const showing = ref<{ identity: string; session: string }>({ identity: '', session: '' });

const Pane = defineComponent({
  props: {
    sessionKey: { type: String, required: true },
    sessionName: { type: String },
  },
  setup(props) {
    onMounted(() => lifecycle.push(`mount ${props.sessionKey}`));
    onBeforeUnmount(() => lifecycle.push(`unmount ${props.sessionKey}`));
    return () => {
      showing.value = { identity: props.sessionKey, session: props.sessionName ?? '' };
      return h('div', { class: 'pane', 'data-key': props.sessionKey, 'data-session': props.sessionName ?? '' });
    };
  },
});

let tabsApi: ReturnType<typeof useWorkspaceTabs>;
let renameApi: ReturnType<typeof useSessionRename>;

const Workspace = defineComponent({
  setup() {
    const route = useRoute();
    const router = useRouter();
    const connection = useConnectionStore();
    const sessions = useSessionsStore();
    const folderKey = computed(() => String(route.params['folder'] ?? ''));
    const hostAlias = computed(() => String(route.params['name'] ?? ''));
    const { folders, allFolders } = useFolderTree();
    const folder = computed(() => folders.value.find((d) => d.key === folderKey.value) ?? null);
    const folderPath = computed(() => folder.value?.path ?? folderKey.value);
    const memory = useWorkspaceMemory({
      folderKey, hostAlias,
      routedTab: () => route.query['tab'] as string | undefined,
      getActiveTab: () => tabsApi?.activeTab.value ?? null,
      focusActiveTab: () => {},
    });
    tabsApi = useWorkspaceTabs({
      folder, folderKey, folderPath, hostAlias, allFolders,
      followToFolder: (target, session) => { void router.replace({ name: 'folder', params: { name: hostAlias.value, folder: target }, query: { tab: session } }); },
      sessions, files: useFilesStore(), memory, focusActiveTab: async () => {},
    });
    memory.loadFolderState();
    const { selected, mru, tabOrder, writeTabOrder, persist } = memory;
    renameApi = useSessionRename({
      connection,
      sessions,
      projects: useProjectsStore(),
      composer: useComposerStore(),
      aplexerRefFor: tabsApi.aplexerRefFor,
      identityFor: tabsApi.identityFor,
      openPanes: tabsApi.openPanes,
      terminalRefs: new Map<string, RenameablePaneRef>(),
      selected,
      terminalSession: tabsApi.terminalSession,
      terminalIdentity: tabsApi.terminalIdentity,
      mru,
      tabOrder,
      writeTabOrder,
      persist,
    });
    return () => h('div', tabsApi.terminalPanes.value.map((pane) => {
      const m = tabsApi.sessionMeta.value.get(pane.session);
      return h(Pane, {
        key: pane.id,
        sessionKey: pane.identity,
        sessionName: pane.session,
        backend: m?.backend,
      });
    }));
  },
});

async function setup(initial: unknown[]): Promise<void> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/host/:name/folder/:folder(.*)', name: 'folder', component: Workspace }],
  });
  await router.push({ name: 'folder', params: { name: 'h', folder: '/work/a' }, query: { tab: (initial[0] as { name: string })?.name } });
  const sessions = useSessionsStore();
  useConnectionStore().connectionId = 'c1';
  useProjectsStore().home = '/home/u';
  sessions.sessions = initial as never;
  mount({ render: () => h(RouterView) }, { global: { plugins: [router] } });
  await flushPromises();
}

/** Drive the real rename field: begin on the named tab, type, commit. */
async function renameTab(from: string, to: string): Promise<void> {
  const tab: WorkspaceTab = { kind: 'session', id: from, session: from };
  renameApi.beginRename(tab);
  renameApi.renameText.value = to;
  const commit = renameApi.commitRename();
  await flushPromises();
  await commit;
  await flushPromises();
  await nextTick();
}

beforeEach(() => {
  setActivePinia(createPinia());
  const sessionsStore = useSessionsStore();
  // A catch-all double (every group answers every method; `on*` subscribes a
  // no-op), with the two calls this flow actually makes overridden: the
  // rename host call echoes the new name back as ok, and the confirmation
  // listing echoes whatever the store optimistically holds, so the
  // fire-and-forget refresh cannot masquerade as the bug under test.
  const overrides = {
    projects: { renameSession: async (_c: string, _f: string, to: string) => ({ ok: true, sessionName: to }) },
    helper: { sessionsListing: async () => ({ sessions: sessionsStore.sessions, errors: [] }) },
  };
  provideApi(new Proxy({}, {
    get: (_t, group: string) => {
      const override = (overrides as Record<string, unknown>)[group];
      if (override) return override;
      return new Proxy({}, {
        get: (_t2, method: string) =>
          (method.startsWith('on') ? () => () => undefined : async () => undefined),
      });
    },
  }) as unknown as PocketShellApi);
  lifecycle.length = 0;
});

describe('a rename relabels the open pane instead of tearing it down', () => {
  it('an aplexer rename keeps the pane mounted and moves only its session name', async () => {
    await setup([aplexerRow('hub')]);
    expect(lifecycle).toEqual([`mount aplexer:${ID1}`]);
    expect(showing.value).toEqual({ identity: `aplexer:${ID1}`, session: 'hub' });

    await renameTab('hub', 'dev');

    // THE regression: the pane record was filtered out by its own destination
    // identity (to === from for a UUID identity), unmounting the terminal —
    // the black pane the user had to tab-switch away from and back.
    expect(lifecycle).toEqual([`mount aplexer:${ID1}`]); // no unmount, no second mount
    expect(showing.value).toEqual({ identity: `aplexer:${ID1}`, session: 'dev' });
    expect(tabsApi.openPanes.value).toHaveLength(1); // one record, rewritten in place
    expect(tabsApi.openPanes.value[0]!.session).toBe('dev');
    expect(tabsApi.openPanes.value[0]!.identity).toBe(`aplexer:${ID1}`);
  });

  it('a tmux-shaped rename re-labels through the identity move without a teardown', async () => {
    await setup([tmuxRow('a') as never]);
    expect(lifecycle).toEqual(['mount a']);

    await renameTab('a', 'b');

    expect(lifecycle).toEqual(['mount a']);
    expect(showing.value).toEqual({ identity: 'b', session: 'b' });
    expect(tabsApi.openPanes.value).toHaveLength(1);
    expect(tabsApi.openPanes.value[0]!.session).toBe('b');
    expect(tabsApi.openPanes.value[0]!.identity).toBe('b');
  });

  it('renaming onto a stale destination record retires the leftover and keeps ONE terminal', async () => {
    // The case the leftover drop exists for: a second record holding the
    // destination identity survived beside its live session — exactly the
    // painted-twice state. Identity-MOVING renames (tmux name keys, the
    // workspace+tag fallback) must retire that leftover. An aplexer UUID
    // rename cannot produce this state — the "leftover" would BE the renamed
    // record — which is exactly why the drop must be skipped there.
    await setup([tmuxRow('a'), tmuxRow('b')]);
    tabsApi.openPanes.value = [
      ...tabsApi.openPanes.value,
      { id: 'pane-leftover', session: 'b', identity: 'b' },
    ];
    await flushPromises(); // both records render while both sessions are on the bar
    lifecycle.length = 0;

    await renameTab('a', 'b');

    expect(tabsApi.openPanes.value).toHaveLength(1);
    expect(tabsApi.openPanes.value[0]!.session).toBe('b');
    expect(tabsApi.openPanes.value[0]!.identity).toBe('b');
    expect(lifecycle).toEqual(['unmount b']); // the leftover retired; ours never unmounted
  });
});
