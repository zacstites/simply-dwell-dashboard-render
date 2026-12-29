const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const {once} = require('node:events');
const {createStore, createHandler, customerCampaign} = require('../campaigns');
const {exportCampaigns, LIMITS} = require('../campaign-export');

const filters = {zip: '03210', minPrice: 200000, maxPrice: 800000, minDays: 10, maxDays: 90, maxLeads: 2};
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'campaign-export-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return {dir, store: createStore(dir)};
}
const bytes = dir => Object.fromEntries(fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name)).toString('base64')]));

test('complete export preserves every status, hidden evidence and cancellation without changing files or transferring leases', t => {
  const {dir, store} = fixture(t);
  const statuses = ['queued', 'running', 'blocked', 'cancelled', 'completed'];
  const hidden = {address: 'Synthetic unverified discovery', status: 'held', agentEmail: 'fixture@example.test'};
  for (const [i, status] of statuses.entries()) {
    let c = store.create({...filters, zip: String(3210 + i).padStart(5, '0')});
    if (status !== 'queued') c = store.claim(c.id);
    if (status !== 'queued' && status !== 'running') store.update(c.id, {leaseToken: c.leaseToken, status: status === 'cancelled' ? 'running' : status, summary: 'Synthetic audit', results: [hidden]});
    if (status === 'cancelled') store.cancel(c.id);
  }
  const before = bytes(dir), exported = exportCampaigns(dir);
  assert.equal(exported.campaignCount, 5);
  assert.equal(exported.resultCount, 3);
  assert.deepEqual(exported.campaigns.map(c => c.status).sort(), statuses.sort());
  assert.equal(exported.completeExport, true);
  assert.equal(exported.globallyAtomic, false);
  assert.equal(exported.authorizesSend, false);
  assert.equal(exported.contentSha256, crypto.createHash('sha256').update(JSON.stringify(exported.campaigns)).digest('hex'));
  assert.ok(exported.campaigns.every(c => !Object.hasOwn(c, 'leaseToken')));
  assert.ok(exported.campaigns.find(c => c.status === 'running').leaseUntil);
  assert.equal(exported.campaigns.find(c => c.status === 'cancelled').leaseUntil, undefined);
  const blocked = exported.campaigns.find(c => c.status === 'blocked');
  assert.deepEqual(blocked.results[0].agentEmail, hidden.agentEmail);
  assert.deepEqual(customerCampaign(blocked).results, []);
  assert.deepEqual(bytes(dir), before);
  assert.equal(exportCampaigns(dir).contentSha256, exported.contentSha256);
});

test('authenticated HTTP export is all-or-error and does not grant browser or mutation access', async t => {
  const {dir, store} = fixture(t);
  store.create(filters);
  const handler = createHandler({dir, token: 'synthetic-worker-token', sendJson: (res, status, payload) => {
    res.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store'});
    res.end(JSON.stringify(payload));
  }});
  const server = http.createServer((req, res) => handler(req, res, new URL(req.url, 'http://localhost'), req.url.startsWith('/api/campaign-worker/')).catch(error => {
    res.writeHead(error.statusCode || 500, {'content-type': 'application/json'});
    res.end(JSON.stringify({error: error.message}));
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/campaign-worker/export';
  const headers = {Authorization: 'Bearer synthetic-worker-token'};
  for (const authorization of [undefined, 'Bearer wrong', 'Basic dGVzdDp0ZXN0']) {
    assert.equal((await fetch(url, {headers: authorization ? {Authorization: authorization} : {}})).status, 401);
  }
  const before = bytes(dir), response = await fetch(url, {headers});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal((await response.json()).campaignCount, 1);
  assert.equal((await fetch(url + '?status=queued', {headers})).status, 400);
  assert.equal((await fetch(url, {method: 'POST', headers})).status, 404);
  assert.equal((await fetch(url.replace('/campaign-worker/', '/campaigns/'), {headers})).status, 404);
  fs.writeFileSync(path.join(dir, 'ffffffff-ffff-ffff-ffff-ffffffffffff.json'), '{bad');
  const failed = await fetch(url, {headers});
  assert.equal(failed.status, 409);
  assert.deepEqual(await failed.json(), {error: 'CAMPAIGN_EXPORT_INVALID_JSON'});
  fs.unlinkSync(path.join(dir, 'ffffffff-ffff-ffff-ffff-ffffffffffff.json'));
  assert.deepEqual(bytes(dir), before);
});

test('empty directory is explicit complete empty; unexpected files, symlinks and oversized files fail closed', t => {
  const {dir, store} = fixture(t);
  assert.equal(exportCampaigns(dir).campaignCount, 0);
  const c = store.create(filters), file = path.join(dir, c.id + '.json');
  fs.writeFileSync(path.join(dir, 'writing.tmp'), 'incomplete');
  assert.throws(() => exportCampaigns(dir), /UNSETTLED_DIRECTORY/);
  fs.unlinkSync(path.join(dir, 'writing.tmp'));
  const outside = dir + '.outside';
  fs.renameSync(file, outside);
  fs.symlinkSync(outside, file);
  assert.throws(() => exportCampaigns(dir), /EXPORT_UNREADABLE/);
  fs.unlinkSync(file);
  fs.renameSync(outside, file);
  fs.truncateSync(file, LIMITS.fileBytes + 1);
  assert.throws(() => exportCampaigns(dir), /EXPORT_LIMIT/);
});

test('concurrent generation replacement is rejected instead of certifying mixed history', t => {
  const {dir, store} = fixture(t);
  const c = store.create(filters), file = path.join(dir, c.id + '.json');
  const originalRead = fs.readSync;
  let replaced = false;
  fs.readSync = function(...args) {
    const result = originalRead.apply(this, args);
    if (!replaced) {
      replaced = true;
      fs.writeFileSync(file + '.tmp', JSON.stringify({...c, status: 'cancelled'}));
      fs.renameSync(file + '.tmp', file);
    }
    return result;
  };
  try { assert.throws(() => exportCampaigns(dir), /EXPORT_CHANGED/); }
  finally { fs.readSync = originalRead; }
  assert.equal(exportCampaigns(dir).campaigns[0].status, 'cancelled');
});
