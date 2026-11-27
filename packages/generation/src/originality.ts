import { fold } from "./style.js";

const N = 5;

function tokens(text: string): string[] {
  return fold(text)
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function ngrams(words: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (let i = 0; i + N <= words.length; i++) {
    const gram = words.slice(i, i + N).join(" ");
    if (!out.has(gram)) out.set(gram, i);
  }
  return out;
}

/**
 * Word 5-gram overlap between a draft and texts it must not copy (inspirations,
 * the doctor's recent posts). Returns 1 for fully original, 0 for a copy, plus
 * the shared phrases so a reviewer can see them. Embedding similarity comes later.
 */
export function originality(
  draft: string,
  against: { id: string; text: string }[],
  threshold = 0.15,
): { score: number; flags: { againstId: string; overlap: number; phrases: string[] }[] } {
  const draftGrams = ngrams(tokens(draft));
  if (draftGrams.size === 0) return { score: 1, flags: [] };
  let worst = 0;
  const flags: { againstId: string; overlap: number; phrases: string[] }[] = [];
  for (const other of against) {
    const otherGrams = ngrams(tokens(other.text));
    const shared = [...draftGrams.keys()].filter((g) => otherGrams.has(g));
    const overlap = shared.length / draftGrams.size;
    worst = Math.max(worst, overlap);
    if (overlap >= threshold) {
      flags.push({
        againstId: other.id,
        overlap: Math.round(overlap * 100) / 100,
        phrases: mergePhrases(shared, draftGrams).slice(0, 3),
      });
    }
  }
  return { score: Math.round((1 - worst) * 100) / 100, flags };
}

/** Joins consecutive shared 5-grams back into readable phrases. */
function mergePhrases(shared: string[], positions: Map<string, number>): string[] {
  const sorted = shared.map((g) => ({ g, at: positions.get(g) ?? 0 })).sort((a, b) => a.at - b.at);
  const phrases: string[] = [];
  let current: string[] = [];
  let last = -2;
  for (const { g, at } of sorted) {
    const words = g.split(" ");
    if (at === last + 1 && current.length) current.push(words[words.length - 1] ?? "");
    else {
      if (current.length) phrases.push(current.join(" "));
      current = words;
    }
    last = at;
  }
  if (current.length) phrases.push(current.join(" "));
  return phrases.sort((a, b) => b.length - a.length);
}
