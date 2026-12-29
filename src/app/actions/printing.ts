"use server";

import { redirect } from "next/navigation";

import { requireAdmin } from "@/lib/authz";
import { callOffStart, closeStart, confirmPrinterReady, startPrint } from "@/lib/printing";
import type { Actor } from "@/lib/scope";
import { checkSliced } from "@/lib/sliced";
import { StoryProblem, storyIdOr400 } from "@/lib/stories";

/**
 * The print panel on a ticket, as plain forms: the same operations the API
 * has, which decide everything. `requireAdmin` comes first for the reason
 * src/app/actions/stories.ts gives.
 *
 * A refusal goes back to the panel rather than into a toast, which would be
 * gone before it was read.
 */
async function run(formData: FormData, operation: (actor: Actor, id: number) => Promise<unknown>): Promise<never> {
  const admin = await requireAdmin();
  const id = storyIdOr400(formData.get("id"));
  let query = "";
  try {
    await operation(admin, id);
  } catch (error) {
    if (!(error instanceof StoryProblem)) throw error;
    query = `?${new URLSearchParams({ printError: error.message })}`;
  }
  redirect(`/story/${id}${query}#print`);
}

export async function checkSlicedFile(formData: FormData): Promise<void> {
  await run(formData, (admin, id) => checkSliced(admin, id, formData.get("sha256")));
}

export async function confirmReady(formData: FormData): Promise<void> {
  const said = (key: string) => formData.get(key) === "yes";
  await run(formData, (admin) => confirmPrinterReady(admin, {
    plateEmpty: said("plateEmpty"), resinReady: said("resinReady"), tankReady: said("tankReady"),
  }));
}

export async function startOnPrinter(formData: FormData): Promise<void> {
  await run(formData, (admin, id) => startPrint(admin, id, { sha256: formData.get("sha256") }));
}

export async function callOff(formData: FormData): Promise<void> {
  await run(formData, callOffStart);
}

export async function closeUnanswered(formData: FormData): Promise<void> {
  await run(formData, closeStart);
}
