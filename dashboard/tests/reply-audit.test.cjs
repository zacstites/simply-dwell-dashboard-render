const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {journalEvent,buildProductionTelemetry}=require('../email-production');
const now=Date.parse('2026-12-16T16:00:00Z');
const events=['one','two','three'].map((id,i)=>journalEvent({deliveryPolicy:'simply-dwell-production-v1',state:'sent-items-verified',to:[`agent${i%2}@example.com`],message:{id,sentDateTime:'2026-12-15T15:00:00Z',from:{emailAddress:{address:'support@stagewithdwell.com'}},toRecipients:[{emailAddress:{address:`agent${i%2}@example.com`}}]}},id,now));
const audit={checkedAt:'2026-12-16T15:00:00Z',cohortThrough:'2026-12-16T14:00:00Z',sentCount:3,contactedProspects:2,confirmedReplies:2,repliedProspects:1,interestedReplies:1,interestedProspects:1,cohortSha256:crypto.createHash('sha256').update(events.map(e=>e.messageId).sort().join('\n')).digest('hex')};
test('reply rate counts distinct respondents not reply messages or sends',()=>{const t=buildProductionTelemetry({events},now,audit);assert.equal(t.metrics.replyRate,.5);assert.equal(t.metrics.interestedReplyRate,.5);assert.equal(t.metrics.confirmedReplies,2);assert.equal(t.metrics.interestedReplies,1);assert.deepEqual(t.engagement,{replied:1,noRecordedReply:1,unit:'prospects',available:true});});
test('missing, changed or future audit cannot claim zero or an audited rate',()=>{for(const a of [null,{...audit,cohortSha256:'wrong'},{...audit,checkedAt:'2027-01-01T00:00:00Z'},{...audit,repliedProspects:3}]){const t=buildProductionTelemetry({events},now,a);assert.equal(t.metrics.replyRate,null);assert.equal(t.coverage.replies,'unavailable');}});
test('new sends do not silently change the historical reply-rate denominator',()=>{const later={...events[0],messageId:'later',sentAt:'2026-12-16T15:30:00Z',eventAt:'2026-12-16T15:30:00Z',verification:{...events[0].verification,sentAt:'2026-12-16T15:30:00Z'}};const t=buildProductionTelemetry({events:[...events,later]},now,audit);assert.equal(t.metrics.sent,4);assert.equal(t.metrics.replyRate,.5);assert.equal(t.metrics.replyCohortProspects,2);});

test('declines never contribute to interested reply rate',()=>{const t=buildProductionTelemetry({events},now,{...audit,confirmedReplies:4,repliedProspects:2,interestedReplies:1,interestedProspects:1});assert.equal(t.metrics.replyRate,1);assert.equal(t.metrics.interestedReplyRate,.5);});
