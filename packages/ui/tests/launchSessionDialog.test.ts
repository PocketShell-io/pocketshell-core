// @vitest-environment jsdom
import { flushPromises, mount, type DOMWrapper, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PocketShellApi } from '../src/app/api';
import { provideApi } from '../src/app/ipc';
import LaunchSessionDialog from '../src/app/components/LaunchSessionDialog.vue';
import { useConnectionStore } from '../src/app/stores/connection';
import { useProjectsStore } from '../src/app/stores/projects';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

interface AgentApiOptions {
  kinds?: () => Promise<string[] | null>;
  binaries?: () => Promise<string[] | null>;
  deriveName?: () => Promise<string>;
}

const FOLDER = '/home/alexey/git/demo';

function installApi(options: AgentApiOptions = {}) {
  const kinds = vi.fn(options.kinds ?? (async () => ['claude']));
  const binaries = vi.fn(options.binaries ?? (async () => ['pocketshell', 'claude']));
  const profiles = vi.fn(async () => []);
  const deriveName = vi.fn(options.deriveName ?? (async () => 'git-demo'));

  provideApi({
    ssh: { onState: vi.fn(() => () => undefined) },
    agent: { kinds, binaries, profiles },
    projects: { deriveName },
  } as unknown as PocketShellApi);

  return { kinds, binaries, profiles, deriveName };
}

const mounted: VueWrapper[] = [];

