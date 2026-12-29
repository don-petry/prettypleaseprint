import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

import { MAX_API_BYTES, readCapped, userAgent } from "@/lib/import-http";
import {
  Budget,
  IMAGE_ORIGINS,
  PERSON_LIMITS,
  SEARCH_LABEL,
  SITE_LIMITS,
  addressOn,
  imageType,
  plainText,
  searchSources,
  type SearchSource,
} from "@/lib/search-source";

/**
 * Asking other sites for models.
 *
 * The person signed in chooses the words and nothing else. The addresses are
 * the three below, redirects are an error, and what goes out is the words, the
 * instance's own credential and the app's name: nothing about who is asking.
 *
 * Nothing thrown in here reaches the page. A site that fails is an answer,
 * `{ ok: false, why }`, and the page says which one it was.
 *
 * No log line holds the words, a URL or an error's own message. MyMiniFactory
 * takes its key in the address, and the words are somebody's business.
 */

/** For one site, from the connection to the last byte. */
const SITE_TIMEOUT_MS = 8_000;
const IMAGE_TIMEOUT_MS = 8_000;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const PER_SITE = 12;
const CACHE_MS = 10 * 60_000;
const CACHE_ENTRIES = 300;

export type SiteModel = {
  id: string;
  title: string;
  designer: string | null;
  license: string | null;
  /** The model's page on its own site. */
  url: string;
  /** This app's address for its picture, never the site's. */
  thumbnail: string | null;
};

export type Failure = "timeout" | "unreachable" | "credential" | "limited" | "resting" | "challenge" | "unreadable" | "refused";
export type SiteAnswer = { ok: true; models: SiteModel[] } | { ok: false; why: Failure };

class SiteFailure extends Error {
  constructor(readonly why: Failure, readonly retryAfterMs = 0) {
    super(why);
  }
}

/**
 * `SEARCH_BASE` moves every address here to one stand-in, for `verify:search`,
 * as `IMPORT_THINGIVERSE_BASE` does for the importer. The credentials go to it
 * too. Do not set it in a deployment.
 */
function siteBase(source: SearchSource): string {
  const stand = process.env.SEARCH_BASE;
  if (stand) return `${new URL(stand).origin}/${source}`;
  return {
    thingiverse: "https://api.thingiverse.com",
    cults3d: "https://cults3d.com",
    myminifactory: "https://www.myminifactory.com",
  }[source];
}

const imageOrigins = (source: SearchSource): readonly string[] =>
  process.env.SEARCH_BASE ? [new URL(process.env.SEARCH_BASE).origin] : IMAGE_ORIGINS[source];

// ---------------------------------------------------------------------------
// One request to one site
// ---------------------------------------------------------------------------

/** Name and code, as in `thingiverse.ts`, but never the message. */
function reason(error: unknown): string {
  const { name, cause } = error as { name?: unknown; cause?: { code?: unknown } };
  return [name, cause?.code].filter((part) => typeof part === "string").join(": ") || "unknown error";
}

function refusal(response: Response): SiteFailure {
  if (response.headers.get("cf-mitigated") === "challenge") return new SiteFailure("challenge");
  if (response.status === 401) return new SiteFailure("credential");
  if (response.status === 429) {
    const seconds = Number(response.headers.get("retry-after"));
    return new SiteFailure("limited", (seconds > 0 ? Math.min(seconds, 900) : 60) * 1000);
  }
  return new SiteFailure("refused");
}

async function ask(source: SearchSource, path: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(siteBase(source) + path, {
    ...init,
    headers: { accept: "application/json", "user-agent": userAgent(), ...init.headers },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(SITE_TIMEOUT_MS),
  });
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    console.error(`[search] ${source} answered ${response.status}`);
    throw refusal(response);
  }
  const raw = await readCapped(response, MAX_API_BYTES);
  if (!raw) throw new SiteFailure("unreadable");
  try {
    return JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw new SiteFailure("unreadable");
  }
}

// ---------------------------------------------------------------------------
// The three sites
// ---------------------------------------------------------------------------

