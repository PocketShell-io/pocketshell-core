// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { PocketShellApi } from '../src/app/api';
import { provideApi } from '../src/app/ipc';
import { provideExtensions } from '../src/app/extensions';

function stubMatchMedia(compact: boolean) {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: compact ? query.includes('640') || query.includes('900') : false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

beforeAll(async () => {
  await import('../src/app/components/PromptComposer.vue');
}, 60_000);

afterEach(() => {
  localStorage.clear();
  provideExtensions({});
  document.body.innerHTML = '';
});

async function mountPromptComposer() {
  const writes: string[] = [];
  const input = vi.fn(async (_id: string, data: string) => {
    writes.push(data);
    return true;
  });
  provideApi({
    ssh: { onState: vi.fn(() => () => undefined) },
    shell: { input, onData: vi.fn(() => () => undefined) },
    attachments: { stage: vi.fn(), pickFiles: vi.fn() },
  } as unknown as PocketShellApi);
  const pinia = createPinia();
  setActivePinia(pinia);
  const { default: PromptComposer } = await import('../src/app/components/PromptComposer.vue');
  const { useComposerStore } = await import('../src/app/stores/composer');
  const { useShellsStore } = await import('../src/app/stores/shells');
  const { useSettingsStore } = await import('../src/app/stores/settings');
  const composer = useComposerStore();
  const shells = useShellsStore();
  const settings = useSettingsStore();
  settings.submitEnterDelayMs = 0;
  const wrapper = mount(PromptComposer, {
    props: { connectionId: 'conn-1', sessionName: 'demo', connected: true },
    global: { plugins: [pinia] },
    attachTo: document.body,
  });
  await flushPromises();
  return { wrapper, composer, shells, settings, writes };
}

describe('compact mobile prompt composer and decluttered chrome', () => {
  it('starts hidden on a fresh compact phone viewport and docked on expanded desktop', async () => {
    const restoreCompact = stubMatchMedia(true);
    try {
      const { wrapper, composer } = await mountPromptComposer();
      expect(composer.mode).toBe('hidden');
      expect(wrapper.find('.composer').exists()).toBe(false);
      expect(wrapper.find('button.rail').isVisible()).toBe(true);
      wrapper.unmount();
    } finally {
      restoreCompact();
    }

    localStorage.clear();
    const restoreExpanded = stubMatchMedia(false);
    try {
      const { wrapper, composer } = await mountPromptComposer();
      expect(composer.mode).toBe('docked');
      expect(wrapper.find('.composer').exists()).toBe(true);
      expect(wrapper.findAll('.grip').length).toBe(8);
      wrapper.unmount();
    } finally {
      restoreExpanded();
    }
  });

  it('renders a full-width bottom sheet without desktop grips or duplicate rail toggle on compact', async () => {
    const restore = stubMatchMedia(true);
    try {
      const { wrapper, composer } = await mountPromptComposer();
      composer.setMode('docked');
      await flushPromises();
      const card = wrapper.get('.composer');
      expect(card.classes()).toContain('compact');
      expect(wrapper.findAll('.grip')).toHaveLength(0);
      expect((card.element as HTMLElement).style.width).toBe('100%');
      expect((card.element as HTMLElement).style.bottom).toBe('0px');
      expect((wrapper.get('button.rail').element as HTMLElement).style.display).toBe('none');

      await wrapper.get('button[aria-label="Maximize panel"]').trigger('click');
      await flushPromises();
      expect(composer.mode).toBe('expanded');
      expect(wrapper.get('.composer').classes()).toContain('expanded');
      wrapper.unmount();
    } finally {
      restore();
    }
  });

  it('auto-collapses after a delivered Send on compact even when closeComposerOnSend is false, while keeping desktop open', async () => {
    const restore = stubMatchMedia(true);
    try {
      const { wrapper, composer, shells, settings, writes } = await mountPromptComposer();
      settings.closeComposerOnSend = false;
      composer.setMode('docked');
      await flushPromises();
      shells.register('demo', 'shell-1' as never);
      await wrapper.get('textarea.draft').setValue('git status');
      await wrapper.findAll('button').find((b) => b.text() === 'Send')!.trigger('click');
      await flushPromises();
      expect(writes).toEqual(['git status', '\r']);
      expect(composer.mode).toBe('hidden');
      wrapper.unmount();
    } finally {
      restore();
    }

    localStorage.clear();
    const restoreDesktop = stubMatchMedia(false);
    try {
      const { wrapper, composer, shells, settings, writes } = await mountPromptComposer();
      settings.closeComposerOnSend = false;
      shells.register('demo', 'shell-1' as never);
      await wrapper.get('textarea.draft').setValue('pwd');
      await wrapper.findAll('button').find((b) => b.text() === 'Send')!.trigger('click');
      await flushPromises();
      expect(writes).toEqual(['pwd', '\r']);
      expect(composer.mode).toBe('docked');
      wrapper.unmount();
    } finally {
      restoreDesktop();
    }
  });

  it('hides desktop keyboard hints on compact composer and makes UsageView single-column under 640px', () => {
    const srcDir = join(__dirname, '../src');
    const controlsCss = readFileSync(join(srcDir, 'components/ComposerControls.vue'), 'utf8');
    expect(controlsCss).toMatch(/@media\s*\(max-width:\s*640px\)[\s\S]*?\.kbd-hint\s*\{\s*display:\s*none;/);

    const usageCss = readFileSync(join(srcDir, 'app/views/UsageView.vue'), 'utf8');
    expect(usageCss).toMatch(/@media\s*\(max-width:\s*640px\)[\s\S]*?grid-template-columns:\s*64px\s+minmax\(0,\s*1fr\)\s+auto/);
    expect(usageCss).toMatch(/\.provider-cell\s*\{[\s\S]*?grid-column:\s*1\s*\/\s*-1/);
  });
});
