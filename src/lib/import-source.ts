/**
 * Which sites a model may be imported from, and what counts as a link to one.
 *
 * Pure — no request, no database, no network — and deliberately apart from
 * `import.ts`, which is `server-only` because it makes the outbound calls. The
 * same split as `scope.ts` and `authz.ts`, for the same reason: the form needs
 * to know what a link looks like, and the suites exercise these rules directly
 * rather than re-implementing them.
 */

export const IMPORT_SOURCES = ["printables", "thingiverse"] as const;
export type ImportSource = (typeof IMPORT_SOURCES)[number];

export const SOURCE_LABEL: Record<ImportSource, string> = {
  printables: "Printables",
  thingiverse: "Thingiverse",
};

/** What a link to a model on each looks like, for the box one is pasted into. */
export const SOURCE_EXAMPLE: Record<ImportSource, string> = {
  printables: "https://www.printables.com/model/…",
  thingiverse: "https://www.thingiverse.com/thing:…",
};

type Env = Record<string, string | undefined>;

/**
 * The variable holding a source's credential, for a source that has one.
 *
 * The name only. This module is shared with the browser; the value is read in
 * `thingiverse.ts`, which is `server-only`.
 */
const SOURCE_CREDENTIAL: Partial<Record<ImportSource, string>> = {
  thingiverse: "THINGIVERSE_TOKEN",
};

/**
 * Why a source cannot be used for want of its credential, or null if it can.
 *
 * Never quotes the value, however wrong it is: this ends up in a log. A value
 * with a space or a line break in it is caught here for the same reason —
 * `fetch` would refuse it as a header, and its error message repeats it whole.
 */
export function credentialProblem(source: ImportSource, env: Env = process.env): string | null {
  const name = SOURCE_CREDENTIAL[source];
  if (!name) return null;
  const value = env[name];
  if (value === undefined || value.trim() === "") return `${SOURCE_LABEL[source]} needs ${name}, which is not set`;
  if (!/^[\x21-\x7e]+$/.test(value)) {
    return `${name} contains a space, a line break or another character no token has`;
  }
  return null;
}

/**
 * The sources this deployment has switched on. None, unless it says so.
 *
 * Importing makes the server fetch from a site its operator may never have
 * heard of, on the say-so of whoever is signed in. An instance that has run
 * for months without doing that should not start because it was upgraded. So it is opt-in, by name:
 * `IMPORT_SOURCES=printables`.
 *
 * A name that is not a source is an error rather than something to skip.
 * `IMPORT_SOURCES=printable` silently meaning "off" is the kind of quiet
 * fallback that costs an afternoon. So is naming a source whose credential is
 * missing: it could only ever fail, one requester at a time.
 *
 * This reads the environment only. Whether the environment or the owner's
 * setting applies is `src/lib/settings.ts`'s to decide — ask it
 * (`importSources()`), not this, for what is switched on right now.
 */
export function enabledSources(
  raw: string | undefined = process.env.IMPORT_SOURCES,
  env: Env = process.env,
): ImportSource[] {
  const names = (raw ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  const unknown = names.filter((name) => !(IMPORT_SOURCES as readonly string[]).includes(name));
  if (unknown.length > 0) {
    throw new Error(
      `IMPORT_SOURCES names ${unknown.map((n) => JSON.stringify(n)).join(", ")}, ` +
        `which is not a source this app can import from. Known: ${IMPORT_SOURCES.join(", ")}.`,
    );
  }
  const enabled = IMPORT_SOURCES.filter((source) => names.includes(source));
  for (const source of enabled) {
    const missing = credentialProblem(source, env);
    if (missing) throw new Error(`IMPORT_SOURCES names "${source}", but ${missing}.`);
  }
  return enabled;
}

/** The hosts a pasted link may name. Exact, never a suffix match. */
const PRINTABLES_HOSTS = new Set(["www.printables.com", "printables.com"]);

/**
 * `/model/3161-3d-benchy`, optionally behind a two-letter locale and followed
 * by a tab (`/files`, `/comments`). The id is the digits; the slug after it is
 * decoration and is thrown away.
 */
const PRINTABLES_PATH = /^\/(?:[a-z]{2}\/)?model\/(\d{1,12})(?:-[^/]*)?(?:\/.*)?$/;

/**
 * The model a Printables link points at, or null if it is not one.
 *
 * All this ever yields is a number. The link is parsed, the id is taken out,
 * and the link is thrown away — nothing the requester typed is fetched, stored
 * or echoed into a URL, which is what keeps this from being a way to make the
 * server request an address of somebody's choosing. The host is compared
 * whole after parsing, for the reason `safe-redirect.ts` sets out at length:
 * the question is what a URL parser makes of the string, and
 * `printables.com.evil.example` and `printables.com@evil.example` both
 * contain the right letters.
 */
export function parsePrintablesUrl(raw: string): { modelId: string } | null {
  return parseModelUrl(raw, PRINTABLES_HOSTS, PRINTABLES_PATH);
}

function parseModelUrl(raw: string, hosts: ReadonlySet<string>, path: RegExp): { modelId: string } | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || url.port) return null;
  if (!hosts.has(url.hostname)) return null;
  const match = path.exec(url.pathname);
  return match ? { modelId: match[1]! } : null;
}

const THINGIVERSE_HOSTS = new Set(["www.thingiverse.com", "thingiverse.com"]);

/**
 * `/thing:763622`, optionally followed by a tab (`/files`, `/comments`). No
 * leading zero: the API answers with the id as a number, which has none, and
 * the answer is held to being about the id that was asked for.
 */
const THINGIVERSE_PATH = /^\/thing:([1-9]\d{0,11})(?:\/.*)?$/;

/** The model a Thingiverse link points at, under the rules above. */
export function parseThingiverseUrl(raw: string): { modelId: string } | null {
  return parseModelUrl(raw, THINGIVERSE_HOSTS, THINGIVERSE_PATH);
}

/** Which source a link belongs to, among the ones given. */
export function identifySource(
  raw: string,
  enabled: readonly ImportSource[],
): { source: ImportSource; modelId: string } | null {
  if (enabled.includes("printables")) {
    const parsed = parsePrintablesUrl(raw);
    if (parsed) return { source: "printables", modelId: parsed.modelId };
  }
  if (enabled.includes("thingiverse")) {
    const parsed = parseThingiverseUrl(raw);
    if (parsed) return { source: "thingiverse", modelId: parsed.modelId };
  }
  return null;
}

/**
 * A stored source link, if it is one this app could have written.
 *
 * `Story.sourceUrl` is built by the server, so this should always pass. It is
 * checked again on the way out because the value is rendered as an `href`,
 * and a link is the one place a string from a database column can do harm by
 * being something other than what it claims.
 */
export function trustedSourceLink(stored: string | null | undefined): { href: string; label: string } | null {
  if (!stored) return null;
  let url: URL;
  try {
    url = new URL(stored);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.hostname === "www.printables.com" && PRINTABLES_PATH.test(url.pathname)) {
    return { href: url.toString(), label: SOURCE_LABEL.printables };
  }
  if (url.hostname === "www.thingiverse.com" && THINGIVERSE_PATH.test(url.pathname)) {
    return { href: url.toString(), label: SOURCE_LABEL.thingiverse };
  }
  return null;
}
