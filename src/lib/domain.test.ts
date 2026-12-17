import assert from "node:assert/strict";
import { test } from "node:test";
import type { Category, Goal, Task } from "../api.ts";
import { addDays, formatDate, isValidISODate } from "./dates.ts";
import { boardColumns, COLORS, compareTasks, findCategory, claudeSession, githubPr, goalProgress, linearTicket, nextColor, NOT_A_DIRECTORY, NOT_A_SESSION, NOT_FLAGS, prName, resumeCommand } from "./domain.ts";
import { parseQuickAdd } from "./quickAdd.ts";
import { matchedId, matchedPrs, matchedTickets, matchesSearch, searchTerms } from "./search.ts";

const TODAY = "2026-03-11"; // a Wednesday

let nextId = 1;
function task(patch: Partial<Task> = {}): Task {
  return {
    id: nextId++,
    title: "task",
    description: "",
    due_date: null,
    priority: "medium",
    status: "inbox",
    category_ids: [],
    goal_id: null,
    completed_at: null,
    created_at: "2026-03-01T00:00:00.000Z",
    updated_at: "2026-03-01T00:00:00.000Z",
    checklist: [],
    tickets: [],
    prs: [],
    sessions: [],
    ...patch,
  };
}
function goal(patch: Partial<Goal> = {}): Goal {
  return {
    id: nextId++,
    title: "goal",
    description: "",
    target_date: null,
    status: "active",
    progress: null,
    created_at: "2026-03-01T00:00:00.000Z",
    updated_at: "2026-03-01T00:00:00.000Z",
    task_total: 0,
    task_done: 0,
    ...patch,
  };
}
const titles = (tasks: Task[]) => tasks.map((t) => t.title);

test("dates: arithmetic crosses month and year ends", () => {
  assert.equal(addDays("2026-02-28", 1), "2026-03-01");
  assert.equal(addDays("2026-01-01", -1), "2025-12-31");
  assert.equal(addDays("2024-02-28", 1), "2024-02-29");
});

test("dates: validation", () => {
  assert.ok(isValidISODate("2026-03-11"));
  assert.ok(!isValidISODate("2026-02-30"));
  assert.ok(!isValidISODate("2026-3-1"));
  assert.ok(!isValidISODate("friday"));
});

test("dates: relative labels", () => {
  assert.equal(formatDate(TODAY, TODAY), "Today");
  assert.equal(formatDate("2026-03-12", TODAY), "Tomorrow");
  assert.equal(formatDate("2026-03-10", TODAY), "Yesterday");
});

test("board: a task sits in its list until it is completed, then in Done", () => {
  const tasks = [
    task({ title: "unprocessed" }),
    task({ title: "do it", status: "next" }),
    task({ title: "do it first", status: "next", due_date: TODAY }),
    task({ title: "chase", status: "waiting" }),
    task({ title: "maybe", status: "someday" }),
    task({ title: "finished", status: "next", completed_at: "2026-03-09T10:00:00.000Z" }),
    task({ title: "just finished", status: "inbox", completed_at: "2026-03-11T10:00:00.000Z" }),
  ];
  const b = boardColumns(tasks);

  assert.deepEqual(titles(b.inbox), ["unprocessed"]);
  assert.deepEqual(titles(b.next), ["do it first", "do it"]);
  assert.deepEqual(titles(b.waiting), ["chase"]);
  assert.deepEqual(titles(b.someday), ["maybe"]);
  assert.deepEqual(titles(b.done), ["just finished", "finished"]);
});

test("task order: due date, then priority, then age; undated last", () => {
  const tasks = [
    task({ title: "undated high", priority: "high" }),
    task({ title: "fri low", due_date: "2026-03-13", priority: "low" }),
    task({ title: "fri high", due_date: "2026-03-13", priority: "high" }),
    task({ title: "thu", due_date: "2026-03-12" }),
  ];
  assert.deepEqual(titles(tasks.sort(compareTasks)), ["thu", "fri high", "fri low", "undated high"]);
});

test("goal progress: manual value wins, else derived from tasks, else none", () => {
  assert.equal(goalProgress(goal()), null);
  assert.equal(goalProgress(goal({ task_total: 3, task_done: 1 })), 33);
  assert.equal(goalProgress(goal({ task_total: 3, task_done: 1, progress: 80 })), 80);
  assert.equal(goalProgress(goal({ progress: 0 })), 0);
});

