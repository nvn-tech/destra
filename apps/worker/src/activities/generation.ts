import {
  accountStyleProfiles,
  auditLog,
  brandSettings,
  contentItems,
  contentVariants,
  type Database,
  generationRuns,
  professionalProfiles,
  type Transaction,
  usageLedger,
  withTenant,
  workspaceStyleTargets,
} from "@destra/db";
import {
  type Brief,
  blendStyleTarget,
  computeStyleProfile,
  GENERATION_FORMATS,
  type GenerationContext,
  GenerationRejected,
  generateVariants,
  type LlmClient,
  type StylePost,
  type StyleProfile,
  skeletonOf,
} from "@destra/generation";
import { ApplicationFailure } from "@temporalio/common";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";

export interface GenerationDeps {
  llm: LlmClient;
}

const SYSTEM = "system:generator";
/** The doctor's recent posts the draft must not repeat. */
const SELF_REPETITION_DAYS = 90;
const OWN_EXAMPLES = 3;
const REFERENCE_SKELETONS = 2;

const briefSchema = z.object({
  topic: z.string().min(1),
  format: z.enum(GENERATION_FORMATS),
  notes: z.string().optional(),
  personalNote: z.string().optional(),
});

interface PostRow extends Record<string, unknown> {
  id: string;
  account_id: string;
  format: string;
  caption: string | null;
  hashtags: string[];
  published_at: Date | null;
  media_count: number | null;
  interactions: number | null;
}

/** Posts of the given corpus accounts with their latest interaction count. */
async function loadPosts(tx: Transaction, accountIds: string[]): Promise<PostRow[]> {
  if (accountIds.length === 0) return [];
  const result = await tx.execute<PostRow>(sql`
    select p.id, p.account_id, p.format::text as format, p.caption, p.hashtags, p.published_at,
           p.media_count,
           (m.likes + m.comments + coalesce(m.saves, 0) + coalesce(m.shares, 0))::integer as interactions
    from posts p
    left join lateral (
      select coalesce(likes, 0) as likes, coalesce(comments, 0) as comments, saves, shares
      from post_metric_snapshots s where s.post_id = p.id
      order by s.captured_at desc limit 1
    ) m on true
    where p.account_id in (${sql.join(
      accountIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})
    order by p.published_at desc nulls last
    limit 600`);
  return result.rows.map((r) => ({
    ...r,
    published_at: r.published_at ? new Date(r.published_at) : null,
  }));
}

const toStylePost = (r: PostRow): StylePost => ({
  id: r.id,
  format: r.format,
  caption: r.caption ?? "",
  hashtags: r.hashtags ?? [],
  publishedAt: r.published_at,
  mediaCount: r.media_count,
  interactions: r.interactions,
});

/** Stores a new profile version only when it changed, so history stays meaningful. */
async function saveAccountProfile(
  tx: Transaction,
  accountId: string,
  profile: StyleProfile,
  now: Date,
) {
  const [latest] = await tx
    .select()
    .from(accountStyleProfiles)
    .where(eq(accountStyleProfiles.accountId, accountId))
    .orderBy(desc(accountStyleProfiles.version))
    .limit(1);
  if (latest && JSON.stringify(latest.profile) === JSON.stringify(profile)) return latest.version;
  const version = (latest?.version ?? 0) + 1;
  await tx.insert(accountStyleProfiles).values({
    accountId,
    version,
    computedAt: now,
    sampleSize: profile.meta.sampleSize,
    windowDays: profile.meta.windowDays,
    profile,
  });
  return version;
}

async function saveStyleTarget(
  tx: Transaction,
  workspaceId: string,
  target: NonNullable<ReturnType<typeof blendStyleTarget>>,
  now: Date,
): Promise<number> {
  const [latest] = await tx
    .select()
    .from(workspaceStyleTargets)
    .where(eq(workspaceStyleTargets.workspaceId, workspaceId))
    .orderBy(desc(workspaceStyleTargets.version))
    .limit(1);
  if (
    latest &&
    JSON.stringify(latest.profile) === JSON.stringify(target.profile) &&
    JSON.stringify(latest.referenceMix) === JSON.stringify(target.referenceMix)
  )
    return latest.version;
  const version = (latest?.version ?? 0) + 1;
  await tx.insert(workspaceStyleTargets).values({
    workspaceId,
    version,
    computedAt: now,
    ownWeight: target.ownWeight,
    referenceMix: target.referenceMix,
    profile: target.profile,
  });
  return version;
}

type Loaded =
  | { state: "skip"; status: string }
  | {
      state: "ready";
      context: GenerationContext;
      styleTargetVersion: number | null;
      inputRefs: Record<string, unknown>;
    };

/**
 * Builds everything the engine needs: brief, identity, the blended style target,
 * the doctor's own best posts (voice), reference skeletons (pattern) and texts to avoid.
 */
