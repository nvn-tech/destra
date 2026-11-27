import type { HookType, StyleProfile, WriterIdentity } from "./types.js";

/** Hard limits are numbers enforced by code after generation, not just asked for in the prompt. */
export interface HardLimits {
  captionMin: number;
  captionMax: number;
  firstLineMax: number;
  slideWordsMax: number;
  slidesMin: number;
  slidesMax: number;
  hashtagsMin: number;
  hashtagsMax: number;
  emojisMax: number;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export function hardLimits(style: StyleProfile | null): HardLimits {
  const s = style?.structure;
  const captionMin = s ? clamp(Math.round(s.captionLenP25 / 50) * 50, 250, 900) : 400;
  const captionMax = s
    ? Math.max(captionMin + 250, clamp(Math.round(s.captionLenP75 / 50) * 50, 500, 1800))
    : 800;
  const slidesP50 = s?.slidesP50 ?? 7;
  const emoji = style?.voice.emojiPer100Words ?? 0.5;
  return {
    captionMin,
    captionMax,
    firstLineMax: 110,
    slideWordsMax: 25,
    slidesMin: clamp(slidesP50 - 1, 5, 7),
    slidesMax: clamp(slidesP50 + 1, 6, 8),
    hashtagsMin: 3,
    hashtagsMax: 5,
    emojisMax: emoji < 0.5 ? 1 : emoji < 2 ? 3 : 5,
  };
}

export const HOOK_LABELS_PT: Record<HookType, string> = {
  myth_vs_fact: "mito vs. fato",
  question: "pergunta",
  stat: "estatística",
  list: "lista",
  story: "história do consultório",
  statement: "afirmação direta",
};

const pct = (n: number) => `${Math.round(n * 100)}%`;
const times = (n: number) => `${n.toFixed(1).replace(".", ",")}×`;

/**
 * Turns profile numbers into plain-language PT-BR instructions (design doc §6,
 * "The style card"). Voice and "what works" are prose; limits are numbers.
 */
export function renderStyleCard(
  identity: WriterIdentity,
  style: StyleProfile | null,
  limits: HardLimits,
): string {
  const lines: string[] = [`VOZ DE ${identity.fullName.toUpperCase()}`];
  if (!style) {
    lines.push(
      "- Ainda não há posts suficientes para aprender a voz. Use um tom acolhedor e didático.",
      '- Fale com o leitor como "você". Frases curtas, sem jargão sem explicação.',
    );
  } else {
    const v = style.voice;
    lines.push(
      v.addressesYouSingular >= 0.5
        ? '- Fala com o leitor como "você", no singular.'
        : "- Fala com o público de forma coletiva; mantenha esse jeito.",
      v.firstPersonSingular >= 0.4
        ? '- Escreve em primeira pessoa ("eu vejo no consultório...").'
        : "- Escreve de forma mais impessoal; use a primeira pessoa com moderação.",
      v.wordsPerSentenceP50 <= 14
        ? `- Frases curtas (por volta de ${v.wordsPerSentenceP50} palavras).`
        : `- Frases de tamanho médio (por volta de ${v.wordsPerSentenceP50} palavras).`,
      limits.emojisMax <= 1
        ? "- Quase sem emojis (no máximo 1)."
        : `- Emojis com moderação (no máximo ${limits.emojisMax}).`,
    );
  }

  lines.push("", "O QUE FUNCIONA");
  const top = (style?.hooks.topPerforming ?? []).slice(0, 2);
  if (top.length && style) {
    const parts = top.map((h) => {
      const lift = style.hooks.stats[h]?.lift;
      return `"${HOOK_LABELS_PT[h]}"${lift ? ` (${times(lift)} a média)` : ""}`;
    });
    lines.push(`- Ganchos ${parts.join(" e ")}.`);
  } else {
    lines.push(
      "- Sem dados de desempenho ainda; os ganchos variam entre as versões para aprender.",
    );
  }
  const bestCta = Object.entries(style?.structure.cta ?? {})
    .filter(([k, s]) => k !== "none" && s && s.share >= 0.2)
    .sort((a, b) => (b[1]?.lift ?? 0) - (a[1]?.lift ?? 0))[0];
  if (bestCta) {
    const cta: Record<string, string> = {
      save_post: "salve para consultar depois",
      comment: "comente",
      share: "compartilhe com quem precisa",
      dm: "mande uma mensagem",
    };
    lines.push(
      `- CTA mais usado: "${cta[bestCta[0]] ?? bestCta[0]}" (${pct(bestCta[1]?.share ?? 0)} dos posts).`,
    );
  }
  if (style?.cadence.bestSlots.length) {
    lines.push(`- Melhores horários: ${style.cadence.bestSlots.join(", ")}.`);
  }

  lines.push(
    "",
    "LIMITES DUROS",
    `- Legenda de ${limits.captionMin} a ${limits.captionMax} caracteres; primeira linha com até ${limits.firstLineMax}.`,
    `- Carrossel: ${limits.slidesMin} a ${limits.slidesMax} slides, até ${limits.slideWordsMax} palavras por slide.`,
    `- ${limits.hashtagsMin} a ${limits.hashtagsMax} hashtags.`,
  );
  return lines.join("\n");
}
