import { afterEach, describe, expect, it, vi } from 'vitest';
import { httpTransport } from '../src/transport.js';

const request = { context: 'c', known: { a: null, b: 'e.1.0.1' } };
const ok = {
  protocol: 1,
  current: ['b'],
  changed: { a: { version: 'e.1.0.1', data: [1] } },
  ahead: [],
  unavailable: [],
  failed: [],
};
const respond = (body: unknown, status = 200) =>
  vi.fn<typeof fetch>(
    async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
  );
const run = (fetch: typeof globalThis.fetch, options = {}) =>
  httpTransport({ baseUrl: '/api/ref/', fetch, ...options })(request, new AbortController().signal);

afterEach(() => vi.useRealTimers());

describe('httpTransport', () => {
  it('posts versions and returns the parsed answer', async () => {
    const fetch = respond(ok);
    const answer = await run(fetch, { headers: () => ({ Authorization: 'Bearer t' }) });
    expect(answer.changed['a']).toEqual({ version: 'e.1.0.1', data: [1] });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('/api/ref/sync');
    expect(JSON.parse(init!.body as string)).toEqual({ protocol: 1, ...request });
    expect(new Headers(init!.headers).get('authorization')).toBe('Bearer t');
    expect(new Headers(init!.headers).get('content-type')).toBe('application/json');
  });

  it.each([
    [401, {}, 'unauthorized'],
    [409, { error: { code: 'context_mismatch' } }, 'context_mismatch'],
    [400, { error: { code: 'unsupported_protocol' } }, 'protocol'],
    [500, 'Internal Server Error', 'network'],
    [200, '<html>captive portal</html>', 'protocol'],
    [200, { ...ok, protocol: 2 }, 'protocol'],
    [200, { ...ok, changed: { a: { version: 1, data: [] } } }, 'protocol'],
    [200, { ...ok, current: 'b' }, 'protocol'],
  ])('maps status %i with %j to "%s"', async (status, body, code) => {
    await expect(run(respond(body, status))).rejects.toMatchObject({ code });
  });

  it('reports unreachable servers and timeouts', async () => {
    const failing = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(run(failing)).rejects.toMatchObject({ code: 'network' });
    const hanging: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
      });
    await expect(run(hanging, { timeoutMs: 10 })).rejects.toMatchObject({ code: 'timeout' });
  });
});
