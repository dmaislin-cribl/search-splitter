// Every Cribl call the app makes goes through here: Cribl's proxied fetch, or in preview mode the
// made-up Cribl (src/lib/preview.ts). Bound lazily so the platform's fetch proxy is used.
import { previewFetch, previewOn } from './preview';

export const appFetch = (input: string, init?: RequestInit): Promise<Response> => (previewOn() ? previewFetch(input, init) : fetch(input, init));
