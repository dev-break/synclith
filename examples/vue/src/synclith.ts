import { createComposables } from '@synclith/vue';
import { reference } from '../../shared/reference.js';

export const { useDataset, useDatasets, useSyncStatus } = createComposables(reference);
