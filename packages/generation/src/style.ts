import {
  CTA_TYPES,
  type CtaType,
  HOOK_TYPES,
  type HookType,
  type Skeleton,
  type StylePost,
  type StyleProfile,
  type TraitStat,
} from "./types.js";

export const STYLE_EXTRACTOR_VERSION = "style-v1";

const WEEKDAYS_PT = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
const EMOJI = /\p{Extended_Pictographic}/gu;

/** Lowercase without accents, for lexicon matching. */
export function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

export function firstLine(caption: string): string {
  return (
    caption
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ?? ""
  );
}

/** Classifies a caption's opening line. Heuristic and versioned with the extractor. */
export function classifyHook(caption: string): HookType {
  const line = fold(firstLine(caption));
  if (!line) return "statement";
  if (/\bmitos?\b|\bverdade ou\b|\bmito ou\b|\bfato ou\b|\bmito:/.test(line)) return "myth_vs_fact";
  if (/\d+([.,]\d+)?\s*%|\b\d+ (em|de) cada \d+\b|\bmilh(ao|oes)\b/.test(line)) return "stat";
  if (
    /\b\d+\s+(dicas|sinais|erros|coisas|motivos|passos|habitos|sintomas|perguntas|alimentos)\b/.test(
      line,
    )
  )
    return "list";
  if (line.includes("?")) return "question";
  if (
    /\b(uma paciente|um paciente|ontem|semana passada|no consultorio|quando eu|lembro)\b/.test(line)
  )
    return "story";
  return "statement";
}

/** Classifies the call to action from the caption's closing text. */
export function classifyCta(caption: string): CtaType {
  const tail = fold(caption.slice(-300));
  if (/\bsalv(e|a|ar)\b/.test(tail)) return "save_post";
  if (/\bdirect\b|\bdm\b|\blink na bio\b|\bagend/.test(tail)) return "dm";
  if (/\bcoment(e|a|ar)\b|\bme conta\b|\bconta aqui\b/.test(tail)) return "comment";
  if (/\bcompartilh(e|a|ar)\b|\bmand(e|a) para\b|\bmarque\b/.test(tail)) return "share";
  return "none";
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] ?? 0;
  const b = sorted[hi] ?? a;
  return a + (b - a) * (pos - lo);
}

function median(values: number[]): number {
  return quantile(
    [...values].sort((a, b) => a - b),
    0.5,
  );
}

const round = (n: number, digits = 2) => Math.round(n * 10 ** digits) / 10 ** digits;

/**
 * Performance relative to the account's own median, so a small account's hit
 * counts as much as a large one's. null when the post has no metrics.
 */
function relativePerformance(posts: StylePost[]): Map<string, number> {
  const withMetrics = posts.filter((p) => p.interactions !== null);
  const base = median(withMetrics.map((p) => p.interactions ?? 0));
  const result = new Map<string, number>();
  if (base <= 0) return result;
  for (const p of withMetrics) result.set(p.id, (p.interactions ?? 0) / base);
  return result;
}

function traitStats<K extends string>(
  posts: StylePost[],
  classify: (p: StylePost) => K,
  perf: Map<string, number>,
): Partial<Record<K, TraitStat>> {
  const groups = new Map<K, StylePost[]>();
  for (const p of posts) {
    const key = classify(p);
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  const out: Partial<Record<K, TraitStat>> = {};
  for (const [key, group] of groups) {
    const scores = group.map((p) => perf.get(p.id)).filter((s): s is number => s !== undefined);
    out[key] = {
      share: round(group.length / posts.length),
      // Fewer than 2 measured posts says nothing about lift.
      lift: scores.length >= 2 ? round(scores.reduce((a, b) => a + b, 0) / scores.length) : null,
      n: group.length,
    };
  }
  return out;
}

function bestSlots(posts: StylePost[], perf: Map<string, number>, timeZone: string): string[] {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "numeric",
    hourCycle: "h23",
  });
  const dayIndex: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  const slots = new Map<string, number[]>();
  for (const p of posts) {
    const score = perf.get(p.id);
    if (!p.publishedAt || score === undefined) continue;
    const parts = Object.fromEntries(
      fmt.formatToParts(p.publishedAt).map((x) => [x.type, x.value]),
    );
    const label = `${WEEKDAYS_PT[dayIndex[parts.weekday ?? "Sun"] ?? 0]} ${Number(parts.hour)}h`;
    slots.set(label, [...(slots.get(label) ?? []), score]);
  }
  return [...slots.entries()]
    .map(([label, scores]) => ({ label, mean: scores.reduce((a, b) => a + b, 0) / scores.length }))
    .sort((a, b) => b.mean - a.mean)
    .slice(0, 3)
    .map((s) => s.label);
}

