// Saved sign-ins: so Connect (Splunk or another tool) doesn't need the key pasted again. Kept per user in
// the app's KV store at creds/<user>, as the user chose. The KV store is not encrypted: anyone who can use
// the app can read it through the app's store API, much like the provider header that holds the same key.
// The UI never shows a saved value back; it only fills Connect's fields with it.

export interface SavedCredential {
  id: string;
  /** Shown in the picker, e.g. "Splunk ec2-3-17…:8089". */
  name: string;
  /** The tool: 'splunk', or a vendor id from shared/vendors.ts. */
  tool: string;
  /** Splunk: 'token' or 'basic'. Other tools: the auth method id of the backend. */
  method: string;
  /** The field values (token; user and password; API keys…). */
  values: Record<string, string>;
  /** Where it was last used (the search head or API address), for the picker. */
  host?: string;
  createdAt: number;
  updatedAt: number;
}

export const credentialsKey = (user: string) => `creds/${user}`;

/** A short id from the name, unique in the list. */
export function credentialId(name: string, taken: string[]): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'signin';
  let id = base;
  for (let n = 2; taken.includes(id); n++) id = `${base}_${n}`;
  return id;
}

/** Adds or replaces (same tool, method and name) a saved sign-in. */
export function upsertCredential(list: SavedCredential[], c: Omit<SavedCredential, 'id' | 'createdAt' | 'updatedAt'>, now: number): SavedCredential[] {
  const same = list.find((x) => x.tool === c.tool && x.method === c.method && x.name.trim().toLowerCase() === c.name.trim().toLowerCase());
  if (same) return list.map((x) => (x === same ? { ...same, ...c, id: same.id, createdAt: same.createdAt, updatedAt: now } : x));
  return [...list, { ...c, id: credentialId(c.name, list.map((x) => x.id)), createdAt: now, updatedAt: now }];
}

/** The saved sign-ins for one tool, newest first. */
export function credentialsFor(list: SavedCredential[], tool: string): SavedCredential[] {
  return list.filter((c) => c.tool === tool).sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Every value present and non-empty for the method's fields. */
export function credentialComplete(c: SavedCredential, fields: string[]): boolean {
  return fields.every((f) => !!c.values[f]?.length);
}

/** What the Settings list shows about one: never the values, only which fields it holds. */
export function describeCredential(c: SavedCredential): string {
  const fields = Object.keys(c.values).filter((k) => c.values[k]);
  return `${fields.length ? fields.join(', ') : 'no values'}${c.host ? ` · last used for ${c.host}` : ''}`;
}
