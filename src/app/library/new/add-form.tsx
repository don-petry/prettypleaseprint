"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { Button, Input, Label, Notice } from "@/components/ui";

/**
 * Posts to `POST /api/library`, as the request form posts to the API, because
 * a server action's body is capped far below a model's size. A refusal is
 * shown as the server wrote it.
 */
export function AddToLibraryForm({
  ticket,
}: {
  ticket?: { id: number; ref: string; size: string; title: string; sourceUrl: string };
}) {
  const t = useTranslations("library.add");
  const field = useTranslations("library.fields");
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
      const res = await fetch("/api/library", {
        method: "POST",
        ...(ticket
          ? {
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ ...Object.fromEntries(form), storyId: ticket.id }),
            }
          : { body: form }),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok && body.model?.id) return router.push(`/library/${body.model.id}`);
      setError(body.error ?? t("failed"));
    } catch {
      setError(t("dropped"));
    }
    setBusy(false);
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-[17.6px]">
      {ticket ? (
        <div className="rounded-panel border-[3px] border-ink bg-porcelain px-[22px] py-[17.6px] shadow-stamp">
          <p className="m-0 break-words font-display text-[19px] text-ink">
            {t("ticketFile", { ref: ticket.ref, size: ticket.size })}
          </p>
          <p className="m-0 mt-[6px] text-[14.5px] leading-[1.5] text-ink-2">{t("ticketHint")}</p>
        </div>
      ) : (
        <div>
          <Label htmlFor="file">{t("file")}</Label>
          <Input id="file" name="file" type="file" required accept=".stl,.3mf,model/stl,model/3mf" />
        </div>
      )}
      <div>
        <Label htmlFor="title">{field("title")}</Label>
        <Input id="title" name="title" required maxLength={120} defaultValue={ticket?.title} />
      </div>
      <div>
        <Label htmlFor="designer">{field("designer")}</Label>
        <Input id="designer" name="designer" maxLength={120} />
      </div>
      <div>
        <Label htmlFor="license">{field("licence")}</Label>
        <Input id="license" name="license" maxLength={120} placeholder="CC BY 4.0" />
      </div>
      <div>
        <Label htmlFor="sourceUrl">{field("source")}</Label>
        <Input id="sourceUrl" name="sourceUrl" type="url" maxLength={2000} defaultValue={ticket?.sourceUrl} placeholder="https://www.printables.com/model/…" />
      </div>
      {error && <Notice tone="warn">{error}</Notice>}
      <div className="flex flex-wrap gap-[13.2px]">
        <Button type="submit" disabled={busy}>{busy ? t("sending") : t("send")}</Button>
        <Button type="button" variant="ghost" onClick={() => router.push(ticket ? `/story/${ticket.id}` : "/library")}>
          {t("cancel")}
        </Button>
      </div>
    </form>
  );
}