function wordsOf(text: string): string[] {
  return text.split(/\s+/).filter((w) => /\p{L}/u.test(w));
}

/**
 * Computes an account's style profile from its posts. Pure and deterministic;
 * the LLM never sees raw metrics, only the style card derived from this.
 */
export function computeStyleProfile(
  posts: StylePost[],
  options: { windowDays?: number; timeZone?: string; now?: Date } = {},
): StyleProfile | null {
  const windowDays = options.windowDays ?? 180;
  const now = options.now ?? new Date();
  const since = now.getTime() - windowDays * 86_400_000;
  const sample = posts.filter(
    (p) => p.caption.trim().length > 0 && (!p.publishedAt || p.publishedAt.getTime() >= since),
  );
  if (sample.length === 0) return null;

  const perf = relativePerformance(sample);
  const formats: Record<string, number> = {};
  for (const p of sample) formats[p.format] = (formats[p.format] ?? 0) + 1;
  for (const k of Object.keys(formats)) formats[k] = round((formats[k] ?? 0) / sample.length);

  const dated = sample.filter((p) => p.publishedAt).map((p) => p.publishedAt?.getTime() ?? 0);
  const spanWeeks =
    dated.length > 1 ? (Math.max(...dated) - Math.min(...dated)) / (7 * 86_400_000) : 0;
  const postsPerWeek = spanWeeks >= 1 ? round(dated.length / spanWeeks, 1) : dated.length;

  const hookStats = traitStats(sample, (p) => classifyHook(p.caption), perf);
  const topPerforming = (Object.entries(hookStats) as [HookType, TraitStat][])
    .filter(([, s]) => s.lift !== null && s.lift >= 1)
    .sort((a, b) => (b[1].lift ?? 0) - (a[1].lift ?? 0))
    .map(([hook]) => hook);

  const lengths = sample.map((p) => p.caption.length).sort((a, b) => a - b);
  const slides = sample
    .filter((p) => p.format === "carousel" && p.mediaCount)
    .map((p) => p.mediaCount ?? 0);
  let emojis = 0;
  let words = 0;
  const sentenceLengths: number[] = [];
  let firstPerson = 0;
  let youSingular = 0;
  for (const p of sample) {
    const w = wordsOf(p.caption);
    words += w.length;
    emojis += p.caption.match(EMOJI)?.length ?? 0;
    for (const sentence of p.caption.split(/[.!?\n]+/)) {
      const n = wordsOf(sentence).length;
      if (n > 0) sentenceLengths.push(n);
    }
    const folded = ` ${fold(p.caption)} `;
    if (/\s(eu|meu|minha|me)\s/.test(folded)) firstPerson++;
    const voce = folded.match(/\svoce\s/g)?.length ?? 0;
    const voces = folded.match(/\svoces\s/g)?.length ?? 0;
    if (voce > voces) youSingular++;
  }

  const exemplars = sample
    .filter((p) => perf.has(p.id))
    .sort((a, b) => (perf.get(b.id) ?? 0) - (perf.get(a.id) ?? 0))
    .slice(0, 5)
    .map((p) => p.id);

  return {
    formats,
    cadence: {
      postsPerWeek,
      bestSlots: bestSlots(sample, perf, options.timeZone ?? "America/Sao_Paulo"),
    },
    hooks: { stats: hookStats, topPerforming },
    voice: {
      firstPersonSingular: round(firstPerson / sample.length),
      addressesYouSingular: round(youSingular / sample.length),
      emojiPer100Words: words ? round((emojis / words) * 100, 1) : 0,
      wordsPerSentenceP50: Math.round(median(sentenceLengths)),
    },
    structure: {
      captionLenP25: Math.round(quantile(lengths, 0.25)),
      captionLenP50: Math.round(quantile(lengths, 0.5)),
      captionLenP75: Math.round(quantile(lengths, 0.75)),
      hashtagsP50: Math.round(median(sample.map((p) => p.hashtags.length))),
      slidesP50: slides.length ? Math.round(median(slides)) : null,
      cta: traitStats(sample, (p) => classifyCta(p.caption), perf),
    },
    exemplars,
    meta: { sampleSize: sample.length, windowDays, extractorVersion: STYLE_EXTRACTOR_VERSION },
  };
}

/** Reduces a post to its structure, so a reference can inspire without being copied. */
export function skeletonOf(post: StylePost): Skeleton {
  return {
    format: post.format,
    hook: classifyHook(post.caption),
    slides: post.format === "carousel" ? post.mediaCount : null,
    cta: classifyCta(post.caption),
    captionLength: post.caption.length,
  };
}

