import type { SessionContextOverrides } from "@/lib/linkedin/session-context";

export interface PlaywrightCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  expires?: number;
}

const WWW_DOMAIN_COOKIES = new Set(["li_at", "JSESSIONID", "timezone"]);
const LINKEDIN_COOKIE_DOMAIN = /(^|\.)linkedin\.com$/i;

function normalizeDomain(raw: unknown, cookieName: string): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed && LINKEDIN_COOKIE_DOMAIN.test(trimmed)) return trimmed;
  }
  return WWW_DOMAIN_COOKIES.has(cookieName) ? ".www.linkedin.com" : ".linkedin.com";
}

function normalizeSameSite(raw: unknown): "Strict" | "Lax" | "None" {
  if (typeof raw !== "string") return "None";
  const lower = raw.trim().toLowerCase();
  if (lower === "strict") return "Strict";
  if (lower === "lax" || lower === "unspecified") return "Lax";
  return "None";
}

function parseJsonCookieArray(raw: unknown): PlaywrightCookie[] | null {
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return null;
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      throw new Error("Cookie JSON could not be parsed. Paste a valid JSON array of cookies.");
    }
  }
  const list = Array.isArray(candidate)
    ? candidate
    : candidate && typeof candidate === "object" && Array.isArray((candidate as { cookies?: unknown }).cookies)
      ? (candidate as { cookies: unknown[] }).cookies
      : null;
  if (!list) return null;

  const out: PlaywrightCookie[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    const name = typeof c.name === "string" ? c.name.trim() : "";
    const value = typeof c.value === "string" ? c.value : "";
    if (!name || !value) continue;
    if (typeof c.domain === "string" && c.domain.trim() && !LINKEDIN_COOKIE_DOMAIN.test(c.domain.trim())) {
      continue;
    }
    const expiresRaw = typeof c.expires === "number" ? c.expires : typeof c.expirationDate === "number" ? c.expirationDate : undefined;
    out.push({
      name,
      value,
      domain: normalizeDomain(c.domain, name),
      path: typeof c.path === "string" && c.path.startsWith("/") ? c.path : "/",
      ...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
      secure: typeof c.secure === "boolean" ? c.secure : true,
      sameSite: normalizeSameSite(c.sameSite),
      ...(expiresRaw && Number.isFinite(expiresRaw) && expiresRaw > 0 ? { expires: expiresRaw } : {}),
    });
  }
  return out;
}

function parseDocumentCookieString(raw: string): PlaywrightCookie[] {
  const out: PlaywrightCookie[] = [];
  for (const part of raw.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const name = part.slice(0, eqIdx).trim();
    const value = part.slice(eqIdx + 1).trim();
    if (!name || !value) continue;
    out.push({
      name,
      value,
      domain: normalizeDomain(undefined, name),
      path: "/",
    });
  }
  return out;
}

/**
 * Build a Playwright storageState from either raw `li_at` + `document.cookie`,
 * or a JSON cookie export (Cookie-Editor / DevTools / Playwright storageState).
 */
export function parseImportedCookies(input: {
  li_at?: string;
  document_cookie?: string;
  cookies?: unknown;
}): { cookies: PlaywrightCookie[]; origins: [] } {
  const fromJson =
    parseJsonCookieArray(input.cookies)
    ?? (input.document_cookie ? parseJsonCookieArray(input.document_cookie) : null)
    ?? (input.li_at ? parseJsonCookieArray(input.li_at) : null);

  const collected: PlaywrightCookie[] = [];
  if (fromJson) {
    collected.push(...fromJson);
  } else if (input.document_cookie) {
    collected.push(...parseDocumentCookieString(input.document_cookie));
  }

  const trimmedLiAt = input.li_at && !input.li_at.trim().startsWith("[") && !input.li_at.trim().startsWith("{")
    ? input.li_at.trim()
    : "";
  if (trimmedLiAt) {
    const withoutOld = collected.filter((c) => c.name !== "li_at");
    collected.length = 0;
    collected.push(
      {
        name: "li_at",
        value: trimmedLiAt,
        domain: ".www.linkedin.com",
        path: "/",
        httpOnly: true,
        secure: true,
        sameSite: "None",
      },
      ...withoutOld,
    );
  }

  // Deduplicate by name + domain, preserving order so li_at stays prominent.
  const seen = new Set<string>();
  const deduped: PlaywrightCookie[] = [];
  for (const c of collected) {
    const key = `${c.name}@${c.domain}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(c);
  }

  const hasLiAt = deduped.some((c) => c.name === "li_at" && c.value.length > 0);
  if (!hasLiAt) {
    throw new Error("li_at cookie is required");
  }

  return { cookies: deduped, origins: [] };
}

/** Sanitize optional browser fingerprint overrides submitted with pasted cookies. */
export function sanitizeSessionContextOverrides(raw: unknown): SessionContextOverrides | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const src = raw as Record<string, unknown>;
  const out: SessionContextOverrides = {};
  if (typeof src.userAgent === "string") {
    const ua = src.userAgent.trim();
    if (ua && ua.length <= 512) out.userAgent = ua;
  }
  if (typeof src.locale === "string") {
    const loc = src.locale.trim();
    if (loc && loc.length <= 32) out.locale = loc;
  }
  if (typeof src.timezoneId === "string") {
    const tz = src.timezoneId.trim();
    if (tz && tz.length <= 64) {
      try {
        Intl.DateTimeFormat(undefined, { timeZone: tz });
        out.timezoneId = tz;
      } catch {
        // Ignore invalid IANA timezone string
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
