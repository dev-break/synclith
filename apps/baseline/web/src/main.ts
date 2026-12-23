import { mountHalden } from '@halden/ui';
import { createBaselineGateway } from './reference.js';

mountHalden({ createGateway: createBaselineGateway });
