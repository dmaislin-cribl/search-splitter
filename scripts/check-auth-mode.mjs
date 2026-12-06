// Fails the build unless Strict mode is off (cribl.appAuthMode === "legacy").
// Shipped in the package because an upgrade applies the package's value; without it, a toggle flip
// on the app's Permissions tab would silently stick across upgrades.
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const mode = pkg.cribl?.appAuthMode;
if (mode !== 'legacy') {
  console.error(`package.json cribl.appAuthMode is ${JSON.stringify(mode)}; it must be "legacy" (Strict mode off).`);
  process.exit(1);
}
console.log('Strict mode is off (appAuthMode: legacy).');
