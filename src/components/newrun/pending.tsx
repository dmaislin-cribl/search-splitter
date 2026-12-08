import { createContext, useContext, useEffect } from 'react';

/**
 * Entries a person filled in but didn't add yet (a Lake dataset typed or picked without pressing
 * Add). New run lists them under Still needed and blocks Next until they are added or cleared.
 */
export const PendingEntries = createContext<(key: string, message: string | undefined) => void>(() => {});

/** Reports this component's unadded entry (or none) while it is on screen. */
export function usePendingEntry(key: string, message: string | undefined): void {
  const report = useContext(PendingEntries);
  useEffect(() => {
    report(key, message);
    return () => report(key, undefined);
  }, [key, message, report]);
}
