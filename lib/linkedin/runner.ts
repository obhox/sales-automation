import { runnerDisabled } from "@/lib/system/runner-switch";
import { watchRunnerHealth } from "@/lib/system/health-watch";
import { anyAiConnected } from "@/lib/ai/providers";
import { getDb } from "@/lib/db";
import { randomUUID } from "crypto";
import { getSessionPage, saveSessionState, getSessionContext, markNeedsReauth } from "@/lib/linkedin/session";
import { AccountPausedError, ProxyUnavailableError, SessionExpiredError, gotoLinkedin } from "@/lib/linkedin/navigation";
import { PROXY_RETRY_MINUTES, holdForProxy, proxyHeldUntil } from "@/lib/linkedin/proxy-hold";
import { BROWSER_FAILURE_HOLD_MINUTES, browserFailureHeldUntil, holdForBrowserFailures } from "@/lib/linkedin/browser-failure-hold";
import { endUnreachableHandovers, nearestGate, recordGateOutcome, releaseEmailTrack, runEffects, seededWeightedPick, withStepWindow } from "@/lib/outreach/gates";
import { gateOnStep, type StoredGate } from "@/lib/outreach/publish";
import { visitProfile } from "@/lib/linkedin/visit";
import { sendConnectionRequest, WeeklyLimitError, AlreadyConnectedError, PendingInviteError, ConnectUnavailableError, InviteBlockedError } from "@/lib/linkedin/connect";
import { sendMessage, NotConnectedError, RecipientRepliedError, MessageUnconfirmedError } from "@/lib/linkedin/message";
import { withdrawInvitation, NoPendingInviteError, WithdrawUnconfirmedError } from "@/lib/linkedin/withdraw";
import { CONNECTION_MAX_WAIT_DAYS, REINVITE_BLOCK_DAYS } from "@/lib/linkedin/limits";
import { WEEKLY_HOLD_HOURS, effectiveConnectionLimit, weeklyHold, withdrawLimit, type WeeklyHold } from "@/lib/linkedin/account-policy";
import { accountUsage } from "@/lib/linkedin/usage";
import { notify } from "@/lib/platform/notifications";
import { recordWithdrawal, staleInvites, withdrawalsOnHold, withdrawalsToday as countWithdrawalsToday } from "@/lib/linkedin/withdrawals";
import { withdrawStaleInvite } from "@/lib/linkedin/stale-invites";
import { shouldSyncAccepted, syncAcceptedConnections } from "@/lib/linkedin/sync-accepted";
import { acquireWorkerLease, processEmailJobs, sendEmailDurably, SenderPausedError, RecipientSuppressedError } from "@/lib/email/infrastructure";
import { campaignSignature, effectiveEmailLimit, withSignature } from "@/lib/email/mailbox-policy";
import { threadOnto } from "@/lib/email/threading";
import { shouldSyncEmailInbox, syncEmailInbox, listImapEmailAccountIds, relinkDetachedReplies } from "@/lib/email/inbox";
import { enrichProfile } from "@/lib/linkedin/enrich";
import { matchPerson } from "@/lib/apollo";
import { premium } from "@/lib/premium";
import { AiBudgetReachedError } from "@/lib/ai/usage";
import { inboxSyncDue, syncLinkedinInbox } from "@/lib/linkedin/inbox-sync";
import { accountsWithQueuedMessages, nextQueuedMessages, sendQueuedMessage } from "@/lib/linkedin/outbox";
import { storeCampaignMessage } from "@/lib/conversations/store";
import { decryptSecret } from "@/lib/crypto";
import { findTargetSuppression, addSuppression } from "@/lib/platform/suppression";
import { verifyEmailAddress, emailStatusFor, suppressionSourceFor, processVerificationQueue, needsPreSendVerification } from "@/lib/email/verify";
import { emitDomainEvent, processWebhookDeliveries } from "@/lib/platform/events";
import { branchLandingIndex, emailSendGapMs } from "@/lib/outreach/sequence";
import { effectiveSchedule, localDayBoundsUtc, parseStoredTime, slotInWindow, zonedParts, zonedTimeToUtcMs } from "@/lib/outreach/schedule";
import { guard } from "@/lib/watchdog";
import { pruneRetiredLeases } from "@/lib/system/health";
import { evaluateWorkflowConditions, type ConditionGroup } from "@/lib/platform/conditions";
import { processWarmupCycle } from "@/lib/platform/deliverability";
import { processWarmupEngagement } from "@/lib/email/warmup-engagement";
import { mailboxUpkeep } from "@/lib/email/upkeep";
import { syncDueConnections } from "@/lib/platform/connectors";
import { EMAIL_TAGS, renderOutreachTemplate, senderOf, type OutreachSender } from "@/lib/outreach/render";
import { seededPick } from "@/lib/outreach/seed";
import { aiContextOf, campaignContextText, withCampaignTone, withTriggers } from "@/lib/campaigns/context";
import { applySpamFilter, spamLogLine, spamModeOf } from "@/lib/campaigns/spam-filter";
import { emailPriorityOf, splitDailyAllowance } from "@/lib/campaigns/priority";
import { releaseSuperseded } from "@/lib/outreach/launch";
import { autoPromoteWhenDue } from "@/lib/campaigns/auto-promote";
import { loadTargetCustomValues } from "@/lib/outreach/custom-values";

// Minimum gap between Sales Nav profile enrichment calls per account (ms)
const SALES_NAV_ENRICH_MIN_GAP_MS = 5 * 60 * 1000;
// Per-account timestamp of last ensureSalesNavEnriched execution
const lastSalesNavEnrichAt: Record<string, number> = {};

// Initial wait before first acceptance check (6h)
const CONNECTION_RECHECK_HOURS = 6;
// How long an invitation may stay unanswered, how many may be withdrawn in a day and how
// long LinkedIn then blocks a new one live in lib/linkedin/limits.ts, shared with the
// stale-invitation clean-up.
// Minutes between two clean-up withdrawals on one account, picked at random in this range
// each time, so a day's worth is spread over the working day rather than done in a burst.
const CLEANUP_GAP_MIN: [number, number] = [20, 45];
// A LinkedIn browser step that fails for no identifiable reason (a page that timed out, a
// control that had not rendered) is retried after these delays, in minutes, before the
// contact is failed. One slow page load used to cost the contact its whole sequence.
const STEP_RETRY_DELAYS_MIN = [30, 180];
// Delay between profiles (seconds)
const PROFILE_DELAY_MIN = 8;
const PROFILE_DELAY_MAX = 20;
// Generic LinkedIn browser failures in a row (a page that timed out, a context destroyed
// by a navigation, a profile that never rendered) before the account is held. One bad
// page is a retry; five in a row is a sick session, and walking the whole due list at
// 8–20 seconds a contact is what gets an account flagged. Recognised failures (signed
// out, proxy down, weekly limit) have their own holds and never reach this counter.
const BROWSER_FAILURE_LIMIT = 5;
// Poll interval (ms)
const POLL_INTERVAL_MS = 30_000;

// Watchdog budgets. Every network/browser await on a runner loop gets one: the loops are
// sequential, so a single promise that never settles halts everything downstream of it with
// no error and no log line. These are deliberately generous — they exist to break a hang,
// not to cut short slow-but-progressing work. Playwright's own 30s per-action timeouts sit
// under EXECUTE_STEP_TIMEOUT_MS.
const INBOX_SYNC_TIMEOUT_MS = 60_000;
const REPLY_SYNC_TIMEOUT_MS = 60_000;
const ACCEPTED_SYNC_TIMEOUT_MS = 180_000;
const CONNECTION_SYNC_TIMEOUT_MS = 120_000;
// One pass over up to 20 queued addresses. Each address has its own deadline in
// lib/email/verify.ts; this is the backstop above them, so the loop can never stop for good.
const VERIFICATION_PASS_TIMEOUT_MS = 180_000;
const EXECUTE_STEP_TIMEOUT_MS = 300_000;

// How long a tick may keep starting new profiles. Checked BETWEEN profiles, so the tick
// always ends on a clean boundary and the remainder simply stays due for the next pass.
// This is the mechanism that bounds a normal, busy tick.
const TICK_SOFT_BUDGET_MS = 8 * 60_000;
// Hard backstop, and only that. It must stay well clear of a legitimate tick
// (TICK_SOFT_BUDGET_MS plus the one step that may still be running under its own deadline),
// because aborting here does NOT cancel the work: withTimeout stops the caller waiting while
// the orphaned step keeps driving the browser, so a premature fire would put two ticks on one
// LinkedIn session. An earlier 15-minute value did exactly that to a tick that was busy, not
// stuck — it fired while connection requests were still going out.
const TICK_TIMEOUT_MS = 30 * 60_000;

interface ScheduleConfig {
  active_hours_start: number;
  active_hours_end: number;
  timezone: string;
  working_days: string;
}

interface AccountLimits extends ScheduleConfig {
  /** Invitations per day. Inside a tick this is the limit after warm-up, not the stored one. */
  daily_connection_limit: number;
  daily_message_limit: number;
  daily_inmail_limit: number;
  daily_visit_limit: number;
  /** Invitations the account may withdraw in a day. */
  daily_withdraw_limit?: number | null;
  weekly_connection_limit?: number | null;
  weekly_limit_hit_at?: string | null;
  ramp_start_date?: string | null;
  ramp_days?: number | null;
  ramp_start_limit?: number | null;
}

interface EmailAccountLimits extends ScheduleConfig {
  daily_email_limit: number;
  ramp_up_enabled: number | null;
  ramp_start_date: string | null;
  ramp_days?: number | null;
  ramp_start_limit?: number | null;
}

// Floor on the gap between two sends from the SAME email account, plus jitter so the
// spacing is not uniform. Uniform gaps are themselves a detectable automation signature.
const MIN_EMAIL_GAP_MS = 4 * 60_000;
const EMAIL_GAP_JITTER_MS = 90_000;

// How long a pre-send mailbox check stands before it is worth paying for again. Long enough
// that a multi-step sequence probes each address once, short enough that a mailbox closed
// mid-campaign is caught before the later follow-ups.
const EMAIL_RECHECK_INTERVAL_MS = 7 * 24 * 60 * 60_000;

/**
 * Decide whether this email account may send right now, or must wait.
 *
 * The daily cap is a ceiling, not a rate. On its own it lets an account emit its entire
 * allowance in a single burst (8 sends in 11 minutes observed in production) and then sit
 * idle for the rest of the window. Mailbox providers fingerprint burst rate and timing
 * regularity, not just daily volume, so that pattern is risky no matter how low the total.
 *
 * Spreads the remaining quota across the remaining working window, floored at
 * MIN_EMAIL_GAP_MS and jittered. Returns an ISO timestamp to wait until, or null to send.
 */
function emailPaceGate(
  db: ReturnType<typeof getDb>,
  emailAccountId: string,
  limits: EmailAccountLimits,
  sentToday: number,
  dailyLimit: number,
): string | null {
  // Same ground-truth source AND the same day bounds as the daily-limit guard, so the two
  // can never disagree about what "today" means for this account.
  const day = localDayBoundsUtc(limits.timezone);
  const last = (db.prepare(
    `SELECT MAX(l.created_at) AS t FROM logs l
     WHERE l.message LIKE 'Email sent%'
       AND l.created_at >= ? AND l.created_at < ?
       AND EXISTS (
         SELECT 1 FROM run_profiles rp
         WHERE rp.run_id = l.run_id AND rp.target_id = l.target_id
           AND rp.email_account_id = ?
       )`
  ).get(day.start, day.end, emailAccountId) as { t: string | null }).t;
  if (!last) return null; // first send of the day for this account

  // logs.created_at is SQLite datetime('now') — UTC, no zone suffix.
  const lastMs = Date.parse(`${last.replace(" ", "T")}Z`);
  if (Number.isNaN(lastMs)) return null;

  const { hour, minute } = getLocalParts(limits.timezone);
  const remainingHours = Math.max(0, limits.active_hours_end - (hour + minute / 60));
  const remainingSends = Math.max(1, dailyLimit - sentToday);

  const jitter = (Math.random() * 2 - 1) * EMAIL_GAP_JITTER_MS;
  const readyAt = lastMs + emailSendGapMs(remainingHours, remainingSends, MIN_EMAIL_GAP_MS, jitter);
  return readyAt > Date.now() ? new Date(readyAt).toISOString() : null;
}

/**
 * How many more contacts may be started on this mailbox now: what it may send on the day
 * they will be given a slot, less what is already waiting for that day.
 *
 * The day is the MAILBOX's, and so is where the new slots land. Enrolment gives a slot in
 * what is left of today's window, or in tomorrow's once today's is closing (see
 * spreadEnrollBatch). What was waiting used to be counted by the server's UTC date, so in
 * the evening, after the window and before UTC midnight, the contacts just given tomorrow's
 * slots did not count against anything and every pass started another limit's worth: 432
 * contacts for email in a day on 87 of capacity. Everything due up to the end of that day
 * counts, backlog included, since it will all try to send on it.
 */
export function emailEnrollmentRoom(db: ReturnType<typeof getDb>, emailAccountId: string, mailbox: EmailAccountLimits, sentToday: number, now: Date = new Date()): number {
  const tz = mailbox.timezone || "UTC";
  const end = mailbox.active_hours_end ?? 18;
  const { hour, minute } = getLocalParts(tz, now);
  const closing = hour + minute / 60 >= end - 0.25;
  const today = localDayBoundsUtc(tz, now);
  let day = today;
  let limit = effectiveEmailLimit(mailbox, now);
  let sent = sentToday;
  if (closing) {
    // Local noon tomorrow is a safe place to read tomorrow's date from, across a DST change.
    const tomorrow = new Date(Date.parse(`${today.end.replace(" ", "T")}Z`) + 12 * 3_600_000);
    day = localDayBoundsUtc(tz, tomorrow);
    limit = effectiveEmailLimit(mailbox, tomorrow);
    sent = 0;
  }
  const waiting = (db.prepare(
    `SELECT COUNT(*) AS c FROM run_profile_tracks rt
     JOIN run_profiles rp ON rp.id = rt.run_profile_id
     WHERE rp.email_account_id = ? AND rt.track = 'email' AND rt.state = 'in_progress' AND rt.hold IS NULL
       AND (rt.next_step_at IS NULL OR datetime(rt.next_step_at) < ?)`
  ).get(emailAccountId, day.end) as { c: number }).c;
  return Math.max(0, limit - sent - waiting);
}

/**
 * Whether this campaign has a contact of the given kind — still on its first email, or
 * already past it — that could want a slot on this mailbox before `dayEndUtc`. A pending
 * contact not yet enrolled counts as first-email demand, since enrolling is what gives it
 * one.
 *
 * The split in lib/campaigns/priority.ts only holds room back from one kind for the
 * other's sake when the other kind actually has somewhere to spend it today — a campaign
 * sending only first emails (nobody has reached a follow-up yet) or only follow-ups
 * (nothing new is being enrolled) keeps the whole day; reserving a share for a kind with
 * nothing due would just leave the mailbox under-used.
 */
function emailTypeHasDemand(db: ReturnType<typeof getDb>, emailAccountId: string, workflowId: string, dayEndUtc: string, wantFirst: boolean): boolean {
  const states = wantFirst ? "('pending','in_progress')" : "('in_progress')";
  const stepCond = wantFirst ? "rt.current_step = 0" : "rt.current_step > 0";
  return Boolean(db.prepare(
    `SELECT 1 FROM run_profile_tracks rt
     JOIN run_profiles rp ON rp.id = rt.run_profile_id
     JOIN runs r ON r.id = rp.run_id
     WHERE rp.email_account_id = ? AND r.workflow_id = ? AND rt.track = 'email' AND rt.state IN ${states} AND rt.hold IS NULL
       AND ${stepCond}
       AND (rt.next_step_at IS NULL OR datetime(rt.next_step_at) < ?)
     LIMIT 1`
  ).get(emailAccountId, workflowId, dayEndUtc));
}

/**
 * How many more NEW contacts a campaign may start on this mailbox now, holding to its own
 * share of the day (see lib/campaigns/priority.ts). Enrolling always draws on the FIRST
 * half of the split: a contact just given its first slot. Mirrors emailEnrollmentRoom's day
 * and rollover arithmetic exactly, since both have to agree on which day a slot lands in.
 * Infinity (a no-op against Math.min) when nothing on the follow-up side could use the room
 * being held back for it.
 */
function firstEmailEnrollmentRoom(
  db: ReturnType<typeof getDb>,
  emailAccountId: string,
  workflowId: string,
  mailbox: EmailAccountLimits,
  firstSentToday: number,
  firstSharePercent: number,
  now: Date = new Date(),
): number {
  const tz = mailbox.timezone || "UTC";
  const end = mailbox.active_hours_end ?? 18;
  const { hour, minute } = getLocalParts(tz, now);
  const closing = hour + minute / 60 >= end - 0.25;
  const today = localDayBoundsUtc(tz, now);
  let day = today;
  let limit = effectiveEmailLimit(mailbox, now);
  let sent = firstSentToday;
  if (closing) {
    const tomorrow = new Date(Date.parse(`${today.end.replace(" ", "T")}Z`) + 12 * 3_600_000);
    day = localDayBoundsUtc(tz, tomorrow);
    limit = effectiveEmailLimit(mailbox, tomorrow);
    sent = 0;
  }
  if (!emailTypeHasDemand(db, emailAccountId, workflowId, day.end, false)) return Number.POSITIVE_INFINITY;
  const firstCap = splitDailyAllowance(limit, firstSharePercent).first;
  // Only a contact still waiting on its very first email draws on this half of the split —
  // one further along is a follow-up, and belongs to the other half.
  const waiting = (db.prepare(
    `SELECT COUNT(*) AS c FROM run_profile_tracks rt
     JOIN run_profiles rp ON rp.id = rt.run_profile_id
     JOIN runs r ON r.id = rp.run_id
     WHERE rp.email_account_id = ? AND r.workflow_id = ? AND rt.track = 'email' AND rt.state = 'in_progress' AND rt.hold IS NULL
       AND rt.current_step = 0
       AND (rt.next_step_at IS NULL OR datetime(rt.next_step_at) < ?)`
  ).get(emailAccountId, workflowId, day.end) as { c: number }).c;
  return Math.max(0, firstCap - sent - waiting);
}

function getLocalParts(tz: string, date = new Date()): { hour: number; minute: number; isoWeekday: number } {
  const safeZone = (() => { try { Intl.DateTimeFormat(undefined, { timeZone: tz }); return tz; } catch { return "UTC"; } })();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: safeZone,
    hour: "numeric", minute: "numeric", weekday: "short", hour12: false,
  }).formatToParts(date);
  const get = (t: string) => parts.find(p => p.type === t)?.value ?? "";
  const hour = parseInt(get("hour"), 10) % 24;
  const minute = parseInt(get("minute"), 10);
  const weekdayMap: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  return { hour, minute, isoWeekday: weekdayMap[get("weekday")] ?? 1 };
}

function isWithinSchedule(account: ScheduleConfig): boolean {
  const { hour, minute, isoWeekday } = getLocalParts(account.timezone || "UTC");
  const allowedDays = (account.working_days || "1,2,3,4,5").split(",").map(Number);
  if (!allowedDays.includes(isoWeekday)) return false;
  const frac = hour + minute / 60;
  return frac >= (account.active_hours_start ?? 9) && frac < (account.active_hours_end ?? 18);
}

// Slots are generated in the ACCOUNT's timezone so they agree with isWithinSchedule,
// which also evaluates there. Generating them in server-local time meant a UTC host with
// an America/New_York account produced 09:00-18:00 UTC = 05:00-14:00 NY, so many slots
// were already outside the window on arrival and were rescheduled again immediately.
function randomSlotInActiveWindow(account: ScheduleConfig, targetDate?: Date): string {
  const tz = account.timezone || "UTC";
  const start = account.active_hours_start ?? 9;
  const end = account.active_hours_end ?? 18;
  const base = targetDate ?? new Date();
  const slot = slotInWindow(tz, base, start, end);
  if (slot) return slot;
  // Misconfigured window (start >= end): fall back to the window start on that day.
  const { year, month, day } = zonedParts(tz, base);
  return new Date(zonedTimeToUtcMs(tz, year, month, day, start)).toISOString();
}

function rescheduleToTomorrow(account: ScheduleConfig): string {
  const tz = account.timezone || "UTC";
  // Advance a day on the ACCOUNT's calendar, not the server's. Anchoring at local noon
  // keeps the +24h hop on the intended day across DST transitions.
  const { year, month, day } = zonedParts(tz);
  const tomorrow = new Date(zonedTimeToUtcMs(tz, year, month, day, 12) + 86_400_000);
  return randomSlotInActiveWindow(account, tomorrow);
}

