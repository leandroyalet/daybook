import assert from "node:assert/strict";
import { test } from "node:test";
import type { Point } from "./burnup.ts";
import { axisLabel, daysFrom, easeOut, LABEL_GAP, mixAll, nearest, pickLabels, sampleLines } from "./chart.ts";

// The points of the feature's example: Fri 11 to Thu 17 Dec 2026.
const WEEK: Point[] = [
  { day: "2026-12-11", scope: 3, completed: 0 },
  { day: "2026-12-12", scope: 3, completed: 0 },
  { day: "2026-12-13", scope: 3, completed: 0 },
  { day: "2026-12-14", scope: 3, completed: 1 },
  { day: "2026-12-15", scope: 5, completed: 1 },
  { day: "2026-12-16", scope: 5, completed: 3 },
  { day: "2026-12-17", scope: 5, completed: 3 },
];

test("daysFrom: whole days, across a change to daylight saving time too", () => {
  assert.equal(daysFrom("2026-12-11", "2026-12-17"), 6);
  assert.equal(daysFrom("2026-03-28", "2026-03-30"), 2);
  assert.equal(daysFrom("2026-10-24", "2026-10-26"), 2);
  assert.equal(daysFrom("2026-12-17", "2026-12-17"), 0);
});

test("sampleLines: one value a day gives back the points", () => {
  const { scope, completed } = sampleLines(WEEK, 7);
  assert.deepEqual(scope, [3, 3, 3, 3, 5, 5, 5]);
  assert.deepEqual(completed, [0, 0, 0, 1, 1, 3, 3]);
});

test("sampleLines: between two points the scope holds and the completed line runs straight", () => {
  const { scope, completed } = sampleLines(WEEK, 13); // every half day
  assert.equal(scope[7], 3); // Mon 14, midday: the step up is at Tue 15
  assert.equal(scope[8], 5);
  assert.equal(completed[9], 2); // Tue 15, midday: halfway from 1 to 3
  assert.equal(scope.length, 13);
  assert.equal(completed[12], 3);
});

test("sampleLines: points a week apart, the first interval shorter", () => {
  const points = [
    { day: "2026-10-01", scope: 2, completed: 0 }, // a Thursday
    { day: "2026-10-05", scope: 4, completed: 4 }, // Monday, 4 days on
    { day: "2026-10-12", scope: 4, completed: 11 }, // 7 days on
  ];
  const { scope, completed } = sampleLines(points, 12); // one value a day
  assert.deepEqual(scope, [2, 2, 2, 2, 4, 4, 4, 4, 4, 4, 4, 4]);
  assert.deepEqual(completed, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test("sampleLines: a single point gives the same value throughout", () => {
  const { scope, completed } = sampleLines([{ day: "2026-12-14", scope: 4, completed: 1 }], 5);
  assert.deepEqual(scope, [4, 4, 4, 4, 4]);
  assert.deepEqual(completed, [1, 1, 1, 1, 1]);
});

test("easeOut: starts at 0, ends at 1, never goes past it", () => {
  assert.equal(easeOut(0), 0);
  assert.equal(easeOut(1), 1);
  let before = 0;
  for (let t = 0.05; t <= 1; t += 0.05) {
    const now = easeOut(t);
    assert.ok(now >= before && now <= 1);
    before = now;
  }
  assert.deepEqual(mixAll([0, 10], [10, 0], 0.25), [2.5, 7.5]);
});

test("nearest: the closest position, the earlier one on a tie, the ends beyond them", () => {
  const xs = [0, 10, 20];
  assert.equal(nearest(xs, -5), 0);
  assert.equal(nearest(xs, 14), 1);
  assert.equal(nearest(xs, 15), 1);
  assert.equal(nearest(xs, 16), 2);
  assert.equal(nearest(xs, 99), 2);
  assert.equal(nearest([36], 400), 0);
});

/** `count` positions evenly spread over `width` pixels. */
const spread = (count: number, width: number) => Array.from({ length: count }, (_, i) => (i * width) / (count - 1 || 1));

test("pickLabels: at most six, evenly spread, the first always", () => {
  assert.deepEqual(pickLabels(spread(30, 600), 40), [0, 6, 12, 18, 24]);
  assert.deepEqual(pickLabels(spread(6, 600), 40), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(pickLabels(spread(7, 600), 40), [0, 2, 4, 6]);
  assert.deepEqual(pickLabels([36], 40), [0]);
});

test("pickLabels: fewer when they would touch", () => {
  const xs = spread(30, 200); // about 7 pixels apart
  const picked = pickLabels(xs, 40);
  assert.equal(picked[0], 0);
  for (let k = 1; k < picked.length; k++) assert.ok(xs[picked[k]] - xs[picked[k - 1]] >= 40 + LABEL_GAP);
  assert.deepEqual(picked, [0, 7, 14, 21, 28]);
  // Too narrow for two: the first alone.
  assert.deepEqual(pickLabels(spread(7, 30), 40), [0]);
});

test("pickLabels: a short first interval spreads them further", () => {
  // Weekly points: the first one is the range start, 4 days before the first Monday.
  const xs = [0, 4, 11, 18, 25, 32].map((d) => d * 6);
  assert.deepEqual(pickLabels(xs, 30), [0, 2, 4]);
});

test("pickLabels: a point too near the axis's own end loses its date", () => {
  const xs = spread(7, 300);
  assert.deepEqual(pickLabels(xs, 40, 6, 600), [0, 2, 4, 6]);
  assert.deepEqual(pickLabels(xs, 40, 6, 320), [0, 2, 4]);
});

test("axisLabel: day and week as 17 Dec, month as Dec, the year when it is not this one", () => {
  assert.equal(axisLabel("2026-12-17", "day", "2026-12-17", "en-GB"), "17 Dec");
  assert.equal(axisLabel("2026-10-05", "week", "2026-12-17", "en-GB"), "5 Oct");
  assert.equal(axisLabel("2025-12-16", "week", "2026-12-17", "en-GB"), "16 Dec 2025");
  assert.equal(axisLabel("2026-12-01", "month", "2026-12-17", "en-GB"), "Dec");
  assert.equal(axisLabel("2025-12-16", "month", "2026-12-17", "en-GB"), "Dec 2025");
});
