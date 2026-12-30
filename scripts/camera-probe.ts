/**
 * An app without a camera, or with one and no printer, for `verify:camera`,
 * which runs it as a child process: the stack under test has both, so this is
 * the only way to see an instance that has not. Never by hand.
 *
 *   tsx --import ./scripts/_server-only.mjs scripts/camera-probe.ts
 */
import "./_env";

import type { Actor } from "../src/lib/scope";

async function main() {
  let refused: string | null = null;
  try {
    await import("../src/lib/auth");
  } catch (error) {
    refused = String((error as Error).message);
  }
  const answers: Record<string, unknown> = {};
  if (refused === null) {
    const { endView, mayWatch, openView } = await import("../src/lib/camera");
    const { listReplays, oneReplay, openReplay, replayVideo, replaysOf } = await import("../src/lib/replays");
    const { buildCsp } = await import("../src/lib/csp");
    const { cameraConfigured } = await import("../src/lib/camera-source");
    const { buildOpenApiDocument } = await import("../src/lib/openapi");
    const admin: Actor = { id: "nobody", name: "Nobody", email: "nobody@example.com", initials: "NO", role: "admin" };
    const status = async (work: () => Promise<unknown>) => {
      try { return await work(); } catch (error) { return (error as { status?: number }).status ?? String(error); }
    };
    answers.watch = await mayWatch(admin);
    answers.view = await status(() => openView(admin));
    answers.end = await status(async () => endView(admin, "x"));
    answers.list = await status(() => listReplays(admin));
    answers.one = await status(() => oneReplay(admin, "x"));
    answers.onTicket = await status(() => replaysOf(admin, 1));
    answers.video = await status(() => replayVideo(admin, "x", new Request("http://localhost/")));
    answers.send = await status(() => openReplay(admin, {}));
    // With a camera and no printer: a print that nothing put on record. Lists of tickets, to be tried one by one.
    if (process.env.PROBE_TICKETS) {
      const sent = [];
      for (const tickets of JSON.parse(process.env.PROBE_TICKETS) as Array<number[] | null>) {
        const r = await status(() => openReplay(admin, { taskId: "by-hand", ...(tickets ? { tickets } : {}), size: 1, sha256: "0".repeat(64) }));
        sent.push(typeof r === "number" ? r : Boolean((r as { upload?: unknown }).upload));
      }
      answers.sent = sent;
    }
    answers.policy = buildCsp("n", true, cameraConfigured());
    answers.documented = Object.keys((await buildOpenApiDocument()).paths).filter((path) => /camera|replay/.test(path));
  }
  console.log(`PROBE ${JSON.stringify({ refused, answers })}`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => process.exit());
