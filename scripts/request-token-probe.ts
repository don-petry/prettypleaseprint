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
  if (refused === null) {
    const routes = {
      people: await import("../src/app/api/helper/people/route"),
      options: await import("../src/app/api/helper/options/route"),
      library: await import("../src/app/api/helper/library/route"),
      "library/1": await import("../src/app/api/helper/library/[id]/route"),
      requests: await import("../src/app/api/helper/requests/route"),
      "requests/1": await import("../src/app/api/helper/requests/[id]/route"),
    };
    const context = { params: Promise.resolve({ id: "1" }) };
    for (const [path, route] of Object.entries(routes)) {
      for (const method of ["GET", "POST"] as const) {
        const handler = (route as Partial<Record<"GET" | "POST", typeof routes.library.GET>>)[method];
        if (!handler) continue;
        const request = new Request(`http://localhost:3000/api/helper/${path}`, {
          method,
          headers: { "x-request-token": process.env.PROBE_SENDS ?? "" },
        });
        answers[`${method} ${path}`] = (await handler(request, context as never)).status;
      }
    }

    let read = false;
    const body = new ReadableStream({ pull(c) { read = true; c.close(); } }, { highWaterMark: 0 });
    const upload = new Request("http://localhost:3000/api/helper/library", {
      method: "POST",
      body,
      duplex: "half",
      headers: {
        "x-request-token": process.env.PROBE_SENDS ?? "",
        "content-type": "multipart/form-data; boundary=x",
        "content-length": String(2 ** 30),
      },
    } as RequestInit);
    const { status } = await routes.library.POST(upload, context as never);
    oversized = { status, read };
  }
  console.log(`PROBE ${JSON.stringify({ refused, answers, oversized })}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
