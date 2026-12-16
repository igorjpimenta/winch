export interface FuzzyResult {
  score: number;
  indices: number[];
}

export function fuzzyMatch(query: string, target: string): FuzzyResult | null {
  const q = String(query ?? "").trim().toLowerCase();
  const text = String(target ?? "");
  const lower = text.toLowerCase();
  if (!q) return { score: 0, indices: [] };
  const indices: number[] = [];
  let score = 0;
  let ti = 0;
  let prev = -2;
  for (let qi = 0; qi < q.length; qi++) {
    const ch = q[qi];
    if (ch === " ") continue;
    let found = -1;
    for (let i = ti; i < lower.length; i++) {
      if (lower[i] === ch) {
        found = i;
        break;
      }
    }
    if (found < 0) return null;
    indices.push(found);
    let bonus = 1;
    if (found === 0) bonus += 8;
    else if (/[\s/_:.-]/.test(text[found - 1])) bonus += 5;
    if (found === prev + 1) {
      bonus += 4;
      if (qi === 0) bonus += 2;
    } else {
      bonus -= Math.min(4, found - prev - 1) * 0.25;
    }
    if (text[found] && text[found] === text[found].toUpperCase() && /[a-z]/i.test(text[found])) bonus += 1.5;
    score += bonus;
    prev = found;
    ti = found + 1;
  }
  if (lower === q) score += 20;
  else if (lower.startsWith(q)) score += 10;
  return { score, indices };
}

export function fuzzyScore(query: string, target: string): number | null {
  const res = fuzzyMatch(query, target);
  return res ? res.score : null;
}

export function fuzzyFilter<T>(query: string, items: T[], toText: (item: T) => string | string[] = defaultText): Array<{ item: T; score: number; indices: number[] }> {
  if (!String(query ?? "").trim()) return items.map((item) => ({ item, score: 0, indices: [] }));
  const results: Array<{ item: T; score: number; indices: number[] }> = [];
  for (const item of items) {
    const fields = toText(item);
    const candidates = Array.isArray(fields) ? fields : [fields];
    let best: FuzzyResult | null = null;
    for (const candidate of candidates) {
      const res = fuzzyMatch(query, candidate);
      if (res && (!best || res.score > best.score)) best = res;
    }
    if (best) results.push({ item, score: best.score, indices: best.indices });
  }
  results.sort((a, b) => b.score - a.score);
  return results;
}

function defaultText(item: any): string {
  return String(item ?? "");
}
