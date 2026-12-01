import type { CarouselDraft, ReelDraft } from "./schemas.js";
import { firstLine, fold } from "./style.js";
import type { HardLimits } from "./style-card.js";
import type { GenerationFormat, HookType, Slide, VariantBody } from "./types.js";

const EMOJI = /\p{Extended_Pictographic}/gu;
/** Anything that looks like a council identification. Only signatureLine() may write it. */
const IDENTIFICATION =
  /\b(CRM|RQE|CRO|CREFITO|CRN|COREN)\b\s*[-/]?\s*([A-Z]{2})?\s*[:nº°.]*\s*\d*/i;

function stripIdentification(text: string, notes: Set<string>): string {
  const kept = text
    .split("\n")
    .filter((line) => {
      if (IDENTIFICATION.test(line)) {
        notes.add(
          "Removemos uma identificação profissional escrita pela IA; ela é inserida pelo sistema.",
        );
        return false;
      }
      return true;
    })
    .join("\n");
  return kept;
}

function capEmojis(text: string, max: number, notes: Set<string>): string {
  let seen = 0;
  const out = text.replace(EMOJI, (m) => {
    seen++;
    return seen <= max ? m : "";
  });
  if (seen > max) notes.add(`Reduzimos os emojis para no máximo ${max}.`);
  return out.replace(/[ \t]+\n/g, "\n").replace(/ {2,}/g, " ");
}

export function normalizeHashtag(tag: string): string | null {
  const word = fold(tag.replace(/^#+/, "")).replace(/[^a-z0-9_]/g, "");
  return word ? `#${word}` : null;
}

const countWords = (s: string) => s.split(/\s+/).filter(Boolean).length;

/**
 * Deterministic polish after the model: identification removed, hashtags
 * normalized, limits checked. Problems the code can't fix become notes the
 * doctor sees in review; the draft is never silently truncated.
 */
export function polishDraft(input: {
  format: GenerationFormat;
  hook: HookType;
  label: string;
  angle: string;
  draft: CarouselDraft | ReelDraft;
  limits: HardLimits;
  bannedTerms: string[];
  strategyTags: string[];
}): VariantBody {
  const { limits } = input;
  const notes = new Set<string>();
  const clean = (s: string) =>
    capEmojis(stripIdentification(s, notes), limits.emojisMax, notes).trim();

  // Hashtags belong in their own field; pull any the model left in the caption.
  const inline = input.draft.caption.match(/(^|\s)#[\p{L}\d_]+/gu) ?? [];
  let caption = input.draft.caption.replace(/(^|\s)#[\p{L}\d_]+/gu, "$1");
  caption = clean(caption).replace(/\n{3,}/g, "\n\n");

  const tags = [
    ...new Set([...input.draft.hashtags, ...inline.map((t) => t.trim())].map(normalizeHashtag)),
  ].filter((t): t is string => t !== null);
  if (tags.length > limits.hashtagsMax) notes.add(`Mantivemos ${limits.hashtagsMax} hashtags.`);
  const hashtags = tags.slice(0, limits.hashtagsMax);
  if (hashtags.length < limits.hashtagsMin)
    notes.add(
      `Só há ${hashtags.length} hashtag(s); o recomendado é de ${limits.hashtagsMin} a ${limits.hashtagsMax}.`,
    );

  let previewLine = clean(input.draft.previewLine) || firstLine(caption);
  if (!fold(caption).startsWith(fold(previewLine).slice(0, 40))) {
    caption = `${previewLine}\n\n${caption}`;
  }
  previewLine = firstLine(caption);
  if (previewLine.length > limits.firstLineMax)
    notes.add(
      `A primeira linha tem ${previewLine.length} caracteres (recomendado: até ${limits.firstLineMax}).`,
    );
  if (caption.length < limits.captionMin || caption.length > limits.captionMax)
    notes.add(
      `A legenda tem ${caption.length} caracteres (recomendado: ${limits.captionMin} a ${limits.captionMax}).`,
    );

  const body: VariantBody = {
    label: input.label,
    strategyTags: input.strategyTags,
    angle: input.angle,
    previewLine,
    caption,
    hashtags,
    claims: input.draft.claims
      .map((c) => ({ text: clean(c.text), source: c.suggestedSource.trim() }))
      .filter((c) => c.text)
      .map((c) => ({
        text: c.text,
        // A label for the doctor to confirm; never a link the model made up.
        citation: { label: c.source ? `A confirmar: ${c.source}` : "Referência a confirmar" },
      })),
    polishNotes: [],
  };

  if ("slides" in input.draft) {
    const slides: Slide[] = input.draft.slides
      .map((s) => ({ title: clean(s.title), body: clean(s.body), role: s.role }))
      .filter((s) => s.title || s.body)
      .map((s, i, all) => ({
        n: i + 1,
        role:
          i === 0 ? "hook" : i === all.length - 1 ? "cta" : s.role === "hook" ? "point" : s.role,
        title: s.title,
        body: s.body,
      }));
    if (slides.length < limits.slidesMin || slides.length > limits.slidesMax)
      notes.add(
        `O carrossel tem ${slides.length} slides (recomendado: ${limits.slidesMin} a ${limits.slidesMax}).`,
      );
    const long = slides.filter((s) => countWords(`${s.title} ${s.body}`) > limits.slideWordsMax);
    if (long.length)
      notes.add(
        `Slide(s) ${long.map((s) => s.n).join(", ")} com mais de ${limits.slideWordsMax} palavras.`,
      );
    body.slides = slides;
  } else {
    body.script = input.draft.script.map((b) => ({
      t: b.t.trim(),
      say: clean(b.say),
      onScreen: clean(b.onScreen),
    }));
    body.shotList = input.draft.shotList.map(clean).filter(Boolean);
  }

  const allText = fold(
    [
      caption,
      ...(body.slides ?? []).flatMap((s) => [s.title, s.body]),
      ...(body.script ?? []).map((b) => b.say),
    ].join("\n"),
  );
  const banned = input.bannedTerms.filter((t) => t.trim() && allText.includes(fold(t.trim())));
  if (banned.length)
    notes.add(
      `Contém termo(s) que você pediu para evitar: ${banned.map((t) => `“${t}”`).join(", ")}.`,
    );

  body.polishNotes = [...notes];
  return body;
}
