import "server-only";
import { z } from "zod";

import {
  API_TIMEOUT_MS,
  DOWNLOAD_TIMEOUT_MS,
  MAX_API_BYTES,
  problem,
  readCapped,
  siteProblem,
  userAgent,
} from "@/lib/import-http";
import { credentialProblem } from "@/lib/import-source";

/**
 * Talking to Thingiverse.
 *
 * Its API is a published one, for registered applications: the operator
 * registers one and puts its app token in `THINGIVERSE_TOKEN`. The rules are
 * the ones `import.ts` sets out, and two things here make them harder to keep:
 *
 * **The token is this instance's, not the requester's.** `callApi` is the only
 * function here that sends it, and only to the API's own origin; a search does
 * the same in `site-search.ts`. It is a header,
 * never part of a URL, so no address that is logged can hold it. Nothing the
 * far end answers is logged either, only a status or an error's cause. Nobody
 * but the operator is told more than that the token was not accepted.
 *
 * **A download is a redirect.** The API answers a file's address with a `302`
 * to the host that has the bytes. That is the far end choosing an address, so
 * it is allowed as narrowly as it can be: from that one call, once, to one
 * origin compared whole before anything connects. `fetch` is never left to
 * follow it. The second request is built from nothing, so the token cannot
 * ride along.
 *
 * Nothing here knows about tickets. It says what a thing is and hands over its
 * files, and `import.ts` puts that in the importer's terms.
 */

const unavailable = (what: string) => siteProblem("thingiverse", what);

/** Files come in pages. This many is far past any real model. */
const MAX_FILE_PAGES = 10;

/**
 * The whole allowlist: the API, and the one origin it may redirect a download
 * to.
 *
 * `IMPORT_THINGIVERSE_BASE` replaces both with a single origin, for
 * `verify:import` and for the reason given at `IMPORT_PRINTABLES_BASE` in
 * `import.ts`. The token goes to it too. Do not set it in a deployment.
 */
function thingiverse(): { api: string; fileOrigin: string } {
  const override = process.env.IMPORT_THINGIVERSE_BASE;
  if (override) {
    const { origin } = new URL(override);
    return { api: origin, fileOrigin: origin };
  }
  return { api: "https://api.thingiverse.com", fileOrigin: "https://cdn.thingiverse.com" };
}

/**
 * The token, or a refusal that says there is none.
 *
 * `IMPORT_SOURCES` naming Thingiverse without one stops the app. The owner's
 * switch cannot: the token may have been taken away after it was thrown, and
 * the page that switches it off again has to keep working.
 */
function token(): string {
  const missing = credentialProblem("thingiverse");
  if (missing) {
    console.error(`[import] ${missing}`);
    throw problem(501, "Importing from Thingiverse is not set up on this instance: its access token is missing.");
  }
  return process.env.THINGIVERSE_TOKEN!;
}

/**
 * What went wrong, for the log: an error's name and its cause's code or words.
 * Not the object, which can carry the request, headers and all; and not the
 * token, should the words ever quote it.
 */
function reason(error: unknown): string {
  const { name, cause } = error as { name?: unknown; cause?: { code?: unknown; message?: unknown } };
  const text = [name, cause?.code ?? cause?.message].filter((part) => typeof part === "string").join(": ");
  return text.replaceAll(token(), "[token]") || "unknown error";
}

/** What a status that is not success means, in words. */
function refusal(response: Response, about: string) {
  console.error(`[import] thingiverse answered ${response.status} for ${about}`);
  // A page that wants a browser to prove itself. This is not one, and does not
  // pretend to be.
  if (response.headers.get("cf-mitigated") === "challenge") {
    return unavailable("is asking for a browser check this app cannot answer");
  }
  switch (response.status) {
    case 401:
      return unavailable("did not accept this instance's access token");
    case 403:
      return unavailable("does not let this app have that model");
    case 404:
      return problem(404, "Thingiverse has no model at that link.");
    case 429:
      return unavailable("is limiting how much this app may ask for right now");
    default:
      return unavailable(`answered ${response.status}`);
  }
}

