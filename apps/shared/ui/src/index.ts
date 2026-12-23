import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import './styles/index.css';
import { createPinia } from 'pinia';
import { createApp } from 'vue';
import App from './App.vue';
import { AppState, appKey } from './app-state.js';
import { createAppRouter } from './router.js';
import { reportToOtherTabs } from './scenarios.js';
import type { ReferenceGateway } from './types.js';

export { ApiError, api } from './api.js';
export { formatBytes, formatTime } from './format.js';
export { recorder } from './recorder.js';
export * from './types.js';

export interface MountOptions {
  /** Builds the gateway. `sessionLost` tells the shell to read the session again. */
  createGateway(sessionLost: () => void): ReferenceGateway;
}

/** Starts the application. The gateway is the only thing in which the two demos differ. */
export function mountHalden({ createGateway }: MountOptions): void {
  const app = createApp(App);
  app.use(createPinia());
  const gateway = createGateway(() => void state.sessionChanged());
  const state = new AppState(gateway);
  const router = createAppRouter();
  router.afterEach(({ meta }) => {
    document.title = `${String(meta['title'] ?? 'Halden')} · Halden`;
  });
  app.provide(appKey, state);
  app.use(router);
  app.mount('#app');
  reportToOtherTabs(gateway);
  void state.start();
}
