import { z } from "zod";
import { HOOK_TYPES } from "./types.js";

/*
 * Output schemas for structured outputs. Kept to plain objects, strings and
 * enums (no length constraints): limits are enforced by code in polish.ts.
 * Nothing here has a field for the CRM/RQE identification; code adds it.
 */

export const anglesSchema = z.object({
  angles: z.array(
    z.object({
      hook: z.enum(HOOK_TYPES),
      label: z.string().describe("Nome curto da abordagem, em português, ex.: 'Mito vs. fato'"),
      angle: z.string().describe("A ideia central desta versão em uma frase"),
      personalElement: z
        .string()
        .describe("O elemento pessoal da médica usado nesta versão (opinião, pergunta frequente)"),
      outline: z.array(z.string()).describe("Roteiro: uma linha por slide ou trecho do vídeo"),
    }),
  ),
});
export type AnglesOutput = z.infer<typeof anglesSchema>;

const claims = z
  .array(
    z.object({
      text: z.string().describe("Afirmação factual de saúde feita no post"),
      suggestedSource: z
        .string()
        .describe(
          "Tipo de fonte que a médica deve confirmar (ex.: 'diretriz da sociedade de especialidade'). Nunca invente título, autor ou link.",
        ),
    }),
  )
  .describe("Toda afirmação factual de saúde, para a médica conferir a referência");

export const carouselDraftSchema = z.object({
  previewLine: z.string().describe("Primeira linha da legenda; precisa prender sozinha"),
  caption: z.string().describe("Legenda completa, sem hashtags e sem assinatura/CRM"),
  hashtags: z.array(z.string()),
  slides: z.array(
    z.object({
      role: z.enum(["hook", "point", "cta"]),
      title: z.string(),
      body: z.string(),
    }),
  ),
  claims,
});
export type CarouselDraft = z.infer<typeof carouselDraftSchema>;

export const reelDraftSchema = z.object({
  previewLine: z.string().describe("Primeira linha da legenda; precisa prender sozinha"),
  caption: z.string().describe("Legenda completa, sem hashtags e sem assinatura/CRM"),
  hashtags: z.array(z.string()),
  script: z.array(
    z.object({
      t: z.string().describe("Faixa de tempo, ex.: '0–3 s'"),
      say: z.string(),
      onScreen: z.string(),
    }),
  ),
  shotList: z.array(z.string()),
  claims,
});
export type ReelDraft = z.infer<typeof reelDraftSchema>;
