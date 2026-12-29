'use strict';

// Read-only migration evidence. This is not a claim, lease transfer, or send permit.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LIMITS = Object.freeze({files: 10000, fileBytes: 16 * 1024 * 1024, totalBytes: 64 * 1024 * 1024});
const NAME = /^[a-f0-9-]{36}\.json$/;
const fail = code => { throw Object.assign(new Error(code), {statusCode: 409}); };
const stamp = s => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':');

function names(dir) {
  const entries = [];
  let directory;
  try {
    directory = fs.opendirSync(dir);
    let entry;
    while ((entry = directory.readSync()) !== null) {
      // Never silently omit malformed names or an in-flight temporary generation.
      if (!NAME.test(entry.name)) fail('CAMPAIGN_EXPORT_UNSETTLED_DIRECTORY');
      if (entries.length === LIMITS.files) fail('CAMPAIGN_EXPORT_LIMIT');
      entries.push(entry.name);
    }
    return entries.sort();
  } catch (error) {
    if (error.statusCode === 409) throw error;
    fail('CAMPAIGN_EXPORT_UNREADABLE');
  } finally {
    if (directory) directory.closeSync();
  }
}

function exportCampaigns(dir) {
  const first = names(dir), generations = [], campaigns = [];
  let bytes = 0;
  for (const name of first) {
    const file = path.join(dir, name);
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const before = fs.fstatSync(fd);
      if (!before.isFile()) fail('CAMPAIGN_EXPORT_INVALID_FILE');
      bytes += before.size;
      if (before.size > LIMITS.fileBytes || bytes > LIMITS.totalBytes) fail('CAMPAIGN_EXPORT_LIMIT');
      const buffer = Buffer.alloc(before.size + 1);
      let length = 0, read;
      while (length < buffer.length && (read = fs.readSync(fd, buffer, length, buffer.length - length, null)) > 0) length += read;
      if (length !== before.size || stamp(before) !== stamp(fs.fstatSync(fd))) fail('CAMPAIGN_EXPORT_CHANGED');
      let c;
      try { c = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(buffer.subarray(0, length))); }
      catch { fail('CAMPAIGN_EXPORT_INVALID_JSON'); }
      if (!c || Array.isArray(c) || c.id !== name.slice(0, -5) || typeof c.status !== 'string' ||
          !c.filters || Array.isArray(c.filters) || typeof c.filters !== 'object' || !Array.isArray(c.results)) {
        fail('CAMPAIGN_EXPORT_INVALID_CAMPAIGN');
      }
      const {leaseToken, ...record} = c;
      campaigns.push(record);
      generations.push([file, stamp(before)]);
    } catch (error) {
      if (error.statusCode === 409) throw error;
      fail('CAMPAIGN_EXPORT_UNREADABLE');
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  if (JSON.stringify(names(dir)) !== JSON.stringify(first)) fail('CAMPAIGN_EXPORT_CHANGED');
  for (const [file, generation] of generations) {
    let current;
    try { current = fs.lstatSync(file); } catch { fail('CAMPAIGN_EXPORT_CHANGED'); }
    if (!current.isFile() || stamp(current) !== generation) fail('CAMPAIGN_EXPORT_CHANGED');
  }
  return {
    version: 1,
    schema: 'simply-dwell-campaign-export-v1',
    exportedAt: new Date().toISOString(),
    completeExport: true,
    globallyAtomic: false,
    consistency: 'stable-file-generations',
    authorizesSend: false,
    redactedFields: ['leaseToken'],
    campaignCount: campaigns.length,
    resultCount: campaigns.reduce((n, c) => n + c.results.length, 0),
    contentSha256: crypto.createHash('sha256').update(JSON.stringify(campaigns)).digest('hex'),
    campaigns,
  };
}

module.exports = {exportCampaigns, LIMITS};
