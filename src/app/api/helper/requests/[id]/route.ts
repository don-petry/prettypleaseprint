import { ok, withRequestToken } from "@/lib/api";
import { getRequest } from "@/lib/helper";
import { storyIdOr400 } from "@/lib/stories";

/** One request, and whose it is. There is nothing here that changes one. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRequestToken<{ id: string }>(async (_request, { id }) =>
  ok(await getRequest(storyIdOr400(id))),
);
