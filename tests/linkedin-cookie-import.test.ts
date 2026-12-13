import { describe, expect, it } from "vitest";
import type { Page } from "playwright";
import { parseImportedCookies, sanitizeSessionContextOverrides } from "@/lib/linkedin/cookie-import";
import { pollUntil } from "@/lib/linkedin/dom";
import { gotoLinkedin, isRedirectLoop, SessionExpiredError } from "@/lib/linkedin/navigation";
import { BUILT_IN, buildUserAgentOverride, contextForNewSession } from "@/lib/linkedin/session-context";

describe("parseImportedCookies", () => {
  it("pins li_at, JSESSIONID, and timezone to .www.linkedin.com to prevent redirect loops", () => {
    const state = parseImportedCookies({
      li_at: " my-li-at ",
      document_cookie: "JSESSIONID=\"ajax:1\"; timezone=Asia/Calcutta; lang=v=2",
    });
    expect(state.cookies).toEqual([
      {
        name: "li_at",
        value: "my-li-at",
        domain: ".www.linkedin.com",
        path: "/",
        httpOnly: true,
        secure: true,
        sameSite: "None",
      },
      { name: "JSESSIONID", value: "\"ajax:1\"", domain: ".www.linkedin.com", path: "/" },
      { name: "timezone", value: "Asia/Calcutta", domain: ".www.linkedin.com", path: "/" },
      { name: "lang", value: "v=2", domain: ".linkedin.com", path: "/" },
    ]);
  });

  it("imports a full Cookie-Editor JSON array preserving domains and HttpOnly flags", () => {
    const json = JSON.stringify([
      { name: "li_at", value: "tok123", domain: ".www.linkedin.com", path: "/", httpOnly: true, secure: true, sameSite: "no_restriction" },
      { name: "bscookie", value: "bs456", domain: ".www.linkedin.com", path: "/", httpOnly: true, secure: true, sameSite: "no_restriction" },
      { name: "dfpfpt", value: "dfp789", domain: ".linkedin.com", path: "/", httpOnly: true, secure: true, sameSite: "unspecified" },
      { name: "unrelated", value: "nope", domain: ".google.com", path: "/" },
    ]);
    const state = parseImportedCookies({ document_cookie: json });
    expect(state.cookies).toHaveLength(3);
    expect(state.cookies[0]).toMatchObject({ name: "li_at", domain: ".www.linkedin.com", httpOnly: true, sameSite: "None" });
    expect(state.cookies[1]).toMatchObject({ name: "bscookie", domain: ".www.linkedin.com", httpOnly: true, sameSite: "None" });
    expect(state.cookies[2]).toMatchObject({ name: "dfpfpt", domain: ".linkedin.com", httpOnly: true, sameSite: "Lax" });
  });

  it("rejects imports without li_at or with malformed JSON", () => {
    expect(() => parseImportedCookies({ document_cookie: "JSESSIONID=1" })).toThrow(/li_at cookie is required/);
    expect(() => parseImportedCookies({ document_cookie: "[{broken" })).toThrow(/Cookie JSON/);
  });
});

describe("sanitizeSessionContextOverrides & contextForNewSession", () => {
  it("preserves browser userAgent, locale, and valid timezoneId for cookie sessions", () => {
    const overrides = sanitizeSessionContextOverrides({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/135.0.0.0",
      locale: "en-IN",
      timezoneId: "Asia/Calcutta",
    });
    const record = contextForNewSession({}, overrides);
    expect(record).toMatchObject({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/135.0.0.0",
      locale: "en-IN",
      timezoneId: "Asia/Calcutta",
      proxy: null,
    });
  });

  it("ignores invalid timezones and keeps proxy timezone precedence", () => {
    const overrides = sanitizeSessionContextOverrides({ timezoneId: "Invalid/Zone", locale: "en-GB" });
    expect(overrides).toEqual({ locale: "en-GB" });
    const withProxy = contextForNewSession({ proxy_url: "http://proxy.example:8080", timezone: "Europe/Berlin" }, { timezoneId: "Asia/Calcutta" });
    expect(withProxy.timezoneId).toBe("Europe/Berlin");
    expect(contextForNewSession({})).toEqual(BUILT_IN);
  });

  it("derives CDP user-agent metadata matching the recorded macOS browser instead of Linux fallback", () => {
    const override = buildUserAgentOverride(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
      "en-US",
    );
    expect(override.platform).toBe("MacIntel");
    expect(override.acceptLanguage).toBe("en-US,en");
    expect(override.userAgentMetadata).toMatchObject({
      platform: "macOS",
      platformVersion: "10.15.7",
      fullVersion: "159.0.0.0",
      mobile: false,
    });
    expect(override.userAgentMetadata.brands.some(b => b.brand === "Google Chrome" && b.version === "159")).toBe(true);
  });
});

describe("gotoLinkedin redirect loop detection", () => {
  it("converts ERR_TOO_MANY_REDIRECTS into SessionExpiredError", async () => {
    expect(isRedirectLoop(new Error("page.goto: net::ERR_TOO_MANY_REDIRECTS at https://www.linkedin.com/in/test/"))).toBe(true);
    const fakePage = {
      goto: async () => {
        throw new Error("page.goto: net::ERR_TOO_MANY_REDIRECTS at https://www.linkedin.com/in/test/");
      },
      url: () => "https://www.linkedin.com/in/test/",
    } as unknown as Page;
    await expect(gotoLinkedin(fakePage, "https://www.linkedin.com/in/test/")).rejects.toBeInstanceOf(SessionExpiredError);
  });
});

describe("pollUntil navigation resilience", () => {
  it("retries when a client navigation destroys the execution context mid-read", async () => {
    let calls = 0;
    const fakePage = {
      url: () => "https://www.linkedin.com/in/example-profile/",
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    } as unknown as Page;

    const result = await pollUntil(
      fakePage,
      async () => {
        calls++;
        if (calls === 1) throw new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation");
        return { found: true };
      },
      v => v.found,
      2_000,
      10,
    );
    expect(result).toEqual({ found: true });
    expect(calls).toBe(2);
  });

  it("throws SessionExpiredError immediately if a navigation lands on an auth wall", async () => {
    const fakePage = {
      url: () => "https://www.linkedin.com/authwall?trk=gf",
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    } as unknown as Page;

    await expect(
      pollUntil(
        fakePage,
        async () => {
          throw new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation");
        },
        () => true,
        2_000,
        10,
      ),
    ).rejects.toBeInstanceOf(SessionExpiredError);
  });
});
