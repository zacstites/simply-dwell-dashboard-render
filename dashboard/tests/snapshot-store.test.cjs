const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const datasets = require('../datasets');
const {createSnapshotStore} = require('../snapshot-store');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
function fixture(tag='first') {
  const raw = {};
  for (const d of Object.values(datasets)) raw[d.file] = Buffer.from('\uFEFF'+d.requiredHeaders.join(',')+'\r\n'+d.requiredHeaders.map((_,i)=>i===0?'"'+tag+', multiline\nvalue"':'synthetic').join(',')+'\r\n'+d.requiredHeaders.map(()=> 'second-record').join(',')+'\r\n');
  raw['email-production.json'] = Buffer.from(JSON.stringify({events:[{id:tag},{id:'second'}]})+'\n');
  raw['run-state/hourly.current.json'] = Buffer.from('{ "synthetic": true }\n');
  return {raw, payload:{files:Object.fromEntries(Object.entries(raw).map(([n,b])=>[n,b.toString('base64')])),expected:Object.fromEntries(Object.entries(raw).map(([n,b])=>[n,sha(b)]))}};
}
async function start(dir, extra={}) {
  const child = spawn(process.execPath,['server.js'],{cwd:path.join(__dirname,'..'),env:{...process.env, PORT:'0', NODE_ENV:'production', DASHBOARD_USERNAME:'test',DASHBOARD_PASSWORD:'reader', SNAPSHOT_PUBLISH_TOKEN:'writer-test-token', SNAPSHOT_STORAGE_DIR:path.join(dir,'store'),DATA_DIR:path.join(dir,'seed'), RUN_STATE_DIR:path.join(dir,'seed','run-state'), PRESTAGE_STORAGE_DIR:path.join(dir,'prestage'), ...extra},stdio:['ignore','pipe','pipe']});
  let errors=''; child.stderr.on('data',b=>errors+=b);
  // PORT=0 actual bound port is reported by the server.
  const address = await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>{child.kill();reject(new Error('Server startup timed out '+errors));},10000);
    child.stdout.on('data',b=>{const m=String(b).match(/listening on (\d+)/);if(m){clearTimeout(timeout);resolve('http://127.0.0.1:'+m[1]);}});
    child.once('exit',code=>{clearTimeout(timeout);reject(new Error('Server exited '+code+' '+errors));});
  });
  return {address, stop:async()=>{const done=once(child,'exit');child.kill();await done;}};
}
test('HTTP publication: authorization, exact bytes, invalid requests preserve current, restart and retention',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'snapshot-http-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let server=await start(dir);t.after(()=>server?.stop());
  const basic='Basic '+Buffer.from('test:reader').toString('base64');
  const bearer='Bearer writer-test-token';
  const request=(payload,auth=bearer, options={})=>fetch(server.address+'/api/admin/snapshot',{method:'POST',headers:{'content-type':'application/json',...(auth?{authorization:auth}:{}),...options.headers},body:typeof payload==='string'?payload:JSON.stringify(payload)});
  const first=fixture();
  for(const auth of [null,'Bearer wrong',basic]) assert.equal((await request(first.payload,auth)).status,401);
  assert.equal((await fetch(server.address+'/api/admin/snapshot',{headers:{authorization:bearer}})).status,405);
  assert.equal((await fetch(server.address+'/api/snapshot-hashes')).status,401);
  let response=await request(first.payload);assert.equal(response.status,200);const result=await response.json();assert.equal(result.status,'verified_live');
  assert.equal(Object.keys(result.files).length,6);
  for (const [name,bytes] of Object.entries(first.raw)) {
    assert.deepEqual(fs.readFileSync(path.join(dir,'store','current',name)),bytes);
    assert.equal(result.files[name].sha256,sha(bytes));
    assert.equal(result.files[name].rows,name.startsWith('run-state/')?1:2);
    assert.equal(fs.statSync(path.join(dir,'store','current',name)).mode & 0o777,0o600);
  }
  assert.equal(fs.statSync(path.join(dir,'store')).mode & 0o777,0o700);
  const original=fs.readlinkSync(path.join(dir,'store','current'));
  const invalid=[];
  for (const name of ['../escape.json','run-state/../escape.json','run-state/nested/x.json','/tmp/x.json','email-telemetry-events.json']) { const p=structuredClone(first.payload);p.files[name]='e30=';p.expected[name]=sha('{}');invalid.push(p); }
  let p=structuredClone(first.payload);p.expected['agents.csv']='0'.repeat(64);invalid.push(p);
  p=structuredClone(first.payload);delete p.files['agents.csv'];invalid.push(p);
  p=structuredClone(first.payload);delete p.expected['agents.csv'];invalid.push(p);
  for (const [name,bytes] of [['agents.csv',Buffer.from('bad,headers\n1,2\n')],['email-production.json',Buffer.from('{bad')],['run-state/hourly.current.json',Buffer.from('[]')]]) {p=structuredClone(first.payload);p.files[name]=bytes.toString('base64');p.expected[name]=sha(bytes);invalid.push(p);}
  p=structuredClone(first.payload);p.files['agents.csv']='?bad';invalid.push(p);
  invalid.push('{malformed');
  for(const bad of invalid) {assert.equal((await request(bad)).status,400);assert.equal(fs.readlinkSync(path.join(dir,'store','current')),original);}
  assert.equal((await request(first.payload,bearer,{headers:{'content-type':'text/plain'}})).status,415);
  // Exercise actual byte limit, not just Content-Length preflight (fetch streams chunked).
  t.diagnostic('before oversized HTTP request');
  const tooLarge=await fetch(server.address+'/api/admin/snapshot',{method:'POST',headers:{authorization:bearer,'content-type':'application/json'},duplex:'half',body:(async function*(){for(let i=0;i<65;i++)yield Buffer.alloc(1024*1024,32);})()});
  assert.equal(tooLarge.status,413);assert.equal(fs.readlinkSync(path.join(dir,'store','current')),original);
  t.diagnostic('oversized request rejected');
  const hashes=await (await fetch(server.address+'/api/snapshot-hashes',{headers:{authorization:basic}})).json();
  const allHashes=await (await fetch(server.address+'/api/snapshot-hashes?includeRunState=true',{headers:{authorization:basic}})).json();
  assert.equal(Object.keys(allHashes.files).length,6);
  for(const [name,digest] of Object.entries(first.payload.expected)) assert.equal(allHashes.files[name].sha256,digest);
  assert.equal(Object.keys(hashes.files).length,5);assert.equal(hashes.files['agents.csv'].sha256,first.payload.expected['agents.csv']);
  t.diagnostic('before restart');
  await server.stop();server=null;server=await start(dir);
  assert.equal(fs.readlinkSync(path.join(dir,'store','current')),original);
  assert.deepEqual(await (await fetch(server.address+'/api/downloads/email-production.json',{headers:{authorization:basic}})).text(),first.raw['email-production.json'].toString());
  for (let i=0;i<4;i++) assert.equal((await request(fixture('version-'+i).payload)).status,200);
  assert.equal(fs.readdirSync(path.join(dir,'store','generations')).length,3);
  assert.equal(fs.readFileSync(path.join(dir,'store','current','agents.csv')).equals(fixture('version-3').raw['agents.csv']),true);
});
test('bootstrap copies all bytes once, rejects invalid complete seed, and missing token never writes',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'snapshot-seed-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const seed=fixture('seed');fs.mkdirSync(path.join(dir,'seed','run-state'),{recursive:true});
  for(const [name,bytes] of Object.entries(seed.raw))fs.writeFileSync(path.join(dir,'seed',name),bytes);
  const config={directory:path.join(dir,'store'),bootstrapDataDir:path.join(dir,'seed'),bootstrapRunStateDir:path.join(dir,'seed','run-state'),datasets};
  const store=createSnapshotStore(config);const original=fs.readlinkSync(store.current);
  fs.writeFileSync(path.join(dir,'seed','agents.csv'),'invalid');createSnapshotStore(config);assert.equal(fs.readlinkSync(store.current),original);
  assert.throws(()=>createSnapshotStore({...config,directory:path.join(dir,'invalid-store')}),/CSV headers/);
  const server=await start(dir,{SNAPSHOT_PUBLISH_TOKEN:''});t.after(()=>server.stop());
  assert.equal((await fetch(server.address+'/api/admin/snapshot',{method:'POST',headers:{authorization:'Bearer writer-test-token','content-type':'application/json'},body:JSON.stringify(seed.payload)})).status,401);
  assert.equal(fs.readlinkSync(store.current),original);
});

test('large full snapshot and persistence failure: no metadata-only success or partial activation', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'snapshot-disk-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const store=createSnapshotStore({directory:dir,datasets});
  const large=fixture();
  const bytes=Buffer.from(JSON.stringify({events:[{id:'large-synthetic',notes:'x'.repeat(9*1024*1024)}]}));
  large.payload.files['email-production.json']=bytes.toString('base64');
  large.payload.expected['email-production.json']=sha(bytes);
  const result=store.publish(large.payload);
  assert.equal(result.files['email-production.json'].sha256,sha(bytes));
  assert.deepEqual(fs.readFileSync(path.join(store.current,'email-production.json')),bytes);
  const original=fs.readlinkSync(store.current);
  const write=fs.writeFileSync;
  try {
    fs.writeFileSync=()=>{throw new Error('Injected disk full');};
    assert.throws(()=>store.publish(fixture('next').payload),/Injected disk full/);
  } finally {fs.writeFileSync=write;}
  assert.equal(fs.readlinkSync(store.current),original);
  assert.equal(fs.readdirSync(path.join(dir,'generations')).length,1);
});
