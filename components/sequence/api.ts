// Requests the sequence builder makes outside the draft it autosaves: uploading and
// removing a file an email step sends with it. The file itself is not JSON, so it does not
// go through api().
import { api, ApiError } from "@/lib/client/api";
import type { AttachmentMeta } from "./model";

export async function uploadStepAttachment(workflowId: string, file: File): Promise<AttachmentMeta> {
  const response = await fetch(`/api/workflows/${encodeURIComponent(workflowId)}/attachments?filename=${encodeURIComponent(file.name)}`, {
    method: "POST", headers: { "Content-Type": file.type || "application/octet-stream" }, body: file,
  });
  if (response.ok) return ((await response.json()) as { attachment: AttachmentMeta }).attachment;
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  throw new ApiError(response.status, body?.error ?? "That file could not be added.", body);
}

export const removeStepAttachment = (attachmentId: string) => api(`/api/workflows/attachments/${encodeURIComponent(attachmentId)}`, { method: "DELETE" });
