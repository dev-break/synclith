import * as fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compareVersions, decide, parseVersion } from '../src/version.js';

const vectors = JSON.parse(
  readFileSync(new URL('../../../protocol/version-vectors.json', import.meta.url), 'utf8'),
) as {
  valid: { stamp: string; epoch: string; schema: number; scope: string; revision: number }[];
  invalid: unknown[];
  relations: { a: string; b: string; relation: string }[];
};

describe('version stamps', () => {
  it.each(vectors.valid)('parses $stamp', ({ stamp, ...parts }) => {
    expect(parseVersion(stamp)).toEqual(parts);
  });

  it.each(vectors.invalid.map((stamp) => [stamp]))('rejects %j', (stamp) => {
    expect(parseVersion(stamp)).toBeNull();
  });

  it.each(vectors.relations)('$a is $relation compared to $b', ({ a, b, relation }) => {
    expect(compareVersions(a, b)).toBe(relation);
  });
});

describe('decide', () => {
  const stamp = fc
    .tuple(fc.constantFrom('e1', 'e2'), fc.constantFrom('0', 'a'), fc.integer({ min: 0, max: 4 }))
    .map(([epoch, scope, revision]) => `${epoch}.1.${scope}.${revision}`);

  it('never replaces a version by an older one of the same line', () => {
    fc.assert(
      fc.property(stamp, stamp, fc.option(stamp), (current, candidate, base) => {
        if (compareVersions(candidate, current) === 'older') {
          expect(decide(current, candidate, base)).toBe('superseded');
        }
      }),
    );
  });

  it('replaces an unrelated version only if the request was based on it', () => {
    expect(decide('e1.1.a.5', 'e1.1.b.1', 'e1.1.a.5')).toBe('accept');
    expect(decide('e1.1.a.6', 'e1.1.b.1', 'e1.1.a.5')).toBe('conflict');
    expect(decide('e1.1.a.5', 'e1.1.b.1', null)).toBe('conflict');
  });

  it('ends at the newest version for any delivery order', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 1, max: 50 }), { minLength: 1 }),
        (revisions) => {
          let current: string | null = null;
          for (const revision of revisions) {
            const candidate = `e1.1.0.${revision}`;
            if (decide(current, candidate, null) === 'accept') current = candidate;
          }
          expect(current).toBe(`e1.1.0.${Math.max(...revisions)}`);
        },
      ),
    );
  });
});
