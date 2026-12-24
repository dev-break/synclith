import { expect, it, vi } from 'vitest';

// Package managers such as pnpm hide what nobody has asked for. An application with
// `@fastify/websocket` has not asked for `ws`.
it('only the module for "ws" needs "ws"', async () => {
  vi.doMock('ws', () => {
    throw new Error('not installed');
  });
  await expect(import('../src/ws.js')).rejects.toThrow();
  for (const load of [
    () => import('../src/index.js'),
    () => import('../src/fastify.js'),
    () => import('../src/fetch.js'),
    () => import('../src/node.js'),
    () => import('../src/postgres.js'),
    () => import('../src/sqlite.js'),
  ]) {
    await expect(load()).resolves.toBeDefined();
  }
});
