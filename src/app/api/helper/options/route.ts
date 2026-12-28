import { ok, withRequestToken } from "@/lib/api";
import { requestOptions } from "@/lib/helper";

/** What a request may ask for, and what this instance can say about it. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRequestToken(async () => ok(await requestOptions()));
