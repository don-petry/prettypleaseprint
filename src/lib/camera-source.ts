/**
 * `CAMERA_URL` and `CAMERA_STREAM`: the restreamer (go2rtc) that has the
 * printer's camera, and what the camera is called there. Unset or empty is off,
 * and then nothing about it exists: no pages, no routes, no replays, no
 * connection.
 *
 * In the environment only, for the reasons `PRINTER_ADDRESS` is. The address is
 * never read from a request or a form and never put in a page, an answer, the
 * audit log or an error, and a bad one is refused by the variable's name without
 * its value.
 *
 * Without imports, because the middleware asks too (src/lib/csp.ts).
 */
export type CameraSource = {
  /** Without a name and password, and ending in a slash. */
  base: string;
  /** Those, as the header they are sent in. */
  authorization: string | null;
  stream: string;
};

export function cameraSource(env: Record<string, string | undefined> = process.env): CameraSource | null {
  const { CAMERA_URL: value, CAMERA_STREAM: stream } = env;
  if (value === undefined || value === "") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("CAMERA_URL is not an address. It is where go2rtc answers, like http://go2rtc:1984.");
  }
  if (!/^https?:$/.test(url.protocol) || url.search || url.hash) {
    throw new Error("CAMERA_URL must be http:// or https://, a host, and nothing after ? or #: it is where go2rtc answers.");
  }
  if (!stream || !/^[\w.-]{1,64}$/.test(stream)) {
    throw new Error("CAMERA_STREAM must be the camera’s name in go2rtc: letters, digits, dots and dashes.");
  }
  let who: string;
  try {
    who = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
  } catch {
    throw new Error("CAMERA_URL has a name or password with a % that means nothing. Write one that is part of it as %25.");
  }
  return {
    base: `${url.protocol}//${url.host}${url.pathname.replace(/\/*$/, "/")}`,
    authorization: who === ":" ? null : `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(who)))}`,
    stream,
  };
}

/** Whether this instance has a camera to show. */
export const cameraConfigured = () => cameraSource() !== null;

const number = (name: string, preset: number, least: number, most: number, env: Record<string, string | undefined>) => {
  const raw = env[name]?.trim();
  if (!raw) return preset;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < least || value > most) throw new Error(`${name} must be a whole number from ${least} to ${most}.`);
  return value;
};

/** How long one person watches before the page asks whether they still are. */
export const viewMinutes = (env: Record<string, string | undefined> = process.env) => number("CAMERA_VIEW_MINUTES", 10, 1, 240, env);
/** How long a replay is kept after it was sent. */
export const replayDays = (env: Record<string, string | undefined> = process.env) => number("REPLAY_KEEP_DAYS", 90, 1, 3650, env);
/** What all replays together may take on the disk. */
export const replayTotalBytes = (env: Record<string, string | undefined> = process.env) => number("REPLAY_MAX_GB", 20, 1, 2000, env) * 1024 ** 3;

/** All of it at once, for when the app starts. */
export function checkCameraSettings(): void {
  if (!cameraConfigured()) return;
  viewMinutes();
  replayDays();
  replayTotalBytes();
  if (!/^(true|false)?$/.test(process.env.CAMERA_ADMINS_ONLY?.trim() ?? "")) throw new Error("CAMERA_ADMINS_ONLY must be true or false.");
}