test("categories: found by name in any case; new ones get an unused colour", () => {
  const category = (name: string, color: string): Category => ({ id: nextId++, name, color });
  const some = [category("Home", COLORS[0]), category("Work", COLORS[2])];

  assert.equal(findCategory(some, "home")?.name, "Home");
  assert.equal(findCategory(some, "garden"), undefined);
  assert.equal(nextColor([]), COLORS[0]);
  assert.equal(nextColor(some), COLORS[1]);
  assert.ok(COLORS.includes(nextColor(COLORS.map((c) => category(c, c)))));
});

test("quick add: plain text is just a title", () => {
  assert.deepEqual(parseQuickAdd("  Buy   milk ", TODAY), {
    title: "Buy milk",
    due_date: null,
    priority: "medium",
    categories: [],
    tickets: [],
    prs: [],
  });
});

test("quick add: due date, priority and category tokens", () => {
  assert.deepEqual(parseQuickAdd("Call dentist @tomorrow !high #health", TODAY), {
    title: "Call dentist",
    due_date: "2026-03-12",
    priority: "high",
    categories: ["health"],
    tickets: [],
    prs: [],
  });
  assert.deepEqual(parseQuickAdd("Call landlord #home #Urgent #HOME", TODAY).categories, ["home", "Urgent"], "several, each once");
  assert.equal(parseQuickAdd("x @today", TODAY).due_date, TODAY);
  assert.equal(parseQuickAdd("x @2026-12-24", TODAY).due_date, "2026-12-24");
  assert.equal(parseQuickAdd("!l water plants", TODAY).priority, "low");
});

test("quick add: weekdays mean the next one, never today", () => {
  assert.equal(parseQuickAdd("x @fri", TODAY).due_date, "2026-03-13");
  assert.equal(parseQuickAdd("x @Monday", TODAY).due_date, "2026-03-16");
  assert.equal(parseQuickAdd("x @wed", TODAY).due_date, "2026-03-18");
});

test("linear: the ticket id comes from the issue URL", () => {
  assert.equal(linearTicket("https://linear.app/acme/issue/ENG-123/fix-the-login"), "ENG-123");
  assert.equal(linearTicket("https://linear.app/acme/issue/eng-123"), "ENG-123");
  assert.equal(linearTicket("https://linear.app/acme/issue/A2B-7/"), "A2B-7");
  // Only the id may be in either case: db.rs refuses an address written any other way.
  assert.equal(linearTicket("HTTPS://Linear.app/acme/issue/ENG-123"), null);
  assert.equal(linearTicket("https://linear.app/acme/issue/ENG-123/slug?focus=1#comment-9"), "ENG-123");
  for (const bad of [
    "ENG-123",
    "http://linear.app/acme/issue/ENG-123",
    "https://linear.app.evil.example/acme/issue/ENG-123",
    "https://evil.example/https://linear.app/acme/issue/ENG-123",
    "https://linear.app/acme/project/ENG-123",
    "https://linear.app//issue/ENG-123",
    "https://linear.app/acme/issue/ENG-",
    "https://linear.app/acme/issue/ENG-12a",
    "https://linear.app/acme/issue/ENG-123/a b",
  ]) {
    assert.equal(linearTicket(bad), null, bad);
  }
});

test("quick add: Linear links are attached, not left in the title", () => {
  const url = "https://linear.app/acme/issue/ENG-123/fix-the-login";
  const other = "https://linear.app/acme/issue/OPS-9";
  const parsed = parseQuickAdd(`Fix login ${url} !high ${other}`, TODAY);
  assert.equal(parsed.title, "Fix login");
  assert.equal(parsed.priority, "high");
  assert.deepEqual(parsed.tickets, [url, other]);

  // With nothing else on the line, the ticket ids are the title.
  assert.equal(parseQuickAdd(url, TODAY).title, "ENG-123");
  assert.equal(parseQuickAdd(`${url} ${other}`, TODAY).title, "ENG-123 OPS-9");

  // Other links are just text.
  const plain = parseQuickAdd("Read https://example.com/issue/ENG-1", TODAY);
  assert.deepEqual([plain.title, plain.tickets], ["Read https://example.com/issue/ENG-1", []]);
});

test("quick add: look-alikes stay in the title", () => {
  assert.equal(parseQuickAdd("Fix issue #12", TODAY).title, "Fix issue #12");
  assert.equal(parseQuickAdd("Mail bob@example.com", TODAY).title, "Mail bob@example.com");
  assert.equal(parseQuickAdd("Ping @alice", TODAY).title, "Ping @alice");
  assert.equal(parseQuickAdd("Wow !!", TODAY).title, "Wow !!");
  assert.equal(parseQuickAdd("x @2026-02-30", TODAY).due_date, null);
});

