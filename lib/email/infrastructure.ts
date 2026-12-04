import { randomUUID } from "crypto";
import { notify } from "@/lib/platform/notifications";
import { hostname } from "os";
import { getDb } from "@/lib/db";
import { decryptSecret } from "@/lib/crypto";
import { sendEmail, type EmailAccount, type SendReceipt } from "@/lib/email/sender";
import { sendOAuthEmail } from "@/lib/email/oauth";
import { findTargetSuppression, isAddressSuppressed, addSuppression } from "@/lib/platform/suppression";
import { emitDomainEvent } from "@/lib/platform/events";
import { buildEmailContent, hasUnsubscribeTag, oneClickUnsubscribeUrl, unsubscribeUrl, type EmailDeliveryMode } from "@/lib/email/content";
import { classifyTrackingHit, type BotVerdict } from "@/lib/email/bot-detection";
import { isSmtpAuthFailure } from "@/lib/email/auth-failure";
import { markDisconnected } from "@/lib/email/connection";
import { moveWaitingContacts } from "@/lib/email/failover";
import { jobAttachments } from "@/lib/conversations/store";
import { stepAttachmentContents } from "@/lib/outreach/attachments";
import { refreshForTarget } from "@/lib/conversations/rows";
import { recordGuardEvent } from "@/lib/email/guard-events";
import { domainOf } from "@/lib/email/dns";

export const WORKER_ID=`${hostname()}:${process.pid}:${randomUUID().slice(0,8)}`;

export type QueueEmailInput={workspaceId:string;emailAccountId:string;idempotencyKey:string;source?:string;targetId?:string;runId?:string;stepId?:string;variantId?:string;to:string;subject:string;body:string;deliveryMode?:EmailDeliveryMode;trackOpens?:boolean;trackClicks?:boolean;replyToMessageId?:string;
  /** Message-IDs of the emails before this one in its thread, oldest first. */
  references?:string[];headers?:Record<string,string>};
type Job={id:string;workspace_id:string;email_account_id:string;idempotency_key:string;source:string;target_id:string|null;run_id:string|null;step_id:string|null;recipient:string;subject:string;body_text:string;email_delivery_mode:EmailDeliveryMode;track_opens:number;track_clicks:number;reply_to_message_id:string|null;references_header:string|null;headers_json:string|null;unsubscribe_mode:string;status:string;attempt:number;max_attempts:number};
type Account=EmailAccount&{workspace_id:string;provider:string;oauth_connection_id:string|null;paused_at:string|null;paused_reason:string|null;disconnected_at:string|null;disconnect_reason:string|null};
type SentRow={id:string;email_account_id:string;recipient:string;message_id:string;target_id:string|null;accepted_at:string|null};

