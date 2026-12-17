import assert from "node:assert/strict";
import { test } from "node:test";
import type { Task } from "../api.ts";
import { addDays } from "./dates.ts";
import { burnup, bySource, niceScale, projection, standing, type Period } from "./burnup.ts";

const TODAY = "2026-12-17"; // a Thursday

/** A UTC timestamp at a local hour of a local day, so the tests hold in any time zone. */
function at(day: string, hour = 12, minute = 0): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d, hour, minute).toISOString();
}

let nextId = 1;
function task(created: string, completed: string | null = null, patch: Partial<Task> = {}): Task {
  return {
    id: nextId++,
    title: `Task ${nextId}`,
    description: "",
    due_date: null,
    priority: "medium",
    status: "next",
    category_ids: [],
    goal_id: null,
    completed_at: completed && at(completed),
    created_at: at(created),
    updated_at: at(created),
    checklist: [],
    tickets: [],
    prs: [],
    sessions: [],
    ...patch,
  };
}
const ticket = (id: string) => ({ id: nextId++, task_id: 0, url: `https://linear.app/acme/issue/${id}`, ticket: id });
const many = (n: number, make: (i: number) => Task) => Array.from({ length: n }, (_, i) => make(i));
const days = (b: { points: { day: string }[] }) => b.points.map((p) => p.day);
/** Every day from `first` to `last`. */
function everyDay(first: string, last: string): string[] {
  const out = [first];
  while (out[out.length - 1] < last) out.push(addDays(out[out.length - 1], 1));
  return out;
}

test("burnup: the lines count tasks by the day they were created and completed", () => {
  const tasks = [
    task("2026-12-11", "2026-12-14"),
    task("2026-12-11", "2026-12-16"),
    task("2026-12-11", "2026-12-16"),
    task("2026-12-15"),
    task("2026-12-15"),
  ];
  const b = burnup(tasks, TODAY, "7d");
  assert.equal(b.interval, "day");
  assert.deepEqual(b.points, [
    { day: "2026-12-11", scope: 3, completed: 0 },
    { day: "2026-12-12", scope: 3, completed: 0 },
    { day: "2026-12-13", scope: 3, completed: 0 },
    { day: "2026-12-14", scope: 3, completed: 1 },
    { day: "2026-12-15", scope: 5, completed: 1 },
    { day: "2026-12-16", scope: 5, completed: 3 },
    { day: "2026-12-17", scope: 5, completed: 3 },
  ]);
});

test("burnup: tasks created or completed before the range are counted at its first point", () => {
  const tasks = [task("2026-11-01", "2026-11-20"), task("2026-11-02"), task("2026-12-12")];
  const b = burnup(tasks, TODAY, "7d");
  assert.deepEqual(b.points[0], { day: "2026-12-11", scope: 2, completed: 1 });
  assert.deepEqual(b.points.at(-1), { day: TODAY, scope: 3, completed: 1 });
});

test("burnup: a task counts from its local day, late at night or just after midnight", () => {
  const late = task("2026-12-14", null, { created_at: at("2026-12-14", 23, 30), completed_at: at("2026-12-15", 23, 59) });
  const early = task("2026-12-15", null, { created_at: at("2026-12-15", 0, 30), completed_at: at("2026-12-16", 0, 1) });
  const points = burnup([late, early], TODAY, "week").points;
  assert.deepEqual(points.slice(0, 3), [
    { day: "2026-12-14", scope: 1, completed: 0 },
    { day: "2026-12-15", scope: 2, completed: 1 },
    { day: "2026-12-16", scope: 2, completed: 2 },
  ]);
});

test("burnup: a period sets the range and the interval", () => {
  const tasks = [task("2026-01-05")];
  const rows: [Period, string][] = [
    ["week", "2026-12-14"],
    ["7d", "2026-12-11"],
    ["30d", "2026-11-18"],
  ];
  for (const [period, first] of rows) {
    const b = burnup(tasks, TODAY, period);
    assert.equal(b.interval, "day", period);
    assert.deepEqual(days(b), everyDay(first, TODAY), period);
  }
  assert.equal(burnup(tasks, TODAY, "30d").points.length, 30);
  const quarter = burnup(tasks, TODAY, "quarter");
  assert.equal(quarter.interval, "week");
  assert.deepEqual(days(quarter), [
    "2026-10-01",
    "2026-10-05",
    "2026-10-12",
    "2026-10-19",
    "2026-10-26",
    "2026-11-02",
    "2026-11-09",
    "2026-11-16",
    "2026-11-23",
    "2026-11-30",
    "2026-12-07",
    "2026-12-14",
    "2026-12-17",
  ]);
});

