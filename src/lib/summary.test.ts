import assert from "node:assert/strict";
import { test } from "node:test";
import type { Task } from "../api.ts";
import { dayHeading, summaryLine, summaryMarkdown, summarySections, taskRefs } from "./summary.ts";

let nextId = 1;
function task(title: string, patch: Partial<Task> = {}): Task {
  return {
    id: nextId++,
    title,
    description: "",
    due_date: null,
    priority: "medium",
    status: "inbox",
    category_ids: [],
    goal_id: null,
    completed_at: null,
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:00:00.000Z",
    checklist: [],
    tickets: [],
    prs: [],
    sessions: [],
    ...patch,
  };
}
const ticket = (id: string) => ({ id: nextId++, task_id: 0, url: `https://linear.app/acme/issue/${id}`, ticket: id });
const pr = (name: string) => ({ id: nextId++, task_id: 0, url: `https://github.com/${name.replace("#", "/pull/")}`, pr: name });
const titles = (tasks: Task[]) => tasks.map((t) => t.title);
const ALL = { goalId: null, categoryId: null };

test("summary: a day reads as weekday, day and month", () => {
  assert.equal(dayHeading("2026-12-03", "2026-12-03", "en-GB"), "Thu 3 Dec");
  assert.equal(dayHeading("2026-11-23", "2026-12-03", "en-GB"), "Mon 23 Nov");
  assert.equal(dayHeading("2025-12-31", "2026-01-01", "en-GB"), "Wed 31 Dec 2025");
});

test("summary: Done is the day's tasks, latest first; the lists are the open tasks in board order", () => {
  const done = [
    task("Fix scrollbar width", { completed_at: "2026-12-03T12:00:00.000Z" }),
    task("Review auth PR", { completed_at: "2026-12-03T18:00:00.000Z" }),
  ];
  const tasks = [
    task("Buy milk"),
    task("Later", { status: "next" }),
    task("Remove title bar", { status: "next", due_date: "2026-12-04" }),
    task("Design sign-off", { status: "waiting" }),
    task("Maybe", { status: "someday" }),
    task("Done another day", { status: "next", completed_at: "2026-12-01T10:00:00.000Z" }),
    ...done,
  ];
  const [d, next, waiting] = summarySections(tasks, done, ALL);
  assert.deepEqual([d.title, next.title, waiting.title], ["Done", "Next actions", "Waiting for"]);
  assert.deepEqual(titles(d.tasks), ["Review auth PR", "Fix scrollbar width"]);
  assert.deepEqual(titles(next.tasks), ["Remove title bar", "Later"]);
  assert.deepEqual(titles(waiting.tasks), ["Design sign-off"]);
});

test("summary: a goal's board and a category filter narrow every section", () => {
  const done = [task("Done in goal", { goal_id: 1, category_ids: [7], completed_at: "2026-12-03T12:00:00.000Z" }), task("Done elsewhere", { completed_at: "2026-12-03T13:00:00.000Z" })];
  const tasks = [
    task("In goal, work", { status: "next", goal_id: 1, category_ids: [7, 8] }),
    task("In goal, home", { status: "next", goal_id: 1, category_ids: [8] }),
    task("No goal, work", { status: "waiting", category_ids: [7] }),
  ];
  const all = (scope: { goalId: number | null; categoryId: number | null }) => summarySections(tasks, done, scope).flatMap((s) => titles(s.tasks));
  assert.deepEqual(all({ goalId: 1, categoryId: null }), ["Done in goal", "In goal, work", "In goal, home"]);
  assert.deepEqual(all({ goalId: null, categoryId: 7 }), ["Done in goal", "In goal, work", "No goal, work"]);
  assert.deepEqual(all({ goalId: 1, categoryId: 8 }), ["In goal, work", "In goal, home"]);
});

test("summary: a task's tickets come before its pull requests, shown without their owner", () => {
  const t = task("Review", { tickets: [ticket("DBK-1")], prs: [pr("acme/api#42")] });
  assert.deepEqual(taskRefs(t), ["DBK-1", "api#42"]);
  assert.deepEqual(taskRefs(t, true), ["DBK-1", "acme/api#42"]);
});

