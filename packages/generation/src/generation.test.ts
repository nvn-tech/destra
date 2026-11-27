import { describe, expect, it } from "vitest";
import { generateVariants } from "./engine.js";
import { GenerationRejected } from "./llm.js";
import { originality } from "./originality.js";
import { polishDraft } from "./polish.js";
import {
  blendStyleTarget,
  classifyCta,
  classifyHook,
  computeStyleProfile,
  pickVariantHooks,
  skeletonOf,
} from "./style.js";
import { hardLimits, renderStyleCard } from "./style-card.js";
import { FakeLlm, fakeCarousel } from "./testing.js";
import type { GenerationContext, StylePost } from "./types.js";

const NOW = new Date("2026-11-20T12:00:00Z");

function post(
  i: number,
  caption: string,
  interactions: number | null,
  format = "carousel",
): StylePost {
  return {
    id: `p${i}`,
    format,
    caption,
    hashtags: ["#tireoide", "#endocrinologia", "#saude"],
    // Tuesdays and Thursdays at 22:00 UTC = 19h in São Paulo.
    publishedAt: new Date(NOW.getTime() - i * 3.5 * 86_400_000),
    mediaCount: format === "carousel" ? 7 : 1,
    interactions,
  };
}

const OWN: StylePost[] = [
  post(1, "5 mitos sobre a tireoide\n\nEu vejo isso todo dia. Salve para consultar depois.", 300),
  post(2, "Mito ou verdade: café faz mal?\n\nVocê já ouviu isso. Salve este post.", 280),
  post(3, "Você sabia que o sono afeta seus hormônios?\n\nComente aqui.", 100),
  post(4, "Hoje quero falar de vitamina D.\n\nEu explico.", 90),
  post(5, "Você dorme bem?\n\nMe conta nos comentários.", 110),
  post(6, "Mitos sobre a menopausa\n\nSalve para depois 🌿", 260),
];

describe("style extraction", () => {
  it("classifies hooks and calls to action", () => {
    expect(classifyHook("5 mitos sobre a tireoide")).toBe("myth_vs_fact");
    expect(classifyHook("3 sinais de que algo mudou")).toBe("list");
    expect(classifyHook("1 em cada 10 mulheres tem isso")).toBe("stat");
    expect(classifyHook("Você dorme bem?")).toBe("question");
    expect(classifyHook("Uma paciente me perguntou ontem")).toBe("story");
    expect(classifyCta("... Salve para consultar depois.")).toBe("save_post");
    expect(classifyCta("Me conta nos comentários.")).toBe("comment");
    expect(classifyCta("Obrigada.")).toBe("none");
  });

  it("computes lift against the account's own median, not raw numbers", () => {
    const profile = computeStyleProfile(OWN, { now: NOW });
    expect(profile).not.toBeNull();
    if (!profile) return;
    expect(profile.meta.sampleSize).toBe(6);
    expect(profile.hooks.topPerforming[0]).toBe("myth_vs_fact");
    expect(profile.hooks.stats.myth_vs_fact?.lift).toBeGreaterThan(1.5);
    expect(profile.hooks.stats.question?.lift).toBeLessThan(1);
    expect(profile.exemplars[0]).toBe("p1");
    expect(profile.voice.firstPersonSingular).toBeGreaterThan(0.3);
    expect(profile.structure.slidesP50).toBe(7);
    expect(profile.cadence.bestSlots.length).toBeGreaterThan(0);
  });

  it("ignores posts without captions and returns null when there is nothing to learn from", () => {
    expect(computeStyleProfile([post(1, "  ", 10)], { now: NOW })).toBeNull();
  });

  it("does not claim lift without metrics", () => {
    const profile = computeStyleProfile(
      OWN.map((p) => ({ ...p, interactions: null })),
      { now: NOW },
    );
    expect(profile?.hooks.topPerforming).toEqual([]);
    expect(profile?.hooks.stats.myth_vs_fact?.lift).toBeNull();
  });

  it("blends own and reference profiles, with own weight growing with the sample", () => {
    const own = computeStyleProfile(OWN, { now: NOW });
    const ref = computeStyleProfile(
      [post(1, "Você sabia?", 500), post(2, "Pergunta: dorme bem?", 520), post(3, "Hoje", 100)],
      { now: NOW },
    );
    if (!own || !ref) throw new Error("profiles");
    const blended = blendStyleTarget(own, [{ accountId: "ref-1", profile: ref, weight: 1 }]);
    expect(blended?.ownWeight).toBeGreaterThan(0.3);
    expect(blended?.ownWeight).toBeLessThanOrEqual(0.8);
    expect(blended?.referenceMix["ref-1"]).toBeCloseTo(1 - (blended?.ownWeight ?? 0));
    // Voice always comes from the doctor.
    expect(blended?.profile.voice).toEqual(own.voice);
    expect(blendStyleTarget(null, [])).toBeNull();
  });

  it("reduces a reference post to a skeleton without its words", () => {
    const skeleton = skeletonOf(OWN[0] as StylePost);
    expect(JSON.stringify(skeleton)).not.toContain("tireoide");
    expect(skeleton).toMatchObject({ hook: "myth_vs_fact", slides: 7, cta: "save_post" });
  });

  it("picks exploit, exploit-alt and an under-tested explore hook", () => {
    const hooks = pickVariantHooks(computeStyleProfile(OWN, { now: NOW }));
    expect(hooks.map((h) => h.role)).toEqual(["exploit", "exploit_alt", "explore"]);
    expect(hooks[0]?.hook).toBe("myth_vs_fact");
    expect(new Set(hooks.map((h) => h.hook)).size).toBe(3);
    // Cold start still gives three different hooks.
    expect(new Set(pickVariantHooks(null).map((h) => h.hook)).size).toBe(3);
  });

  it("renders a PT-BR style card with numeric hard limits", () => {
    const style = computeStyleProfile(OWN, { now: NOW });
    const card = renderStyleCard(
      { fullName: "Dra. Ana Souza", specialties: [] },
      style,
      hardLimits(style),
    );
    expect(card).toContain("VOZ DE DRA. ANA SOUZA");
    expect(card).toContain("mito vs. fato");
    expect(card).toMatch(/Legenda de \d+ a \d+ caracteres/);
    expect(card).toContain("3 a 5 hashtags");
  });
});

