import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createSynclith } from '../src/client.js';
import { SynclithError } from '../src/errors.js';
import { MemoryStorage } from '../src/storage/memory.js';
import { compareVersions } from '../src/version.js';
import { FakeServer, until, wait } from './fake-server.js';

type Data = { a: number; b: number };

const step = fc.oneof(
  fc.record({
    kind: fc.constant('set' as const),
    name: fc.constantFrom('a' as const, 'b' as const),
  }),
  fc.constant({ kind: 'drop' as const }),
  fc.constant({ kind: 'outage' as const }),
  fc.constant({ kind: 'recover' as const }),
  fc.constant({ kind: 'hold' as const }),
  fc.constant({ kind: 'release' as const }),
  fc.constant({ kind: 'mute' as const }),
  fc.constant({ kind: 'unmute' as const }),
  fc.constant({ kind: 'replay' as const }),
  fc.constant({ kind: 'check' as const }),
  fc.constant({ kind: 'pause' as const }),
);

describe('random failures', () => {
  it('never move a tab backwards, and every tab ends up with the latest data', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 5, maxLength: 40 }), async (steps) => {
        const server = new FakeServer({ a: 0, b: 0 });
        const storage = new MemoryStorage();
        const regressions: string[] = [];
        const clients = Array.from({ length: 2 }, () => {
          const client = createSynclith<Data>({
            datasets: { a: {}, b: {} },
            transport: server.transport,
            channel: server.channel,
            storage,
            tabs: false,
            notificationDelayMs: 1,
            fallbackIntervalMs: 15,
            revalidateIntervalMs: 40,
          });
          for (const name of ['a', 'b'] as const) {
            let last: string | null = null;
            client.subscribe(name, ({ version }) => {
              if (last && version && compareVersions(version, last) === 'older') {
                regressions.push(`${last} -> ${version}`);
              }
              last = version ?? last;
            });
          }
          void client.activate('alice');
          return client;
        });
        const releases: (() => void)[] = [];
        const history: Record<string, string>[] = [];
        for (const action of steps) {
          switch (action.kind) {
            case 'set':
              server.set(action.name, server.rows.get(action.name)!.revision);
              history.push(server.versions());
              break;
            case 'drop':
              server.dropConnections();
              break;
            case 'outage':
              server.error = new SynclithError('network', 'down');
              break;
            case 'recover':
              server.error = null;
              break;
            case 'hold':
              releases.push(server.hold());
              break;
            case 'release':
              releases.pop()?.();
              break;
            case 'mute':
              server.notify = false;
              break;
            case 'unmute':
              server.notify = true;
              break;
            case 'replay':
              if (history[0]) server.send({ type: 'changed', versions: history[0] });
              break;
            case 'check':
              for (const client of clients) client.check().catch(() => undefined);
              break;
            case 'pause':
              await wait(3);
              break;
          }
        }
        server.error = null;
        for (const release of releases) release();
        const final = server.versions();
        try {
          await until(
            () =>
              clients.every(
                (client) =>
                  client.get('a').version === final['a'] && client.get('b').version === final['b'],
              ),
            'convergence',
          );
          expect(regressions).toEqual([]);
          for (const entry of await storage.load('alice')) {
            expect(compareVersions(entry.version, final[entry.name]!)).toMatch(/same|older/);
          }
        } finally {
          for (const client of clients) client.destroy();
        }
      }),
      { numRuns: 60 },
    );
  }, 60_000);
});
