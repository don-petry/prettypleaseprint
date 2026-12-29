"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { Button, Input, Label, Notice } from "@/components/ui";

/**
 * Sends a sliced file in pieces to `/api/stories/{id}/sliced`, because it is
 * larger than what one request may carry. `modelSha256` is the model the page
 * was drawn with, which is the one it is said to be sliced from.
 */
export function AttachSliced({ storyId, modelSha256 }: { storyId: number; modelSha256: string }) {
  const t = useTranslations("printing.attach");
  const router = useRouter();
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const formElement = e.currentTarget;
    const file = new FormData(formElement).get("file");
    if (progress !== null || !(file instanceof File)) return;
    setError(null);
    setProgress(0);
    const base = `/api/stories/${storyId}/sliced`;
    /** The answer, or an error with what the server said about it. */
    const call = async (path: string, init: RequestInit) => {
      const res = await fetch(`${base}${path}`, init);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Refused(body.error ?? t("failed"));
      return body;
    };
    try {
      const { upload } = await call("", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filename: file.name, size: file.size, modelSha256 }),
      });
      for (let at = 0; at < file.size;) {
        const piece = file.slice(at, at + upload.pieceBytes);
        ({ received: at } = await call(`/uploads/${upload.id}?offset=${at}`, { method: "PUT", body: piece }));
        setProgress(at / file.size);
      }
      await call(`/uploads/${upload.id}`, { method: "POST" });
      formElement.reset();
      router.refresh();
    } catch (problem) {
      setError(problem instanceof Refused ? problem.message : t("dropped"));
    }
    setProgress(null);
  }

  return (
    <form onSubmit={submit} data-attach-sliced className="flex flex-col gap-[11px]">
      <div>
        <Label htmlFor="sliced-file">{t("file")}</Label>
        <Input id="sliced-file" name="file" type="file" required accept=".goo" />
      </div>
      {error && <Notice tone="warn">{error}</Notice>}
      <Button type="submit" variant="secondary" className="self-start" disabled={progress !== null}>
        {progress === null ? t("send") : progress < 1 ? t("sending", { percent: Math.floor(progress * 100) }) : t("finishing")}
      </Button>
    </form>
  );
}

class Refused extends Error {}
