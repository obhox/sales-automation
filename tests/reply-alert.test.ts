// The email that tells an owner about a new reply. A real (throwaway) database; nothing is
// sent: the mail queue and the system mailer are stand-ins that write down what they were given.
import { describe, expect, it, vi } from "vitest";

const system = vi.hoisted(() => ({ sent: [] as Array<{ to: string; subject: string; text: string }> }));
vi.mock("@/lib/email/system-mailer", () => ({
  systemMailerConfigured: (env: Record<string, string | undefined> = process.env) => Boolean(env.SYSTEM_SMTP_HOST && env.SYSTEM_SMTP_FROM),
  sendSystemEmail: async (message: { to: string; subject: string; text: string }) => { system.sent.push(message); },
}));

vi.mock("@/lib/email/sender", () => ({ sendEmail: async (_account: unknown, _to: string, _subject: string, _body: string, options: { messageId: string }) => ({ messageId: options.messageId }) }));
vi.mock("@/lib/linkedin/runner", async (original) => ({ ...(await original<typeof import("@/lib/linkedin/runner")>()), ensureGlobalRunnerStarted: vi.fn() }));

import { getDb } from "@/lib/db";
import { applyInboxPull, type InboxConversation } from "@/lib/linkedin/inbox-sync";
import { alertMailbox, alertOwnerOfReply, replyOwner, replySnippet } from "@/lib/email/reply-alert";
import type { QueueEmailInput } from "@/lib/email/infrastructure";

const db = () => getDb();
let seq = 0;

