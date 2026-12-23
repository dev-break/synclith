import { mountHalden } from '@halden/ui';
import { createSynclithGateway } from './gateway.js';

mountHalden({ createGateway: createSynclithGateway });
