import { reference } from './reference.js';

export interface User {
  name: string;
  role: 'manager' | 'clerk';
  /** What the server says the caches of this user are called. */
  context: string;
}

const send = (method: string, path: string, body?: unknown) =>
  fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** Continues the session of an earlier visit, if there is one. */
export async function resume(): Promise<User | null> {
  const response = await send('GET', '/api/session');
  return response.ok ? start(await response.json()) : null;
}

export async function signIn(name: string): Promise<User> {
  const response = await send('POST', '/api/session', { name });
  if (!response.ok) throw new Error('Signing in has failed');
  return start(await response.json());
}

async function start(user: User): Promise<User> {
  // Data from the last visit can be used as soon as this is done.
  await reference.activate(user.context);
  return user;
}

export async function signOut(): Promise<void> {
  // First, so that nothing of this user is on the screen any more, whatever the server says.
  await reference.deactivate();
  const response = await send('DELETE', '/api/session').catch(() => null);
  if (!response?.ok) {
    // The cookie is still there. The next visitor of this browser would be signed in again.
    throw new Error('The server could not be reached. You are still signed in there.');
  }
}

/** Calls `listener` when a session ends without anybody signing out in this tab. */
export const onSessionLost = (listener: () => void): (() => void) =>
  reference.onEvent((event) => {
    if (
      event.type === 'unauthorized' ||
      event.type === 'context_mismatch' ||
      (event.type === 'deactivated' && event.origin === 'tab')
    ) {
      listener();
    }
  });

export async function changeTaxRate(code: string, percent: number): Promise<void> {
  const response = await send('PUT', `/api/tax-rates/${code}`, { percent });
  if (!response.ok) throw new Error('The rate could not be changed');
}

export type OrderResult =
  | { status: 'accepted'; total: number }
  /** The rate on the screen was outdated. It is up to date again now. */
  | { status: 'outdated' };

export async function placeOrder(order: {
  country: string;
  net: number;
  taxCode: string;
}): Promise<OrderResult> {
  const versions = reference.versions(['tax-rates']);
  const response = await send('POST', '/api/orders', { ...order, versions });
  // Not JSON if the answer comes from a proxy, for example because the server is gone.
  const body: unknown = await response.json().catch(() => null);
  if (response.ok) return { status: 'accepted', total: (body as { total: number }).total };
  if (await reference.resolveStale(body)) return { status: 'outdated' };
  throw new Error('The order could not be placed');
}
