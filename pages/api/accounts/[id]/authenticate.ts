import type { NextApiRequest, NextApiResponse } from "next";
import { getDb } from "@/lib/db";
import { requireWorkspace, requireWorkspaceEntity, recordAudit } from "@/lib/workspace";
import { parseImportedCookies, sanitizeSessionContextOverrides } from "@/lib/linkedin/cookie-import";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") return res.status(405).end();
  const ctx = requireWorkspace(req, res, "admin"); if (!ctx) return;

  const db = getDb();
  const id = req.query.id as string;
  if (!requireWorkspaceEntity(res, ctx, "accounts", id)) return;

  const account = db.prepare("SELECT * FROM accounts WHERE id = ? AND workspace_id = ?").get(id, ctx.workspaceId);
  if (!account) return res.status(404).json({ error: "Account not found" });

  const { li_at, document_cookie, cookies, session_context } = req.body as {
    li_at?: string;
    document_cookie?: string;
    cookies?: unknown;
    session_context?: unknown;
  };

  let storageState;
  try {
    storageState = parseImportedCookies({ li_at, document_cookie, cookies });
  } catch (err) {
    return res.status(400).json({ error: (err as Error).message });
  }
  const contextOverrides = sanitizeSessionContextOverrides(session_context);

  // Stored with the browser settings it will be used under (matching the source browser
  // when provided, plus the account's proxy if it has one), and any open browser dropped
  // so the next use starts from these cookies.
  const { closeSession, newSessionContext, recordSignedIn } = await import("@/lib/linkedin/session");
  recordSignedIn(id, storageState, "cookie", newSessionContext(id, contextOverrides));
  await closeSession(id);

  // Prove the cookie works before calling the account authenticated. A stale or mistyped
  // li_at used to be accepted here and only surface later, as a campaign failing contacts.
  // If the check itself cannot run (no browser on this host, a network error) the paste is
  // kept as given and reported as unverified — that is not evidence the cookie is bad.
  const { checkLinkedinSession } = await import("@/lib/linkedin/health");
  const { ProxyUnavailableError } = await import("@/lib/linkedin/navigation");
  try {
    const { signedIn } = await checkLinkedinSession(id, { quiet: true });
    if (!signedIn) {
      return res.status(400).json({ error: "LinkedIn did not accept this session cookie — it is expired or was copied incompletely. Copy a fresh li_at from a browser where you are signed in." });
    }
    recordAudit(ctx, "account.connected", "account", id, { method: "cookie" });
    return res.json({ ok: true, verified: true });
  } catch (err) {
    console.warn(`[authenticate] could not verify the session for ${id}:`, err instanceof Error ? err.message : err);
    recordAudit(ctx, "account.connected", "account", id, { method: "cookie", verified: false });
    return res.json({
      ok: true, verified: false,
      ...(err instanceof ProxyUnavailableError ? { detail: "The proxy for this account could not be reached, so the session could not be checked through it." } : {}),
    });
  }
}
