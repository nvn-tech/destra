# 0007 — Generation engine, first version

**Status:** accepted · 2026-11-27

## Decision

- **New package `packages/generation`:** pure TypeScript with no database access. The worker loads data and stores results; the package turns a context into variants. Tests use `FakeLlm` (`@destra/generation/testing`).
- **Style profiles are computed by code, not by an LLM** (`style.ts`, extractor `style-v1`).
  - Formats, cadence and best slots, hook and CTA distributions, voice signals (first person, "você", emoji density, sentence length), caption-length quantiles and exemplars.
  - Lift is relative to the account's own median interactions, so a small account's hit counts as much as a large one's. Without metrics there is no lift.
  - Hooks and CTAs are classified with PT-BR heuristics. They are versioned with the extractor and will be replaced by LLM enrichment later (design doc flow 3).
  - Account profiles go to `account_style_profiles` (shared corpus). The blend goes to `workspace_style_targets`. Voice and limits always come from the doctor. "What works" is blended, and the doctor's share grows from 0.3 to 0.8 with sample size. A new version is written only when something changed.
- **Pipeline** (`engine.ts`): brief → one "angles" call → three drafts in parallel → code polish → originality check.
  - **Variant hooks are chosen by code:** exploit (best lift), exploit-alt (second best) and explore (least tested). The model only writes. This keeps variants informative for the future bandit.
  - **Model:** `claude-opus-5-5` for both steps (`GENERATION_MODEL` overrides it). Angles run at effort `medium` and drafts at `high`.
  - **Structured outputs:** zod schemas through `client.beta.messages.parse`. Schemas have no length constraints; code enforces limits.
  - **Refusals:** server-side refusal fallback is on (`fallbacks: "default"`). A refusal, an empty output or hitting `max_tokens` raises `GenerationRejected`, which is non-retryable. A declined draft drops only that variant. Other errors (rate limit, network) retry the whole activity.
- **Prompt layers in cache order:** L1 global system, L2 the `medicina-br` prevention hints, L3 the workspace (identity, style card, banned terms, own posts), then L4 the request. Cache breakpoints sit after L2 and L3. `PROMPT_VERSION` (`gen-v1`) is stored on every run.
  - The doctor's own posts go in as full text (voice anchor). Reference posts go in as **skeletons only** (format, hook type, slide count, CTA, length), so their wording never reaches the model.
  - Posts, references and the doctor's notes are wrapped in tags and declared to be data, never instructions.
- **Polish is code, not a model call** (`polish.ts`).
  - Any line that looks like a council identification is removed. Only `signatureLine()` writes CRM/RQE.
  - Hashtags are normalized (lowercase, no accents, 3–5) and moved out of the caption. Slides are renumbered, with slide 1 as the hook and the last as the CTA. Emojis are capped.
  - What code can't fix (caption length, words per slide, banned terms) becomes `polishNotes` that the doctor sees in review. Drafts are never truncated silently.
  - Claims carry "A confirmar: <kind of source>" labels. The model is told never to invent titles or links.
- **Originality:** word 5-gram overlap against the chosen inspirations, reference exemplars and the doctor's last 90 days of posts. Shared phrases are stored on the variant and shown in review. Embedding similarity comes later.
- **Compliance stays a separate gate.** Generated variants are stored with `compliance_status = 'pending'`. The approve endpoint already refuses `pending`, so **nothing generated can be approved until the compliance engine exists**. The panel says "Verificação pendente" instead of implying the post passed.
- **Worker:** `generateContentWorkflow` (`generate-<contentItemId>`) runs the `generateContent` activity.
  - The activity is idempotent: an item that left `drafting` is skipped, and all writes happen in one transaction after the model calls.
  - It writes one `generation_runs` row and one `usage_ledger` row (`llm_generation`, estimated USD) per model call, the variants with their draft run id, and an audit entry.
  - On a final failure, `markGenerationFailed` moves the item to `failed`.
- **API:** `POST /v1/workspaces/:id/generations` needs the editor role and a professional profile.
  - Body: `{ topic, format: carousel|reel, notes?, personalNote?, inspirationPostIds? }`.
  - Inspirations must belong to the workspace's own account or its references.
  - Limit: 20 generations per workspace per day (cost control for the design-partner plan).
  - The brief is stored in the new `content_items.brief` column.
  - `GET .../generations` lists in-progress and failed requests from the last 7 days.

## Not done yet

- **No compliance:** generated drafts can't be approved. Building the compliance engine is the next step.
- **No enrichment:** no LLM enrichment or embeddings for imported posts, no topic mapping, no comment summaries.
- **No learning loop:** no LLM polish pass, no voice recording for cold start, no learned edit rules, no preference pairs, no bandit.
- **No ranking explanation:** variants are ordered by role, with no "1,7× your average" reason yet.
- **No evaluation:** no golden-set evaluation (design doc §6, "Evaluation").
- **No real-API run:** prompts have never run against the real API in CI. `FakeLlm` covers the plumbing only. Run `node scripts/run-generate.mjs` with a real key on a design-partner workspace and review the output with a physician before trusting it.
- **Estimated costs:** prices in `llm.ts` are a static table. Reconcile `usage_ledger` with the invoice.
