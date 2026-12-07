/**
 * Guardrails for optional AI-generated prose.
 *
 * AI text may explain, never compute. `check` rejects text that introduces numbers absent from the
 * facts supplied, or that uses certainty language. Callers fall back to deterministic template text
 * on rejection.
 */

const NUM = /(?<![A-Za-z])[-+]?\d+(?:[.,]\d+)*%?/g;

export const CERTAINTY = [
  'guarantee',
  'guaranteed',
  'certain to',
  'will definitely',
  "can't lose",
  'cannot lose',
  'risk-free',
  'sure thing',
  '100% sure',
  'will surely',
  'no risk',
];

function norm(token: string): string {
  const t = token.replace(/,/g, '').replace(/%+$/, '').replace(/^\++/, '');
  const f = Number(t);
  if (!Number.isFinite(f) || t === '') return t;
  // Python's "%.6g"
  let s = f.toPrecision(6);
  if (s.includes('e')) {
    const [mant, exp] = s.split('e');
    s = `${Number(mant)}e${exp}`;
  } else if (s.includes('.')) {
    s = s.replace(/0+$/, '').replace(/\.$/, '');
  }
  return s;
}

export function numbersIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of String(text ?? '').matchAll(NUM)) out.add(norm(m[0]));
  return out;
}

export function check(aiText: string, factsText: string): [boolean, string] {
  if (!aiText || !aiText.trim()) return [false, 'empty'];
  const low = aiText.toLowerCase();
  for (const w of CERTAINTY) if (low.includes(w)) return [false, `certainty language: '${w}'`];
  const allowed = numbersIn(factsText);
  for (const o of ['1', '2', '3', '4', '5']) allowed.add(o); // list ordinals
  const extra = [...numbersIn(aiText)].filter((x) => !allowed.has(x)).sort();
  if (extra.length) return [false, `numbers not present in facts: ${JSON.stringify(extra.slice(0, 5))}`];
  return [true, 'ok'];
}
