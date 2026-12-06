import { CriblApi } from '../../shared/api';
import { KvStore, RunStore } from '../../shared/store';
import { apiUrl } from './env';

// window.fetch is proxied by the platform (auth, app scoping). Bind lazily so the proxy is used.
const f = (input: string, init?: RequestInit) => fetch(input, init);

export const api = new CriblApi(f, apiUrl());
export const store = new RunStore(new KvStore(f, apiUrl()));
