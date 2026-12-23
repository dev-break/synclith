import '@fontsource-variable/geologica/wght.css';
import '@fontsource-variable/golos-text/wght.css';
import '@fontsource-variable/jetbrains-mono/wght.css';
import type { Theme } from 'vitepress';
import DefaultTheme from 'vitepress/theme-without-fonts';
import { STORAGE_KEY } from '../languages.js';
import Home from './home/Home.vue';
import Mermaid from './Mermaid.vue';
import './styles.css';

export default {
  extends: DefaultTheme,
  enhanceApp({ app }) {
    app.component('Home', Home);
    app.component('Mermaid', Mermaid);
    if (typeof document === 'undefined') return;
    // Remember what was chosen in the language menu, also when it is opened in a new tab.
    const remember = (event: Event) => {
      const link = (event.target as Element | null)?.closest?.<HTMLAnchorElement>(
        '.VPNavBarTranslations a, .VPNavScreenTranslations a, .VPNavBarExtra .translations a',
      );
      if (!link) return;
      const language = /^\/(ru|kk)(\/|$)/.exec(new URL(link.href).pathname)?.[1] ?? 'en';
      try {
        localStorage.setItem(STORAGE_KEY, language);
      } catch {
        // Without storage, the language of the browser decides again next time.
      }
    };
    for (const type of ['click', 'auxclick']) document.addEventListener(type, remember, true);
  },
} satisfies Theme;
