/**
 * Version stamps: `<epoch>.<schema>.<scope>.<revision>`, for example
 * `k3v9x2ab.1.7f3a2c19d04be581.42`.
 *
 * - `epoch` changes when the version store is created again or restored from a backup.
 * - `schema` is the structure of the data, declared by the application.
 * - `scope` is an opaque digest of the partition and the scope the data depends on.
 * - `revision` grows with every committed change.
 *
 * Two stamps can be ordered only if the first three parts are the same. Otherwise the copies
 * describe different things, and neither of them is newer.
 */
export interface Version {
  readonly epoch: string;
  readonly schema: number;
  readonly scope: string;
  readonly revision: number;
}

export type Relation = 'same' | 'newer' | 'older' | 'incomparable';

const STAMP = /^([a-z0-9]{1,32})\.([0-9]{1,9})\.([a-f0-9]{1,64})\.([0-9]{1,15})$/;

/**
 * Returns `null` for anything malformed. It only means that the client has nothing that could
 * be compared, so it is treated like a missing copy.
 */
export function parseVersion(stamp: unknown): Version | null {
  const parts = typeof stamp === 'string' ? STAMP.exec(stamp) : null;
  if (!parts) return null;
  const [, epoch, schema, scope, revision] = parts as unknown as [string, ...string[]];
  return { epoch: epoch!, schema: Number(schema), scope: scope!, revision: Number(revision) };
}

export function formatVersion({ epoch, schema, scope, revision }: Version): string {
  return `${epoch}.${schema}.${scope}.${revision}`;
}

/** Describes how `version` relates to `other`. */
export function relationOf(version: Version, other: Version): Relation {
  const comparable =
    version.epoch === other.epoch &&
    version.schema === other.schema &&
    version.scope === other.scope;
  if (!comparable) return 'incomparable';
  if (version.revision === other.revision) return 'same';
  return version.revision > other.revision ? 'newer' : 'older';
}
