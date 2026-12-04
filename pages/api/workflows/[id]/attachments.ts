// Add a file to a campaign's attachment library, for an email step to send with it. The
// body is the file as it is; its name comes in the query string and its type in Content-Type.
//
//   POST /api/workflows/:id/attachments?filename=brochure.pdf   (body: the file)   201 { attachment }
import type { NextApiRequest, NextApiResponse } from "next";
import { getDb } from "@/lib/db";
import { addWorkflowAttachment, ATTACHMENT_MAX_BYTES } from "@/lib/outreach/attachments";
import { requireWorkspace, requireWorkspaceEntity } from "@/lib/workspace";

// The body is a file, not JSON: read as it arrives, and refused as soon as it is too big.
export const config = { api: { bodyParser: false } };

function readBody(req: NextApiRequest, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) { resolve(null); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") {
    res.setHeader("Allow", ["POST"]);
    return res.status(405).end();
  }
  const ctx = requireWorkspace(req, res, "member");
  if (!ctx) return;
  const db = getDb();
  const workflowId = req.query.id as string;
  if (!requireWorkspaceEntity(res, ctx, "workflows", workflowId)) return;

  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > ATTACHMENT_MAX_BYTES) return res.status(413).json({ error: `A file can be at most ${ATTACHMENT_MAX_BYTES / 1024 / 1024} MB` });
  // A test hands the bytes over already read; a real request is a stream.
  const content = Buffer.isBuffer(req.body) ? req.body : await readBody(req, ATTACHMENT_MAX_BYTES);
  if (!content) return res.status(413).json({ error: `A file can be at most ${ATTACHMENT_MAX_BYTES / 1024 / 1024} MB` });
  try {
    const attachment = addWorkflowAttachment(db, ctx.workspaceId, workflowId, {
      filename: typeof req.query.filename === "string" ? req.query.filename : "attachment",
      contentType: String(req.headers["content-type"] ?? "application/octet-stream").split(";")[0].trim(),
      content,
    });
    return res.status(201).json({ attachment });
  } catch (error) {
    return res.status(400).json({ error: error instanceof Error ? error.message : "That file could not be added" });
  }
}
