import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const registry = 'https://registry.npmjs.org';
const manifest = JSON.parse(readFileSync(join(root, 'mcp-server/package.json'), 'utf8'));
const version = manifest.dependencies['@kompressr/sdk'];
const target = join(root, 'mcp-server/package-lock.json');
const lock = JSON.parse(readFileSync(target, 'utf8'));
const entry = lock.packages['node_modules/@kompressr/sdk'];
assert.equal(lock.packages[''].dependencies['@kompressr/sdk'], version);
assert.equal(entry.version, version);
const dist = JSON.parse(execFileSync('npm', [
  'view', `@kompressr/sdk@${version}`, 'dist', '--json', '--prefer-online', '--registry', registry,
], { cwd: root, encoding: 'utf8' }));
assert.equal(dist.tarball, entry.resolved);
assert.match(dist.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
if (entry.integrity !== dist.integrity) {
  entry.integrity = dist.integrity;
  writeFileSync(target, `${JSON.stringify(lock, null, 2)}\n`);
}
console.log(`Verified published SDK ${version} integrity: ${dist.integrity}`);
