import { randomUUID } from "node:crypto";
import {
  accountStyleProfiles,
  auditLog,
  authUsers,
  billingAccounts,
  brandSettings,
  connectedAccounts,
  contentItems,
  contentVariants,
  createDb,
  type DbHandle,
  generationRuns,
  memberships,
  postMetricSnapshots,
  posts,
  professionalProfiles,
  sourceAccounts,
  usageLedger,
  workspaceReferences,
  workspaceStyleTargets,
  workspaces,
} from "@destra/db";
import { testDatabaseUrls } from "@destra/db/testing";
import { GenerationRejected } from "@destra/generation";
import { FakeLlm, fakeCarousel } from "@destra/generation/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGenerationActivities } from "./activities/generation.js";
import { DB_NAME } from "./test/global-setup.js";

const { owner: OWNER_URL, app: APP_URL } = testDatabaseUrls(DB_NAME);
let app: DbHandle;
let owner: DbHandle;

beforeAll(() => {
  app = createDb(APP_URL);
  owner = createDb(OWNER_URL);
});
afterAll(async () => {
  await app.close();
  await owner.close();
});

const OWN_CAPTIONS = [
  [
    "5 mitos sobre a tireoide\n\nEu vejo isso todo dia no consultório. Salve para consultar depois.",
    400,
  ],
  ["Mito ou verdade: café faz mal para a tireoide?\n\nVocê já ouviu isso. Salve este post.", 380],
  ["Você dorme bem?\n\nMe conta nos comentários.", 100],
  ["Hoje quero falar de vitamina D.\n\nEu explico de um jeito simples.", 90],
] as const;

async function addAccount(handle: string, captions: readonly (readonly [string, number])[]) {
  const [account] = await owner.db
    .insert(sourceAccounts)
    .values({ platform: "instagram", platformAccountId: `ig-${randomUUID()}`, handle })
    .returning();
  if (!account) throw new Error("account");
  const ids: string[] = [];
  for (const [i, [caption, interactions]] of captions.entries()) {
    const publishedAt = new Date(Date.now() - (i + 1) * 3 * 86_400_000);
    const [p] = await owner.db
      .insert(posts)
      .values({
        accountId: account.id,
        platform: "instagram",
        platformPostId: `m-${randomUUID()}`,
        format: "carousel",
        caption,
        publishedAt,
        mediaCount: 7,
        ingestedVia: "official_api",
      })
      .returning();
    if (!p) throw new Error("post");
    ids.push(p.id);
    await owner.db.insert(postMetricSnapshots).values({
      postId: p.id,
      capturedAt: new Date(),
      likes: interactions,
      comments: 10,
      saves: 5,
    });
  }
  return { accountId: account.id, postIds: ids };
}

/** A workspace with profile, own connected account with posts, and one reference. */
async function workspace(options: { profile?: boolean } = {}) {
  const userId = `user_${randomUUID()}`;
  const workspaceId = randomUUID();
  const billingAccountId = randomUUID();
  await owner.db
    .insert(authUsers)
    .values({ id: userId, name: "Ana", email: `${userId}@example.com` });
  await owner.db
    .insert(billingAccounts)
    .values({ id: billingAccountId, legalName: "Ana", ownerUserId: userId });
  await owner.db.insert(workspaces).values({ id: workspaceId, billingAccountId, name: "Ana" });
  await owner.db.insert(memberships).values({ workspaceId, userId, role: "owner" });
  if (options.profile !== false) {
    await owner.db.insert(professionalProfiles).values({
      workspaceId,
      fullName: "Dra. Ana Souza",
      council: "CRM",
      councilNumber: "123456",
      councilUf: "SP",
      specialties: [{ name: "Endocrinologia", rqe: "7890" }],
    });
  }
  await owner.db.insert(brandSettings).values({ workspaceId, bannedTerms: ["milagre"] });
  const own = await addAccount("dra.ana", OWN_CAPTIONS);
  await owner.db.insert(connectedAccounts).values({
    workspaceId,
    platform: "instagram",
    platformAccountId: `ig-own-${randomUUID()}`,
    sourceAccountId: own.accountId,
    tokenRef: randomUUID(),
  });
  const ref = await addAccount("dra.referencia", [
    ["Você sabia? 1 em cada 10 pessoas tem nódulo na tireoide.\n\nSalve.", 900],
    ["3 sinais de que vale investigar\n\nCompartilhe com quem precisa.", 700],
    ["Bom dia!", 100],
  ]);
  await owner.db
    .insert(workspaceReferences)
    .values({ workspaceId, sourceAccountId: ref.accountId });
  return { userId, workspaceId, own, ref };
}

