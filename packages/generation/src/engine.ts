import type { z } from "zod";
import { GenerationRejected, type LlmClient, type SystemBlock } from "./llm.js";
import { originality } from "./originality.js";
import { polishDraft } from "./polish.js";
import {
  anglesRequest,
  draftRequest,
  L1_SYSTEM,
  MEDICINA_BR_PACK,
  PROMPT_VERSION,
  workspaceLayer,
} from "./prompts.js";
import {
  anglesSchema,
  type CarouselDraft,
  carouselDraftSchema,
  type ReelDraft,
  reelDraftSchema,
} from "./schemas.js";
import { pickVariantHooks } from "./style.js";
import { hardLimits, renderStyleCard } from "./style-card.js";
import type {
  GeneratedVariant,
  GenerationContext,
  GenerationResult,
  GenerationStep,
  VariantBody,
} from "./types.js";

function variantText(body: VariantBody): string {
  return [
    body.caption,
    ...(body.slides ?? []).flatMap((s) => [s.title, s.body]),
    ...(body.script ?? []).map((b) => b.say),
  ].join("\n");
}

/**
 * Brief → three angles → three drafts in parallel → code polish → originality.
 * Compliance is a separate gate: every variant leaves here unchecked ("pending")
 * and can't be approved until the compliance engine has run.
 */
export async function generateVariants(
  ctx: GenerationContext,
  llm: LlmClient,
): Promise<GenerationResult> {
  const limits = hardLimits(ctx.style);
  const styleCard = renderStyleCard(ctx.identity, ctx.style, limits);
  const hooks = pickVariantHooks(ctx.style);
  const system: SystemBlock[] = [
    { text: L1_SYSTEM },
    { text: MEDICINA_BR_PACK, cache: true },
    { text: workspaceLayer(ctx, styleCard), cache: true },
  ];
  const steps: GenerationStep[] = [];

  const planned = await llm.structured({
    step: "angles",
    system,
    user: anglesRequest(ctx, hooks, limits),
    schema: anglesSchema,
    effort: "medium",
  });
  steps.push({ step: "angles", usage: planned.usage });
  if (planned.data.angles.length === 0) throw new GenerationRejected("No angles were planned");

  // The hook of each version is decided by code (exploit / alt / explore), not by the model.
  const angles = hooks
    .map((h, i) => {
      const angle = planned.data.angles[i];
      return angle ? { ...angle, hook: h.hook, role: h.role } : null;
    })
    .filter((a) => a !== null);

  const schema: z.ZodType<CarouselDraft | ReelDraft> =
    ctx.brief.format === "carousel" ? carouselDraftSchema : reelDraftSchema;
  const drafts = await Promise.allSettled(
    angles.map((angle) =>
      llm.structured({
        step: "draft",
        system,
        user: draftRequest(ctx, angle, limits),
        schema,
        effort: "high",
      }),
    ),
  );

  const variants: GeneratedVariant[] = [];
  drafts.forEach((result, i) => {
    const angle = angles[i];
    if (!angle) return;
    if (result.status === "rejected") {
      // A transient failure (rate limit, network) should retry the whole activity.
      if (!(result.reason instanceof GenerationRejected)) throw result.reason;
      return;
    }
    steps.push({ step: "draft", usage: result.value.usage });
    const body = polishDraft({
      format: ctx.brief.format,
      hook: angle.hook,
      label: angle.label.trim() || angle.hook,
      angle: angle.angle,
      draft: result.value.data,
      limits,
      bannedTerms: ctx.bannedTerms,
      strategyTags: [`hook:${angle.hook}`, `format:${ctx.brief.format}`, `variant:${angle.role}`],
    });
    const check = originality(variantText(body), ctx.avoidTexts);
    if (check.flags.length) {
      body.polishNotes.push(
        "Trechos parecidos com outro post foram encontrados. Reescreva antes de aprovar.",
      );
    }
    variants.push({
      format: ctx.brief.format,
      hook: angle.hook,
      role: angle.role,
      body,
      originalityScore: check.score,
      originalityFlags: check.flags,
    });
  });

  if (variants.length === 0) throw new GenerationRejected("No draft could be written");
  return { promptVersion: PROMPT_VERSION, variants, steps };
}