export function enqueueEmail(input:QueueEmailInput){
  const db=getDb();const existing=db.prepare("SELECT id,status FROM email_jobs WHERE workspace_id=? AND idempotency_key=?").get(input.workspaceId,input.idempotencyKey) as {id:string;status:string}|undefined;if(existing)return existing;
  const id=randomUUID();db.prepare(`INSERT INTO email_jobs(id,workspace_id,email_account_id,idempotency_key,source,target_id,run_id,step_id,variant_id,recipient,subject,body_text,email_delivery_mode,track_opens,track_clicks,reply_to_message_id,headers_json,unsubscribe_mode,references_header)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,input.workspaceId,input.emailAccountId,input.idempotencyKey,input.source??"campaign",input.targetId??null,input.runId??null,input.stepId??null,input.variantId??null,input.to.toLowerCase().trim(),input.subject,input.body,input.deliveryMode??"plain",input.trackOpens?1:0,input.trackClicks?1:0,input.replyToMessageId??null,input.headers?JSON.stringify(input.headers):null,
    // An email offers a way to opt out only when its author wrote {{unsubscribe}} into it.
    hasUnsubscribeTag(input.body)?"link":"none",input.references?.length?input.references.join(" "):null);
  return{id,status:"pending"};
}

export async function sendEmailDurably(input:QueueEmailInput):Promise<SendReceipt&{jobId:string,status:string}>{
  const queued=enqueueEmail(input);const previous=receiptForJob(queued.id);if(previous)return{...previous,jobId:queued.id,status:"sent"};
  const state=getDb().prepare("SELECT status,last_error FROM email_jobs WHERE id=?").get(queued.id) as {status:string;last_error:string|null};
  if(state.status==="uncertain")throw new Error(`Delivery is uncertain and was not retried automatically: ${state.last_error??queued.id}`);
  await dispatchEmailJob(queued.id,WORKER_ID);const receipt=receiptForJob(queued.id);if(!receipt){const final=getDb().prepare("SELECT status,last_error,email_account_id FROM email_jobs WHERE id=?").get(queued.id) as {status:string;last_error:string|null;email_account_id:string};
    // Still queued because its mailbox is held (the job is put back for fifteen minutes
    // each time it finds the mailbox paused, and is not looked at again until then). Say
    // so the way a hold is said, or a caller that asks again inside those fifteen minutes
    // takes it for a failed send and gives up on the contact.
    if(final.status==="pending"){const held=heldSenderError(final.email_account_id);if(held)throw held;}
    throw new Error(final.last_error??`Email job ${final.status}`);}return{...receipt,jobId:queued.id,status:"sent"};
}

function heldSenderError(emailAccountId:string):SenderPausedError|null{
  const state=getDb().prepare("SELECT paused_at,paused_reason,disconnected_at,disconnect_reason FROM email_accounts WHERE id=?").get(emailAccountId) as {paused_at:string|null;paused_reason:string|null;disconnected_at:string|null;disconnect_reason:string|null}|undefined;
  if(state?.disconnected_at)return new SenderDisconnectedError(state.disconnect_reason??"The mailbox cannot sign in to its mail server");
  if(state?.paused_at)return new SenderPausedError(state.paused_reason??"Sender is paused by the health policy");
  return null;
}

export async function dispatchEmailJob(jobId:string,owner=WORKER_ID){
  const db=getDb();recoverStaleEmailJobs();const leaseUntil=new Date(Date.now()+2*60_000).toISOString();
  const leased=db.prepare(`UPDATE email_jobs SET status='leased',lease_owner=?,lease_expires_at=?,updated_at=datetime('now')
    WHERE id=? AND status='pending' AND available_at<=datetime('now')`).run(owner,leaseUntil,jobId);if(!leased.changes)return;
  const job=db.prepare("SELECT * FROM email_jobs WHERE id=?").get(jobId) as Job;
  const account=db.prepare("SELECT * FROM email_accounts WHERE id=? AND workspace_id=?").get(job.email_account_id,job.workspace_id) as Account|undefined;
  try{
    if(!account)throw new SafeSendError("Sender account no longer exists");assertSenderHealthy(account);
    const suppression=job.target_id?findTargetSuppression(job.workspace_id,job.target_id):isAddressSuppressed(job.workspace_id,job.recipient);if(suppression)throw new RecipientSuppressedError(`Recipient is suppressed: ${suppression.reason}`);
    const domain=(account.from_email.split("@")[1]||"linki.local").replace(/[^a-z0-9.-]/gi,"");const messageId=`<${job.id}@${domain}>`;
    db.prepare("UPDATE email_jobs SET status='sending',attempt=attempt+1,updated_at=datetime('now') WHERE id=? AND lease_owner=?").run(job.id,owner);
    const headers=parseHeaders(job.headers_json);
    // 'link': the body has an {{unsubscribe}} tag, which becomes a link to this email's
    // unsubscribe page. An email that offers that also tells the mail client, which shows
    // its own unsubscribe control and POSTs to the same address (RFC 8058; https only.
    // Microsoft Graph forwards only x- headers, so a Graph mailbox sends without these).
    // 'header' is an email queued when the header went on every campaign email.
    const unsubscribe=job.unsubscribe_mode==="link"?unsubscribeUrl(job.id):null;
    if(job.unsubscribe_mode==="link"&&!unsubscribe)throw new SafeSendError("This email has an {{unsubscribe}} link, and the app has no public address to point it at. Set EMAIL_TRACKING_BASE_URL.");
    const oneClick=job.unsubscribe_mode==="link"||job.unsubscribe_mode==="header"?oneClickUnsubscribeUrl(job.id):null;
    if(oneClick){headers["List-Unsubscribe"]=`<${oneClick}>`;headers["List-Unsubscribe-Post"]="List-Unsubscribe=One-Click";}
    const content=buildEmailContent(job.body_text,{mode:job.email_delivery_mode,jobId:job.id,trackOpens:job.track_opens===1,trackClicks:job.track_clicks===1,unsubscribe});
    // Files added to an answer in the inbox, plus whatever this job's step currently
    // attaches (read live from the step, not copied onto the job at enqueue time — see
    // lib/outreach/attachments.ts for why).
    const attachments=[...jobAttachments(db,job.id),...(job.step_id?stepAttachmentContents(db,job.step_id):[])];
    if(attachments.length&&(account.provider==="gmail"||account.provider==="microsoft"))throw new SafeSendError("A mailbox that signs in with Google or Microsoft cannot send files yet. Remove the files, or send from a mailbox connected by SMTP.");
    const receipt=account.provider==="gmail"||account.provider==="microsoft"?await sendOAuthEmail({connectionId:String(account.oauth_connection_id),fromName:account.from_name,to:job.recipient,subject:job.subject,body:content.text,html:content.html,messageId,headers:{...headers,...(job.reply_to_message_id?{"In-Reply-To":job.reply_to_message_id}:{}),...(job.references_header?{References:job.references_header}:{})}}):await sendEmail({...account,password:decryptSecret(account.password)!},job.recipient,job.subject,content.text,{messageId,headers,html:content.html,inReplyTo:job.reply_to_message_id??undefined,references:job.references_header??undefined,...(attachments.length?{attachments}:{})});
    db.transaction(()=>{
      db.prepare(`INSERT OR IGNORE INTO sent_messages(id,workspace_id,job_id,email_account_id,target_id,run_id,recipient,subject,message_id,provider_message_id,provider,smtp_response)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(),job.workspace_id,job.id,job.email_account_id,job.target_id,job.run_id,job.recipient,job.subject,receipt.messageId||messageId,receipt.providerMessageId??null,account.provider,receipt.response??null);
      db.prepare("UPDATE email_jobs SET status='sent',lease_owner=NULL,lease_expires_at=NULL,last_error=NULL,updated_at=datetime('now') WHERE id=?").run(job.id);
    })();
    // If the contact is in a conversation, this is now its latest message (a follow-up to
    // someone who was away, or an answer the queue had to try twice).
    try{refreshForTarget(db,job.target_id);}catch{/* the email went; its place in the inbox is worked out again on the next message */}
    emitDomainEvent({workspaceId:job.workspace_id,type:"email.sent",entityType:"sent_message",entityId:job.id,payload:{job_id:job.id,to:job.recipient,subject:job.subject,email_account_id:job.email_account_id,message_id:receipt.messageId||messageId,provider:account.provider}});
  }catch(caught){
    // The mail server was reached and refused this mailbox's sign-in, so nothing was sent
    // and nothing will be until someone reconnects it. That is a state of the mailbox, not
    // a verdict on this message: it is recorded on the mailbox and handled as a pause from
    // here on (the attempt just counted is given back). Mailboxes that sign in through a
    // provider are not judged here.
    const refused=account&&account.provider!=="gmail"&&account.provider!=="microsoft"&&isSmtpAuthFailure(caught);
    if(refused){markDisconnected(account.id,`The mail server refused the sign-in used to send (${message(caught)}).`,db);db.prepare("UPDATE email_jobs SET attempt=MAX(attempt-1,0) WHERE id=?").run(job.id);}
    const error=refused?new SenderDisconnectedError("The mailbox cannot sign in to its mail server"):caught;
    const msg=message(error);const ambiguous=!(error instanceof SafeSendError)&&isAmbiguous(error);const current=db.prepare("SELECT attempt,max_attempts FROM email_jobs WHERE id=?").get(job.id) as {attempt:number;max_attempts:number};
    // A paused mailbox is a state of OURS, not a verdict on this message. Failing the job
    // here consumed the contact permanently for a condition that clears the moment the
    // mailbox resumes, so the job goes back on the queue instead. `attempt` is untouched:
    // assertSenderHealthy runs before the attempt counter, so a long pause cannot exhaust
    // the retry budget of a message that was never actually sent.
    if(error instanceof SenderPausedError)db.prepare("UPDATE email_jobs SET status='pending',last_error=?,available_at=datetime('now','+15 minutes'),lease_owner=NULL,lease_expires_at=NULL,updated_at=datetime('now') WHERE id=?").run(msg,job.id);
    else if(ambiguous)db.prepare("UPDATE email_jobs SET status='uncertain',last_error=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=datetime('now') WHERE id=?").run(msg,job.id);
    else if(current.attempt<current.max_attempts&&!(error instanceof SafeSendError))db.prepare("UPDATE email_jobs SET status='pending',last_error=?,available_at=datetime('now',?),lease_owner=NULL,lease_expires_at=NULL,updated_at=datetime('now') WHERE id=?").run(msg,`+${2**current.attempt} minutes`,job.id);
    else db.prepare("UPDATE email_jobs SET status='failed',last_error=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=datetime('now') WHERE id=?").run(msg,job.id);
    throw error;
  }
}

