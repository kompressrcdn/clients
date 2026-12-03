import { afterEach, expect, it, vi } from 'vitest';
import { createServer as httpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { access, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KompressrClient as SDK } from '@kompressr/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { KompressrClient } from '../client.js';
import { createServer } from '../server.js';
import * as downloads from '../download.js';

const tracked = vi.hoisted(() => ({ directories: [] as string[] }));
vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return { ...real, mkdtemp: async (...args: Parameters<typeof real.mkdtemp>) => {
    const result = await real.mkdtemp(...args);
    if (typeof result === 'string') tracked.directories.push(result);
    return result;
  } };
});
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await Promise.all(cleanups.splice(0).map(fn => fn())); tracked.directories.length = 0; });
function deferred<T = void>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve }; }
async function endpoint(handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>) {
  const server = httpServer((request, response) => { Promise.resolve(handler(request, response)).catch(() => { response.destroy(); }); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No address');
  return `http://127.0.0.1:${address.port}`;
}
async function connected(origin: string) {
  const adapter = new KompressrClient(origin, 'fixture');
  const server = createServer(adapter), client = new Client({ name: 'review-test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(a); await client.connect(b);
  cleanups.push(() => client.close(), () => server.close()); return { adapter, client };
}
const accepted = { id: 42, status: 'pending' as const, visibility: 'public' as const, deletion_status: 'active' as const, original_name: 'fixture.png', original_size: 3, asset_type: 'image' };

it.each(['cancel', 'disconnect'])('does not upload after MCP %s during a pending remote download and cleans temporary files', async mode => {
  vi.stubEnv('KOMPRESSR_REMOTE_ALLOWED_HOSTS', '127.0.0.1');
  const began = deferred(), finished = deferred(); let sourceResponse!: ServerResponse; let uploads = 0;
  const source = await endpoint((_request, response) => { sourceResponse = response; response.write('partial-'); began.resolve(); });
  const api = await endpoint(async (request, response) => { for await (const chunk of request) { void chunk; } uploads++; response.end(JSON.stringify({ success: true, data: { ...accepted, asset_id: 42, id: undefined } })); });
  const { adapter, client } = await connected(api); const real = adapter.uploadFromUrl.bind(adapter);
  vi.spyOn(adapter, 'uploadFromUrl').mockImplementation(async (...args) => { try { return await real(...args); } finally { finished.resolve(); } });
  const controller = new AbortController();
  const call = client.callTool({ name: 'upload_asset', arguments: { file_url: `${source}/fixture.png` } }, undefined, { signal: controller.signal }).then(value => ({ value }), error => ({ error }));
  await began.promise;
  if (mode === 'cancel') controller.abort(); else await client.close();
  expect(await call).toHaveProperty('error'); sourceResponse.end('complete'); await finished.promise;
  expect(uploads).toBe(0);
  expect(tracked.directories.length).toBeGreaterThan(0);
  for (const directory of tracked.directories) await expect(access(directory)).rejects.toThrow();
});

it('checks cancellation at the completed-download handoff even if a source helper finishes after cancellation', async () => {
  const gate = deferred<{ path: string; cleanup: () => Promise<void> }>(), began = deferred(), finished = deferred();
  const cleanup = vi.fn().mockResolvedValue(undefined);
  vi.spyOn(downloads, 'downloadForUpload').mockImplementation(async () => { began.resolve(); return gate.promise; });
  const upload = vi.spyOn(SDK.prototype, 'uploadFile').mockResolvedValue(accepted);
  const { adapter, client } = await connected('https://kompressr.com'); const real = adapter.uploadFromUrl.bind(adapter);
  vi.spyOn(adapter, 'uploadFromUrl').mockImplementation(async (...args) => { try { return await real(...args); } finally { finished.resolve(); } });
  const controller = new AbortController();
  const call = client.callTool({ name: 'upload_asset', arguments: { file_url: 'https://source.example/fixture.png' } }, undefined, { signal: controller.signal }).catch(error => error);
  await began.promise; controller.abort(); await call;
  gate.resolve({ path: '/fixture/finished.png', cleanup }); await finished.promise;
  expect(upload).not.toHaveBeenCalled(); expect(cleanup).toHaveBeenCalledTimes(1);
});

it('displays a missing/blank upload filename without inventing server metadata', async () => {
  const { adapter, client } = await connected('https://kompressr.com');
  const { original_name: _name, ...fields } = accepted;
  vi.spyOn(adapter, 'listAssets').mockResolvedValue({ success: true, data: [{ ...fields, id: 42, status: 'processed', kompressd_size: 2, savings_percent: 33, can_generate_private_url: false }], page: 1, limit: 20, total: 1 });
  const response = await client.callTool({ name: 'list_assets', arguments: {} });
  expect(response.isError).toBeUndefined(); expect(JSON.stringify(response.content)).toContain('Unnamed file');
  expect((response.structuredContent?.data as Array<{ original_name?: string }>)[0].original_name).toBeUndefined();
});


it.each(['local', 'remote'])('MCP cancellation reaches an already-dispatched %s upload and preserves ambiguity', async kind => {
  vi.stubEnv('KOMPRESSR_REMOTE_ALLOWED_HOSTS', '127.0.0.1');
  const began = deferred(), finished = deferred(); let uploads = 0; let failure: unknown;
  const api = await endpoint(async (request, _response) => { for await (const chunk of request) { void chunk; } uploads++; began.resolve(); });
  const source = await endpoint((_request, response) => { response.end('fixture'); });
  const directory = await mkdtemp(join(tmpdir(), 'mcp-upload-fixture-')); const path = join(directory, 'fixture.png'); await writeFile(path, 'fixture');
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const { adapter, client } = await connected(api);
  const method = kind === 'local' ? 'uploadFile' : 'uploadFromUrl'; const real = adapter[method].bind(adapter);
  vi.spyOn(adapter, method).mockImplementation(async (...args) => {
    try { return await real(...args); } catch (error) { failure = error; throw error; } finally { finished.resolve(); }
  });
  const controller = new AbortController();
  const call = client.callTool({ name: 'upload_asset', arguments: kind === 'local' ? { file_path: path } : { file_url: `${source}/fixture.png` } }, undefined, { signal: controller.signal }).catch(error => error);
  await began.promise; controller.abort(); await call; await finished.promise;
  expect(uploads).toBe(1); expect(failure).toMatchObject({ code: 'REQUEST_CANCELLED', mayHaveSucceeded: true });
  for (const candidate of tracked.directories.filter(value => value.includes('kompressr-download-'))) await expect(access(candidate)).rejects.toThrow();
});

it.each([true, false, undefined])('confirms requested passthrough mode through MCP: %s', async ack => {
  const directory = await mkdtemp(join(tmpdir(), 'raw-mcp-')); cleanups.push(() => rm(directory, {recursive:true,force:true}));
  const path = join(directory, 'empty'); await writeFile(path, ''); let calls = 0;
  const api = await endpoint(async (request, response) => {
    calls++; expect(request.url).toBe('/api/upload?passthrough=true');
    for await (const chunk of request) { void chunk; }
    response.end(JSON.stringify({success:true,data:{...accepted,id:undefined,asset_id:42,status:'processed',asset_type:'file',passthrough:ack,cdn_url:'https://cdn.example/files/raw.bin'}}));
  });
  const {client} = await connected(api);
  const result = await client.callTool({name:'upload_asset',arguments:{file_path:path,passthrough:true}});
  expect(Boolean(result.isError)).toBe(ack !== true); expect(JSON.stringify(result)).toContain('42'); expect(calls).toBe(1);
});


it.each([403,409,500])('MCP retains partial upload recovery on HTTP %s', async status => {
  const directory=await mkdtemp(join(tmpdir(),'raw-mcp-error-'));cleanups.push(()=>rm(directory,{recursive:true,force:true}));
  const path=join(directory,'empty');await writeFile(path,'');let calls=0;
  const api=await endpoint(async(request,response)=>{
    calls++;for await(const chunk of request){void chunk;}
    response.writeHead(status,{'Content-Type':'application/json'});
    response.end(JSON.stringify({success:false,code:'PASSTHROUGH_NOT_READY',error:'Check status.',data:{asset_id:42}}));
  });
  const {client}=await connected(api);
  const result=await client.callTool({name:'upload_asset',arguments:{file_path:path,passthrough:true}});
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({ assetId: 42, mayHaveSucceeded: true });
  expect(calls).toBe(1);
});

it('signs the primary of AVIF-only and WebP uploads and forwards explicit choices', async () => {
  const bodies: unknown[] = [];
  const api = await endpoint(async (request, response) => {
    const id = request.url === '/api/upload/42/private-url' ? 42 : 43;
    const primary = id === 42 ? 'avif' : 'webp';
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    bodies.push(body);
    const variant = body.variant ?? primary;
    if (id === 42 && variant !== primary) { response.writeHead(409); response.end('{}'); return; }
    response.end(JSON.stringify({ success: true, data: { asset_id: id, variant,
      private_url: 'https://cdn.example/private.' + variant, expires_at: '2026-10-13T12:00:00Z', expires_in: 3600 } }));
  });
  const { client } = await connected(api);
  const sign = async (asset_id: number, variant?: 'webp' | 'avif' | 'original') =>
    (await client.callTool({ name: 'generate_private_url', arguments: { asset_id, variant } })).structuredContent;
  expect(await sign(42)).toMatchObject({ variant: 'avif' });
  expect(await sign(43)).toMatchObject({ variant: 'webp' });
  expect(await sign(43, 'avif')).toMatchObject({ variant: 'avif' });
  expect(await sign(43, 'webp')).toMatchObject({ variant: 'webp' });
  expect(await sign(43, 'original')).toMatchObject({ variant: 'original' });
  expect(bodies).toEqual([{ expires_in: 3600 }, { expires_in: 3600 },
    { expires_in: 3600, variant: 'avif' }, { expires_in: 3600, variant: 'webp' }, { expires_in: 3600, variant: 'original' }]);
});

it('accepts sizing fields and exposes a retained original before optimization is ready', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-original-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.png');
  await writeFile(path, 'fixture');
  const originalUrl = 'https://cdn.example/o/source';
  const api = await endpoint(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const form = await new Request('http://fixture', {
      method: 'POST', headers: { 'Content-Type': request.headers['content-type']! }, body: Buffer.concat(chunks),
    }).formData();
    expect([...form.keys()]).toEqual(['output_format', 'max_width', 'max_height', 'file']);
    expect(form.get('output_format')).toBe('both');
    expect(form.get('max_width')).toBe('640');
    expect(form.get('max_height')).toBe('480');
    response.end(JSON.stringify({ success: true, data: {
      ...accepted, id: undefined, asset_id: 42, status: 'processing', original_available: true, original_url: originalUrl,
    } }));
  });
  const { client } = await connected(api);
  const result = await client.callTool({ name: 'upload_asset', arguments: {
    file_path: path, output_format: 'both', max_width: 640, max_height: 480,
  } });
  expect(result.structuredContent).toMatchObject({ ready: false, original_available: true, original_url: originalUrl });
  expect(JSON.stringify(result.content)).toContain('Original download URL');
});
