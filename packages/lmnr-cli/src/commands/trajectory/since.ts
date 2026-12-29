const UNIT_MS: Record<string, number> = {
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
};

/**
 * `12h`, `7d`, `2w` ago, or a date. Epoch milliseconds; `null` when it is
 * neither.
 */
export const parseSince = (value: string, nowMs: number): number | null => {
  const age = value.trim().match(/^(\d+)([hdw])$/i);
  if (age) {
    return nowMs - Number(age[1]) * UNIT_MS[age[2].toLowerCase()];
  }
  const date = /^\d{4}-\d{2}-\d{2}/.test(value.trim())
    ? Date.parse(value.trim())
    : Number.NaN;
  return Number.isNaN(date) ? null : date;
};
