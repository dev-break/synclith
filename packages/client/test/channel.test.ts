import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelEvents } from '../src/channel.js';
import { parseServerMessage, webSocketChannel } from '../src/channel.js';

class FakeSocket {
  static instances: FakeSocket[] = [];
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

const latest = () => FakeSocket.instances.at(-1)!;

function open(options = {}) {
  const events = {
    context: 'ctx',
    connecting: vi.fn<() => void>(),
    message: vi.fn<ChannelEvents['message']>(),
    down: vi.fn<ChannelEvents['down']>(),
  };
  const channel = webSocketChannel({
    url: 'https://example.test/ref/events',
    create: (url) => new FakeSocket(url) as unknown as WebSocket,
    ...options,
  })(events);
  return { events, channel };
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
});
afterEach(() => vi.useRealTimers());

describe('webSocketChannel', () => {
  it('introduces itself with the context and a fresh token, never in the URL', async () => {
    let calls = 0;
    const { events } = open({ token: async () => `token-${++calls}` });
    await vi.advanceTimersByTimeAsync(0);
    expect(latest().url).toBe('wss://example.test/ref/events');
    latest().onopen!();
    expect(JSON.parse(latest().sent[0]!)).toEqual({
      type: 'hello',
      protocol: 1,
      context: 'ctx',
      token: 'token-1',
    });
    latest().receive({ type: 'ready', versions: { a: 'e.1.0.1' }, heartbeat: 20 });
    expect(events.message).toHaveBeenCalledOnce();
    latest().onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(1000);
    latest().onopen!();
    expect(latest().sent[0]).toContain('token-2');
  });

  it('backs off exponentially, with jitter and an upper bound', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const { events } = open({ minDelayMs: 100, maxDelayMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 7; i += 1) {
      latest().onclose!({ code: 1006 });
      await vi.advanceTimersByTimeAsync(1100);
    }
    expect(events.down.mock.calls.map(([delay]) => delay)).toEqual([
      150, 250, 450, 850, 1050, 1050, 1050,
    ]);
  });

  it('starts over with short delays after a connection that held', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const { events } = open({ minDelayMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    latest().onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(150);
    latest().receive({ type: 'ready', versions: {} });
    await vi.advanceTimersByTimeAsync(30_000);
    latest().onclose!({ code: 1012 });
    expect(events.down.mock.calls.map(([delay]) => delay)).toEqual([150, 150]);
  });

  it('keeps backing off while connections are accepted and dropped at once', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const { events } = open({ minDelayMs: 100, maxDelayMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 5; i += 1) {
      latest().receive({ type: 'ready', versions: {} });
      latest().onclose!({ code: 1006 });
      await vi.advanceTimersByTimeAsync(1100);
    }
    expect(events.down.mock.calls.map(([delay]) => delay)).toEqual([150, 250, 450, 850, 1050]);
  });

  it('does not come back after a listener has closed it while it reported a loss', async () => {
    let tokens = 0;
    const { events, channel } = open({ token: () => `token-${++tokens}` });
    events.down.mockImplementation(() => channel.close());
    await vi.advanceTimersByTimeAsync(0);
    latest().onclose!({ code: 1006 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tokens).toBe(1);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it.each([
    [4401, 'unauthorized'],
    [4409, 'context_mismatch'],
    [4403, 'protocol'],
    [4400, 'protocol'],
  ])('does not retry after close code %i', async (code, expected) => {
    const { events } = open();
    await vi.advanceTimersByTimeAsync(0);
    latest().onclose!({ code });
    expect(events.down).toHaveBeenCalledWith(null, expect.objectContaining({ code: expected }));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('replaces a connection that went silent', async () => {
    const { events } = open();
    await vi.advanceTimersByTimeAsync(0);
    latest().receive({ type: 'ready', versions: {}, heartbeat: 10 });
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(10_000);
      latest().receive({ type: 'ping' });
    }
    expect(events.down).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(FakeSocket.instances[0]!.closed).toBe(true);
    expect(events.down).toHaveBeenCalledOnce();
    expect(FakeSocket.instances.length).toBeGreaterThan(1);
  });

  it('reconnects at once when woken up', async () => {
    const { channel } = open({ minDelayMs: 10_000 });
    await vi.advanceTimersByTimeAsync(0);
    latest().onclose!({ code: 1006 });
    channel.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.instances).toHaveLength(2);
    // The retry that had been scheduled must not open another one.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('stays closed after close, even while a token is being fetched', async () => {
    let deliver!: (token: string) => void;
    const { channel, events } = open({
      token: () => new Promise<string>((resolve) => (deliver = resolve)),
    });
    channel.close();
    deliver('late');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(0);
    expect(events.down).not.toHaveBeenCalled();
  });

  it('survives a token callback or constructor that throws', async () => {
    const { events } = open({
      token: () => {
        throw new Error('not signed in');
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(events.down).toHaveBeenCalledWith(expect.any(Number), expect.anything());
  });
});

describe('parseServerMessage', () => {
  it.each([
    ['not json'],
    [null],
    [[]],
    [{ type: 'unknown', versions: {} }],
    [{ type: 'changed' }],
    [{ type: 'changed', versions: { a: 1 } }],
    [{ type: 'ready', versions: [] }],
  ])('ignores %j', (message) => expect(parseServerMessage(message)).toBeNull());
});