const ticket = (id: string) => ({ id: nextId++, task_id: 0, url: `https://linear.app/acme/issue/${id}/some-slug`, ticket: id });
const search = (tasks: Task[], query: string) => titles(tasks.filter((t) => matchesSearch(t, searchTerms(query))));

test("search: every word must appear, in the title, description or checklist", () => {
  const tasks = [
    task({ title: "Pay the rent", description: "By bank transfer" }),
    task({ title: "Plan trip", checklist: [{ id: nextId++, task_id: 0, title: "Book flights", done: false }] }),
    task({ title: "Café con Ana" }),
  ];
  assert.deepEqual(search(tasks, ""), ["Pay the rent", "Plan trip", "Café con Ana"]);
  assert.deepEqual(search(tasks, "   "), ["Pay the rent", "Plan trip", "Café con Ana"]);
  assert.deepEqual(search(tasks, "RENT"), ["Pay the rent"]);
  assert.deepEqual(search(tasks, "transfer pay"), ["Pay the rent"], "words in any order, across fields");
  assert.deepEqual(search(tasks, "pay flights"), []);
  assert.deepEqual(search(tasks, "flig"), ["Plan trip"], "part of a word");
  assert.deepEqual(search(tasks, "cafe"), ["Café con Ana"], "accents do not matter");
  assert.deepEqual(search(tasks, "CAFÉ"), ["Café con Ana"]);
});

test("search: a Linear ticket is found by its full id or its number", () => {
  const tasks = [
    task({ title: "Fix login", tickets: [ticket("ENG-123")] }),
    task({ title: "Rotate keys", tickets: [ticket("OPS-9"), ticket("ENG-77")] }),
    task({ title: "No ticket" }),
  ];
  assert.deepEqual(search(tasks, "ENG-123"), ["Fix login"]);
  assert.deepEqual(search(tasks, "eng-123"), ["Fix login"]);
  assert.deepEqual(search(tasks, "123"), ["Fix login"]);
  assert.deepEqual(search(tasks, "77"), ["Rotate keys"]);
  assert.deepEqual(search(tasks, "eng"), ["Fix login", "Rotate keys"]);
  assert.deepEqual(search(tasks, "ops-9 rotate"), ["Rotate keys"]);
  assert.deepEqual(search(tasks, "124"), []);
  assert.deepEqual(search(tasks, "https://linear.app/acme/issue/eng-123/fix-the-login"), ["Fix login"], "a pasted link");
  assert.deepEqual(search(tasks, "some-slug"), [], "the link's address is not searched");
});

test("search: a card can say which of its tickets matched", () => {
  const t = task({ title: "Rotate keys for ENG-5", tickets: [ticket("OPS-9"), ticket("ENG-77"), ticket("ENG-123")] });
  assert.deepEqual(matchedTickets(t, searchTerms("eng")), ["ENG-77", "ENG-123"]);
  assert.deepEqual(matchedTickets(t, searchTerms("123")), ["ENG-123"]);
  assert.deepEqual(matchedTickets(t, searchTerms("rotate 9")), ["OPS-9"], "any term is enough");
  assert.deepEqual(matchedTickets(t, searchTerms("keys")), [], "matched by its title, not a ticket");
  assert.deepEqual(matchedTickets(t, searchTerms("")), []);
});

test("GitHub pull request links", () => {
  assert.equal(githubPr("https://github.com/acme/daybook/pull/12"), "acme/daybook#12");
  assert.equal(githubPr("https://github.com/Acme/Day-book.rs/pull/12/files"), "acme/day-book.rs#12");
  assert.equal(githubPr("https://github.com/acme/daybook/pull/12?diff=split#discussion_r1"), "acme/daybook#12");
  for (const bad of [
    "",
    "https://github.com/acme/daybook",
    "https://github.com/acme/daybook/issues/12",
    "https://github.com/acme/daybook/pull/",
    "https://github.com/acme/daybook/pull/twelve",
    "https://github.com//daybook/pull/12",
    "http://github.com/acme/daybook/pull/12",
    "https://github.com.evil.example/acme/daybook/pull/12",
    "https://evil.example/github.com/acme/daybook/pull/12",
    "https://github.com/acme/daybook/pull/12 and more",
  ]) {
    assert.equal(githubPr(bad), null, bad);
  }
  assert.equal(prName("acme/daybook#12"), "daybook#12");
});

