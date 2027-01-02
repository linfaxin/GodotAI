import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { createStaticServer } from '../../apps/playground/scripts/serve.mjs';
import { buildPlaytestBrowserEntry, requirePlaytestDependency } from '../playtest-browser-build.mjs';
import { validateSite } from '../agent-kit/site.mjs';
import { atomic, check, directory, hash, inside, json } from './files.mjs';

const token = () => randomBytes(32).toString('hex');
const mime = {'.svg':'image/svg+xml','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css',
  '.wasm':'application/wasm','.html':'text/html; charset=utf-8','.json':'application/json'};
const send = (res,code,data) => res.writeHead(code,{'Content-Type':'application/json'}).end(JSON.stringify(data));
const fail = error => ({code:error.code ?? 'invalid',message:error.message,detail:error.detail});
const url = server => 'http://127.0.0.1:'+server.address().port;
const limits = 4 * 1024 ** 2;
async function receive(stream) {
  const parts=[];
  let size=0;
  for await (const part of stream.iterator({destroyOnReturn:false})) {
    size+=part.length;
    check(size <= limits,'request_too_large');
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString());
}
async function receiveArchive(project,req) {
  // Stream the SQLite file to a private staging path. Never expose unverified uploads.
  const file=path.join(project.home,'archives','.'+randomUUID());
  const fd=fs.openSync(file,'wx',0o600);
  let head=Buffer.alloc(0), notes, size=0;
  const digest=createHash('sha256');
  try {
    for await (let chunk of req) {
      if (!notes) {
        head=Buffer.concat([head,chunk]);
        if (head.length<4) continue;
        const n=head.readUInt32BE(0);
        check(n>0 && n<=limits,'invalid_notes');
        if (head.length<n+4) continue;
        notes=JSON.parse(head.subarray(4,4+n).toString());
        check(Array.isArray(notes),'invalid_notes');
        chunk=head.subarray(4+n);
      }
      size+=chunk.length;
      check(size<=320*1024**2,'archive_too_large');
      digest.update(chunk);
      fs.writeFileSync(fd,chunk);
    }
    check(size>=512 && notes,'incomplete_upload');
    fs.fsyncSync(fd);
    return await project.upload(file,notes,digest.digest('hex'));
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(file);
  }
}

export function locationFor(root, project) {
  const canonical=fs.realpathSync(project);
  const index=path.join(root,'projects',hash(canonical));
  const handoff=path.resolve(canonical,'..','studio.json');
  if (!fs.existsSync(index) && path.basename(canonical)==='project' && fs.existsSync(handoff)) {
    const info=json(handoff);
    check(/^[a-f0-9]{64}$/.test(info.projectId),'invalid_handoff');
    const existing=path.join(root,'projects',info.projectId);
    check(fs.existsSync(path.join(existing,'endpoint.json')) && json(path.join(existing,'endpoint.json')).historyId===info.historyId,
      'unknown_history','未找到对应的本机历史。可离线使用 Kit，或用 start --new-project 新建独立工程');
    return existing;
  }
  return index;
}
const validActor = name=>typeof name==='string' && /^[a-zA-Z0-9][\w-]{0,63}$/.test(name) && !['service','creator'].includes(name);
export function agentFile(home,actor) {
  check(validActor(actor),'invalid_agent');
  return path.join(home,'agents',actor+'.json');
}
export function requestAccess(home,actor) {
  const file=agentFile(home,actor);
  if (!fs.existsSync(file)) {
    try { fs.writeFileSync(file,JSON.stringify({actor,token:token(),allowed:false}),{flag:'wx',mode:0o600}); }
    catch(error) { if(error.code!=='EEXIST') throw error; }
  }
  return json(file);
}

