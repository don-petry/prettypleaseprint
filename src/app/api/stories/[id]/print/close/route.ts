import { ok, withActor } from "@/lib/api";
import { closeStart, printState } from "@/lib/printing";
import { storyIdOr400 } from "@/lib/stories";

/** Ends a start the printer never answered, by the word of an admin who looked. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withActor<{ id: string }>(
  async (_request, actor, { id }) => {
    const storyId = storyIdOr400(id);
    await closeStart(actor, storyId);
    return ok(await printState(actor, storyId));
  },
  { admin: true },
);
