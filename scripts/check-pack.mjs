// Fails unless the npm tarball holds exactly what should ship: only src/*.mjs, bin/*.mjs, README.md, LICENSE and
// package.json, and every one of the repository's src/*.mjs and bin/*.mjs modules and every declared `bin`. Run by CI
// and by the release workflow before anything is published.
import { execSync } from 'node:child_process';
import fs from 'node:fs';

// one constant command line, so the Windows npm.cmd shim runs through the shell without an argument array
const out = execSync('npm pack --dry-run --json --ignore-scripts', { encoding: 'utf8' });
const files = JSON.parse(out)[0].files.map((f) => f.path.replace(/\\/g, '/')).sort();
const allowed = /^(src\/[^/]+\.mjs|bin\/[^/]+\.mjs|README\.md|LICENSE|package\.json)$/;
const bad = files.filter((p) => !allowed.test(p));
const modules = (dir) => fs.readdirSync(dir).filter((n) => n.endsWith('.mjs')).map((n) => `${dir}/${n}`);
// the bin entries package.json declares, too: a renamed CLI must not leave `bin` pointing at nothing
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
if (pkg.bin?.['proxy-compacter']?.replace(/^\.\//, '') !== 'bin/proxy-compacter.mjs') {
  console.error('package.json must register the proxy-compacter command at bin/proxy-compacter.mjs');
  process.exit(1);
}
const bins = Object.values(typeof pkg.bin === 'string' ? { [pkg.name]: pkg.bin } : pkg.bin || {}).map((b) => b.replace(/^\.\//, ''));
const missing = [...new Set(['package.json', 'README.md', 'LICENSE', ...bins, ...modules('src'), ...modules('bin')])].filter((p) => !files.includes(p));
console.log(files.join('\n'));
if (bad.length) console.error(`not allowed in the tarball: ${bad.join(', ')}`);
if (missing.length) console.error(`missing from the tarball: ${missing.join(', ')}`);
if (bad.length || missing.length) process.exit(1);
console.log(`${files.length} files, all allowed, none missing`);
