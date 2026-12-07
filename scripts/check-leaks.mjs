// Fails when a tracked file holds something that must not ship in a public repo: real-looking tokens,
// a Cribl.Cloud org hostname other than the placeholders, an absolute home path, or a tracked .env.
// Locally, CRIBL_ORG / CRIBL_CLIENT_ID (if set) are also searched for. Run: node scripts/check-leaks.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const ALLOWED_HOSTS = new Set(['login', 'api', 'docs', 'main-acme', 'example', 'your-org', 'main-yourorg']);
const TOKEN_PATTERNS = [
  ['GitHub token', /\b(ghp|gho|ghs|ghu)_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}/],
  ['Anthropic key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];
// Tests carry deliberately fake secrets to exercise the app's own secret scanner.
const FAKE_SECRETS_OK = (f) => f.startsWith('tests/');
const local = [process.env.CRIBL_ORG, process.env.CRIBL_CLIENT_ID].filter((v) => v && v.length >= 6);

const problems = [];
for (const f of files) {
  if (/(^|\/)\.env(\.|$)/.test(f) && !f.endsWith('.env.example')) problems.push(`${f}: an env file is tracked`);
  let text;
  try {
    text = readFileSync(f, 'utf8');
  } catch {
    continue;
  }
  if (text.includes('\0')) continue; // binary
  text.split('\n').forEach((line, i) => {
    const at = `${f}:${i + 1}`;
    if (!FAKE_SECRETS_OK(f)) for (const [kind, re] of TOKEN_PATTERNS) if (re.test(line)) problems.push(`${at}: looks like a ${kind}`);
    for (const m of line.matchAll(/\b([a-z0-9-]+)\.cribl\.cloud\b/gi)) {
      if (!ALLOWED_HOSTS.has(m[1].toLowerCase())) problems.push(`${at}: Cribl.Cloud host ${m[0]} (use a placeholder such as main-acme.cribl.cloud)`);
    }
    if (/\/Users\/[A-Za-z0-9._-]+\/|\/home\/[a-z0-9._-]+\//.test(line) && f !== 'scripts/check-leaks.mjs') problems.push(`${at}: absolute home path`);
    for (const v of local) if (line.includes(v)) problems.push(`${at}: contains the value of a local Cribl credential variable`);
  });
}
if (problems.length) {
  console.error(`check-leaks: ${problems.length} problem(s)\n${problems.join('\n')}`);
  process.exit(1);
}
console.log(`check-leaks: ${files.length} tracked files clean.`);
