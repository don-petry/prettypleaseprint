"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

/**
 * Keeps a ticket's page current while its print is being started: asks how it
 * is going, and has the page drawn anew when that has changed. Asking is also
 * what makes the server look into a start the printer never answered.
 *
 * Draws nothing and says nothing, so it needs no words.
 */
export function StartWatch({ storyId, seen }: { storyId: number; seen: string }) {
  const router = useRouter();
  const last = useRef(seen);
  useEffect(() => { last.current = seen; }, [seen]);
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      try {
        const res = await fetch(`/api/stories/${storyId}/print`, { cache: "no-store" });
        const { start } = await res.json();
        if (!stop && res.ok && `${start?.state} ${start?.sentBytes}` !== last.current) router.refresh();
      } catch {
        // The next one may get through.
      }
      if (!stop) timer = setTimeout(ask, 4_000);
    };
    timer = setTimeout(ask, 2_000);
    return () => { stop = true; clearTimeout(timer); };
  }, [storyId, router]);
  return null;
}
