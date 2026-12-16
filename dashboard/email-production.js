"use strict";
const policy = require("./production-policy.json");
const lower = value => String(value || "").trim().toLowerCase();
const BOT_LABELS = {cortona:"Backlog / Cortona", "lead-generation":"Daily MLS Email", campaigns:"ZIP Campaign", unknown:"Unknown"};
// Explicit transport journal identity only: never infer a bot from address, subject or campaign text.
function botAttribution(journal) {
 const aliases={cortona:"cortona", "simply-dwell-cortona":"cortona", "lead-generation":"lead-generation", "simply-dwell-lead-generation":"lead-generation", campaigns:"campaigns", "simply-dwell-campaigns":"campaigns"};
 const recorded=String(journal.sourceBot || "").trim();
 const botId=Object.hasOwn(aliases,recorded) ? aliases[recorded] : "unknown";
 return {botId,bot:BOT_LABELS[botId],botProvenance:botId === "unknown" ? null : {sourceBot:recorded,source:"transport-journal"}};
}
const internal = address => /@(stagewithdwell\.com|steadypace\.ai)$/.test(address);
// Only independently verified, post-cutover journal evidence can enter the email view.
// No interaction CSV, legacy collector event, queued attempt, or unknown result proves a send.
function journalEvent(journal, key, now = Date.now()) {
 const message = journal.message || {};
 const to = (journal.to || []).map(lower);
 const actual = (message.toRecipients || []).map(row => lower(row.emailAddress?.address));
 const sentAt = message.sentDateTime;
 const sentMs = Date.parse(sentAt);
 if (journal.deliveryPolicy !== policy.id || journal.state !== "sent-items-verified" ||
     !message.id || !Number.isFinite(sentMs) || sentMs < Date.parse(policy.firstDirectSendAt) ||
     sentMs < Date.parse(policy.routingEffectiveAt) || sentMs > now ||
     to.length !== 1 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to[0]) || internal(to[0]) ||
     actual.length !== 1 || actual[0] !== to[0] ||
     (message.ccRecipients || []).length || (message.bccRecipients || []).length ||
     lower(message.from?.emailAddress?.address) !== lower(policy.sender)) return null;
 return {eventType:"sent",eventAt:sentAt,sentAt,segment:"real",deliveryPolicy:policy.id,
   ...botAttribution(journal),campaign:journal.campaign || "not recorded",
   propertyAddress:journal.address || "",agentName:message.toRecipients[0].emailAddress.name || "",
   source:"verified Sent Items",evidence:key,messageId:message.id,to,
   verification:{state:journal.state,sentAt,from:lower(message.from.emailAddress.address),to:actual,cc:[],bcc:[]}};
}
function verifiedEvents(snapshot, now = Date.now()) {
 const seen = new Set();
 return (Array.isArray(snapshot?.events) ? snapshot.events : []).filter(event => {
  const v=event.verification || {};
  const journal={deliveryPolicy:event.deliveryPolicy,state:v.state,to:event.to,
   message:{id:event.messageId,sentDateTime:v.sentAt,from:{emailAddress:{address:v.from}},
   toRecipients:(v.to || []).map(address=>({emailAddress:{address}})),ccRecipients:v.cc,bccRecipients:v.bcc}};
  if(event.eventType !== "sent" || event.segment !== "real" || event.sentAt !== v.sentAt || event.eventAt !== v.sentAt || !journalEvent(journal,event.evidence,now) || seen.has(event.messageId)) return false;
  seen.add(event.messageId);return true;
 });
}
function auditedReplies(events, now, audit) {
 if (!audit || Date.parse(audit.checkedAt) > now || !Number.isFinite(Date.parse(audit.checkedAt)) ||
     !Number.isFinite(Date.parse(audit.cohortThrough))) return null;
 const cohort=events.filter(e=>Date.parse(e.sentAt)<=Date.parse(audit.cohortThrough));
 const digest=require('node:crypto').createHash('sha256').update(cohort.map(e=>e.messageId).sort().join('\n')).digest('hex');
 const contacts=new Set(cohort.flatMap(e=>e.to));
 const fields=['sentCount','contactedProspects','confirmedReplies','repliedProspects','interestedReplies','interestedProspects'];
 if(fields.some(k=>!Number.isSafeInteger(audit[k]) || audit[k]<0) ||
    digest!==audit.cohortSha256 || cohort.length!==audit.sentCount || contacts.size!==audit.contactedProspects ||
    audit.contactedProspects===0 || audit.repliedProspects>audit.contactedProspects ||
    audit.confirmedReplies<audit.repliedProspects || audit.interestedReplies>audit.confirmedReplies ||
    audit.interestedProspects>audit.repliedProspects || audit.interestedProspects>audit.interestedReplies) return null;
 return {...audit,replyRate:audit.repliedProspects/audit.contactedProspects};
}
function buildProductionTelemetry(snapshot, now = Date.now(), audit = require('./reply-audit.json')) {
 const events=verifiedEvents(snapshot,now).map(event=>({...event,...botAttribution({sourceBot:event.botProvenance?.source === "transport-journal" ? event.botProvenance.sourceBot : ""})})).sort((a,b)=>b.eventAt.localeCompare(a.eventAt));
 const replies=auditedReplies(events,now,audit);
 return {generatedAt:new Date(now).toISOString(),mode:"production-only",policy,replyAudit:replies,
  coverage:{sends:snapshot ? "verified-journal-snapshot" : "unavailable",replies:replies ? "historical-mailbox-audit" : "unavailable",opens:"unavailable",notes:["Only verified direct-to-listing-agent production deliveries are shown. Historical tests and uncertain sends remain private; no resend is authorized by this view.",replies ? "Reply metrics are a dated historical audit, not live tracking. Recipient opens are unavailable." : "Replies and recipient opens require independent evidence."]},
  metrics:{sent:events.length,queued:0,failures:0,confirmedReplies:replies?.confirmedReplies ?? 0,interestedReplies:replies?.interestedReplies ?? null,interestedProspects:replies?.interestedProspects ?? null,repliedProspects:replies?.repliedProspects ?? null,replyCohortProspects:replies?.contactedProspects ?? null,replyAuditAt:replies?.checkedAt ?? null,replyRate:replies?.replyRate ?? null,interestedReplyRate:replies ? replies.interestedProspects/replies.contactedProspects : null,medianTimeToReplyHours:null,opens:0},
  byBot:Object.entries(BOT_LABELS).map(([botId,bot])=>({botId,bot,sent:events.filter(event=>event.botId===botId).length})),
  engagement:{replied:replies?.repliedProspects ?? 0,noRecordedReply:replies ? replies.contactedProspects-replies.repliedProspects : 0,unit:"prospects",available:!!replies},events:events.slice(0,200)};
}
module.exports={BOT_LABELS,botAttribution,policy,journalEvent,verifiedEvents,auditedReplies,buildProductionTelemetry};
