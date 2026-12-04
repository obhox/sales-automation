// Files an email step sends with it: uploaded to a campaign's attachment library, carried
// on the step through publish/load/copy, and picked up at send time by the step's id.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextApiRequest, NextApiResponse } from "next";
import { getDb } from "@/lib/db";
import { randomUUID } from "crypto";

const smtp = vi.hoisted(() => ({ sent: [] as Array<{ to: string; subject: string; attachments?: Array<{ filename: string; contentType: string; content: Buffer }> }> }));
vi.mock("@/lib/email/sender", () => ({
  sendEmail: async (_account: unknown, to: string, subject: string, _body: string, options: { messageId: string; attachments?: Array<{ filename: string; contentType: string; content: Buffer }> }) => {
    smtp.sent.push({ to, subject, attachments: options.attachments });
    return { messageId: options.messageId };
  },
}));

import { addWorkflowAttachment, readWorkflowAttachment, removeWorkflowAttachment, stepAttachmentContents } from "@/lib/outreach/attachments";
import { copySequence, loadSequence, publishSequence, sequenceProblem, type StepInput } from "@/lib/outreach/publish";
import { dispatchEmailJob, enqueueEmail } from "@/lib/email/infrastructure";
import attachmentsRoute from "@/pages/api/workflows/[id]/attachments";
import attachmentRoute from "@/pages/api/workflows/attachments/[attachmentId]";
import { ctxHeaders } from "./helpers/ctx";

const db = () => getDb();
let seq = 0;