function mountDialog(props: { sessions?: Array<Record<string, unknown>>; nameField?: boolean } = {}): VueWrapper {
  const pinia = createPinia();
  setActivePinia(pinia);

  useConnectionStore().connectionId = 'conn-1';
  useProjectsStore().home = '/home/alexey';

  const wrapper = mount(LaunchSessionDialog, {
    props: { folderPath: FOLDER, folderLabel: 'demo', ...props },
    global: { plugins: [pinia] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

/** One of the folder's aplexer rows, as the tab bar files it. */
function session(tag: string) {
  return { name: tag, created: 1, activity: 1, attached: false, path: FOLDER, backend: 'aplexer', workspace: FOLDER, tag, aplexerId: `${tag}-id` };
}

function nameField(wrapper: VueWrapper): DOMWrapper<Element> {
  const field = wrapper.find('input.name-input');
  if (!field.exists()) throw new Error('The session name field was not rendered');
  return field;
}

function nameValue(wrapper: VueWrapper): string {
  return (nameField(wrapper).element as HTMLInputElement).value;
}

async function confirmShell(wrapper: VueWrapper): Promise<unknown[]> {
  await wrapper.findAll('button.segment').find((button) => button.text() === 'Shell')!.trigger('click');
  await wrapper.find('button.btn-primary').trigger('click');
  const emitted = wrapper.emitted('confirm');
  if (!emitted) throw new Error('confirm was not emitted');
  return emitted.at(-1)!;
}

function agentSegmentTexts(wrapper: VueWrapper): string[] {
  const agentField = wrapper
    .findAll('section.field')
    .find((field) => field.find('.field-label').text() === 'Agent');
  if (!agentField) throw new Error('Agent field was not rendered');
  return agentField.findAll('button.segment').map((button) => button.text());
}

beforeEach(() => {
  setActivePinia(createPinia());
  localStorage.clear();
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  localStorage.clear();
});

describe('LaunchSessionDialog engine catalog', () => {
  it('shows a loading state without the offline fallback, then renders only live non-shell engines', async () => {
    const liveKinds = deferred<string[] | null>();
    const liveBinaries = deferred<string[] | null>();
    const api = installApi({ kinds: () => liveKinds.promise, binaries: () => liveBinaries.promise });
    const wrapper = mountDialog();

    expect(api.kinds).toHaveBeenCalledWith('conn-1');
    expect(wrapper.text()).toContain('Checking this host’s engine catalog…');
    expect(agentSegmentTexts(wrapper)).toEqual([]);
    expect(wrapper.text()).not.toContain('OpenCode');

    liveKinds.resolve(['custom-engine', 'shell', 'claude']);
    liveBinaries.resolve(['pocketshell']);
    await flushPromises();

    expect(agentSegmentTexts(wrapper)).toEqual(['Custom Engine', 'Claude']);
    const customEngine = wrapper.findAll('section.field')
      .find((field) => field.find('.field-label').text() === 'Agent')!
      .findAll('button.segment')[0]!;
    expect(customEngine.classes()).not.toContain('unavailable');
    expect(customEngine.attributes('title')).toBe('');
  });

  it('treats a successful empty catalog as no engines instead of showing offline defaults', async () => {
    installApi({ kinds: async () => [], binaries: async () => ['pocketshell', 'claude', 'codex'] });
    const wrapper = mountDialog();
    await flushPromises();

    expect(wrapper.text()).toContain('No available agent engines on this host.');
    expect(agentSegmentTexts(wrapper)).toEqual([]);
  });

  it('uses the static engine fallback only when the live catalog query fails', async () => {
    installApi({
      kinds: async () => { throw new Error('a engines unavailable'); },
      binaries: async () => ['pocketshell', 'claude', 'codex'],
    });
    const wrapper = mountDialog();
    await flushPromises();

    expect(agentSegmentTexts(wrapper)).toEqual(['Claude', 'Codex', 'OpenCode', 'Grok', 'Antigravity']);
    const agentField = wrapper.findAll('section.field')
      .find((field) => field.find('.field-label').text() === 'Agent')!;
    const claude = agentField.findAll('button.segment')[0]!;
    const codex = agentField.findAll('button.segment')[1]!;
    const openCode = agentField.findAll('button.segment')[2]!;
    expect(claude.classes()).not.toContain('unavailable');
    expect(codex.classes()).not.toContain('unavailable');
    expect(openCode.classes()).toContain('unavailable');
  });
});

// PocketShell-io/pocketshell#3246. The phone report: a session created from a
// folder could not be named, and the name the host derived was already open.
describe('LaunchSessionDialog session name', () => {
  it('prefills the field with the folder’s derived name and carries it on confirm', async () => {
    const api = installApi();
    const wrapper = mountDialog();
    await flushPromises();

    expect(api.deriveName).toHaveBeenCalledWith('conn-1', FOLDER, undefined);
    expect(nameValue(wrapper)).toBe('git-demo');
    expect(wrapper.find('[data-testid="name-taken-hint"]').exists()).toBe(false);

    expect(await confirmShell(wrapper)).toEqual([null, 'git-demo']);
  });

  it('moves the prefill past a name one of this folder’s sessions already holds', async () => {
    installApi();
    const wrapper = mountDialog({ sessions: [session('git-demo'), session('git-demo-2')] });
    await flushPromises();

    expect(nameValue(wrapper)).toBe('git-demo-3');
    expect(await confirmShell(wrapper)).toEqual([null, 'git-demo-3']);
  });

  it('a session under another name does not move the prefill', async () => {
    installApi();
    const wrapper = mountDialog({ sessions: [session('faq'), session('dtc')] });
    await flushPromises();

    expect(nameValue(wrapper)).toBe('git-demo');
    expect(await confirmShell(wrapper)).toEqual([null, 'git-demo']);
  });

  it('follows the folder: a renamed session frees its old name at once', async () => {
    installApi();
    const wrapper = mountDialog({ sessions: [session('git-demo')] });
    await flushPromises();
    expect(nameValue(wrapper)).toBe('git-demo-2');

    // The tab bar renames the row on the tick the host accepts the rename.
    await wrapper.setProps({ sessions: [session('git-demo-old')] });

    expect(nameValue(wrapper)).toBe('git-demo');
    expect(await confirmShell(wrapper)).toEqual([null, 'git-demo']);
  });

  it('keeps what the user typed while the folder changes under it', async () => {
    installApi();
    const wrapper = mountDialog({ sessions: [session('git-demo')] });
    await flushPromises();
    await nameField(wrapper).setValue('review');

    await wrapper.setProps({ sessions: [session('git-demo-old')] });

    expect(nameValue(wrapper)).toBe('review');
    expect(await confirmShell(wrapper)).toEqual([null, 'review']);
  });

  it('lets the user type over the name and commits only what a session can be called', async () => {
    installApi();
    const wrapper = mountDialog();
    await flushPromises();

    await nameField(wrapper).setValue('My Session!');

    // As typed, the edge is kept: a `-` typed at the end must survive landing
    // (the rename field's lesson). The commit trims it.
    expect(nameValue(wrapper)).toBe('My-Session-');
    expect(await confirmShell(wrapper)).toEqual([null, 'My-Session']);
  });

  it('says what the create will do about a typed name the folder already holds', async () => {
    installApi();
    const wrapper = mountDialog({ sessions: [session('git-demo'), session('git-demo-2')] });
    await flushPromises();

    await nameField(wrapper).setValue('git-demo');

    expect(wrapper.find('[data-testid="name-taken-hint"]').text())
      .toBe('“git-demo” is already open in this folder, so the new session will be “git-demo-3”.');
  });

  it('a name that sanitises to nothing is no override', async () => {
    installApi();
    const wrapper = mountDialog();
    await flushPromises();

    await nameField(wrapper).setValue('---');

    expect(await confirmShell(wrapper)).toEqual([null, null]);
  });

  it('shows no name field, and confirms no name, when an earlier step fixed it', async () => {
    installApi();
    const wrapper = mountDialog({ nameField: false });
    await flushPromises();

    expect(wrapper.find('input.name-input').exists()).toBe(false);
    expect(await confirmShell(wrapper)).toEqual([null, null]);
  });

  it('lets the host derive the name when the folder’s own derivation fails', async () => {
    installApi({ deriveName: async () => { throw new Error('SFTP refused'); } });
    const wrapper = mountDialog();
    await flushPromises();

    expect(wrapper.find('input.name-input').exists()).toBe(true);
    expect(nameValue(wrapper)).toBe('');
    expect(await confirmShell(wrapper)).toEqual([null, null]);
  });
});
