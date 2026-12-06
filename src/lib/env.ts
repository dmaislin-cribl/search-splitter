// Platform globals set by Cribl when the app runs (read-only; never assign them).
declare global {
  interface Window {
    CRIBL_API_URL?: string;
    CRIBL_BASE_PATH?: string;
    CRIBL_APP_ID?: string;
    getCriblUser?: () => Promise<{ id: string; username: string; email?: string; firstName?: string; lastName?: string }>;
  }
}

export const apiUrl = (): string => window.CRIBL_API_URL ?? '/api/v1';
export const basePath = (): string => window.CRIBL_BASE_PATH ?? '/';

let userName: Promise<string | undefined> | undefined;
export function currentUser(): Promise<string | undefined> {
  userName ??= (window.getCriblUser?.() ?? Promise.resolve(undefined))
    .then((u) => u?.username ?? u?.email)
    .catch(() => undefined);
  return userName;
}

let userKey: Promise<string> | undefined;
/** A stable key for the signed-in Cribl user (their user ID), used for per-user preferences.
 * Falls back to "local" when the app runs outside Cribl. */
export function currentUserKey(): Promise<string> {
  userKey ??= (window.getCriblUser?.() ?? Promise.resolve(undefined))
    .then((u) => u?.id || u?.username || u?.email || 'local')
    .catch(() => 'local');
  return userKey;
}