export async function processEmailJobs(limit=20){recoverStaleEmailJobs();const rows=getDb().prepare("SELECT id FROM email_jobs WHERE status='pending' AND available_at<=datetime('now') ORDER BY created_at LIMIT ?").all(limit) as Array<{id:string}>;let processed=0;for(const row of rows){try{await dispatchEmailJob(row.id);}catch{}processed++;}return processed;}
export function recoverStaleEmailJobs(){const db=getDb();db.prepare("UPDATE email_jobs SET status='pending',lease_owner=NULL,lease_expires_at=NULL,updated_at=datetime('now') WHERE status='leased' AND lease_expires_at<datetime('now')").run();db.prepare("UPDATE email_jobs SET status='uncertain',last_error=COALESCE(last_error,'Worker stopped during provider handoff; manual reconciliation required'),lease_owner=NULL,lease_expires_at=NULL,updated_at=datetime('now') WHERE status='sending' AND lease_expires_at<datetime('now')").run();}

export function acquireWorkerLease(name:string,owner=WORKER_ID,ttlSeconds=45){const db=getDb();const expires=new Date(Date.now()+ttlSeconds*1000).toISOString();return db.transaction(()=>{const current=db.prepare("SELECT owner_id,expires_at FROM worker_leases WHERE name=?").get(name) as {owner_id:string;expires_at:string}|undefined;if(current&&current.owner_id!==owner&&Date.parse(current.expires_at)>Date.now())return false;db.prepare(`INSERT INTO worker_leases(name,owner_id,expires_at,heartbeat_at) VALUES(?,?,?,datetime('now')) ON CONFLICT(name) DO UPDATE SET owner_id=excluded.owner_id,expires_at=excluded.expires_at,heartbeat_at=datetime('now')`).run(name,owner,expires);return true;})();}

