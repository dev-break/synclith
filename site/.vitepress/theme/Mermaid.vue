<script setup lang="ts">
import { useData } from 'vitepress';
import { onMounted, ref, watch } from 'vue';

const props = defineProps<{ code: string }>();
const { isDark } = useData();
const drawing = ref('');
let count = 0;

async function draw() {
  // Large, and needed on two pages only.
  const { default: mermaid } = await import('mermaid');
  const style = getComputedStyle(document.documentElement);
  const color = (name: string) => style.getPropertyValue(name).trim();
  mermaid.initialize({
    startOnLoad: false,
    theme: 'base',
    fontFamily: '"Golos Text Variable", sans-serif',
    themeVariables: {
      darkMode: isDark.value,
      background: color('--vp-c-bg'),
      primaryColor: color('--vp-c-bg-soft'),
      primaryTextColor: color('--vp-c-text-1'),
      primaryBorderColor: color('--vp-c-border'),
      lineColor: color('--vp-c-text-2'),
      textColor: color('--vp-c-text-1'),
      clusterBkg: 'transparent',
      clusterBorder: color('--vp-c-border'),
      titleColor: color('--vp-c-text-1'),
      edgeLabelBackground: color('--vp-c-bg'),
      noteBkgColor: color('--vp-c-brand-soft'),
      noteTextColor: color('--vp-c-text-1'),
      noteBorderColor: 'transparent',
      fontSize: '15px',
    },
  });
  count += 1;
  const { svg } = await mermaid.render(
    `diagram-${count}-${Date.now()}`,
    decodeURIComponent(props.code),
  );
  drawing.value = svg;
}

onMounted(draw);
watch(isDark, () => requestAnimationFrame(() => void draw()));
</script>

<template>
  <!-- eslint-disable-next-line vue/no-v-html -- produced by Mermaid from our own documents -->
  <div class="diagram" v-html="drawing"></div>
</template>

<style scoped>
.diagram {
  min-height: 220px;
  margin: 24px 0;
  overflow-x: auto;
}

.diagram :deep(svg) {
  display: block;
  margin: 0 auto;
  height: auto;
}
</style>
