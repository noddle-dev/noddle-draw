/**
 * features/editor/fuzzy — the command palette's matcher. Pure, no DOM.
 *
 * Each whitespace-separated query token must match the label (subsequence,
 * preferring word starts and runs) or, at a discount, the keywords. Returns a
 * score (higher = better) and the label indices to highlight.
 */

export interface FuzzyHit {
  score: number;
  /** Indices into the label that matched (for <mark> highlighting). */
  hits: number[];
}

const isBoundary = (text: string, i: number): boolean => {
  if (i === 0) return true;
  const prev = text[i - 1];
  const cur = text[i];
  return /[\s\-_/.·:()[\]]/.test(prev) || (prev === prev.toLowerCase() && cur !== cur.toLowerCase());
};

/** Subsequence positions of `q` in `t` (lowercased), preferring word starts. */
function subsequence(q: string, t: string, raw: string): number[] | null {
  const out: number[] = [];
  let from = 0;
  for (let qi = 0; qi < q.length; qi++) {
    const ch = q[qi];
    let at = -1;
    // Prefer a boundary occurrence, but only if the rest still fits after it.
    for (let i = t.indexOf(ch, from); i !== -1; i = t.indexOf(ch, i + 1)) {
      if (isBoundary(raw, i) && fits(q, qi + 1, t, i + 1)) { at = i; break; }
      if (out.length && i === out[out.length - 1] + 1) { at = i; break; } // keep a run going
    }
    if (at === -1) at = t.indexOf(ch, from);
    if (at === -1) return null;
    out.push(at);
    from = at + 1;
  }
  return out;
}

function fits(q: string, qi: number, t: string, from: number): boolean {
  for (; qi < q.length; qi++) {
    const at = t.indexOf(q[qi], from);
    if (at === -1) return false;
    from = at + 1;
  }
  return true;
}

function scoreToken(token: string, label: string): FuzzyHit | null {
  const t = label.toLowerCase();
  const sub = t.indexOf(token);
  if (sub !== -1) {
    // contiguous substring: best case, extra for starting a word / the label
    const hits = Array.from({ length: token.length }, (_, i) => sub + i);
    const score = 40 + token.length * 6 + (sub === 0 ? 30 : isBoundary(label, sub) ? 18 : 0);
    return { score, hits };
  }
  const hits = subsequence(token, t, label);
  if (!hits) return null;
  // A scattered subsequence is noise ("fraud" ⊂ "Fargate cluster dashboard"):
  // every hit must start a word or continue a run.
  for (let i = 1; i < hits.length; i++) {
    if (hits[i] !== hits[i - 1] + 1 && !isBoundary(label, hits[i])) return null;
  }
  let score = token.length * 4;
  for (let i = 0; i < hits.length; i++) {
    if (isBoundary(label, hits[i])) score += 7;
    if (i > 0 && hits[i] === hits[i - 1] + 1) score += 4;
    if (i > 0) score -= Math.min(6, (hits[i] - hits[i - 1] - 1) * 0.6);
  }
  if (hits[0] === 0) score += 6;
  return { score, hits };
}

/**
 * Score `label` (+ optional `keywords`) against `query`. null = no match.
 * An empty query matches everything with score 0.
 */
export function fuzzyMatch(query: string, label: string, keywords = ""): FuzzyHit | null {
  const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return { score: 0, hits: [] };
  let score = 0;
  const hits = new Set<number>();
  for (const tok of tokens) {
    const onLabel = scoreToken(tok, label);
    // keywords only count as a real substring (or word-start initials), never a loose scatter
    const onKeys = keywords ? scoreToken(tok, keywords) : null;
    if (onLabel && (!onKeys || onLabel.score >= onKeys.score * 0.6)) {
      score += onLabel.score;
      onLabel.hits.forEach((h) => hits.add(h));
    } else if (onKeys) {
      score += onKeys.score * 0.6;
    } else {
      return null;
    }
  }
  // Shorter labels win ties ("Undo" over "Undo all AI edits").
  score -= label.length * 0.08;
  return { score, hits: [...hits].sort((a, b) => a - b) };
}

/** Split `label` into plain / highlighted runs for rendering. */
export function highlightRuns(label: string, hits: number[]): { text: string; on: boolean }[] {
  if (!hits.length) return [{ text: label, on: false }];
  const set = new Set(hits);
  const runs: { text: string; on: boolean }[] = [];
  for (let i = 0; i < label.length; i++) {
    const on = set.has(i);
    const last = runs[runs.length - 1];
    if (last && last.on === on) last.text += label[i];
    else runs.push({ text: label[i], on });
  }
  return runs;
}
