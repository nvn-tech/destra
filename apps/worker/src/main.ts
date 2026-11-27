import { createDb, createVault, parseVaultKey } from "@destra/db";
import { AnthropicLlm } from "@destra/generation";
import { LocalMediaStore, type MediaStore, S3MediaStore } from "@destra/media";
import { GraphClient } from "@destra/meta";
import { NativeConnection } from "@temporalio/worker";
import { loadWorkerEnv } from "./env.js";
import { createWorker } from "./worker.js";

const env = loadWorkerEnv();
const handle = createDb(env.DATABASE_APP_URL);
const meta =
  env.META_APP_ID && env.META_APP_SECRET && env.TOKEN_ENCRYPTION_KEY
    ? {
        graph: new GraphClient({
          appId: env.META_APP_ID,
          appSecret: env.META_APP_SECRET,
          graphVersion: env.META_GRAPH_VERSION,
          graphUrl: env.META_GRAPH_URL,
          dialogUrl: "https://www.facebook.com",
          redirectUri: "",
        }),
        vault: createVault([parseVaultKey(env.TOKEN_ENCRYPTION_KEY)]),
      }
    : null;
if (!meta) console.warn("Meta integration not configured: Instagram activities will fail fast.");

const store: MediaStore | null = env.MEDIA_S3_BUCKET
  ? new S3MediaStore(env.MEDIA_S3_BUCKET, {
      region: env.MEDIA_S3_REGION,
      endpoint: env.MEDIA_S3_ENDPOINT,
    })
  : env.MEDIA_LOCAL_DIR && env.MEDIA_PUBLIC_BASE_URL && env.MEDIA_SIGNING_SECRET
    ? new LocalMediaStore(env.MEDIA_LOCAL_DIR, env.MEDIA_PUBLIC_BASE_URL, env.MEDIA_SIGNING_SECRET)
    : null;
if (!store) console.warn("Media storage not configured: publishing will fail fast.");
const publishing = meta && store ? { ...meta, store } : null;
const generation = env.ANTHROPIC_API_KEY
  ? { llm: new AnthropicLlm({ apiKey: env.ANTHROPIC_API_KEY, model: env.GENERATION_MODEL }) }
  : null;
if (!generation) console.warn("ANTHROPIC_API_KEY not set: content generation will fail fast.");
const connection = await NativeConnection.connect({ address: env.TEMPORAL_ADDRESS });
const worker = await createWorker({
  connection,
  namespace: env.TEMPORAL_NAMESPACE,
  taskQueue: env.TEMPORAL_TASK_QUEUE,
  db: handle.db,
  meta,
  publishing,
  generation,
});

try {
  await worker.run();
} finally {
  await connection.close();
  await handle.close();
}
