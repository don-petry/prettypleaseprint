/**
 * An instance with another PRINTER_ADDRESS, or none, looked at in process.
 *
 * Run by `verify:printer`, never by hand, as a child process: the stack under
 * test has a printer, so this is the only way to see one that has not. The
 * parent sets or unsets the variable.
 *
 *   tsx --import ./scripts/_server-only.mjs scripts/printer-probe.ts
 */
import "./_env";

async function main() {
  let refused: string | null = null;
  const answers: Record<string, number | string> = {};
  let documented: string[] = [];
  try {
    await import("../src/lib/auth");
  } catch (error) {
    refused = String((error as Error).message);
  }
  if (refused === null) {
    const printing = await import("../src/lib/printing");
    const sliced = await import("../src/lib/sliced");
    const token = await import("../src/app/api/helper/requests/[id]/sliced/route");
    const admin = { id: "nobody", name: "Nobody", email: "nobody@office.example", role: "admin" } as never;
    const calls: Record<string, () => Promise<unknown>> = {
      state: () => printing.printState(admin, 1),
      ready: () => printing.confirmPrinterReady(admin, { plateEmpty: true, resinReady: true, tankReady: true }),
      start: () => printing.startPrint(admin, 1, { sha256: "0" }),
      callOff: () => printing.callOffStart(admin, 1),
      close: () => printing.closeStart(admin, 1),
      attached: () => sliced.slicedState(admin, 1),
      attach: () => sliced.openSlicedUpload(admin, 1, {}),
      check: () => sliced.checkSliced(admin, 1, "0"),
      file: () => sliced.slicedForAdmin(admin, 1),
    };
    for (const [name, call] of Object.entries(calls)) {
      answers[name] = await call().then(() => "went through", (e: { status?: number }) => e.status ?? String(e));
    }
    answers.token = (await token.GET(
      new Request("http://localhost:3000/api/helper/requests/1/sliced", { headers: { "x-request-token": process.env.REQUEST_TOKEN ?? "" } }),
      { params: Promise.resolve({ id: "1" }) } as never,
    )).status;
    const { buildOpenApiDocument } = await import("../src/lib/openapi");
    documented = Object.keys((await buildOpenApiDocument()).paths).filter((p) => /sliced|print/.test(p));
  }
  console.log(`PROBE ${JSON.stringify({ refused, answers, documented })}`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => process.exit());
