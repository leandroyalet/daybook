import type { Interval, Point } from "./burnup.ts";
import { fromISODate } from "./dates.ts";

/** How many values a line is drawn from while it moves to a new shape. */
export const SAMPLES = 240;

/** The least space between two dates under the axis, beyond their own width. */
export const LABEL_GAP = 8;

/** Whole days from `a` to `b`, counted in UTC so a daylight saving change never shortens a day. */
export function daysFrom(a: string, b: string): number {
  const utc = (iso: string) => {
    const [y, m, d] = iso.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((utc(b) - utc(a)) / 86_400_000);
}

/**
 * Both lines as values at `count` evenly spaced moments from the first point's day to the
 * last one's. Two lines of any length then have the same number of values, so one can be
 * blended into the other. The scope holds its value until the next point, as its steps do;
 * the completed line runs straight from point to point.
 */
export function sampleLines(points: Point[], count = SAMPLES): { scope: number[]; completed: number[] } {
  const first = points[0].day;
  const at = points.map((p) => daysFrom(first, p.day));
  const span = at[at.length - 1];
  const scope: number[] = [];
  const completed: number[] = [];
  let i = 0;
  for (let j = 0; j < count; j++) {
    const day = count === 1 ? 0 : (j / (count - 1)) * span;
    while (i < at.length - 1 && at[i + 1] <= day) i++;
    const here = points[i];
    const next = points[i + 1];
    scope.push(here.scope);
    completed.push(next ? here.completed + ((next.completed - here.completed) * (day - at[i])) / (at[i + 1] - at[i]) : here.completed);
  }
  return { scope, completed };
}

/** Fast at first and settling gently, with no overshoot. */
export const easeOut = (t: number) => 1 - (1 - t) ** 3;

export const mix = (from: number, to: number, t: number) => from + (to - from) * t;

export const mixAll = (from: number[], to: number[], t: number) => from.map((v, i) => mix(v, to[i], t));

/** The index of the position nearest to `x`; the earlier one on a tie. */
export function nearest(xs: number[], x: number): number {
  let best = 0;
  for (let i = 1; i < xs.length; i++) if (Math.abs(xs[i] - x) < Math.abs(xs[best] - x)) best = i;
  return best;
}

/**
 * Which points get a date under the axis: at most `max`, evenly spread through the points,
 * always the first, and never two closer than `width` and a gap. `end` is where the axis's
 * own last date sits when the axis runs on past the points; a point too near it goes without.
 */
export function pickLabels(xs: number[], width: number, max = 6, end?: number): number[] {
  const room = width + LABEL_GAP;
  const last = xs.length - 1;
  for (let step = Math.max(1, Math.ceil(last / (max - 1))); step <= Math.max(1, last); step++) {
    const picked: number[] = [];
    for (let i = 0; i <= last; i += step) picked.push(i);
    if (picked.every((p, k) => k === 0 || xs[p] - xs[picked[k - 1]] >= room)) {
      return end === undefined ? picked : picked.filter((p, k) => k === 0 || end - xs[p] >= room);
    }
  }
  return [0];
}

/** A date under the axis: "17 Dec" for a day or a week, "Dec" for a month; with the year when it is not `today`'s. */
export function axisLabel(iso: string, interval: Interval, today: string, locale?: string): string {
  const date = fromISODate(iso);
  const month = date.toLocaleDateString(locale, { month: "short" });
  const year = iso.slice(0, 4) === today.slice(0, 4) ? "" : ` ${iso.slice(0, 4)}`;
  return interval === "month" ? `${month}${year}` : `${date.getDate()} ${month}${year}`;
}
