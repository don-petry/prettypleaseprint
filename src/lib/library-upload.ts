import "server-only";

import { addUploadToLibrary, assertMayChange, replaceLibraryFile } from "@/lib/library";
import { MAX_BYTES, REJECTION_COPY } from "@/lib/models";
import type { Actor, RequestToken } from "@/lib/scope";
import { StoryProblem } from "@/lib/stories";
import { MAX_REQUEST_BYTES } from "@/lib/upload-limits";
import { BUSY_COPY, acquireSlot, releaseSlot } from "@/lib/upload-slots";

/**
 * Multipart requests that carry a model for the library: adding one, and
 * replacing an entry's. Two routes each, one for the admins and one for the
 * request token.
 *
 * Whoever calls has already decided that the sender may: nothing here is worth
 * doing for somebody about to be refused.
 */
async function withFile<T>(
  request: Request,
  use: (form: FormData, filename: string, bytes: Uint8Array) => Promise<T>,
): Promise<T> {
  if (!isMultipart(request)) throw new StoryProblem(400, "Send the model as multipart/form-data.");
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
    return await use(form, file.name, new Uint8Array(await file.arrayBuffer()));
  } finally {
    releaseSlot();
  }
}

export function addFormToLibrary(by: Actor | RequestToken, request: Request) {
  return withFile(request, (form, filename, bytes) =>
    addUploadToLibrary(
      by,
      {
        title: form.get("title"),
        designer: form.get("designer"),
        license: form.get("license"),
        sourceUrl: form.get("sourceUrl"),
      },
      filename,
      bytes,
    ));
}

/** Whose entry it is comes first, for the reason above; it is asked again with the file in hand. */
export async function replaceFromForm(by: Actor | RequestToken, id: number, request: Request) {
  await assertMayChange(by, id);
  return withFile(request, (form, filename, bytes) =>
    replaceLibraryFile(by, id, { expectedSha256: form.get("expectedSha256"), note: form.get("note") }, filename, bytes));
}

/** A body these can read. */
export const isMultipart = (request: Request) =>
  (request.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data");
