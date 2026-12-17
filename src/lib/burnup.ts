import type { Task } from "../api.ts";
import { addDays, fromISODate, toISODate } from "./dates.ts";

export type Period = "week" | "7d" | "30d" | "quarter" | "all";
export type Source = "all" | "ticket" | "none";
export type Interval = "day" | "week" | "month";

export const PERIODS: [Period, string][] = [
  ["week", "This week"],
  ["7d", "Last 7 days"],
  ["30d", "Last 30 days"],
  ["quarter", "This quarter"],
  ["all", "All time"],
];
export const SOURCES: [Source, string][] = [
  ["all", "All"],
  ["ticket", "With a ticket"],
  ["none", "Without a ticket"],
];

/** One interval of the chart: the counts at the end of `day`. */
export interface Point {
  day: string;
  scope: number;
  completed: number;
}

export interface Burnup {
  interval: Interval;
  /** Oldest first; the last one is always `today`. Empty when the scope has no task. */
  points: Point[];
}

export type Projection =
  | {
      kind: "estimate";
      day: string;
      axisEnd: string;
      /** completed count where the dashed line meets axisEnd */
      endValue: number;
    }
  | { kind: "none" } // nothing completed in the last 14 days
  | { kind: "done" }; // every task is completed

/** Timestamps are UTC; a task counts from the day it was on the user's own calendar. */
const localDay = (timestamp: string) => toISODate(new Date(timestamp));

/** Whole days from `a` to `b`, counted in UTC so a daylight saving change never shortens a day. */
function daysBetween(a: string, b: string): number {
  const utc = (iso: string) => {
    const [y, m, d] = iso.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return (utc(b) - utc(a)) / 86_400_000;
}

/** Days since the Monday on or before `iso`: Monday is the first day of the week. */
const sinceMonday = (iso: string) => (fromISODate(iso).getDay() + 6) % 7;

/** How many of the sorted days are on or before `day`. */
function countUpTo(sorted: string[], day: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= day) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The tasks a source keeps: all, those with at least one Linear ticket, or those with none. */
export function bySource(tasks: Task[], source: Source): Task[] {
  if (source === "ticket") return tasks.filter((t) => t.tickets.length > 0);
  if (source === "none") return tasks.filter((t) => t.tickets.length === 0);
  return tasks;
}

function rangeStart(tasks: Task[], today: string, period: Period, goalCreated?: string): string {
  switch (period) {
    case "week":
      return addDays(today, -sinceMonday(today));
    case "7d":
      return addDays(today, -6);
    case "30d":
      return addDays(today, -29);
    case "quarter": {
      const d = fromISODate(today);
      return toISODate(new Date(d.getFullYear(), d.getMonth() - (d.getMonth() % 3), 1));
    }
    case "all": {
      // Starting from today keeps the range from running backwards if a clock was ahead.
      const days = tasks.map((t) => localDay(t.created_at));
      if (goalCreated) days.push(goalCreated);
      return days.reduce((a, b) => (b < a ? b : a), today);
    }
  }
}

function intervalOf(period: Period, first: string, today: string): Interval {
  if (period === "quarter") return "week";
  if (period !== "all") return "day";
  const span = daysBetween(first, today);
  return span <= 60 ? "day" : span <= 365 ? "week" : "month";
}

/** The days the points fall on: `first`, each interval's start after it, and `today` last. */
function pointDays(first: string, today: string, interval: Interval): string[] {
  const next = (iso: string) => {
    if (interval === "day") return addDays(iso, 1);
    if (interval === "week") return addDays(iso, 7 - sinceMonday(iso));
    const d = fromISODate(iso);
    return toISODate(new Date(d.getFullYear(), d.getMonth() + 1, 1));
  };
  const days = [first];
  for (let d = next(first); d < today; d = next(d)) days.push(d);
  if (today !== first) days.push(today);
  return days;
}

/**
 * `tasks` are already narrowed (goal, source). `goalCreated` is the local day the goal was
 * created, when the view shows a goal; it only matters for "all".
 */
export function burnup(tasks: Task[], today: string, period: Period, goalCreated?: string): Burnup {
  const first = rangeStart(tasks, today, period, goalCreated);
  const interval = intervalOf(period, first, today);
  if (tasks.length === 0) return { interval, points: [] };
  const created = tasks.map((t) => localDay(t.created_at)).sort();
  const completed = tasks.flatMap((t) => (t.completed_at ? [localDay(t.completed_at)] : [])).sort();
  const points = pointDays(first, today, interval).map((day) => ({
    day,
    scope: countUpTo(created, day),
    completed: countUpTo(completed, day),
  }));
  return { interval, points };
}

/** Where the last 14 days' pace leads; `first` is the chart's first day, which sets how far the axis may grow. */
export function projection(tasks: Task[], today: string, first: string): Projection {
  const scope = tasks.filter((t) => localDay(t.created_at) <= today).length;
  const doneDays = tasks.flatMap((t) => (t.completed_at ? [localDay(t.completed_at)] : [])).filter((d) => d <= today);
  const completed = doneDays.length;
  if (completed >= scope) return { kind: "done" };
  const since = addDays(today, -13);
  const recent = doneDays.filter((d) => d >= since).length;
  if (recent === 0) return { kind: "none" };
  // Whole numbers until the division, so 3 tasks at 3 per 14 days take 14 days, not 15.
  const days = Math.ceil(((scope - completed) * 14) / recent);
  const day = addDays(today, days);
  const cap = addDays(first, 2 * (daysBetween(first, today) + 1) - 1);
  const axisEnd = day < cap ? day : cap;
  const endValue = Math.min(scope, completed + (recent * daysBetween(today, axisEnd)) / 14);
  return { kind: "estimate", day, axisEnd, endValue };
}

/** A round top for the count axis and its ticks, from 0: niceScale(52) -> { max: 60, ticks: [0, 20, 40, 60] }. */
export function niceScale(top: number): { max: number; ticks: number[] } {
  // Counts are whole, so the step is at least 1; at most four steps keep the labels apart.
  const raw = Math.max(top, 1) / 4;
  let magnitude = 1;
  while (magnitude * 10 <= raw) magnitude *= 10;
  const step = [1, 2, 5, 10].map((f) => f * magnitude).find((s) => s >= raw) ?? 10 * magnitude;
  const max = Math.max(step, Math.ceil(top / step) * step);
  const ticks: number[] = [];
  for (let t = 0; t <= max; t += step) ticks.push(t);
  return { max, ticks };
}

/** remaining and percent for the tooltip. percent is 0 when scope is 0, else Math.round. */
export function standing(point: Point): { remaining: number; percent: number } {
  const remaining = point.scope - point.completed;
  const percent = point.scope === 0 ? 0 : Math.round((point.completed / point.scope) * 100);
  return { remaining, percent };
}