test("quick add: pull request links are attached too", () => {
  const pr = "https://github.com/acme/daybook/pull/12";
  const ticket = "https://linear.app/acme/issue/ENG-123";
  const parsed = parseQuickAdd(`Review ${pr} ${ticket} @today`, TODAY);
  assert.deepEqual([parsed.title, parsed.prs, parsed.tickets], ["Review", [pr], [ticket]]);
  assert.equal(parseQuickAdd(`${ticket} ${pr}`, TODAY).title, "ENG-123 daybook#12", "only links: they name the task");
  assert.deepEqual(parseQuickAdd("See https://github.com/acme/daybook/issues/3", TODAY).prs, [], "an issue is not a pull request");
});

test("search: a pull request is found by its repository, its number or its link", () => {
  const pr = (name: string, id: number) => ({ id, task_id: 0, url: `https://github.com/${name.replace("#", "/pull/")}`, pr: name });
  const tasks = [
    task({ title: "Fix login", prs: [pr("acme/daybook#12", 1)] }),
    task({ title: "Rotate keys", prs: [pr("acme/api#7", 2), pr("acme/daybook#31", 3)] }),
  ];
  const search = (query: string) => tasks.filter((t) => matchesSearch(t, searchTerms(query))).map((t) => t.title);
  assert.deepEqual(search("daybook"), ["Fix login", "Rotate keys"]);
  assert.deepEqual(search("#12"), ["Fix login"]);
  assert.deepEqual(search("API#7"), ["Rotate keys"]);
  assert.deepEqual(search("https://github.com/Acme/Daybook/pull/31/files"), ["Rotate keys"], "a pasted link");
  assert.deepEqual(matchedPrs(tasks[1], searchTerms("daybook")), ["daybook#31"]);
  assert.deepEqual(matchedPrs(tasks[1], searchTerms("keys")), [], "matched by its title, not a pull request");
});

test("a Claude session is a full path and a one-word id", () => {
  assert.deepEqual(claudeSession(" /Users/me/my projects/api ", " abc-123_x "), { cwd: "/Users/me/my projects/api", session: "abc-123_x", flags: "" });
  assert.deepEqual(claudeSession("/x", "abc", " --model opus --add-dir ../web "), { cwd: "/x", session: "abc", flags: "--model opus --add-dir ../web" });
  for (const flags of ["--model opus; rm -rf x", "--model $(whoami)", "--name 'my session'", "--model opus && ls", "--a\n--b", "--a\t--b"])
    assert.equal(claudeSession("/x", "abc", flags), NOT_FLAGS, flags);
  assert.deepEqual(claudeSession("C:\\work\\api", "3f2a9c1e-7b4d-4e8a-9c2f-5d6e7f8a9b0c"), {
    cwd: "C:\\work\\api",
    session: "3f2a9c1e-7b4d-4e8a-9c2f-5d6e7f8a9b0c",
    flags: "",
  });
  for (const cwd of ["git/api", "~/git/api", "", "/Users/me\nrm -rf x", "1:/x"]) assert.equal(claudeSession(cwd, "abc-123"), NOT_A_DIRECTORY, cwd);
  for (const id of ["", "abc 123", "abc;rm -rf", "$(whoami)", "--dangerously-skip-permissions", "sesión"])
    assert.equal(claudeSession("/Users/me", id), NOT_A_SESSION, id);
});

test("the resume command quotes the directory", () => {
  assert.equal(resumeCommand("/Users/me/my projects/api", "abc-123"), "cd '/Users/me/my projects/api' && claude --resume abc-123");
  assert.equal(resumeCommand("/Users/me/git/api", "abc-123", "--model opus"), "cd '/Users/me/git/api' && claude --resume abc-123 --model opus");
  assert.equal(resumeCommand("/Users/me/it's here", "abc"), "cd '/Users/me/it'\\''s here' && claude --resume abc");
});

test("search: #42 finds the task with that id, a bare 42 does not", () => {
  const tasks = [task({ id: 42, title: "Fix login" }), task({ id: 7, title: "Buy milk" }), task({ id: 420, title: "Plan trip" })];
  assert.deepEqual(search(tasks, "#42"), ["Fix login"]);
  assert.deepEqual(search(tasks, "42"), []);
  assert.deepEqual(search(tasks, "#42 login"), ["Fix login"]);
  assert.deepEqual(search(tasks, "#42 milk"), []);
  assert.deepEqual(matchedId(tasks[0], searchTerms("#42")), ["#42"]);
  assert.deepEqual(matchedId(tasks[2], searchTerms("#42")), []);
  assert.deepEqual(matchedId(tasks[0], searchTerms("login")), []);
});
