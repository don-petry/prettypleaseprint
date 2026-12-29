"use server";

import { redirect } from "next/navigation";

import { requireAdmin } from "@/lib/authz";
import { libraryIdOr400, putBackLibraryVersion, setLibraryRetired, updateLibraryEntry } from "@/lib/library";
import { StoryProblem } from "@/lib/stories";

/**
 * An admin's changes to an entry, as plain forms that work with JavaScript
 * off. Sending a new file is not one of them: it is too large for an action. The rules are `src/lib/library.ts`'s. `requireAdmin` runs first for the
 * reason it does in `src/app/actions/stories.ts`: a page owes a member a 404,
 * and the API answers the same attempt with a 403.
 */
async function run(formData: FormData, operation: (id: number) => Promise<string>): Promise<never> {
  let to = "/library";
  let outcome: Record<string, string>;
  try {
    const id = libraryIdOr400(formData.get("id"));
    to = `/library/${id}`;
    outcome = { toast: await operation(id) };
  } catch (error) {
    if (!(error instanceof StoryProblem)) throw error;
    outcome = { error: error.message };
  }
  redirect(`${to}?${new URLSearchParams(outcome)}`);
}

export async function editLibraryEntry(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  await run(formData, async (id) => {
    const entry = await updateLibraryEntry(admin, id, {
      title: formData.get("title") ?? "",
      designer: formData.get("designer") ?? "",
      license: formData.get("license") ?? "",
      sourceUrl: formData.get("sourceUrl") ?? "",
    });
    return `Saved “${entry.title}”`;
  });
}

export async function retireLibraryEntry(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const retired = formData.get("retired") === "true";
  await run(formData, async (id) => {
    const entry = await setLibraryRetired(admin, id, retired);
    return retired ? `“${entry.title}” retired` : `“${entry.title}” is back in the library`;
  });
}

export async function putBackVersion(formData: FormData): Promise<void> {
  const admin = await requireAdmin();
  const wanted = String(formData.get("version") ?? "");
  await run(formData, async (id) => {
    const entry = await putBackLibraryVersion(admin, id, wanted);
    return `Version ${wanted} is back, as version ${entry.version}`;
  });
}
