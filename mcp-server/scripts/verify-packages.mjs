import { checkPackedFiles } from '../../scripts/public-content.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const fromRegistry = process.argv[2] === '--registry';
const sdk = fromRegistry ? null : resolve(process.argv[2] ?? fileURLToPath(new URL('../../sdk-js', import.meta.url)));
const directory = mkdtempSync(join(tmpdir(), 'kompressr-mcp-consumer-'));
const servers = [];
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const asset = {id:42,status:'processed',visibility:'public',deletion_status:'active',original_name:'fixture.png',original_size:3,asset_type:'image',kompressd_size:2,savings_percent:33,can_generate_private_url:false,cdn_url:'https://cdn.example/ready.webp'};
const state = {id:42,project_id:'660e8400-e29b-41d4-a716-446655440001',kind:1,source:'upload',processing_status:3,deletion_status:'deleting',storage_credited_mb:0};
async function endpoint(handler) {
  const server=createServer((request,response)=>{Promise.resolve(handler(request,response)).catch(()=>{response.writeHead(500);response.end('{}');});});
  servers.push(server);
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  return `http://127.0.0.1:${server.address().port}`;
}
try {
  const pack = cwd => {
    // npm 10 mixes lifecycle messages with --json stdout unless separated.
    execFileSync('npm', ['run', 'build'], { cwd, stdio: 'inherit' });
    return JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', directory], { cwd, encoding: 'utf8' }))[0];
  };
  const sdkPack = sdk ? pack(sdk) : null;
  const mcpPack = pack(root);
  const repositoryRoot=fileURLToPath(new URL('../../', import.meta.url));
  if (sdkPack) {
    assert.equal(sdkPack.name, '@kompressr/sdk');
    checkPackedFiles(sdkPack.files,sdk,repositoryRoot);
  }
  checkPackedFiles(mcpPack.files,root,repositoryRoot);
  for (const artifact of sdkPack ? [sdkPack,mcpPack] : [mcpPack]) {
    assert(artifact.files.some(x=>x.path==='LICENSE'));
    assert(!artifact.files.some(x=>/(?:^|\/)(?:__tests__|tests|node_modules|src)\//.test(x.path)));
  }
  const consumerManifest = { private: true, type: 'module', dependencies: { [mcpPack.name]: `file:./${mcpPack.filename}` } };
  if (sdkPack) {
    consumerManifest.dependencies[sdkPack.name] = `file:./${sdkPack.filename}`;
    consumerManifest.overrides = { [sdkPack.name]: `$${sdkPack.name}` };
  }
  writeFileSync(join(directory,'package.json'),JSON.stringify(consumerManifest));
  execFileSync('npm',['install','--ignore-scripts','--no-audit','--no-fund'],{cwd:directory,stdio:'pipe'});
  const expectedSDK = sdkPack ?? JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages['node_modules/@kompressr/sdk'];
  const installed = JSON.parse(readFileSync(join(directory, 'package-lock.json'), 'utf8')).packages;
  const installedSDK = installed['node_modules/@kompressr/sdk'];
  assert(!Object.hasOwn(installed, `node_modules/${mcpPack.name}/node_modules/@kompressr/sdk`),
    'The packed MCP server must use the verified SDK, without a nested SDK install.');
  assert.equal(installedSDK.integrity, expectedSDK.integrity);
  assert.equal(installedSDK.version, expectedSDK.version);
  assert.equal(installedSDK.version, sdkPack?.version ?? manifest.dependencies['@kompressr/sdk']);
  assert.equal(installedSDK.resolved, fromRegistry ? expectedSDK.resolved : 'file:' + sdkPack.filename);
  const installedMCP = installed['node_modules/' + mcpPack.name];
  assert.equal(installedMCP.version, mcpPack.version);
  assert.equal(installedMCP.integrity, mcpPack.integrity);
  assert.equal(installedMCP.resolved, 'file:' + mcpPack.filename);
  const recipeContent = readFileSync(new URL('../../skills/kompressr/references/mcp.md', import.meta.url), 'utf8');
  const sample = recipeContent.split('## Upload without optimization', 2)[1];
  const originalArgs = JSON.parse(sample.match(new RegExp('\x60\x60\x60json\\n([^\\n]+)'))[1]);
  let uploads=0,polls=0,deletion=0;
  const uploadOrigin=await endpoint(async(request,response)=>{
    assert.equal(request.headers.authorization,'Bearer fixture-artifact');
    const original = request.url === '/api/upload?passthrough=true';
    if (!original) assert.equal(request.url,'/api/upload');
    const chunks=[];for await(const chunk of request)chunks.push(chunk);
    const form=await new Request('http://fixture',{method:'POST',headers:{'Content-Type':request.headers['content-type']},body:Buffer.concat(chunks)}).formData();
    assert.deepEqual([...form.keys()], original ? ['visibility','file'] : ['visibility','kmp-quality','file']);
    uploads++;
    if (original) {
      assert.equal(form.get('visibility'), 'private');
      assert.equal(await form.get('file').text(), 'abc');
      response.end(JSON.stringify({success:true,data:{...asset,asset_id:43,id:undefined,asset_type:'file',
        passthrough:true,visibility:'private',cdn_url:undefined,private_url:'https://cdn.example/private',
        private_url_expires_at:new Date(Date.now()+60_000).toISOString()}}));
      return;
    }
    response.end(JSON.stringify({success:true,data:{...asset,asset_id:42,id:undefined,status:'pending',cdn_url:'https://cdn.example/initial.webp'}}));
  });
  const apiOrigin=await endpoint(async(request,response)=>{
    assert.equal(request.headers.authorization,'Bearer fixture-artifact');
    if(request.url==='/api/upload/42/status'){polls++;response.end(JSON.stringify({success:true,data:asset}));}
    else if(request.url==='/api/upload/44/private-url'&&request.method==='POST'){
      const chunks=[];for await(const chunk of request)chunks.push(chunk);
      const body=JSON.parse(Buffer.concat(chunks).toString());
      const variant=Object.hasOwn(body,'variant')?body.variant:'avif';
      assert(['avif','webp','original'].includes(variant));
      response.end(JSON.stringify({success:true,data:{asset_id:44,variant,private_url:'https://cdn.example/private?s=fixture',expires_at:'2030-01-01T00:00:00Z',expires_in:body.expires_in}}));
    }
    else if(request.url==='/api/assets/42'&&request.method==='DELETE'){deletion++;response.writeHead(202);response.end(JSON.stringify(state));}
    else if(request.url==='/api/assets/42')response.end(JSON.stringify({...state,deletion_status:'deleted',storage_credited_mb:1,storage_credited_bytes:8192}));
    else{response.writeHead(404);response.end('{}');}
  });
  const file=join(directory,'fixture.png');writeFileSync(file,'abc');
  const consumer=`
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
const client=new Client({name:'packed-consumer',version:'1.0.0'});
const transport=new StdioClientTransport({command:process.execPath,args:[${JSON.stringify(join(directory,'node_modules/@kompressr/mcp-server/dist/index.js'))}],env:{...process.env,KOMPRESSR_API_KEY:'fixture-artifact',KOMPRESSR_PROJECT_ID:'660e8400-e29b-41d4-a716-446655440001',KOMPRESSR_API_URL:${JSON.stringify(apiOrigin)},KOMPRESSR_UPLOAD_BASE_URL:${JSON.stringify(uploadOrigin)}},stderr:'pipe'});
let stderr='';transport.stderr?.on('data',chunk=>{stderr+=chunk;});
try{
 await client.connect(transport);assert.equal(client.getServerVersion().version,${JSON.stringify(manifest.version)});
 const{tools}=await client.listTools();assert.equal(tools.length,10);assert.equal(tools.find(x=>x.name==='delete_asset').annotations.destructiveHint,true);
 const accepted=await client.callTool({name:'upload_asset',arguments:{file_path:${JSON.stringify(file)},visibility:'public',quality:'1080p'}});
 assert.equal(accepted.isError,undefined,JSON.stringify(accepted));assert.equal(accepted.structuredContent.asset_id,42);assert.equal(accepted.structuredContent.ready,false);
 const original=await client.callTool({name:'upload_asset',arguments:{...${JSON.stringify(originalArgs)},file_path:${JSON.stringify(file)}}});
 assert.equal(original.isError,undefined);assert.equal(original.structuredContent.asset_id,43);
 assert.equal(original.structuredContent.visibility,'private');assert.equal(original.structuredContent.ready,true);
 const ready=await client.callTool({name:'wait_for_asset',arguments:{asset_id:42,timeout_ms:1000}});assert.equal(ready.structuredContent.cdn_url,'https://cdn.example/ready.webp');
 for(const variant of [undefined,'original','webp','avif']){
   const signed=await client.callTool({name:'generate_private_url',arguments:{asset_id:44,variant}});
   assert.equal(signed.structuredContent.variant,variant??'avif');
 }
 const deleted=await client.callTool({name:'delete_asset',arguments:{asset_id:42}});assert.equal(deleted.structuredContent.deletion_status,'deleting');
 const progress=await client.callTool({name:'get_asset_deletion_status',arguments:{asset_id:42}});assert.equal(progress.structuredContent.deletion_status,'deleted');
 assert.equal(progress.structuredContent.storage_credited_bytes,8192);
 assert(!stderr.includes('fixture-artifact'));
}finally{await client.close();}
`;
  const script=join(directory,'consumer.mjs');writeFileSync(script,consumer);
  const child=spawn(process.execPath,[script],{cwd:directory,stdio:['ignore','pipe','pipe']});
  let output='';child.stdout.on('data',chunk=>{output+=chunk;});child.stderr.on('data',chunk=>{output+=chunk;});
  const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
  assert.equal(code,0,output);assert.equal(uploads,2);assert.equal(polls,1);assert.equal(deletion,1);
  console.log('Packed SDK/MCP verified in an isolated npm consumer: stdio handshake, schemas, upload/readiness, private variants and permanent deletion/progress over separate HTTP origins.');
  console.log(`Verified ${fromRegistry ? 'registry' : 'local'} SDK ${installedSDK.version} integrity: ${installedSDK.integrity}`);
}finally{
  await Promise.all(servers.map(server=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);})));rmSync(directory,{recursive:true,force:true});
}
