import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, writeFile, rm, truncate } from 'node:fs/promises';
import { deflateRawSync, deflateSync, gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { KompressrClient, KompressrError, resolveEndpoints, type Fetch } from '../src/index.js';

const fixtures = JSON.parse(readFileSync(new URL('../../contracts/fixtures/file-lifecycle.json', import.meta.url), 'utf8'));
const project = fixtures.projectId;
const userId = '660e8400-e29b-41d4-a716-446655440002';
const keyId = '660e8400-e29b-41d4-a716-446655440003';
const accepted = fixtures.accepted;
const status = fixtures.processed;
const lifecycle = fixtures.deletionAccepted;
const json = (data: unknown, code = 200, headers?: HeadersInit) => new Response(JSON.stringify(data), { status: code, headers });
const envelope = (data: unknown) => json({ success: true, data });
const resources: Array<() => Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(resources.splice(0).map(close => close())); });
async function endpoint(handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>) {
  const server = createServer((request, response) => { Promise.resolve(handler(request, response)).catch(() => { response.writeHead(500); response.end('{}'); }); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  resources.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No server address');
  return `http://127.0.0.1:${address.port}`;
}
function client(fetch: Fetch, extra = {}) { return new KompressrClient({ apiKey: 'fixture-key', projectId: project, fetch, maxReadRetries: 0, ...extra }); }

describe('SDK contract and normal follow-up actions', () => {
  it.each([
    { assetType: 'image', withAvif: true },
    { assetType: 'image', withAvif: false },
    { assetType: 'video', withAvif: false },
  ])('keeps available upload metrics for $assetType (AVIF $withAvif)', async ({ assetType, withAvif }) => {
    const metrics = { kompressd_size: 512, savings_percent: 50, output_format: assetType === 'image' ? 'image/webp' : 'video/mp4' };
    const avif = withAvif ? { cdn_url_avif: 'https://cdn.example/ready.avif', avif_size: 256 } : {};
    const initial = { ...accepted, asset_type: assetType };
    const fetch = vi.fn<Fetch>()
      .mockResolvedValueOnce(envelope(initial))
      .mockResolvedValueOnce(envelope({ ...status, asset_type: assetType, ...metrics, ...avif }))
      .mockResolvedValueOnce(envelope({ ...initial, status: 'processed', ...metrics, ...avif }));
    const files = client(fetch);
    const upload = () => files.uploadBytes(new Uint8Array([1]), 'upload.bin');
    const fresh = await upload();
    expect(fresh.status).toBe('processing');
    for (const field of ['kompressd_size', 'savings_percent', 'output_format', 'cdn_url_avif', 'avif_size']) {
      expect(fresh).not.toHaveProperty(field);
    }
    for (const result of [await files.waitUntilReady(fresh.id), await upload()]) {
      expect(result).toMatchObject({ id: fresh.id, status: 'processed', asset_type: assetType, ...metrics, ...avif });
      if (!withAvif) {
        expect(result).not.toHaveProperty('cdn_url_avif');
        expect(result).not.toHaveProperty('avif_size');
      }
    }
  });

  it('sends a real multipart file to the upload origin, then fetches current readiness from the API origin', async () => {
    let order: string[] = [], quality: unknown, visibility: unknown, filename = '', receivedBytes = 0;
    const uploadOrigin = await endpoint(async (request, response) => {
      expect(request.url).toBe('/api/upload'); expect(request.headers.authorization).toBe('Bearer fixture-key');
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks); receivedBytes = body.length;
      const parsed = await new Request('http://fixture', { method: 'POST', headers: { 'Content-Type': request.headers['content-type']! }, body }).formData();
      order = [...parsed.keys()]; quality = parsed.get('kmp-quality'); visibility = parsed.get('visibility'); filename = (parsed.get('file') as File).name;
      response.end(JSON.stringify({ success: true, data: accepted }));
    });
    let polls = 0;
    const apiOrigin = await endpoint((request, response) => {
      expect(request.url).toBe('/api/upload/42/status'); polls++;
      response.end(JSON.stringify({ success: true, data: { ...status, status: polls === 1 ? 'pending' : 'processed' } }));
    });
    const directory = await mkdtemp(join(tmpdir(), 'sdk-file-')); resources.push(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, 'output.png'); await writeFile(path, Buffer.alloc(4 * 1024 * 1024));
    const files = new KompressrClient({ apiKey: 'fixture-key', apiBaseUrl: apiOrigin, uploadBaseUrl: uploadOrigin });
    const response = await files.uploadFile(path, { visibility: 'public', quality: '1080p', data: { external_id: 'image-123' } });
    expect(response.id).toBe(42); expect(response.status).toBe('processing');
    expect(order).toEqual(['visibility', 'kmp-quality', 'data', 'file']); expect(quality).toBe('1080p'); expect(visibility).toBe('public'); expect(filename).toBe('output.png');
    expect(receivedBytes).toBeGreaterThan(4 * 1024 * 1024);
    const ready = await files.waitUntilReady(response.id, { pollIntervalMs: 1, timeoutMs: 2000 });
    expect(ready.cdn_url).toBe('https://cdn.example/ready.webp'); expect(polls).toBe(2);
  });
  it('waits for private processing then signs a fresh URL without introducing public delivery', async () => {
    const fetch = vi.fn<Fetch>().mockResolvedValueOnce(envelope({ ...accepted, visibility: 'private', cdn_url: undefined, private_url: 'https://cdn.example/p/initial?s=secret' }))
      .mockResolvedValueOnce(envelope({ ...status, visibility: 'private', cdn_url: undefined, can_generate_private_url: true }))
      .mockResolvedValueOnce(envelope({ asset_id: 42, variant: 'webp', private_url: 'https://cdn.example/p/fresh?s=secret', expires_at: '2026-10-13T12:00:00Z', expires_in: 3600 }));
    const files = client(fetch);
    const first = await files.uploadBytes(Buffer.from('fixture'), 'output.png', { visibility: 'private' });
    expect(first.cdn_url).toBeUndefined();
    const ready = await files.waitUntilReady(first.id); expect(ready.visibility).toBe('private');
    const signed = await files.generatePrivateUrl(first.id); expect(signed.private_url).toContain('/fresh');
    expect(JSON.parse(String(fetch.mock.calls[2][1]?.body))).toEqual({ expires_in: 3600 });
    expect(fetch.mock.calls[2][0]).toBe('https://kompressr.com/api/upload/42/private-url');
  });
  it('selects the primary by omission and signs only the requested rendition or retained source', async () => {
    const signed = { asset_id: 42, private_url: 'https://cdn.example/asset?s=fixture', expires_at: '2030-01-01T00:00:00Z', expires_in: 3600 };
    const fetch = vi.fn<Fetch>();
    const files = client(fetch);
    for (const variant of [undefined, 'original', 'webp', 'avif'] as const) {
      fetch.mockResolvedValueOnce(envelope({ ...signed, variant: variant ?? 'avif' }));
      expect((await files.generatePrivateUrl(42, { variant })).variant).toBe(variant ?? 'avif');
      const body = JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body));
      expect(body).toStrictEqual(variant ? { expires_in: 3600, variant } : { expires_in: 3600 });
    }
    fetch.mockResolvedValueOnce(envelope({ ...signed, variant: 'original' })).mockResolvedValueOnce(envelope({ ...signed, variant: 'webp' }));
    await expect(files.generatePrivateUrl(42)).rejects.toMatchObject({ code: 'INVALID_RESPONSE', assetId: 42 });
    await expect(files.generatePrivateUrl(42, { variant: 'original' })).rejects.toMatchObject({ code: 'INVALID_RESPONSE', assetId: 42 });
    expect(fetch).toHaveBeenCalledTimes(6);
  });
  it('keeps retained source links separate from the processed rendition and private signing', async () => {
    const receipt = { ...accepted, visibility: 'private', cdn_url: undefined, original_available: true,
      original_private_url: 'https://cdn.example/source?s=fixture', original_private_url_expires_at: '2030-01-01T00:00:00Z' };
    const output = { ...status, original_available: true, original_url: 'https://cdn.example/source',
      output_format: 'webp', cdn_url_avif: 'https://cdn.example/ready.avif', avif_size: 330 };
    const fetch = vi.fn<Fetch>().mockResolvedValueOnce(envelope(receipt)).mockResolvedValueOnce(envelope(output)).mockResolvedValueOnce(envelope(output));
    const files = client(fetch);
    const first = await files.uploadBytes(Buffer.from('fixture'), 'output.png', { visibility: 'private' });
    expect(first.original_private_url).toBe(receipt.original_private_url);
    expect(first.status).toBe('processing');
    const duplicate = await files.uploadBytes(Buffer.from('fixture'), 'output.png');
    expect(duplicate).toMatchObject({ kompressd_size: 512, savings_percent: 50, avif_size: 330, output_format: 'webp' });
    expect(await files.getUploadStatus(42)).toMatchObject({ original_url: output.original_url, avif_size: 330 });
    for (const fields of [
      { original_available: 'yes' }, { avif_size: 0 }, { original_url: 'data:,invalid' },
      { visibility: 'private', cdn_url: undefined, original_url: output.original_url },
      { deletion_status: 'deleting', cdn_url: undefined, original_url: output.original_url },
      { visibility: 'private', cdn_url: undefined, original_private_url: receipt.original_private_url },
    ]) {
      fetch.mockResolvedValueOnce(envelope({ ...status, ...fields }));
      await expect(files.getUploadStatus(42)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    }
    fetch.mockResolvedValueOnce(envelope({ ...accepted, original_private_url: receipt.original_private_url }));
    await expect(files.uploadBytes(Buffer.from('fixture'), 'output.png')).rejects.toMatchObject({ code: 'INVALID_RESPONSE', assetId: 42, mayHaveSucceeded: true });
  });
  it('pages through upload-only results and encodes identity/metadata/deletion/status filters', async () => {
    const fetch = vi.fn<Fetch>().mockResolvedValueOnce(json({ success: true, data: [status], page: 1, limit: 1, total: 2 }))
      .mockResolvedValueOnce(json({ success: true, data: [{ ...status, id: 43 }], page: 2, limit: 1, total: 2 }));
    const results = [];
    for await (const row of client(fetch).iterateUploads({ limit: 1, status: 'processed', data: { owner: 'a&b' }, deletionStatus: 'active' })) results.push(row.id);
    expect(results).toEqual([42, 43]);
    const url = new URL(String(fetch.mock.calls[1][0]));
    expect(url.searchParams.get('page')).toBe('2'); expect(url.searchParams.get('project_id')).toBe(project);
    expect(url.searchParams.get('data.owner')).toBe('a&b'); expect(url.searchParams.get('status')).toBe('3');
  });
  it('keeps accepted deletion, later cleanup, and mixed bulk failures distinct', async () => {
    const fetch = vi.fn<Fetch>().mockResolvedValueOnce(json(lifecycle, 202))
      .mockResolvedValueOnce(json({ ...lifecycle, deletion_status: 'deleted', processing_status: 6, storage_credited_mb: 2, storage_credited_bytes: 1536000 }))
      .mockResolvedValueOnce(json({ results: [{ id: 42, accepted: true, status: 200, state: { ...lifecycle, deletion_status: 'deleted' } }, { id: 43, accepted: false, status: 404, code: 'ASSET_NOT_FOUND', error: 'Asset not found.' }], counts: { total: 2, accepted: 1, failed: 1 } }));
    const files = client(fetch);
    expect((await files.deleteAsset(42)).deletion_status).toBe('deleting');
    expect(await files.getAsset(42)).toMatchObject({ storage_credited_mb: 2, storage_credited_bytes: 1536000 });
    const batch = await files.bulkDeleteAssets([42, 42, 43]); expect(batch.counts.failed).toBe(1); expect(batch.results[1].accepted).toBe(false);
    expect(JSON.parse(String(fetch.mock.calls[2][1]?.body))).toEqual({ asset_ids: [42, 42, 43] });
  });
  it('requires a project only for uploads listing and keeps managed-asset listing key-scoped', async () => {
    const fetch = vi.fn<Fetch>().mockResolvedValue(json({ data: [lifecycle], page: 1, limit: 20, total: 1 }));
    const files = client(fetch, { projectId: undefined });
    await expect(files.listUploads()).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect((await files.listAssets()).data[0].id).toBe(42); expect(String(fetch.mock.calls[0][0])).not.toContain('project_id');
  });
});

