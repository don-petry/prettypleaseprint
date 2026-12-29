import { lookup } from "node:dns/promises";

/**
 * `PRINTER_ADDRESS`: the resin printer on the local network that admins may
 * start prints on. Unset or empty is off, and then nothing about it exists: no
 * routes, no panel, no connection.
 *
 * In the environment only. It is never read from a request or a form, never
 * put in a page, an answer, the audit log or an error, and a bad one is refused
 * by the variable's name without its value.
 *
 * A host and nothing else. The ports are the protocol's own (src/lib/sdcp.ts),
 * and with no scheme, port or path to give there is nothing to point the app
 * at some other service with.
 */
export function printerAddress(env: Record<string, string | undefined> = process.env): string | null {
  const value = env.PRINTER_ADDRESS;
  if (value === undefined || value === "") return null;
  const host = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i.test(value) && !value.includes("..");
  if (!host) {
    throw new Error("PRINTER_ADDRESS must be a host name or an IPv4 address and nothing else: no http://, port or path.");
  }
  // Digits and dots only is an address, and a resolver would take short or
  // oversized ones ("10.1", "3232235777") for something else than they look.
  if (/^[\d.]+$/.test(value) && !isPrivateIPv4(value)) {
    throw new Error("PRINTER_ADDRESS must be on your own network: 10.x, 172.16 to 172.31, or 192.168.x.");
  }
  return value;
}

/** Whether this instance has a printer to talk to. */
export const printerConfigured = () => printerAddress() !== null;

/**
 * The private ranges, and this machine. SDCP has no password and no encryption,
 * so a printer anywhere else is one that anybody can drive.
 */
export function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) return false;
  const [a, b] = parts.map(Number) as [number, number];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * The address to connect to, looked up once and then used for everything in
 * one conversation, so a name cannot mean the printer for the checks and
 * something else for the file. A name that leaves the local network is refused.
 */
export async function resolvePrinter(host: string): Promise<string> {
  const { address } = await lookup(host, { family: 4 });
  if (!isPrivateIPv4(address)) throw new Error("PRINTER_ADDRESS does not resolve to an address on your own network.");
  return address;
}
