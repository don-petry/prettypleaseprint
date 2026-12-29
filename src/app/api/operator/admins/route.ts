import { ok, withOperatorTokenAlone } from "@/lib/api";
import { listAdmins } from "@/lib/operator";

/** Whom a tool can act for. The one route that is not in somebody's name yet. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withOperatorTokenAlone(async () => ok({ admins: await listAdmins() }));
