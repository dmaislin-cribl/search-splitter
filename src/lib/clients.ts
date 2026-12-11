import { CriblApi } from '../../shared/api';
import { KvStore, RunStore } from '../../shared/store';
import { appFetch } from './appFetch';
import { apiUrl } from './env';
import { noteProvisioning } from './provisioning';

// window.fetch is proxied by the platform (auth, app scoping); preview mode swaps in a made-up Cribl.
const f = appFetch;

export const api = new CriblApi(f, apiUrl());
// Searches waiting for Cribl Search to provision compute show a notice (ProvisioningNotice).
api.onProvisioning = noteProvisioning;
export const store = new RunStore(new KvStore(f, apiUrl()));