function nextScheduledSlot(account: ScheduleConfig): string {
  const tz = account.timezone || "UTC";
  const allowedDays = (account.working_days || "1,2,3,4,5").split(",").map(Number);
  const start = account.active_hours_start ?? 9;
  const end = account.active_hours_end ?? 18;
  const now = new Date();

  // Today, when it is a working day and the window has not closed yet. slotInWindow
  // clamps the lower bound to max(window start, now), which is the fix for the
  // reschedule loop: previously only the END was checked, so a track woken BEFORE the
  // window (e.g. 03:00 for a 09:00-18:00 account) got a slot anywhere in the next 15
  // hours - frequently seconds away and still outside the window - which tripped the
  // same guard on the next poll, over and over. The +60s floor also stops a slot
  // landing effectively "now".
  if (allowedDays.includes(zonedParts(tz, now).isoWeekday)) {
    const slot = slotInWindow(tz, now, start, end, now.getTime() + 60_000);
    if (slot) return slot;
  }
  for (let i = 1; i <= 14; i++) {
    const candidate = new Date(now.getTime() + i * 86_400_000);
    if (!allowedDays.includes(zonedParts(tz, candidate).isoWeekday)) continue;
    const slot = slotInWindow(tz, candidate, start, end);
    if (slot) return slot;
  }
  return new Date(Date.now() + 86_400_000).toISOString();
}

interface WorkflowStep {
  id: string;
  step_order: number;
  track: "linkedin" | "email";
  step_type: "visit" | "connect" | "message" | "sales_inmail" | "delay" | "email";
  template_id: string | null;
  delay_seconds: number;
  connect_note: string | null;
  message_body: string | null;
  email_subject: string | null;
  email_body: string | null;
  ai_enabled: number | null;
  ai_model: string | null;
  ai_prompt: string | null;
  ai_max_words: number | null;
  ai_language: string | null;
  email_position: number | null;
  message_position: number | null;
  email_signature: string | null;
  email_delivery_mode: "plain" | "enhanced" | null;
  email_track_opens: number | null;
  email_track_clicks: number | null;
  email_in_thread: number | null;
  email_control_disabled: number | null;
  /** Hours and days the step may run in, inside its sender's schedule. Null: whenever the sender works. */
  window_start?: number | null;
  window_end?: number | null;
  window_days?: string | null;
  /** Share of sends for the step's own wording against its other versions. Null: equal shares. */
  email_control_weight?: number | null;
}

// A track-run row joined with its parent run_profile and run context
interface TrackRun {
  // run_profile_tracks columns
  id: string;
  run_profile_id: string;
  track: "linkedin" | "email";
  state: string;
  current_step: number;
  next_step_at: string | null;
  error_message: string | null;
  last_email_subject: string | null;
  last_email_body: string | null;
  last_linkedin_message: string | null;
  pending_reply_context: string | null;
  /** Failed attempts at the current step so far. */
  attempts: number;
  // joined from run_profiles / runs
  run_id: string;
  target_id: string;
  email_account_id: string | null;
  account_id: string;
  workflow_id: string;
  // joined from targets — lets the daily-limit gate tell a NEW connect send apart from a
  // free acceptance recheck on an already-sent request, and from a withdrawal (connectPhase)
  degree: number | null;
  connection_requested_at: string | null;
  invite_withdrawn_at: string | null;
  /** Days this contact's LinkedIn account waits for an invitation before taking it back. */
  invite_wait_days?: number | null;
}

interface Target {
  id: string;
  linkedin_url: string;
  sales_nav_url: string | null;
  first_name: string | null;
  last_name: string | null;
  full_name: string | null;
  title: string | null;
  company: string | null;
  location: string | null;
  degree: number | null;
  connection_requested_at: string | null;
  /** When the invitation requested above was withdrawn; cleared by the next request. */
  invite_withdrawn_at: string | null;
  connected_at: string | null;
  email: string | null;
  email_status: string | null;
  /** When the address was last CHECKED — not a claim that it passed. Doubles as the
   *  re-check throttle for addresses whose verdict came back inconclusive. */
  email_verified_at: string | null;
  email_replied_at: string | null;
  company_id: string | null;
  workspace_id: string;
}

interface Template { id: string; body: string; subject: string | null; }

// ─── helpers ────────────────────────────────────────────────────────────────

function log(db: ReturnType<typeof getDb>, runId: string, targetId: string | null, level: "info" | "warn" | "error", message: string) {
  db.prepare("INSERT INTO logs (id, run_id, target_id, level, message) VALUES (?, ?, ?, ?, ?)").run(randomUUID(), runId, targetId, level, message);
  console.log(`[runner] [${level}] run=${runId} target=${targetId ?? "-"} ${message}`);
}

function sleep(ms: number) { return new Promise(r => setTimeout(r, ms)); }
function randomDelay(minSec: number, maxSec: number) { return sleep((minSec + Math.random() * (maxSec - minSec)) * 1000); }
function nowIso() { return new Date().toISOString(); }
function addHours(h: number) { return new Date(Date.now() + h * 3600_000).toISOString(); }
function hoursSince(stored: string) { return (Date.now() - parseStoredTime(stored)) / 3600_000; }

/** Steps whose own window never overlaps their sender's hours, already said so in a campaign's log by this process. */
const reportedEmptyWindows = new Set<string>();

// ─── TrackRun verb layer ─────────────────────────────────────────────────────
// These are the only functions that write to run_profile_tracks rows.

/** Put a contact on the step at `nextIndex`, due after that step's own delay, or finish the track when there is no such step. */
function trMoveTo(db: ReturnType<typeof getDb>, tr: TrackRun, steps: WorkflowStep[], nextIndex: number) {
  if (nextIndex >= steps.length) {
    db.prepare(
      "UPDATE run_profile_tracks SET state = 'completed', current_step = ?, last_step_at = datetime('now'), next_step_at = NULL, attempts = 0 WHERE id = ?"
    ).run(nextIndex, tr.id);
  } else {
    const nextStep = steps[nextIndex];
    const nextAt = nextStep.delay_seconds > 0 ? new Date(Date.now() + nextStep.delay_seconds * 1000).toISOString() : null;
    db.prepare(
      "UPDATE run_profile_tracks SET current_step = ?, last_step_at = datetime('now'), next_step_at = ?, attempts = 0 WHERE id = ?"
    ).run(nextIndex, nextAt, tr.id);
  }
}

/**
 * Settle one side of a gate for a contact: note which side it was, carry out that side's
 * effects (once), and do what the outcome says. Returns where the contact goes next when
 * they carry on (null: the next step in order), or `ended` when this track is over for them.
 */
function settleGate(db: ReturnType<typeof getDb>, tr: TrackRun, steps: WorkflowStep[], gate: StoredGate, side: boolean, reason: string): { ended: true } | { ended: false; nextIndex: number | null } {
  const outcome = side ? gate.on_true : gate.on_false;
  const first = recordGateOutcome(db, { runId: tr.run_id, workflowId: tr.workflow_id, targetId: tr.target_id, runProfileId: tr.run_profile_id }, gate, side, outcome);
  if (first) runEffects(db, tr.target_id, outcome.effects);

  if (outcome.then === "end_track") {
    trSkip(db, tr, reason);
    return { ended: true };
  }
  if (outcome.then === "leave") {
    db.prepare("UPDATE run_profile_tracks SET state = 'skipped', error_message = ? WHERE run_profile_id = ? AND state NOT IN ('completed', 'failed', 'skipped')").run(reason, tr.run_profile_id);
    return { ended: true };
  }
  if (outcome.then === "handover_email") {
    const started = releaseEmailTrack(db, tr.run_profile_id);
    trSkip(db, tr, "Handed over to email");
    log(db, tr.run_id, tr.target_id, "info", started ? "Handed over to the email track" : "Handed over to email, but this contact has no email track waiting, so the LinkedIn track simply ends");
    return { ended: true };
  }
  if (outcome.then === "jump" && outcome.step) {
    const branchIndex = steps.findIndex((step) => step.id === outcome.step);
    if (branchIndex > tr.current_step) {
      // A jump names an ACTION step, but a sequence models "wait N days, then do X" as
      // [delay(N), X]. Jumping straight to X discards that wait: the destination's own
      // delay_seconds is 0, so the move sets next_step_at = NULL and the step runs on the
      // very next poll. A reply-gated 5-email sequence therefore collapsed into ~40
      // minutes, sending every follow-up at once. Land on the delay that guards the
      // destination so the normal wait/advance path applies it. Only walk back over
      // delays that are still ahead of us, preserving forward-only jumps.
      return { ended: false, nextIndex: branchLandingIndex(steps, tr.current_step, branchIndex) };
    }
  }
  return { ended: false, nextIndex: null };
}

function trAdvance(db: ReturnType<typeof getDb>, tr: TrackRun, steps: WorkflowStep[]) {
  let nextIndex = tr.current_step + 1;
  const sourceStep = steps[tr.current_step];
  const gate = sourceStep ? gateOnStep(db, sourceStep.id) : null;
  if (gate) {
    // Leaving a step is the "yes" side of the gates that ask about the step itself: the
    // invitation was accepted, the contact has not replied, the email could be sent. A
    // gate on conditions is the branch it always was, asked now.
    let side: boolean | null = true;
    if (gate.kind === "conditions") {
      if (!gate.conditions) {
        // A malformed or legacy branch (no conditions array) must NOT silently evaluate as
        // "matched" and misroute: run the steps in order instead.
        console.warn(`[runner] Branch on step ${sourceStep.id} has no valid conditions — running steps in order`);
        side = null;
      } else {
        try {
          side = evaluateWorkflowConditions(db, tr.target_id, gate.conditions);
        } catch (error) {
          console.warn(`[runner] Invalid branch on step ${sourceStep.id}:`, error);
          side = null;
        }
      }
    }
    if (side !== null) {
      const settled = settleGate(db, tr, steps, gate, side, "Stopped by a gate on this step");
      if (settled.ended) return;
      if (settled.nextIndex !== null) nextIndex = settled.nextIndex;
    }
  }
  trMoveTo(db, tr, steps, nextIndex);
}

/**
 * A contact came out on the "no" side of something a step checks about itself (the
 * invitation was never accepted, there is no address to send to). With no gate of that
 * kind on the way, the track ends for them, as it always did. With one, its "no" side says
 * what happens instead.
 */
function trEndOrGate(db: ReturnType<typeof getDb>, tr: TrackRun, steps: WorkflowStep[], kind: "connected" | "verified_email", reason: string) {
  const gate = nearestGate(db, steps, tr.current_step, kind);
  if (!gate) {
    trSkip(db, tr, reason);
    return;
  }
  const settled = settleGate(db, tr, steps, gate, false, reason);
  if (!settled.ended) trMoveTo(db, tr, steps, settled.nextIndex ?? tr.current_step + 1);
}

function trWait(db: ReturnType<typeof getDb>, tr: TrackRun, hours: number) {
  db.prepare("UPDATE run_profile_tracks SET next_step_at = ? WHERE id = ?").run(addHours(hours), tr.id);
}

function trReschedule(db: ReturnType<typeof getDb>, tr: TrackRun, isoTimestamp: string) {
  db.prepare("UPDATE run_profile_tracks SET next_step_at = ? WHERE id = ?").run(isoTimestamp, tr.id);
}

function trSkip(db: ReturnType<typeof getDb>, tr: TrackRun, reason: string) {
  db.prepare("UPDATE run_profile_tracks SET state = 'skipped', error_message = ? WHERE id = ?").run(reason, tr.id);
}

function trFail(db: ReturnType<typeof getDb>, tr: TrackRun, reason: string) {
  db.prepare("UPDATE run_profile_tracks SET state = 'failed', error_message = ? WHERE id = ?").run(reason, tr.id);
}

function trRecordContext(db: ReturnType<typeof getDb>, tr: TrackRun, ctx: { linkedinMessage?: string; emailSubject?: string; emailBody?: string }) {
  if (ctx.linkedinMessage !== undefined) {
    db.prepare("UPDATE run_profile_tracks SET last_linkedin_message = ? WHERE id = ?").run(ctx.linkedinMessage, tr.id);
  }
  if (ctx.emailSubject !== undefined || ctx.emailBody !== undefined) {
    db.prepare("UPDATE run_profile_tracks SET last_email_subject = ?, last_email_body = ? WHERE id = ?")
      .run(ctx.emailSubject ?? null, ctx.emailBody ?? null, tr.id);
  }
}

// ─── enforceSchedule helper ──────────────────────────────────────────────────
// Returns true if the step may proceed. Returns false and reschedules if outside the window.

function enforceSchedule(
  db: ReturnType<typeof getDb>,
  tr: TrackRun,
  runId: string,
  targetId: string,
  name: string,
  schedule: ScheduleConfig
): boolean {
  if (isWithinSchedule(schedule)) return true;
  const nextSlot = nextScheduledSlot(schedule);
  log(db, runId, targetId, "info", `Outside working schedule — rescheduling ${name} to ${nextSlot}`);
  trReschedule(db, tr, nextSlot);
  return false;
}

// ─── URL resolution ──────────────────────────────────────────────────────────

async function resolveLinkedinUrl(db: ReturnType<typeof getDb>, target: Target, accountId: string): Promise<string> {
  if (target.linkedin_url?.includes("/in/")) return target.linkedin_url;
  const salesNavUrl = target.sales_nav_url ?? target.linkedin_url;
  if (!salesNavUrl) throw new Error(`${target.full_name ?? target.id} has no Sales Nav URL to resolve from`);
  const leadMatch = salesNavUrl.match(/\/sales\/lead\/(.+)/);
  if (!leadMatch) throw new Error(`${target.full_name ?? target.id} has no Sales Nav lead URL — cannot resolve LinkedIn URL`);

  const page = await getSessionPage(accountId);
  let profileJson: Record<string, unknown> | null = null;
  try {
    page.on("response", async (response) => {
      if (response.url().includes("salesApiProfiles/") && response.status() === 200 && !profileJson) {
        try { profileJson = await response.json() as Record<string, unknown>; } catch { /* ignore */ }
      }
    });
    await gotoLinkedin(page, `https://www.linkedin.com/sales/lead/${leadMatch[1]}`);
    await page.waitForTimeout(10000);
  } finally {
    await page.close();
  }

  const p = profileJson as Record<string, unknown> | null;
  const flagshipUrl = typeof p?.flagshipProfileUrl === "string" ? p.flagshipProfileUrl : null;
  if (!flagshipUrl) throw new Error(`Could not resolve LinkedIn URL for ${target.full_name ?? target.id}`);
  const linkedinUrl = flagshipUrl.endsWith("/") ? flagshipUrl : flagshipUrl + "/";

  type RawPosition = { title?: unknown; companyName?: unknown; current?: unknown; startedOn?: unknown; endedOn?: unknown; description?: unknown };
  const rawPositions = Array.isArray(p?.positions) ? (p.positions as RawPosition[]) : [];
  const positions = rawPositions.map((pos) => ({
    title: typeof pos.title === "string" ? pos.title : "",
    companyName: typeof pos.companyName === "string" ? pos.companyName : "",
    current: pos.current === true,
    startedOn: pos.startedOn as { year?: number; month?: number } | undefined,
    endedOn: pos.endedOn as { year?: number; month?: number } | undefined,
    description: typeof pos.description === "string" ? pos.description : undefined,
  }));
  type RawSkill = { name?: unknown };
  const rawSkills = Array.isArray(p?.skills) ? (p.skills as RawSkill[]) : [];
  const skills = rawSkills.map((s) => (typeof s.name === "string" ? s.name : "")).filter(Boolean);

  db.prepare(`
    UPDATE targets SET
      linkedin_url         = ?,
      linkedin_member_urn  = COALESCE(linkedin_member_urn, ?),
      headline             = COALESCE(headline, ?),
      summary              = COALESCE(summary, ?),
      positions_json       = COALESCE(positions_json, ?),
      skills_json          = CASE WHEN skills_json IS NULL AND ? IS NOT NULL THEN ? ELSE skills_json END,
      enriched_profile_at  = COALESCE(enriched_profile_at, datetime('now'))
    WHERE id = ?
  `).run(
    linkedinUrl,
    typeof p?.objectUrn === "string" ? p.objectUrn : null,
    typeof p?.headline === "string" ? p.headline : null,
    typeof p?.summary === "string" ? p.summary : null,
    positions.length > 0 ? JSON.stringify(positions) : null,
    skills.length > 0 ? "1" : null,
    skills.length > 0 ? JSON.stringify(skills) : null,
    target.id
  );
  return linkedinUrl;
}

async function getLinkedinUrl(db: ReturnType<typeof getDb>, target: Target, accountId: string): Promise<string> {
  if (target.linkedin_url?.includes("/in/")) return target.linkedin_url;
  return resolveLinkedinUrl(db, target, accountId);
}

// ─── pre-action enrichment ───────────────────────────────────────────────────

async function ensureSalesNavEnriched(db: ReturnType<typeof getDb>, target: Target, accountId: string): Promise<void> {
  const fresh = db.prepare("SELECT enriched_profile_at, apollo_enriched_at, sales_nav_url, full_name FROM targets WHERE id = ?").get(target.id) as { enriched_profile_at: string | null; apollo_enriched_at: string | null; sales_nav_url: string | null; full_name: string | null } | undefined;
  if (!fresh || fresh.enriched_profile_at || fresh.apollo_enriched_at || !fresh.sales_nav_url) return;
  const last = lastSalesNavEnrichAt[accountId] ?? 0;
  if (Date.now() - last < SALES_NAV_ENRICH_MIN_GAP_MS) return;
  try {
    lastSalesNavEnrichAt[accountId] = Date.now();
    const ctx = await getSessionContext(accountId);
    await enrichProfile(ctx, { id: target.id, sales_nav_url: fresh.sales_nav_url, full_name: fresh.full_name ?? target.full_name ?? target.id });
  } catch (e) {
    console.warn(`[runner] Sales Nav enrichment failed for ${target.full_name ?? target.id}:`, e instanceof Error ? e.message : e);
  }
}

