import { createHooks } from '@synclith/react';
import { reference } from '../../shared/reference.js';

export const { useDataset, useDatasetData, useDatasets, useSyncStatus } = createHooks(reference);
