import type { Category, Goal, Task, TaskStatus } from "../api.ts";

const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };

/** Pending-task order: earliest due first (undated last), then priority, then oldest. */
export function compareTasks(a: Task, b: Task): number {
  if (a.due_date !== b.due_date) {
    if (a.due_date === null) return 1;
    if (b.due_date === null) return -1;
    return a.due_date < b.due_date ? -1 : 1;
  }
  return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.id - b.id;
}

/** Most recently completed first. */
export function compareCompleted(a: Task, b: Task): number {
  return (b.completed_at ?? "").localeCompare(a.completed_at ?? "") || b.id - a.id;
}

/** A board column: one of the four GTD lists, or Done. */
export type ColumnId = TaskStatus | "done";

export const COLUMNS: { id: ColumnId; title: string }[] = [
  { id: "inbox", title: "Inbox" },
  { id: "next", title: "Next actions" },
  { id: "waiting", title: "Waiting for" },
  { id: "someday", title: "Someday / maybe" },
  { id: "done", title: "Done" },
];

export const columnOf = (task: Task): ColumnId => (task.completed_at !== null ? "done" : task.status);

/** Sorts tasks into the board's columns: lists by urgency, Done newest first. */
export function boardColumns(tasks: Task[]): Record<ColumnId, Task[]> {
  const columns: Record<ColumnId, Task[]> = { inbox: [], next: [], waiting: [], someday: [], done: [] };
  for (const t of tasks) columns[columnOf(t)].push(t);
  for (const { id } of COLUMNS) columns[id].sort(id === "done" ? compareCompleted : compareTasks);
  return columns;
}

/** How far back the Done column goes unless asked for everything: today and the six days before. */
export const DONE_DAYS = 7;

/** Category colours. The names are stored; styles.css decides what each looks like. */
export const COLORS = ["green", "blue", "orange", "purple", "yellow", "sky", "red", "lime", "pink", "gray"];

/** The first colour no category uses yet; once all are taken, they go round again. */
export function nextColor(categories: Category[]): string {
  return COLORS.find((c) => !categories.some((k) => k.color === c)) ?? COLORS[categories.length % COLORS.length];
}

export function findCategory(categories: Category[], name: string): Category | undefined {
  const wanted = name.toLowerCase();
  return categories.find((c) => c.name.toLowerCase() === wanted);
}

/**
 * The ticket id of a Linear issue URL, upper-cased:
 * https://linear.app/acme/issue/eng-123/fix-login -> ENG-123. Null for anything else.
 * The same rule as linear_ticket in db.rs, which has the final say.
 */
export function linearTicket(url: string): string | null {
  // Only the ticket id may be in either case; db.rs takes the address itself as written.
  const match = /^https:\/\/linear\.app\/[^/?#\s]+\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)(?:[/?#]\S*)?$/.exec(url);
  return match ? match[1].toUpperCase() : null;
}

/**
 * The pull request of a GitHub URL, as owner/repo#number in lower case:
 * https://github.com/Acme/Daybook/pull/12/files -> acme/daybook#12. Null for
 * anything else. The same rule as github_pr in db.rs, which has the final say.
 */
export function githubPr(url: string): string | null {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d{1,9})(?:[/?#]\S*)?$/.exec(url);
  return match ? `${match[1]}/${match[2]}#${match[3]}`.toLowerCase() : null;
}

export const NOT_A_DIRECTORY = "The working directory must be a full path, such as /Users/me/project.";
export const NOT_A_SESSION = "A session ID has only letters, digits, hyphens and underscores.";
export const NOT_FLAGS = "Flags have only letters, digits, spaces and these: - _ = . , /";

/** A Claude session before it is saved: where it ran, its id, and any further options for `claude`. */
export interface SessionParts {
  cwd: string;
  session: string;
  flags: string;
}

/**
 * The parts of a Claude session as they are stored, or the message that says which
 * one is refused. A full path on one line; an id that is one plain word and does not
 * start with a hyphen; flags made of plain words. The same rule as claude_session in
 * db.rs, which has the final say.
 */
export function claudeSession(cwd: string, session: string, flags = ""): SessionParts | string {
  cwd = cwd.replace(/^[ \t]+|[ \t]+$/g, "");
  session = session.replace(/^[ \t]+|[ \t]+$/g, "");
  // eslint-disable-next-line no-control-regex
  if (!/^(\/|[A-Za-z]:)/.test(cwd) || /[\u0000-\u001f\u007f-\u009f]/.test(cwd)) return NOT_A_DIRECTORY;
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(session)) return NOT_A_SESSION;
  flags = flags.replace(/^ +| +$/g, "");
  if (!/^[A-Za-z0-9 _=.,/-]*$/.test(flags)) return NOT_FLAGS;
  return { cwd, session, flags };
}

/**
 * The line that resumes a session when pasted into a terminal. The directory goes in
 * single quotes, inside which a shell reads nothing but the quote itself; the flags
 * follow as they are, being plain words.
 */
export const resumeCommand = (cwd: string, session: string, flags = "") =>
  `cd '${cwd.replace(/'/g, "'\\''")}' && claude --resume ${session}${flags && ` ${flags}`}`;

/** A pull request as it is shown: without its owner, which is nearly always the same one. acme/daybook#12 -> daybook#12. */
export const prName = (pr: string) => pr.slice(pr.indexOf("/") + 1);

/** Manual progress wins; otherwise the share of linked tasks done; null when there is nothing to show. */
export function goalProgress(goal: Goal): number | null {
  if (goal.progress !== null) return goal.progress;
  if (goal.task_total === 0) return null;
  return Math.round((goal.task_done / goal.task_total) * 100);
}
