/**
 * The browser's half of the live view: gets a view from the server, plays what
 * comes, and gives it back. Nothing here decides who may watch or for how long.
 *
 * Video first. It has no end, so it cannot be a file's address in a <video>; it
 * is fetched and handed over piece by piece, which an iPhone (iOS 17.1 and
 * later) calls ManagedMediaSource and everything else MediaSource. Where there is
 * neither, or the video fails twice, one picture after another instead.
 */

export type LiveState =
  | "starting" | "live" | "stills" | "play" // running
  | "off" | "asking" | "busyYou" | "busyAll" | "notYours" | "signedOut"; // over

export type Printing = {
  state: "printing" | "paused" | "idle" | "unknown";
  layer: number | null;
  layers: number | null;
  secondsLeft: number | null;
  ticket: { id: number; ref: string; title: string } | null;
};
export type LiveReport = { state?: LiveState; still?: string; dark?: boolean; printing?: Printing };

const REFUSED: Record<number, LiveState> = { 401: "signedOut", 403: "notYours", 410: "asking", 429: "busyYou", 503: "busyAll" };
const STILL_MS = 2_000;
const LOOK_MS = 5_000;
const PRINTING_MS = 15_000;
const CUSHION_S = 1;

/** How bright it is, from 0 to 255, going by a picture of a few pixels. */
function brightness(picture: CanvasImageSource): number {
  const canvas = document.createElement("canvas");
  [canvas.width, canvas.height] = [32, 18];
  const paper = canvas.getContext("2d", { willReadFrequently: true })!;
  paper.drawImage(picture, 0, 0, 32, 18);
  const { data } = paper.getImageData(0, 0, 32, 18);
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) sum += 0.2 * data[i]! + 0.7 * data[i + 1]! + 0.1 * data[i + 2]!;
  return sum / (data.length / 4);
}
const DARK = 14;

const once = (on: EventTarget, name: string) => new Promise<void>((done) => on.addEventListener(name, () => done(), { once: true }));

/** Starts, and returns how to stop. `say` is told what there is to show. */
export function watchCamera(video: HTMLVideoElement, say: (report: LiveReport) => void): () => void {
  const over = new AbortController();
  const { signal } = over;
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
  let at = "";
  let still = "";

  const giveBack = () => { if (at) void fetch(at, { method: "DELETE", keepalive: true }).catch(() => {}); };

  /** One connection's worth of video. Returns the answer's status, or 502 if none of it could be played. */
  async function play(Source: typeof MediaSource): Promise<number> {
    const answer = await fetch(`${at}/live`, { signal });
    const type = answer.headers.get("content-type") ?? "";
    if (!answer.ok || !answer.body) return answer.status;
    if (!Source.isTypeSupported(type)) { await answer.body.cancel(); return 502; }
    const media = new Source();
    const opened = once(media, "sourceopen");
    video.disableRemotePlayback = true;
    if ("ManagedMediaSource" in window) video.srcObject = media;
    else video.src = URL.createObjectURL(media);
    await opened;
    if (video.src) URL.revokeObjectURL(video.src);
    const buffer = media.addSourceBuffer(type);
    const reader = answer.body.getReader();
    // However this is left, the connection does not stay behind.
    try {
      return await feed(reader, buffer);
    } finally {
      void reader.cancel().catch(() => {});
    }
  }

  async function feed(reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>, buffer: SourceBuffer): Promise<number> {
    const settled = async (change: () => void) => { const done = once(buffer, "updateend"); change(); await done; };
    let begun = false;
    for (;;) {
      const { done, value } = await reader.read();
      // One that only said what it is counts as failed, or it would be asked for ever.
      if (done) return begun ? 200 : 502;
      await settled(() => buffer.appendBuffer(value));
      if (buffer.buffered.length === 0) continue;
      const [first, last] = [buffer.buffered.start(0), buffer.buffered.end(buffer.buffered.length - 1)];
      // A second in hand before it plays, or every late frame would stop it.
      if (!begun && last - first < CUSHION_S) continue;
      // It is live, so what was missed is skipped and what was seen is let go.
      if (video.currentTime < first || last - video.currentTime > 4) video.currentTime = Math.max(first, last - CUSHION_S);
      if (video.currentTime - first > 40) await settled(() => buffer.remove(0, video.currentTime - 10));
      if (begun) continue;
      begun = true;
      video.play().then(() => say({ state: "live" }), () => { if (!signal.aborted) say({ state: "play" }); });
    }
  }

  async function picture(): Promise<number> {
    const answer = await fetch(`${at}/still`, { signal });
    if (!answer.ok) return answer.status;
    const blob = await answer.blob();
    const drawn = await createImageBitmap(blob);
    URL.revokeObjectURL(still);
    still = URL.createObjectURL(blob);
    say({ state: "stills", still, dark: brightness(drawn) < DARK });
    return 200;
  }

  async function printing() {
    while (!signal.aborted) {
      const answer = await fetch(`${at}/printing`, { signal });
      if (!answer.ok) return;
      say(await answer.json() as LiveReport);
      await wait(PRINTING_MS);
    }
  }

  async function run() {
    say({ state: "starting", still: "", dark: false });
    const answer = await fetch("/api/camera/views", { method: "POST" });
    if (!answer.ok) return say({ state: REFUSED[answer.status] ?? "off" });
    at = `/api/camera/views/${(await answer.json() as { view: { id: string } }).view.id}`;
    if (signal.aborted) return giveBack();
    void printing().catch(() => {});

    const Source = (window as { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource ?? window.MediaSource;
    for (let failed = Source ? 0 : 2; !signal.aborted;) {
      const status = await (failed < 2 ? play(Source) : picture()).catch(() => 502);
      if (signal.aborted) return;
      if (REFUSED[status] && !(status === 429 && failed >= 2)) return say({ state: REFUSED[status] });
      if (status === 200) failed = failed < 2 ? 0 : 2;
      else if (++failed > 4) return say({ state: "off" });
      await wait(failed < 2 ? 1_000 : STILL_MS);
    }
  }

  const looking = setInterval(() => { if (video.videoWidth && !video.paused) say({ dark: brightness(video) < DARK }); }, LOOK_MS);
  void run().catch(() => { if (!signal.aborted) say({ state: "off" }); });
  return () => {
    clearInterval(looking);
    over.abort();
    giveBack();
    URL.revokeObjectURL(still);
    video.removeAttribute("src");
    video.srcObject = null;
    video.load();
  };
}
