// Checks an app package before it ships: the files Cribl needs are there, the version matches
// (package.json, or the expected version given as the second argument, e.g. from a v* tag), Strict
// mode stays off, and no source maps, env files or tests slipped in.
// Usage: node scripts/verify-package.mjs build/search-splitter-1.3.5.tgz [1.3.5]
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const [tgz, expectArg] = process.argv.slice(2);
if (!tgz) {
  console.error('Usage: node scripts/verify-package.mjs <package.tgz> [expected-version]');
  process.exit(2);
}
// Read the tar here rather than with the system tar: macOS tar hides AppleDouble (._*) entries
// that Cribl, on Linux, would unpack, and GNU and BSD tar name entries differently.
const entries = new Map();
{
  const buf = gunzipSync(readFileSync(tgz));
  const field = (o, n) => buf.subarray(o, o + n).toString('utf8').replace(/\0.*$/s, '');
  let paxPath;
  for (let o = 0; o + 512 <= buf.length; ) {
    if (buf[o] === 0) break;
    const size = parseInt(field(o + 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(buf[o + 156] || 48);
    const prefix = field(o + 345, 155);
    let name = paxPath ?? (prefix ? `${prefix}/${field(o, 100)}` : field(o, 100));
    const body = buf.subarray(o + 512, o + 512 + size);
    paxPath = undefined;
    if (type === 'x') {
      paxPath = body.toString('utf8').match(/\d+ path=([^\n]*)\n/)?.[1];
    } else if (type !== 'g' && type !== 'L') {
      name = name.replace(/^\.\//, '').replace(/\/$/, '');
      if (name && name !== '.') entries.set(name, type === '5' ? undefined : body);
    }
    o += 512 + Math.ceil(size / 512) * 512;
  }
}
const list = [...entries.keys()];
const has = (p) => entries.has(p);
const pkg = JSON.parse(entries.get('package.json')?.toString('utf8') ?? '{}');
const expected = expectArg?.replace(/^v/, '') ?? JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const problems = [];
for (const p of ['package.json', 'README.md', 'static/index.html', 'static/search-splitter-skill.md', 'default/policies.yml', 'default/backend.yml', 'default/schedules.yml', 'default/proxies.yml', 'default/backend/engine.js', 'default/backend/agent.js']) {
  if (!has(p)) problems.push(`missing ${p}`);
}
if (pkg.name !== 'search-splitter') problems.push(`name is ${pkg.name}`);
if (pkg.version !== expected) problems.push(`version is ${pkg.version}, expected ${expected}`);
if (pkg.cribl?.type !== 'app') problems.push('cribl.type is not "app"');
if (pkg.cribl?.appAuthMode !== 'legacy') problems.push(`cribl.appAuthMode is ${JSON.stringify(pkg.cribl?.appAuthMode)}, must be "legacy"`);
for (const p of list) {
  if (/\.map$|(^|\/)\.env|(^|\/)\._|(^|\/)tests?\/|node_modules\//.test(p)) problems.push(`should not ship ${p}`);
}
if (problems.length) {
  console.error(`verify-package ${tgz}:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`verify-package: ${tgz} is search-splitter ${pkg.version} with ${list.length} entries.`);
