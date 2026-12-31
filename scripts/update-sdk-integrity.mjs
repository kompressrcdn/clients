import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const registry = 'https://registry.npmjs.org';

// A local SDK build is installed through the disposable consumer only.
// The committed dependency always identifies a published npm artifact.
export function sdkIntegrity(published, entry) {
  assert.equal(published.name, '@kompressr/sdk');
  assert.equal(published.version, entry.version);
  assert.equal(entry.resolved, `${registry}/@kompressr/sdk/-/sdk-${entry.version}.tgz`);
  assert.equal(published.dist.tarball, entry.resolved);
  assert.match(published.dist.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
  return published.dist.integrity;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const manifest = JSON.parse(readFileSync(join(root, 'mcp-server/package.json'), 'utf8'));
  const version = manifest.dependencies['@kompressr/sdk'];
  const target = join(root, 'mcp-server/package-lock.json');
  const lock = JSON.parse(readFileSync(target, 'utf8'));
  const entry = lock.packages['node_modules/@kompressr/sdk'];
  assert.equal(lock.packages[''].dependencies['@kompressr/sdk'], version);
  assert.equal(entry.version, version);
  const published = JSON.parse(execFileSync('npm', [
    'view', `@kompressr/sdk@${version}`, '--json', '--prefer-online', '--registry', registry,
  ], { cwd: root, encoding: 'utf8' }));
  const integrity = sdkIntegrity(published, entry);
  if (entry.integrity !== integrity) {
    entry.integrity = integrity;
    writeFileSync(target, `${JSON.stringify(lock, null, 2)}\n`);
  }
  console.log(`Verified published SDK ${version} integrity: ${integrity}`);
}