test("summary: Markdown, as in the ticket", () => {
  const done = [
    task("Review auth PR", { prs: [pr("acme/api#42")], completed_at: "2026-12-03T09:00:00.000Z" }),
    task("Fix scrollbar width", { tickets: [ticket("DBK-1")], completed_at: "2026-12-03T18:00:00.000Z" }),
  ];
  const tasks = [task("Remove title bar", { status: "next", tickets: [ticket("DBK-2")] }), task("Design sign-off", { status: "waiting", tickets: [ticket("DBK-7")] })];
  assert.equal(
    summaryMarkdown("Thu 3 Dec", summarySections(tasks, done, ALL)),
    [
      "## Thu 3 Dec",
      "",
      "### Done",
      "- [DBK-1](https://linear.app/acme/issue/DBK-1): Fix scrollbar width",
      "- ([#42](https://github.com/acme/api/pull/42)): Review auth PR",
      "",
      "### Next actions",
      "- [DBK-2](https://linear.app/acme/issue/DBK-2): Remove title bar",
      "",
      "### Waiting for",
      "- [DBK-7](https://linear.app/acme/issue/DBK-7): Design sign-off",
    ].join("\n"),
  );
});

test("summary: an empty section reads None, and several references share the parentheses", () => {
  const tasks = [task("Ship it", { status: "next", tickets: [ticket("DBK-3"), ticket("DBK-4")], prs: [pr("acme/api#9")] }), task("Plain", { status: "next" })];
  assert.equal(
    summaryMarkdown("Wed 2 Dec", summarySections(tasks, [], ALL)),
    "## Wed 2 Dec\n\n### Done\nNone\n\n### Next actions\n- Ship it | [DBK-3](https://linear.app/acme/issue/DBK-3), [DBK-4](https://linear.app/acme/issue/DBK-4) ([#9](https://github.com/acme/api/pull/9))\n- Plain\n\n### Waiting for\nNone",
  );
});

test("summary: one ticket and one pull request lead the line, several follow the title", () => {
  const l = "https://linear.app/acme/issue";
  const g = "https://github.com/acme/api/pull";
  assert.equal(summaryLine(task("Fix login", { tickets: [ticket("DBK-1")], prs: [pr("acme/api#42")] })), `[DBK-1](${l}/DBK-1) ([#42](${g}/42)): Fix login`);
  assert.equal(summaryLine(task("Fix login", { tickets: [ticket("DBK-1")] })), `[DBK-1](${l}/DBK-1): Fix login`);
  assert.equal(summaryLine(task("Fix login", { prs: [pr("acme/api#42")] })), `([#42](${g}/42)): Fix login`);
  assert.equal(summaryLine(task("Fix login")), "Fix login");
  assert.equal(
    summaryLine(task("Fix login", { tickets: [ticket("DBK-1"), ticket("DBK-2")], prs: [pr("acme/api#42"), pr("acme/api#43")] })),
    `Fix login | [DBK-1](${l}/DBK-1), [DBK-2](${l}/DBK-2) ([#42](${g}/42), [#43](${g}/43))`,
  );
  assert.equal(summaryLine(task("Fix login", { tickets: [ticket("DBK-1")], prs: [pr("acme/api#42"), pr("acme/api#43")] })), `Fix login | [DBK-1](${l}/DBK-1) ([#42](${g}/42), [#43](${g}/43))`);
  assert.equal(summaryLine(task("Fix login", { tickets: [ticket("DBK-1"), ticket("DBK-2")] })), `Fix login | [DBK-1](${l}/DBK-1), [DBK-2](${l}/DBK-2)`);
  assert.equal(summaryLine(task("Fix login", { prs: [pr("acme/api#42"), pr("acme/api#43")] })), `Fix login | ([#42](${g}/42), [#43](${g}/43))`);
});