function setup(opts: { members?: Array<{ role: string; email: string }>; campaignOwnerIndex?: number | null; mailboxes?: number } = {}) {
  const n = ++seq;
  const ws = `ws-alert-${n}`;
  db().prepare("INSERT INTO workspaces (id, name, slug) VALUES (?, ?, ?)").run(ws, ws, ws);
  const members = (opts.members ?? [{ role: "owner", email: `owner${n}@acme.test` }, { role: "member", email: `rep${n}@acme.test` }]).map((member, i) => {
    const id = `alert-user-${n}-${i}`;
    db().prepare("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')").run(id, member.email);
    db().prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)").run(ws, id, member.role);
    return { id, ...member };
  });
  const mailboxes = Array.from({ length: opts.mailboxes ?? 2 }, (_, i) => {
    const id = `alert-mb-${n}-${i}`;
    db().prepare(`INSERT INTO email_accounts (id, workspace_id, name, from_email, smtp_host, username, password, is_verified) VALUES (?, ?, 'Sales', ?, 'smtp.test.com', 'u', 'p', 1)`).run(id, ws, `send${i}.${n}@acme.test`);
    return id;
  });
  const workflow = `alert-wf-${n}`;
  const ownerIndex = opts.campaignOwnerIndex === undefined ? 1 : opts.campaignOwnerIndex;
  db().prepare("INSERT INTO workflows (id, name, workspace_id, owner_id) VALUES (?, 'Founders outreach', ?, ?)").run(workflow, ws, ownerIndex === null ? null : members[ownerIndex].id);
  const run = `alert-run-${n}`;
  db().prepare("INSERT INTO runs (id, workflow_id, status, workspace_id, email_account_id) VALUES (?, ?, 'running', ?, ?)").run(run, workflow, ws, mailboxes[0] ?? null);
  const target = `alert-target-${n}`;
  db().prepare("INSERT INTO targets (id, workspace_id, full_name, title, company, email) VALUES (?, ?, 'Grace Hopper', 'CTO', 'Initech', ?)").run(target, ws, `grace${n}@prospect.test`);
  const reply = (extra: Record<string, unknown> = {}) => {
    const id = `alert-reply-${++seq}`;
    const row: Record<string, unknown> = { id, workspace_id: ws, target_id: target, run_id: run, email_account_id: mailboxes[1] ?? null, from_email: `grace${n}@prospect.test`, subject: "Re: hello", body_text: "Sounds good, let's talk Thursday.", received_at: new Date().toISOString(), ...extra };
    const keys = Object.keys(row);
    db().prepare(`INSERT INTO email_replies (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...keys.map((key) => row[key]));
    return id;
  };
  return { ws, members, mailboxes, workflow, run, target, reply };
}

const queue = () => {
  const sent: QueueEmailInput[] = [];
  return { sent, send: async (input: QueueEmailInput) => { sent.push(input); return {}; } };
};
const env = { NEXTAUTH_URL: "https://linki.example.com" } as NodeJS.ProcessEnv;

describe("who is told, and from where", () => {
  it("tells the campaign's owner, from the mailbox the reply arrived in", async () => {
    const w = setup();
    const q = queue();
    const result = await alertOwnerOfReply(w.reply(), db(), q.send, env);
    expect(result).toEqual({ status: "sent", to: w.members[1].email, via: "mailbox" });
    expect(q.sent).toHaveLength(1);
    expect(q.sent[0]).toMatchObject({ workspaceId: w.ws, emailAccountId: w.mailboxes[1], to: w.members[1].email, source: "reply_alert" });
    expect(q.sent[0].subject).toBe("New reply from Grace Hopper — Founders outreach");
    expect(q.sent[0].body).toContain("Grace Hopper (CTO, Initech) replied to your campaign \"Founders outreach\" by email.");
    expect(q.sent[0].body).toContain("Sounds good, let's talk Thursday.");
    expect(q.sent[0].headers).toMatchObject({ "Auto-Submitted": "auto-generated" });
  });

  it("falls back to the workspace's owner when the campaign has no owner", async () => {
    const w = setup({ campaignOwnerIndex: null });
    const q = queue();
    expect(await alertOwnerOfReply(w.reply(), db(), q.send, env)).toMatchObject({ status: "sent", to: w.members[0].email });
    expect(q.sent[0].body).toContain("you own this workspace");
  });

  it("falls back to the workspace's owner when the campaign's owner has left the workspace", () => {
    const w = setup();
    db().prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?").run(w.ws, w.members[1].id);
    expect(replyOwner(db(), w.ws, w.run)).toMatchObject({ email: w.members[0].email, as: "workspace" });
  });

  it("falls back to the workspace's owner for a reply under no campaign", async () => {
    const w = setup();
    const q = queue();
    await alertOwnerOfReply(w.reply({ run_id: null }), db(), q.send, env);
    expect(q.sent[0].to).toBe(w.members[0].email);
    expect(q.sent[0].subject).toBe("New reply from Grace Hopper");
  });

  it("uses another mailbox of the workspace for a LinkedIn reply, and says it came by LinkedIn", async () => {
    const w = setup();
    const q = queue();
    await alertOwnerOfReply(w.reply({ email_account_id: null, channel: "linkedin", from_email: "" }), db(), q.send, env);
    expect(q.sent[0].emailAccountId).toBe(w.mailboxes[0]);
    expect(q.sent[0].body).toContain("replied to your campaign \"Founders outreach\" on LinkedIn.");
  });

  it("skips a paused or disconnected mailbox for the next one that can send", () => {
    const w = setup({ mailboxes: 3 });
    db().prepare("UPDATE email_accounts SET paused_at = datetime('now') WHERE id = ?").run(w.mailboxes[0]);
    db().prepare("UPDATE email_accounts SET disconnected_at = datetime('now') WHERE id = ?").run(w.mailboxes[1]);
    expect(alertMailbox(db(), w.ws, w.mailboxes[0])).toBe(w.mailboxes[2]);
    expect(alertMailbox(db(), w.ws, w.mailboxes[1])).toBe(w.mailboxes[2]);
  });

  it("never uses another workspace's mailbox", () => {
    const a = setup();
    const b = setup();
    expect(alertMailbox(db(), a.ws, b.mailboxes[0])).not.toBe(b.mailboxes[0]);
  });
});

describe("when nothing is sent", () => {
  it("uses the system mailer when the workspace has no mailbox that can send", async () => {
    system.sent.length = 0;
    const w = setup({ mailboxes: 0 });
    const q = queue();
    const result = await alertOwnerOfReply(w.reply(), db(), q.send, { ...env, SYSTEM_SMTP_HOST: "smtp.system.test", SYSTEM_SMTP_FROM: "linki@system.test" });
    expect(result).toEqual({ status: "sent", to: w.members[1].email, via: "system" });
    expect(q.sent).toHaveLength(0);
    expect(system.sent[0].to).toBe(w.members[1].email);
  });

  it("says why when there is no way to send", async () => {
    const w = setup({ mailboxes: 0 });
    expect(await alertOwnerOfReply(w.reply(), db(), queue().send, env)).toMatchObject({ status: "skipped" });
  });

  it("skips a workspace with no owner who has an email address", async () => {
    const w = setup({ members: [{ role: "member", email: "" }], campaignOwnerIndex: null });
    expect(await alertOwnerOfReply(w.reply(), db(), queue().send, env)).toMatchObject({ status: "skipped" });
  });

  it("can be turned off", async () => {
    const w = setup();
    const q = queue();
    expect(await alertOwnerOfReply(w.reply(), db(), q.send, { ...env, REPLY_ALERT_EMAIL: "off" })).toMatchObject({ status: "skipped" });
    expect(q.sent).toHaveLength(0);
  });

  it("reports a failed send instead of throwing", async () => {
    const w = setup();
    const failing = async () => { throw new Error("smtp is down"); };
    expect(await alertOwnerOfReply(w.reply(), db(), failing, env)).toEqual({ status: "failed", reason: "smtp is down" });
  });

  it("does nothing for a reply that does not exist", async () => {
    expect(await alertOwnerOfReply("no-such-reply", db(), queue().send, env)).toMatchObject({ status: "skipped" });
  });
});

describe("one alert per reply", () => {
  it("keys the queued email by the reply, so a second ask cannot send a second email", async () => {
    const w = setup();
    const q = queue();
    const id = w.reply();
    await alertOwnerOfReply(id, db(), q.send, env);
    await alertOwnerOfReply(id, db(), q.send, env);
    expect(new Set(q.sent.map((input) => input.idempotencyKey))).toEqual(new Set([`reply-alert:${id}`]));
  });
});

describe("what the email shows of the reply", () => {
  it("leaves out the quoted thread", () => {
    expect(replySnippet("Yes, Thursday works.\n\nOn Mon, 3 Mar 2026 at 10:00, Ada <ada@acme.test> wrote:\n> Hi Grace,\n> Quick question")).toBe("Yes, Thursday works.");
    expect(replySnippet("Interested.\n> old text")).toBe("Interested.");
  });

  it("is cut when it is long", () => {
    const snippet = replySnippet("a".repeat(2000));
    expect(snippet.length).toBeLessThanOrEqual(701);
    expect(snippet.endsWith("…")).toBe(true);
  });

  it("is empty for no text", () => {
    expect(replySnippet(null)).toBe("");
  });

  it("links to the conversation when the app's address is known", async () => {
    const w = setup();
    const q = queue();
    const id = w.reply();
    db().prepare("INSERT INTO conversations (id, workspace_id, target_id, address, status) VALUES (?, ?, ?, 'x@y.test', 'open')").run(`alert-conv-${id}`, w.ws, w.target);
    db().prepare("UPDATE email_replies SET conversation_id = ? WHERE id = ?").run(`alert-conv-${id}`, id);
    await alertOwnerOfReply(id, db(), q.send, env);
    expect(q.sent[0].body).toContain(`https://linki.example.com/inbox?c=alert-conv-${id}`);
  });
});

