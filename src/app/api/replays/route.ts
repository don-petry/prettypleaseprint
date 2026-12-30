import { z } from "zod";

import { ok, queryOr400, withActor } from "@/lib/api";
import { listReplays } from "@/lib/replays";

/** The replays this person may watch, newest print first. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Query = z.object({ after: z.string().regex(/^\w{1,40}$/, "not a cursor.").optional() });

export const GET = withActor(async (request, actor) => ok(await listReplays(actor, queryOr400(request, Query).after)));