/** One authenticated GET. The only place the token is used. */
async function callApi(path: string, redirect: "error" | "manual"): Promise<Response> {
  // Outside the try: its refusal is an answer, not a failure to connect.
  const authorization = `Bearer ${token()}`;
  try {
    return await fetch(thingiverse().api + path, {
      headers: { accept: "application/json", authorization, "user-agent": userAgent() },
      redirect,
      cache: "no-store",
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (error) {
    console.error(`[import] thingiverse api unreachable: ${reason(error)}`);
    throw unavailable("could not be reached from here");
  }
}

/** A JSON answer that has the shape it should, and the headers it came with. */
async function getJson<T>(path: string, schema: z.ZodType<T>): Promise<{ body: T; headers: Headers }> {
  const response = await callApi(path, "error");
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw refusal(response, path);
  }
  const raw = await readCapped(response, MAX_API_BYTES).catch(() => null);
  if (!raw) throw unavailable("sent an answer this app could not read");
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw unavailable("sent an answer this app could not read");
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    // Where it went wrong, not what was there.
    const issue = parsed.error.issues[0];
    console.error(`[import] thingiverse ${path} has an unexpected shape: ${issue?.code} at ${issue?.path.join(".")}`);
    throw unavailable("answered in a shape this app does not recognise — its API may have changed");
  }
  return { body: parsed.data, headers: response.headers };
}

const Id = z.number().int().positive().max(999_999_999_999);

const ThingSchema = z.object({
  id: Id,
  name: z.string().max(500),
  creator: z.object({ name: z.string().max(200).nullish() }).nullish(),
  license: z.string().max(300).nullish(),
});

const FilesSchema = z
  .array(z.object({ id: Id, name: z.string().min(1).max(500), size: z.number().int().nonnegative() }))
  .max(5000);

export type Thing = {
  id: string;
  name: string;
  /** The thing's page, built here from its id. */
  url: string;
  creator: string | null;
  license: string | null;
};

export type ThingFile = { id: string; name: string; size: number };

const thingUrl = (id: string) => `https://www.thingiverse.com/thing:${id}`;

/** One thing, by an id that is already known to be digits. */
export async function getThing(id: string): Promise<Thing> {
  const { body } = await getJson(`/things/${id}`, ThingSchema);
  // As for Printables: if this is not the one asked for, something is
  // answering that is not what this code expects.
  if (String(body.id) !== id) throw unavailable("answered about a different model");
  return {
    id,
    name: body.name,
    url: thingUrl(id),
    creator: body.creator?.name || null,
    license: body.license || null,
  };
}

/**
 * Every file of a thing, in the site's order, printable or not.
 *
 * A list too long for one answer says so in its `Link` header. Only the fact
 * that there is a next page is taken from it; the address is made here.
 */
export async function getThingFiles(id: string): Promise<ThingFile[]> {
  const files = new Map<string, ThingFile>();
  for (let page = 1; page <= MAX_FILE_PAGES; page++) {
    const { body, headers } = await getJson(`/things/${id}/files${page > 1 ? `?page=${page}` : ""}`, FilesSchema);
    for (const file of body) files.set(String(file.id), { ...file, id: String(file.id) });
    if (!/;\s*rel="?next"?/i.test(headers.get("link") ?? "")) break;
  }
  return [...files.values()];
}

/** A file's bytes, or a refusal once more than `limit` of them have arrived. */
export async function downloadThingFile(fileId: string, limit: number): Promise<Uint8Array> {
  const handover = await callApi(`/files/${fileId}/download`, "manual");
  await handover.body?.cancel().catch(() => {});
  if (handover.status === 404) throw unavailable("would not hand over that file");
  if (handover.status >= 400) throw refusal(handover, `the download of file ${fileId}`);
  if (![301, 302, 303, 307, 308].includes(handover.status)) {
    console.error(`[import] thingiverse answered ${handover.status} where a redirect to the file was expected`);
    throw unavailable("did not say where the file is — its API may have changed");
  }

  // The one address in all of this that the remote end chose.
  let target: URL;
  try {
    target = new URL(handover.headers.get("location") ?? "");
  } catch {
    throw unavailable("gave a download link that is not a URL");
  }
  // The token is not sent on in a header, nor in an address that was handed
  // back with it. First, because the next refusal logs part of the address.
  if (target.href.includes(token())) {
    console.error("[import] refused a download link with the access token in it");
    throw unavailable("gave a download link this app will not use");
  }
  if (target.origin !== thingiverse().fileOrigin || target.username || target.password) {
    console.error(`[import] refused a download link on ${target.origin}`);
    throw unavailable("pointed at an address this app does not fetch from");
  }

  let response: Response;
  try {
    response = await fetch(target, {
      headers: { "user-agent": userAgent() },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
  } catch (error) {
    console.error(`[import] thingiverse download failed: ${reason(error)}`);
    throw unavailable("did not deliver the file");
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 403) throw refusal(response, `file ${fileId} at its file host`);
    throw unavailable(`answered ${response.status} for the file`);
  }

  let bytes: Uint8Array | null;
  try {
    bytes = await readCapped(response, limit);
  } catch (error) {
    console.error(`[import] thingiverse download was cut short: ${reason(error)}`);
    throw unavailable("did not deliver the whole file");
  }
  if (!bytes) throw unavailable("sent more than the file it listed");
  return bytes;
}
