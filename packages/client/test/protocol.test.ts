import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseServerMessage } from '../src/channel.js';
import { parseSyncResponse } from '../src/transport.js';

interface Vectors {
  valid: Record<string, unknown>[];
  invalid: unknown[];
}
const { syncResponse, serverMessage } = JSON.parse(
  readFileSync(new URL('../../../protocol/message-vectors.json', import.meta.url), 'utf8'),
) as { syncResponse: Vectors; serverMessage: Vectors };
const rows = (values: unknown[]) => values.map((value) => [value]);

/** Shared with clients in other languages, if there should ever be any. */
describe('messages of the protocol', () => {
  it.each(rows(syncResponse.valid))('accepts the answer %j', (value) => {
    expect(value).toMatchObject({ ...parseSyncResponse(value) });
  });

  it.each(rows(syncResponse.invalid))('refuses the answer %j', (value) => {
    expect(() => parseSyncResponse(value)).toThrow(/does not follow/);
  });

  it.each(rows(serverMessage.valid))('accepts the message %j', (value) => {
    expect(value).toMatchObject({ ...parseServerMessage(JSON.stringify(value)) });
  });

  it.each(rows(serverMessage.invalid))('ignores the message %j', (value) => {
    expect(parseServerMessage(JSON.stringify(value))).toBeNull();
  });
});