async function drafting(workspaceId: string, userId: string, inspirationPostIds: string[] = []) {
  const [item] = await owner.db
    .insert(contentItems)
    .values({
      workspaceId,
      status: "drafting",
      brief: {
        topic: "Tireoide e cansaço",
        format: "carousel",
        personalNote: "Pergunta frequente",
      },
      inspirationPostIds,
      createdBy: `user:${userId}`,
    })
    .returning();
  if (!item) throw new Error("item");
  return item.id;
}

describe("generateContent activity", () => {
  it("writes three pending variants, runs, usage and the style target, then moves to review", async () => {
    const ws = await workspace();
    const contentItemId = await drafting(ws.workspaceId, ws.userId, [ws.ref.postIds[0] as string]);
    const llm = new FakeLlm();
    const activities = createGenerationActivities(app.db, { llm });

    const result = await activities.generateContent({ workspaceId: ws.workspaceId, contentItemId });
    expect(result).toEqual({ outcome: "generated", variants: 3 });

    const [item] = await owner.db
      .select()
      .from(contentItems)
      .where(eq(contentItems.id, contentItemId));
    expect(item?.status).toBe("in_review");
    expect(item?.title).toBe("Tireoide e cansaço");
    expect(item?.strategyTags).toContain("variant:exploit");

    const variants = await owner.db
      .select()
      .from(contentVariants)
      .where(eq(contentVariants.contentItemId, contentItemId));
    expect(variants).toHaveLength(3);
    for (const v of variants) {
      // Compliance hasn't run, so nothing generated can be approved yet.
      expect(v.complianceStatus).toBe("pending");
      expect(v.generationRunId).not.toBeNull();
      expect(JSON.stringify(v.body)).not.toMatch(/CRM|RQE/);
    }

    const runs = await owner.db
      .select()
      .from(generationRuns)
      .where(eq(generationRuns.workspaceId, ws.workspaceId));
    expect(runs.map((r) => r.promptVersion).sort()).toEqual([
      "gen-v1:angles",
      "gen-v1:draft",
      "gen-v1:draft",
      "gen-v1:draft",
    ]);
    expect(runs[0]?.styleTargetVersion).toBe(1);
    const ledger = await owner.db
      .select()
      .from(usageLedger)
      .where(eq(usageLedger.workspaceId, ws.workspaceId));
    expect(ledger).toHaveLength(4);
    expect(ledger.every((l) => l.kind === "llm_generation" && Number(l.costUsd) > 0)).toBe(true);

    const targets = await owner.db
      .select()
      .from(workspaceStyleTargets)
      .where(eq(workspaceStyleTargets.workspaceId, ws.workspaceId));
    expect(targets).toHaveLength(1);
    expect(Object.keys(targets[0]?.referenceMix as object)).toEqual([ws.ref.accountId]);
    const refProfiles = await owner.db
      .select()
      .from(accountStyleProfiles)
      .where(eq(accountStyleProfiles.accountId, ws.ref.accountId));
    expect(refProfiles).toHaveLength(1);

    // The prompt carries the doctor's own words, the reference only as structure, and no CRM.
    const prompt = [...(llm.calls[0]?.system.map((b) => b.text) ?? []), llm.calls[0]?.user].join(
      "\n",
    );
    expect(prompt).toContain("Eu vejo isso todo dia no consultório");
    expect(prompt).not.toContain("1 em cada 10 pessoas");
    expect(prompt).not.toContain("123456");
    expect(prompt).toContain('"milagre"');

    const audit = await owner.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, contentItemId));
    expect(audit.map((a) => a.action)).toContain("content.generated");
  });

  it("is idempotent: a retry after success does nothing and calls no model", async () => {
    const ws = await workspace();
    const contentItemId = await drafting(ws.workspaceId, ws.userId);
    await createGenerationActivities(app.db, { llm: new FakeLlm() }).generateContent({
      workspaceId: ws.workspaceId,
      contentItemId,
    });
    const llm = new FakeLlm();
    const again = await createGenerationActivities(app.db, { llm }).generateContent({
      workspaceId: ws.workspaceId,
      contentItemId,
    });
    expect(again.outcome).toBe("skipped");
    expect(llm.calls).toHaveLength(0);
    const variants = await owner.db
      .select()
      .from(contentVariants)
      .where(eq(contentVariants.contentItemId, contentItemId));
    expect(variants).toHaveLength(3);
  });

  it("removes identification the model wrote before storing", async () => {
    const ws = await workspace();
    const contentItemId = await drafting(ws.workspaceId, ws.userId);
    const llm = new FakeLlm((req, i) => {
      if (req.step !== "draft") return undefined;
      const draft = fakeCarousel(i);
      draft.caption += "\n\nDra. Ana Souza | CRM-SP 123456 | RQE 7890";
      return draft;
    });
    await createGenerationActivities(app.db, { llm }).generateContent({
      workspaceId: ws.workspaceId,
      contentItemId,
    });
    const variants = await owner.db
      .select()
      .from(contentVariants)
      .where(eq(contentVariants.contentItemId, contentItemId));
    for (const v of variants) expect(JSON.stringify(v.body)).not.toMatch(/CRM|RQE|123456/);
  });

  it("fails fast without a configured model and without a professional profile", async () => {
    const ws = await workspace({ profile: false });
    const contentItemId = await drafting(ws.workspaceId, ws.userId);
    await expect(
      createGenerationActivities(app.db, null).generateContent({
        workspaceId: ws.workspaceId,
        contentItemId,
      }),
    ).rejects.toMatchObject({ type: "GenerationNotConfigured", nonRetryable: true });
    await expect(
      createGenerationActivities(app.db, { llm: new FakeLlm() }).generateContent({
        workspaceId: ws.workspaceId,
        contentItemId,
      }),
    ).rejects.toMatchObject({ type: "GenerationRejected", nonRetryable: true });
  });

  it("turns a declined generation into a non-retryable failure and marks the item failed", async () => {
    const ws = await workspace();
    const contentItemId = await drafting(ws.workspaceId, ws.userId);
    const llm = new FakeLlm(() => {
      throw new GenerationRejected("declined");
    });
    const activities = createGenerationActivities(app.db, { llm });
    await expect(
      activities.generateContent({ workspaceId: ws.workspaceId, contentItemId }),
    ).rejects.toMatchObject({
      type: "GenerationRejected",
    });
    await activities.markGenerationFailed({
      workspaceId: ws.workspaceId,
      contentItemId,
      reason: "declined",
    });
    const [item] = await owner.db
      .select()
      .from(contentItems)
      .where(eq(contentItems.id, contentItemId));
    expect(item?.status).toBe("failed");
    const audit = await owner.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, contentItemId));
    expect(audit.map((a) => a.action)).toContain("content.generation_failed");
  });

  it("never reads another workspace's data", async () => {
    const a = await workspace();
    const b = await workspace();
    const contentItemId = await drafting(a.workspaceId, a.userId);
    const llm = new FakeLlm();
    await createGenerationActivities(app.db, { llm }).generateContent({
      workspaceId: a.workspaceId,
      contentItemId,
    });
    // Workspace b's item is invisible under a's tenant context.
    const otherItem = await drafting(b.workspaceId, b.userId);
    await expect(
      createGenerationActivities(app.db, { llm }).generateContent({
        workspaceId: a.workspaceId,
        contentItemId: otherItem,
      }),
    ).rejects.toMatchObject({ type: "GenerationRejected" });
  });
});