test("burnup: each quarter starts on its first day", () => {
  const tasks = [task("2025-01-01")];
  for (const [today, first] of [
    ["2026-02-10", "2026-01-01"],
    ["2026-04-01", "2026-04-01"],
    ["2026-09-30", "2026-07-01"],
    ["2026-11-15", "2026-10-01"],
  ]) {
    assert.equal(burnup(tasks, today, "quarter").points[0].day, first, today);
  }
});

test("burnup: a week or a quarter has no duplicate point when today starts it", () => {
  const tasks = [task("2026-01-05")];
  assert.deepEqual(days(burnup(tasks, "2026-12-14", "week")), ["2026-12-14"]);
  assert.deepEqual(days(burnup(tasks, "2026-12-20", "week")), everyDay("2026-12-14", "2026-12-20"));
  assert.deepEqual(days(burnup(tasks, "2026-10-05", "quarter")), ["2026-10-01", "2026-10-05"]);
  assert.deepEqual(days(burnup(tasks, "2026-10-01", "quarter")), ["2026-10-01"]);
});

test("burnup: All time starts at the first task and scales its interval", () => {
  const rows: [string, string][] = [
    ["2026-12-01", "day"],
    ["2026-10-18", "day"],
    ["2026-10-17", "week"],
    ["2025-12-17", "week"],
    ["2025-12-16", "month"],
  ];
  for (const [first, interval] of rows) {
    const b = burnup([task("2026-12-10"), task(first), task("2026-12-15")], TODAY, "all");
    assert.equal(b.interval, interval, first);
    assert.equal(b.points[0].day, first, first);
    assert.equal(b.points.at(-1)?.day, TODAY, first);
  }
  assert.equal(burnup([task("2026-10-18")], TODAY, "all").points.length, 61);
});

test("burnup: All time by week and by month steps on Mondays and on the 1st", () => {
  const weeks = burnup([task("2026-10-17")], TODAY, "all");
  assert.deepEqual(days(weeks), [
    "2026-10-17",
    "2026-10-19",
    "2026-10-26",
    "2026-11-02",
    "2026-11-09",
    "2026-11-16",
    "2026-11-23",
    "2026-11-30",
    "2026-12-07",
    "2026-12-14",
    "2026-12-17",
  ]);
  const months = burnup([task("2025-12-16", "2026-03-15")], TODAY, "all");
  assert.deepEqual(days(months), [
    "2025-12-16",
    ...["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"].map((m) => `2026-${m}-01`),
    "2026-12-17",
  ]);
  assert.deepEqual(months.points.slice(3, 5), [
    { day: "2026-03-01", scope: 1, completed: 0 },
    { day: "2026-04-01", scope: 1, completed: 1 },
  ]);
});

test("burnup: All time for a goal starts at the goal or at its first task", () => {
  const rows: [string, string, string][] = [
    ["2026-12-01", "2026-12-05", "2026-12-01"],
    ["2026-12-01", "2026-11-20", "2026-11-20"],
  ];
  for (const [goal, first, start] of rows) {
    const b = burnup([task(first), task("2026-12-10")], TODAY, "all", goal);
    assert.equal(b.points[0].day, start);
    assert.deepEqual(b.points[0], { day: start, scope: start === first ? 1 : 0, completed: 0 });
  }
  // The goal's day only matters for All time.
  assert.equal(burnup([task("2026-12-05")], TODAY, "7d", "2026-01-01").points[0].day, "2026-12-11");
});

test("burnup: a goal's chart ends at the goal's own tasks", () => {
  const tasks = [...many(4, () => task("2026-12-01", null, { goal_id: 3 })), ...many(10, () => task("2026-12-01"))];
  const points = burnup(tasks.filter((t) => t.goal_id === 3), TODAY, "30d").points;
  assert.equal(points.at(-1)?.scope, 4);
});

test("burnup: the source control narrows the chart by Linear ticket", () => {
  const tasks = [
    ...many(3, (i) => task("2026-12-01", null, { tickets: [ticket(`DBK-${i + 1}`)] })),
    task("2026-12-02"),
    task("2026-12-03"),
  ];
  const rows: [Parameters<typeof bySource>[1], number][] = [
    ["all", 5],
    ["ticket", 3],
    ["none", 2],
  ];
  for (const [source, scope] of rows) {
    assert.equal(burnup(bySource(tasks, source), TODAY, "30d").points.at(-1)?.scope, scope, source);
  }
  assert.equal(bySource([task("2026-12-01", null, { tickets: [ticket("DBK-7"), ticket("DBK-8")] })], "ticket").length, 1);
});

