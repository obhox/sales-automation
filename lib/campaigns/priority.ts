// How a campaign's mailboxes spend each day's email allowance: what share goes to a
// contact's first email, with the rest held for its follow-ups.
//
//   A campaign can name its own share, as a whole percent from 0 to 100; with none it
//   follows the workspace's default, and a workspace that has chosen nothing splits the
//   day evenly. The runner enforces the split only where a campaign's email track actually
//   has a follow-up to reserve room for — a single-step track always gets the whole day.
import type DatabaseType from "better-sqlite3";
import { getWorkspaceSetting, setWorkspaceSetting } from "@/lib/workspace-settings";

type DB = DatabaseType.Database;

export const MIN_FIRST_EMAIL_SHARE = 0;
export const MAX_FIRST_EMAIL_SHARE = 100;
/** The share of each day's email allowance reserved for first emails when nobody has chosen one. */
export const FALLBACK_FIRST_EMAIL_SHARE = 50;

const KEY = "email_priority_default";

export function isFirstEmailShare(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_FIRST_EMAIL_SHARE && value <= MAX_FIRST_EMAIL_SHARE;
}

export function workspaceFirstEmailShare(db: DB, workspaceId: string): number {
  const stored = getWorkspaceSetting(workspaceId, KEY, db);
  const parsed = stored === null ? NaN : Number(stored);
  return isFirstEmailShare(parsed) ? parsed : FALLBACK_FIRST_EMAIL_SHARE;
}

export function setWorkspaceFirstEmailShare(db: DB, workspaceId: string, share: number): void {
  setWorkspaceSetting(workspaceId, KEY, String(share), db);
}

/** The campaign's own choice, or null when it follows the workspace. */
export function campaignFirstEmailShareChoice(db: DB, workflowId: string): number | null {
  const stored = (db.prepare("SELECT email_priority FROM workflows WHERE id = ?").get(workflowId) as { email_priority: number | null } | undefined)?.email_priority;
  return isFirstEmailShare(stored) ? stored : null;
}

/** The share of a mailbox's day this campaign's first emails are held to right now. */
export function emailPriorityOf(db: DB, workflowId: string): number {
  const row = db.prepare("SELECT workspace_id FROM workflows WHERE id = ?").get(workflowId) as { workspace_id: string } | undefined;
  if (!row) return FALLBACK_FIRST_EMAIL_SHARE;
  return campaignFirstEmailShareChoice(db, workflowId) ?? workspaceFirstEmailShare(db, row.workspace_id);
}

/** Why this cannot be a campaign's priority setting, or null. null itself means "follow the workspace". */
export function firstEmailShareProblem(value: unknown): string | null {
  if (value === null || value === "inherit" || isFirstEmailShare(value)) return null;
  return "email_priority must be a whole number from 0 to 100, or inherit";
}

export function saveFirstEmailShareChoice(db: DB, workflowId: string, value: unknown): void {
  db.prepare("UPDATE workflows SET email_priority = ? WHERE id = ?").run(isFirstEmailShare(value) ? value : null, workflowId);
}

/** One day's email allowance, divided between a contact's first email and its follow-ups. */
export function splitDailyAllowance(limit: number, firstSharePercent: number): { first: number; followup: number } {
  const first = Math.min(limit, Math.max(0, Math.round((limit * firstSharePercent) / 100)));
  return { first, followup: limit - first };
}
