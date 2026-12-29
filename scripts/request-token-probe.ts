/**
 * The routes under /api/helper, called in process.
 *
 * Run by `verify:helper`, never by hand, as a child process: the stack under
 * test has a token, so this is the only way to see an instance that does not.
 * The parent sets or unsets the variable and says which token to send.
 *
 * It is also the only way to see whether a route read a body. Over HTTP the
 * framework takes delivery of one before any route runs.
 *
 *   tsx --import ./scripts/_server-only.mjs scripts/request-token-probe.ts
 */
import "./_env";

async function main() {
  // What every signed-in page and route loads, and where bad configuration is
  // refused.
  let refused: string | null = null;
  try {
    await import("../src/lib/auth");
  } catch (error) {
    refused = String((error as Error).message);
  }

  const answers: Record<string, number> = {};
  let oversized: { status: number; read: boolean } | null = null;
  const replacing: Record<string, { status: number; read: boolean }> = {};
  if (refused === null) {
    const routes = {
      people: await import("../src/app/api/helper/people/route"),
      options: await import("../src/app/api/helper/options/route"),
      library: await import("../src/app/api/helper/library/route"),
      "library/1": await import("../src/app/api/helper/library/[id]/route"),
      "library/1/model": await import("../src/app/api/helper/library/[id]/model/route"),
      requests: await import("../src/app/api/helper/requests/route"),
      "requests/1": await import("../src/app/api/helper/requests/[id]/route"),
    };
    const context = { params: Promise.resolve({ id: "1" }) };
    for (const [path, route] of Object.entries(routes)) {
      for (const method of ["GET", "POST", "PATCH", "PUT"] as const) {
        const handler = (route as Partial<Record<typeof method, typeof routes.library.GET>>)[method];
        if (!handler) continue;
        const request = new Request(`http://localhost:3000/api/helper/${path}`, {
          method,
          headers: { "x-request-token": process.env.PROBE_SENDS ?? "" },
        });
        answers[`${method} ${path}`] = (await handler(request, context as never)).status;
      }
    }

    const send = async (method: "POST" | "PUT", path: string, handler: typeof routes.library.POST, params: { id: string }) => {
      let read = false;
      const body = new ReadableStream({ pull(c) { read = true; c.close(); } }, { highWaterMark: 0 });
      const upload = new Request(`http://localhost:3000/api/helper/${path}`, {
        method,
        body,
        duplex: "half",
        headers: {
          "x-request-token": process.env.PROBE_SENDS ?? "",
          "content-type": "multipart/form-data; boundary=x",
          "content-length": String(2 ** 30),
        },
      } as RequestInit);
      const { status } = await handler(upload, { params: Promise.resolve(params) } as never);
      return { status, read };
    };
    oversized = await send("POST", "library", routes.library.POST, { id: "1" });
    for (const [name, id] of Object.entries(JSON.parse(process.env.PROBE_ENTRIES ?? "{}") as Record<string, number>)) {
      replacing[name] = await send("PUT", `library/${id}/model`, routes["library/1/model"].PUT as never, { id: String(id) });
    }
  }
  console.log(`PROBE ${JSON.stringify({ refused, answers, oversized, replacing })}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