test("burnup: a scope with no task has no points, whatever the period", () => {
  for (const period of ["week", "7d", "30d", "quarter", "all"] as Period[]) {
    assert.deepEqual(burnup([], TODAY, period).points, [], period);
  }
  assert.deepEqual(burnup([], TODAY, "quarter"), { interval: "week", points: [] });
  assert.deepEqual(burnup(bySource([task("2026-12-01")], "ticket"), TODAY, "30d").points, []);
});

test("projection: the dashed line continues at the pace of the last 14 days", () => {
  const tasks = [
    ...many(6, () => task("2026-10-01", "2026-11-01")),
    ...many(7, (i) => task("2026-10-01", addDays(TODAY, -i * 2))),
    ...many(7, () => task("2026-11-25")),
  ];
  const b = burnup(tasks, TODAY, "30d");
  assert.deepEqual(b.points.at(-1), { day: TODAY, scope: 20, completed: 13 });
  assert.deepEqual(projection(tasks, TODAY, b.points[0].day), { kind: "estimate", day: "2026-12-31", axisEnd: "2026-12-31", endValue: 20 });
});

test("projection: the time axis grows to at most twice the period", () => {
  const tasks = [...many(7, () => task("2026-12-01", "2026-12-10")), ...many(93, () => task("2026-12-01"))];
  const first = burnup(tasks, TODAY, "7d").points[0].day;
  assert.deepEqual(projection(tasks, TODAY, first), { kind: "estimate", day: "2027-06-21", axisEnd: "2026-12-24", endValue: 10.5 });
});

test("projection: no estimate without completions in the last 14 days", () => {
  const tasks = [task("2026-11-01", "2026-12-03"), task("2026-11-01", "2026-11-20"), ...many(3, () => task("2026-11-01"))];
  assert.deepEqual(projection(tasks, TODAY, "2026-11-18"), { kind: "none" });
  // The 14 days run from 13 days ago to today.
  const edge = [task("2026-11-01", "2026-12-04"), task("2026-11-01")];
  assert.equal(projection(edge, TODAY, "2026-11-18").kind, "estimate");
});

test("projection: nothing to project when everything is completed", () => {
  const tasks = many(5, () => task("2026-11-01", "2026-11-05"));
  assert.deepEqual(projection(tasks, TODAY, "2026-11-18"), { kind: "done" });
});

test("projection: an even pace lands on a whole day", () => {
  const tasks = [...many(3, () => task("2026-12-01", "2026-12-10")), ...many(3, () => task("2026-12-01"))];
  const p = projection(tasks, TODAY, "2026-11-18");
  assert.deepEqual(p, { kind: "estimate", day: "2026-12-31", axisEnd: "2026-12-31", endValue: 6 });
});

test("niceScale: a round top and evenly spaced ticks from 0", () => {
  assert.deepEqual(niceScale(52), { max: 60, ticks: [0, 20, 40, 60] });
  assert.deepEqual(niceScale(60), { max: 60, ticks: [0, 20, 40, 60] });
  assert.deepEqual(niceScale(5), { max: 6, ticks: [0, 2, 4, 6] });
  assert.deepEqual(niceScale(3), { max: 3, ticks: [0, 1, 2, 3] });
  assert.deepEqual(niceScale(1), { max: 1, ticks: [0, 1] });
  assert.deepEqual(niceScale(0), { max: 1, ticks: [0, 1] });
  assert.deepEqual(niceScale(100), { max: 100, ticks: [0, 50, 100] });
  assert.deepEqual(niceScale(1234), { max: 1500, ticks: [0, 500, 1000, 1500] });
});

test("standing: remaining and percent for the tooltip", () => {
  assert.deepEqual(standing({ day: "2026-12-16", scope: 5, completed: 3 }), { remaining: 2, percent: 60 });
  assert.deepEqual(standing({ day: "2026-12-16", scope: 52, completed: 34 }), { remaining: 18, percent: 65 });
  assert.deepEqual(standing({ day: "2026-12-16", scope: 0, completed: 0 }), { remaining: 0, percent: 0 });
});
