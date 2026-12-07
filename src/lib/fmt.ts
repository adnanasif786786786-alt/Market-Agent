/**
 * Number formatting that matches the Python originals, so the wording of every explanation and
 * email is unchanged by the port.
 */

/** Python `f"{v:.<d>f}"`. */
export function fx(v: number, digits = 2): string {
  return v.toFixed(digits);
}

/** Python `f"{v:+.<d>f}"` (always signed). */
export function fsx(v: number, digits = 2): string {
  const s = v.toFixed(digits);
  return s.startsWith('-') ? s : `+${s}`;
}

/** Python `f"{v:g}"` — shortest of fixed/exponential at 6 significant digits. */
export function fg(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  if (Number.isInteger(v) && Math.abs(v) < 1e6) return String(v);
  let s = v.toPrecision(6);
  if (s.includes('e')) {
    const [mant, exp] = s.split('e');
    const e = Number(exp);
    return `${trimZeros(mant)}e${e < 0 ? '-' : '+'}${String(Math.abs(e)).padStart(2, '0')}`;
  }
  s = trimZeros(s);
  return s === '-0' ? '0' : s;
}

function trimZeros(s: string): string {
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

/** Python `f"{v:.<d>%}"`. */
export function fpct(v: number, digits = 0): string {
  return `${(v * 100).toFixed(digits)}%`;
}

export function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/** De-duplicate while preserving order (Python `dict.fromkeys`). */
export function uniq<T>(xs: Iterable<T>): T[] {
  return [...new Set(xs)];
}
