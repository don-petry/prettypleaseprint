"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { Button, Input, Label, Notice } from "@/components/ui";

/**
 * Puts to `/api/library/{id}/model`, for the reason the form for adding posts
 * to the API. What it sends as the file being replaced is the one the page was
 * drawn with, so a page left open while somebody else replaced it is refused.
 */
export function ReplaceFileForm({ id, version, sha256 }: { id: number; version: number; sha256: string }) {
  const t = useTranslations("library.replace");
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/library/${id}/model`, { method: "PUT", body: form });
      const body = await res.json().catch(() => ({}));
      if (res.ok && body.model?.version) {
        const toast = body.model.version === version ? t("same") : t("done", { version: body.model.version });
        // The page draws this form anew for the new version, empty.
        router.replace(`/library/${id}?${new URLSearchParams({ toast })}`, { scroll: false });
      } else {
        setError(body.error ?? t("failed"));
      }
    } catch {
      setError(t("dropped"));
    }
    setBusy(false);
  }

  return (
    <form onSubmit={submit} data-replace-file className="flex flex-col gap-[13.2px]">
      <input type="hidden" name="expectedSha256" value={sha256} />
      <div>
        <Label htmlFor="file">{t("file")}</Label>
        <Input id="file" name="file" type="file" required accept=".stl,.3mf,model/stl,model/3mf" />
      </div>
      <div>
        <Label htmlFor="note">{t("note")}</Label>
        <Input id="note" name="note" required maxLength={200} />
      </div>
      {error && <Notice tone="warn">{error}</Notice>}
      <Button type="submit" variant="secondary" className="self-start" disabled={busy}>
        {busy ? t("sending") : t("send")}
      </Button>
    </form>
  );
}
