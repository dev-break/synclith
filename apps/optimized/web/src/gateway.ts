import type {
  DatasetName,
  DatasetRow,
  ReferenceData,
  ReferenceGateway,
  SyncSummary,
} from '@halden/ui';
import { DATASETS, DATASET_TITLES, formatTime, recorder } from '@halden/ui';
import type { DatasetState, SynclithEvent, SyncStatus } from 'synclith';
import { computed } from 'vue';
import { allowConnections, blocked, cutConnections, socketTraffic } from './lab-socket.js';
import { reference, useDataset, useDatasets, useSyncStatus } from './reference.js';

/** Connects Synclith to the interface shared with the baseline application. */
export function createSynclithGateway(sessionLost: () => void): ReferenceGateway {
  const status = useSyncStatus();
  const { states, isReady, error } = useDatasets(DATASETS);
  const data = Object.fromEntries(
    DATASETS.map((name) => [name, useDataset(name, [] as never).data]),
  ) as { [K in DatasetName]: ReturnType<ReferenceGateway['data']> };

  reference.onEvent((event) => {
    writeTimeline(event);
    // Signed out elsewhere, expired, or replaced by another user.
    if (
      event.type === 'unauthorized' ||
      event.type === 'context_mismatch' ||
      (event.type === 'deactivated' && event.origin === 'tab')
    ) {
      sessionLost();
    }
  });

  return {
    mode: 'optimized',
    async open(session) {
      await reference.activate(session.context!);
      await reference.ready();
    },
    close: () => reference.deactivate(),
    data: (name) => data[name] as never,
    usable: isReady,
    verified: computed(() => status.value.confirmed),
    error: computed(() => error.value?.message ?? null),
    summary: computed(() => summarize(status.value, states.value)),
    datasets: computed(() => states.value.map(toRow)),
    counters() {
      const { cacheHits, cacheMisses, updates, notifications, ...metrics } = reference.metrics();
      return {
        cacheHits,
        cacheMisses,
        updates,
        notifications,
        redundantNotifications: metrics.redundantNotifications,
        missedUpdates: metrics.missedUpdates,
        adoptedFromTabs: metrics.adoptedFromTabs,
        reconnects: metrics.reconnects,
        errors: metrics.errors,
        connection: status.value.connection,
        socketBytes: socketTraffic.bytes,
      };
    },
    refresh: () => reference.reload(),
    clearCache: () => reference.clearCache(),
    // Nothing to do. The commit announces itself.
    edited: async () => undefined,
    versions: (names) => reference.versions(names),
    recover: async (body) => (await reference.resolveStale(body)) !== null,
    channel: { blocked, block: cutConnections, restore: allowConnections },
  };
}

function summarize(status: SyncStatus, states: readonly DatasetState[]): SyncSummary {
  const stale = states.filter(({ freshness }) => freshness === 'stale').length;
  const offline = status.connection !== 'connected' && status.connection !== 'connecting';
  const confirmedAt = Math.min(
    ...states.filter(({ status }) => status === 'ready').map((state) => state.confirmedAt ?? 0),
  );
  const since =
    Number.isFinite(confirmedAt) && confirmedAt > 0
      ? `last verified at ${formatTime(confirmedAt)}`
      : '';
  if (stale > 0) {
    return { tone: 'attention', label: 'Updating reference data', detail: `${stale} outdated` };
  }
  if (offline) {
    return {
      tone: 'attention',
      label: 'Live updates interrupted',
      detail: `${since}. Checking periodically.`,
    };
  }
  if (!status.confirmed) return { tone: 'progress', label: 'Verifying reference data', detail: '' };
  return {
    tone: 'positive',
    label: 'Reference data in sync',
    detail: 'Changes appear by themselves.',
  };
}

function toRow(state: DatasetState): DatasetRow {
  return {
    name: state.name as DatasetName,
    state: state.status === 'idle' ? 'waiting' : state.status,
    freshness:
      state.freshness === 'confirmed'
        ? 'current'
        : state.freshness === 'stale'
          ? 'outdated'
          : 'unverified',
    entries: (state.data as ReferenceData[DatasetName] | undefined)?.length ?? null,
    localVersion: state.version,
    serverVersion: state.latestVersion,
    source: state.source,
    updatedAt: state.updatedAt,
    error: state.error?.message ?? null,
  };
}

const titles = (names: readonly string[]) =>
  names.length > 3
    ? `${names.length} datasets`
    : names.map((name) => DATASET_TITLES[name as DatasetName] ?? name).join(', ');

function writeTimeline(event: SynclithEvent): void {
  switch (event.type) {
    case 'hydrated':
      return recorder.note(
        'step',
        `Cache read: ${event.hits.length} found, ${event.misses.length} missing`,
        `${event.durationMs.toFixed(1)} ms`,
      );
    case 'updated': {
      const from = event.source === 'tab' ? 'Taken over from another tab' : 'Downloaded';
      const latency =
        event.latencyMs === null ? '' : `, ${event.latencyMs} ms after the notification`;
      return recorder.note('update', titles([event.dataset]), from + latency);
    }
    case 'notification': {
      const names = Object.keys(event.versions);
      const outdated = event.outdated.length;
      return recorder.note(
        'notice',
        event.kind === 'changed' ? `Changed: ${titles(names)}` : `Versions of ${titles(names)}`,
        outdated ? `${outdated} outdated here` : 'Nothing to do',
      );
    }
    case 'connection':
      return recorder.note(
        'connection',
        `Notifications: ${event.state}`,
        event.retryInMs === null ? '' : `Next attempt in ${Math.round(event.retryInMs)} ms`,
      );
    case 'discarded':
      return recorder.note(
        'step',
        'Answer discarded',
        `${event.dataset ?? 'Everything'}: ${event.reason}`,
      );
    case 'deactivated':
      return recorder.note('step', 'User context closed', event.origin);
    case 'purged':
      return recorder.note('step', 'Local cache deleted');
    case 'error':
      return recorder.note('error', event.error.message, event.error.code);
  }
}
