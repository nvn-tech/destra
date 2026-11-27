import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";
import type { LlmUsage } from "./types.js";

export const DEFAULT_MODEL = "claude-opus-5-5";

export interface SystemBlock {
  text: string;
  /** Put a cache breakpoint after this block (stable layers only). */
  cache?: boolean;
}

export interface StructuredRequest<T> {
  step: "angles" | "draft";
  system: SystemBlock[];
  user: string;
  schema: z.ZodType<T>;
  effort: "low" | "medium" | "high";
  maxTokens?: number;
}

/** The engine's only dependency on a model provider, so tests can pass a fake. */
export interface LlmClient {
  structured<T>(request: StructuredRequest<T>): Promise<{ data: T; usage: LlmUsage }>;
}

/** The model declined or returned something unusable. Retrying the same request won't help. */
export class GenerationRejected extends Error {
  override name = "GenerationRejected";
}

/** USD per million tokens. Approximate; usage_ledger is reconciled with the invoice later. */
const PRICING: Record<string, { input: number; output: number; cacheRead: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
};

export function estimateCostUsd(
  model: string,
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  },
): number {
  const p = PRICING[model] ?? PRICING[DEFAULT_MODEL];
  if (!p) return 0;
  const usd =
    (usage.inputTokens * p.input +
      usage.cacheWriteTokens * p.input * 1.25 +
      usage.cacheReadTokens * p.cacheRead +
      usage.outputTokens * p.output) /
    1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}

/** Claude via the Anthropic SDK, with structured outputs and server-side refusal fallback. */
export class AnthropicLlm implements LlmClient {
  private readonly client: Anthropic;

  constructor(
    options: { apiKey?: string; baseURL?: string; model?: string } = {},
    private readonly model = options.model ?? DEFAULT_MODEL,
  ) {
    this.client = new Anthropic({ apiKey: options.apiKey, baseURL: options.baseURL });
  }

  async structured<T>(request: StructuredRequest<T>): Promise<{ data: T; usage: LlmUsage }> {
    const started = Date.now();
    const response = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: request.maxTokens ?? 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: request.system.map((block) => ({
        type: "text" as const,
        text: block.text,
        ...(block.cache ? { cache_control: { type: "ephemeral" as const } } : {}),
      })),
      messages: [{ role: "user", content: request.user }],
      output_config: {
        effort: request.effort,
        format: betaZodOutputFormat(request.schema),
      },
    });

    if (response.stop_reason === "refusal") {
      throw new GenerationRejected(
        `The model declined the ${request.step} step (${response.stop_details?.category ?? "unknown"})`,
      );
    }
    if (response.stop_reason === "max_tokens") {
      throw new GenerationRejected(`The ${request.step} step ran out of output tokens`);
    }
    if (response.parsed_output == null) {
      throw new GenerationRejected(`The ${request.step} step returned no structured output`);
    }

    const u = response.usage;
    const tokens = {
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
      cacheReadTokens: u.cache_read_input_tokens ?? 0,
      cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
    };
    return {
      data: response.parsed_output as T,
      usage: {
        model: response.model,
        ...tokens,
        costUsd: estimateCostUsd(response.model, tokens),
        latencyMs: Date.now() - started,
      },
    };
  }
}
