import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";

/**
 * `REQUEST_TOKEN`: lets the owner's own script add models to the library and
 * open requests for people, without signing in as anybody.
 *
 * It is not an account and must never become one. `currentUser()` knows
 * nothing about it; the only thing that reads it is `withRequestToken` in
 * `src/lib/api.ts`, and the only routes behind that are under `/api/helper`.
 * What it cannot do (approve, decline, retire, invite) is not refused there:
 * there is no route for it.
 *
 * In the environment only, and not among the owner's settings: a credential
 * that anybody with an admin's session could set or read would be one they
 * could keep after losing the session.
 */

const MIN_LENGTH = 32;

/**
 * A header of its own rather than `Authorization`, which Better Auth reads as
 * a session token on every route. This one is looked at nowhere else.
 */
export const REQUEST_TOKEN_HEADER = "x-request-token";

/**
 * The token, or null when this instance has none. Unset or empty is off.
 *
 * Anything else that will not do is an error by name, like a misspelt
 * `IMPORT_SOURCES`: too short to be a secret, or holding a character no header
 * can carry. The value is never quoted, because this ends up in a log.
 */
export function requestToken(env: Record<string, string | undefined> = process.env): string | null {
  return tokenFrom("REQUEST_TOKEN", env);
}

/** The same for either token (`src/lib/operator-token.ts` has the other). */
export function tokenFrom(name: "REQUEST_TOKEN" | "OPERATOR_TOKEN", env: Record<string, string | undefined>): string | null {
  const value = env[name];
  if (value === undefined || value === "") return null;
  if (!/^[\x21-\x7e]+$/.test(value)) {
    throw new Error(`${name} contains a space, a line break or another character no token has.`);
  }
  if (value.length < MIN_LENGTH) {
    throw new Error(
      `${name} is shorter than ${MIN_LENGTH} characters. Make one with: openssl rand -hex 32`,
    );
  }
  return value;
}

/** Hashed first, so neither the contents nor the length shows in the timing. */
export function isToken(token: string, presented: string | null): boolean {
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return presented !== null && timingSafeEqual(digest(token), digest(presented));
}
