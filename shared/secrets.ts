// Checks text the user adds to every event (tags, extra fields) and alert/send URLs for things that
// look like secrets or personal data, so they don't get copied into millions of events by mistake.
// Pattern based and deliberately conservative: a match is a warning to look, not proof.

import type { RunConfig } from './types.js';

export type FindingSeverity = 'secret' | 'pii';

export interface Finding {
  /** Where it was found, e.g. `Extra field "token"` or `Tag 3`. */
  where: string;
  kind: string;
  severity: FindingSeverity;
  /** The match with most characters hidden. */
  sample: string;
}

interface Rule {
  kind: string;
  severity: FindingSeverity;
  re: RegExp;
  check?: (m: string) => boolean;
}

const luhn = (digits: string): boolean => {
  const d = digits.replace(/\D/g, '');
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
    sum += n;
  }
  return sum % 10 === 0;
};

const RULES: Rule[] = [
  { kind: 'Private key', severity: 'secret', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { kind: 'AWS access key ID', severity: 'secret', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: 'GitHub token', severity: 'secret', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { kind: 'Slack token', severity: 'secret', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { kind: 'Google API key', severity: 'secret', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: 'Stripe key', severity: 'secret', re: /\b[sr]k_(?:live|test)_[0-9A-Za-z]{16,}\b/ },
  { kind: 'JSON Web Token', severity: 'secret', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  { kind: 'Bearer token', severity: 'secret', re: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/i },
  { kind: 'Credentials in a URL', severity: 'secret', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/i },
  { kind: 'Secret in a URL parameter', severity: 'secret', re: /[?&](?:token|api[_-]?key|key|secret|password|sig|signature|access_token)=[^&\s]{6,}/i },
  { kind: 'Password or secret assignment', severity: 'secret', re: /\b(?:password|passwd|pwd|secret|api[_-]?key|token|client[_-]?secret)\s*[:=]\s*\S{4,}/i },
  { kind: 'Email address', severity: 'pii', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
  { kind: 'US Social Security number', severity: 'pii', re: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/ },
  { kind: 'Payment card number', severity: 'pii', re: /\b(?:\d[ -]?){13,19}\b/, check: luhn },
  { kind: 'Phone number', severity: 'pii', re: /(?:\+\d{1,3}[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b/ },
];

/** Field names that suggest the value is sensitive even when it doesn't match a pattern. */
const SENSITIVE_NAME = /(?:^|_)(?:password|passwd|pwd|secret|token|api_?key|apikey|private_?key|credential|ssn|card_?number)(?:_|$)/i;

export function mask(s: string): string {
  if (s.length <= 8) return `${s.slice(0, 1)}${'•'.repeat(Math.max(1, s.length - 1))}`;
  return `${s.slice(0, 4)}${'•'.repeat(Math.min(12, s.length - 6))}${s.slice(-2)}`;
}

/** Every rule that matches `text`, at most one finding per kind. */
export function scanText(text: string, where: string): Finding[] {
  const out: Finding[] = [];
  for (const r of RULES) {
    const m = text.match(r.re)?.[0];
    if (m && (!r.check || r.check(m))) out.push({ where, kind: r.kind, severity: r.severity, sample: mask(m.trim()) });
  }
  // A secret pattern usually also matches the generic assignment rule; keep the specific one.
  const specific = out.some((f) => f.severity === 'secret' && f.kind !== 'Password or secret assignment');
  return specific ? out.filter((f) => f.kind !== 'Password or secret assignment') : out;
}

/** Checks what a run adds to every event, and the URLs it sends to. */
export function scanConfig(config: Pick<RunConfig, 'extraFields' | 'tags' | 'send' | 'alert' | 'lake'>): Finding[] {
  const out: Finding[] = [];
  for (const f of config.extraFields) {
    const where = `Extra field "${f.name}"`;
    const found = scanText(f.value, where);
    // Literal values only: an expression such as `tolower(user)` copies data that's already there.
    if (!found.length && SENSITIVE_NAME.test(f.name) && /^\s*"/.test(f.value)) {
      found.push({ where, kind: 'Sensitive field name with a fixed value', severity: 'secret', sample: mask(f.value.replace(/"/g, '')) });
    }
    out.push(...found);
  }
  (config.tags?.templates ?? []).forEach((t, i) => out.push(...scanText(t, `Tag ${i + 1} (${mask(t)})`)));
  if (config.send?.url) out.push(...scanText(config.send.url, 'Send URL').filter((f) => f.severity === 'secret'));
  for (const d of config.lake?.destinations ?? []) {
    if (d.send?.url) out.push(...scanText(d.send.url, 'Destination URL').filter((f) => f.severity === 'secret'));
  }
  if (config.alert?.send?.url) out.push(...scanText(config.alert.send.url, 'Alert URL').filter((f) => f.severity === 'secret'));
  return out;
}
