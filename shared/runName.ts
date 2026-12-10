// The run name New run fills in until you type your own: <what it does>_<YYYYMMDDHHmm>, local time.

const pad = (n: number) => String(n).padStart(2, '0');

/** YYYYMMDDHHmm in the browser's local time (202612101530). */
export function runNameStamp(d: Date): string {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/** Letters, digits and underscores only, at most 60 characters. */
export function runNameBase(text: string): string {
  return text.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60).replace(/_+$/, '') || 'Search_Splitter';
}

/** What the run is for: the goal's title, else the first dataset in the query, else Search_Splitter. */
export function defaultRunBase(goalTitle: string | undefined, query: string): string {
  if (goalTitle) return runNameBase(goalTitle);
  const ds = query.match(/\bdataset\s*=\s*(?:"([^"]+)"|'([^']+)'|([\w.-]+))/);
  return runNameBase(ds?.[1] ?? ds?.[2] ?? ds?.[3] ?? '');
}

export function defaultRunName(base: string, d: Date): string {
  return `${base}_${runNameStamp(d)}`;
}
