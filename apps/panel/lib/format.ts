/** "ter., 12 nov. · 19:00" in the workspace's time zone. */
export function formatSlot(iso: string | null, timeZone: string): string {
  if (!iso) return "Sem horário sugerido";
  const date = new Date(iso);
  const day = new Intl.DateTimeFormat("pt-BR", {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone,
  }).format(date);
  const time = new Intl.DateTimeFormat("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone,
  }).format(date);
  return `${day} · ${time}`;
}

/** Mandatory identification line, shared with the publisher so preview and post always match. */
export { signatureLine } from "@destra/shared";

export function wordCount(text: string): number {
  return text.trim() ? text.trim().split(/\s+/).length : 0;
}

const FORMAT_LABELS: Record<string, string> = {
  carousel: "Carrossel",
  reel: "Reel",
  image: "Imagem",
  video: "Vídeo",
};

export function formatLabel(format: string): string {
  return FORMAT_LABELS[format] ?? format;
}

const TAG_LABELS: Record<string, string> = {
  "hook:myth_vs_fact": "Mito vs. fato",
  "hook:stat": "Estatística",
  "hook:question": "Pergunta",
  "hook:story": "História",
  "hook:list": "Lista",
  "hook:statement": "Afirmação",
  "variant:exploit": "Melhor estratégia",
  "variant:exploit_alt": "Segunda estratégia",
  "variant:explore": "Estratégia em teste",
  "cta:save": "CTA: salvar",
  "cta:comment": "CTA: comentar",
};

/** Human labels for strategy tags; format tags are shown elsewhere. */
export function strategyLabels(tags: string[] = []): string[] {
  return tags.filter((t) => !t.startsWith("format:")).map((t) => TAG_LABELS[t] ?? t);
}

export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return new Intl.NumberFormat("pt-BR", {
    notation: value >= 10_000 ? "compact" : "standard",
    maximumFractionDigits: 1,
  }).format(value);
}

export function formatDate(iso: string | null, timeZone: string): string {
  if (!iso) return "ainda não";
  return new Intl.DateTimeFormat("pt-BR", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone,
  }).format(new Date(iso));
}

/** ISO → value for <input type="datetime-local"> in the browser's time zone. */
export function toLocalInput(iso: string | null): string {
  const date = iso ? new Date(iso) : new Date(Date.now() + 86_400_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** <input type="datetime-local"> value (browser time zone) → ISO with offset. */
export function fromLocalInput(value: string): string {
  return new Date(value).toISOString();
}
