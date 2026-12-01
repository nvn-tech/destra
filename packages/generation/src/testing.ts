import type { LlmClient, StructuredRequest } from "./llm.js";
import type { AnglesOutput, CarouselDraft, ReelDraft } from "./schemas.js";
import type { LlmUsage } from "./types.js";

const usage = (): LlmUsage => ({
  model: "fake-model",
  inputTokens: 1200,
  outputTokens: 800,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0.02,
  latencyMs: 5,
});

export function fakeAngles(): AnglesOutput {
  return {
    angles: [1, 2, 3].map((i) => ({
      hook: "statement" as const,
      label: `Versão ${i}`,
      angle: `Ângulo ${i} sobre o tema`,
      personalElement: "Pergunta frequente no consultório",
      outline: ["Gancho", "Ponto 1", "Ponto 2", "Ponto 3", "Ponto 4", "Resumo e CTA"],
    })),
  };
}

export function fakeCarousel(i: number): CarouselDraft {
  return {
    previewLine: `Versão ${i}: você sabe o que a tireoide faz no seu corpo?`,
    caption: `Versão ${i}: você sabe o que a tireoide faz no seu corpo?\n\nEla funciona como um termostato e influencia energia, humor e metabolismo. Quando algo sai do lugar, os sinais podem ser discretos e confundidos com estresse ou cansaço do dia a dia.\n\nNo consultório, uma pergunta frequente é se todo cansaço tem relação com a tireoide. Nem sempre: a avaliação médica ajuda a investigar com calma e a entender o que faz sentido para você.\n\nSalve para consultar depois e compartilhe com quem precisa ler isso.`,
    hashtags: ["#tireoide", "#Endocrinologia", "saúde"],
    slides: [
      { role: "hook", title: "O que a tireoide faz por você", body: "" },
      { role: "point", title: "Um termostato", body: "Ela ajuda a regular energia e metabolismo." },
      { role: "point", title: "Sinais discretos", body: "Cansaço e frio podem ter várias causas." },
      { role: "point", title: "Exames", body: "A avaliação define quais exames fazem sentido." },
      {
        role: "point",
        title: "Sem autodiagnóstico",
        body: "Converse com seu médico antes de concluir.",
      },
      { role: "cta", title: "Resumo", body: "Salve este post para consultar depois." },
    ],
    claims: [
      {
        text: "A tireoide influencia o metabolismo.",
        suggestedSource: "diretriz da sociedade de especialidade",
      },
    ],
  };
}

export function fakeReel(i: number): ReelDraft {
  return {
    previewLine: `Versão ${i}: cansaço todo dia?`,
    caption: `Versão ${i}: cansaço todo dia? Neste vídeo eu explico por que a tireoide é uma das causas possíveis, mas não a única, e quando vale procurar avaliação para investigar com calma.`,
    hashtags: ["#tireoide", "#cansaco", "#endocrinologia"],
    script: [
      { t: "0–3 s", say: "Você acorda cansada todo dia?", onScreen: "Cansaço todo dia?" },
      { t: "3–30 s", say: "A tireoide é uma das causas possíveis.", onScreen: "Várias causas" },
      { t: "30–45 s", say: "Procure avaliação se persistir.", onScreen: "Procure avaliação" },
    ],
    shotList: ["Close no rosto", "Plano médio no consultório"],
    claims: [],
  };
}

/**
 * Deterministic stand-in for Claude. `override` lets a test return a specific
 * draft (for example one that sneaks in a CRM line) or throw for one call.
 */
export class FakeLlm implements LlmClient {
  readonly calls: StructuredRequest<unknown>[] = [];
  private drafts = 0;

  constructor(
    private readonly override?: (
      request: StructuredRequest<unknown>,
      draftIndex: number,
    ) => unknown | Promise<unknown>,
  ) {}

  async structured<T>(request: StructuredRequest<T>): Promise<{ data: T; usage: LlmUsage }> {
    this.calls.push(request as StructuredRequest<unknown>);
    const index = request.step === "draft" ? ++this.drafts : 0;
    const custom = this.override
      ? await this.override(request as StructuredRequest<unknown>, index)
      : undefined;
    if (custom !== undefined) return { data: custom as T, usage: usage() };
    if (request.step === "angles") return { data: fakeAngles() as T, usage: usage() };
    const isReel = request.user.includes("reel script");
    return { data: (isReel ? fakeReel(index) : fakeCarousel(index)) as T, usage: usage() };
  }
}
