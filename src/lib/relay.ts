import "server-only";
import type { Readable } from "node:stream";

/** Between two looks at whether whoever is watching still may. */
export const LOOK_AGAIN_MS = 10_000;
/** A browser that takes nothing for this long is gone, whatever its connection says. */
export const UNREAD_MS = 30_000;

export type RelayUntil = {
  /** Asked every ten seconds. No, or no answer, ends it. */
  allowed: () => Promise<boolean>;
  /** The browser's request: aborted when it hangs up. */
  signal: AbortSignal;
  /** No later than this. */
  end?: Date;
  /** With nothing from the source for this long, it has stopped. */
  silentMs?: number;
  /** The answer said how long it is, so ending early has to break it off. */
  fixedLength?: boolean;
  ended?: () => void;
};

/**
 * Passes a source on to one browser for as long as both are there and whoever is
 * watching still may. However it ends, the source is closed: at once, and once.
 *
 * The usual gate, checked when a request comes in, is not enough for an answer
 * that takes minutes. Somebody who signs out or is suspended would go on
 * watching.
 *
 * It takes from the source only what the browser reads, so a slow one costs
 * bandwidth and not memory.
 */
export function relay(from: Readable, until: RelayUntil, first?: Uint8Array): ReadableStream<Uint8Array> {
  let out!: ReadableStreamDefaultController<Uint8Array>;
  let over = false;
  let silent: NodeJS.Timeout | undefined;
  let unread: NodeJS.Timeout | undefined;

  const finish = (whole: boolean) => {
    if (over) return;
    over = true;
    clearInterval(again);
    [silent, unread, end].forEach(clearTimeout);
    until.signal.removeEventListener("abort", stop);
    from.destroy();
    try {
      if (whole || !until.fixedLength) out.close();
      else out.error(new DOMException("No longer sent.", "AbortError"));
    } catch { /* The browser closed it first. */ }
    until.ended?.();
  };
  const stop = () => finish(false);
  const listen = () => {
    clearTimeout(silent);
    if (until.silentMs) silent = setTimeout(stop, until.silentMs);
  };

  const again = setInterval(() => {
    until.allowed().then((yes) => { if (!yes) stop(); }, stop);
  }, LOOK_AGAIN_MS);
  const end = until.end && setTimeout(stop, Math.max(0, until.end.getTime() - Date.now()));

  return new ReadableStream<Uint8Array>({
    start(controller) {
      out = controller;
      if (first?.length) out.enqueue(first);
      from.on("data", (part: Uint8Array) => {
        if (over) return;
        out.enqueue(part);
        listen();
        if ((out.desiredSize ?? 0) > 0) return;
        from.pause();
        clearTimeout(silent);
        unread ??= setTimeout(stop, UNREAD_MS);
      });
      from.on("end", () => finish(true));
      from.on("error", stop);
      from.on("close", stop);
      until.signal.addEventListener("abort", stop);
      listen();
      from.resume();
      if (until.signal.aborted) stop();
    },
    pull() {
      clearTimeout(unread);
      unread = undefined;
      if (over || !from.isPaused()) return;
      from.resume();
      listen();
    },
    cancel: stop,
  }, new ByteLengthQueuingStrategy({ highWaterMark: 256 * 1024 }));
}
