import type { Task } from "../api.ts";
import { fromISODate } from "./dates.ts";
import { boardColumns, compareCompleted, prName } from "./domain.ts";

/** What narrows the summary, as it narrows the board: a goal's board, and the one category shown. */
export interface Scope {
  goalId: number | null;
  categoryId: number | null;
}

export interface Section {
  title: string;
  tasks: Task[];
}

/** A day as the summary names it: "Thu 3 Dec", with the year when it is not `today`'s. */
export function dayHeading(iso: string, today: string, locale?: string): string {
  const date = fromISODate(iso);
  const part = (options: Intl.DateTimeFormatOptions) => date.toLocaleDateString(locale, options);
  const year = iso.slice(0, 4) === today.slice(0, 4) ? "" : ` ${iso.slice(0, 4)}`;
  return `${part({ weekday: "short" })} ${date.getDate()} ${part({ month: "short" })}${year}`;
}

/**
 * A day's summary: what was completed on it (`done`, as the database lists that day),
 * then the open tasks of Next actions and Waiting for as they are now, in the board's order.
 */
export function summarySections(tasks: Task[], done: Task[], scope: Scope): Section[] {
  const inScope = (t: Task) =>
    (scope.goalId === null || t.goal_id === scope.goalId) && (scope.categoryId === null || t.category_ids.includes(scope.categoryId));
  const open = boardColumns(tasks.filter(inScope));
  return [
    { title: "Done", tasks: done.filter(inScope).sort(compareCompleted) },
    { title: "Next actions", tasks: open.next },
    { title: "Waiting for", tasks: open.waiting },
  ];
}

/** A task's Linear ticket ids and pull requests; `full` keeps a pull request's owner (acme/api#42). */
export function taskRefs(task: Task, full = false): string[] {
  return [...task.tickets.map((t) => t.ticket), ...task.prs.map((p) => (full ? p.pr : prName(p.pr)))];
}

/**
 * A task as one line of the copied summary. Its tickets are links by their id, its pull
 * requests links by their number (#42), in parentheses. With at most one of each they
 * lead: "[DBK-1](…) ([#42](…)): Fix login". With several of either they follow the
 * title: "Fix login | [DBK-1](…), [DBK-2](…) ([#42](…), [#43](…))".
 */
export function summaryLine(task: Task): string {
  const tickets = task.tickets.map((t) => `[${t.ticket}](${t.url})`).join(", ");
  const prs = task.prs.map((p) => `[#${p.pr.slice(p.pr.indexOf("#") + 1)}](${p.url})`).join(", ");
  const refs = [tickets, prs && `(${prs})`].filter(Boolean).join(" ");
  if (!refs) return task.title;
  return task.tickets.length > 1 || task.prs.length > 1 ? `${task.title} | ${refs}` : `${refs}: ${task.title}`;
}

/** The summary as Markdown, to paste in a standup or a comment. */
export function summaryMarkdown(heading: string, sections: Section[]): string {
  const line = (task: Task) => `- ${summaryLine(task)}`;
  const blocks = sections.map((s) => `### ${s.title}\n${s.tasks.length > 0 ? s.tasks.map(line).join("\n") : "None"}`);
  return [`## ${heading}`, ...blocks].join("\n\n");
}
