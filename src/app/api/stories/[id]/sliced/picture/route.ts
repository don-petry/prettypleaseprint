import { withActor } from "@/lib/api";
import { slicedPicture } from "@/lib/sliced";
import { storyIdOr400 } from "@/lib/stories";

/** The picture the slicer put in the file, drawn anew as a PNG. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withActor<{ id: string }>(
  async (_request, actor, { id }) => {
    const picture = await slicedPicture(actor, storyIdOr400(id));
    return new Response(picture as BodyInit, {
      headers: { "content-type": "image/png", "content-length": String(picture.length), "cache-control": "private, no-store" },
    });
  },
  { admin: true },
);