/** Own posts dominate once there are enough of them; until then references carry more weight. */
export function ownWeightFor(ownSample: number): number {
  return round(Math.min(0.8, 0.3 + ownSample / 40));
}

function blendTraits<K extends string>(
  parts: { stats: Partial<Record<K, TraitStat>>; weight: number }[],
  keys: readonly K[],
): Partial<Record<K, TraitStat>> {
  const out: Partial<Record<K, TraitStat>> = {};
  const total = parts.reduce((a, p) => a + p.weight, 0) || 1;
  for (const key of keys) {
    let share = 0;
    let liftSum = 0;
    let liftWeight = 0;
    let n = 0;
    for (const part of parts) {
      const s = part.stats[key];
      if (!s) continue;
      share += (s.share * part.weight) / total;
      n += s.n;
      if (s.lift !== null) {
        liftSum += s.lift * part.weight;
        liftWeight += part.weight;
      }
    }
    if (n > 0)
      out[key] = { share: round(share), lift: liftWeight ? round(liftSum / liftWeight) : null, n };
  }
  return out;
}

/**
 * Blends the doctor's own profile with reference profiles into the workspace
 * target. Voice and limits come from the doctor; "what works" is blended.
 */
export function blendStyleTarget(
  own: StyleProfile | null,
  references: { accountId: string; profile: StyleProfile; weight: number }[],
): { profile: StyleProfile; ownWeight: number; referenceMix: Record<string, number> } | null {
  const base = own ?? references[0]?.profile;
  if (!base) return null;
  const ownWeight = own ? (references.length ? ownWeightFor(own.meta.sampleSize) : 1) : 0;
  const refTotal = references.reduce((a, r) => a + r.weight, 0) || 1;
  const referenceMix: Record<string, number> = {};
  for (const r of references)
    referenceMix[r.accountId] = round(((1 - ownWeight) * r.weight) / refTotal);

  const parts = [
    ...(own ? [{ profile: own, weight: ownWeight }] : []),
    ...references.map((r) => ({ profile: r.profile, weight: referenceMix[r.accountId] ?? 0 })),
  ];
  const hookStats = blendTraits(
    parts.map((p) => ({ stats: p.profile.hooks.stats, weight: p.weight })),
    HOOK_TYPES,
  );
  const formats: Record<string, number> = {};
  for (const p of parts)
    for (const [k, v] of Object.entries(p.profile.formats))
      formats[k] = round((formats[k] ?? 0) + v * p.weight);

  return {
    ownWeight,
    referenceMix,
    profile: {
      ...base,
      formats,
      hooks: {
        stats: hookStats,
        topPerforming: (Object.entries(hookStats) as [HookType, TraitStat][])
          .filter(([, s]) => s.lift !== null && s.lift >= 1)
          .sort((a, b) => (b[1].lift ?? 0) - (a[1].lift ?? 0))
          .map(([h]) => h),
      },
      structure: {
        ...base.structure,
        cta: blendTraits(
          parts.map((p) => ({ stats: p.profile.structure.cta, weight: p.weight })),
          CTA_TYPES,
        ),
      },
      meta: {
        ...base.meta,
        sampleSize: parts.reduce((a, p) => a + p.profile.meta.sampleSize, 0),
      },
    },
  };
}

/**
 * Picks three hooks that differ on one axis: the best, the second best, and an
 * under-tested one (explore). Falls back to sensible defaults on cold start.
 */
export function pickVariantHooks(style: StyleProfile | null): {
  hook: HookType;
  role: "exploit" | "exploit_alt" | "explore";
}[] {
  const defaults: HookType[] = ["myth_vs_fact", "question", "story"];
  const ranked = [...(style?.hooks.topPerforming ?? [])];
  for (const h of defaults) if (!ranked.includes(h)) ranked.push(h);
  const exploit = ranked[0] ?? "myth_vs_fact";
  const alt = ranked.find((h) => h !== exploit) ?? "question";
  const candidates = HOOK_TYPES.filter((h) => h !== exploit && h !== alt && h !== "statement");
  const explore =
    [...candidates].sort(
      (a, b) => (style?.hooks.stats[a]?.n ?? 0) - (style?.hooks.stats[b]?.n ?? 0),
    )[0] ?? "story";
  return [
    { hook: exploit, role: "exploit" },
    { hook: alt, role: "exploit_alt" },
    { hook: explore, role: "explore" },
  ];
}
