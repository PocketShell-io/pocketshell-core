// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The pane is stubbed with an `open` that records, so the specs can pin WHICH
// prop changes re-point the pane. Every other member the view touches answers
// with a no-op (the same shape the session-ended specs use).
const opens = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../src/app/terminalPane', async () => {
  const { ref } = await import('vue');
  class TerminalPane {
    joinPending = ref(false);
    sessionEnded = ref(false);
    openFailed = ref(null);
    constructor() {
      opens.calls = 0;
      return new Proxy(this, { get: (t: any, k) => (k in t ? t[k] : () => Promise.resolve()) });
    }
    open(): Promise<void> {
      opens.calls += 1;
      return Promise.resolve();
    }
  }
  return { TerminalPane };
});
vi.mock('@xterm/xterm', () => ({ Terminal: class {
  options: any = {}; cols = 80; rows = 24; element = document.createElement('div'); buffer = { active: { getLine: () => undefined } };
  loadAddon() {} open() {} onData() { return { dispose() {} }; } onKey() { return { dispose() {} }; }
  onRender() { return { dispose() {} }; } onCursorMove() { return { dispose() {} }; }
  onResize() { return { dispose() {} }; } onSelectionChange() { return { dispose() {} }; } onBinary() { return { dispose() {} }; }
  attachCustomKeyEventHandler() {} registerLinkProvider() { return { dispose() {} }; } registerDecoration() {}
  parser = { registerOscHandler() { return { dispose() {} }; } }; unicode = { register() {}, activeVersion: '6' };
  dispose() {} focus() {} write() {} reset() {}
} }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} proposeDimensions() { return { cols: 80, rows: 24 }; } } }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));
import { provideApi } from '../src/app/ipc';
import TerminalView from '../src/app/components/TerminalView.vue';
import { useConnectionStore } from '../src/app/stores/connection';

let wrapper: ReturnType<typeof mount> | undefined;
afterEach(() => { wrapper?.unmount(); wrapper = undefined; });

async function mountPane(extraProps: Record<string, unknown> = {}): Promise<void> {
  setActivePinia(createPinia());
  provideApi({ ssh: { onState: () => () => undefined }, shell: { onData: () => () => undefined, onExited: () => () => undefined }, preview: { onStats: () => () => undefined }, diag: { log: () => undefined } } as never);
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', name: 'hosts', component: { template: '<div/>' } },
    { path: '/host/:name', name: 'host-sessions', component: { template: '<div/>' } },
    { path: '/term', name: 'term', component: { template: '<div/>' } }] });
  await router.push('/term');
  useConnectionStore().activeHost = { name: 'box', hostname: 'box.example' } as never;
  wrapper = mount(TerminalView, {
    props: { connectionId: 'c1', sessionName: 'main', backend: 'aplexer', aplexerId: 'uuid-1', ...extraProps } as never,
    global: { plugins: [router] },
  });
  await flushPromises();
}

/**
 * A rename must re-point the pane even though the pane's KEY does not move:
 * an aplexer identity is the row's immutable UUID, so adoptRenamedSession's
 * one-tick rewrite changes `sessionName` under an unchanged `sessionKey`.
 * The key-watcher-only wiring was what let a rename leave the pane on its
 * old client — and, when the far end tore that viewer down, black until the
 * next tab switch. Session SWITCHES keep moving the key; both shapes open.
 */
describe('the pane re-points on every join-target move', () => {
  it('opens when the session name is renamed under an unchanged key', async () => {
    await mountPane();
    expect(opens.calls).toBe(1); // the mount join
    await wrapper!.setProps({ sessionName: 'dev' });
    await flushPromises();
    expect(opens.calls).toBe(2);
  });

  it('opens when the key moves (the session-switch shape)', async () => {
    await mountPane();
    expect(opens.calls).toBe(1);
    await wrapper!.setProps({ sessionKey: 'aplexer:uuid-2' });
    await flushPromises();
    expect(opens.calls).toBe(2);
  });

  it('does not open on unrelated prop churn', async () => {
    await mountPane();
    await wrapper!.setProps({ interceptTyping: true });
    await flushPromises();
    expect(opens.calls).toBe(1);
  });
});
