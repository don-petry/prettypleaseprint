import "server-only";

import { SOURCE_LABEL, type ImportSource } from "@/lib/import-source";
import { sourceUrl as appSourceUrl } from "@/lib/runtime";
import { StoryProblem } from "@/lib/stories";

/**
 * What every source's client needs when it talks to somebody else's server:
 * how long to wait, how much to read, who to say is calling, and how to fail.
 *
 * Shared by `import.ts` and `thingiverse.ts`. Which hosts may be called is not
 * here: each client holds its own, next to the code that calls them.
 */

export const problem = (status: number, message: string) => new StoryProblem(status, message);

/** What to do instead, appended to every failure that is not the requester's. */
const UPLOAD_INSTEAD = "Download the file and upload it here instead.";

/** The far end failed: which site, what it did, and what to do about it. */
export const siteProblem = (source: ImportSource, what: string) =>
  problem(502, `${SOURCE_LABEL[source]} ${what}. ${UPLOAD_INSTEAD}`);

export const API_TIMEOUT_MS = 15_000;
/** Generous: 250 MB from a CDN over a home line is minutes, not seconds. */
export const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
/** A listing is a few kilobytes. This is only so a wrong answer cannot be huge. */
export const MAX_API_BYTES = 2 * 1024 * 1024;

/** Says who is calling, and where the source is. Not a browser, and not pretending. */
export const userAgent = () => `PrettyPleasePrint (+${appSourceUrl()})`;

/** Read a body, giving up rather than buffering more than `limit` bytes. */
export async function readCapped(response: Response, limit: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > limit) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return new Uint8Array(0);

  // One buffer of the size allowed, filled in place. Collecting chunks and
  // joining them afterwards would hold the model twice at the moment it is
  // largest, and the slot gate is sized for holding it once.
  const out = new Uint8Array(limit);
  let length = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.byteLength > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    out.set(value, length);
    length += value.byteLength;
  }
  return out.subarray(0, length);
}
