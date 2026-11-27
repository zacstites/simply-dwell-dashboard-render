'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { TextDecoder } = require('node:util');
const { parse } = require('csv-parse/sync');
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 10000;
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), {statusCode}); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const runName = name => /^run-state\/[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.json$/.test(name);
function syncDir(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function privateDir(directory) {
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  if (!fs.lstatSync(directory).isDirectory()) throw new Error('Snapshot directory must not be a symlink');
  fs.chmodSync(directory, 0o700);
}
function createSnapshotStore({directory, bootstrapDataDir, bootstrapRunStateDir, datasets}) {
  directory = path.resolve(directory);
  const current = path.join(directory, 'current');
  const generations = path.join(directory, 'generations');
  const csvHeaders = Object.fromEntries(Object.values(datasets).map(d => [d.file, d.requiredHeaders]));
  const required = [...Object.keys(csvHeaders), 'email-production.json'];
  privateDir(directory);
  privateDir(generations);
  function describe(name, bytes) {
    let text;
    try { text = new TextDecoder('utf-8', {fatal:true}).decode(bytes); }
    catch { fail(`Invalid UTF-8: ${name}`); }
    let rows;
    try {
      if (name.endsWith('.csv')) {
        // Match dashboard's permissive historical CSV reader, but never rewrite bytes.
        const records = parse(text, {bom:true, skip_empty_lines:true, relax_quotes:true, relax_column_count:true});
        const headers = records[0] || [];
        if (!headers.length || new Set(headers).size !== headers.length || headers.some(h => !h.trim()) || csvHeaders[name].some(h => !headers.includes(h))) fail(`Invalid CSV headers: ${name}`);
        rows = records.length - 1;
      } else {
        const value = JSON.parse(text);
        if (!object(value)) fail(`Expected JSON object: ${name}`);
        if (name === 'email-production.json' && !Array.isArray(value.events)) fail('email-production.json requires an events array');
        rows = name === 'email-production.json' ? value.events.length : 1;
      }
    } catch (error) {
      if (error.statusCode) throw error;
      fail(`Invalid data: ${name}`);
    }
    return {sha256:sha(bytes), rows};
  }
  function publish(payload) {
    if (!object(payload) || Object.keys(payload).some(k => !['files','expected'].includes(k)) || !object(payload.files) || !object(payload.expected)) fail('Expected files and expected objects');
    const names = Object.keys(payload.files);
    if (names.length > MAX_FILES || required.some(n => !Object.hasOwn(payload.files,n))) fail('Missing required files or too many files');
    if (Object.keys(payload.expected).length !== names.length || Object.keys(payload.expected).some(n => !Object.hasOwn(payload.files,n))) fail('Expected hashes must match files exactly');
    const buffers = new Map();
    const metadata = {};
    let total = 0;
    for (const name of names) {
      if (!required.includes(name) && !runName(name)) fail('File path is not allowed');
      const encoded = payload.files[name];
      if (typeof encoded !== 'string' || encoded.length % 4) fail(`Invalid base64: ${name}`);
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.toString('base64') !== encoded) fail(`Noncanonical base64: ${name}`);
      total += bytes.length;
      if (total > MAX_BODY_BYTES) fail('Snapshot too large',413);
      if (typeof payload.expected[name] !== 'string' || !/^[a-f0-9]{64}$/.test(payload.expected[name]) || sha(bytes) !== payload.expected[name]) fail(`Digest mismatch: ${name}`);
      metadata[name] = describe(name, bytes);
      buffers.set(name, bytes);
    }
    const id = crypto.randomUUID();
    const generation = path.join(generations, id);
    const link = path.join(directory, `.current-${id}`);
    let activated = false;
    try {
      privateDir(generation);
      privateDir(path.join(generation, 'run-state'));
      for (const [name, bytes] of buffers) {
        const fd = fs.openSync(path.join(generation, name), 'wx', 0o600);
        try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
      // Verify actual disk bytes before making any generation live.
      for (const name of names) {
        if (sha(fs.readFileSync(path.join(generation, name))) !== metadata[name].sha256) throw new Error('Persisted digest mismatch');
      }
      syncDir(path.join(generation, 'run-state'));
      syncDir(generation);
      syncDir(generations);
      fs.symlinkSync(path.join('generations',id), link, 'dir');
      fs.renameSync(link, current);
      activated = true;
      syncDir(directory);
      // Synchronous publication + verification cannot interleave with another HTTP upload.
      const live = {};
      for (const name of names) {
        live[name] = describe(name, fs.readFileSync(path.join(current, name)));
        if (live[name].sha256 !== metadata[name].sha256) throw new Error('Live digest mismatch');
      }
      // Keep current plus two previous generations. Cleanup is best-effort and
      // can never invalidate a successfully verified publication.
      try {
        const old = fs.readdirSync(generations, {withFileTypes:true})
          .filter(e => e.isDirectory() && /^[a-f0-9-]{36}$/.test(e.name) && e.name !== id)
          .map(e => ({name:e.name, time:fs.statSync(path.join(generations,e.name)).mtimeMs}))
          .sort((a,b) => b.time-a.time);
        for (const entry of old.slice(2)) fs.rmSync(path.join(generations,entry.name), {recursive:true});
      } catch { /* Retry old-generation cleanup on the next publication. */ }
      return {status:'verified_live', files:live};
    } finally {
      if (fs.existsSync(link)) fs.unlinkSync(link);
      if (!activated) fs.rmSync(generation, {recursive:true, force:true});
    }
  }
  let existing;
  try { existing = fs.lstatSync(current); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (existing) {
    if (!existing.isSymbolicLink() || !/^generations\/[a-f0-9-]{36}$/.test(fs.readlinkSync(current))) throw new Error('Invalid current snapshot link');
    for (const name of required) describe(name, fs.readFileSync(path.join(current,name)));
  } else if (bootstrapDataDir && required.every(n => fs.existsSync(path.join(bootstrapDataDir,n)))) {
    const files = {}, expected = {};
    const entries = required.map(n => [n,path.join(bootstrapDataDir,n)]);
    if (bootstrapRunStateDir && fs.existsSync(bootstrapRunStateDir)) {
      for (const entry of fs.readdirSync(bootstrapRunStateDir,{withFileTypes:true})) {
        if (entry.isFile() && runName(`run-state/${entry.name}`)) entries.push([`run-state/${entry.name}`,path.join(bootstrapRunStateDir,entry.name)]);
      }
    }
    for (const [name,file] of entries) { const bytes=fs.readFileSync(file); files[name]=bytes.toString('base64'); expected[name]=sha(bytes); }
    publish({files,expected});
  }
  return {current, publish};
}
async function handleUpload(req, store, token) {
  const header = req.headers.authorization || '';
  // Fixed-size digests keep comparisons timing safe even for different token lengths.
  if (!token || !header.startsWith('Bearer ') || !crypto.timingSafeEqual(Buffer.from(sha(header.slice(7))), Buffer.from(sha(token)))) fail('Snapshot bearer authentication required',401);
  if (req.method !== 'POST') fail('Method not allowed',405);
  if (!store) fail('Snapshot storage is not configured',503);
  if ((req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') fail('Expected application/json',415);
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) fail('Request too large',413);
  const chunks=[];
  let size=0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size+=chunk.length;
    if (size>MAX_BODY_BYTES) { req.resume(); fail('Request too large',413); }
    chunks.push(chunk);
  }
  let payload;
  try { payload=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))); }
  catch { fail('Malformed JSON'); }
  return store.publish(payload);
}
module.exports = {createSnapshotStore, handleUpload, MAX_BODY_BYTES};
