import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mcpReleaseTag, verifyMcpbReleaseUrl } from './verify-mcp-metadata.mjs';
import { sdkIntegrity } from './update-sdk-integrity.mjs';

test('SDK preparation accepts only the exact published artifact for the MCP pin', () => {
  const version = '1.1.0';
  const entry = { version, resolved: `https://registry.npmjs.org/@kompressr/sdk/-/sdk-${version}.tgz` };
  const integrity = 'sha512-' + 'A'.repeat(86) + '==';
  const dist = { tarball: entry.resolved, integrity };
  const published = { name: '@kompressr/sdk', version, dist };
  assert.equal(sdkIntegrity(published, entry), integrity);
  assert.throws(() => sdkIntegrity(published, { ...entry, resolved: 'file:local.tgz' }));
  for (const other of [
    { name: published.name }, { ...published, version: '1.0.0' }, { ...published, name: 'other' },
    { ...published, dist: { ...dist, integrity: 'sha512-local' } },
    { ...published, dist: { ...dist, tarball: 'file:local.tgz' } },
  ]) assert.throws(() => sdkIntegrity(other, entry));
});

const prefix = 'https://github.com/kompressrcdn/clients/releases/download/';

test('generated MCPB URL satisfies the registry decoded-path contract', () => {
  const tag = mcpReleaseTag('2.0.2');
  const identifier = `${prefix}${encodeURIComponent(tag)}/kompressr-2.0.2.mcpb`;
  verifyMcpbReleaseUrl(identifier);
  assert.equal(decodeURIComponent(new URL(identifier).pathname).split('/').filter(Boolean).length, 6);
});

for (const tag of ['mcp-server/v2.0.2', 'mcp-server%2Fv2.0.2']) {
  test(`rejects the unsupported multi-segment release tag ${tag}`, () => {
    assert.throws(() => verifyMcpbReleaseUrl(`${prefix}${tag}/kompressr-2.0.2.mcpb`), /tag without slashes/);
  });
}

test('a release tag requires a stable package version', () => {
  for (const version of ['2.0.2/other', '../2.0.2', '2.0.2-rc.1', '']) {
    assert.throws(() => mcpReleaseTag(version));
  }
});
