import { apiUrl } from './env';

/**
 * Links into the Cribl UI. The app runs in a sandboxed iframe on its own origin, so a relative
 * `/search/...` link resolves against the app, not Cribl. Build absolute URLs from the origin of
 * CRIBL_API_URL instead. Cribl's pages refuse to be framed (X-Frame-Options: DENY), so they open
 * in a browser tab; inside the app, jobs open in the job viewer.
 */
export function criblOrigin(): string {
  try {
    return new URL(apiUrl(), window.location.href).origin;
  } catch {
    return '';
  }
}

/** Cribl Search's results page for a job (route `/search/:jobId`). */
export function searchJobUrl(jobId: string): string {
  return `${criblOrigin()}/search/${encodeURIComponent(jobId)}`;
}

/** Cribl Search History on All History (jobs owned by the app are not under My History), filtered. */
export function searchHistoryUrl(filter?: string): string {
  const q = new URLSearchParams({ scope: 'all-history' });
  if (filter) q.set('filter', filter);
  return `${criblOrigin()}/search/history?${q.toString()}`;
}

/**
 * A Worker Group's Routes in Cribl Stream (route `/stream/m/<group>/routes`), where Commit & Deploy
 * sits at the top of the page.
 */
export function streamGroupUrl(group: string): string {
  return `${criblOrigin()}/stream/m/${encodeURIComponent(group)}/routes`;
}
