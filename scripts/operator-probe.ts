/**
 * The routes under /api/operator in an app with another OPERATOR_TOKEN, or none.
 *
 * Run by `verify:operator`, never by hand, as a child process: the stack under
 * test has a token, so this is the only way to see an instance that does not.
 * The parent sets the variables and says which token to send.
 *
 *   tsx --import ./scripts/_server-only.mjs scripts/operator-probe.ts
 */
import "./_env";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

async function main() {
  let refused: string | null = null;
  try {
    await import("../src/lib/auth");
  } catch (error) {
    refused = String((error as Error).message);
  }
  const answers: Record<string, number> = {};
  const said: Record<string, string> = {};
  let documented: string[] = [];
  if (refused === null) {
    // Off the disk, so a route added tomorrow is asked as well.
    const root = join(process.cwd(), "src/app/api/operator");
    for (const file of await readdir(root, { recursive: true })) {
      if (!file.endsWith("route.ts")) continue;
      const route = await import(pathToFileURL(join(root, file)).href) as Record<string, unknown>;
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
        const handler = route[method];
        if (typeof handler !== "function") continue;
        const request = new Request(`http://localhost:3000/api/operator/${file}`, {
          method, headers: { "x-operator-token": process.env.PROBE_SENDS ?? "", "x-on-behalf-of": "nobody" },
        });
        const answer = await handler(request, { params: Promise.resolve({ id: "1", uploadId: "x" }) }) as Response;
        answers[`${method} ${file}`] = answer.status;
        said[`${method} ${file}`] = await answer.text();
      }
    }
    const { buildOpenApiDocument } = await import("../src/lib/openapi");
    documented = Object.keys((await buildOpenApiDocument()).paths).filter((p) => p.includes("/operator/"));
  }
  console.log(`PROBE ${JSON.stringify({ refused, answers, said, documented })}`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => process.exit());