type Handler = (req: NextApiRequest, res: NextApiResponse) => unknown;
async function call(handler: Handler, req: Partial<NextApiRequest>) {
  const res: Record<string, unknown> = { statusCode: 200, body: undefined, headers: {} as Record<string, string> };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (payload: unknown) => { res.body = payload; return res; };
  res.send = (payload: unknown) => { res.body = payload; return res; };
  res.end = () => res;
  res.setHeader = (name: string, value: string) => { (res.headers as Record<string, string>)[name] = value; return res; };
  await handler({ query: {}, body: {}, headers: {}, ...req } as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return res as unknown as { statusCode: number; body: Record<string, unknown>; headers: Record<string, string> };
}

function campaign() {
  const n = ++seq;
  const ws = `ws-att-${n}`;
  const workflow = `att-wf-${n}`;
  db().prepare("INSERT INTO workspaces (id, name, slug) VALUES (?, ?, ?)").run(ws, ws, ws);
  db().prepare("INSERT INTO workflows (id, name, workspace_id, prompt, send_in_recipient_tz) VALUES (?, 'Campaign', ?, 'Be brief.', 1)").run(workflow, ws);
  return { ws, workflow, headers: ctxHeaders(ws, { userId: `att-member-${n}`, role: "member" }), viewer: ctxHeaders(ws, { userId: `att-viewer-${n}`, role: "viewer" }) };
}

const email = (subject: string, extra: Partial<StepInput> = {}): StepInput => ({ step_type: "email", email_subject: subject, email_body: `Body of ${subject}`, ...extra });

describe("a campaign's attachment library", () => {
  it("is added to by one workspace and reachable only by it", async () => {
    const c = campaign();
    const other = campaign();
    const uploaded = await call(attachmentsRoute, { method: "POST", query: { id: c.workflow, filename: "brochure.pdf" }, body: Buffer.from("%PDF-1.7 brochure") as never, headers: { ...c.headers, "content-type": "application/pdf" } });
    expect(uploaded.statusCode).toBe(201);
    const file = uploaded.body.attachment as { id: string; filename: string; content_type: string; size_bytes: number };
    expect(file).toMatchObject({ filename: "brochure.pdf", content_type: "application/pdf", size_bytes: 17 });

    const download = await call(attachmentRoute, { method: "GET", query: { attachmentId: file.id }, headers: c.viewer });
    expect(download.statusCode).toBe(200);
    expect(String(download.body)).toBe("%PDF-1.7 brochure");
    expect(download.headers["Content-Disposition"]).toMatch(/filename\*=UTF-8''brochure\.pdf$/);

    // A different workspace cannot read or remove it, even knowing its id.
    expect((await call(attachmentRoute, { method: "GET", query: { attachmentId: file.id }, headers: other.headers })).statusCode).toBe(404);
    expect((await call(attachmentRoute, { method: "DELETE", query: { attachmentId: file.id }, headers: other.headers })).statusCode).toBe(404);

    expect((await call(attachmentRoute, { method: "DELETE", query: { attachmentId: file.id }, headers: c.headers })).statusCode).toBe(204);
    expect(readWorkflowAttachment(db(), c.ws, file.id)).toBeNull();
  });

  it("refuses a file over its size limit", async () => {
    const c = campaign();
    const huge = await call(attachmentsRoute, { method: "POST", query: { id: c.workflow, filename: "huge.bin" }, body: Buffer.alloc(10 * 1024 * 1024 + 1) as never, headers: { ...c.headers, "content-length": String(10 * 1024 * 1024 + 1) } });
    expect(huge.statusCode).toBe(413);
    expect(db().prepare("SELECT COUNT(*) AS c FROM workflow_attachments WHERE workflow_id = ?").get(c.workflow)).toEqual({ c: 0 });
  });
});

describe("attachments on a step", () => {
  it("rejects too many files or too much weight, and otherwise round-trips through publish and load", () => {
    const c = campaign();
    const file = addWorkflowAttachment(db(), c.ws, c.workflow, { filename: "deck.pdf", contentType: "application/pdf", content: Buffer.from("deck") });

    const tooMany = email("Hi", { email_attachments: Array.from({ length: 6 }, (_, i) => ({ ...file, id: `${file.id}-${i}` })) });
    expect(sequenceProblem([tooMany])).toMatch(/at most 5 files/);

    const tooHeavy = email("Hi", { email_attachments: [{ ...file, size_bytes: 21 * 1024 * 1024 }] });
    expect(sequenceProblem([tooHeavy])).toMatch(/20 MB/);

    const good = email("Hi", { email_attachments: [file] });
    expect(sequenceProblem([good])).toBeNull();

    publishSequence(db(), c.workflow, [good], { byId: true });
    const loaded = loadSequence(db(), c.workflow);
    expect(loaded.steps[0].email_attachments).toEqual([file]);
  });

  it("is copied with its own files when a campaign is duplicated", () => {
    const c = campaign();
    // A duplicate always lands in the same workspace as its original — see
    // pages/api/workflows/[id]/duplicate.ts — so the copy's target workflow is too.
    const targetWorkflow = `att-wf-${++seq}`;
    db().prepare("INSERT INTO workflows (id, name, workspace_id, prompt, send_in_recipient_tz) VALUES (?, 'Copy', ?, 'Be brief.', 1)").run(targetWorkflow, c.ws);
    const file = addWorkflowAttachment(db(), c.ws, c.workflow, { filename: "deck.pdf", contentType: "application/pdf", content: Buffer.from("deck") });
    publishSequence(db(), c.workflow, [email("Hi", { email_attachments: [file] })], { byId: true });

    copySequence(db(), c.ws, c.workflow, targetWorkflow);
    const copied = loadSequence(db(), targetWorkflow).steps[0];
    expect(copied.email_attachments).toHaveLength(1);
    const copiedFile = copied.email_attachments![0];
    expect(copiedFile.id).not.toBe(file.id);
    expect(copiedFile).toMatchObject({ filename: "deck.pdf", content_type: "application/pdf", size_bytes: 4 });

    // The copy does not depend on the original: removing it leaves the copy's file intact.
    removeWorkflowAttachment(db(), c.ws, file.id);
    expect(readWorkflowAttachment(db(), c.ws, copiedFile.id)?.content.toString()).toBe("deck");
  });
});

describe("sending an email step's files", () => {
  beforeEach(() => { smtp.sent.length = 0; });

  function mailbox(ws: string) {
    const id = `att-mbx-${++seq}`;
    db().prepare("INSERT INTO email_accounts (id, workspace_id, name, from_email, smtp_host, username, password, is_verified) VALUES (?, ?, 'Outbound', ?, 'smtp.invalid', 'user', 'pass', 1)").run(id, ws, `out${seq}@example.test`);
    return id;
  }

  it("attaches whatever the step currently lists, read live rather than copied at enqueue time", async () => {
    const c = campaign();
    const file = addWorkflowAttachment(db(), c.ws, c.workflow, { filename: "deck.pdf", contentType: "application/pdf", content: Buffer.from("deck") });
    const published = publishSequence(db(), c.workflow, [email("Hi", { email_attachments: [file] })], { byId: true });
    const stepId = published.steps[0].id;
    const account = mailbox(c.ws);

    expect(stepAttachmentContents(db(), stepId).map((f) => [f.filename, f.content.toString()])).toEqual([["deck.pdf", "deck"]]);

    const queued = enqueueEmail({ workspaceId: c.ws, emailAccountId: account, idempotencyKey: randomUUID(), to: "lead@example.test", subject: "Hi", body: "Hello", stepId });
    await dispatchEmailJob(queued.id);
    expect(smtp.sent[0].attachments?.map((f) => [f.filename, f.content.toString()])).toEqual([["deck.pdf", "deck"]]);

    const sent = db().prepare("SELECT status FROM email_jobs WHERE id = ?").get(queued.id) as { status: string };
    expect(sent.status).toBe("sent");
  });

  it("sends nothing extra for a job with no step", async () => {
    const c = campaign();
    const account = mailbox(c.ws);
    const queued = enqueueEmail({ workspaceId: c.ws, emailAccountId: account, idempotencyKey: randomUUID(), to: "lead@example.test", subject: "Hi", body: "Hello" });
    await dispatchEmailJob(queued.id);
    expect(smtp.sent.find((m) => m.to === "lead@example.test")?.attachments ?? []).toEqual([]);
  });
});
