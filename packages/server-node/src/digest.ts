import { createHmac } from 'node:crypto';
import { byCodePoint } from './errors.js';

/**
 * Keyed digest of what a version or a cache depends on. Part of the protocol: servers in other
 * languages that share a version store have to calculate the same, see `docs/protocol.md` and
 * `protocol/digest-vectors.json`.
 */
export function digest(secret: string | Uint8Array, parts: readonly unknown[]): string {
  return createHmac('sha256', secret).update(canonicalJson(parts), 'ascii').digest('hex');
}

/**
 * JSON without whitespace, with sorted keys and only ASCII characters.
 *
 * Everything that JSON would drop or change without saying so is refused. Two scopes that
 * differ only in such a value would get the same digest, and with it the same data.
 */
export function canonicalJson(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return quote(value);
    case 'boolean':
      return String(value);
    case 'number':
      if (!Number.isFinite(value)) throw unsupported(String(value));
      return JSON.stringify(value);
    case 'object':
      break;
    default:
      throw unsupported(typeof value);
  }
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${Array.from(value, canonicalJson).join(',')}]`;
  if (value instanceof Set) return `[${sortedMembers(value).map(canonicalJson).join(',')}]`;
  if (!isPlain(value)) throw unsupported(value.constructor?.name ?? 'an object of a class');
  if (Object.getOwnPropertySymbols(value).length > 0) throw unsupported('an object with symbols');
  const entries = Object.entries(value)
    // As in JSON. A loader sees no difference either, unless it asks for the key itself.
    .filter(([, member]) => member !== undefined)
    .sort(([a], [b]) => byCodePoint(a, b))
    .map(([key, member]) => `${quote(key)}:${canonicalJson(member)}`);
  return `{${entries.join(',')}}`;
}

/**
 * A copy of a value that `canonicalJson` accepts. Not `structuredClone`, which refuses proxies, and
 * some libraries return their lists as such.
 */
export function copyOf(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return Array.from(value, copyOf);
  if (value instanceof Set) return new Set(value);
  return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, copyOf(member)]));
}

/** Whether nothing but `Object.prototype` is behind it, be it the one of another realm. */
function isPlain(value: object): boolean {
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/** The order of a set means nothing, so it must not make a difference. */
function sortedMembers(set: ReadonlySet<unknown>): unknown[] {
  const members = [...set];
  if (members.every((member) => typeof member === 'string')) return members.sort(byCodePoint);
  if (members.every((member) => typeof member === 'number')) return members.sort((a, b) => a - b);
  throw new TypeError('A set in a scope has to consist of strings only or of numbers only');
}

const quote = (text: string) =>
  JSON.stringify(text).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

const unsupported = (what: string) =>
  new TypeError(`Scope values have to be JSON or sets, got ${what}`);
