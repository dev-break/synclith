import { byCodePoint } from './errors.js';

/**
 * Whether a payload has certainly changed since `before`.
 *
 * `now` is different. If the loader has returned something else `again`, it does so each time. And
 * if only the order is another one, a database may have returned the same rows in another order,
 * as they do when a query does not sort them.
 */
export async function hasChanged(before: string, now: string, again: string): Promise<boolean> {
  const content = fingerprint(now);
  // Thousands of rows take a while, and others are waiting.
  await breathe();
  if (content === fingerprint(before)) return false;
  if (again === now) return true;
  await breathe();
  return content === fingerprint(again);
}

const breathe = () => new Promise((resolve) => setImmediate(resolve));

const fingerprint = (payload: string): string => canonical(JSON.parse(payload), false);

function canonical(value: unknown, isRow: boolean): string {
  if (Array.isArray(value)) {
    // A list in a list is a row, and its values have fixed places. One of them may be a list in
    // turn, for example of tags.
    const items = value.map((member) => canonical(member, !isRow));
    return `[${(isRow ? items : items.sort(byCodePoint)).join(',')}]`;
  }
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  const members = Object.entries(value)
    .sort(([a], [b]) => byCodePoint(a, b))
    .map(([key, member]) => `${JSON.stringify(key)}:${canonical(member, false)}`);
  return `{${members.join(',')}}`;
}
