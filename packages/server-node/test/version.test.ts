import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { canonicalJson, digest } from '../src/digest.js';
import { byCodePoint } from '../src/errors.js';
import { formatVersion, parseVersion, relationOf } from '../src/version.js';
import { build, vectors } from './helpers.js';

interface VersionVectors {
  valid: { stamp: string; epoch: string; schema: number; scope: string; revision: number }[];
  invalid: unknown[];
  relations: { a: string; b: string; relation: string }[];
}
interface DigestVectors {
  contexts: { secret: string; identity: string; key: string }[];
  scopes: {
    secret: string;
    dataset: string;
    partition: string | null;
    scope: unknown;
    digest: string;
  }[];
  sets: {
    secret: string;
    dataset: string;
    partition: string | null;
    members: (string | number)[];
    digest: string;
  }[];
}

describe('version stamps', () => {
  const { valid, invalid, relations } = vectors<VersionVectors>('version');

  it.each(valid)('parses and formats $stamp', ({ stamp, ...parts }) => {
    expect(parseVersion(stamp)).toEqual(parts);
    expect(formatVersion(parts)).toBe(stamp);
  });

  it.each(invalid.map((stamp) => ({ stamp })))('rejects $stamp', ({ stamp }) => {
    expect(parseVersion(stamp)).toBeNull();
  });

  it.each(relations)('$a is $relation, compared to $b', ({ a, b, relation }) => {
    expect(relationOf(parseVersion(a)!, parseVersion(b)!)).toBe(relation);
  });
});

describe('digests', () => {
  const { contexts, scopes, sets } = vectors<DigestVectors>('digest');

  it.each(contexts)('of the identity $identity', ({ secret, identity, key }) => {
    expect(build({ secret, identify: () => identity }).contextKey({} as never)).toBe(key);
  });

  it.each(scopes)('of $scope in $partition', (vector) => {
    const parts = ['scope', vector.dataset, vector.partition, vector.scope];
    expect(digest(vector.secret, parts).slice(0, 16)).toBe(vector.digest);
  });

  it.each(sets)('of a set of $members', (vector) => {
    for (const members of [vector.members, vector.members.toReversed()]) {
      const parts = ['scope', vector.dataset, vector.partition, new Set<unknown>(members)];
      expect(digest(vector.secret, parts).slice(0, 16)).toBe(vector.digest);
    }
  });

  it('refuse everything that JSON would drop or change', () => {
    class Role {
      readonly #name = 'manager';
      toString() {
        return this.#name;
      }
    }
    const symbols = { [Symbol('role')]: 1 };
    for (const value of [
      NaN,
      Infinity,
      10n,
      () => 1,
      new Map([['role', 'manager']]),
      new Date(0),
      new Role(),
      Promise.resolve('manager'),
      [undefined],
      symbols,
      new Set(['a', 1]),
      new Set([{}]),
    ]) {
      expect(() => canonicalJson({ value }), String(value)).toThrow(TypeError);
    }
    expect(canonicalJson({ b: 1, a: undefined })).toBe('{"b":1}');
    expect(canonicalJson(Object.assign(Object.create(null), { a: null }))).toBe('{"a":null}');
  });

  it('differ whenever the values do', () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.jsonValue(), (a, b) => {
        const [left, right] = [canonicalJson(a), canonicalJson(b)];
        expect(left === right).toBe(
          JSON.stringify(JSON.parse(left)) === JSON.stringify(JSON.parse(right)),
        );
        expect(JSON.parse(left)).toEqual(JSON.parse(JSON.stringify(a)));
        expect(left).toMatch(/^[ -~]*$/);
      }),
    );
  });
});

it('sorts text by code point', () => {
  const points = (text: string) => Array.from(text, (char) => char.codePointAt(0)!);
  const reference = (a: string, b: string) => {
    const [left, right] = [points(a), points(b)];
    const index = left.findIndex((point, i) => point !== right[i]);
    if (index < 0) return left.length - right.length;
    return index >= right.length ? 1 : left[index]! - right[index]!;
  };
  fc.assert(
    fc.property(fc.string({ unit: 'binary' }), fc.string({ unit: 'binary' }), (a, b) => {
      expect(Math.sign(byCodePoint(a, b))).toBe(Math.sign(reference(a, b)));
    }),
  );
  expect(['\u{1f600}', '\uffff', 'a'].sort(byCodePoint)).toEqual(['a', '\uffff', '\u{1f600}']);
});