async function loadContext(
  db: Database,
  input: { workspaceId: string; contentItemId: string },
): Promise<Loaded> {
  const now = new Date();
  return withTenant(db, { userId: SYSTEM, workspaceId: input.workspaceId }, async (tx) => {
    const [item] = await tx
      .select()
      .from(contentItems)
      .where(eq(contentItems.id, input.contentItemId));
    if (!item)
      throw ApplicationFailure.nonRetryable("Content item not found", "GenerationRejected");
    if (item.status !== "drafting") return { state: "skip" as const, status: item.status };
    const brief = briefSchema.safeParse(item.brief);
    if (!brief.success)
      throw ApplicationFailure.nonRetryable(
        "Content item has no valid brief",
        "GenerationRejected",
      );

    const [profile] = await tx
      .select()
      .from(professionalProfiles)
      .where(eq(professionalProfiles.workspaceId, input.workspaceId));
    if (!profile)
      throw ApplicationFailure.nonRetryable("Professional profile missing", "GenerationRejected");
    const [brand] = await tx
      .select()
      .from(brandSettings)
      .where(eq(brandSettings.workspaceId, input.workspaceId));

    const own = await tx.execute<{ source_account_id: string }>(sql`
      select source_account_id from connected_accounts
      where status = 'active' and source_account_id is not null`);
    const ownAccountIds = own.rows.map((r) => r.source_account_id);
    const refs = await tx.execute<{ source_account_id: string; weight: string }>(sql`
      select source_account_id, weight::text as weight from workspace_references`);

    const ownPosts = await loadPosts(tx, ownAccountIds);
    const refPosts = await loadPosts(
      tx,
      refs.rows.map((r) => r.source_account_id),
    );

    const ownProfile = computeStyleProfile(ownPosts.map(toStylePost), { now });
    const refProfiles: { accountId: string; profile: StyleProfile; weight: number }[] = [];
    for (const ref of refs.rows) {
      const posts = refPosts.filter((p) => p.account_id === ref.source_account_id).map(toStylePost);
      const profile = computeStyleProfile(posts, { now });
      if (!profile) continue;
      await saveAccountProfile(tx, ref.source_account_id, profile, now);
      refProfiles.push({
        accountId: ref.source_account_id,
        profile,
        weight: Number(ref.weight) || 1,
      });
    }
    for (const id of ownAccountIds)
      if (ownProfile) await saveAccountProfile(tx, id, ownProfile, now);

    const target = blendStyleTarget(ownProfile, refProfiles);
    const styleTargetVersion = target
      ? await saveStyleTarget(tx, input.workspaceId, target, now)
      : null;

    const byId = new Map([...ownPosts, ...refPosts].map((p) => [p.id, p]));
    const ownExamples = (ownProfile?.exemplars ?? [])
      .map((id) => byId.get(id))
      .filter((p): p is PostRow => Boolean(p?.caption))
      .slice(0, OWN_EXAMPLES)
      .map((p) => ({ id: p.id, caption: p.caption ?? "" }));

    // Inspirations the doctor picked, then the references' best posts in the same format.
    const inspirations = item.inspirationPostIds
      .map((id) => byId.get(id))
      .filter((p): p is PostRow => Boolean(p));
    const refExemplars = refProfiles
      .flatMap((r) => r.profile.exemplars)
      .map((id) => byId.get(id))
      .filter((p): p is PostRow => Boolean(p) && p?.format === brief.data.format)
      .slice(0, REFERENCE_SKELETONS);
    const skeletonSources = [
      ...inspirations,
      ...refExemplars.filter((p) => !inspirations.includes(p)),
    ];

    const recentSince = now.getTime() - SELF_REPETITION_DAYS * 86_400_000;
    const avoid = [
      ...skeletonSources,
      ...ownPosts.filter((p) => p.published_at && p.published_at.getTime() >= recentSince),
    ].filter((p) => p.caption);

    const specialties = (profile.specialties as { name: string }[]).map((s) => s.name);
    const request: Brief = brief.data;
    return {
      state: "ready" as const,
      styleTargetVersion,
      inputRefs: {
        brief: request,
        ownExampleIds: ownExamples.map((e) => e.id),
        skeletonPostIds: skeletonSources.map((p) => p.id),
        referenceMix: target?.referenceMix ?? {},
      },
      context: {
        brief: request,
        identity: { fullName: profile.fullName, specialties },
        style: target?.profile ?? null,
        ownExamples,
        skeletons: skeletonSources.map((p) => ({
          postId: p.id,
          skeleton: skeletonOf(toStylePost(p)),
        })),
        avoidTexts: avoid.map((p) => ({ id: p.id, text: p.caption ?? "" })),
        bannedTerms: brand?.bannedTerms ?? [],
      },
    };
  });
}

