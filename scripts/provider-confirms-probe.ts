/**
 * The app's own auth endpoints with `OIDC_CONFIRM_WITHOUT_AUTH_TIME=true`.
 *
 * Run by `verify:sso`, never by hand, as a child process: the stack under test
 * leaves the setting off, as a deployment does, and it is read from the
 * environment once. This serves the real route handler
 * (src/app/api/auth/[...all]) on a loopback port with the setting on, against
 * a second stand-in provider, and the same database and secret as the stack:
 *
 *   PROBE_PORT=4122 tsx --import ./scripts/_server-only.mjs scripts/provider-confirms-probe.ts
 *
 * The suite drives it through the real redirects, then takes the session it
 * got to the stack's own pages, which read freshness off the session row and
 * so show what the confirmation was worth.
 */
import "./_env";
import { createServer } from "node:http";

async function main() {
  const { GET, POST } = await import("../src/app/api/auth/[...all]/route");
  const base = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";

  createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      const post = req.method === "POST";
      const answer = await (post ? POST : GET)(
        new Request(new URL(req.url ?? "/", base), { method: req.method, headers, ...(post ? { body: Buffer.concat(chunks) } : {}) }),
      );
      const out: Record<string, string | string[]> = Object.fromEntries(answer.headers);
      out["set-cookie"] = answer.headers.getSetCookie();
      res.writeHead(answer.status, out);
      res.end(Buffer.from(await answer.arrayBuffer()));
    } catch (error) {
      console.error(error);
      res.writeHead(500).end();
    }
  }).listen(Number(process.env.PROBE_PORT), "127.0.0.1", () => console.info("PROBE ready"));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