async function ensureApolloEnriched(db: ReturnType<typeof getDb>, target: Target, runId: string): Promise<void> {
  const fresh = db.prepare("SELECT apollo_enriched_at, email, linkedin_url, sales_nav_url FROM targets WHERE id = ?").get(target.id) as { apollo_enriched_at: string | null; email: string | null; linkedin_url: string | null; sales_nav_url: string | null } | undefined;
  if (!fresh || fresh.apollo_enriched_at || fresh.email) return;
  const apolloUrl = fresh.linkedin_url?.includes("/in/") ? fresh.linkedin_url : fresh.sales_nav_url;
  if (!apolloUrl) return;

  const integration = db.prepare("SELECT api_key FROM integrations WHERE key = 'apollo' AND workspace_id = ?").get(target.workspace_id) as { api_key: string } | undefined;
  if (!integration?.api_key) return;

  try {
    const result = await matchPerson(apolloUrl, decryptSecret(integration.api_key)!);
    if (!result) {
      db.prepare("UPDATE targets SET apollo_enriched_at = datetime('now') WHERE id = ?").run(target.id);
      return;
    }

    let companyId: string | null = null;
    if (result.organization?.domain) {
      const domain = result.organization.domain.replace(/^www\./, "").toLowerCase();
      // A company belongs to one workspace: never match, or create, across them.
      const existing = db.prepare("SELECT id FROM companies WHERE domain = ? AND workspace_id = ?").get(domain, target.workspace_id) as { id: string } | undefined;
      const org = result.organization;
      if (existing) {
        companyId = existing.id;
        db.prepare(`
          UPDATE companies SET
            industry = COALESCE(industry, ?), location = COALESCE(location, ?),
            linkedin_url = COALESCE(linkedin_url, ?), website = COALESCE(website, ?),
            founded_year = COALESCE(founded_year, ?), logo_url = COALESCE(logo_url, ?),
            phone = COALESCE(phone, ?), annual_revenue = COALESCE(annual_revenue, ?),
            technology_names = COALESCE(technology_names, ?), keywords = COALESCE(keywords, ?),
            city = COALESCE(city, ?), country = COALESCE(country, ?),
            description = COALESCE(description, ?), employee_count = COALESCE(employee_count, ?)
          WHERE id = ?
        `).run(
          org.industry ?? null, org.location ?? null, org.linkedin_url ?? null,
          org.website_url ?? null, org.founded_year ?? null, org.logo_url ?? null,
          org.phone ?? null, org.annual_revenue_printed ?? null,
          org.technology_names ? JSON.stringify(org.technology_names) : null,
          org.keywords ? JSON.stringify(org.keywords) : null,
          org.city ?? null, org.country ?? null,
          org.short_description ?? null, org.estimated_num_employees ?? null,
          existing.id
        );
      } else {
        companyId = randomUUID();
        db.prepare(`
          INSERT INTO companies (id, workspace_id, name, domain, industry, location, linkedin_url, website, founded_year, logo_url, phone, annual_revenue, technology_names, keywords, city, country, description, employee_count)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          companyId, target.workspace_id, org.name ?? "", domain,
          org.industry ?? null, org.location ?? null, org.linkedin_url ?? null,
          org.website_url ?? null, org.founded_year ?? null, org.logo_url ?? null,
          org.phone ?? null, org.annual_revenue_printed ?? null,
          org.technology_names ? JSON.stringify(org.technology_names) : null,
          org.keywords ? JSON.stringify(org.keywords) : null,
          org.city ?? null, org.country ?? null,
          org.short_description ?? null, org.estimated_num_employees ?? null
        );
      }
    }

    db.prepare(`
      UPDATE targets SET
        apollo_id = ?, seniority = ?, apollo_functions = ?, apollo_departments = ?,
        email = COALESCE(email, ?), email_status = COALESCE(email_status, ?),
        email_domain_catchall = ?,
        city = COALESCE(city, ?), country = COALESCE(country, ?),
        time_zone = COALESCE(time_zone, ?),
        headline = COALESCE(headline, ?),
        positions_json = COALESCE(positions_json, ?),
        company_id = COALESCE(company_id, ?),
        linkedin_url = COALESCE(linkedin_url, ?),
        apollo_enriched_at = datetime('now')
      WHERE id = ?
    `).run(
      result.apollo_id,
      result.seniority ?? null,
      result.functions ? JSON.stringify(result.functions) : null,
      result.departments ? JSON.stringify(result.departments) : null,
      result.email ?? null,
      result.email_status ?? null,
      result.email_domain_catchall ? 1 : 0,
      result.city ?? null,
      result.country ?? null,
      result.time_zone ?? null,
      result.headline ?? null,
      result.positions_json ?? null,
      companyId,
      result.linkedin_url ?? null,
      target.id
    );
    console.log(`[runner] Apollo enriched ${target.full_name ?? target.id} — email: ${result.email ?? "not found"}`);
  } catch (e) {
    console.warn(`[runner] Apollo enrichment failed for ${target.full_name ?? target.id}:`, e instanceof Error ? e.message : e);
  }
}

// ─── step execution ──────────────────────────────────────────────────────────

/**
 * `session-expired` and `account-held` both tell the tick to stop sending this account's
 * LinkedIn work for now: the first because LinkedIn signed it out, the second because it
 * was paused mid-pass or its proxy stopped answering. `browser-error` is a LinkedIn step
 * that failed for no recognised reason — the tick counts those per account and holds the
 * account when they run into each other (see BROWSER_FAILURE_LIMIT).
 */
type StepResult = "done" | "session-expired" | "account-held" | "browser-error";

/** Steps that drive the LinkedIn browser session, as opposed to a database-only step. */
function isLinkedinBrowserStep(step: WorkflowStep): boolean {
  return step.step_type === "visit" || step.step_type === "connect" || step.step_type === "message" || step.step_type === "sales_inmail";
}

/**
 * What a due connect step has to do for a contact, read off the contact's own record:
 *
 *  - `connected`  already a connection: move on (database only).
 *  - `waiting`    an invitation is out, inside the wait window: re-read whether it was
 *                 accepted (database only).
 *  - `withdraw`   an invitation is out and the wait window has passed: take it back, then
 *                 give up on the contact (browser).
 *  - `blocked`    the last invitation was withdrawn too recently for LinkedIn to take
 *                 another (database only).
 *  - `send`       nothing is out: send an invitation (browser).
 *
 * The tick asks this before running the step (does it need the browser session, and which
 * daily cap does it draw on) and the step asks it again on fresh data, so the two agree.
 */
type ConnectPhase = "connected" | "waiting" | "withdraw" | "blocked" | "send";

/** How long this contact's account waits for an invitation: its own number, or the instance's. */
function waitDaysOf(t: { invite_wait_days?: number | null }): number {
  return t.invite_wait_days && t.invite_wait_days > 0 ? t.invite_wait_days : CONNECTION_MAX_WAIT_DAYS;
}

function connectPhase(t: { degree: number | null; connection_requested_at: string | null; invite_withdrawn_at: string | null; invite_wait_days?: number | null }): ConnectPhase {
  if (t.degree === 1) return "connected";
  if (t.connection_requested_at && !t.invite_withdrawn_at) {
    return hoursSince(t.connection_requested_at) / 24 > waitDaysOf(t) ? "withdraw" : "waiting";
  }
  if (t.invite_withdrawn_at && hoursSince(t.invite_withdrawn_at) / 24 < REINVITE_BLOCK_DAYS) return "blocked";
  return "send";
}

/**
 * The window an email to this contact is timed by: the mailbox's, or the contact's own
 * working hours when the campaign asks for that and the contact's zone is known. Only the
 * timing moves. The daily cap and the pacing between sends stay on the mailbox's day, since
 * they are about what that mailbox has sent.
 */
function emailSendWindow(db: ReturnType<typeof getDb>, tr: TrackRun, mailbox: EmailAccountLimits): EmailAccountLimits {
  const row = db.prepare(`SELECT t.time_zone, w.send_in_recipient_tz FROM targets t, workflows w WHERE t.id = ? AND w.id = ?`)
    .get(tr.target_id, tr.workflow_id) as { time_zone: string | null; send_in_recipient_tz: number } | undefined;
  return effectiveSchedule(mailbox, row?.time_zone, row?.send_in_recipient_tz === 1);
}

/** What a step's choices for one contact hang on: the same for a retry, different for the next contact or step. */
function stepSeed(tr: TrackRun, step: WorkflowStep): string {
  return `${tr.id}:${step.id}`;
}

/** Who a LinkedIn step goes out from, for {{sender.name}}. The sign-in address is not the sender's to give out. */
function linkedinSender(db: ReturnType<typeof getDb>, accountId: string): OutreachSender {
  return { name: (db.prepare("SELECT name FROM accounts WHERE id = ?").get(accountId) as { name: string } | undefined)?.name ?? null, email: null };
}

/**
 * The template a step sends for this contact, from its pool. Only templates written for the
 * step's channel count. The pick is tied to the contact's place in the step, not rolled
 * afresh: a retry has to send the same text, or the already-sent check (which compares
 * text) would let a second, different message through.
 */
function pooledTemplate(db: ReturnType<typeof getDb>, step: WorkflowStep, channel: "linkedin" | "email", seed: string): Template | undefined {
  // Read exactly as it always was, and narrowed afterwards: the pick depends on the order
  // of this list, and a contact part-way through must be given the template it was before.
  const linked = (db.prepare("SELECT template_id FROM workflow_step_templates WHERE step_id = ?").all(step.id) as Array<{ template_id: string }>).map((row) => row.template_id);
  const ofChannel = db.prepare("SELECT 1 FROM templates WHERE id = ? AND channel = ?");
  const pool = linked.filter((id) => ofChannel.get(id, channel));
  const id = pool.length > 0 ? seededPick(seed, pool) : channel === "linkedin" ? step.template_id : null;
  return id ? (db.prepare("SELECT id, body, subject FROM templates WHERE id = ? AND channel = ?").get(id, channel) as Template | undefined) : undefined;
}

/** Write down what a step just did. One row per action that actually went out. */
function recordStepSend(
  db: ReturnType<typeof getDb>,
  tr: TrackRun,
  step: WorkflowStep,
  target: Target,
  action: "visit" | "connect" | "message" | "inmail" | "email",
  used: { emailAccountId?: string | null; templateId?: string | null; variantId?: string | null; emailJobId?: string | null } = {},
): void {
  // OR IGNORE: an email is one row however many times its (idempotent) send is replayed.
  db.prepare(`INSERT OR IGNORE INTO step_sends
      (id, workspace_id, run_id, workflow_id, step_id, target_id, channel, action, account_id, email_account_id, template_id, variant_id, email_job_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), target.workspace_id, tr.run_id, tr.workflow_id, step.id, target.id, action === "email" ? "email" : "linkedin", action,
      action === "email" ? null : tr.account_id, used.emailAccountId ?? null, used.templateId ?? null, used.variantId ?? null, used.emailJobId ?? null);
  // The contact's connection state is stored once and is now true for this account, so
  // a later campaign with several accounts keeps the contact with it. A visit leaves no
  // state behind, so it does not count as having written.
  if ((action === "connect" || action === "message" || action === "inmail") && tr.account_id !== NO_LINKEDIN_ACCOUNT) {
    db.prepare("UPDATE targets SET linkedin_account_id = ? WHERE id = ?").run(tr.account_id, target.id);
  }
}

async function executeStep(
  db: ReturnType<typeof getDb>,
  runId: string,
  tr: TrackRun,
  target: Target,
  steps: WorkflowStep[],
  accountId: string,
  accountLimits: AccountLimits,
  emailAccountId?: string | null,
  emailAccountLimits?: EmailAccountLimits | null,
  campaignPrompt?: string | null
): Promise<StepResult> {
  const stepIndex = tr.current_step;
  if (stepIndex >= steps.length) {
    db.prepare("UPDATE run_profile_tracks SET state = 'completed', last_step_at = datetime('now') WHERE id = ?").run(tr.id);
    return "done";
  }

  const suppression = findTargetSuppression(target.workspace_id, target.id);
  if (suppression) {
    log(db, runId, target.id, "warn", `${target.full_name ?? target.linkedin_url} is suppressed (${suppression.kind}: ${suppression.reason}) — unenrolling`);
    db.prepare("UPDATE run_profile_tracks SET state = 'skipped', error_message = ? WHERE run_profile_id = ? AND state NOT IN ('completed','failed','skipped')")
      .run(`Suppressed: ${suppression.reason}`, tr.run_profile_id);
    return "done";
  }

  // Auto-unenroll if lead has replied on either channel — mark ALL track-runs for this profile skipped
  const replyCheck = db.prepare("SELECT last_replied_at, email_replied_at FROM targets WHERE id = ?").get(target.id) as { last_replied_at: string | null; email_replied_at: string | null };
  if (replyCheck?.last_replied_at || replyCheck?.email_replied_at) {
    const channel = replyCheck.email_replied_at ? "email" : "LinkedIn";
    // A "no reply yet" gate counts this contact on its other side, and may have something
    // to do about it (a task for someone, a list). The contact leaves the campaign either way.
    const replyGate = nearestGate(db, steps, tr.current_step, "no_reply", true);
    if (replyGate && recordGateOutcome(db, { runId, workflowId: tr.workflow_id, targetId: target.id, runProfileId: tr.run_profile_id }, replyGate, false, replyGate.on_false, { overrule: true })) {
      runEffects(db, target.id, replyGate.on_false.effects);
    }
    log(db, runId, target.id, "info", `${target.full_name ?? target.linkedin_url} replied via ${channel} — unenrolling from workflow`);
    db.prepare(
      "UPDATE run_profile_tracks SET state = 'skipped', error_message = 'Lead replied' WHERE run_profile_id = ? AND state NOT IN ('completed', 'failed', 'skipped')"
    ).run(tr.run_profile_id);
    return "done";
  }

  const step = steps[stepIndex];
  const name = target.full_name ?? target.linkedin_url;

  try {
    if (step.step_type === "delay") {
      trAdvance(db, tr, steps);
      log(db, runId, target.id, "info", `Delay step passed for ${name}`);
      return "done";
    }

    // This contact has already had this step in this run. A sequence can be reordered
    // while people are part-way through it, which can put a step they have done in front
    // of them again; nothing is done on LinkedIn twice for it. (A connect step looks after
    // itself: it reads whether an invitation is out before it sends one.)
    if ((step.step_type === "visit" || step.step_type === "message" || step.step_type === "sales_inmail")
      && db.prepare("SELECT 1 FROM step_sends WHERE run_id = ? AND target_id = ? AND step_id = ? AND channel = 'linkedin' LIMIT 1").get(runId, target.id, step.id)) {
      log(db, runId, target.id, "info", `${name} has already had this step — not repeating it`);
      trAdvance(db, tr, steps);
      return "done";
    }

    // The step's own hours and days, inside its sender's. When the two never overlap the
    // step would wait for ever, so the sender's schedule is used and the campaign's log says so.
    const within = <T extends ScheduleConfig>(schedule: T): T => {
      const narrowed = withStepWindow(schedule, step);
      if (narrowed) return narrowed;
      if (!reportedEmptyWindows.has(step.id)) {
        reportedEmptyWindows.add(step.id);
        log(db, runId, null, "warn", `A step's sending window (${step.window_start ?? "any"}:00 to ${step.window_end ?? "any"}:00${step.window_days ? `, days ${step.window_days}` : ""}) never overlaps its sender's working hours — the sender's hours are being used for it instead`);
      }
      return schedule;
    };

    if (step.step_type === "visit") {
      // A visit is activity on the account like any other. It was the one LinkedIn step
      // that ignored the working schedule, so a visit queued behind a delay could fire at
      // 3am account time on a Sunday.
      if (!enforceSchedule(db, tr, runId, target.id, name, within(accountLimits))) return "done";
      db.prepare("UPDATE run_profile_tracks SET last_step_at = datetime('now') WHERE id = ?").run(tr.id);
      log(db, runId, target.id, "info", `Visiting ${name}`);
      const linkedinUrl = await getLinkedinUrl(db, target, accountId);
      const page = await getSessionPage(accountId);
      try { await visitProfile(page, linkedinUrl); } finally { await page.close(); }
      await saveSessionState(accountId);
      trAdvance(db, tr, steps);
      recordStepSend(db, tr, step, target, "visit");
      log(db, runId, target.id, "info", `Visited ${name}`);

    } else if (step.step_type === "connect") {
      // The acceptance checks are database reads, so they come BEFORE the schedule gate:
      // an accepted connection hands off to the next step whatever the hour, and a contact
      // still waiting is simply re-queued. (They used to sit behind the gate and log on
      // every pass — eight log rows a day per waiting contact, for nothing happening.)
      const freshTarget = db.prepare("SELECT * FROM targets WHERE id = ?").get(target.id) as Target;
      const phase = connectPhase({ ...freshTarget, invite_wait_days: tr.invite_wait_days });
      if (phase === "connected") {
        if (!freshTarget.connected_at) db.prepare("UPDATE targets SET connected_at = ? WHERE id = ?").run(nowIso(), target.id);
        log(db, runId, target.id, "info", `${name} already connected — skipping connect step`);
        trAdvance(db, tr, steps);
        return "done";
      }

      if (phase === "waiting") {
        // Acceptance is detected by the connections sync; this only re-reads its result.
        trWait(db, tr, CONNECTION_RECHECK_HOURS);
        return "done";
      }

      if (phase === "blocked") {
        // Only reached by a contact some earlier campaign gave up on. LinkedIn would refuse
        // the invitation, so nothing is attempted until it will take one.
        holdForReinviteBlock(db, runId, tr, target.id, name, freshTarget.invite_withdrawn_at!);
        return "done";
      }

      if (!enforceSchedule(db, tr, runId, target.id, name, within(accountLimits))) return "done";

      if (phase === "withdraw") {
        return await withdrawAndGiveUp(db, runId, tr, target, name, accountId, accountLimits, steps);
      }

      const note = step.connect_note?.trim()
        ? renderOutreachTemplate(step.connect_note, freshTarget, loadTargetCustomValues(db, target.workspace_id, target.id), { seed: stepSeed(tr, step), sender: linkedinSender(db, accountId) }).trim()
        : "";

      db.prepare("UPDATE run_profile_tracks SET last_step_at = datetime('now') WHERE id = ?").run(tr.id);
      log(db, runId, target.id, "info", `Sending connection request to ${name}`);
      const linkedinUrl = await getLinkedinUrl(db, target, accountId);
      const page = await getSessionPage(accountId);
      let outcome;
      try { outcome = await sendConnectionRequest(page, linkedinUrl, { note }); } finally { await page.close(); }
      await saveSessionState(accountId);
      db.prepare("UPDATE targets SET connection_requested_at = ?, invite_withdrawn_at = NULL WHERE id = ?").run(nowIso(), target.id);
      trWait(db, tr, CONNECTION_RECHECK_HOURS);
      db.prepare("UPDATE run_profile_tracks SET attempts = 0 WHERE id = ?").run(tr.id);
      recordStepSend(db, tr, step, target, "connect");
      if (outcome.noteSent && note) storeCampaignMessage(db, { workspaceId: target.workspace_id, accountId, targetId: target.id, text: note, kind: "note", runId, stepId: step.id });
      // An invitation went through, so whatever weekly limit LinkedIn reported has lifted.
      db.prepare("UPDATE accounts SET weekly_limit_hit_at = NULL WHERE id = ? AND weekly_limit_hit_at IS NOT NULL").run(accountId);
      log(db, runId, target.id, "info", `Connection request sent to ${name}${outcome.noteSent ? " with a note" : ""} — will recheck in ${CONNECTION_RECHECK_HOURS}h`);
      if (outcome.noteSkipped) {
        log(db, runId, target.id, "warn", `Connection request to ${name} went out without its note: ${outcome.noteSkipped}`);
      }

    } else if (step.step_type === "message") {
      // Schedule first: the enrichment below loads a Sales Navigator page, which is browser
      // activity and has no business happening outside the account's working hours.
      if (!enforceSchedule(db, tr, runId, target.id, name, within(accountLimits))) return "done";
      await ensureSalesNavEnriched(db, target, accountId);

      const freshTarget = db.prepare("SELECT * FROM targets WHERE id = ?").get(target.id) as Target;
      if (freshTarget.degree !== 1) {
        const requested = freshTarget.connection_requested_at;
        if (requested && hoursSince(requested) / 24 > waitDaysOf(tr)) {
          log(db, runId, target.id, "warn", `${name} never accepted — skipping message step`);
          trEndOrGate(db, tr, steps, "connected", "Never accepted connection");
          return "done";
        }
        log(db, runId, target.id, "info", `${name} not yet connected — rescheduling message in ${CONNECTION_RECHECK_HOURS}h`);
        trWait(db, tr, CONNECTION_RECHECK_HOURS);
        return "done";
      }

      let messageText = "";
      let usedTemplateId: string | null = null;
      if (step.ai_enabled) {
        if (!premium?.ai) {
          log(db, runId, target.id, "warn", `AI writer is unavailable in this build. Skipping ${name}`);
          trAdvance(db, tr, steps);
          return "done";
        }
        const agentCfgForMsg = withCampaignTone(db, tr.workflow_id, premium.ai.getAgentConfig(target.workspace_id));
        const resolvedMsgModel = step.ai_model || aiContextOf(db, tr.workflow_id).model || agentCfgForMsg.default_model;
        // Which provider writes it follows from the model, so this only asks whether any is
        // connected. The runner moves a contact past a step it cannot write, so naming the
        // wrong provider here would send someone to fix a key that was never missing.
        const aiReady = anyAiConnected(db, target.workspace_id);
        if (!aiReady || !resolvedMsgModel) {
          log(db, runId, target.id, "warn", `AI enabled on message step but no AI provider is connected, or no model is chosen — skipping ${name}`);
          trAdvance(db, tr, steps);
          return "done";
        }
        const loadedContact = premium.ai.getContactWithCompany(target.id);
        // With the contact's recent signals, when the campaign says the writer may open with one.
        const contactData = loadedContact ? withTriggers(db, tr.workflow_id, target.id, loadedContact) : loadedContact;
        if (!contactData) {
          log(db, runId, target.id, "warn", `Could not load contact data for AI message — skipping ${name}`);
          trAdvance(db, tr, steps);
          return "done";
        }
        log(db, runId, target.id, "info", `Generating AI message for ${name} with ${resolvedMsgModel}`);
        const msgPosition = step.message_position ?? 1;
        let previousMessageContext: { followupNumber: number; previousMessage: string } | undefined;
        if (msgPosition > 1 && tr.last_linkedin_message) {
          previousMessageContext = { followupNumber: msgPosition - 1, previousMessage: tr.last_linkedin_message };
        }
        const result = await premium.ai.writeLinkedInMessage({
          model: resolvedMsgModel,
          stepType: "message",
          stepPrompt: step.ai_prompt ?? "",
          maxWords: step.ai_max_words ?? undefined,
          language: step.ai_language ?? undefined,
          campaignPrompt: campaignPrompt ?? undefined,
          contact: contactData.contact,
          company: contactData.company,
          agentConfig: agentCfgForMsg,
          previousMessageContext,
          runId,
          targetId: target.id,
          stepId: step.id,
        });
        messageText = result.body;
      } else {
        const customVals = loadTargetCustomValues(db, target.workspace_id, target.id);
        const seed = stepSeed(tr, step);
        const sender = linkedinSender(db, accountId);
        const tmpl = pooledTemplate(db, step, "linkedin", seed);
        if (tmpl) { messageText = renderOutreachTemplate(tmpl.body, freshTarget, customVals, { seed, sender }); usedTemplateId = tmpl.id; }
        if (!messageText && step.message_body) messageText = renderOutreachTemplate(step.message_body, freshTarget, customVals, { seed, sender });
      }
      if (!messageText) {
        log(db, runId, target.id, "warn", `No message body for message step — skipping ${name}`);
        trAdvance(db, tr, steps);
        return "done";
      }

      db.prepare("UPDATE run_profile_tracks SET last_step_at = datetime('now') WHERE id = ?").run(tr.id);
      log(db, runId, target.id, "info", `Sending message to ${name}`);
      // Addressed by profile, not by name: the message goes to the member this URL
      // identifies, never to whoever a name search happens to list first.
      const linkedinUrl = await getLinkedinUrl(db, target, accountId);
      const page = await getSessionPage(accountId);
      let delivery;
      try { delivery = await sendMessage(page, linkedinUrl, messageText); } finally { await page.close(); }
      await saveSessionState(accountId);
      db.prepare("UPDATE targets SET message_sent_at = COALESCE(message_sent_at, ?) WHERE id = ?").run(nowIso(), target.id);
      trRecordContext(db, tr, { linkedinMessage: messageText });
      trAdvance(db, tr, steps);
      if (delivery === "sent") {
        emitDomainEvent({ workspaceId: target.workspace_id, type: "linkedin.message_sent", entityType: "contact", entityId: target.id, payload: { run_id: runId } });
        recordStepSend(db, tr, step, target, "message", { templateId: usedTemplateId });
        storeCampaignMessage(db, { workspaceId: target.workspace_id, accountId, targetId: target.id, text: messageText, runId, stepId: step.id });
        log(db, runId, target.id, "info", `Message sent to ${name}`);
      } else {
        // Not worded "Message sent": that prefix is what the daily message cap counts.
        log(db, runId, target.id, "info", `${name} already has this message from an earlier attempt — not sending it twice`);
      }

    } else if (step.step_type === "sales_inmail") {
      // Sales Navigator InMail — reaches NON-connections (no degree gate), needs a
      // subject + body, costs one InMail credit. Body config mirrors the message
      // step (AI writer OR templates OR raw body); subject comes from email_subject.
      if (!premium?.inmail) {
        log(db, runId, target.id, "warn", `Sales Nav InMail is not implemented in this build. Skipping ${name}`);
        trAdvance(db, tr, steps);
        return "done";
      }
      await ensureSalesNavEnriched(db, target, accountId);
      if (!enforceSchedule(db, tr, runId, target.id, name, within(accountLimits))) return "done";

      const freshTarget = db.prepare("SELECT * FROM targets WHERE id = ?").get(target.id) as Target;
      if (!freshTarget.sales_nav_url) {
        log(db, runId, target.id, "warn", `${name} has no Sales Nav URL — cannot send InMail, skipping`);
        trSkip(db, tr, "No Sales Nav URL for InMail");
        return "done";
      }

      let inmailBody = "";
      let inmailSubject = "";
      let usedTemplateId: string | null = null;
      if (step.ai_enabled) {
        if (!premium?.ai) {
          log(db, runId, target.id, "warn", `AI writer is unavailable in this build. Skipping ${name}`);
          trAdvance(db, tr, steps);
          return "done";
        }
        const agentCfgForMsg = withCampaignTone(db, tr.workflow_id, premium.ai.getAgentConfig(target.workspace_id));
        const resolvedMsgModel = step.ai_model || aiContextOf(db, tr.workflow_id).model || agentCfgForMsg.default_model;
        // Which provider writes it follows from the model, so this only asks whether any is
        // connected. The runner moves a contact past a step it cannot write, so naming the
        // wrong provider here would send someone to fix a key that was never missing.
        const aiReady = anyAiConnected(db, target.workspace_id);
        if (!aiReady || !resolvedMsgModel) {
          log(db, runId, target.id, "warn", `AI enabled on InMail step but no AI provider is connected, or no model is chosen — skipping ${name}`);
          trAdvance(db, tr, steps);
          return "done";
        }
        const loadedContact = premium.ai.getContactWithCompany(target.id);
        // With the contact's recent signals, when the campaign says the writer may open with one.
        const contactData = loadedContact ? withTriggers(db, tr.workflow_id, target.id, loadedContact) : loadedContact;
        if (!contactData) {
          log(db, runId, target.id, "warn", `Could not load contact data for AI InMail — skipping ${name}`);
          trAdvance(db, tr, steps);
          return "done";
        }
        log(db, runId, target.id, "info", `Generating AI InMail for ${name} with ${resolvedMsgModel}`);
        const msgPosition = step.message_position ?? 1;
        let previousMessageContext: { followupNumber: number; previousMessage: string } | undefined;
        if (msgPosition > 1 && tr.last_linkedin_message) {
          previousMessageContext = { followupNumber: msgPosition - 1, previousMessage: tr.last_linkedin_message };
        }
        const result = await premium.ai.writeSalesInMail({
          model: resolvedMsgModel,
          stepType: "sales_inmail",
          stepPrompt: step.ai_prompt ?? "",
          maxWords: step.ai_max_words ?? undefined,
          language: step.ai_language ?? undefined,
          campaignPrompt: campaignPrompt ?? undefined,
          contact: contactData.contact,
          company: contactData.company,
          agentConfig: agentCfgForMsg,
          previousMessageContext,
          runId,
          targetId: target.id,
          stepId: step.id,
        });
        inmailBody = result.body;
        inmailSubject = result.subject;
      } else {
        const customVals = loadTargetCustomValues(db, target.workspace_id, target.id);
        const seed = stepSeed(tr, step);
        const sender = linkedinSender(db, accountId);
        const tmpl = pooledTemplate(db, step, "linkedin", seed);
        if (tmpl) { inmailBody = renderOutreachTemplate(tmpl.body, freshTarget, customVals, { seed, sender }); usedTemplateId = tmpl.id; }
        if (!inmailBody && step.message_body) inmailBody = renderOutreachTemplate(step.message_body, freshTarget, customVals, { seed, sender });
        inmailSubject = renderOutreachTemplate(step.email_subject ?? "", freshTarget, customVals, { seed: `${seed}:subject`, sender }).trim();
      }
      if (!inmailBody) {
        log(db, runId, target.id, "warn", `No body for InMail step — skipping ${name}`);
        trAdvance(db, tr, steps);
        return "done";
      }
      if (!inmailSubject) {
        log(db, runId, target.id, "warn", `No subject for InMail step (required) — skipping ${name}`);
        trAdvance(db, tr, steps);
        return "done";
      }

      db.prepare("UPDATE run_profile_tracks SET last_step_at = datetime('now') WHERE id = ?").run(tr.id);
      log(db, runId, target.id, "info", `Sending InMail to ${name}`);
      const page = await getSessionPage(accountId);
      try {
        await premium.inmail.sendInMail(page, freshTarget.sales_nav_url, inmailSubject, inmailBody);
      } finally {
        await page.close();
      }
      await saveSessionState(accountId);
      db.prepare("UPDATE targets SET inmail_sent_at = ?, message_sent_at = COALESCE(message_sent_at, ?) WHERE id = ?").run(nowIso(), nowIso(), target.id);
      trRecordContext(db, tr, { linkedinMessage: inmailBody });
      trAdvance(db, tr, steps);
      recordStepSend(db, tr, step, target, "inmail", { templateId: usedTemplateId });
      storeCampaignMessage(db, { workspaceId: target.workspace_id, accountId, targetId: target.id, text: inmailBody, subject: inmailSubject, kind: "inmail", runId, stepId: step.id });
      log(db, runId, target.id, "info", `InMail sent to ${name}`);

    } else if (step.step_type === "email") {
      await ensureApolloEnriched(db, target, runId);

      if (!emailAccountId || !emailAccountLimits) {
        log(db, runId, target.id, "warn", `Email step skipped — no email account configured on this run`);
        trAdvance(db, tr, steps);
        return "done";
      }

      // Checked here, first, rather than left to surface as a SenderPausedError out of
      // sendEmailDurably(): a paused or disconnected mailbox holds every contact the same
      // way regardless, so there is nothing to gain by rendering the email (AI or
      // template), running the spam filter, and running the daily-limit guard query only
      // to discover it here. With a large backlog held on one paused mailbox, that was
      // real synchronous work repeated for every contact, every tick.
      const senderHealth = db.prepare(
        "SELECT paused_at, paused_reason, disconnected_at, disconnect_reason FROM email_accounts WHERE id = ?"
      ).get(emailAccountId) as { paused_at: string | null; paused_reason: string | null; disconnected_at: string | null; disconnect_reason: string | null } | undefined;
      if (senderHealth?.disconnected_at || senderHealth?.paused_at) {
        const msg = senderHealth.disconnected_at
          ? (senderHealth.disconnect_reason ?? "The mailbox cannot sign in to its mail server")
          : (senderHealth.paused_reason ?? "Sender is paused by the health policy");
        log(db, runId, target.id, "warn", `Sending mailbox is paused (${msg}) — holding ${name} until it resumes`);
        trWait(db, tr, 1);
        return "done";
      }

      const sendWindow = within(emailSendWindow(db, tr, emailAccountLimits));
      if (!enforceSchedule(db, tr, runId, target.id, name, sendWindow)) return "done";

      const freshTarget = db.prepare("SELECT * FROM targets WHERE id = ?").get(target.id) as Target;
      if (!freshTarget.email) {
        // No email even after Apollo enrichment — skip only this email track
        log(db, runId, target.id, "warn", `${name} has no email address — skipping email track`);
        trEndOrGate(db, tr, steps, "verified_email", "No email address found");
        return "done";
      }
      if (freshTarget.email_status === "invalid") {
        log(db, runId, target.id, "warn", `${name} has an invalid email address — unenrolling email track`);
        trEndOrGate(db, tr, steps, "verified_email", "Email bounced — invalid address");
        return "done";
      }
      if (freshTarget.email_status === "catchall") {
        log(db, runId, target.id, "warn", `${name}'s domain accepts all addresses — unenrolling email track`);
        trEndOrGate(db, tr, steps, "verified_email", "Catch-all domain — do not send");
        return "done";
      }
      // Just-in-time verification. This is the ONLY place an address earns "verified": it runs
      // a real SMTP RCPT probe, unlike the bulk queue, which can only rule addresses out.
      // Anything not already probed is probed here, immediately before the send that would
      // otherwise generate the bounce. A proven-dead mailbox or a catch-all domain goes on the
      // do-not-send list and the track is unenrolled; only an inconclusive result is sent to.
      //
      // An inconclusive verdict leaves the status at 'unverified', so without a throttle every
      // follow-up in a sequence would re-run the same 8s SMTP probe against the same mailbox.
      // `email_verified_at` records when the address was last CHECKED (whatever the outcome),
      // and a check inside the window is not repeated.
      // SQLite's datetime('now') is UTC in "YYYY-MM-DD HH:MM:SS" form, which Date.parse would
      // otherwise read as local time. Values already written as ISO are left alone.
      const lastChecked = freshTarget.email_verified_at
        ? Date.parse(/[TZ]/.test(freshTarget.email_verified_at) ? freshTarget.email_verified_at : `${freshTarget.email_verified_at.replace(" ", "T")}Z`)
        : NaN;
      const recentlyChecked = Number.isFinite(lastChecked) && Date.now() - lastChecked < EMAIL_RECHECK_INTERVAL_MS;
      // `checked` counts as not-yet-probed: the bulk queue can only confirm the domain, so an
      // address it passed still needs the RCPT probe here. Without this a bulk check would
      // silently switch off pre-send verification for every contact it touched.
      if (needsPreSendVerification(freshTarget.email_status) && !recentlyChecked) {
        const senderRow = db.prepare("SELECT from_email FROM email_accounts WHERE workspace_id = ? AND is_verified = 1 AND from_email IS NOT NULL ORDER BY created_at LIMIT 1").get(target.workspace_id) as { from_email: string } | undefined;
        const verdict = await verifyEmailAddress(freshTarget.email, { fromEmail: senderRow?.from_email });
        db.prepare("UPDATE targets SET email_status = ?, email_verified_at = datetime('now') WHERE id = ?").run(emailStatusFor(verdict.status), target.id);
        const source = suppressionSourceFor(verdict.status);
        if (source) {
          addSuppression({ workspaceId: target.workspace_id, kind: "email", value: freshTarget.email, reason: `Email verification: ${verdict.reason}`, source, targetId: target.id });
          log(db, runId, target.id, "warn", `${name}'s email failed verification (${verdict.reason}) — added to do-not-send, unenrolling email track`);
          trEndOrGate(db, tr, steps, "verified_email", source === "catchall" ? "Catch-all domain — do not send" : "Email failed verification — invalid address");
          return "done";
        }
      }
      if (freshTarget.company_id) {
        const company = db.prepare("SELECT email_domain_invalid FROM companies WHERE id = ?").get(freshTarget.company_id) as { email_domain_invalid: number } | undefined;
        if (company?.email_domain_invalid) {
          log(db, runId, target.id, "warn", `${name}'s company email domain is flagged invalid — unenrolling email track`);
          trEndOrGate(db, tr, steps, "verified_email", "Email domain invalid — company flagged");
          return "done";
        }
      }

      let emailSubject = "";
      let emailBody = "";
      let emailVariantId: string | null = null;
      let emailTemplateId: string | null = null;
      if (step.ai_enabled) {
        if (!premium?.ai) {
          log(db, runId, target.id, "warn", `AI writer is unavailable in this build. Skipping ${name}`);
          trAdvance(db, tr, steps);
          return "done";
        }
        const agentCfgForEmail = withCampaignTone(db, tr.workflow_id, premium.ai.getAgentConfig(target.workspace_id));
        const resolvedEmailModel = step.ai_model || aiContextOf(db, tr.workflow_id).model || agentCfgForEmail.default_model;
        const aiReady = anyAiConnected(db, target.workspace_id);
        if (!aiReady || !resolvedEmailModel) {
          log(db, runId, target.id, "warn", `AI enabled on email step but no AI provider is connected, or no model is chosen — skipping ${name}`);
          trAdvance(db, tr, steps);
          return "done";
        }
        const loadedContact = premium.ai.getContactWithCompany(target.id);
        // With the contact's recent signals, when the campaign says the writer may open with one.
        const contactData = loadedContact ? withTriggers(db, tr.workflow_id, target.id, loadedContact) : loadedContact;
        if (!contactData) {
          log(db, runId, target.id, "warn", `Could not load contact data for AI email — skipping ${name}`);
          trAdvance(db, tr, steps);
          return "done";
        }
        log(db, runId, target.id, "info", `Generating AI email for ${name} with ${resolvedEmailModel}`);
        const emailPosition = step.email_position ?? 1;
        let followupContext: { followupNumber: number; previousSubject: string; previousBody: string } | undefined;
        if (emailPosition > 1 && (tr.last_email_subject || tr.last_email_body)) {
          followupContext = {
            followupNumber: emailPosition - 1,
            previousSubject: tr.last_email_subject ?? "",
            previousBody: tr.last_email_body ?? "",
          };
        }
        const result = await premium.ai.writeEmail({
          model: resolvedEmailModel,
          stepType: "email",
          stepPrompt: step.ai_prompt ?? "",
          maxWords: step.ai_max_words ?? undefined,
          language: step.ai_language ?? undefined,
          campaignPrompt: campaignPrompt ?? undefined,
          contact: contactData.contact,
          company: contactData.company,
          agentConfig: agentCfgForEmail,
          followupContext,
          replyContext: tr.pending_reply_context ?? undefined,
          runId,
          targetId: target.id,
          stepId: step.id,
        });
        emailSubject = result.subject;
        emailBody = result.body;
        // One-shot: consume the OOO reply context so later follow-ups don't re-acknowledge it
        if (tr.pending_reply_context) {
          db.prepare("UPDATE run_profile_tracks SET pending_reply_context = NULL WHERE id = ?").run(tr.id);
        }
      } else {
        const customVals = loadTargetCustomValues(db, target.workspace_id, target.id);
        const emailVariants = db.prepare("SELECT id, subject, body, disabled_at, weight FROM workflow_step_email_variants WHERE step_id = ? ORDER BY position").all(step.id) as Array<{ id: string; subject: string; body: string; weight: number | null; disabled_at: string | null }>;
        const versions: Array<{ id: string | null; subject: string; body: string; paused: boolean; weight: number | null }> = [
          { id: null, subject: step.email_subject ?? "", body: step.email_body ?? "", paused: Boolean(step.email_control_disabled), weight: step.email_control_weight ?? null },
          ...emailVariants.map((variant) => ({ ...variant, paused: Boolean(variant.disabled_at) })),
        ];
        // Once a winner is picked the others are paused. Should every version somehow be
        // paused, all of them send: a step that can send nothing is worse than one that
        // ignores a stale choice.
        const sending = versions.filter((version) => !version.paused);
        const candidates = sending.length > 0 ? sending : versions;
        const seed = stepSeed(tr, step);
        const sender = senderOf(db.prepare("SELECT from_name, name, from_email FROM email_accounts WHERE id = ?").get(emailAccountId) as { from_name: string | null; name: string; from_email: string } | undefined);
        // A step with a pool of email templates sends each contact one of those, in place of
        // its own versions. A template with no subject of its own goes out under the step's.
        const pooled = pooledTemplate(db, step, "email", `${seed}:pool`);
        // In proportion to each version's weight. With no weights, or all the same, this is
        // the pick it always was.
        const chosen = pooled
          ? { id: null, subject: pooled.subject?.trim() ? pooled.subject : step.email_subject ?? "", body: pooled.body }
          : seededWeightedPick(seed, candidates, candidates.map((version) => version.weight));
        emailVariantId = chosen.id;
        emailTemplateId = pooled?.id ?? null;
        emailSubject = renderOutreachTemplate(chosen.subject, freshTarget, customVals, { seed: `${seed}:subject`, sender });
        // {{unsubscribe}} is left in place: it becomes a link when the email is sent.
        emailBody = renderOutreachTemplate(chosen.body, freshTarget, customVals, { seed, keep: EMAIL_TAGS, sender });
      }

      if (!emailBody) {
        log(db, runId, target.id, "warn", `No email body for email step — skipping ${name}`);
        trAdvance(db, tr, steps);
        return "done";
      }

      // The campaign's spam filter: what was written is scanned, and in remove mode cleaned,
      // before the signature is added (a signature is the sender's own) and before it is
      // recorded as what this contact was sent, so a follow-up sees the words that went out.
      const spam = applySpamFilter(spamModeOf(db, target.workspace_id, tr.workflow_id), { subject: emailSubject, body: emailBody });
      const spamLine = spamLogLine(spam, name);
      if (spamLine) log(db, runId, target.id, spam.clean && spam.clean.left.length === 0 ? "info" : "warn", spamLine);
      emailSubject = spam.subject;
      emailBody = spam.body;

      const emailAccount = db.prepare("SELECT * FROM email_accounts WHERE id = ?").get(emailAccountId) as {
        id: string; from_email: string; from_name: string | null; reply_to: string | null;
        smtp_host: string; smtp_port: number; smtp_secure: number;
        username: string; password: string; signature: string | null; signature_first_only: number | null;
      } | undefined;

      if (!emailAccount) {
        log(db, runId, target.id, "error", `Email account ${emailAccountId} not found`);
        trFail(db, tr, "Email account missing");
        return "done";
      }

      // Last-line-of-defense: re-check the daily limit for this email account against ground-truth
      // (matched by run_profiles.email_account_id, the actual sender). If any prior gate is buggy,
      // this catches the overshoot and reschedules instead of sending.
      const guardDay = localDayBoundsUtc(emailAccountLimits.timezone);
      const sentTodayActual = (db.prepare(
        `SELECT COUNT(*) as c FROM logs l
         WHERE l.message LIKE 'Email sent%'
         AND l.created_at >= ? AND l.created_at < ?
         AND EXISTS (
           SELECT 1 FROM run_profiles rp
           WHERE rp.run_id = l.run_id AND rp.target_id = l.target_id
           AND rp.email_account_id = ?
         )`
      ).get(guardDay.start, guardDay.end, emailAccountId) as { c: number }).c;
      const hardLimit = effectiveEmailLimit(emailAccountLimits);
      if (sentTodayActual >= hardLimit) {
        log(db, runId, target.id, "warn", `Daily limit guard tripped for ${emailAccountId} (${sentTodayActual}/${hardLimit}) — rescheduling ${name} to tomorrow`);
        trReschedule(db, tr, rescheduleToTomorrow(sendWindow));
        return "done";
      }

      // Rate, not just volume: keep this account's sends spaced across the working window
      // rather than racing to exhaust the daily cap in one burst.
      const paceUntil = emailPaceGate(db, emailAccountId, emailAccountLimits, sentTodayActual, hardLimit);
      if (paceUntil) {
        log(db, runId, target.id, "info", `Pacing ${name} — next send window for ${emailAccountId} at ${paceUntil}`);
        trReschedule(db, tr, paceUntil);
        return "done";
      }

      // Step-level signature takes precedence; null means fall back to email account default,
      // which a mailbox can keep to the first email it sends the contact in this campaign.
      const finalEmailBody = withSignature(emailBody, campaignSignature(db, emailAccount, step.email_signature, runId, target.id));
      // A follow-up marked "same thread" goes out as a reply to what this campaign has
      // already sent this contact from this mailbox, so it lands in that conversation. The
      // subject becomes "Re: <first subject>" whatever the step (or the AI) wrote: mail
      // clients split a thread on a changed subject. With nothing sent before, it is simply
      // the first email.
      const thread = step.email_in_thread === 1
        ? threadOnto(db.prepare(`SELECT sm.message_id, sm.subject FROM sent_messages sm JOIN email_jobs j ON j.id = sm.job_id
            WHERE j.run_id = ? AND j.target_id = ? AND j.source = 'campaign' AND j.email_account_id = ?
            ORDER BY datetime(sm.accepted_at), sm.rowid`).all(runId, target.id, emailAccountId) as Array<{ message_id: string; subject: string }>)
        : null;
      if (thread) emailSubject = thread.subject;
      db.prepare("UPDATE run_profile_tracks SET last_step_at = datetime('now') WHERE id = ?").run(tr.id);
      log(db, runId, target.id, "info", `Sending email to ${name} <${freshTarget.email}>`);
      const receipt = await sendEmailDurably({
        workspaceId: target.workspace_id,
        emailAccountId,
        idempotencyKey: `campaign:${runId}:${tr.id}:${step.id}`,
        source: "campaign",
        replyToMessageId: thread?.replyToMessageId,
        references: thread?.references,
        targetId: target.id,
        runId,
        stepId: step.id,
        variantId: emailVariantId ?? undefined,
        to: freshTarget.email,
        subject: emailSubject,
        body: finalEmailBody,
        deliveryMode: step.email_delivery_mode === "enhanced" ? "enhanced" : "plain",
        trackOpens: step.email_delivery_mode === "enhanced" && step.email_track_opens === 1,
        trackClicks: step.email_delivery_mode === "enhanced" && step.email_track_clicks === 1,
      });
      trRecordContext(db, tr, { emailSubject, emailBody });
      trAdvance(db, tr, steps);
      recordStepSend(db, tr, step, target, "email", { emailAccountId, variantId: emailVariantId, templateId: emailTemplateId, emailJobId: receipt.jobId });
      log(db, runId, target.id, "info", `Email sent to ${name}`);
    }

  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof WeeklyLimitError) {
      // LinkedIn's weekly limit belongs to the account, not to this campaign. Pausing the
      // campaign (as this used to) also stopped its email, its messages to people already
      // connected, and every contact assigned to another account. Only new invitations
      // from this account wait; one is tried again after the hold.
      holdInvitationsForWeeklyLimit(db, accountId, runId, tr, target.id, name, accountLimits);
      return "done";
    }
    if (err instanceof AlreadyConnectedError) {
      log(db, runId, target.id, "info", `${name} already connected — advancing`);
      db.prepare("UPDATE targets SET degree = 1, connected_at = COALESCE(connected_at, ?) WHERE id = ?").run(nowIso(), target.id);
      trAdvance(db, tr, steps);
      return "done";
    }
    if (err instanceof PendingInviteError) {
      log(db, runId, target.id, "info", `${name} invite already pending — will recheck`);
      // Also when our record says the last one was withdrawn: LinkedIn shows one out now.
      if (!target.connection_requested_at || target.invite_withdrawn_at) {
        db.prepare("UPDATE targets SET connection_requested_at = ?, invite_withdrawn_at = NULL WHERE id = ?").run(nowIso(), target.id);
      }
      trWait(db, tr, CONNECTION_RECHECK_HOURS);
      return "done";
    }
    // The mailbox is paused — manually, or by the bounce/complaint policy. That says nothing
    // about this contact, so the track is HELD rather than failed. Failing it burned contacts
    // (they never get a later attempt) for a condition that clears as soon as the mailbox is
    // resumed, and it read as a per-contact send error in the run log, which is misleading.
    if (err instanceof SenderPausedError) {
      log(db, runId, target.id, "warn", `Sending mailbox is paused (${msg}) — holding ${name} until it resumes`);
      trWait(db, tr, 1);
      return "done";
    }
    // The workspace's AI budget for the month is used up. Like a paused mailbox, that says
    // nothing about this contact: the step is HELD and tried again each hour, and runs as
    // soon as the budget is raised or the month turns. Steps not written by AI never get here.
    if (err instanceof AiBudgetReachedError) {
      log(db, runId, target.id, "warn", `AI writing is paused (${msg}) — holding ${name} until it resumes`);
      trWait(db, tr, 1);
      return "done";
    }
    // On the do-not-send list. Permanent for this channel, but it is a deliberate exclusion,
    // not a failure — 'skipped' is what the UI and analytics read as "we chose not to send".
    if (err instanceof RecipientSuppressedError) {
      log(db, runId, target.id, "warn", `${name} is suppressed (${msg}) — unenrolling email track`);
      trSkip(db, tr, msg);
      return "done";
    }
    // The account is signed out. Nothing is wrong with this contact, so the track is left
    // exactly as it is and the account is flagged; the tick then holds every LinkedIn step
    // for it until someone signs back in. Failing the contact here is what turned one
    // expired session into a campaign's worth of "failed" contacts.
    if (err instanceof SessionExpiredError) {
      log(db, runId, null, "error", "The LinkedIn account's session has expired — sign it in again on the LinkedIn accounts page. LinkedIn steps are on hold until then; email steps continue.");
      await markNeedsReauth(accountId).catch(() => {});
      return "session-expired";
    }
    // Paused between the start of this pass and this step. The contact stays exactly as
    // it is and runs on the first pass after the account is resumed.
    if (err instanceof AccountPausedError) return "account-held";
    // The account's proxy is not answering. The session is never tried without it, and
    // the contact has done nothing wrong: hold the account for half an hour and say so on it.
    if (err instanceof ProxyUnavailableError) {
      holdAccountForProxy(db, accountId, runId, msg);
      return "account-held";
    }
    // LinkedIn shows an invitation to this member as withdrawn, and this app has no record
    // of it (taken back by hand, or by URL through the test endpoint) or its record is
    // older than LinkedIn's block turned out to be. Same rule as for a withdrawal of our
    // own: note it, and wait the block out rather than write the contact off.
    if (err instanceof InviteBlockedError) {
      const seenAt = nowIso();
      db.prepare("UPDATE targets SET invite_withdrawn_at = ? WHERE id = ?").run(seenAt, target.id);
      holdForReinviteBlock(db, runId, tr, target.id, name, seenAt);
      return "done";
    }
    // LinkedIn offers no way to invite this member. A property of the profile, not a fault.
    if (err instanceof ConnectUnavailableError) {
      log(db, runId, target.id, "warn", `Cannot connect with ${name}: ${msg}`);
      trSkip(db, tr, msg);
      return "done";
    }
    // The profile says they are not a connection, whatever our records claimed. LinkedIn is
    // right: correct the record. A pending invitation keeps waiting on the usual clock;
    // anything else means the request was declined, withdrawn or never accepted.
    if (err instanceof NotConnectedError) {
      if (err.relation === "pending") {
        db.prepare("UPDATE targets SET degree = ?, connected_at = NULL, connection_requested_at = COALESCE(connection_requested_at, ?) WHERE id = ?")
          .run(err.degree, nowIso(), target.id);
        log(db, runId, target.id, "info", `${name}'s connection request is still pending on LinkedIn — holding the message`);
        trWait(db, tr, CONNECTION_RECHECK_HOURS);
      } else {
        db.prepare("UPDATE targets SET degree = ?, connected_at = NULL WHERE id = ?").run(err.degree, target.id);
        log(db, runId, target.id, "warn", `${name} is not a LinkedIn connection — skipping the message`);
        trEndOrGate(db, tr, steps, "connected", "Not connected on LinkedIn");
      }
      return "done";
    }
    // They have written back. Same outcome as a reply detected any other way: every track
    // for this contact stops and a person takes it from here.
    if (err instanceof RecipientRepliedError) {
      const repliedAt = nowIso();
      db.prepare("UPDATE targets SET last_replied_at = COALESCE(last_replied_at, ?) WHERE id = ?").run(repliedAt, target.id);
      db.prepare(
        "UPDATE run_profile_tracks SET state = 'skipped', error_message = 'Lead replied' WHERE run_profile_id IN (SELECT id FROM run_profiles WHERE target_id = ?) AND state NOT IN ('completed', 'failed', 'skipped')"
      ).run(target.id);
      emitDomainEvent({ workspaceId: target.workspace_id, type: "reply.received", entityType: "target", entityId: target.id, payload: { channel: "linkedin", replied_at: repliedAt, source: "conversation_check", run_id: runId } });
      log(db, runId, target.id, "info", `${name} has replied on LinkedIn — message not sent, unenrolling from workflow`);
      return "done";
    }
    // Send was pressed and LinkedIn never showed the message. Failed outright, never
    // retried: it may have been delivered, and a second copy is worse than a stall.
    if (err instanceof MessageUnconfirmedError) {
      log(db, runId, target.id, "error", `Message to ${name} could not be confirmed: ${msg}`);
      trFail(db, tr, msg);
      return "done";
    }
    // Anything else on a LinkedIn browser step gets a bounded number of retries first.
    // Everything that reaches this point failed BEFORE an irreversible click was confirmed
    // (a connect that did send shows as Pending on the retry and is recorded then).
    if (isLinkedinBrowserStep(step) && tr.attempts < STEP_RETRY_DELAYS_MIN.length) {
      const delayMin = STEP_RETRY_DELAYS_MIN[tr.attempts];
      db.prepare("UPDATE run_profile_tracks SET attempts = attempts + 1, next_step_at = ? WHERE id = ?")
        .run(new Date(Date.now() + delayMin * 60_000).toISOString(), tr.id);
      log(db, runId, target.id, "warn", `Error on ${name}: ${msg.split("\n")[0]} — retrying in ${delayMin} min (attempt ${tr.attempts + 1} of ${STEP_RETRY_DELAYS_MIN.length + 1} failed)`);
      return "browser-error";
    }
    log(db, runId, target.id, "error", `Error on ${name}: ${msg}`);
    trFail(db, tr, msg);
    return isLinkedinBrowserStep(step) ? "browser-error" : "done";
  }
  return "done";
}

/** Park a connect step until LinkedIn will take a new invitation to a member whose last
 *  one was withdrawn at `withdrawnAt`. */
function holdForReinviteBlock(db: ReturnType<typeof getDb>, runId: string, tr: TrackRun, targetId: string, name: string, withdrawnAt: string) {
  const until = new Date(parseStoredTime(withdrawnAt) + REINVITE_BLOCK_DAYS * 86_400_000).toISOString();
  log(db, runId, targetId, "info", `An invitation to ${name} was withdrawn recently and LinkedIn will not take another yet — holding the connect step until ${until.slice(0, 10)}`);
  trReschedule(db, tr, until);
}

/**
 * The connect step's wait has run out: withdraw the invitation, then give up on the contact.
 *
 * The contact's outcome is the same whatever happens here — they did not accept, so the
 * track is skipped. What varies is whether the invitation could be taken back, and that is
 * only ever recorded once LinkedIn's profile no longer shows it:
 *
 *  - withdrawn: stamped on the contact, so no connect step invites them again while
 *    LinkedIn is still refusing a new invitation;
 *  - nothing pending on the profile: nothing to do. When LinkedIn shows the invitation as
 *    already withdrawn (an earlier attempt of ours that could not be confirmed, or someone
 *    doing it by hand) that is recorded too; when it is simply gone — declined, expired, or
 *    never sent — nothing is;
 *  - a page that would not load or a click LinkedIn ignored: retried on the usual backoff,
 *    and once the retries are spent the contact is still skipped — a failed clean-up must
 *    not turn "did not accept" into "failed";
 *  - LinkedIn reporting the withdrawal and then still showing the invitation: not recorded
 *    as a withdrawal, looked at again tomorrow (when it may read as withdrawn after all),
 *    and noted in the ledger so every other withdrawal on the account waits until then.
 *
 * A signed-out session and a contact who turns out to have accepted are rethrown: the
 * step's own handlers already hold the track, or move it on, for those.
 */
async function withdrawAndGiveUp(
  db: ReturnType<typeof getDb>,
  runId: string,
  tr: TrackRun,
  target: Target,
  name: string,
  accountId: string,
  schedule: ScheduleConfig,
  steps: WorkflowStep[],
): Promise<StepResult> {
  const waitDays = waitDaysOf(tr);
  const reason = `Did not accept connection after ${waitDays} days`;
  db.prepare("UPDATE run_profile_tracks SET last_step_at = datetime('now') WHERE id = ?").run(tr.id);
  try {
    const linkedinUrl = await getLinkedinUrl(db, target, accountId);
    const page = await getSessionPage(accountId);
    try { await withdrawInvitation(page, linkedinUrl); } finally { await page.close(); }
    await saveSessionState(accountId);
  } catch (err) {
    if (err instanceof SessionExpiredError || err instanceof AlreadyConnectedError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof NoPendingInviteError) {
      if (err.alreadyWithdrawn) db.prepare("UPDATE targets SET invite_withdrawn_at = ? WHERE id = ?").run(nowIso(), target.id);
      log(db, runId, target.id, "warn", `${name} did not accept after ${waitDays} days — skipping (${err.alreadyWithdrawn ? "the invitation was already withdrawn on LinkedIn" : "no invitation left on LinkedIn to withdraw"})`);
      trEndOrGate(db, tr, steps, "connected", reason);
      return "done";
    }
    const unconfirmed = err instanceof WithdrawUnconfirmedError;
    if (unconfirmed) recordWithdrawal(db, { accountId, targetId: target.id, source: "campaign", outcome: "unconfirmed", detail: msg });
    if (tr.attempts < STEP_RETRY_DELAYS_MIN.length) {
      // LinkedIn said it was done and it was not: asking again in half an hour gets the
      // same answer. Tomorrow it either reads as withdrawn after all, or can be tried anew.
      const delayMin = STEP_RETRY_DELAYS_MIN[tr.attempts];
      const retryAt = unconfirmed ? rescheduleToTomorrow(schedule) : new Date(Date.now() + delayMin * 60_000).toISOString();
      db.prepare("UPDATE run_profile_tracks SET attempts = attempts + 1, next_step_at = ? WHERE id = ?").run(retryAt, tr.id);
      log(db, runId, target.id, "warn", `Could not withdraw the invitation to ${name}: ${msg.split("\n")[0]} — ${unconfirmed ? "checking again tomorrow" : `retrying in ${delayMin} min`}`);
      return "done";
    }
    log(db, runId, target.id, "error", `${name} did not accept after ${waitDays} days — skipping. The invitation could not be withdrawn and is still pending on LinkedIn: ${msg.split("\n")[0]}`);
    trEndOrGate(db, tr, steps, "connected", reason);
    return "done";
  }
  db.prepare("UPDATE targets SET invite_withdrawn_at = ? WHERE id = ?").run(nowIso(), target.id);
  // This row is what the account's daily withdrawal cap counts.
  recordWithdrawal(db, { accountId, targetId: target.id, source: "campaign", outcome: "withdrawn" });
  log(db, runId, target.id, "info", `Invitation withdrawn — ${name} did not accept after ${waitDays} days`);
  trEndOrGate(db, tr, steps, "connected", reason);
  return "done";
}

/** The proxy did not answer: note it on the account, tell the workspace once a day, and come back later. */
function holdAccountForProxy(db: ReturnType<typeof getDb>, accountId: string, runId: string, detail: string): void {
  const account = db.prepare("SELECT workspace_id, name FROM accounts WHERE id = ?").get(accountId) as { workspace_id: string | null; name: string } | undefined;
  db.prepare("UPDATE accounts SET session_error = ? WHERE id = ?").run(detail.slice(0, 300), accountId);
  // The account is held, not the contact: every LinkedIn step of it stays due and waits.
  holdForProxy(accountId);
  log(db, runId, null, "error", `The LinkedIn account's proxy is not answering — its LinkedIn steps wait ${PROXY_RETRY_MINUTES} minutes and try again. Nothing is sent without the proxy.`);
  if (account?.workspace_id) {
    notify({
      workspaceId: account.workspace_id, kind: "linkedin.proxy_unreachable", tone: "bad",
      title: `The proxy for ${account.name} is not answering`,
      body: "LinkedIn steps for this account are waiting. Nothing is sent without the proxy, so check it with your provider.",
      link: "/linkedin-accounts", dedupeKey: `linkedin-proxy:${accountId}:${new Date().toISOString().slice(0, 10)}`,
    });
  }
}

/**
 * LinkedIn browser steps are failing for no recognised reason, one after another.
 * The session may be sick in a way the signed-out check cannot see (a challenge page,
 * a loop LinkedIn serves instead of the profile), and the per-contact retry alone
 * would walk the whole due list at a few profiles a minute. Hold the account, not
 * the contacts: every failing contact keeps its own retry slot, the rest of the
 * queue stays due and untouched, and the account is tried again after the hold.
 */
function holdAccountForBrowserFailures(db: ReturnType<typeof getDb>, accountId: string, runId: string, detail: string): void {
  const account = db.prepare("SELECT workspace_id, name FROM accounts WHERE id = ?").get(accountId) as { workspace_id: string | null; name: string } | undefined;
  db.prepare("UPDATE accounts SET session_error = ? WHERE id = ?").run(detail.slice(0, 300), accountId);
  holdForBrowserFailures(accountId);
  log(db, runId, null, "error", `LinkedIn browser steps are failing repeatedly on this account (${BROWSER_FAILURE_LIMIT} in a row) — its LinkedIn steps are on hold for ${BROWSER_FAILURE_HOLD_MINUTES} minutes. No contact was failed by the hold; check the account on the LinkedIn accounts page.`);
  if (account?.workspace_id) {
    notify({
      workspaceId: account.workspace_id, kind: "linkedin.browser_failures", tone: "bad",
      title: `LinkedIn steps keep failing on ${account.name}`,
      body: `Its last ${BROWSER_FAILURE_LIMIT} LinkedIn steps failed for no recognised reason, so its LinkedIn steps are paused for ${BROWSER_FAILURE_HOLD_MINUTES} minutes. Its contacts keep their retry times; check the account on the LinkedIn accounts page.`,
      link: "/linkedin-accounts", dedupeKey: `linkedin-browser-failures:${accountId}:${new Date().toISOString().slice(0, 10)}`,
    });
  }
}

/** Whether LinkedIn's weekly invitation limit is currently holding this account. */
function linkedinWeeklyLimitHolds(db: ReturnType<typeof getDb>, accountId: string): boolean {
  const row = db.prepare("SELECT weekly_limit_hit_at FROM accounts WHERE id = ?").get(accountId) as { weekly_limit_hit_at: string | null } | undefined;
  return weeklyHold({ daily_connection_limit: null, weekly_limit_hit_at: row?.weekly_limit_hit_at ?? null }, 0)?.reason === "linkedin";
}

/**
 * LinkedIn refused an invitation because the account has reached its weekly limit. Note
 * it on the account, move this contact to tomorrow, and tell the workspace once.
 */
function holdInvitationsForWeeklyLimit(
  db: ReturnType<typeof getDb>, accountId: string, runId: string, tr: TrackRun, targetId: string, name: string, schedule: ScheduleConfig,
): void {
  const account = db.prepare("SELECT workspace_id, name FROM accounts WHERE id = ?").get(accountId) as { workspace_id: string | null; name: string } | undefined;
  db.prepare("UPDATE accounts SET weekly_limit_hit_at = ? WHERE id = ?").run(nowIso(), accountId);
  const slot = rescheduleToTomorrow(schedule);
  db.prepare("UPDATE run_profile_tracks SET next_step_at = ? WHERE id = ?").run(slot, tr.id);
  log(db, runId, targetId, "warn", `LinkedIn says this account has reached its weekly invitation limit — new invitations from it are on hold for ${WEEKLY_HOLD_HOURS}h. ${name} rescheduled to ${slot}`);
  if (account?.workspace_id) {
    notify({
      workspaceId: account.workspace_id, kind: "linkedin.weekly_limit", tone: "warn",
      title: `Weekly invitation limit reached on ${account.name}`,
      body: `LinkedIn stopped accepting new invitations from this account. They are on hold for ${WEEKLY_HOLD_HOURS} hours, then one is tried again. Messages, visits and email carry on.`,
      link: "/linkedin-accounts", dedupeKey: `linkedin-weekly-limit:${accountId}:${new Date().toISOString().slice(0, 10)}`,
    });
  }
}

// ─── global loop ─────────────────────────────────────────────────────────────

const g = global as typeof global & { __linkiGlobalRunnerStarted?: boolean; __linkiRunnerOffLogged?: boolean };

export { runnerDisabled };

export function ensureGlobalRunnerStarted(): void {
  if (g.__linkiGlobalRunnerStarted) return;
  if (runnerDisabled()) {
    if (!g.__linkiRunnerOffLogged) console.log("[runner] LINKI_RUNNER=off: no background loops will start in this process");
    g.__linkiRunnerOffLogged = true;
    return;
  }
  g.__linkiGlobalRunnerStarted = true;
  const db = getDb();
  const retired = pruneRetiredLeases(db);
  if (retired > 0) console.log(`[runner] Removed ${retired} lease${retired === 1 ? "" : "s"} left by loops that no longer exist`);

  // LinkedIn stays ONE strictly-sequential loop — every LinkedIn browser-session action
  // (tick + connection sync) runs here and nowhere else, so LinkedIn is never driven from
  // two places at once. Its pacing / daily-limits / active-hours are unchanged.
  linkedinLoop().catch(err => console.error("[runner] LinkedIn loop crashed:", err));

  // Every other background process gets its OWN independent loop, lease and cadence, so a
  // slow or hung one can never starve the others. These are all safe SMTP/IMAP/HTTP/DB
  // work; they interleave cooperatively in this single Node process (no SQLite write
  // contention) while yielding to each other on every network await.
  //
  // Reply detection is IMAP, not LinkedIn browser work, so it belongs here and not in the
  // LinkedIn loop. It used to run at the top of tick(), which put an unbounded network await
  // in front of the entire campaign engine: one stalled mailbox froze all outreach, and
  // because the per-account throttle is only stamped after a successful sync, the stall
  // reproduced itself on every restart.
  startLoop("Email inbox sync", "email-inbox-runner", syncDueEmailInboxes);
  startLoop("Email queue", "email-jobs-runner", async () => { await processEmailJobs(); });
  startLoop("Warmup", "warmup-runner", async () => {
    await processWarmupCycle();
    await processWarmupEngagement();
  });
  // A day-old DNS check is looked up again, and a mailbox that could not sign in is tried again.
  startLoop("Mailbox checks", "mailbox-upkeep-runner", mailboxUpkeep);
  // Under guard() like every loop that waits on the network: it ran bare, one address that
  // never answered held it for hours with no log line, and 1,000+ contacts waited behind it.
  startLoop("Email verification", "verification-runner", async () => {
    await guard("Email verification", VERIFICATION_PASS_TIMEOUT_MS, async () => {
      const verified = await processVerificationQueue(db);
      if (verified > 0) console.log(`[runner] Email verification — processed ${verified}`);
    });
  });
  startLoop("Webhook delivery", "webhook-runner", async () => { await processWebhookDeliveries(); });
  startLoop("Import scheduler", "imports-runner", async () => {
    const { processScheduledImports } = await import("@/lib/import-jobs");
    await processScheduledImports(db);
  });
  // Off unless a workspace has turned it on and set a cap: it asks Apollo about watched accounts, which costs credits.
  startLoop("Signal detection", "signals-runner", async () => {
    const { runDueSignalDetection } = await import("@/lib/signals/detection");
    await runDueSignalDetection(db);
  });
  // CRM and calendar connections — HubSpot, Salesforce, the calendars, Cal.com. This used
  // to run inside the LinkedIn loop, under a comment describing LinkedIn's own
  // accepted-connections sync, which is a different thing and lives in tick(). Nothing here
  // touches a LinkedIn session, so being in that loop bought nothing and cost three things:
  // a hung browser session stalled every CRM and calendar sync with it; each pass waited
  // behind the queued-reply send, the inbox read and a whole campaign tick, so the "syncs
  // within 15 minutes" the Integrations screen promises was not something anyone could
  // rely on; and because it held no lease of its own, the health watch could not see it
  // stall and nobody was told.
  startLoop("Connection sync", "connections-runner", async () => {
    await guard("Connection sync", CONNECTION_SYNC_TIMEOUT_MS, () => syncDueConnections());
  });
  // Every loop above can stall without the others noticing. This one only looks at their
  // heartbeats and tells the workspaces' admins when one has stopped coming round.
  startLoop("Health watch", "health-runner", async () => { watchRunnerHealth(db); });
}

/** Run `step` forever on its own leased loop. Each background process gets one of these,
 *  so one process stalling only stalls itself — never its siblings. */
function startLoop(name: string, leaseName: string, step: () => Promise<void>): void {
  void (async () => {
    console.log(`[runner] ${name} loop started`);
    while (true) {
      if (acquireWorkerLease(leaseName)) {
        try {
          await step();
        } catch (err) {
          console.error(`[runner] ${name} error:`, err instanceof Error ? err.message : err);
        }
      }
      await sleep(POLL_INTERVAL_MS);
    }
  })().catch(err => console.error(`[runner] ${name} loop crashed:`, err));
}

/** Poll every IMAP-configured account that is due, for replies and bounces. Runs on its own
 *  loop so a stalled mailbox degrades reply detection only. Independent of whether a
 *  campaign is running, so replies still land after a campaign finishes. */
async function syncDueEmailInboxes(): Promise<void> {
  for (const emailAccId of listImapEmailAccountIds()) {
    if (!shouldSyncEmailInbox(emailAccId)) continue;
    await guard(`Email inbox sync (${emailAccId})`, INBOX_SYNC_TIMEOUT_MS, async () => {
      const { replies, bounces } = await syncEmailInbox(emailAccId);
      if (replies > 0 || bounces > 0) {
        console.log(`[runner] Email inbox sync (${emailAccId}) — ${replies} repl${replies === 1 ? "y" : "ies"}, ${bounces} bounce(s)`);
      }
    });
  }
  // Replies whose contact was deleted wait detached until a contact with the same address
  // exists again. Doing this here as well as in the manual sweep means a recreated contact
  // gets its history back on the next poll, without anyone pressing a button.
  for (const { id } of getDb().prepare("SELECT id FROM workspaces").all() as Array<{ id: string }>) {
    try { relinkDetachedReplies(id); } catch { /* best effort — never blocks the poll */ }
  }
}

async function linkedinLoop(): Promise<void> {
  console.log("[runner] LinkedIn loop started");
  const db = getDb();

  while (true) {
    if (!acquireWorkerLease("linkedin-runner")) { await sleep(POLL_INTERVAL_MS); continue; }
    // A reply someone typed in the inbox goes first: a person is waiting on it.
    try { await sendQueuedLinkedinMessages(db); } catch (err) { console.error("[runner] LinkedIn reply send error:", err instanceof Error ? err.message : err); }
    // Then replies, so a contact who has just written back is taken out of their campaign
    // before the tick below can send them its next step.
    try { await syncDueInboxes(db); } catch (err) { console.error("[runner] LinkedIn inbox read error:", err instanceof Error ? err.message : err); }
    // Outer deadline on the whole tick. Every await inside is individually bounded, but this
    // is the backstop that keeps a future unguarded await from silently killing outreach
    // again — the failure mode this loop had no defence against, since a try/catch cannot
    // catch a promise that never settles.
    await guard("Campaign tick", TICK_TIMEOUT_MS, () => tick(db));
    // So does the stale-invitation clean-up. After the tick, so on any given day the
    // campaigns' own withdrawals reach the shared cap first. Bounded per account inside.
    try { await cleanUpStaleInvitations(db); } catch (err) { console.error("[runner] Stale-invitation clean-up error:", err instanceof Error ? err.message : err); }
    await sleep(POLL_INTERVAL_MS);
  }
}


/**
 * Send the LinkedIn messages people have queued from the inbox, a few per account.
 *
 * A reply is a person's own message, sent when they asked: it is not held back by the
 * account's working hours or its daily message limit, though each one counts towards that
 * limit, so a day of answering leaves the campaigns less room, not more. A send that
 * cannot be confirmed is never tried again here (lib/linkedin/outbox.ts). Called from the
 * LinkedIn loop and nowhere else, so the session is never driven from two places.
 */
export async function sendQueuedLinkedinMessages(db: ReturnType<typeof getDb>, opts: { pace?: boolean } = {}): Promise<void> {
  for (const accountId of accountsWithQueuedMessages(db)) {
    // Held after repeated browser failures: a queued reply waits with everything else.
    if (browserFailureHeldUntil(accountId) !== null) continue;
    const waiting = nextQueuedMessages(db, accountId);
    for (const [index, message] of waiting.entries()) {
      // A short breath between two messages from the same account, as a person would take.
      if (index > 0 && opts.pace !== false) await sleep(4_000 + Math.random() * 6_000);
      let outcome: string = "timed out";
      await guard(`LinkedIn reply (${accountId})`, EXECUTE_STEP_TIMEOUT_MS, async () => { outcome = await sendQueuedMessage(db, message); });
      console.log(`[runner] LinkedIn reply to ${message.full_name ?? message.target_id} (${accountId}): ${outcome.replace(/_/g, " ")}`);
      if (outcome === "signed_out") break;
    }
  }
}

/**
 * Read the inbox of every LinkedIn account that is due for it.
 *
 * It runs whether or not a campaign is running, which is the point: the old hook sat
 * inside the campaign tick and stopped the moment the last campaign finished, and that is
 * when most replies arrive. It is browser activity on the account, so it keeps to the
 * account's working hours unless someone asked for a read by hand, and it is called from
 * the LinkedIn loop and nowhere else, so the session is never driven from two places.
 * It only reads: see lib/linkedin/inbox-sync.ts for what stops it changing anything.
 */
export async function syncDueInboxes(db: ReturnType<typeof getDb>): Promise<void> {
  const accounts = db.prepare(
    `SELECT id, active_hours_start, active_hours_end, timezone, working_days, inbox_sync_requested_at
     FROM accounts WHERE is_authenticated = 1 AND sync_inbox = 1`
  ).all() as Array<{ id: string; inbox_sync_requested_at: string | null } & ScheduleConfig>;

  for (const account of accounts) {
    if (!inboxSyncDue(db, account.id)) continue;
    if (!account.inbox_sync_requested_at && !isWithinSchedule(account)) continue;
    // Held after repeated browser failures: the read stays due instead of knocking again.
    if (browserFailureHeldUntil(account.id) !== null) continue;
    await guard(`LinkedIn inbox read (${account.id})`, REPLY_SYNC_TIMEOUT_MS, async () => {
      const read = await syncLinkedinInbox(account.id);
      if (read.signedOut) {
        console.warn(`[runner] LinkedIn account ${account.id} is signed out — its inbox is not being read until it is re-authenticated`);
        return;
      }
      const fresh = read.replies.filter((reply) => reply.fresh).length;
      console.log(`[runner] LinkedIn inbox read (${account.id}): ${read.matched} conversation${read.matched === 1 ? "" : "s"} with contacts, ${fresh} new repl${fresh === 1 ? "y" : "ies"}`);
      if (read.window_overflowed) console.warn(`[runner] LinkedIn inbox read (${account.id}): more conversations changed than one read covers — some older activity was not looked at`);
    });
    // A read that failed or timed out is not retried on the next pass thirty seconds
    // later; it waits its turn like any other.
    db.prepare("UPDATE accounts SET inbox_synced_at = datetime('now'), inbox_sync_requested_at = NULL WHERE id = ? AND (inbox_synced_at IS NULL OR inbox_synced_at <= datetime('now', '-1 minutes') OR inbox_sync_requested_at IS NOT NULL)").run(account.id);
  }
}

// Earliest time each account's next clean-up withdrawal may happen. Kept in memory: after a
// restart one simply happens sooner than it would have.
const nextCleanupAt = new Map<string, number>();

// Unrecognised LinkedIn browser failures in a row, per account, across ticks. Kept in
// memory like the clean-up gap: after a restart the count starts again, and an account
// that is still sick is held again within BROWSER_FAILURE_LIMIT profiles.
const consecutiveBrowserFailures = new Map<string, number>();

/**
 * One pass of the stale-invitation clean-up: at most ONE withdrawal per account.
 *
 * Works through invitations this app sent long ago that were never answered and that no
 * campaign is still waiting on (lib/linkedin/withdrawals.ts says exactly which). It runs
 * whether or not a campaign is running — on purpose: the contacts it is for are the ones
 * no running campaign will ever reach again, and a campaign whose last contacts time out
 * completes, after which nothing else would come back for them.
 *
 * It is browser activity on the account, so it is held to everything a campaign step is:
 * only for an account that is signed in and has the clean-up switched on, only inside its
 * working hours, within the same daily withdrawal cap the campaigns draw on, not at all for
 * the rest of a day on which LinkedIn reported a withdrawal that did not take effect, and
 * spaced out — one profile, then a pause of {@link CLEANUP_GAP_MIN} minutes for that account.
 * It is called from the LinkedIn loop and nowhere else, so the session is never driven
 * from two places at once.
 *
 * `pace: false` drops the pause between withdrawals; the only caller that passes it is a test.
 */
export async function cleanUpStaleInvitations(db: ReturnType<typeof getDb>, opts: { pace?: boolean } = {}): Promise<void> {
  const accounts = db.prepare(
    `SELECT id, active_hours_start, active_hours_end, timezone, working_days, daily_withdraw_limit
     FROM accounts WHERE is_authenticated = 1 AND withdraw_stale_invites = 1 AND paused_at IS NULL`
  ).all() as Array<{ id: string; daily_withdraw_limit: number | null } & ScheduleConfig>;

  for (const account of accounts) {
    if (!isWithinSchedule(account)) continue;
    if (browserFailureHeldUntil(account.id) !== null) continue;
    if (opts.pace !== false && (nextCleanupAt.get(account.id) ?? 0) > Date.now()) continue;
    if (countWithdrawalsToday(db, account.id, account.timezone) >= withdrawLimit(account)) continue;
    if (withdrawalsOnHold(db, account.id, account.timezone)) continue;
    const [contact] = staleInvites(db, account.id, 1);
    if (!contact) continue;

    const [minGap, maxGap] = CLEANUP_GAP_MIN;
    nextCleanupAt.set(account.id, Date.now() + (minGap + Math.random() * (maxGap - minGap)) * 60_000);
    // Bounded like any other step: a wedged profile must not stop the loop. On a timeout
    // nothing is recorded, so the contact is simply tried again on a later pass.
    await guard(`Stale-invitation clean-up (${account.id})`, EXECUTE_STEP_TIMEOUT_MS, async () => {
      const outcome = await withdrawStaleInvite(db, account.id, contact);
      const who = contact.full_name ?? contact.linkedin_url;
      if (outcome === "signed_out") {
        console.warn(`[runner] LinkedIn account ${account.id} is signed out — stale-invitation clean-up on hold until it is re-authenticated`);
      } else if (outcome === "unconfirmed") {
        console.warn(`[runner] Stale-invitation clean-up (${account.id}): LinkedIn reported ${who}'s invitation withdrawn but still shows it pending — no more withdrawals on this account today`);
      } else {
        console.log(`[runner] Stale-invitation clean-up (${account.id}): ${who} — ${outcome.replace(/_/g, " ")}`);
      }
    });
  }
}

/**
 * Stamp the runner heartbeat on the given runs.
 *
 * Called at the top of every tick AND again after each profile the tick processes. Stamping
 * only at the top was not enough: a tick legitimately runs for minutes while it drains a
 * backlog (up to EXECUTE_STEP_TIMEOUT_MS per step, plus the human-like delay between
 * profiles), so a single stamp made a busy runner look stalled. The heartbeat has to track
 * progress through the tick, not just its start, or the stalled indicator cries wolf on
 * exactly the workload it matters most during.
 */
function heartbeat(db: ReturnType<typeof getDb>, runs: Array<{ run_id: string }>): void {
  const stmt = db.prepare("UPDATE runs SET runner_pid = ?, last_tick_at = datetime('now') WHERE id = ?");
  for (const run of runs) {
    try { stmt.run(process.pid, run.run_id); } catch { /* non-fatal bookkeeping */ }
  }
}

/**
 * What a run with no LinkedIn account is filed under inside the tick. It keeps the
 * per-account bookkeeping (limits, counters, the signed-in set) keyed by a plain string
 * without a null case in every lookup. No account row has this id.
 */
const NO_LINKEDIN_ACCOUNT = "";

/**
 * Every running run, once for each LinkedIn account it uses. A run with one account, which
 * is every run made before a campaign could have several, comes back once with that
 * account, exactly as the tick has always seen it. A run with a pool comes back once per
 * account: the ones its contacts are assigned to (run_profiles.account_id) and the ones in
 * its pool. An email-only run rides through under NO_LINKEDIN_ACCOUNT.
 */
const RUN_ACCOUNT_PAIRS = `
    (SELECT id AS run_id, COALESCE(account_id, '${NO_LINKEDIN_ACCOUNT}') AS account_id FROM runs WHERE status = 'running'
     UNION
     SELECT rp.run_id, rp.account_id FROM run_profiles rp JOIN runs pr ON pr.id = rp.run_id WHERE pr.status = 'running' AND rp.account_id IS NOT NULL
     UNION
     SELECT ra.run_id, ra.account_id FROM run_accounts ra JOIN runs ar ON ar.id = ra.run_id WHERE ar.status = 'running')`;

/** SQL for the LinkedIn account that works a contact in a run: its own, or the run's (rp = run_profiles, r = runs). */
const PROFILE_ACCOUNT = `COALESCE(rp.account_id, r.account_id, '${NO_LINKEDIN_ACCOUNT}')`;

// A run's LinkedIn limits and working window. The fallbacks are only ever read for a run
// without a LinkedIn account, which has no LinkedIn step to apply them to.
const ACCOUNT_LIMIT_COLUMNS = `
           COALESCE(a.daily_connection_limit, 20) AS daily_connection_limit, COALESCE(a.daily_message_limit, 50) AS daily_message_limit,
           COALESCE(a.daily_inmail_limit, 15) AS daily_inmail_limit, COALESCE(a.daily_visit_limit, 150) AS daily_visit_limit,
           COALESCE(a.active_hours_start, 9) AS active_hours_start, COALESCE(a.active_hours_end, 18) AS active_hours_end,
           COALESCE(a.timezone, 'UTC') AS timezone, COALESCE(a.working_days, '1,2,3,4,5') AS working_days,
           a.daily_withdraw_limit, a.weekly_connection_limit, a.weekly_limit_hit_at,
           a.ramp_start_date, a.ramp_days, a.ramp_start_limit`;

// Accounts already reported as signed out, so the console is told once, not every 30s.
const reportedSignedOut = new Set<string>();

/** Whether this due step needs the LinkedIn browser session. A connect step does only when
 *  it is about to send an invitation or withdraw one — not while it is re-reading whether
 *  an earlier request was accepted, or waiting out LinkedIn's block on a new one. */
function needsLinkedinSession(step: WorkflowStep, tr: TrackRun): boolean {
  if (!isLinkedinBrowserStep(step)) return false;
  if (step.step_type !== "connect") return true;
  const phase = connectPhase(tr);
  return phase === "send" || phase === "withdraw";
}

/**
 * One pass of the campaign engine: sync, enrol, apply limits, execute what is due.
 *
 * Exported so the decisions it makes can be tested against a real database with the browser
 * stubbed out. `pace: false` drops the human-like pause between contacts — the only caller
 * that passes it is a test, which has no LinkedIn to look human to.
 */
export async function tick(db: ReturnType<typeof getDb>, opts: { pace?: boolean } = {}): Promise<void> {
  // Every running run, whether or not its LinkedIn account is signed in. This used to
  // filter on `is_authenticated = 1` and return when nothing matched, which tied email to
  // LinkedIn: an expired LinkedIn session silently stopped every email campaign too.
  // A signed-out account now only puts its own LinkedIn browser steps on hold.
  //
  // A run need not have a LinkedIn account at all: an email-only campaign has none. Such a
  // run rides through the tick under NO_LINKEDIN_ACCOUNT, which is never signed in and has
  // no LinkedIn work, so every LinkedIn-side step of the tick passes it by.
  //
  // One row per run and LinkedIn account it uses (see RUN_ACCOUNT_PAIRS): the account-side
  // bookkeeping below is keyed by account, and a run with a pool has several.
  const activeRuns = db.prepare(`
    SELECT r.id as run_id, r.workflow_id, x.account_id, r.email_account_id,
           COALESCE(a.is_authenticated, 0) AS is_authenticated, CASE WHEN a.paused_at IS NULL THEN 0 ELSE 1 END AS paused, ${ACCOUNT_LIMIT_COLUMNS}
    FROM runs r
    JOIN ${RUN_ACCOUNT_PAIRS} x ON x.run_id = r.id
    LEFT JOIN accounts a ON a.id = x.account_id
    WHERE r.status = 'running'
    ORDER BY r.rowid, x.account_id
  `).all() as Array<{ run_id: string; workflow_id: string; account_id: string; email_account_id: string | null; is_authenticated: number; paused: number } & AccountLimits>;

  if (activeRuns.length === 0) return;
  const activeRunIds = [...new Set(activeRuns.map((r) => r.run_id))];

  // Liveness FIRST, before any network I/O. runs.runner_pid existed but nothing ever wrote
  // it; then it was written after an unbounded IMAP sync, so a wedged loop still reported a
  // null pid and an orphaned run stayed indistinguishable from a supervised one. Stamped
  // here, pid + last_tick_at are a true heartbeat: if they stop advancing, the loop is stuck,
  // and that is now visible instead of silent.
  heartbeat(db, activeRuns);

  console.log(`[runner] Tick — ${activeRunIds.length} active run(s)`);

  // Accounts whose browser session can be used this tick. An account drops out of the set
  // the moment a step finds it signed out, so the rest of the tick stops knocking.
  // A paused account is treated exactly like a signed-out one: nothing is started on it and
  // its due LinkedIn steps stay due, to run on the first tick after it is resumed.
  const pausedAccounts = new Set<string>(activeRuns.filter((r) => r.paused === 1).map((r) => r.account_id));
  const signedIn = new Set<string>(activeRuns.filter((r) => r.is_authenticated === 1 && r.paused !== 1).map((r) => r.account_id));
  // An account whose proxy did not answer waits its half hour the same way.
  const proxyHeld = new Set<string>([...signedIn].filter((id) => proxyHeldUntil(id) !== null));
  for (const id of proxyHeld) signedIn.delete(id);
  // An account held for repeated unrecognised browser failures waits the same way:
  // nothing is started on it and its due steps stay due until the hold runs out.
  const failureHeld = new Set<string>([...signedIn].filter((id) => browserFailureHeldUntil(id) !== null));
  for (const id of failureHeld) signedIn.delete(id);
  for (const id of reportedSignedOut) if (signedIn.has(id)) reportedSignedOut.delete(id);

  // Daily sync: stamp accepted connections from invitation manager (once per 23h per account).
  // Drives a browser, so it gets a deadline — a hung navigation here used to sit between the
  // heartbeat and the work that actually sends.
  for (const accountId of [...signedIn]) {
    if (shouldSyncAccepted(accountId)) {
      console.log(`[runner] Starting accepted-connections sync for account ${accountId}`);
      await guard(`Accepted-connections sync (${accountId})`, ACCEPTED_SYNC_TIMEOUT_MS, async () => {
        const sync = await syncAcceptedConnections(accountId);
        const accountRuns = activeRuns.filter(x => x.account_id === accountId);
        if (sync.signedOut) {
          signedIn.delete(accountId);
          for (const r of accountRuns) {
            log(db, r.run_id, null, "error", "The LinkedIn account's session has expired — sign it in again on the LinkedIn accounts page. LinkedIn steps are on hold until then; email steps continue.");
          }
          return;
        }
        if (sync.stamped > 0) {
          for (const r of accountRuns) {
            log(db, r.run_id, null, "info", `Accepted-connections sync: ${sync.stamped} contact${sync.stamped === 1 ? "" : "s"} marked as connected`);
          }
        }
        console.log(`[runner] Accepted-connections sync complete — ${sync.stamped} stamped, ${sync.unmarked} un-marked`);
      });
    }
  }

  // An email track that starts on a hand-over, whose contact's LinkedIn track has finished
  // without handing them over, has nothing left to wait for. Ending it here is what lets
  // the campaign finish.
  endUnreachableHandovers(db, activeRunIds);

  // Auto-complete runs where ALL track-runs across all profiles are terminal. Once per
  // run, however many accounts it has: completing is announced, and must be announced once.
  for (const run of activeRunIds.map((run_id) => ({ run_id }))) {
    const remaining = (db.prepare(
      `SELECT COUNT(*) as c FROM run_profile_tracks rt
       JOIN run_profiles rp ON rp.id = rt.run_profile_id
       WHERE rp.run_id = ? AND rt.state NOT IN ('completed', 'failed', 'skipped')`
    ).get(run.run_id) as { c: number }).c;
    if (remaining === 0) {
      db.prepare("UPDATE runs SET status = 'completed', completed_at = datetime('now') WHERE id = ?").run(run.run_id);
      const completedRun = db.prepare("SELECT workspace_id, workflow_id FROM runs WHERE id = ?").get(run.run_id) as { workspace_id: string; workflow_id: string } | undefined;
      if (completedRun) emitDomainEvent({ workspaceId: completedRun.workspace_id, type: "workflow.completed", entityType: "run", entityId: run.run_id, payload: { workflow_id: completedRun.workflow_id } });
      log(db, run.run_id, null, "info", "All profiles processed — run completed");
    }
  }

  // Re-load active runs after potential completions
  const stillActive = db.prepare(`
    SELECT r.id as run_id, r.workflow_id, x.account_id, r.email_account_id,
           ${ACCOUNT_LIMIT_COLUMNS}
    FROM runs r
    JOIN ${RUN_ACCOUNT_PAIRS} x ON x.run_id = r.id
    LEFT JOIN accounts a ON a.id = x.account_id
    WHERE r.status = 'running'
    ORDER BY r.rowid, x.account_id
  `).all() as Array<{ run_id: string; workflow_id: string; account_id: string; email_account_id: string | null } & AccountLimits>;

  if (stillActive.length === 0) return;

  const accountLimitsMap = new Map<string, AccountLimits>();
  for (const run of stillActive) {
    // An account that is warming up sends fewer invitations than its full limit.
    if (!accountLimitsMap.has(run.account_id)) accountLimitsMap.set(run.account_id, { ...run, daily_connection_limit: effectiveConnectionLimit(run) });
  }

  // Build email account limits map
  const stillActiveRunIds = [...new Set(stillActive.map(r => r.run_id))];
  const emailAccountIds: string[] = stillActiveRunIds.length > 0
    ? [...new Set(
        (db.prepare(
          `SELECT DISTINCT rp.email_account_id FROM run_profiles rp
           WHERE rp.run_id IN (${stillActiveRunIds.map(() => "?").join(",")})
           AND rp.email_account_id IS NOT NULL`
        ).all(...stillActiveRunIds) as { email_account_id: string }[]).map(r => r.email_account_id)
      )]
    : [];
  const emailAccountLimitsMap = new Map<string, EmailAccountLimits>();
  for (const emailAccountId of emailAccountIds) {
    const ea = db.prepare("SELECT daily_email_limit, active_hours_start, active_hours_end, timezone, working_days, ramp_up_enabled, ramp_start_date, ramp_days, ramp_start_limit FROM email_accounts WHERE id = ?").get(emailAccountId) as EmailAccountLimits | undefined;
    if (ea) emailAccountLimitsMap.set(emailAccountId, ea);
  }

  // Count actions already done today per LinkedIn account — messages and InMail are
  // counted separately so a busy message quota never starves InMail sends (and vice versa).
  const connectsSentToday = new Map<string, number>();
  const messagesSentToday = new Map<string, number>();
  const inmailsSentToday = new Map<string, number>();
  const visitsSentToday = new Map<string, number>();
  const withdrawalsToday = new Map<string, number>();
  const withdrawalsHeld = new Map<string, boolean>();
  // Counted over the ACCOUNT's calendar day, not the server's UTC day. A UTC boundary that
  // falls inside the working window (17:00 for a Los Angeles account) reset every cap an
  // hour before the window closed, letting a second full quota out in that last hour.
  // Whether new invitations are on hold for the account: its own seven-day cap is used
  // up, or LinkedIn said its weekly limit was reached within the last day.
  const weeklyHeld = new Map<string, WeeklyHold | null>();
  for (const [accountId, accountLimits] of accountLimitsMap) {
    const usage = accountUsage(db, accountId, accountLimits.timezone);
    // Withdrawals have their own table, because not all of them belong to a run: the
    // stale-invitation clean-up and the test endpoint draw on the same daily cap.
    withdrawalsHeld.set(accountId, withdrawalsOnHold(db, accountId, accountLimits.timezone));
    connectsSentToday.set(accountId, usage.connects);
    messagesSentToday.set(accountId, usage.messages);
    inmailsSentToday.set(accountId, usage.inmails);
    visitsSentToday.set(accountId, usage.visits);
    withdrawalsToday.set(accountId, usage.withdrawals);
    weeklyHeld.set(accountId, weeklyHold(accountLimits, usage.connects_7d));
  }

  // Count emails sent today per email account — match by run_profiles.email_account_id
  // (the actual sending account), not runs.email_account_id (which may differ when accounts rotate)
  const emailsSentToday = new Map<string, number>();
  for (const emailAccountId of emailAccountIds) {
    // Falls back to UTC only when the account row is missing, which also means it has no
    // window to be inconsistent with.
    const day = localDayBoundsUtc(emailAccountLimitsMap.get(emailAccountId)?.timezone ?? "UTC");
    const e = (db.prepare(
      `SELECT COUNT(*) as c FROM logs l
       WHERE l.message LIKE 'Email sent%'
       AND l.created_at >= ? AND l.created_at < ?
       AND EXISTS (
         SELECT 1 FROM run_profiles rp
         WHERE rp.run_id = l.run_id AND rp.target_id = l.target_id
         AND rp.email_account_id = ?
       )`
    ).get(day.start, day.end, emailAccountId) as { c: number }).c;
    emailsSentToday.set(emailAccountId, e);
  }

  // What a campaign has sent today on one mailbox, split between first emails and
  // follow-ups — lazy and cached per (emailAccountId, workflowId) pair, since the split's
  // cap is each campaign's own (see lib/campaigns/priority.ts), not the mailbox's as a whole.
  const campaignEmailSplitCache = new Map<string, { first: number; followup: number }>();
  const campaignEmailSplitToday = (emailAccountId: string, workflowId: string, tz: string): { first: number; followup: number } => {
    const key = `${emailAccountId}|${workflowId}`;
    if (!campaignEmailSplitCache.has(key)) {
      const day = localDayBoundsUtc(tz);
      const first = (db.prepare(
        `SELECT COUNT(*) as c FROM email_jobs ej
         JOIN runs r ON r.id = ej.run_id
         JOIN workflow_steps ws ON ws.id = ej.step_id
         WHERE ej.email_account_id = ? AND r.workflow_id = ? AND ej.source = 'campaign' AND ej.status = 'sent'
         AND ej.updated_at >= ? AND ej.updated_at < ?
         AND ws.step_order = (SELECT MIN(f.step_order) FROM workflow_steps f WHERE f.workflow_id = ws.workflow_id AND f.track = 'email')`
      ).get(emailAccountId, workflowId, day.start, day.end) as { c: number }).c;
      const total = (db.prepare(
        `SELECT COUNT(*) as c FROM email_jobs ej
         JOIN runs r ON r.id = ej.run_id
         WHERE ej.email_account_id = ? AND r.workflow_id = ? AND ej.source = 'campaign' AND ej.status = 'sent'
         AND ej.updated_at >= ? AND ej.updated_at < ?`
      ).get(emailAccountId, workflowId, day.start, day.end) as { c: number }).c;
      campaignEmailSplitCache.set(key, { first, followup: total - first });
    }
    return campaignEmailSplitCache.get(key)!;
  };
  // Within-tick reservations against the same (emailAccountId, workflowId) split, so two
  // due steps for the same campaign in one tick don't both read the DB count as if they
  // were the only one spending it.
  const campaignEmailSplitPlanned = new Map<string, { first: number; followup: number }>();

  // Steps cache: (workflow_id, track) → steps filtered by that track
  const stepsCache = new Map<string, WorkflowStep[]>();
  const getSteps = (workflowId: string, track: string): WorkflowStep[] => {
    const key = `${workflowId}|${track}`;
    if (!stepsCache.has(key)) {
      stepsCache.set(key, db.prepare(
        "SELECT * FROM workflow_steps WHERE workflow_id = ? AND track = ? ORDER BY step_order"
      ).all(workflowId, track) as WorkflowStep[]);
    }
    return stepsCache.get(key)!;
  };

  // Workflow prompt cache: workflow_id → campaign prompt string (or null)
  const workflowPromptCache = new Map<string, string | null>();
  const getWorkflowPrompt = (workflowId: string): string | null => {
    if (!workflowPromptCache.has(workflowId)) {
      // The campaign's own brief, with its angle, tone and triggers when it has them.
      workflowPromptCache.set(workflowId, campaignContextText(db, workflowId));
    }
    return workflowPromptCache.get(workflowId) ?? null;
  };

  // A campaign that asked for it has its clear A/B winners promoted. Checked every ten minutes at most.
  autoPromoteWhenDue(db);

  // A contact taken into another campaign had their steps here held. Once they are done
  // there, the steps are given back and carry on from where they stood.
  releaseSuperseded(db);

  // Collect ALL due track-runs across all active runs, oldest-due first. A held track is
  // not due, however long ago its next step was.
  const runIds = stillActiveRunIds;
  const placeholders = runIds.map(() => "?").join(",");
  const dueTrackRuns = db.prepare(
    `SELECT rt.id, rt.run_profile_id, rt.track, rt.state, rt.current_step, rt.next_step_at,
            rt.error_message, rt.last_email_subject, rt.last_email_body, rt.last_linkedin_message,
            rt.pending_reply_context, rt.attempts,
            rp.run_id, rp.target_id, rp.email_account_id,
            ${PROFILE_ACCOUNT} AS account_id, r.workflow_id,
            t.degree, t.connection_requested_at, t.invite_withdrawn_at, a.invite_max_wait_days AS invite_wait_days
     FROM run_profile_tracks rt
     JOIN run_profiles rp ON rp.id = rt.run_profile_id
     JOIN runs r ON r.id = rp.run_id
     JOIN targets t ON t.id = rp.target_id
     LEFT JOIN accounts a ON a.id = ${PROFILE_ACCOUNT}
     WHERE rp.run_id IN (${placeholders})
       AND rt.state = 'in_progress'
       AND rt.hold IS NULL
       AND (rt.next_step_at IS NULL OR datetime(rt.next_step_at) <= datetime('now'))
     ORDER BY rt.next_step_at ASC`
  ).all(...runIds) as TrackRun[];

  // Enroll new pending track-runs — track remaining slots per account across runs.
  // Enrollment (pending -> in_progress) happens exactly once per track-run, on its
  // FIRST linkedin-track step, so the budget it draws from must match that step's
  // type — a workflow can open on "connect" (e.g. connect -> message) or on
  // "sales_inmail" (e.g. an InMail-first campaign), and each type has its own daily cap.
  const connectSlotsRemaining = new Map<string, number>();
  const inmailSlotsRemaining = new Map<string, number>();
  const firstLinkedinStepCache = new Map<string, string | undefined>();
  const getFirstLinkedinStepType = (workflowId: string): string | undefined => {
    if (!firstLinkedinStepCache.has(workflowId)) {
      const row = db.prepare(
        "SELECT step_type FROM workflow_steps WHERE workflow_id = ? AND track = 'linkedin' ORDER BY step_order LIMIT 1"
      ).get(workflowId) as { step_type: string } | undefined;
      firstLinkedinStepCache.set(workflowId, row?.step_type);
    }
    return firstLinkedinStepCache.get(workflowId);
  };
  // A track that is switched off holds its contacts where they are: nobody new is started
  // on it and nothing that is due on it runs, until it is switched back on.
  const switches = new Map<string, { linkedin: boolean; email: boolean }>();
  for (const row of db.prepare(`SELECT id, linkedin_track_enabled, email_track_enabled FROM workflows WHERE id IN (${[...new Set(stillActive.map((r) => r.workflow_id))].map(() => "?").join(",")})`)
    .all(...new Set(stillActive.map((r) => r.workflow_id))) as Array<{ id: string; linkedin_track_enabled: number | null; email_track_enabled: number | null }>) {
    switches.set(row.id, { linkedin: row.linkedin_track_enabled !== 0, email: row.email_track_enabled !== 0 });
  }
  const trackOn = (workflowId: string, track: "linkedin" | "email") => switches.get(workflowId)?.[track] !== false;

  const enrolledEmailPairs = new Set<string>();
  for (const run of stillActive) {
    const limits = accountLimitsMap.get(run.account_id)!;
    const firstStepType = getFirstLinkedinStepType(run.workflow_id);
    const isInmailFirst = firstStepType === "sales_inmail";
    const slotsRemaining = isInmailFirst ? inmailSlotsRemaining : connectSlotsRemaining;

    // LinkedIn track enrollment — each run gets its own enrollment, but all runs
    // for the same account share the daily slot budget for that action type. A run with
    // several accounts comes round once for each, and starts only that account's contacts.
    if (!slotsRemaining.has(run.account_id)) {
      const dailyLimit = isInmailFirst ? (limits.daily_inmail_limit ?? 15) : (limits.daily_connection_limit ?? 20);
      const sentToday = isInmailFirst
        ? (inmailsSentToday.get(run.account_id) ?? 0)
        : (connectsSentToday.get(run.account_id) ?? 0);
      const actionsLeft = !isInmailFirst && weeklyHeld.get(run.account_id) ? 0 : Math.max(0, dailyLimit - sentToday);
      const firstStepTypeSql = isInmailFirst ? "'sales_inmail'" : "'connect'";
      const scheduledToday = (db.prepare(
        `SELECT COUNT(*) as c FROM run_profile_tracks rt
         JOIN run_profiles rp ON rp.id = rt.run_profile_id
         JOIN runs r ON r.id = rp.run_id
         JOIN workflow_steps ws ON ws.workflow_id = r.workflow_id AND ws.track = 'linkedin'
           AND ws.step_order = (SELECT MIN(f.step_order) FROM workflow_steps f WHERE f.workflow_id = r.workflow_id AND f.track = 'linkedin')
         WHERE ${PROFILE_ACCOUNT} = ? AND rt.track = 'linkedin' AND rt.state = 'in_progress'
         AND ws.step_type = ${firstStepTypeSql}
         AND date(datetime(rt.next_step_at)) = date('now')`
      ).get(run.account_id) as { c: number }).c;
      slotsRemaining.set(run.account_id, Math.max(0, actionsLeft - scheduledToday));
    }
    const slotsLeft = slotsRemaining.get(run.account_id)!;
    // Nothing is started on a signed-out account: its contacts stay pending rather than
    // being handed slots today that cannot be used.
    if (slotsLeft > 0 && signedIn.has(run.account_id) && trackOn(run.workflow_id, "linkedin")) {
      const toEnroll = Math.min(slotsLeft, 5);
      const pending = db.prepare(
        `SELECT rt.id, rt.run_profile_id, rt.track FROM run_profile_tracks rt
         JOIN run_profiles rp ON rp.id = rt.run_profile_id
         JOIN runs r ON r.id = rp.run_id
         WHERE rp.run_id = ? AND ${PROFILE_ACCOUNT} = ? AND rt.track = 'linkedin' AND rt.state = 'pending' AND rt.hold IS NULL
         ORDER BY rt.id LIMIT ?`
      ).all(run.run_id, run.account_id, toEnroll) as Array<{ id: string; run_profile_id: string; track: string }>;
      spreadEnrollBatch(db, run.run_id, pending, limits, "linkedin", getSteps(run.workflow_id, "linkedin")[0]?.delay_seconds ?? 0);
      slotsRemaining.set(run.account_id, slotsLeft - pending.length);
    }

    // Email track enrollment — iterate per actual sending account used by this run's profiles
    // (run_profiles.email_account_id may differ from runs.email_account_id when accounts are rotated)
    const runEmailAccountIds = (db.prepare(
      `SELECT DISTINCT rp.email_account_id FROM run_profiles rp
       WHERE rp.run_id = ? AND rp.email_account_id IS NOT NULL`
    ).all(run.run_id) as { email_account_id: string }[]).map(r => r.email_account_id);

    for (const emailAccId of runEmailAccountIds) {
      const emailKey = `${run.run_id}|${emailAccId}|email`;
      if (!enrolledEmailPairs.has(emailKey) && trackOn(run.workflow_id, "email")) {
        enrolledEmailPairs.add(emailKey);
        const emailLimits = emailAccountLimitsMap.get(emailAccId);
        if (emailLimits) {
          let emailSlotsLeft = emailEnrollmentRoom(db, emailAccId, emailLimits, emailsSentToday.get(emailAccId) ?? 0);
          // Enrolling always spends the FIRST half of this campaign's own split — a track
          // with no follow-up step ever has nothing to reserve room for, so it keeps the
          // whole day.
          if (emailSlotsLeft > 0 && getSteps(run.workflow_id, "email").length > 1) {
            const share = emailPriorityOf(db, run.workflow_id);
            const split = campaignEmailSplitToday(emailAccId, run.workflow_id, emailLimits.timezone);
            emailSlotsLeft = Math.min(emailSlotsLeft, firstEmailEnrollmentRoom(db, emailAccId, run.workflow_id, emailLimits, split.first, share));
          }
          if (emailSlotsLeft > 0) {
            const pendingEmail = db.prepare(
              `SELECT rt.id, rt.run_profile_id, rt.track FROM run_profile_tracks rt
               JOIN run_profiles rp ON rp.id = rt.run_profile_id
               WHERE rp.run_id = ? AND rp.email_account_id = ? AND rt.track = 'email' AND rt.state = 'pending'
                 -- not one that is waiting for the LinkedIn track to hand the contact over
                 AND rt.hold IS NULL
               ORDER BY rt.id LIMIT ?`
            ).all(run.run_id, emailAccId, Math.min(emailSlotsLeft, 5)) as Array<{ id: string; run_profile_id: string; track: string }>;
            spreadEnrollBatch(db, run.run_id, pendingEmail, emailLimits, "email", getSteps(run.workflow_id, "email")[0]?.delay_seconds ?? 0);
          }
        }
      }
    }
  }

  if (dueTrackRuns.length === 0) return;

  // Apply daily limits — separate due track-runs into execute vs reschedule
  const toExecute: TrackRun[] = [];
  // Each entry carries the schedule the overflow must be re-slotted against. An email step
  // that hits its cap has to come back inside the EMAIL account's working window and
  // timezone — re-slotting it against the LinkedIn account's schedule (which is what this
  // did for every step type) parked email sends at a time the mailbox does not send, so the
  // run sat "running" while doing nothing.
  const toReschedule: Array<{ tr: TrackRun; schedule: ScheduleConfig; channel: string; level?: "info" | "warn"; why?: string }> = [];

  const connectsPlanned = new Map<string, number>(Array.from(accountLimitsMap.keys()).map(id => [id, 0]));
  const messagesPlanned = new Map<string, number>(Array.from(accountLimitsMap.keys()).map(id => [id, 0]));
  const inmailsPlanned = new Map<string, number>(Array.from(accountLimitsMap.keys()).map(id => [id, 0]));
  const visitsPlanned = new Map<string, number>(Array.from(accountLimitsMap.keys()).map(id => [id, 0]));
  const withdrawalsPlanned = new Map<string, number>(Array.from(accountLimitsMap.keys()).map(id => [id, 0]));
  const emailsPlanned = new Map<string, number>(emailAccountIds.map(id => [id, 0]));

  for (const tr of dueTrackRuns) {
    const steps = getSteps(tr.workflow_id, tr.track);
    const stepIndex = tr.current_step;
    // Held where it is while its track is switched off: still due, to run when it is switched back on.
    if (!trackOn(tr.workflow_id, tr.track)) continue;
    if (stepIndex >= steps.length) { toExecute.push(tr); continue; }
    const step = steps[stepIndex];
    const limits = accountLimitsMap.get(tr.account_id)!;

    // Left untouched and still due, so it runs on the first tick after the account is
    // signed back in. Not failed, not rescheduled, not logged per contact.
    if (needsLinkedinSession(step, tr) && !signedIn.has(tr.account_id)) {
      if (!reportedSignedOut.has(tr.account_id)) {
        reportedSignedOut.add(tr.account_id);
        console.warn(pausedAccounts.has(tr.account_id)
          ? `[runner] LinkedIn account ${tr.account_id} is paused — holding its LinkedIn steps until it is resumed`
          : proxyHeld.has(tr.account_id)
            ? `[runner] LinkedIn account ${tr.account_id} is waiting for its proxy — holding its LinkedIn steps until it is tried again`
            : failureHeld.has(tr.account_id)
              ? `[runner] LinkedIn account ${tr.account_id} is held after repeated browser failures — holding its LinkedIn steps until it is tried again`
              : `[runner] LinkedIn account ${tr.account_id} is signed out — holding its LinkedIn steps until it is re-authenticated`);
      }
      continue;
    }

    if (step.step_type === "connect") {
      // A connect step is "due" both when it's about to send a NEW request and when
      // it's just rechecking an already-sent one for acceptance (see connectPhase). Only
      // the former spends a daily connect slot — the recheck is a free DB read and must
      // never be blocked by the cap, or an accepted connection can never hand off to the
      // next step (it'd be rescheduled behind new sends forever).
      const phase = connectPhase(tr);
      if (phase === "connected" || phase === "waiting" || phase === "blocked") {
        toExecute.push(tr);
        continue;
      }
      // Taking back an invitation nobody answered draws on its own, smaller, cap. The
      // overflow is logged at `info`: nothing outbound is being held back by it.
      if (phase === "withdraw") {
        // LinkedIn reported a withdrawal today that did not take effect. It does that for
        // every invitation tried once it starts, so the rest wait for tomorrow.
        if (withdrawalsHeld.get(tr.account_id)) {
          toReschedule.push({ tr, schedule: limits, channel: "LinkedIn invitation withdrawal", level: "info", why: "LinkedIn is not applying invitation withdrawals today" });
          continue;
        }
        const doneToday = withdrawalsToday.get(tr.account_id) ?? 0;
        const planned = withdrawalsPlanned.get(tr.account_id) ?? 0;
        if (doneToday + planned >= withdrawLimit(limits)) {
          toReschedule.push({ tr, schedule: limits, channel: "LinkedIn invitation withdrawal", level: "info" });
        } else {
          withdrawalsPlanned.set(tr.account_id, planned + 1);
          toExecute.push(tr);
        }
        continue;
      }
      const held = weeklyHeld.get(tr.account_id);
      if (held) {
        toReschedule.push({
          tr, schedule: limits, channel: "LinkedIn connections",
          why: held.reason === "linkedin"
            ? "LinkedIn's weekly invitation limit was reached on this account"
            : `Weekly invitation limit reached (${held.used} of ${held.limit} in the last 7 days)`,
        });
        continue;
      }
      const sentToday = connectsSentToday.get(tr.account_id) ?? 0;
      const planned = connectsPlanned.get(tr.account_id) ?? 0;
      if (sentToday + planned >= (limits.daily_connection_limit ?? 20)) {
        toReschedule.push({ tr, schedule: limits, channel: "LinkedIn connections" });
      } else {
        connectsPlanned.set(tr.account_id, planned + 1);
        toExecute.push(tr);
      }
    } else if (step.step_type === "message") {
      const sentToday = messagesSentToday.get(tr.account_id) ?? 0;
      const planned = messagesPlanned.get(tr.account_id) ?? 0;
      if (sentToday + planned >= (limits.daily_message_limit ?? 50)) {
        toReschedule.push({ tr, schedule: limits, channel: "LinkedIn messages" });
      } else {
        messagesPlanned.set(tr.account_id, planned + 1);
        toExecute.push(tr);
      }
    } else if (step.step_type === "sales_inmail") {
      const sentToday = inmailsSentToday.get(tr.account_id) ?? 0;
      const planned = inmailsPlanned.get(tr.account_id) ?? 0;
      if (sentToday + planned >= (limits.daily_inmail_limit ?? 15)) {
        toReschedule.push({ tr, schedule: limits, channel: "InMail" });
      } else {
        inmailsPlanned.set(tr.account_id, planned + 1);
        toExecute.push(tr);
      }
    } else if (step.step_type === "email") {
      const profileEmailAccountId = tr.email_account_id;
      if (!profileEmailAccountId) {
        toExecute.push(tr);
      } else {
        const emailLimits = emailAccountLimitsMap.get(profileEmailAccountId);
        const sentToday = emailsSentToday.get(profileEmailAccountId) ?? 0;
        const planned = emailsPlanned.get(profileEmailAccountId) ?? 0;
        const effectiveLimit = emailLimits ? effectiveEmailLimit(emailLimits) : 50;
        if (sentToday + planned >= effectiveLimit) {
          toReschedule.push({ tr, schedule: emailLimits ? emailSendWindow(db, tr, emailLimits) : limits, channel: "email" });
        } else if (emailLimits && steps.length > 1 && emailTypeHasDemand(db, profileEmailAccountId, tr.workflow_id, localDayBoundsUtc(emailLimits.timezone).end, stepIndex !== 0)) {
          // Within the mailbox's overall room, this campaign's own priority further splits
          // it between a contact's first email and its follow-ups (lib/campaigns/priority.ts).
          // Only checked once the OTHER kind has somewhere to spend today — a campaign
          // sending only first emails, or only follow-ups, keeps the whole remaining room.
          const isFirstEmail = stepIndex === 0;
          const share = emailPriorityOf(db, tr.workflow_id);
          const { first: firstCap, followup: followupCap } = splitDailyAllowance(effectiveLimit, share);
          const split = campaignEmailSplitToday(profileEmailAccountId, tr.workflow_id, emailLimits.timezone);
          const splitKey = `${profileEmailAccountId}|${tr.workflow_id}`;
          const splitPlanned = campaignEmailSplitPlanned.get(splitKey) ?? { first: 0, followup: 0 };
          const soFar = isFirstEmail ? split.first + splitPlanned.first : split.followup + splitPlanned.followup;
          const cap = isFirstEmail ? firstCap : followupCap;
          if (soFar >= cap) {
            toReschedule.push({ tr, schedule: emailSendWindow(db, tr, emailLimits), channel: isFirstEmail ? "first email" : "follow-up email" });
          } else {
            campaignEmailSplitPlanned.set(splitKey, isFirstEmail ? { ...splitPlanned, first: splitPlanned.first + 1 } : { ...splitPlanned, followup: splitPlanned.followup + 1 });
            emailsPlanned.set(profileEmailAccountId, planned + 1);
            toExecute.push(tr);
          }
        } else {
          emailsPlanned.set(profileEmailAccountId, planned + 1);
          toExecute.push(tr);
        }
      }
    } else if (step.step_type === "visit") {
      const sentToday = visitsSentToday.get(tr.account_id) ?? 0;
      const planned = visitsPlanned.get(tr.account_id) ?? 0;
      if (sentToday + planned >= (limits.daily_visit_limit ?? 150)) {
        toReschedule.push({ tr, schedule: limits, channel: "LinkedIn visits" });
      } else {
        visitsPlanned.set(tr.account_id, planned + 1);
        toExecute.push(tr);
      }
    } else {
      // delay — no limit
      toExecute.push(tr);
    }
  }

  // Reschedule overflow to tomorrow, each against the schedule of the account that actually
  // hit its cap. Logged at `warn`: a campaign parked on a daily cap looks identical to a
  // stalled one from the outside, and `info` buried that in the ordinary step chatter.
  for (const { tr, schedule, channel, level, why } of toReschedule) {
    const slot = rescheduleToTomorrow(schedule);
    db.prepare("UPDATE run_profile_tracks SET next_step_at = ? WHERE id = ?").run(slot, tr.id);
    log(db, tr.run_id, tr.target_id, level ?? "warn", `${why ?? `Daily ${channel} limit reached`} — rescheduled to ${slot}`);
  }

  // Execute what's left, until the tick's soft budget runs out.
  //
  // A tick draining a backlog can legitimately run past any fixed wall-clock budget. Letting
  // the outer watchdog abort it instead is not safe: withTimeout stops the CALLER waiting, it
  // does not cancel the step, so the loop would begin a fresh tick while the abandoned
  // Playwright step is still driving the browser — two ticks on one LinkedIn session, which
  // is the single thing this loop is serialised to prevent. Ending cooperatively between
  // profiles keeps that invariant: whatever is left stays due and is picked up next tick.
  //
  // What does not open the LinkedIn browser (an email, a wait) goes FIRST. The queue was
  // oldest-due-first with a pause of up to 20s after every step, so a day's backlog of
  // LinkedIn visits let the tick finish about 33 steps in its 8 minutes, and an email due
  // behind them was never reached: mailboxes with room to send sat idle while their
  // contacts waited in the queue. An email takes seconds and drives no browser, so running
  // it first cannot disturb the one-tick-per-LinkedIn-session rule above.
  const usesBrowser = new Map<string, boolean>();
  for (const tr of toExecute) {
    const due = getSteps(tr.workflow_id, tr.track)[tr.current_step];
    usesBrowser.set(tr.id, Boolean(due && needsLinkedinSession(due, tr)));
  }
  const queue = [...toExecute.filter((tr) => !usesBrowser.get(tr.id)), ...toExecute.filter((tr) => usesBrowser.get(tr.id))];
  const tickDeadline = Date.now() + TICK_SOFT_BUDGET_MS;
  let executed = 0;
  for (const tr of queue) {
    if (Date.now() > tickDeadline) {
      console.log(`[runner] Tick soft budget reached — ${executed}/${queue.length} profiles done, remainder stays due`);
      break;
    }
    const steps = getSteps(tr.workflow_id, tr.track);
    const limits = accountLimitsMap.get(tr.account_id)!;
    const emailAccountId = tr.email_account_id ?? null;
    const emailLimits = emailAccountId ? (emailAccountLimitsMap.get(emailAccountId) ?? null) : null;

    const runStatus = db.prepare("SELECT status FROM runs WHERE id = ?").get(tr.run_id) as { status: string } | undefined;
    if (!runStatus || runStatus.status !== "running") continue;

    // The account was found signed out earlier in this same tick.
    const dueStep = steps[tr.current_step];
    if (dueStep && needsLinkedinSession(dueStep, tr) && !signedIn.has(tr.account_id)) continue;
    // Or LinkedIn, earlier in this same tick, said the account has hit its weekly limit.
    if (dueStep?.step_type === "connect" && connectPhase(tr) === "send" && linkedinWeeklyLimitHolds(db, tr.account_id)) {
      const slot = rescheduleToTomorrow(limits);
      db.prepare("UPDATE run_profile_tracks SET next_step_at = ? WHERE id = ?").run(slot, tr.id);
      log(db, tr.run_id, tr.target_id, "info", `LinkedIn's weekly invitation limit was reached on this account — rescheduled to ${slot}`);
      continue;
    }
    // Or LinkedIn, earlier in this same tick, reported a withdrawal that did not take effect.
    if (dueStep?.step_type === "connect" && connectPhase(tr) === "withdraw" && withdrawalsOnHold(db, tr.account_id, limits.timezone)) {
      const slot = rescheduleToTomorrow(limits);
      db.prepare("UPDATE run_profile_tracks SET next_step_at = ? WHERE id = ?").run(slot, tr.id);
      log(db, tr.run_id, tr.target_id, "info", `LinkedIn is not applying invitation withdrawals today — rescheduled to ${slot}`);
      continue;
    }

    const target = db.prepare("SELECT * FROM targets WHERE id = ?").get(tr.target_id) as Target;
    // Bounded so one wedged profile cannot stop every profile behind it in the queue. On a
    // timeout the track keeps its current state and stays due, so it is simply retried next
    // tick — the same outcome as any other failed step.
    const outcome: { result: StepResult } = { result: "done" };
    await guard(
      `Step for target ${tr.target_id}`,
      EXECUTE_STEP_TIMEOUT_MS,
      async () => { outcome.result = await executeStep(db, tr.run_id, tr, target, steps, tr.account_id, limits, emailAccountId, emailLimits, getWorkflowPrompt(tr.workflow_id)); },
      (err) => log(db, tr.run_id, tr.target_id, "error", `Step aborted: ${err.message}`),
    );
    if (outcome.result === "session-expired" || outcome.result === "account-held") signedIn.delete(tr.account_id);
    if (outcome.result === "browser-error") {
      const failures = (consecutiveBrowserFailures.get(tr.account_id) ?? 0) + 1;
      if (failures >= BROWSER_FAILURE_LIMIT) {
        consecutiveBrowserFailures.delete(tr.account_id);
        signedIn.delete(tr.account_id);
        holdAccountForBrowserFailures(db, tr.account_id, tr.run_id, `LinkedIn browser steps failed ${failures} times in a row`);
      } else {
        consecutiveBrowserFailures.set(tr.account_id, failures);
      }
    } else if (outcome.result === "done" && usesBrowser.get(tr.id)) {
      // A browser step that worked breaks the run: the session is fine, whatever
      // those contacts' individual outcomes were.
      consecutiveBrowserFailures.delete(tr.account_id);
    }
    // Progress through a long tick is liveness too — without this the indicator flags a
    // runner that is working hard through a backlog.
    executed += 1;
    heartbeat(db, stillActive);
    // The pause is there to look human to LinkedIn; a step that never touched it needs none.
    if (opts.pace !== false && usesBrowser.get(tr.id)) await randomDelay(PROFILE_DELAY_MIN, PROFILE_DELAY_MAX);
  }
}

function spreadEnrollBatch(
  db: ReturnType<typeof getDb>,
  runId: string,
  pending: Array<{ id: string; run_profile_id: string; track: string }>,
  limits: ScheduleConfig,
  track: string,
  /** The first step's own delay. A contact starts that long after the slot they are given, not at it. */
  leadingDelaySeconds = 0,
) {
  const batchSize = pending.length;
  if (batchSize === 0) return;
  const start = limits.active_hours_start ?? 9;
  const end = limits.active_hours_end ?? 18;
  const tz = limits.timezone || "UTC";
  const { hour, minute } = getLocalParts(tz);
  const nowFrac = hour + minute / 60;
  // Window bounds in the ACCOUNT's timezone (previously server-local, so on a UTC host
  // with a non-UTC account the buckets landed outside the account's real window).
  const { year, month, day } = zonedParts(tz);
  const dayStartMs = zonedTimeToUtcMs(tz, year, month, day, start);
  const dayEndMs = zonedTimeToUtcMs(tz, year, month, day, end);
  // Spread over what is LEFT of the window. Anchoring at the window start meant every
  // bucket before "now" was already due, so a whole enrolment batch fired at once.
  const spreadFrom = Math.max(dayStartMs, Date.now());
  const bucketMs = Math.max(0, dayEndMs - spreadFrom) / batchSize;

  for (let i = 0; i < pending.length; i++) {
    const row = pending[i];
    const claimed = db.prepare(
      "UPDATE run_profile_tracks SET state = 'in_progress' WHERE id = ? AND state = 'pending'"
    ).run(row.id);
    if (claimed.changes === 0) continue;
    const slot = (() => {
      if (nowFrac >= end - 0.25) return rescheduleToTomorrow(limits);
      const bucketStart = spreadFrom + i * bucketMs;
      const bucketEnd = bucketStart + bucketMs;
      return new Date(bucketStart + Math.random() * (bucketEnd - bucketStart)).toISOString();
    })();
    // A sequence that opens with a wait used to skip it: the first step ran at the slot.
    const startAt = leadingDelaySeconds > 0 ? new Date(Date.parse(slot) + leadingDelaySeconds * 1000).toISOString() : slot;
    db.prepare("UPDATE run_profile_tracks SET next_step_at = ? WHERE id = ?").run(startAt, row.id);
    const tgt = db.prepare("SELECT full_name, linkedin_url FROM targets WHERE id = (SELECT target_id FROM run_profiles WHERE id = ?)").get(row.run_profile_id) as { full_name: string | null; linkedin_url: string } | undefined;
    log(db, runId, null, "info", `[${track}] Scheduled ${tgt?.full_name ?? tgt?.linkedin_url ?? row.run_profile_id} within active window`);
  }
}

// ─── public API ──────────────────────────────────────────────────────────────

export function startRun(runId: string): void {
  const db = getDb();
  db.prepare("UPDATE runs SET status = 'running', started_at = COALESCE(started_at, datetime('now')) WHERE id = ?").run(runId);
  console.log(`[runner] Run ${runId} marked running — global loop will pick it up`);
}
