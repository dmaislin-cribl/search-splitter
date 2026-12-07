// Prints the CHANGELOG.md section for a version, plus the install line, for the GitHub Release body.
// Usage: node scripts/release-notes.mjs 1.3.5
import { readFileSync } from 'node:fs';

const v = (process.argv[2] ?? '').replace(/^v/, '');
const text = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
const start = text.indexOf(`\n## ${v}\n`);
if (!v || start < 0) {
  console.error(`CHANGELOG.md has no "## ${v}" section.`);
  process.exit(1);
}
const rest = text.slice(start + `\n## ${v}\n`.length);
const end = rest.search(/\n## /);
const body = (end < 0 ? rest : rest.slice(0, end)).trim();
console.log(`${body}

Install: Import from file with search-splitter-${v}.tgz, Import from URL with this asset's link, or Import from Git with https://github.com/dmaislin-cribl/search-splitter-app. Check the download with \`shasum -a 256 -c search-splitter-${v}.tgz.sha256\`.`);
