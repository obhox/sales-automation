// Accounts whose LinkedIn browser steps keep failing for no recognised reason, and
// when each is tried again.
//
// Kept in memory on purpose, like the proxy hold. Losing it (a restart) costs one
// more run at a session that may still be sick, which the consecutive-failure
// counter in the runner will stop again within a few profiles.

/** How long an account waits before its LinkedIn steps are tried again. */
export const BROWSER_FAILURE_HOLD_MINUTES = 60;

const holds = new Map<string, number>();

export function holdForBrowserFailures(accountId: string, now: number = Date.now()): void {
  holds.set(accountId, now + BROWSER_FAILURE_HOLD_MINUTES * 60_000);
}

/** When the account's LinkedIn steps are tried again (ms), or null when it is not being held. */
export function browserFailureHeldUntil(accountId: string, now: number = Date.now()): number | null {
  const until = holds.get(accountId);
  if (until === undefined) return null;
  if (until <= now) {
    holds.delete(accountId);
    return null;
  }
  return until;
}

/** Stop holding an account (it signed in again), or every account when none is named. */
export function releaseBrowserFailureHold(accountId?: string): void {
  if (accountId === undefined) holds.clear();
  else holds.delete(accountId);
}
