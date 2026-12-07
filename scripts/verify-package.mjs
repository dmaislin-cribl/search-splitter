// Checks an app package before it ships: the files Cribl needs are there, the version matches
// (package.json, or the expected version given as the second argument, e.g. from a v* tag), Strict
// mode stays off, and no source maps, env files or tests slipped in.
// Usage: node scripts/verify-package.mjs build/search-splitter-1.3.5.tgz [1.3.5]
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [tgz, expectArg] = process.argv.slice(2);
if (!tgz) {
  console.error('Usage: node scripts/verify-package.mjs <package.tgz> [expected-version]');
  process.exit(2);
}
const list = execFileSync('tar', ['-tzf', tgz], { encoding: 'utf8' }).split('\n').map((p) => p.replace(/^\.\//, '')).filter(Boolean);
const has = (p) => list.includes(p);
const pkg = JSON.parse(execFileSync('tar', ['-xzOf', tgz, list.includes('package.json') ? 'package.json' : './package.json'], { encoding: 'utf8' }));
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
  if (/\.map$|(^|\/)\.env|(^|\/)tests?\/|node_modules\//.test(p)) problems.push(`should not ship ${p}`);
}
if (problems.length) {
  console.error(`verify-package ${tgz}:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`verify-package: ${tgz} is search-splitter ${pkg.version} with ${list.length} entries.`);
