import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { problemsOf } from './protocol.js';

const vectors = JSON.parse(
  readFileSync(new URL('../../protocol/message-vectors.json', import.meta.url), 'utf8'),
) as Record<'syncResponse' | 'serverMessage', { valid: unknown[]; invalid: unknown[] }>;

/** The schema and the vectors describe the same protocol. */
describe.each(['syncResponse', 'serverMessage'] as const)('%s', (message) => {
  it.each(vectors[message].valid.map((value) => [value]))('may be %j', (value) => {
    expect(problemsOf(message, value)).toBeNull();
  });
  it.each(vectors[message].invalid.map((value) => [value]))('must not be %j', (value) => {
    expect(problemsOf(message, value)).not.toBeNull();
  });
});
