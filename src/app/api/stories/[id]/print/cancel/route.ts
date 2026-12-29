import { ok, withActor } from "@/lib/api";
import { callOffStart, printState } from "@/lib/printing";
import { storyIdOr400 } from "@/lib/stories";

/** Stops a file on its way to the printer. Nothing has been started then. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withActor<{ id: string }>(
  async (_request, actor, { id }) => {
    const storyId = storyIdOr400(id);
    await callOffStart(actor, storyId);
    return ok(await printState(actor, storyId));
  },
  { admin: true },
);
