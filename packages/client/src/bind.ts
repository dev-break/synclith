import type { SynclithClient } from './client.js';

/**
 * Copies datasets into state the application already has: a Pinia store, a Vuex mutation, a
 * Redux action. Components keep reading from where they always did.
 *
 * ```ts
 * const stop = bindDatasets(client, {
 *   countries: (data) => store.commit('reference/setCountries', data ?? []),
 *   currencies: (data) => (referenceStore.currencies = data ?? []),
 * });
 * ```
 *
 * Each function runs once immediately and then whenever the data changes. It receives
 * `undefined` while there is nothing to show, notably right after sign-out, so that stores
 * never keep data of a previous user.
 */
export function bindDatasets<D extends object>(
  client: SynclithClient<D>,
  targets: { readonly [K in Extract<keyof D, string>]?: (data: D[K] | undefined) => void },
): () => void {
  const stops = (Object.keys(targets) as Extract<keyof D, string>[]).map((name) => {
    const write = targets[name]!;
    let last = client.get(name).data;
    write(last);
    return client.subscribe(name, (state) => {
      if (Object.is(state.data, last)) return;
      last = state.data;
      write(last);
    });
  });
  return () => {
    for (const stop of stops) stop();
  };
}