describe('timeouts, authorization, malformed responses and replay safety', () => {
  it.each(['failed', 'unprocessable', 'unknown'])('rejects terminal %s even when a URL exists', async state => {
    const files = client(async () => envelope({ ...status, status: state }));
    await expect(files.waitUntilReady(42)).rejects.toMatchObject({ code: 'PROCESSING_FAILED', assetId: 42 });
  });
  it('rejects deleting assets and malformed private/public or missing readiness fields', async () => {
    await expect(client(async () => envelope({ ...status, deletion_status: 'deleting', cdn_url: undefined })).waitUntilReady(42)).rejects.toMatchObject({ code: 'ASSET_DELETED' });
    await expect(client(async () => envelope({ ...status, visibility: 'private' })).getUploadStatus(42)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    await expect(client(async () => envelope({ ...status, deletion_status: undefined })).getUploadStatus(42)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    await expect(client(async () => envelope({ ...status, cdn_url: undefined })).waitUntilReady(42)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });
  it('times out native response-body reads and preserves the asset ID for resumed waiting', async () => {
    const origin = await endpoint((_request, response) => { response.writeHead(200, { 'Content-Type': 'application/json' }); response.write('{"success":true,"data":'); });
    const files = new KompressrClient({ apiKey: 'fixture-key', apiBaseUrl: origin, maxReadRetries: 0 });
    await expect(files.waitUntilReady(42, { timeoutMs: 50 })).rejects.toMatchObject({ code: 'WAIT_TIMEOUT', assetId: 42 });
  });
  it('cancels pending waits and never reuploads after a wait timeout', async () => {
    const fetch = vi.fn<Fetch>().mockImplementation(async () => envelope({ ...status, status: 'pending' }));
    const files = client(fetch);
    await expect(files.waitUntilReady(42, { timeoutMs: 20, pollIntervalMs: 10 })).rejects.toMatchObject({ code: 'WAIT_TIMEOUT', assetId: 42 });
    expect(fetch.mock.calls.every(x => !x[1]?.method || x[1]?.method === 'GET')).toBe(true);
    const controller = new AbortController(); controller.abort();
    await expect(files.waitUntilReady(42, { signal: controller.signal })).rejects.toMatchObject({ code: 'WAIT_CANCELLED', assetId: 42 });
  });
  it('retries eligible reads but never an ambiguous upload or provisioning write', async () => {
    const fetch = vi.fn<Fetch>().mockResolvedValueOnce(json({ error: 'Temporarily unavailable' }, 503)).mockResolvedValueOnce(envelope(status));
    await expect(client(fetch, { maxReadRetries: 1 }).getUploadStatus(42)).resolves.toHaveProperty('id', 42);
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockReset().mockRejectedValue(new Error('connection lost'));
    await expect(client(fetch).uploadBytes(Buffer.from('fixture'), 'output.png')).rejects.toMatchObject({ code: 'NETWORK_ERROR', mayHaveSucceeded: true }); expect(fetch).toHaveBeenCalledTimes(1);
    await expect(client(fetch).platform.createUser({ customerUserId: 'user-1' })).rejects.toMatchObject({ mayHaveSucceeded: true }); expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('respects a long Retry-After until the finite deadline and preserves a 403 permission error', async () => {
    const fetch = vi.fn<Fetch>().mockResolvedValue(json({ error: 'Rate limited' }, 429, { 'Retry-After': '5' }));
    await expect(client(fetch, { maxReadRetries: 2 }).getUploadStatus(42, { timeoutMs: 40 })).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockReset().mockResolvedValue(json({ code: 'FORBIDDEN', error: 'Missing delete scope' }, 403));
    await expect(client(fetch).deleteAsset(42)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403, mayHaveSucceeded: false });
  });
  it('does not include gateway HTML, credentials or signed URLs in errors', async () => {
    await expect(client(async () => new Response('<html>secret-token</html>', { status: 502 })).getUploadStatus(42)).rejects.toMatchObject({ status: 502 });
    try { await client(async () => json({ error: 'Bearer fixture-key https://cdn.example/p/file?s=signature' }, 403)).getUploadStatus(42); }
    catch (error) { expect(error).toBeInstanceOf(KompressrError); const value = JSON.stringify(error); expect(value).not.toContain('fixture-key'); expect(value).not.toContain('signature'); }
  });
  it('rejects unsafe IDs, huge bulk selections, fractional lifetimes and excess metadata before any request', async () => {
    const fetch = vi.fn<Fetch>(); const files = client(fetch);
    await expect(files.getAsset(Number.MAX_SAFE_INTEGER + 1)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(files.bulkDeleteAssets(Array.from({ length: 101 }, (_, i) => i + 1))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(files.generatePrivateUrl(42, { expiresIn: 60.5 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(files.uploadBytes(Buffer.from('x'), 'output.png', { data: { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('platform administration and endpoint selection', () => {
  it('rejects empty scopes before dispatch and preserves omitted or explicit permissions', async () => {
    const fetch = vi.fn<Fetch>().mockImplementation(async () => json({ success: true, id: keyId, key_id: keyId, api_key: 'one-time-key' }));
    const platform = client(fetch).platform;
    await expect(platform.createUploadKey(userId, { name: 'Runtime', scopes: [] })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', mayHaveSucceeded: false });
    expect(fetch).not.toHaveBeenCalled();
    await platform.createUploadKey(userId, { name: 'Runtime' });
    await platform.createUploadKey(userId, { name: 'Runtime', scopes: ['status'] });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ name: 'Runtime' });
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({ name: 'Runtime', scopes: ['status'] });
  });
  it('defaults to production and preserves explicit custom management and upload origins', () => {
    expect(resolveEndpoints()).toEqual({ apiBaseUrl: 'https://kompressr.com', uploadBaseUrl: 'https://uploads.kompressr.com' });
    expect(resolveEndpoints({ apiBaseUrl: 'https://management.example.test', uploadBaseUrl: 'https://uploads.example.test' })).toEqual({ apiBaseUrl: 'https://management.example.test', uploadBaseUrl: 'https://uploads.example.test' });
    expect(resolveEndpoints({ apiBaseUrl: 'http://127.0.0.1:1234' }).uploadBaseUrl).toBe('http://127.0.0.1:1234');
    expect(() => resolveEndpoints({ apiBaseUrl: 'https://user:secret@example.com' })).toThrow(KompressrError);
    expect(() => resolveEndpoints({ environment: 'custom' } as never)).toThrow(KompressrError);
  });
  it('provisions identities and returns one-time keys without adding delete to default scopes', async () => {
    const user = { id: userId, project_id: project, customer_user_id: 'user-1', display_name: 'User 1', status: 'active' };
    const fetch = vi.fn<Fetch>().mockResolvedValueOnce(json({ success: true, created: true, project_user: user }))
      .mockResolvedValueOnce(json({ success: true, id: keyId, key_id: keyId, api_key: 'one-time-key' }))
      .mockResolvedValueOnce(json({ success: true, id: keyId, key_id: keyId, api_key: 'replacement-key' }))
      .mockResolvedValueOnce(json({ success: true, message: 'Revoked' }))
      .mockResolvedValueOnce(json({ success: true, project_user: { ...user, status: 'suspended' } }))
      .mockResolvedValueOnce(json({ success: true, project_user: user }));
    const platform = client(fetch).platform;
    expect((await platform.createUser({ customerUserId: 'user-1' })).created).toBe(true);
    expect((await platform.createUploadKey(userId, { name: 'Runtime' })).api_key).toBe('one-time-key');
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({ name: 'Runtime' });
    expect((await platform.rotateUploadKey(userId, keyId)).api_key).toBe('replacement-key');
    await platform.revokeUploadKey(userId, keyId);
    expect((await platform.suspendUser(userId)).status).toBe('suspended'); expect((await platform.reactivateUser(userId)).status).toBe('active');
    expect(fetch.mock.calls.every(x => String(x[0]).startsWith('https://kompressr.com/api/platform/'))).toBe(true);
  });
});


it('accepts the API identity with an omitted empty display name and validates typed list summaries', async () => {
  const user = { id: userId, project_id: project, customer_user_id: 'user-1', status: 'active' };
  const fetch = vi.fn<Fetch>().mockResolvedValueOnce(json({ success: true, created: true, project_user: user }))
    .mockResolvedValueOnce(json({ success: true, project_users: [user], page: 1, limit: 20, total: 1, project_active_count: 1, org_active_count: 2, usage_period: { start: '2026-10-01', end: '2026-11-01' } }))
    .mockResolvedValueOnce(json({ success: true, project_users: [], page: 1, limit: 20, total: 0, project_active_count: 'wrong', org_active_count: 2 }));
  const platform = client(fetch).platform;
  expect((await platform.createUser({ customerUserId: 'user-1' })).project_user.display_name).toBeUndefined();
  const listed = await platform.listUsers(); expect(listed.org_active_count).toBe(2); expect(listed.usage_period?.start).toBe('2026-10-01');
  await expect(platform.listUsers()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});

describe('passthrough mode confirmation', () => {
  it.each([true, false, undefined, 'true'])('requires a true acknowledgment: %s', async acknowledgment => {
    let calls = 0;
    const origin = await endpoint(async (request, response) => {
      calls++; expect(request.url).toBe('/api/upload?passthrough=true');
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const form = await new Request('http://fixture', {method:'POST',headers:{'Content-Type':request.headers['content-type']!},body:Buffer.concat(chunks)}).formData();
      expect([...form.keys()]).toEqual(['file']);
      response.end(JSON.stringify({success:true,data:{...accepted,status:'processed',asset_type:'file',passthrough:acknowledgment}}));
    });
    const files = new KompressrClient({apiKey:'fixture-key',apiBaseUrl:origin});
    const result = files.uploadBytes(new Uint8Array(), 'empty', {passthrough:true});
    if (acknowledgment === true) expect(await result).toMatchObject({id:42,status:'processed',passthrough:true});
    else await expect(result).rejects.toMatchObject({code:'INVALID_RESPONSE',assetId:42,mayHaveSucceeded:true});
    expect(calls).toBe(1);
  });
});


describe('partial upload error recovery', () => {
  it.each([
    [403, 'LIMIT_EXCEEDED'], [409, 'STALE_ACTION'], [409, 'ASSET_RETIRED'], [409, 'ASSET_STORAGE_UNRESOLVED'],
    [409, 'ASSET_LEGACY_REVIEW_REQUIRED'], [500, 'PASSTHROUGH_NOT_READY'], [503, 'SERVICE_UNAVAILABLE'],
  ] as const)('retains safe IDs on HTTP %s %s without replay', async (status, code) => {
    for (const id of [42, 0, -1, 1.5, '42', null, Number.MAX_SAFE_INTEGER + 1]) {
      let calls = 0;
      const origin = await endpoint(async (request,response) => {
        for await (const _ of request) { /* drain multipart */ }
        calls++; response.writeHead(status, {'Content-Type':'application/json'});
        response.end(JSON.stringify({success:false,code,error:'Check status.',asset_id:id,data:{asset_id:id}}));
      });
      const c = new KompressrClient({apiKey:'fixture',apiBaseUrl:origin});
      await expect(c.uploadBytes(new Uint8Array(), 'empty', {passthrough:true})).rejects.toMatchObject({
        status,code,assetId:id === 42 ? 42 : undefined,mayHaveSucceeded:id === 42 || status >= 500,
      });
      expect(calls).toBe(1);
    }
  });
});

describe('single dispatch and upload media type', () => {
  it('returns the first 421 for upload and key rotation', async () => {
    const calls: string[] = [];
    const origin = await endpoint(async (request, response) => {
      calls.push(request.url!);
      for await (const chunk of request) { void chunk; }
      response.writeHead(421, { 'Retry-After': '6' });
      response.end(JSON.stringify({ success: false, code: 'MISDIRECTED' }));
    });
    const sdk = new KompressrClient({ apiKey: 'fixture', apiBaseUrl: origin });
    await expect(sdk.uploadBytes(new Uint8Array([1]), 'p.png')).rejects.toMatchObject({status: 421, code: 'MISDIRECTED', retryAfterMs: 6000});
    await expect(sdk.platform.rotateUploadKey(userId, keyId)).rejects.toMatchObject({status: 421});
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe('/api/upload');
    expect(calls[1]).toContain('/rotate');
  });

  it('retains a compressed early rejection and stops streaming the file', async () => {
    let received = 0;
    const origin = await endpoint((request, response) => {
      request.once('data', chunk => {
        received += chunk.length;
        request.pause();
        const denial = gzipSync(JSON.stringify({ success: false, error: 'File rejected.', code: 'PLAN_LIMIT' }));
        response.writeHead(413, { 'Content-Encoding': 'gzip', 'Content-Length': denial.length, 'Retry-After': '5' });
        response.write(denial);
        // Keep the peer open long enough for the response to reach the client.
        // Closing a socket with unread request bytes can reset it before headers arrive.
        setTimeout(() => response.end(), 100).unref();
      });
    });
    const directory = await mkdtemp(join(tmpdir(), 'sdk-early-reply-'));
    resources.push(() => rm(directory, {recursive: true, force: true}));
    const path = join(directory, 'photo.png');
    await writeFile(path, '');
    await truncate(path, 16 * 1024 * 1024);
    const sdk = new KompressrClient({apiKey: 'fixture', apiBaseUrl: origin});
    await expect(sdk.uploadFile(path, {timeoutMs: 2500})).rejects.toMatchObject({
      code: 'PLAN_LIMIT', status: 413, retryAfterMs: 5000, mayHaveSucceeded: false,
    });
    expect(received).toBeGreaterThan(0);
    expect(received).toBeLessThan(16 * 1024 * 1024);
  });

  it.each([
    ['raw', deflateRawSync, 'deflate'],
    ['zlib-wrapped', deflateSync, 'deflate'],
    ['raw inside gzip', (text: string) => gzipSync(deflateRawSync(text)), 'deflate, gzip'],
  ] as const)('decodes %s deflate receipts without resending or bypassing the size cap', async (_name, compress, encoding) => {
    const bodies = [
      JSON.stringify({ success: true, data: accepted }),
      JSON.stringify({ success: true, data: accepted, padding: 'x'.repeat(2 * 1024 * 1024) }),
    ];
    let uploads = 0;
    const origin = await endpoint(async (request, response) => {
      for await (const chunk of request) void chunk;
      const body = compress(bodies[uploads++]);
      response.writeHead(200, { 'Content-Encoding': encoding });
      response.write(body.subarray(0, 1));
      await new Promise(resolve => setTimeout(resolve, 15));
      response.end(body.subarray(1));
    });
    const sdk = new KompressrClient({apiKey: 'fixture', apiBaseUrl: origin});
    await expect(sdk.uploadBytes(new Uint8Array(), 'photo.png')).resolves.toMatchObject({id: 42});
    await expect(sdk.uploadBytes(new Uint8Array(), 'photo.png')).rejects.toMatchObject({
      code: 'INVALID_RESPONSE', status: 200, mayHaveSucceeded: true,
    });
    expect(uploads).toBe(2);
  });

  it('cancels a write response that stalls during the deflate header', async () => {
    let responding!: () => void;
    let closed!: () => void;
    const responseStarted = new Promise<void>(resolve => { responding = resolve; });
    const connectionClosed = new Promise<void>(resolve => { closed = resolve; });
    const origin = await endpoint(async (request, response) => {
      for await (const chunk of request) void chunk;
      response.once('close', closed);
      response.writeHead(200, { 'Content-Encoding': 'deflate' });
      response.write(Buffer.from([0x78]), responding);
    });
    const signal = new AbortController();
    const sdk = new KompressrClient({apiKey: 'fixture', apiBaseUrl: origin});
    const result = sdk.uploadBytes(new Uint8Array(), 'photo.png', {signal: signal.signal});
    await responseStarted;
    signal.abort();
    await expect(result).rejects.toMatchObject({code: 'REQUEST_CANCELLED', mayHaveSucceeded: true});
    await connectionClosed;
  });

  it('preserves uncertainty when the upload socket closes before headers', async () => {
    let calls = 0;
    const origin = await endpoint(async request => {
      for await (const chunk of request) { void chunk; }
      calls++;
      request.socket.destroy();
    });
    const sdk = new KompressrClient({apiKey: 'fixture', apiBaseUrl: origin});
    await expect(sdk.uploadBytes(new Uint8Array([1]), 'photo.png')).rejects.toMatchObject({
      code: 'NETWORK_ERROR', mayHaveSucceeded: true,
    });
    expect(calls).toBe(1);
  });

  it('reports a known failed connection before a write is sent', async () => {
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture address');
    await new Promise<void>(resolve => server.close(() => resolve()));
    const sdk = new KompressrClient({apiKey: 'fixture', apiBaseUrl: 'http://127.0.0.1:' + address.port});
    await expect(sdk.uploadBytes(new Uint8Array([1]), 'p.png')).rejects.toMatchObject({
      code: 'NETWORK_ERROR', mayHaveSucceeded: false, message: expect.stringContaining('connect/ECONNREFUSED'),
    });
    await expect(sdk.deleteAsset(42)).rejects.toMatchObject({
      code: 'NETWORK_ERROR', assetId: 42, mayHaveSucceeded: false,
    });
  });

  it('respects a 30-day Retry-After within the read deadline', async () => {
    const fetch = vi.fn<Fetch>().mockImplementation(() => Promise.resolve(json({}, 503, {'Retry-After': '2592000'})));
    await expect(client(fetch, { maxReadRetries: 2 }).getUploadStatus(42, {timeoutMs: 80})).rejects.toMatchObject({
      code: 'REQUEST_TIMEOUT', status: 503, retryAfterMs: 2592000000,
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('writes exactly the inferred, native or explicit media type and rejects invalid overrides locally', async () => {
    const types: string[] = [];
    const origin = await endpoint(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      expect(Number(request.headers['content-length'])).toBe(Buffer.concat(chunks).length);
      const wire = new Request('http://example.test', {method: 'POST',
        headers: {'Content-Type': request.headers['content-type']!}, body: Buffer.concat(chunks)});
      types.push(((await wire.formData()).get('file') as File).type);
      response.end(JSON.stringify({ success: true, data: accepted }));
    });
    const sdk = new KompressrClient({apiKey: 'fixture', apiBaseUrl: origin});
    const bytes = new Uint8Array([7]);
    await sdk.uploadBytes(bytes, 'product.PNG');
    await sdk.uploadBytes(bytes, 'unknown.svg');
    await sdk.uploadBlob(new Blob([bytes], {type: 'image/jpeg'}), 'product.png');
    await sdk.uploadBytes(bytes, 'product.png', {contentType: 'Application/Octet-Stream'});
    for (const supplied of ['image/png; profile=ab', 'image/*', 'image/png\n']) {
      await expect(sdk.uploadBytes(bytes, 'x', {contentType: supplied})).rejects.toMatchObject({code: 'INVALID_ARGUMENT'});
    }
    expect(types).toEqual(['image/png', 'application/octet-stream', 'image/jpeg', 'application/octet-stream']);
  });

  it.each([
    [{passthrough: true}, {passthrough: true, asset_type: 'image', status: 'processed'}],
    [{passthrough: true}, {passthrough: true, asset_type: 'file', status: 'processing'}],
    [{passthrough: false}, {passthrough: true, asset_type: 'file', status: 'processed'}],
    [{visibility: 'private'}, {visibility: 'public'}],
    [{visibility: 'public'}, {visibility: 'private', cdn_url: undefined}],
  ] as const)('preserves recovery on contradictory receipts', async (options, change) => {
    const fetch = vi.fn<Fetch>().mockResolvedValue(envelope({...accepted, ...change}));
    await expect(client(fetch).uploadBytes(new Uint8Array(), 'empty', options)).rejects.toMatchObject({
      code: 'INVALID_RESPONSE', assetId: 42, mayHaveSucceeded: true,
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('checks an in-flight receipt against the original request options', async () => {
    let respond!: (response: Response) => void;
    const reply = new Promise<Response>(resolve => { respond = resolve; });
    const fetch = vi.fn<Fetch>().mockReturnValue(reply);
    const options: { visibility: 'private' | 'public'; passthrough: boolean } = {visibility: 'private', passthrough: true};
    const pending = client(fetch).uploadBytes(new Uint8Array(), 'photo.png', options);
    expect(new URL(String(fetch.mock.calls[0][0])).searchParams.get('passthrough')).toBe('true');
    expect((fetch.mock.calls[0][1]!.body as FormData).get('visibility')).toBe('private');
    options.visibility = 'public';
    options.passthrough = false;
    respond(envelope({
      ...accepted, cdn_url: undefined, visibility: 'private', status: 'processed', asset_type: 'file', passthrough: true,
    }));
    await expect(pending).resolves.toMatchObject({id: 42, visibility: 'private', passthrough: true});
  });
});
