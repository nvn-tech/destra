import {
  contentItems,
  contentVariants,
  createDb,
  type DbHandle,
  memberships,
  posts,
  sourceAccounts,
} from "@destra/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DAILY_GENERATION_LIMIT } from "./routes/generations.js";
import { OWNER_URL } from "./test/env.js";
import { type Harness, RecordingJobQueue, signUp, startHarness } from "./test/harness.js";

let h: Harness;
let owner: DbHandle;
const jobs = new RecordingJobQueue();

beforeAll(async () => {
  h = await startHarness({ jobs });
  owner = createDb(OWNER_URL);
});
afterAll(async () => {
  await h.close();
  await owner.close();
});

async function workspace(options: { withProfile?: boolean } = {}) {
  const cookie = await signUp(h.app);
  const { id } = (
    await h.app.inject({
      method: "POST",
      url: "/v1/workspaces",
      headers: { cookie },
      payload: { name: "Dra. Ana Souza" },
    })
  ).json();
  if (options.withProfile ?? true) {
    await h.app.inject({
      method: "PUT",
      url: `/v1/workspaces/${id}/professional-profile`,
      headers: { cookie },
      payload: {
        fullName: "Dra. Ana Souza",
        councilNumber: "123456",
        councilUf: "SP",
        specialties: [{ name: "Endocrinologia", rqe: "7890" }],
      },
    });
  }
  return { cookie, workspaceId: id as string };
}

const generate = (cookie: string, workspaceId: string, payload: Record<string, unknown>) =>
  h.app.inject({
    method: "POST",
    url: `/v1/workspaces/${workspaceId}/generations`,
    headers: { cookie },
    payload,
  });

describe("POST /generations", () => {
  it("creates a drafting item with the brief and starts the job", async () => {
    const { cookie, workspaceId } = await workspace();
    const response = await generate(cookie, workspaceId, {
      topic: "Tireoide e cansaço",
      format: "reel",
      personalNote: "Muita gente me pergunta isso",
    });
    expect(response.statusCode).toBe(202);
    const { contentItemId, status } = response.json();
    expect(status).toBe("drafting");
    expect(jobs.generations).toContainEqual({ workspaceId, contentItemId });

    const [item] = await owner.db
      .select()
      .from(contentItems)
      .where(eq(contentItems.id, contentItemId));
    expect(item?.brief).toEqual({
      topic: "Tireoide e cansaço",
      format: "reel",
      personalNote: "Muita gente me pergunta isso",
    });
    expect(item?.createdBy).toMatch(/^user:/);

    const list = await h.app.inject({
      method: "GET",
      url: `/v1/workspaces/${workspaceId}/generations`,
      headers: { cookie },
    });
    expect(list.json().items.map((i: { id: string }) => i.id)).toEqual([contentItemId]);
  });

  it("requires the professional profile first", async () => {
    const { cookie, workspaceId } = await workspace({ withProfile: false });
    const response = await generate(cookie, workspaceId, { topic: "Tireoide" });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toContain("perfil profissional");
  });

  it("requires the editor role and hides other workspaces", async () => {
    const { workspaceId } = await workspace();
    const viewerCookie = await signUp(h.app, "viewer");
    const me = await h.app.inject({
      method: "GET",
      url: "/api/auth/get-session",
      headers: { cookie: viewerCookie },
    });
    await owner.db
      .insert(memberships)
      .values({ workspaceId, userId: me.json().user.id, role: "viewer" });
    expect((await generate(viewerCookie, workspaceId, { topic: "Tireoide" })).statusCode).toBe(403);

    const stranger = await workspace();
    expect((await generate(stranger.cookie, workspaceId, { topic: "Tireoide" })).statusCode).toBe(
      404,
    );
  });

  it("accepts inspirations only from the workspace's own account or references", async () => {
    const { cookie, workspaceId } = await workspace();
    const [account] = await owner.db
      .insert(sourceAccounts)
      .values({ platform: "instagram", platformAccountId: `ig-${Date.now()}`, handle: "alguem" })
      .returning();
    const [post] = await owner.db
      .insert(posts)
      .values({
        accountId: account?.id ?? "",
        platform: "instagram",
        platformPostId: `m-${Date.now()}`,
        format: "carousel",
        caption: "Post de outra conta",
        ingestedVia: "official_api",
      })
      .returning();
    const response = await generate(cookie, workspaceId, {
      topic: "Tireoide",
      inspirationPostIds: [post?.id],
    });
    expect(response.statusCode).toBe(422);
  });

  it("enforces the daily generation limit", async () => {
    const { cookie, workspaceId } = await workspace();
    await owner.db.insert(contentItems).values(
      Array.from({ length: DAILY_GENERATION_LIMIT }, () => ({
        workspaceId,
        status: "in_review" as const,
        brief: { topic: "x", format: "carousel" },
        createdBy: "user:x",
      })),
    );
    const response = await generate(cookie, workspaceId, { topic: "Tireoide" });
    expect(response.statusCode).toBe(429);
  });

  it("validates the brief", async () => {
    const { cookie, workspaceId } = await workspace();
    expect((await generate(cookie, workspaceId, { topic: "x" })).statusCode).toBe(400);
    expect(
      (await generate(cookie, workspaceId, { topic: "Tireoide", format: "story" })).statusCode,
    ).toBe(400);
  });
});

describe("generated drafts in review", () => {
  it("can't be approved while compliance is pending", async () => {
    const { cookie, workspaceId } = await workspace();
    const { contentItemId } = (
      await generate(cookie, workspaceId, { topic: "Tireoide e cansaço" })
    ).json();
    // What the worker writes: the item in review with an unchecked variant.
    await owner.db
      .update(contentItems)
      .set({ status: "in_review" })
      .where(eq(contentItems.id, contentItemId));
    const [variant] = await owner.db
      .insert(contentVariants)
      .values({
        workspaceId,
        contentItemId,
        platform: "instagram",
        format: "carousel",
        body: { label: "Mito vs. fato", caption: "Legenda", slides: [] },
        complianceStatus: "pending",
      })
      .returning();

    const queue = await h.app.inject({
      method: "GET",
      url: `/v1/workspaces/${workspaceId}/review-queue`,
      headers: { cookie },
    });
    const item = queue.json().items.find((i: { id: string }) => i.id === contentItemId);
    expect(item.variants[0]).toMatchObject({ complianceStatus: "pending", compliance: null });

    const approve = await h.app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/variants/${variant?.id}/approve`,
      headers: { cookie },
      payload: { attestation: true },
    });
    expect(approve.statusCode).toBe(409);
  });
});