/**
 * Engagement events (opens, clicks) are classified before they are stored, because a raw
 * pixel hit is not evidence that a human read anything — see lib/email/bot-detection.ts.
 *
 * The bot verdict also splits the dedupe key. `provider_event_id` gives first-hit-wins
 * semantics per message, and with a single key a security gateway's prefetch two seconds
 * after the send would claim that slot and silently discard the recipient's real open an
 * hour later. Bot hits and human hits are deduped independently, so each message can record
 * one of each and the human count survives the scanner.
 */
export function recordProviderEvent(input:{workspaceId:string;provider:string;providerEventId:string;eventType:"delivered"|"bounced"|"complained"|"deferred"|"opened"|"clicked"|"unsubscribed";recipient?:string;messageId?:string;providerMessageId?:string;occurredAt?:string;payload?:unknown;userAgent?:string|null;clientIp?:string|null}){
  const db=getDb();const sent=((input.providerMessageId?db.prepare("SELECT * FROM sent_messages WHERE workspace_id=? AND provider_message_id=? ORDER BY accepted_at DESC LIMIT 1").get(input.workspaceId,input.providerMessageId):undefined)||
    (input.messageId?db.prepare("SELECT * FROM sent_messages WHERE workspace_id=? AND message_id=? ORDER BY accepted_at DESC LIMIT 1").get(input.workspaceId,input.messageId):undefined)||
    (input.recipient?db.prepare("SELECT * FROM sent_messages WHERE workspace_id=? AND lower(recipient)=lower(?) ORDER BY accepted_at DESC LIMIT 1").get(input.workspaceId,input.recipient):undefined)) as SentRow|undefined;
  if(!sent)return{matched:false,duplicate:false};
  const occurredAt=input.occurredAt??new Date().toISOString();
  const engagement=input.eventType==="opened"||input.eventType==="clicked";
  const verdict:BotVerdict=engagement
    ?classifyTrackingHit({userAgent:input.userAgent,clientIp:input.clientIp,sentAt:sent.accepted_at,occurredAt})
    :{bot:false,reason:null,gapSeconds:null};
  const providerEventId=verdict.bot?`bot:${input.providerEventId}`:input.providerEventId;
  const id=randomUUID();try{db.prepare(`INSERT INTO sender_events(id,workspace_id,email_account_id,sent_message_id,provider,provider_event_id,event_type,recipient,message_id,payload_json,occurred_at,is_bot,bot_reason,user_agent)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,input.workspaceId,sent.email_account_id,sent.id,input.provider,providerEventId,input.eventType,input.recipient??sent.recipient,input.messageId??sent.message_id,JSON.stringify(input.payload??{}),occurredAt,verdict.bot?1:0,verdict.reason,engagement?(input.userAgent??null):null);}catch{return{matched:true,duplicate:true,bot:verdict.bot};}
  const field=input.eventType==="delivered"?"delivered_at":input.eventType==="bounced"?"bounced_at":input.eventType==="complained"?"complained_at":input.eventType==="deferred"?"deferred_at":null;
  if(field)db.prepare(`UPDATE sent_messages SET status=?,${field}=?,last_provider_event_at=? WHERE id=?`).run(input.eventType,occurredAt,new Date().toISOString(),sent.id);
  const recipient=String(input.recipient??sent.recipient);if(["bounced","complained","unsubscribed"].includes(input.eventType)){addSuppression({workspaceId:input.workspaceId,kind:"email",value:recipient,reason:input.eventType,source:input.provider,targetId:sent.target_id?String(sent.target_id):undefined});
    // Only a bounce says the address is bad. Someone who complains or opts out has a working address they do not want us in.
    if(input.eventType==="bounced"&&sent.target_id)db.prepare("UPDATE targets SET email_status='invalid' WHERE id=? AND workspace_id=?").run(sent.target_id,input.workspaceId);}
  const health=evaluateSenderHealth(String(sent.email_account_id));
  // The event is still emitted for a bot hit, carrying the verdict, so a webhook subscriber
  // can filter on `bot` rather than having to re-derive it from send timestamps.
  emitDomainEvent({workspaceId:input.workspaceId,type:`email.${input.eventType}`,entityType:"sent_message",entityId:String(sent.id),payload:{recipient,provider:input.provider,provider_event_id:providerEventId,...(engagement?{bot:verdict.bot,bot_reason:verdict.reason,seconds_after_send:verdict.gapSeconds}:{})}});
  return{matched:true,duplicate:false,bot:verdict.bot,health};
}

/**
 * Record a bounce we discovered ourselves by reading a DSN out of the mailbox over IMAP.
 *
 * This deployment sends over SMTP, so no provider ever calls `recordProviderEvent` — which
 * means every bounce-driven behaviour downstream (30-day bounce rate, auto-pause, the
 * do-not-send list) was reading a table nothing wrote. An IMAP-detected bounce is the same
 * fact as a webhook bounce and has to land in the same places, so it is recorded here rather
 * than only on the contact row: `targets.email_status` protects one contact in one workspace
 * and is lost the moment the list is re-imported, whereas the suppression entry survives.
 *
 * `sent_messages` is best-effort: the DSN may arrive for a send we cannot match (older than
 * our retention, or sent before tracking). The bounce is still recorded against the mailbox
 * that received it, because the sender-health maths cares about the account, not the message.
 */
export function recordInboundBounce(input:{workspaceId:string;emailAccountId:string;recipient:string;targetId?:string|null;companyId?:string|null;detail?:string;occurredAt?:string;dedupeKey:string}){
  const db=getDb();const recipient=input.recipient.trim().toLowerCase();const occurredAt=input.occurredAt??new Date().toISOString();
  const sent=db.prepare("SELECT id,message_id,target_id FROM sent_messages WHERE workspace_id=? AND email_account_id=? AND lower(recipient)=? ORDER BY accepted_at DESC LIMIT 1").get(input.workspaceId,input.emailAccountId,recipient) as {id:string;message_id:string;target_id:string|null}|undefined;
  // UNIQUE(provider,provider_event_id) makes a re-scan of the same DSN a no-op: the inbox
  // sweep re-reads the last 50 messages every pass, so without this every poll would inflate
  // the bounce count for one bounce and eventually auto-pause a healthy mailbox.
  let inserted=true;
  try{
    db.prepare(`INSERT INTO sender_events(id,workspace_id,email_account_id,sent_message_id,provider,provider_event_id,event_type,recipient,message_id,payload_json,occurred_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(),input.workspaceId,input.emailAccountId,sent?.id??null,"imap",input.dedupeKey,"bounced",recipient,sent?.message_id??null,JSON.stringify({detail:input.detail??"Bounce detected in mailbox (DSN)"}),occurredAt);
  }catch{inserted=false;}
  if(!inserted)return{recorded:false,duplicate:true,health:null};
  if(sent)db.prepare("UPDATE sent_messages SET status='bounced',bounced_at=?,last_provider_event_at=? WHERE id=?").run(occurredAt,new Date().toISOString(),sent.id);
  addSuppression({workspaceId:input.workspaceId,kind:"email",value:recipient,reason:input.detail??"Hard bounce (DSN received)",source:"bounce",targetId:input.targetId??sent?.target_id??undefined});
  const health=evaluateSenderHealth(input.emailAccountId);
  // Emitted exactly once per bounce. A contact-scoped event where we know the contact keeps
  // the shape existing webhook subscribers already receive; only an unmatched address (a
  // re-imported or deleted contact) falls back to the message/address scope.
  const targetId=input.targetId??sent?.target_id??null;
  emitDomainEvent({workspaceId:input.workspaceId,type:"email.bounced",
    entityType:targetId?"contact":"sent_message",entityId:targetId??sent?.id??recipient,
    payload:{email:recipient,recipient,provider:"imap",email_account_id:input.emailAccountId,company_id:input.companyId??null}});
  return{recorded:true,duplicate:false,health};
}

export interface SenderHealth{workspace_id:string;sent:number;bounces:number;complaints:number;bounce_rate:number;complaint_rate:number;bounce_threshold:number;complaint_threshold:number;min_health_sample:number;paused_at:string|null;paused_reason:string|null;
  /** Why the guard would pause this mailbox on these figures. Null when it would not. */
  trip:string|null}

/**
 * A mailbox's last 30 days against its guard. Reads only: it changes nothing, so a screen
 * can ask as often as it likes.
 */
export function readSenderHealth(emailAccountId:string,db=getDb()):SenderHealth|null{
  const policy=db.prepare("SELECT workspace_id,bounce_threshold,complaint_threshold,min_health_sample,paused_at,paused_reason FROM email_accounts WHERE id=?").get(emailAccountId) as {workspace_id:string;bounce_threshold:number;complaint_threshold:number;min_health_sample:number;paused_at:string|null;paused_reason:string|null}|undefined;if(!policy)return null;
  const sent=(db.prepare("SELECT COUNT(*) c FROM sent_messages WHERE email_account_id=? AND accepted_at>=datetime('now','-30 days')").get(emailAccountId) as {c:number}).c;const counts=db.prepare(`SELECT COUNT(CASE WHEN event_type='bounced' THEN 1 END) bounces,COUNT(CASE WHEN event_type='complained' THEN 1 END) complaints FROM sender_events WHERE email_account_id=? AND occurred_at>=datetime('now','-30 days')`).get(emailAccountId) as {bounces:number;complaints:number};const bounceRate=sent?counts.bounces/sent:0;const complaintRate=sent?counts.complaints/sent:0;let reason:string|null=null;if(sent>=policy.min_health_sample&&bounceRate>=policy.bounce_threshold)reason=`Auto-paused: 30-day bounce rate ${(bounceRate*100).toFixed(2)}% exceeds ${(policy.bounce_threshold*100).toFixed(2)}%`;if(sent>=policy.min_health_sample&&complaintRate>=policy.complaint_threshold)reason=`Auto-paused: 30-day complaint rate ${(complaintRate*100).toFixed(3)}% exceeds ${(policy.complaint_threshold*100).toFixed(3)}%`;
  return{...policy,sent,bounces:counts.bounces,complaints:counts.complaints,bounce_rate:bounceRate,complaint_rate:complaintRate,trip:reason};
}

/** A pause the guard made, as against one a person made. */
export function isAutoPause(reason:string|null|undefined){return Boolean(reason&&reason.startsWith("Auto-paused"));}

export function evaluateSenderHealth(emailAccountId:string){const db=getDb();const health=readSenderHealth(emailAccountId,db);if(!health)return null;const reason=health.trip;
  if(reason&&!health.paused_at){db.prepare("UPDATE email_accounts SET paused_at=datetime('now'),paused_reason=? WHERE id=?").run(reason,emailAccountId);
    // Off unless the workspace asked for it: contacts not emailed yet go to the campaign's other mailboxes.
    let failover={moved:0,waiting:0};try{failover=moveWaitingContacts(db,emailAccountId);}catch(error){console.warn("[mailbox] could not move a paused mailbox's waiting contacts:",message(error));}
    emitDomainEvent({workspaceId:health.workspace_id,type:"sender.auto_paused",entityType:"email_account",entityId:emailAccountId,payload:{reason,sent:health.sent,bounce_rate:health.bounce_rate,complaint_rate:health.complaint_rate,...(failover.moved?{contacts_moved:failover.moved}:{})}});
    const mailbox=(db.prepare("SELECT from_email FROM email_accounts WHERE id=?").get(emailAccountId) as {from_email:string}|undefined)?.from_email??"A mailbox";
    recordGuardEvent({workspaceId:health.workspace_id,kind:"auto_pause",tone:"bad",emailAccountId,domain:domainOf(mailbox),title:`${mailbox} auto-paused`,
      detail:`${reason.replace(/^Auto-paused: /,"").replace(/^30-day/,"Its 30-day")}. ${failover.moved?`${failover.moved} ${failover.moved===1?"contact":"contacts"} not emailed yet moved to the campaign's other mailboxes; `:""}${failover.waiting?`${failover.waiting} ${failover.waiting===1?"contact waits":"contacts wait"} for it to resume.`:failover.moved?"nobody is left waiting.":"Its contacts wait for it to resume."}`,
      data:{sent:health.sent,bounce_rate:health.bounce_rate,complaint_rate:health.complaint_rate,contacts_moved:failover.moved}},db);
    notify({workspaceId:health.workspace_id,kind:"mailbox.paused",tone:"bad",title:`${mailbox} was paused`,body:`${reason.replace(/^Auto-paused: /,"")}${failover.moved?`. ${failover.moved} ${failover.moved===1?"contact":"contacts"} not emailed yet moved to other mailboxes.`:""}`,link:"/mailboxes",dedupeKey:`mailbox-paused:${emailAccountId}:${new Date().toISOString().slice(0,10)}`});}return{sent:health.sent,bounces:health.bounces,complaints:health.complaints,bounce_rate:health.bounce_rate,complaint_rate:health.complaint_rate,paused:Boolean(reason||health.paused_at),reason:reason??health.paused_reason};}

function assertSenderHealthy(account:Account){if(account.disconnected_at)throw new SenderDisconnectedError(account.disconnect_reason??"The mailbox cannot sign in to its mail server");if(account.paused_at)throw new SenderPausedError(account.paused_reason??"Sender is paused by the health policy");}
function receiptForJob(id:string):SendReceipt|null{const row=getDb().prepare("SELECT message_id,provider_message_id,smtp_response FROM sent_messages WHERE job_id=?").get(id) as {message_id:string;provider_message_id:string|null;smtp_response:string|null}|undefined;return row?{messageId:row.message_id,providerMessageId:row.provider_message_id??undefined,response:row.smtp_response??undefined}:null;}
function parseHeaders(value:string|null):Record<string,string>{if(!value)return{};try{return JSON.parse(value);}catch{return{};}}
function isAmbiguous(error:unknown){const code=String((error as {code?:string})?.code??"");return ["ETIMEDOUT","ECONNRESET","EPIPE","ESOCKET"].includes(code)||/timeout|connection.*closed|socket/i.test(message(error));}
function message(error:unknown){return error instanceof Error?error.message:String(error);}
/**
 * A send that was refused on purpose, not one that failed. Never retried: retrying cannot
 * change the answer, and the caller must not treat it as a delivery failure either.
 */
export class SafeSendError extends Error{}
/** The mailbox is paused (manually or by the health policy). The RECIPIENT is fine — the
 *  campaign should hold this contact and send when the mailbox resumes, not burn them. */
export class SenderPausedError extends SafeSendError{}
/** The mailbox cannot sign in to its mail server. Held exactly like a pause, for the same
 *  reason: it says nothing about the recipient, and it clears when the mailbox reconnects. */
export class SenderDisconnectedError extends SenderPausedError{}
/** The recipient is on the do-not-send list. This contact is permanently out of this channel. */
export class RecipientSuppressedError extends SafeSendError{}
