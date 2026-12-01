// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: local dev script configured from the shell environment
// Local development without Temporal: generates drafts for every content item in "drafting".
//
//   DATABASE_URL=<owner url> DATABASE_APP_URL=<app url> ANTHROPIC_API_KEY=... node scripts/run-generate.mjs
//   node scripts/run-generate.mjs --fake   # deterministic drafts, no API key, no cost
//
// Build first (pnpm build). Uses the same activity as the worker.

import { createGenerationActivities } from "../apps/worker/dist/activities/generation.js";
import { createDb } from "../packages/db/dist/index.js";
import { AnthropicLlm } from "../packages/generation/dist/index.js";
import { FakeLlm } from "../packages/generation/dist/testing.js";

const env = process.env;
const fake = process.argv.includes("--fake");
if (!fake && !env.ANTHROPIC_API_KEY) {
  console.error("Set ANTHROPIC_API_KEY, or pass --fake for deterministic drafts.");
  process.exit(1);
}

const app = createDb(env.DATABASE_APP_URL);
const owner = createDb(env.DATABASE_URL);
const llm = fake
  ? new FakeLlm()
  : new AnthropicLlm({ apiKey: env.ANTHROPIC_API_KEY, model: env.GENERATION_MODEL });
const activities = createGenerationActivities(app.db, { llm });

const { rows } = await owner.pool.query(
  "select id, workspace_id from content_items where status = 'drafting' order by created_at",
);
for (const r of rows) {
  const input = { workspaceId: r.workspace_id, contentItemId: r.id };
  try {
    console.log(r.id, await activities.generateContent(input));
  } catch (error) {
    console.error(r.id, error.message);
    await activities.markGenerationFailed({ ...input, reason: error.message });
  }
}
await app.close();
await owner.close();
