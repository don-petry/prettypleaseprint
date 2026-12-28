/**
 * Which sites the search page asks, and the rules it asks them under.
 *
 * Pure, and apart from `site-search.ts`, for the reason `import-source.ts` is
 * apart from `import.ts`: the suite exercises these rules directly.
 */

export const SEARCH_SOURCES = ["thingiverse", "cults3d", "myminifactory"] as const;
export type SearchSource = (typeof SEARCH_SOURCES)[number];

export const SEARCH_LABEL: Record<SearchSource, string> = {
  thingiverse: "Thingiverse",
  cults3d: "Cults3D",
  myminifactory: "MyMiniFactory",
};

type Env = Record<string, string | undefined>;

/** The variables holding each site's credential. All three want one. */
const CREDENTIALS: Record<SearchSource, readonly string[]> = {
  thingiverse: ["THINGIVERSE_TOKEN"],
  cults3d: ["CULTS3D_USERNAME", "CULTS3D_API_KEY"],
  myminifactory: ["MYMINIFACTORY_API_KEY"],
};

/** Why a site cannot be asked, or null. Never quotes a value: it ends up in a log. */
function credentialProblem(source: SearchSource, env: Env): string | null {
  for (const name of CREDENTIALS[source]) {
    const value = env[name];
    if (value === undefined || value.trim() === "") return `${SEARCH_LABEL[source]} needs ${name}, which is not set`;
    if (!/^[\x21-\x7e]+$/.test(value)) {
      return `${name} contains a space, a line break or another character no credential has`;
    }
    // Basic authentication ends the name at the first colon.
    if (name === "CULTS3D_USERNAME" && value.includes(":")) return `${name} contains a colon`;
  }
  return null;
}

/**
 * The sites this deployment searches. None, unless `SEARCH_SOURCES` says so.
 *
 * Opt-in by name and loud about a mistake, as `IMPORT_SOURCES` is and for its
 * reasons. Unlike that one it is the environment's alone: every site here
 * needs a credential from there first, so a switch on the settings page could
 * not turn one on by itself.
 */
export function searchSources(env: Env = process.env): SearchSource[] {
  const names = (env.SEARCH_SOURCES ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  const unknown = names.filter((name) => !(SEARCH_SOURCES as readonly string[]).includes(name));
  if (unknown.length > 0) {
    throw new Error(
      `SEARCH_SOURCES names ${unknown.map((n) => JSON.stringify(n)).join(", ")}, ` +
        `which is not a site this app can search. Known: ${SEARCH_SOURCES.join(", ")}.`,
    );
  }
  const enabled = SEARCH_SOURCES.filter((source) => names.includes(source));
  for (const source of enabled) {
    const missing = credentialProblem(source, env);
    if (missing) throw new Error(`SEARCH_SOURCES names "${source}", but ${missing}.`);
  }
  return enabled;
}

export const MAX_QUERY = 80;

/**
 * What was typed, as it is sent and cached, or null if it is nothing to search
 * for. It has to hold two letters or digits: one of the sites takes it as a
 * path segment, where `..` is a direction rather than a word.
 */
export function searchQuery(raw: string): string | null {
  const q = plainText(raw, MAX_QUERY).toLowerCase();
  return (q.match(/[\p{L}\p{N}]/gu) ?? []).length >= 2 ? q : null;
}

/**
 * Text from outside, as one line of at most `max` characters.
 *
 * React escapes what it renders, so this is not about markup. It drops control
 * characters and the invisible ones that reverse the direction of the text
 * around them, with which a title could rewrite the line it sits in.
 */
export function plainText(raw: string, max: number): string {
  const line = raw.replace(/[\p{Cc}\s؜‎‏‪-‮⁦-⁩]+/gu, " ").trim();
  return [...line].slice(0, max).join("").trim();
}

/** An address on exactly one of these origins, or null. */
export function addressOn(raw: unknown, origins: readonly string[]): string | null {
  if (typeof raw !== "string" || raw.length > 2000) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  // `origin` holds the scheme, the whole host and any port.
  if (!origins.includes(url.origin) || url.username || url.password) return null;
  return url.href;
}

/**
 * The hosts the sites keep pictures on. Exact names; anything else gets no
 * picture. A site that moves its pictures needs a line here.
 */
export const IMAGE_ORIGINS: Record<SearchSource, readonly string[]> = {
  thingiverse: ["https://cdn.thingiverse.com"],
  cults3d: ["https://images.cults3d.com", "https://files.cults3d.com", "https://fbi.cults3d.com"],
  myminifactory: ["cdn", "cdn2", "dl", "dl2", "dl4", "images2"].map((host) => `https://${host}.myminifactory.com`),
};

/** What an image is by its first bytes, whatever it was called. Not SVG, which can hold script. */
export function imageType(bytes: Uint8Array): string | null {
  const text = String.fromCharCode(...bytes.subarray(0, 12));
  if (text.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (text.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (text.startsWith("GIF87a") || text.startsWith("GIF89a")) return "image/gif";
  if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "image/webp";
  if (text.slice(4, 12) === "ftypavif") return "image/avif";
  return null;
}

/** At most so many in each stretch of time. In memory, so a restart forgets. */
export class Budget {
  private spent: number[] = [];
  constructor(private readonly limits: readonly { ms: number; max: number }[]) {}

  /** Spend one, or `false` when any of the limits is reached. */
  take(now = Date.now()): boolean {
    const longest = Math.max(...this.limits.map((l) => l.ms));
    this.spent = this.spent.filter((at) => at > now - longest);
    if (this.limits.some((l) => this.spent.filter((at) => at > now - l.ms).length >= l.max)) return false;
    this.spent.push(now);
    return true;
  }
}

const MINUTE = 60_000;

/**
 * What this instance asks of one site. Thingiverse publishes 300 calls per five
 * minutes, and imports need some of them. Cults3D says its limit can change;
 * its users report about 500 a day. MyMiniFactory publishes none.
 */
export const SITE_LIMITS = [{ ms: 5 * MINUTE, max: 60 }, { ms: 24 * 60 * MINUTE, max: 400 }];

/** What one person may ask of all of them, so that nobody spends it alone. */
export const PERSON_LIMITS = [{ ms: 5 * MINUTE, max: 20 }];
