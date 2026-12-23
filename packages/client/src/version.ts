/**
 * Version stamps: `<epoch>.<schema>.<scope>.<revision>`.
 *
 * Stamps can be ordered only when epoch, schema and scope match. Otherwise the two copies
 * describe different things (another audience, another structure, a restored database) and
 * neither of them is "newer".
 */
export interface Version {
  readonly epoch: string;
  readonly schema: number;
  readonly scope: string;
  readonly revision: number;
}

export type Relation = 'same' | 'newer' | 'older' | 'incomparable';

const STAMP = /^([a-z0-9]{1,32})\.([0-9]{1,9})\.([a-f0-9]{1,64})\.([0-9]{1,15})$/;

export function parseVersion(stamp: unknown): Version | null {
  const match = typeof stamp === 'string' ? STAMP.exec(stamp) : null;
  if (!match) return null;
  return {
    epoch: match[1]!,
    schema: Number(match[2]),
    scope: match[3]!,
    revision: Number(match[4]),
  };
}

/** Describes how version `a` relates to version `b`. */
export function compareVersions(a: string, b: string): Relation {
  if (a === b) return 'same';
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (
    !left ||
    !right ||
    left.epoch !== right.epoch ||
    left.schema !== right.schema ||
    left.scope !== right.scope
  ) {
    return 'incomparable';
  }
  if (left.revision === right.revision) return 'same';
  return left.revision > right.revision ? 'newer' : 'older';
}

export type Decision = 'accept' | 'same' | 'superseded' | 'conflict';

/**
 * The single rule that protects newer data from older answers. It is applied to memory and,
 * inside a transaction, to persistent storage.
 *
 * - Comparable versions: the higher revision wins, whatever order the answers arrive in.
 * - Incomparable versions: compare-and-swap. The candidate may replace the current copy only
 *   if that copy is the one the request was based on. If something else has been stored in
 *   the meantime, nobody can tell which one is right, so the server is asked again.
 */
export function decide(current: string | null, candidate: string, base: string | null): Decision {
  if (current === null) return 'accept';
  switch (compareVersions(candidate, current)) {
    case 'same':
      return 'same';
    case 'newer':
      return 'accept';
    case 'older':
      return 'superseded';
    case 'incomparable':
      return current === base ? 'accept' : 'conflict';
  }
}