describe("polish", () => {
  const base = {
    format: "carousel" as const,
    hook: "myth_vs_fact" as const,
    label: "Mito vs. fato",
    angle: "a",
    limits: hardLimits(null),
    bannedTerms: ["pacientes"],
    strategyTags: ["hook:myth_vs_fact"],
  };

  it("removes any identification the model wrote; only signatureLine() may add it", () => {
    const draft = fakeCarousel(1);
    draft.caption += "\n\nDra. Ana Souza | CRM-SP 123456 | RQE 7890";
    draft.slides.push({ role: "cta", title: "Dra. Ana", body: "CRM 123456" });
    const body = polishDraft({ ...base, draft });
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/CRM|RQE/);
    expect(body.polishNotes.join(" ")).toContain("identificação profissional");
  });

  it("normalizes hashtags, moves inline ones out of the caption and caps the count", () => {
    const draft = fakeCarousel(1);
    draft.caption += " #Saúde #Hormônios #extra1 #extra2";
    const body = polishDraft({ ...base, draft });
    expect(body.caption).not.toContain("#");
    expect(body.hashtags.length).toBe(5);
    for (const tag of body.hashtags) expect(tag).toMatch(/^#[a-z0-9_]+$/);
    expect(body.hashtags).toContain("#saude");
  });

  it("numbers slides, keeps slide 1 as the hook and the last as the CTA", () => {
    const body = polishDraft({ ...base, draft: fakeCarousel(1) });
    expect(body.slides?.map((s) => s.n)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(body.slides?.[0]?.role).toBe("hook");
    expect(body.slides?.at(-1)?.role).toBe("cta");
  });

  it("notes problems instead of silently truncating", () => {
    const draft = fakeCarousel(1);
    draft.caption = "Curta demais. Fale com seus pacientes.";
    draft.previewLine = "Curta demais.";
    const body = polishDraft({ ...base, draft });
    expect(body.caption).toBe("Curta demais. Fale com seus pacientes.");
    const notes = body.polishNotes.join(" ");
    expect(notes).toContain("caracteres");
    expect(notes).toContain("pacientes");
  });

  it("keeps citations as labels to confirm, never as links", () => {
    const body = polishDraft({ ...base, draft: fakeCarousel(1) });
    expect(body.claims[0]?.citation).toEqual({
      label: "A confirmar: diretriz da sociedade de especialidade",
    });
  });
});

describe("originality", () => {
  it("flags shared phrases and scores a copy near zero", () => {
    const source =
      "A tireoide funciona como um termostato do corpo e regula a energia do dia a dia";
    const copy = originality(source, [{ id: "ref", text: source }]);
    expect(copy.score).toBe(0);
    expect(copy.flags[0]?.phrases[0]).toContain("funciona como um termostato");
    const original = originality("Hoje quero falar sobre sono e hormônios de um jeito novo", [
      { id: "ref", text: source },
    ]);
    expect(original.score).toBe(1);
    expect(original.flags).toEqual([]);
  });
});

function context(overrides: Partial<GenerationContext> = {}): GenerationContext {
  return {
    brief: {
      topic: "Tireoide e cansaço",
      format: "carousel",
      personalNote: "Muita gente me pergunta isso",
    },
    identity: { fullName: "Dra. Ana Souza", specialties: ["Endocrinologia"] },
    style: computeStyleProfile(OWN, { now: NOW }),
    ownExamples: [{ id: "p1", caption: OWN[0]?.caption ?? "" }],
    skeletons: [{ postId: "r1", skeleton: skeletonOf(OWN[1] as StylePost) }],
    avoidTexts: [],
    bannedTerms: [],
    ...overrides,
  };
}

describe("generateVariants", () => {
  it("plans angles once, writes three drafts and assigns hooks by code", async () => {
    const llm = new FakeLlm();
    const result = await generateVariants(context(), llm);
    expect(llm.calls.map((c) => c.step)).toEqual(["angles", "draft", "draft", "draft"]);
    expect(result.variants).toHaveLength(3);
    expect(result.variants.map((v) => v.role)).toEqual(["exploit", "exploit_alt", "explore"]);
    // The fake model said "statement" for every angle; code overrides it.
    expect(result.variants[0]?.hook).toBe("myth_vs_fact");
    expect(result.variants[0]?.body.strategyTags).toContain("hook:myth_vs_fact");
    expect(result.steps).toHaveLength(4);
    expect(result.promptVersion).toBe("gen-v1");
  });

  it("puts stable layers first with cache breakpoints, and treats references as data", async () => {
    const llm = new FakeLlm();
    await generateVariants(context(), llm);
    const [angles] = llm.calls;
    expect(angles?.system.map((b) => Boolean(b.cache))).toEqual([false, true, true]);
    expect(angles?.system[2]?.text).toContain("<exemplo_proprio>");
    expect(angles?.user).toContain("<estrutura_referencia>");
    // Reference wording never reaches the prompt: only its skeleton.
    expect(angles?.user).not.toContain("café faz mal");
    // The first three blocks are identical across calls, so the cache can hit.
    expect(llm.calls[1]?.system).toEqual(angles?.system);
  });

  it("writes reel scripts", async () => {
    const result = await generateVariants(
      context({ brief: { topic: "Cansaço", format: "reel" } }),
      new FakeLlm(),
    );
    expect(result.variants[0]?.body.script?.length).toBeGreaterThan(0);
    expect(result.variants[0]?.body.slides).toBeUndefined();
  });

  it("keeps the other variants when one draft is declined", async () => {
    const llm = new FakeLlm((req, i) => {
      if (req.step === "draft" && i === 2) throw new GenerationRejected("declined");
      return undefined;
    });
    const result = await generateVariants(context(), llm);
    expect(result.variants).toHaveLength(2);
  });

  it("rethrows transient errors so the activity retries", async () => {
    const llm = new FakeLlm((req) => {
      if (req.step === "draft") throw new Error("overloaded");
      return undefined;
    });
    await expect(generateVariants(context(), llm)).rejects.toThrow("overloaded");
  });

  it("flags drafts that copy text the doctor must not reuse", async () => {
    const copied = fakeCarousel(1).caption;
    const result = await generateVariants(
      context({ avoidTexts: [{ id: "inspiration-1", text: copied }] }),
      new FakeLlm(),
    );
    const first = result.variants[0];
    expect(first?.originalityScore).toBeLessThan(0.5);
    expect(first?.originalityFlags[0]?.againstId).toBe("inspiration-1");
    expect(first?.body.polishNotes.join(" ")).toContain("parecidos");
  });
});
