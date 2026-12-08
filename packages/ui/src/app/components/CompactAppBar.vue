<script setup lang="ts">
import AppIcon from '@ui/components/AppIcon.vue';
import type { Box } from '@pocketshell/core/shared/popupPlacement';

defineProps<{ title: string }>();
const emit = defineEmits<{ back: []; switcher: [anchor: Box, el: HTMLElement] }>();

/** The trigger's box, for the menu to hang from when it is not a sheet. */
function boxOf(e: MouseEvent): [Box, HTMLElement] {
  const el = e.currentTarget as HTMLElement;
  return [el.getBoundingClientRect(), el];
}
</script>

<template>
  <div class="compact-app-bar" data-testid="compact-app-bar">
    <button class="icon-btn" title="Back to sessions" aria-label="Back to sessions" @click="emit('back')">
      <AppIcon name="arrow-left" :size="16" />
    </button>
    <button
      class="icon-btn"
      data-testid="compact-app-bar-title"
      aria-haspopup="dialog"
      :title="`${title}, switch folder`"
      :aria-label="`${title}, switch folder`"
      @click="emit('switcher', ...boxOf($event))"
    >
      <AppIcon name="folder" :size="16" />
    </button>
  </div>
</template>

<style scoped>
.compact-app-bar {
  display: flex;
  align-items: stretch;
  flex: none;
  border-inline-end: 1px solid var(--border);
}
.compact-app-bar button {
  width: max(var(--control-h), var(--hit-min));
  height: 100%;
}
</style>
