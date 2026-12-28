import "server-only";

import { addUploadToLibrary } from "@/lib/library";
import { MAX_BYTES, REJECTION_COPY } from "@/lib/models";
import type { Actor, RequestToken } from "@/lib/scope";
import { StoryProblem } from "@/lib/stories";
import { MAX_REQUEST_BYTES } from "@/lib/upload-limits";
import { BUSY_COPY, acquireSlot, releaseSlot } from "@/lib/upload-slots";

/**
 * A multipart request into a library entry, for the two routes that take one.
 *
 * Whoever calls has already decided that the sender may add: nothing here is
 * worth doing for somebody about to be refused.
 */
export async function addFormToLibrary(by: Actor | RequestToken, request: Request) {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_REQUEST_BYTES) {
    throw new StoryProblem(413, REJECTION_COPY.too_large);
  }
  // Before the body is read, as the upload route does and for its reason.
  if (!(await acquireSlot())) throw new StoryProblem(503, BUSY_COPY);
  try {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      throw new StoryProblem(400, "That upload did not arrive intact. Try again.");
    }
    const file = form.get("file");
    if (!(file instanceof File)) throw new StoryProblem(400, "No file was attached.");
    if (file.size > MAX_BYTES) throw new StoryProblem(413, REJECTION_COPY.too_large);
    return await addUploadToLibrary(
      by,
      {
        title: form.get("title"),
        designer: form.get("designer"),
        license: form.get("license"),
        sourceUrl: form.get("sourceUrl"),
      },
      file.name,
      new Uint8Array(await file.arrayBuffer()),
    );
  } finally {
    releaseSlot();
  }
}

/** A body `addFormToLibrary` can read. */
export const isMultipart = (request: Request) =>
  (request.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data");
