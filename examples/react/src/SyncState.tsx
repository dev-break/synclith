import { useSyncStatus } from './synclith.js';

export function SyncState() {
  const { connection, confirmed } = useSyncStatus();
  const label =
    connection !== 'connected' ? 'No live updates' : confirmed ? 'Up to date' : 'Updating';
  return (
    <p className="note" role="status">
      {label}
    </p>
  );
}
