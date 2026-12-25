<script setup lang="ts">
withDefaults(defineProps<{
  title: string
  icon: string
  count?: number
  iconClass?: string
}>(), {
  count: undefined,
  iconClass: undefined,
})
</script>

<template>
  <section class="flex flex-col">
    <header class="flex items-center gap-2 px-4 py-2 bg-#8881">
      <span :class="[icon, iconClass ?? 'color-muted']" class="text-sm shrink-0" />
      <h3 class="text-xs font-medium uppercase tracking-wide color-muted">
        {{ title }}
      </h3>
      <span class="flex-1" />
      <span v-if="count !== undefined" class="text-xs font-mono color-muted tabular-nums">{{ count }}</span>
    </header>
    <div class="px-4 py-3 flex flex-col gap-2">
      <slot />
    </div>
  </section>
</template>
