// One file from a campaign's attachment library: download it, or take it out of the library.
//
//   GET    /api/workflows/attachments/:attachmentId   the file, as a download
//   DELETE /api/workflows/attachments/:attachmentId   remove it
import type { NextApiRequest, NextApiResponse } from "next";
import { getDb } from "@/lib/db";
import { readWorkflowAttachment, removeWorkflowAttachment } from "@/lib/outreach/attachments";
import { requireWorkspace } from "@/lib/workspace";

export const config = { api: { responseLimit: false } };

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "GET" && req.method !== "DELETE") {
    res.setHeader("Allow", ["GET", "DELETE"]);
    return res.status(405).end();
  }
  const ctx = requireWorkspace(req, res, req.method === "GET" ? "viewer" : "member");
  if (!ctx) return;
  const db = getDb();
  const id = String(req.query.attachmentId ?? "");

  if (req.method === "DELETE") {
    if (!removeWorkflowAttachment(db, ctx.workspaceId, id)) return res.status(404).json({ error: "File not found" });
    return res.status(204).end();
  }
  const file = readWorkflowAttachment(db, ctx.workspaceId, id);
  if (!file) return res.status(404).json({ error: "File not found" });
  // Always a download, never shown in the page: a file from outside is not to be trusted
  // to run here, whatever type it says it is.
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Length", String(file.content.length));
  res.setHeader("Cache-Control", "private, no-store");
  return res.status(200).send(file.content);
}