/** What a site said about one model, before any of it is believed. */
type Raw = { id: string; title: string; designer?: string | null; license?: string | null; url: string; image?: string | null };

const Text = z.string().nullish();
/** Only ever compared. `optional`, because a bare `z.unknown()` refuses an object without the key. */
const Mark = z.unknown().optional();
const Id = z.number().int().positive().max(999_999_999_999);

/**
 * Each site: how to ask it, where the models are in its answer, and what one
 * looks like. `read` returns null for a model that should not be shown.
 */
const SITES: Record<
  SearchSource,
  {
    ask: (q: string) => Promise<unknown>;
    list: z.ZodType<unknown[]>;
    read: (model: unknown) => Raw | null;
    /** Where a model's page may be. */
    page: string;
  }
> = {
  // GET /search/{term}. The site sells nothing through it: no price is listed.
  thingiverse: {
    ask: (q) =>
      ask("thingiverse", `/search/${encodeURIComponent(q)}?type=things&sort=relevant&per_page=${PER_SITE}`, {
        headers: { authorization: `Bearer ${process.env.THINGIVERSE_TOKEN}` },
      }),
    // `{ hits }` now, a bare list in older answers.
    list: z.union([z.object({ hits: z.array(z.unknown()) }).transform((body) => body.hits), z.array(z.unknown())]),
    read: (model) => {
      const m = z
        .object({
          id: Id,
          name: z.string(),
          creator: z.object({ name: Text }).nullish(),
          license: Text,
          thumbnail: Text,
          preview_image: Text,
          is_nsfw: Mark,
        })
        .parse(model);
      if (m.is_nsfw === true || m.is_nsfw === 1) return null;
      return {
        id: String(m.id),
        title: m.name,
        designer: m.creator?.name,
        license: m.license,
        url: `https://www.thingiverse.com/thing:${m.id}`,
        image: m.preview_image || m.thumbnail,
      };
    },
    page: "https://www.thingiverse.com",
  },

  // GraphQL, for metadata only: the API does not hand out other people's files.
  cults3d: {
    ask: (q) =>
      ask("cults3d", "/graphql", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Basic ${Buffer.from(`${process.env.CULTS3D_USERNAME}:${process.env.CULTS3D_API_KEY}`).toString("base64")}`,
        },
        body: JSON.stringify({
          query:
            "query PppSearch($q: String!, $limit: Int!) { creationsSearchBatch(query: $q, limit: $limit, " +
            "onlyFree: true, onlySafe: true) { results { id name(locale: EN) url(locale: EN) " +
            "illustrationImageUrl creator { nick } license { name(locale: EN) } price(currency: USD) { cents } } } }",
          variables: { q, limit: PER_SITE },
        }),
      }),
    list: z
      .object({ data: z.object({ creationsSearchBatch: z.object({ results: z.array(z.unknown()) }) }) })
      .transform((body) => body.data.creationsSearchBatch.results),
    read: (model) => {
      const m = z
        .object({
          id: z.string().min(1).max(200),
          name: z.string(),
          url: z.string(),
          illustrationImageUrl: Text,
          creator: z.object({ nick: Text }).nullish(),
          license: z.object({ name: Text }).nullish(),
          price: z.object({ cents: z.number() }).nullish(),
        })
        .parse(model);
      // Asked for free ones, and held to it.
      if (m.price && m.price.cents !== 0) return null;
      return {
        id: m.id,
        title: m.name,
        designer: m.creator?.nick,
        license: m.license?.name,
        url: m.url,
        image: m.illustrationImageUrl,
      };
    },
    page: "https://cults3d.com",
  },

  // GET /api/v2/search. An API key may search but not download. The key can
  // only go in the address, which is why no address is ever logged here.
  myminifactory: {
    ask: (q) =>
      ask(
        "myminifactory",
        `/api/v2/search?${new URLSearchParams({ q, per_page: String(PER_SITE), key: process.env.MYMINIFACTORY_API_KEY! })}`,
        {},
      ),
    list: z.object({ items: z.array(z.unknown()) }).transform((body) => body.items),
    read: (model) => {
      const Picture = z.object({ url: Text }).nullish();
      const m = z
        .object({
          id: Id,
          name: z.string(),
          url: z.string(),
          designer: z.object({ name: Text, username: Text }).nullish(),
          images: z.array(z.object({ is_primary: Mark, thumbnail: Picture, standard: Picture })).nullish(),
          license: Text,
          licenses: z.array(z.object({ type: z.string(), value: Mark })).nullish(),
        })
        .parse(model);
      // `store` is how the site marks what it sells. With no value, it still is.
      if (m.licenses?.some((l) => l.type === "store" && (l.value === undefined || l.value))) return null;
      const image = m.images?.find((i) => i.is_primary === true) ?? m.images?.[0];
      return {
        id: String(m.id),
        title: m.name,
        designer: m.designer?.name || m.designer?.username,
        license: m.license,
        url: m.url,
        image: image?.standard?.url || image?.thumbnail?.url,
      };
    },
    page: "https://www.myminifactory.com",
  },
};

/** One model made safe to show, or null for one with no title or no page of its own. */
function believe(source: SearchSource, raw: Raw): SiteModel | null {
  const title = plainText(raw.title, 160);
  const url = addressOn(raw.url, [SITES[source].page]);
  if (!title || !url) return null;
  const image = addressOn(raw.image, imageOrigins(source));
  return {
    id: raw.id,
    title,
    designer: plainText(raw.designer ?? "", 100) || null,
    license: plainText(raw.license ?? "", 100) || null,
    url,
    thumbnail: image && thumbnailPath(image),
  };
}

async function askSite(source: SearchSource, q: string): Promise<SiteModel[]> {
  const site = SITES[source];
  const list = site.list.safeParse(await site.ask(q));
  if (!list.success) throw new SiteFailure("unreadable");

  // Shown all the same. But if the field ever goes away, so does the filter,
  // and that should not happen without a word.
  const unmarked = source === "thingiverse" ? list.data.filter((m) => m instanceof Object && !("is_nsfw" in m)).length : 0;
  if (unmarked > 0) console.error(`[search] thingiverse: ${unmarked} of ${list.data.length} models had no is_nsfw`);

  const models: SiteModel[] = [];
  let odd = 0;
  for (const model of list.data.slice(0, PER_SITE)) {
    try {
      const raw = site.read(model);
      const believed = raw && believe(source, raw);
      if (believed) models.push(believed);
    } catch {
      odd++;
    }
  }
  // One strange model is left out. If every one is strange, the API changed.
  if (odd > 0) console.error(`[search] ${source}: ${odd} of ${list.data.length} models had an unexpected shape`);
  if (odd > 0 && models.length === 0) throw new SiteFailure("unreadable");
  return models;
}

// ---------------------------------------------------------------------------
// Asking no more than needed
// ---------------------------------------------------------------------------

type State = {
  cache: Map<string, { until: number; answer: Promise<SiteAnswer> }>;
  sites: Map<SearchSource, Budget>;
  people: Map<string, Budget>;
  /** Until when a site that said "too many" is left alone. */
  resting: Map<SearchSource, number>;
};

// On `globalThis` for the reason `upload-slots.ts` gives.
const KEY = Symbol.for("ppp.site-search");
const holder = globalThis as unknown as Record<symbol, State | undefined>;
const state: State = (holder[KEY] ??= { cache: new Map(), sites: new Map(), people: new Map(), resting: new Map() });

function budget<K>(budgets: Map<K, Budget>, key: K, limits: typeof SITE_LIMITS): Budget {
  const found = budgets.get(key) ?? new Budget(limits);
  budgets.set(key, found);
  return found;
}

const cacheKey = (source: SearchSource, q: string) => `${source} ${q}`;

function cached(source: SearchSource, q: string): Promise<SiteAnswer> | null {
  const entry = state.cache.get(cacheKey(source, q));
  return entry && entry.until > Date.now() ? entry.answer : null;
}

async function answerOf(source: SearchSource, q: string): Promise<SiteAnswer> {
  if ((state.resting.get(source) ?? 0) > Date.now()) return { ok: false, why: "limited" };
  if (!budget(state.sites, source, SITE_LIMITS).take()) return { ok: false, why: "resting" };
  try {
    return { ok: true, models: await askSite(source, q) };
  } catch (error) {
    if (error instanceof SiteFailure) {
      if (error.retryAfterMs) state.resting.set(source, Date.now() + error.retryAfterMs);
      return { ok: false, why: error.why };
    }
    console.error(`[search] ${source} failed: ${reason(error)}`);
    return { ok: false, why: (error as { name?: unknown }).name === "TimeoutError" ? "timeout" : "unreachable" };
  }
}

/** From memory if it was asked lately, or is being asked now. A failure is not kept. */
function searchSite(source: SearchSource, q: string): Promise<SiteAnswer> {
  const known = cached(source, q);
  if (known) return known;
  const key = cacheKey(source, q);
  const answer = answerOf(source, q);
  state.cache.delete(key);
  state.cache.set(key, { until: Date.now() + CACHE_MS, answer });
  // Oldest first, which is the order a Map keeps.
  for (const old of state.cache.keys()) {
    if (state.cache.size <= CACHE_ENTRIES) break;
    state.cache.delete(old);
  }
  void answer.then((a) => {
    if (!a.ok && state.cache.get(key)?.answer === answer) state.cache.delete(key);
  });
  return answer;
}

/**
 * Ask every site that is switched on, at once. Each answers for itself, so the
 * page can show one while another is still thinking.
 *
 * Null when this person has asked a lot lately. Only a search that has to go
 * out counts. `personId` is for counting, and goes no further than this.
 */
export function searchSites(personId: string, q: string): { source: SearchSource; answer: Promise<SiteAnswer> }[] | null {
  const sources = searchSources();
  if (sources.some((source) => !cached(source, q)) && !budget(state.people, personId, PERSON_LIMITS).take()) return null;
  return sources.map((source) => ({ source, answer: searchSite(source, q) }));
}

// ---------------------------------------------------------------------------
// Pictures
// ---------------------------------------------------------------------------

/**
 * The browser is only allowed pictures from this app (`img-src 'self'`), so
 * they pass through it. Which is a server fetching an address out of a request,
 * and three things keep that from being a way to make it fetch any address:
 *
 *   1. The address is signed when a search returns it. One this app did not
 *      write is refused before it is looked at.
 *   2. It has to be on one of the sites' own picture hosts, compared as a whole
 *      origin, here as well as when it was signed.
 *   3. A redirect is an error.
 *
 * What comes back is held to a size, and is a picture by its bytes or nothing.
 */
function signature(url: string): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw new Error("BETTER_AUTH_SECRET is required to sign thumbnail addresses.");
  // Names its purpose, so it can never pass for another signature by this key.
  return createHmac("sha256", secret).update(`search-thumbnail:v1:${url}`).digest("base64url");
}

const thumbnailPath = (url: string) => `/api/search/thumbnail?${new URLSearchParams({ url, sig: signature(url) })}`;

/** A picture's bytes and type, or null for anything at all wrong. */
export async function fetchThumbnail(url: string, sig: string): Promise<{ bytes: Uint8Array; type: string } | null> {
  const given = Buffer.from(sig, "base64url");
  const expected = Buffer.from(signature(url), "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  const source = searchSources().find((s) => addressOn(url, imageOrigins(s)) !== null);
  if (!source) return null;
  try {
    const response = await fetch(url, {
      headers: { accept: "image/*", "user-agent": userAgent() },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const bytes = await readCapped(response, MAX_IMAGE_BYTES);
    const type = bytes && imageType(bytes);
    // Copied, so that a small picture does not keep the whole buffer.
    return bytes && type ? { bytes: bytes.slice(), type } : null;
  } catch (error) {
    console.error(`[search] a ${SEARCH_LABEL[source]} picture failed: ${reason(error)}`);
    return null;
  }
}
