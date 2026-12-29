import { jsonBody, ok, withActor } from "@/lib/api";
import { checkSliced } from "@/lib/sliced";
import { storyIdOr400 } from "@/lib/stories";

/** An admin has looked at the sliced file, which the body names by its digest. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withActor<{ id: string }>(
  async (request, actor, { id }) =>
    ok({ sliced: await checkSliced(actor, storyIdOr400(id), (await jsonBody(request)).sha256) }),
  { admin: true },
);
