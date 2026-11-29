/** Formats a Date as YYYY-MM-DD in local time (no timezone shifting). */
export function toDateStr(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function addDays(d: Date, days: number): Date {
  const copy = new Date(d);
  copy.setDate(copy.getDate() + days);
  return copy;
}

/** Inclusive list of YYYY-MM-DD strings from start to end. */
export function dateRange(start: string, end: string): string[] {
  const out: string[] = [];
  let cur = new Date(`${start}T00:00:00`);
  const last = new Date(`${end}T00:00:00`);
  while (cur <= last) {
    out.push(toDateStr(cur));
    cur = addDays(cur, 1);
  }
  return out;
}

export function todayStr(): string {
  return toDateStr(new Date());
}
