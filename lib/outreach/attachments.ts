// Files an email step sends with it. Content lives in its own table, scoped to the
// campaign (not the step — a new step in the builder has no id until the sequence is first
// published), and a step just keeps the ids of the ones it uses. Uploaded once, a file is
// read fresh at send time for every contact the step goes to, instead of being copied into
// each contact's own email job: a 5 MB PDF sent to five thousand contacts would otherwise be
// five thousand copies of the same bytes.
import { randomUUID } from "crypto";
import type DatabaseType from "better-sqlite3";

type DB = DatabaseType.Database;

export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
/** Per step, so one email cannot be weighed down with an attachment on every version. */
export const STEP_ATTACHMENTS_MAX_COUNT = 5;
export const STEP_ATTACHMENTS_MAX_TOTAL_BYTES = 20 * 1024 * 1024;

export interface AttachmentMeta { id: string; filename: string; content_type: string; size_bytes: number }

const sanitizeFilename = (name: string) => {
  const base = name.split(/[/\\]/).pop() ?? "";
  return (base || "attachment").slice(0, 180);
};

/** Add a file to a campaign's library of attachments. Validate the step's own count and total first. */
export function addWorkflowAttachment(db: DB, workspaceId: string, workflowId: string, file: { filename: string; contentType: string; content: Buffer }): AttachmentMeta {
  if (file.content.length > ATTACHMENT_MAX_BYTES) throw new Error(`A file can be at most ${ATTACHMENT_MAX_BYTES / 1024 / 1024} MB`);
  const id = randomUUID();
  const filename = sanitizeFilename(file.filename);
  db.prepare(`INSERT INTO workflow_attachments (id, workspace_id, workflow_id, filename, content_type, size_bytes, content)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, workspaceId, workflowId, filename, file.contentType || "application/octet-stream", file.content.length, file.content);
  return { id, filename, content_type: file.contentType || "application/octet-stream", size_bytes: file.content.length };
}

export function removeWorkflowAttachment(db: DB, workspaceId: string, attachmentId: string): boolean {
  return db.prepare("DELETE FROM workflow_attachments WHERE id = ? AND workspace_id = ?").run(attachmentId, workspaceId).changes > 0;
}

export function readWorkflowAttachment(db: DB, workspaceId: string, attachmentId: string): { filename: string; content_type: string; content: Buffer } | null {
  return (db.prepare("SELECT filename, content_type, content FROM workflow_attachments WHERE id = ? AND workspace_id = ?").get(attachmentId, workspaceId) as
    { filename: string; content_type: string; content: Buffer } | undefined) ?? null;
}

/**
 * The files a step currently has, with their content, in the order it lists them — read
 * fresh from the step's own `email_attachments_json` and this workflow's attachment library.
 * An id that no longer resolves (its file was removed from under the step) is quietly
 * skipped rather than failing the send.
 */
export function stepAttachmentContents(db: DB, stepId: string): Array<{ filename: string; contentType: string; content: Buffer }> {
  const step = db.prepare("SELECT workflow_id, email_attachments_json FROM workflow_steps WHERE id = ?").get(stepId) as
    { workflow_id: string; email_attachments_json: string | null } | undefined;
  if (!step?.email_attachments_json) return [];
  let ids: string[] = [];
  try { ids = (JSON.parse(step.email_attachments_json) as AttachmentMeta[]).map((meta) => meta.id).filter((id) => typeof id === "string"); } catch { return []; }
  if (!ids.length) return [];
  const rows = db.prepare(`SELECT id, filename, content_type, content FROM workflow_attachments WHERE workflow_id = ? AND id IN (${ids.map(() => "?").join(",")})`)
    .all(step.workflow_id, ...ids) as Array<{ id: string; filename: string; content_type: string; content: Buffer }>;
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => byId.get(id)).filter((row): row is NonNullable<typeof row> => Boolean(row))
    .map((row) => ({ filename: row.filename, contentType: row.content_type, content: row.content }));
}

/**
 * Copy one workflow's attachments onto another, new ids included, for copySequence(). Returns
 * how each old id maps to its copy, so the steps being copied can be re-pointed at them.
 */
export function copyWorkflowAttachments(db: DB, workspaceId: string, fromWorkflowId: string, toWorkflowId: string): Map<string, AttachmentMeta> {
  const rows = db.prepare("SELECT id, filename, content_type, content FROM workflow_attachments WHERE workflow_id = ?").all(fromWorkflowId) as
    Array<{ id: string; filename: string; content_type: string; content: Buffer }>;
  const remap = new Map<string, AttachmentMeta>();
  for (const row of rows) remap.set(row.id, addWorkflowAttachment(db, workspaceId, toWorkflowId, { filename: row.filename, contentType: row.content_type, content: row.content }));
  return remap;
}
