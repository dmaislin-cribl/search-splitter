// A short note a page adds to what Billy is told about where the user is (New run's draft).
import { useEffect } from 'react';

let note: string | undefined;

export function pageNote(): string | undefined {
  return note;
}

export function usePageNote(text: string | undefined) {
  useEffect(() => {
    note = text;
    return () => {
      if (note === text) note = undefined;
    };
  }, [text]);
}
