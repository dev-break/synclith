import { randomBytes } from 'node:crypto';
import { SynclithError } from './errors.js';
import type { PostgresClient, PostgresQueryable } from './postgres.js';
import { Signal, within } from './time.js';

/*
 * Hears of commits in other processes through LISTEN and NOTIFY of PostgreSQL.
 *
 * A signal says nothing but "look at the versions". Whatever happens to it, the versions are still
 * in their table, and the regular poll finds them. So nothing here has to be reliable, only honest
 * about not working.
 */

/** Without a signal for so long, the connection has to prove that it still delivers them. */
const CHECK_INTERVAL_MS = 30_000;
/** For everything that should take milliseconds. */
const PATIENCE_MS = 10_000;
/** Between two signals. Many commits in a row are answered with a few looks. */
const SPACING_MS = 100;

const quote = (channel: string) => `"${channel.replaceAll('"', '""')}"`;

/**
 * Calls `onChange` after every signal, and once as soon as signals arrive. Runs until `signal` is
 * aborted. Rejects if signals do not arrive, or no longer.
 */
export async function listen(
  pool: PostgresQueryable & { connect(): Promise<PostgresClient> },
  channel: string,
  onChange: () => void,
  signal: AbortSignal,
): Promise<void> {
  // Whoever is no longer needed gives the connection back at once, whatever it is waiting for. In a
  // small pool, the next one could otherwise wait for it, and both for a second connection.
  let stop!: () => void;
  const stopped = new Promise<typeof STOPPED>((resolve) => (stop = () => resolve(STOPPED)));
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  try {
    const connecting = pool.connect();
    const client = await Promise.race([clientInTime(connecting), stopped]);
    if (client === STOPPED) {
      returnWhenItComes(connecting);
      return;
    }
    // Stays there for good. An error that nobody listens to ends the process, even while the
    // connection is being closed.
    const lost = new Promise<never>((_resolve, reject) => {
      client.on?.('error', reject);
      client.on?.('end', () =>
        reject(new SynclithError('The connection that listens to PostgreSQL was closed')),
      );
    });
    const ending = new AbortController();
    try {
      const hearing = hearAll(pool, client, channel, onChange, ending.signal);
      await Promise.race([hearing, lost, stopped]);
    } finally {
      ending.abort();
      // Not back to the pool: whoever got it next would be listening.
      client.release(true);
    }
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

const STOPPED = Symbol('stopped');

/** Never ends by itself, unless something fails. After `ending`, it does nothing more. */
async function hearAll(
  pool: PostgresQueryable,
  client: PostgresClient,
  channel: string,
  onChange: () => void,
  ending: AbortSignal,
): Promise<never> {
  const news = new Signal();
  ending.addEventListener('abort', () => news.set(), { once: true });
  let heard = new Set<string>();
  client.on?.('notification', (message) => {
    heard.add(message.channel);
    news.set();
  });
  const inTime = <T>(work: Promise<T>) => within(PATIENCE_MS, work, 'PostgreSQL does not answer');
  /** Channels on which something has arrived, or none after the given time. */
  const hear = async (ms: number): Promise<ReadonlySet<string>> => {
    await news.wait(ms);
    ending.throwIfAborted();
    news.clear();
    const channels = heard;
    heard = new Set();
    return channels;
  };
  // A channel of its own. Others must not be woken up by the check.
  const own = `synclith_check_${randomBytes(8).toString('hex')}`;
  /**
   * Sends a signal to ourselves. Returns whether another one came meanwhile.
   *
   * It has to take the way of all others, through another connection. PgBouncer in transaction mode
   * returns what a connection sends to itself, and loses the rest.
   */
  const check = async (): Promise<boolean> => {
    let came = false;
    await inTime(pool.query("SELECT pg_notify($1, '')", [own]));
    const deadline = performance.now() + PATIENCE_MS;
    for (;;) {
      const channels = await hear(Math.max(0, deadline - performance.now()));
      came ||= channels.has(channel);
      if (channels.has(own)) return came;
      if (performance.now() >= deadline) {
        throw new SynclithError(
          'PostgreSQL accepts LISTEN on this connection but delivers nothing. A pooler in ' +
            'between, such as PgBouncer in transaction mode, has this effect',
        );
      }
    }
  };

  await inTime(client.query(`LISTEN ${quote(channel)}`));
  await inTime(client.query(`LISTEN ${quote(own)}`));
  await check();
  for (;;) {
    onChange();
    await new Promise((resolve) => setTimeout(resolve, SPACING_MS));
    for (;;) {
      const channels = await hear(CHECK_INTERVAL_MS);
      if (channels.has(channel)) break;
      if (channels.size === 0 && (await check())) break;
    }
  }
}

async function clientInTime(connecting: Promise<PostgresClient>): Promise<PostgresClient> {
  try {
    return await within(PATIENCE_MS, connecting, 'No connection to PostgreSQL is free to listen');
  } catch (error) {
    returnWhenItComes(connecting);
    throw error;
  }
}

/** A client that comes too late goes back to the pool, or it would be missing there forever. */
function returnWhenItComes(connecting: Promise<PostgresClient>): void {
  connecting.then(
    (client) => client.release(),
    () => undefined,
  );
}