describe("where it is wired in", () => {
  it("is raised when a fresh LinkedIn reply is read, once, and not for history", () => {
    const w = setup();
    const account = `alert-li-${seq}`;
    db().prepare("INSERT INTO accounts (id, name, email, is_authenticated, workspace_id) VALUES (?, 'Ada on LinkedIn', ?, 1, ?)").run(account, `${account}@example.com`, w.ws);
    db().prepare("UPDATE runs SET account_id = ? WHERE id = ?").run(account, w.run);
    db().prepare("INSERT INTO run_profiles (id, run_id, target_id) VALUES (?, ?, ?)").run(`rp-${w.target}`, w.run, w.target);
    db().prepare("UPDATE targets SET linkedin_profile_id = ?, message_sent_at = ? WHERE id = ?").run("ACoAAAlert", new Date(Date.now() - 72 * 3_600_000).toISOString(), w.target);
    db().prepare("UPDATE accounts SET inbox_synced_through_ms = ? WHERE id = ?").run(Date.now() - 10 * 3_600_000, account);
    const SELF = "urn:li:fsd_profile:ACoAASelf";
    const thread = (messages: InboxConversation["messages"]): InboxConversation => ({
      urn: `urn:li:msg_conversation:(${SELF},2-alert-${w.ws})`, lastActivityAt: Date.now(), selfUrn: SELF, counterpart: { profileId: "ACoAAAlert", memberUrn: null, name: "Grace Hopper" }, messages,
    });
    const fresh = { urn: `urn:li:msg_message:(${SELF},fresh-${w.ws})`, sentAt: Date.now() - 3_600_000, text: "Yes, send me details.", fromSelf: false };
    const old = { urn: `urn:li:msg_message:(${SELF},old-${w.ws})`, sentAt: Date.now() - 30 * 3_600_000, text: "An old note.", fromSelf: false };

    applyInboxPull(db(), account, [thread([old, fresh])]);
    const jobs = () => db().prepare("SELECT recipient, subject, body_text FROM email_jobs WHERE workspace_id = ? AND source = 'reply_alert'").all(w.ws) as Array<{ recipient: string; subject: string; body_text: string }>;
    expect(jobs()).toHaveLength(1);
    expect(jobs()[0]).toMatchObject({ recipient: w.members[1].email, subject: "New reply from Grace Hopper — Founders outreach" });
    expect(jobs()[0].body_text).toContain("Yes, send me details.");
    expect(jobs()[0].body_text).toContain("on LinkedIn");

    // Reading the same inbox again tells no one anything new.
    applyInboxPull(db(), account, [thread([old, fresh])]);
    expect(jobs()).toHaveLength(1);
  });
});
