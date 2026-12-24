import type { IncomingMessage } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createSynclithServer, StaleReferenceError } from '@synclith/server';
import { createNodeHandler } from '@synclith/server/node';
import { SqliteVersionStore } from '@synclith/server/sqlite';
import { attachWebSocket } from '@synclith/server/ws';
import type { ErrorRequestHandler, Request, Response } from 'express';
import express from 'express';

// -- Data ------------------------------------------------------------------------------------

const db = new DatabaseSync(process.env['DATABASE_PATH'] ?? 'example.db');
db.exec(`
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS countries (code TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tax_rates (code TEXT PRIMARY KEY, name TEXT NOT NULL, percent REAL NOT NULL);
CREATE TABLE IF NOT EXISTS discounts (name TEXT PRIMARY KEY, percent REAL NOT NULL);
INSERT OR IGNORE INTO countries VALUES ('DE', 'Germany'), ('FR', 'France'), ('KZ', 'Kazakhstan');
INSERT OR IGNORE INTO tax_rates VALUES ('reduced', 'Reduced', 7), ('standard', 'Standard', 12);
INSERT OR IGNORE INTO discounts VALUES ('Wholesale', 15);
`);

interface User {
  name: string;
  role: 'manager' | 'clerk';
}
const USERS: Record<string, User> = {
  alice: { name: 'alice', role: 'manager' },
  bob: { name: 'bob', role: 'clerk' },
};

// -- Reference data --------------------------------------------------------------------------

const store = new SqliteVersionStore(db);
store.createTables();

const sync = createSynclithServer({
  store,
  identify: (user: User) => user.name,
  secret: process.env['SYNCLITH_SECRET'] ?? 'only for this example',
});

sync
  .dataset('countries', () => db.prepare('SELECT code, name FROM countries ORDER BY name').all())
  .dataset('tax-rates', () =>
    db.prepare('SELECT code, name, percent FROM tax_rates ORDER BY code').all(),
  )
  .dataset('discounts', {
    access: (user) => user.role === 'manager',
    load: () => db.prepare('SELECT name, percent FROM discounts ORDER BY name').all(),
  });

/** A real application would look up a session. WebSockets come here too, so only headers count. */
function currentUser({ headers }: IncomingMessage): User | null {
  const name = /(?:^|;\s*)user=(\w+)/.exec(headers.cookie ?? '')?.[1] ?? '';
  return Object.hasOwn(USERS, name) ? USERS[name]! : null;
}

// -- Application -----------------------------------------------------------------------------

const app = express();
// Nobody has to know what the server runs on.
app.disable('x-powered-by');
app.use('/api/synclith', createNodeHandler(sync, { authenticate: currentUser }));
app.use(express.json());

const describe = (user: User) => ({ ...user, context: sync.contextKey(user) });

/** Runs the handler for users who are signed in. */
const signedIn =
  (handler: (user: User, request: Request<{ code: string }>, response: Response) => void) =>
  (request: Request<{ code: string }>, response: Response) => {
    const user = currentUser(request);
    if (user) handler(user, request, response);
    else response.status(401).json({ error: { code: 'unauthenticated' } });
  };

app.post('/api/session', (request, response) => {
  const name = String(request.body?.name);
  if (!Object.hasOwn(USERS, name)) return void response.sendStatus(400);
  const options = { httpOnly: true, sameSite: 'lax', secure: request.secure } as const;
  response.cookie('user', name, options).json(describe(USERS[name]!));
});
app.get(
  '/api/session',
  signedIn((user, _request, response) => void response.json(describe(user))),
);
app.delete('/api/session', (_request, response) => {
  response.clearCookie('user').sendStatus(204);
});

app.put(
  '/api/tax-rates/:code',
  signedIn((user, request, response) => {
    const { percent } = request.body as { percent?: unknown };
    if (user.role !== 'manager') return void response.sendStatus(403);
    if (typeof percent !== 'number' || !(percent >= 0 && percent <= 100)) {
      return void response.sendStatus(400);
    }
    // Data and version are committed together. Everybody hears about it right afterwards.
    const isKnown = sync.transaction((tx) => {
      const { changes } = tx
        .prepare('UPDATE tax_rates SET percent = ? WHERE code = ?')
        .run(percent, request.params.code);
      if (changes) void sync.bump('tax-rates', { tx });
      return Boolean(changes);
    });
    response.sendStatus(isKnown ? 204 : 404);
  }),
);

app.post(
  '/api/orders',
  signedIn((user, request, response) => {
    const { net, taxCode, versions } = request.body as Record<string, unknown>;
    if (typeof net !== 'number' || !(net > 0)) return void response.sendStatus(400);
    const total = sync.transaction((tx) => {
      // Refuses to go on if the user has seen another rate. It cannot change until the end.
      void sync.requireCurrent(user, versions, { datasets: ['tax-rates'], tx });
      const rate = tx
        .prepare('SELECT percent FROM tax_rates WHERE code = ?')
        .get(String(taxCode)) as { percent: number } | undefined;
      return rate && net * (1 + rate.percent / 100);
    });
    if (total === undefined) return void response.sendStatus(400);
    response.json({ total });
  }),
);

if (process.env['STATIC_DIR']) app.use(express.static(process.env['STATIC_DIR']));

app.use(((error, _request, response, next) => {
  if (error instanceof StaleReferenceError) response.status(error.status).json(error.toJSON());
  else next(error);
}) as ErrorRequestHandler);

const port = Number(process.env['PORT'] ?? 8000);
const server = app.listen(port, '127.0.0.1', (error) => {
  if (error) throw error;
  console.log(`Express is listening on http://127.0.0.1:${port}`);
});
attachWebSocket(server, sync, { basePath: '/api/synclith', authenticate: currentUser });
