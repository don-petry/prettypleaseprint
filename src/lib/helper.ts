import "server-only";
import type { Prisma } from "@prisma/client";

import { storyResource, storyResources } from "@/lib/api";
import { listActiveBenefits } from "@/lib/benefits";
import { availableCatalog } from "@/lib/catalog-data";
import { db } from "@/lib/db";
import { requestFromLibrary } from "@/lib/library";
import { REQUEST_TOKEN_ACTOR, type Actor } from "@/lib/scope";
import { effectiveSettings, resinSettings } from "@/lib/settings";
import { STORY_FIELDS, StoryProblem, getStory, listStories } from "@/lib/stories";

/**
 * What the request token may ask for (`src/lib/request-token.ts`).
 *
 * The library and intake rules are in `library.ts` and `intake.ts`, as for
 * every other way in. What is here is the part no signed-in person needs:
 * naming somebody else.
 */

/** `banned` is nullable, and in SQL "not true" leaves the nulls out. */
const NOT_BANNED: Prisma.UserWhereInput = { OR: [{ banned: false }, { banned: null }] };

export function listPeople() {
  return db.user.findMany({
    where: NOT_BANNED,
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: { id: true, name: true, email: true },
  });
}

/**
 * The person a request is for. Suspended and unknown are one answer: neither
 * can be asked for, and `GET people` lists neither.
 */
export async function personOr404(raw: unknown): Promise<Actor> {
  if (typeof raw !== "string" || !/^[\w-]{1,64}$/.test(raw)) {
    throw new StoryProblem(400, "Say who it is for: the id of a person.");
  }
  const person = await db.user.findFirst({
    where: { AND: [{ id: raw }, NOT_BANNED] },
    select: { id: true, name: true, email: true, initials: true, role: true },
  });
  if (!person) throw new StoryProblem(404, "There is no such person here.");
  return person;
}

/** What a request may say, read as the request form reads it. */
export async function requestOptions() {
  const [materials, tips, settings] = await Promise.all([
    availableCatalog(), listActiveBenefits(), effectiveSettings(),
  ]);
  const resin = resinSettings(settings);
  return {
    materials: materials.map((m) => ({
      name: m.name,
      resin: m.resin,
      colors: m.colors.map((c) => ({ name: c.name, hex: c.hex, style: c.style, mode: c.mode })),
    })),
    // With none on offer any tip is accepted; see `checkWish`.
    tips: tips.map((t) => ({ label: t.label, preferred: t.preferred })),
    buildVolume: settings.buildVolume.value,
    resinEstimates: { time: resin.timing !== null, cost: resin.cost !== null },
  };
}

type Person = { id: string; name: string; email: string };
const whose = ({ id, name, email }: Person) => ({ person: { id, name, email } });

export async function openRequestFor(person: Actor, libraryId: number, body: Record<string, unknown>) {
  const opened = await requestFromLibrary(person, libraryId, body, REQUEST_TOKEN_ACTOR);
  return { ...(await storyResource(await getStory(person, opened.id), REQUEST_TOKEN_ACTOR)), ...whose(person) };
}

/** `mine`, because an admin can be the person too, and sees everybody's. */
export async function listRequestsOf(person: Actor, page: { limit?: number; before?: number }) {
  const { stories, nextCursor } = await listStories(person, { ...page, mine: true });
  const requests = (await storyResources(stories, REQUEST_TOKEN_ACTOR)).map((r) => ({ ...r, ...whose(person) }));
  return { requests, nextCursor };
}

/** Any ticket, whoever opened it and however: the script checks its own work. */
export async function getRequest(id: number) {
  // Past Postgres' integer it is not a ticket either, rather than a 500.
  const story = id > 2_147_483_647 ? null : await db.story.findUnique({
    where: { id },
    select: { ...STORY_FIELDS, uploader: { select: { id: true, name: true, initials: true, email: true } } },
  });
  if (!story) throw new StoryProblem(404, "There is no such request.");
  return { ...(await storyResource(story, REQUEST_TOKEN_ACTOR)), ...whose(story.uploader) };
}
