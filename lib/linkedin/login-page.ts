/**
 * Two things the server-side sign-in needs to know about LinkedIn's login page.
 */
import type { Locator, Page } from "playwright";

/**
 * Wait until the login page will act on what is typed into it.
 *
 * LinkedIn's login page is served with its fields already drawn and no `<form>` around
 * them: until the page's scripts have loaded and attached themselves, typing works and
 * Enter does nothing at all. A sign-in submitted in that window is never sent. React
 * marks an element it has attached to with a `__reactProps…` key; the older login page
 * was a plain form, which submits without any script.
 *
 * False when that has not happened within the time allowed.
 */
export async function waitUntilListening(field: Locator, timeoutMs = 25_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ready = await field
      .evaluate(
        (el) => !!el.closest("form[action]") || Object.keys(el).some((key) => key.startsWith("__reactProps")),
        undefined,
        { timeout: Math.max(1, deadline - Date.now()) },
      )
      .catch(() => false);
    if (ready) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** The text on the page, line by line. Empty when it cannot be read. */
export async function pageLines(page: Page): Promise<string[]> {
  const text = await page.locator("body").innerText({ timeout: 3_000 }).catch(() => "");
  return text.split("\n").map((line) => line.trim()).filter(Boolean);
}

/**
 * What the page says now that it did not say before: after a sign-in that went nowhere,
 * that is LinkedIn's own explanation, whatever words it uses for it today.
 */
export function whatAppeared(before: string[], after: string[]): string | null {
  if (before.length === 0) return null;
  const seen = new Set(before);
  const fresh = [...new Set(after.filter((line) => !seen.has(line)))];
  return fresh.join(" ").slice(0, 300) || null;
}
