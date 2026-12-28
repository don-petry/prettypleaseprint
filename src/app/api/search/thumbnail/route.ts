import { fail, withActor } from "@/lib/api";
import { fetchThumbnail } from "@/lib/site-search";

/**
 * A picture from a search result, fetched here because the browser may only
 * load this app's own. See "Pictures" in `src/lib/site-search.ts` for what
 * keeps it from fetching anything else.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withActor(async (request) => {
  const params = new URL(request.url).searchParams;
  const picture = await fetchThumbnail(params.get("url") ?? "", params.get("sig") ?? "");
  if (!picture) return fail(404, "There is no such picture.");
  return new Response(picture.bytes as BodyInit, {
    headers: {
      "content-type": picture.type,
      "content-length": String(picture.bytes.byteLength),
      "cache-control": "private, max-age=86400",
    },
  });
});
