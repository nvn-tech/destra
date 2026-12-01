import {
  auditLog,
  connectedAccounts,
  contentItems,
  type Database,
  posts,
  professionalProfiles,
  withTenant,
  workspaceReferences,
} from "@destra/db";
import { and, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { JobQueue } from "../jobs.js";
import { type Guards, HttpError } from "../plugins/tenant.js";

/** Cost control for the design-partner plan: generations requested per workspace per day. */
export const DAILY_GENERATION_LIMIT = 20;

const workspaceParams = z.object({ workspaceId: z.uuid() });
const createBody = z.object({
  topic: z.string().trim().min(3).max(200),
  format: z.enum(["carousel", "reel"]).default("carousel"),
  notes: z.string().trim().max(1000).optional(),
  personalNote: z.string().trim().max(1000).optional(),
  inspirationPostIds: z.array(z.uuid()).max(3).default([]),
});

export async function generationRoutes(
  app: FastifyInstance,
  db: Database,
  guards: Guards,
  jobs: JobQueue,
) {
  /**
   * Asks the engine for three drafts on a topic. The item starts in "drafting";
   * the worker moves it to review. Drafts are never approved or published here.
   */
  app.post("/v1/workspaces/:workspaceId/generations", async (request, reply) => {
    const { workspaceId } = workspaceParams.parse(request.params);
    const access = await guards.requireWorkspace(request, workspaceId, "editor");
    const body = createBody.parse(request.body);

    const contentItemId = await withTenant(db, access, async (tx) => {
      const [profile] = await tx
        .select({ workspaceId: professionalProfiles.workspaceId })
        .from(professionalProfiles)
        .where(eq(professionalProfiles.workspaceId, workspaceId));
      if (!profile) {
        throw new HttpError(409, "Complete o perfil profissional antes de gerar conteúdo.");
      }

      const since = new Date(Date.now() - 86_400_000);
      const [usage] = await tx
        .select({ n: sql<number>`count(*)::integer` })
        .from(contentItems)
        .where(and(isNotNull(contentItems.brief), gte(contentItems.createdAt, since)));
      if ((usage?.n ?? 0) >= DAILY_GENERATION_LIMIT) {
        throw new HttpError(
          429,
          `Você atingiu o limite de ${DAILY_GENERATION_LIMIT} gerações por dia. Tente de novo amanhã.`,
        );
      }

      // Inspirations must come from the workspace's own account or its references.
      if (body.inspirationPostIds.length) {
        const own = tx
          .select({ id: connectedAccounts.sourceAccountId })
          .from(connectedAccounts)
          .where(isNotNull(connectedAccounts.sourceAccountId));
        const refs = tx
          .select({ id: workspaceReferences.sourceAccountId })
          .from(workspaceReferences);
        const allowed = await tx
          .select({ id: posts.id })
          .from(posts)
          .where(
            and(
              inArray(posts.id, body.inspirationPostIds),
              sql`(${posts.accountId} in (${own}) or ${posts.accountId} in (${refs}))`,
            ),
          );
        if (allowed.length !== new Set(body.inspirationPostIds).size) {
          throw new HttpError(
            422,
            "Use como inspiração apenas posts seus ou das suas referências.",
          );
        }
      }

      const [item] = await tx
        .insert(contentItems)
        .values({
          workspaceId,
          title: body.topic,
          status: "drafting",
          brief: {
            topic: body.topic,
            format: body.format,
            ...(body.notes ? { notes: body.notes } : {}),
            ...(body.personalNote ? { personalNote: body.personalNote } : {}),
          },
          inspirationPostIds: [...new Set(body.inspirationPostIds)],
          createdBy: `user:${access.userId}`,
        })
        .returning({ id: contentItems.id });
      if (!item) throw new Error("Could not create content item");
      await tx.insert(auditLog).values({
        workspaceId,
        actor: access.userId,
        action: "content.generation_requested",
        entity: "content_item",
        entityId: item.id,
        payload: { format: body.format, inspirations: body.inspirationPostIds.length },
      });
      return item.id;
    });

    await jobs.generateContent({ workspaceId, contentItemId });
    return reply.status(202).send({ contentItemId, status: "drafting" });
  });

  /** Recent generation requests that haven't reached review yet (in progress or failed). */
  app.get("/v1/workspaces/:workspaceId/generations", async (request) => {
    const { workspaceId } = workspaceParams.parse(request.params);
    const access = await guards.requireWorkspace(request, workspaceId);
    const since = new Date(Date.now() - 7 * 86_400_000);
    const items = await withTenant(db, access, (tx) =>
      tx
        .select({
          id: contentItems.id,
          title: contentItems.title,
          status: contentItems.status,
          brief: contentItems.brief,
          createdAt: contentItems.createdAt,
          updatedAt: contentItems.updatedAt,
        })
        .from(contentItems)
        .where(
          and(
            isNotNull(contentItems.brief),
            inArray(contentItems.status, ["drafting", "failed"]),
            gte(contentItems.createdAt, since),
          ),
        )
        .orderBy(desc(contentItems.createdAt))
        .limit(20),
    );
    return { items, dailyLimit: DAILY_GENERATION_LIMIT };
  });
}
