/** Formats the generation engine can write today. */
export const GENERATION_FORMATS = ["carousel", "reel"] as const;
export type GenerationFormat = (typeof GENERATION_FORMATS)[number];

/** Hook types the style extractor recognizes and the engine can write. */
export const HOOK_TYPES = [
  "myth_vs_fact",
  "question",
  "stat",
  "list",
  "story",
  "statement",
] as const;
export type HookType = (typeof HOOK_TYPES)[number];

export const CTA_TYPES = ["save_post", "comment", "share", "dm", "none"] as const;
export type CtaType = (typeof CTA_TYPES)[number];

/** A post as the style extractor sees it: text, format and interactions at a comparable age. */
export interface StylePost {
  id: string;
  format: string;
  caption: string;
  hashtags: string[];
  publishedAt: Date | null;
  mediaCount: number | null;
  /** likes + comments + saves + shares; null when no metrics were captured. */
  interactions: number | null;
}

/** Per-trait share of posts and its lift (mean performance vs. the account's own median). */
export interface TraitStat {
  share: number;
  lift: number | null;
  n: number;
}

/**
 * The style profile shape from the design doc, computed by code (no LLM).
 * The same shape is used per account and for the blended workspace target.
 */
export interface StyleProfile {
  formats: Record<string, number>;
  cadence: { postsPerWeek: number; bestSlots: string[] };
  hooks: { stats: Partial<Record<HookType, TraitStat>>; topPerforming: HookType[] };
  voice: {
    /** Share of captions written in first person singular ("eu", "meu"). */
    firstPersonSingular: number;
    /** Share of captions that address the reader as "você" (vs. "vocês"). */
    addressesYouSingular: number;
    /** Emojis per 100 words. */
    emojiPer100Words: number;
    /** Median words per sentence. */
    wordsPerSentenceP50: number;
  };
  structure: {
    captionLenP25: number;
    captionLenP50: number;
    captionLenP75: number;
    hashtagsP50: number;
    slidesP50: number | null;
    cta: Partial<Record<CtaType, TraitStat>>;
  };
  /** Best-performing posts, used as few-shot anchors. */
  exemplars: string[];
  meta: { sampleSize: number; windowDays: number; extractorVersion: string };
}

/** What the doctor (or a plan) asks for. */
export interface Brief {
  topic: string;
  format: GenerationFormat;
  /** Free-text guidance from the doctor ("focar em mulheres acima de 40"). */
  notes?: string;
  /** The doctor's opinion or a frequent patient question; makes the post personal and original. */
  personalNote?: string;
}

/** The doctor's identity as the prompt sees it. The signature itself is added by code. */
export interface WriterIdentity {
  fullName: string;
  specialties: string[];
}

/** Structural skeleton of a reference post: its shape, never its wording. */
export interface Skeleton {
  format: string;
  hook: HookType;
  slides: number | null;
  cta: CtaType;
  captionLength: number;
}

export interface GenerationContext {
  brief: Brief;
  identity: WriterIdentity;
  style: StyleProfile | null;
  /** Doctor's own best posts (full text): the voice anchor. */
  ownExamples: { id: string; caption: string }[];
  /** Reference posts reduced to skeletons: the pattern anchor. */
  skeletons: { postId: string; skeleton: Skeleton }[];
  /** Captions to stay away from: inspirations and the doctor's recent posts. */
  avoidTexts: { id: string; text: string }[];
  /** Terms the doctor never wants to see (brand settings). */
  bannedTerms: string[];
}

export interface Slide {
  n: number;
  role: "hook" | "point" | "cta";
  title: string;
  body: string;
}

export interface ScriptBeat {
  t: string;
  say: string;
  onScreen: string;
}

/** Stored in content_variants.body; the review screen and publisher read this shape. */
export interface VariantBody {
  label: string;
  strategyTags: string[];
  angle: string;
  previewLine: string;
  caption: string;
  hashtags: string[];
  slides?: Slide[];
  script?: ScriptBeat[];
  shotList?: string[];
  claims: { text: string; citation?: { label: string; url?: string } }[];
  /** Notes from the code polish step (trimmed hashtags, removed identification, ...). */
  polishNotes: string[];
}

export interface GeneratedVariant {
  format: GenerationFormat;
  hook: HookType;
  role: "exploit" | "exploit_alt" | "explore";
  body: VariantBody;
  /** 1 = nothing in common with what it must avoid; 0 = copy. */
  originalityScore: number;
  originalityFlags: { againstId: string; overlap: number; phrases: string[] }[];
}

export interface LlmUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  latencyMs: number;
}

export interface GenerationStep {
  step: "angles" | "draft";
  usage: LlmUsage;
}

export interface GenerationResult {
  promptVersion: string;
  variants: GeneratedVariant[];
  steps: GenerationStep[];
}
