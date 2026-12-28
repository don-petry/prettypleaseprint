import { ok, withRequestToken } from "@/lib/api";
import { listPeople } from "@/lib/helper";

/** Who a request can be opened for: everybody whose access is not suspended. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRequestToken(async () => ok({ people: await listPeople() }));
