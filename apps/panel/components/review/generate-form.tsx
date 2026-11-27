"use client";

import { CircleAlert, LoaderCircle, Sparkles } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, type GenerationRequest } from "@/lib/api";
import { formatLabel } from "@/lib/format";
import { Button, Card, Field, Input, Select } from "../ui";

const POLL_MS = 5000;

/**
 * Asks the engine for three versions of a post. Drafts land in the review queue;
 * nothing generated here is approved or published on its own.
 */
export function GenerateForm({
  workspaceId,
  disabledReason,
  onGenerated,
}: {
  workspaceId: string;
  disabledReason: string | null;
  onGenerated: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [topic, setTopic] = useState("");
  const [format, setFormat] = useState<"carousel" | "reel">("carousel");
  const [personalNote, setPersonalNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requests, setRequests] = useState<GenerationRequest[]>([]);
  const drafting = useRef(0);
  const notify = useRef(onGenerated);
  notify.current = onGenerated;

  const refresh = useCallback(async () => {
    const data = await api<{ items: GenerationRequest[] }>(
      `/v1/workspaces/${workspaceId}/generations`,
    );
    const stillDrafting = data.items.filter((i) => i.status === "drafting").length;
    // Fewer items drafting than before means at least one reached the review queue.
    if (stillDrafting < drafting.current) notify.current();
    drafting.current = stillDrafting;
    setRequests(data.items);
  }, [workspaceId]);

  useEffect(() => {
    refresh().catch(() => setRequests([]));
  }, [refresh]);

  const anyDrafting = requests.some((r) => r.status === "drafting");
  useEffect(() => {
    if (!anyDrafting) return;
    const timer = setInterval(() => refresh().catch(() => {}), POLL_MS);
    return () => clearInterval(timer);
  }, [anyDrafting, refresh]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/workspaces/${workspaceId}/generations`, {
        method: "POST",
        body: JSON.stringify({
          topic: topic.trim(),
          format,
          ...(personalNote.trim() ? { personalNote: personalNote.trim() } : {}),
        }),
      });
      setTopic("");
      setPersonalNote("");
      setOpen(false);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Não foi possível pedir os rascunhos.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="mb-6 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">Novo rascunho</h2>
          <p className="mt-0.5 text-sm text-ink-2">
            Escolha um tema e receba três versões no seu estilo para revisar.
          </p>
        </div>
        {!open && (
          <Button
            variant="secondary"
            onClick={() => setOpen(true)}
            disabled={Boolean(disabledReason)}
            title={disabledReason ?? undefined}
          >
            <Sparkles aria-hidden className="size-4" />
            Gerar rascunhos
          </Button>
        )}
      </div>
      {disabledReason && <p className="mt-2 text-sm text-review">{disabledReason}</p>}

      {open && (
        <form onSubmit={submit} className="mt-4 grid gap-4 md:grid-cols-[minmax(0,2fr)_180px]">
          <Field label="Tema">
            <Input
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder="Ex.: cansaço constante pode ser a tireoide?"
              minLength={3}
              maxLength={200}
              required
            />
          </Field>
          <Field label="Formato">
            <Select
              value={format}
              onChange={(e) => setFormat(e.target.value as "carousel" | "reel")}
            >
              <option value="carousel">Carrossel</option>
              <option value="reel">Roteiro de reel</option>
            </Select>
          </Field>
          <div className="md:col-span-2">
            <Field
              label="Sua opinião ou uma pergunta que você ouve no consultório (opcional)"
              hint="Deixa o post mais seu. Não inclua dados de pacientes."
            >
              <textarea
                value={personalNote}
                onChange={(e) => setPersonalNote(e.target.value)}
                maxLength={1000}
                rows={3}
                className="rounded-control border border-line bg-card px-3 py-2 text-sm text-ink placeholder:text-ink-3 hover:border-line-strong focus:border-focus focus:outline-none focus:ring-2 focus:ring-focus/25"
              />
            </Field>
          </div>
          {error && (
            <p role="alert" className="text-sm font-medium text-block md:col-span-2">
              {error}
            </p>
          )}
          <div className="flex flex-wrap gap-2 md:col-span-2">
            <Button type="submit" disabled={busy || topic.trim().length < 3}>
              {busy ? "Enviando…" : "Gerar 3 versões"}
            </Button>
            <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>
              Cancelar
            </Button>
          </div>
        </form>
      )}

      {requests.length > 0 && (
        <ul className="mt-4 space-y-2 border-t border-line pt-3">
          {requests.map((r) => (
            <li key={r.id} className="flex items-center gap-2 text-sm">
              {r.status === "drafting" ? (
                <LoaderCircle aria-hidden className="size-4 animate-spin text-ink-2" />
              ) : (
                <CircleAlert aria-hidden className="size-4 text-block-icon" />
              )}
              <span className="font-medium text-ink">{r.brief?.topic ?? r.title}</span>
              <span className="text-ink-2">
                · {formatLabel(r.brief?.format ?? "carousel")} ·{" "}
                {r.status === "drafting"
                  ? "escrevendo as versões…"
                  : "não foi possível gerar. Tente outro tema."}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
