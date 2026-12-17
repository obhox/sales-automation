import type Database from "better-sqlite3";
import { getDb } from "@/lib/db";
import { sendEmailDurably, type QueueEmailInput } from "@/lib/email/infrastructure";
import { sendSystemEmail, systemMailerConfigured } from "@/lib/email/system-mailer";

// "You have a new reply": an email to the person whose outreach got answered.
//
// Who gets it: the owner of the campaign the reply belongs to, or, when the reply is not
// under a campaign (or the campaign has no owner among the workspace's members), the
// workspace's owner. It goes to the address that person signed up with.
//
// Who sends it: the mailbox the reply arrived in. A reply that came by LinkedIn has no
// mailbox, so the workspace's first mailbox that can send does it. A workspace with no
// usable mailbox falls back to the instance's own system mail, where that is set up.
//
// One reply raises one alert: the mail queue's idempotency key is the reply's id, so
// reading the same inbox twice, or asking twice, sends nothing a second time.

type DB = Database.Database;
type Send = (input: QueueEmailInput) => Promise<unknown>;

export type ReplyAlertResult =
  | { status: "sent"; to: string; via: "mailbox" | "system" }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string };

interface ReplyRow {
  id: string; workspace_id: string | null; target_id: string | null; run_id: string | null; email_account_id: string | null;
  channel: string | null; from_email: string | null; subject: string | null; body_text: string | null; conversation_id: string | null;
}

/** The person to tell, and why it is them. */
export function replyOwner(db: DB, workspaceId: string, runId: string | null): { userId: string; email: string; as: "campaign" | "workspace" } | null {
  const member = (userId: string) => db.prepare(
    `SELECT u.id AS userId, u.email AS email FROM workspace_members m JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = ? AND m.user_id = ? AND u.email != ''`).get(workspaceId, userId) as { userId: string; email: string } | undefined;
  const owner = runId ? db.prepare("SELECT w.owner_id AS owner FROM runs r JOIN workflows w ON w.id = r.workflow_id WHERE r.id = ?").get(runId) as { owner: string | null } | undefined : undefined;
  const ofCampaign = owner?.owner ? member(owner.owner) : undefined;
  if (ofCampaign) return { ...ofCampaign, as: "campaign" };
  const ofWorkspace = db.prepare(
    `SELECT u.id AS userId, u.email AS email FROM workspace_members m JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = ? AND m.role = 'owner' AND u.email != '' ORDER BY m.created_at, u.created_at LIMIT 1`).get(workspaceId) as { userId: string; email: string } | undefined;
  return ofWorkspace ? { ...ofWorkspace, as: "workspace" } : null;
}

/** The mailbox that sends it: the one the reply came in on, else any of the workspace's that can send. */
export function alertMailbox(db: DB, workspaceId: string, preferred: string | null): string | null {
  const usable = "workspace_id = ? AND disconnected_at IS NULL AND paused_at IS NULL";
  if (preferred) {
    const own = db.prepare(`SELECT id FROM email_accounts WHERE id = ? AND ${usable}`).get(preferred, workspaceId) as { id: string } | undefined;
    if (own) return own.id;
  }
  const any = db.prepare(`SELECT id FROM email_accounts WHERE ${usable} AND is_verified = 1 ORDER BY created_at LIMIT 1`).get(workspaceId) as { id: string } | undefined;
  return any?.id ?? null;
}

function appOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = (env.NEXTAUTH_URL || env.EMAIL_TRACKING_BASE_URL || "").trim();
  if (!configured) return null;
  try { return new URL(configured).origin; } catch { return null; }
}

/** What they wrote, short enough to read in a notification and without the quoted thread under it. */
export function replySnippet(text: string | null, max = 700): string {
  const lines = (text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const own: string[] = [];
  for (const line of lines) {
    // The quoted thread starts at "On … wrote:" or at a run of > lines; none of it is theirs.
    if (/^\s*>/.test(line) || /^\s*On .{5,200}wrote:\s*$/i.test(line) || /^-{2,}\s*Original Message\s*-{2,}/i.test(line)) break;
    own.push(line);
  }
  const clean = own.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return clean.length > max ? `${clean.slice(0, max).trimEnd()}…` : clean;
}

/** Tell the owner about a reply. Never throws: a failed alert must not undo the reply being filed. */
export async function alertOwnerOfReply(replyId: string, db: DB = getDb(), send: Send = sendEmailDurably, env: NodeJS.ProcessEnv = process.env): Promise<ReplyAlertResult> {
  try {
    if (/^(off|false|0|no)$/i.test(env.REPLY_ALERT_EMAIL ?? "")) return { status: "skipped", reason: "turned off (REPLY_ALERT_EMAIL)" };
    const reply = db.prepare(
      `SELECT id, workspace_id, target_id, run_id, email_account_id, channel, from_email, subject, body_text, conversation_id FROM email_replies WHERE id = ?`).get(replyId) as ReplyRow | undefined;
    if (!reply?.workspace_id) return { status: "skipped", reason: "the reply is not in a workspace" };

    const owner = replyOwner(db, reply.workspace_id, reply.run_id);
    if (!owner) return { status: "skipped", reason: "the workspace has no owner with an email address" };

    const contact = reply.target_id
      ? db.prepare("SELECT full_name, title, company, email, linkedin_url FROM targets WHERE id = ?").get(reply.target_id) as { full_name: string | null; title: string | null; company: string | null; email: string | null; linkedin_url: string | null } | undefined
      : undefined;
    const campaign = reply.run_id
      ? (db.prepare("SELECT w.name AS name FROM runs r JOIN workflows w ON w.id = r.workflow_id WHERE r.id = ?").get(reply.run_id) as { name: string } | undefined)?.name
      : undefined;
    const linkedin = reply.channel === "linkedin";
    const name = contact?.full_name?.trim() || reply.from_email || "A contact";
    const origin = appOrigin(env);
    const link = origin ? `${origin}/inbox${reply.conversation_id ? `?c=${encodeURIComponent(reply.conversation_id)}` : ""}` : null;

    const who = [contact?.title, contact?.company].filter(Boolean).join(", ");
    const body = [
      `${name}${who ? ` (${who})` : ""} replied${campaign ? ` to your campaign "${campaign}"` : ""}${linkedin ? " on LinkedIn" : " by email"}.`,
      "",
      replySnippet(reply.body_text) || "(The message had no text.)",
      ...(link ? ["", `Open it in Linki: ${link}`] : []),
      "",
      `You are getting this because you ${owner.as === "campaign" ? "own this campaign" : "own this workspace"} in Linki.`,
    ].join("\n");
    const subject = `New reply from ${name}${campaign ? ` — ${campaign}` : ""}`.slice(0, 200);

    const mailbox = alertMailbox(db, reply.workspace_id, reply.email_account_id);
    if (mailbox) {
      await send({
        workspaceId: reply.workspace_id, emailAccountId: mailbox, idempotencyKey: `reply-alert:${reply.id}`, source: "reply_alert",
        to: owner.email, subject, body,
        // It is a notice from a machine: tell autoresponders to leave it alone.
        headers: { "Auto-Submitted": "auto-generated", "X-Auto-Response-Suppress": "All" },
      });
      return { status: "sent", to: owner.email, via: "mailbox" };
    }
    if (systemMailerConfigured(env)) {
      await sendSystemEmail({ to: owner.email, subject, text: body });
      return { status: "sent", to: owner.email, via: "system" };
    }
    return { status: "skipped", reason: "no mailbox can send, and the system mailer is not set up" };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[reply-alert] could not alert the owner of reply ${replyId}:`, reason);
    return { status: "failed", reason };
  }
}