export function createGenerationActivities(db: Database, deps: GenerationDeps | null) {
  return {
    /**
     * Writes three variants for a content item in "drafting" and moves it to review.
     * Idempotent: an item that already left "drafting" is skipped, and all writes
     * happen in one transaction after the model calls.
     */
    async generateContent(input: {
      workspaceId: string;
      contentItemId: string;
    }): Promise<{ outcome: "generated" | "skipped"; variants: number }> {
      if (!deps) {
        throw ApplicationFailure.nonRetryable(
          "Generation is not configured (ANTHROPIC_API_KEY)",
          "GenerationNotConfigured",
        );
      }
      const loaded = await loadContext(db, input);
      if (loaded.state === "skip") return { outcome: "skipped", variants: 0 };

      let result: Awaited<ReturnType<typeof generateVariants>>;
      try {
        result = await generateVariants(loaded.context, deps.llm);
      } catch (error) {
        if (error instanceof GenerationRejected) {
          throw ApplicationFailure.nonRetryable(error.message, "GenerationRejected");
        }
        throw error;
      }

      return withTenant(db, { userId: SYSTEM, workspaceId: input.workspaceId }, async (tx) => {
        const [item] = await tx
          .select()
          .from(contentItems)
          .where(eq(contentItems.id, input.contentItemId))
          .for("update");
        if (item?.status !== "drafting") return { outcome: "skipped" as const, variants: 0 };

        const runIds: string[] = [];
        for (const step of result.steps) {
          const [run] = await tx
            .insert(generationRuns)
            .values({
              workspaceId: input.workspaceId,
              model: step.usage.model,
              promptVersion: `${result.promptVersion}:${step.step}`,
              styleTargetVersion: loaded.styleTargetVersion,
              inputRefs: { contentItemId: input.contentItemId, ...loaded.inputRefs },
              tokensIn:
                step.usage.inputTokens + step.usage.cacheReadTokens + step.usage.cacheWriteTokens,
              tokensOut: step.usage.outputTokens,
              costUsd: step.usage.costUsd.toFixed(6),
              latencyMs: step.usage.latencyMs,
            })
            .returning({ id: generationRuns.id });
          if (!run) throw new Error("Could not record generation run");
          runIds.push(run.id);
          await tx.insert(usageLedger).values({
            workspaceId: input.workspaceId,
            kind: "llm_generation",
            units: String(step.usage.inputTokens + step.usage.outputTokens),
            costUsd: step.usage.costUsd.toFixed(6),
            refId: run.id,
          });
        }
        // steps = [angles, draft for variant 0, draft for variant 1, ...] in the same order.
        const draftRunIds = runIds.slice(1);

        for (const [i, variant] of result.variants.entries()) {
          await tx.insert(contentVariants).values({
            workspaceId: input.workspaceId,
            contentItemId: input.contentItemId,
            platform: "instagram",
            format: variant.format,
            body: {
              ...variant.body,
              originality: { score: variant.originalityScore, flags: variant.originalityFlags },
            },
            generationRunId: draftRunIds[i] ?? null,
            originalityScore: variant.originalityScore,
            // Unchecked until the compliance engine runs; the API refuses to approve "pending".
            complianceStatus: "pending",
          });
        }

        const lead = result.variants[0];
        await tx
          .update(contentItems)
          .set({
            status: "in_review",
            title: item.title ?? loaded.context.brief.topic,
            strategyTags: lead?.body.strategyTags ?? [],
            updatedAt: new Date(),
          })
          .where(eq(contentItems.id, input.contentItemId));
        const costUsd = result.steps.reduce((a, s) => a + s.usage.costUsd, 0);
        await tx.insert(auditLog).values({
          workspaceId: input.workspaceId,
          actor: SYSTEM,
          action: "content.generated",
          entity: "content_item",
          entityId: input.contentItemId,
          payload: {
            variants: result.variants.length,
            promptVersion: result.promptVersion,
            models: [...new Set(result.steps.map((s) => s.usage.model))],
            costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
          },
        });
        return { outcome: "generated" as const, variants: result.variants.length };
      });
    },

    /** Called by the workflow when generation gave up, so the item doesn't stay "drafting". */
    async markGenerationFailed(input: {
      workspaceId: string;
      contentItemId: string;
      reason: string;
    }): Promise<void> {
      await withTenant(db, { userId: SYSTEM, workspaceId: input.workspaceId }, async (tx) => {
        const updated = await tx
          .update(contentItems)
          .set({ status: "failed", updatedAt: new Date() })
          .where(and(eq(contentItems.id, input.contentItemId), eq(contentItems.status, "drafting")))
          .returning({ id: contentItems.id });
        if (updated.length === 0) return;
        await tx.insert(auditLog).values({
          workspaceId: input.workspaceId,
          actor: SYSTEM,
          action: "content.generation_failed",
          entity: "content_item",
          entityId: input.contentItemId,
          payload: { reason: input.reason.slice(0, 500) },
        });
      });
    },
  };
}
