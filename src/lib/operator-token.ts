import "server-only";
import { tokenFrom } from "@/lib/request-token";

/**
 * `OPERATOR_TOKEN`: lets a tool on the owner's own machine pass on what an
 * admin tells it: approve this, the plate is clear, start that.
 *
 * Not the request token with more rights, but another one, so that the script
 * which finds models still cannot start a machine. Neither works where the
 * other does. The only thing that reads this one is `withOperatorToken` in
 * `src/lib/api.ts`, and the only routes behind it are under `/api/operator`.
 *
 * In the environment only, for the reason the request token is.
 */

/** Looked at nowhere else. */
export const OPERATOR_TOKEN_HEADER = "x-operator-token";

/**
 * The token, or null when this instance has none. Refused like the request
 * token when it will not do, and also when it is the request token: then
 * whoever holds that one would hold this one.
 */
export function operatorToken(env: Record<string, string | undefined> = process.env): string | null {
  const value = tokenFrom("OPERATOR_TOKEN", env);
  if (value !== null && value === env.REQUEST_TOKEN) {
    throw new Error("OPERATOR_TOKEN is the same as REQUEST_TOKEN. Make another one with: openssl rand -hex 32");
  }
  return value;
}