export async function startServer({home,project,site,cli,port=0,demo,newProject,resume}) {
  const {StudioProject, creator}=await import('./project.mjs');
  const {manifest}=await validateSite(site);
  const kitId=hash(fs.readFileSync(path.join(site,'manifest.json')));
  check(manifest.runtime?.abi?.inputScript===1,'kit_mismatch');
  // The kit may have been damaged after packaging. Fail before creating a project or opening a port.
  for (const [name,asset] of Object.entries(manifest.payloads)) {
    const file=path.resolve(site,name);
    const stat=inside(site,file) && fs.lstatSync(file,{throwIfNoEntry:false});
    check(stat && stat.isFile() && stat.size===asset.bytes && fs.realpathSync(file)===file &&
      hash(fs.readFileSync(file))===asset.sha256,'invalid_asset','Kit 资源缺失或已变更 '+name);
  }
  check(!inside(project,home) && !inside(home,project),'invalid_state_directory');
  demo?.prepare(kitId);
  directory(home);
  check((fs.statSync(home).mode&0o077)===0 && fs.statSync(home).uid===process.getuid(),'insecure_state');
  const lock=new DatabaseSync(path.join(home,'lock.sqlite'));
  try { lock.exec('BEGIN EXCLUSIVE'); } catch { lock.close(); throw Object.assign(Error('工程已由其他进程打开'),{code:'busy'}); }
  const resources=[], connections=new Set(),players=new Map(),previews=[];
  const endpoint=path.join(home,'endpoint.json');
  const socketPath=path.join(home,'studio.sock');
  // Abstract namespace avoids truncation of long XDG paths on Linux. Authorization is always explicit.
  const socket=Buffer.byteLength(socketPath)>100?'\0godotai-'+hash(home):socketPath;
  const accessFile=path.join(home,'studio-access.json');
  let studio,closed=false;
  function close() {
    if (closed) return;
    closed=true;
    for (const connection of connections) connection.destroy();
    for (const server of resources) server.close();
    studio?.close();
    lock.close();
  }
  async function listen(server, ...args) {
    resources.push(server);
    server.on('connection',s=>{connections.add(s);s.once('close',()=>connections.delete(s));});
    server.listen(...args);
    await once(server,'listening');
  }
  try {
    const control={token:token(),instance:randomUUID()};
    const projectId=path.basename(home);
    // Check under the lock, before selecting a previous port or opening the ledger.
    if (newProject) check(!['endpoint.json','initial.json','project.sqlite','demo-release.json'].some(name=>fs.existsSync(path.join(home,name))),
      'history_exists','此路径已有本机历史，请换一个新目录创建工程。');
    const prior=fs.existsSync(endpoint)?json(endpoint):null;
    if (resume) {
      check(prior?.project===project && projectId===hash(project) && prior.projectId===projectId
        && Number.isInteger(prior.port) && prior.port>0 && prior.port<=65535
        && prior.origin==='http://127.0.0.1:'+prior.port, 'wrong_project','请使用原工程与原状态目录。');
      check(prior.historyId,'unknown_history','原工程缺少历史标识。');
    }
    const agentDir=directory(path.join(home,'agents'));
    const permissions=()=>fs.readdirSync(agentDir).filter(f=>f.endsWith('.json')).map(f=>{
      const {actor,allowed}=json(path.join(agentDir,f));
      return {actor,allowed};
    });
    function authorize(q) {
      const file=agentFile(home,q.targetActor);
      check(typeof q.allowed==='boolean' && typeof q.opId==='string' && q.opId,'invalid_permission');
      const agent=json(file);
      const past=studio.ledger.call(creator,{kind:'operation',opId:q.opId});
      if (past.outcome==='unknown') atomic(file,{...agent,allowed:q.allowed,token:token()});
      return studio.ledger.call(creator,q,{action:q});
    }
    const assets=new Map();
    for (const file of fs.readdirSync(path.join(import.meta.dirname,'ui'))) {
      if (Object.hasOwn(mime,path.extname(file))) assets.set('/'+file,fs.readFileSync(path.join(import.meta.dirname,'ui',file)));
    }
    assets.set('/capture.mjs',fs.readFileSync(new URL('capture.mjs',import.meta.url)));
    assets.set('/api.js',fs.readFileSync(new URL('api.js',import.meta.url)));
    assets.set('/runtime.js',await buildPlaytestBrowserEntry('studio'));
    assets.set('/playtest-archive.worker.js',await buildPlaytestBrowserEntry('playtest-archive.worker'));
    const sqlite=path.dirname(requirePlaytestDependency.resolve('@sqlite.org/sqlite-wasm'));
    assets.set('/playtest-sqlite.wasm',fs.readFileSync(path.join(sqlite,'sqlite3.wasm')));
    assets.set('/sqlite3-opfs-async-proxy.js',fs.readFileSync(path.join(sqlite,'sqlite3-opfs-async-proxy.js')));

    async function prepare(versionId) {
      if (players.has(versionId)) return players.get(versionId);
      const pending=(async()=>{
        const player=await studio.player(versionId);
        const origins=new Set([control.origin]);
        const proxy=http.createServer();
        await listen(proxy,0,'127.0.0.1');
        const preview=url(proxy);
        origins.add(preview);
        player.launch.previewBase=preview+'/';
        const handler=createStaticServer(site,{allowedOrigins:origins,isolation:true}).listeners('request')[0];
        proxy.on('request',(req,res)=>req.headers.host===proxy.address().address+':'+proxy.address().port
          && player.runtime.includes(req.url.split('?')[0]) ? handler(req,res) : res.writeHead(403).end());
        const base='/player/'+randomUUID()+'/';
        previews.push({base,...player});
        return {base:control.origin+base};
      })().catch(error=>{players.delete(versionId);throw error;});
      players.set(versionId,pending);
      return pending;
    }
    const web=http.createServer(async(req,res)=>{
      try {
        const {headers}=req;
        check(control.origin==='http://'+headers.host && (!headers.origin || headers.origin===control.origin),'forbidden');
        const name=new URL(req.url,control.origin).pathname;
        res.setHeader('Cache-Control','no-store');
        res.setHeader('Cross-Origin-Opener-Policy','same-origin');
        res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
        res.setHeader('Cross-Origin-Resource-Policy','same-origin');
        res.setHeader('X-Content-Type-Options','nosniff');
        res.setHeader('Content-Security-Policy',"frame-ancestors 'none'; object-src 'none'; base-uri 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:");
        if (req.method==='GET') {
          check(headers['sec-fetch-site']==='same-origin' || name==='/' && ['none',undefined].includes(headers['sec-fetch-site']),'forbidden');
          if (name==='/instance') return send(res,200,{instance:control.instance});
          const file=name==='/'?'/index.html':name;
          let bytes=assets.get(file);
          const view=previews.find(p=>name.startsWith(p.base));
          if (view) {
            const local=name.slice(view.base.length);
            check(['launch.json','project.json',view.pack.path].includes(local),'forbidden');
            bytes=local==='launch.json'?Buffer.from(JSON.stringify(view.launch)):
              await fs.promises.readFile(local==='project.json'?view.project:view.pack.file);
          }
          check(bytes,'not_found');
          res.writeHead(200,{'Content-Type':mime[path.extname(file)]??'application/octet-stream','Content-Length':bytes.length});
          return res.end(bytes);
        }
        check(req.method==='POST' && headers.origin===control.origin && headers['sec-fetch-site']==='same-origin','forbidden');
        if (headers['x-studio-session']!==control.token) return send(res,401,{code:'unauthorized'});
        if (name==='/archive') return send(res,200,await receiveArchive(studio,req));
        if (name==='/replay') {
          const bytes=await studio.replayFile(await receive(req));
          return res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':bytes.length}).end(bytes);
        }
        check(name==='/call','not_found');
        const q=await receive(req);
        switch (q.kind) {
          case 'capture': return send(res,200,studio.ledger.call({role:'service',actor:'service'},q));
          case 'player': return send(res,200,await prepare(q.versionId));
          case 'permissions': return send(res,200,{agents:permissions()});
          case 'authorize': return send(res,200,authorize(q));
          default: return send(res,200,await studio.call(creator,q));
        }
      } catch(error) { if (!res.headersSent) send(res,error.code==='forbidden'?403:400,fail(error)); }
    });
    await listen(web,prior?.port??port,'127.0.0.1');
    control.origin=url(web);
    studio=new StudioProject({home,site,project,projectId,cli,kitId,resumeId:resume ? prior.historyId : undefined});
    const ipc=net.createServer({allowHalfOpen:true},async connection=>{
      connection.on('error',()=>{});
      try {
        const {actor,credential,q,instance}=await receive(connection);
        function auth() {
          const file=agentFile(home,actor);
          const current=json(file);
          check(instance===control.instance && current.actor===actor && current.allowed && current.token===credential,'unauthorized','请在 Studio 授权后重试');
        }
        auth();
        const result=await studio.call({actor,role:'agent'},q,auth);
        auth();
        connection.end(JSON.stringify({result}));
      } catch(error) { connection.end(JSON.stringify({error:fail(error)})); }
    });
    if (socket===socketPath && fs.lstatSync(socket,{throwIfNoEntry:false})?.isSocket()) fs.unlinkSync(socket);
    await listen(ipc,socket);
    if (socket===socketPath) fs.chmodSync(socket,0o600);
    const info={projectId,port:web.address().port,origin:control.origin,instance:control.instance,
      historyId:studio.status().historyId,project,socket};
    atomic(accessFile,control);
    atomic(endpoint,info);
    demo?.bind(info,kitId);
    return {info,accessFile,close,studio};
  } catch(error) { close(); throw error; }
}
