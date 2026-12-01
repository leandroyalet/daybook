import type { Priority } from "../api.ts";
import { addDays, fromISODate, isValidISODate } from "./dates.ts";
import { githubPr, linearTicket, prName } from "./domain.ts";

export interface QuickAdd {
  title: string;
  due_date: string | null;
  priority: Priority;
  /** Category names as typed, each once; the app matches them to categories or creates them. */
  categories: string[];
  /** Linear ticket URLs found in the line, to attach to the task. */
  tickets: string[];
  /** GitHub pull request URLs found in the line, to attach to the task. */
  prs: string[];
}

const PRIORITIES: Record<string, Priority> = {
  "!high": "high",
  "!h": "high",
  "!medium": "medium",
  "!med": "medium",
  "!m": "medium",
  "!low": "low",
  "!l": "low",
};

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function parseDue(word: string, today: string): string | null {
  const w = word.toLowerCase();
  if (w === "today" || w === "tod") return today;
  if (w === "tomorrow" || w === "tom") return addDays(today, 1);
  if (isValidISODate(w)) return w;
  const weekday = WEEKDAYS.findIndex((name) => w === name || w === name.slice(0, 3));
  if (weekday < 0) return null;
  // The next such weekday, never today itself.
  const ahead = (weekday - fromISODate(today).getDay() + 7) % 7 || 7;
  return addDays(today, ahead);
}

/**
 * Parses the quick-add line. Anywhere in the text:
 *   @today @tomorrow @fri @2026-03-01   due date
 *   !high !low (or !h !m !l)            priority
 *   #home #urgent                       categories, as many as you like
 *   https://linear.app/…/issue/ENG-123  a Linear ticket to attach
 *   https://github.com/…/…/pull/12      a GitHub pull request to attach
 * Words that don't match stay part of the title. A line that is only links
 * gets the ticket ids and pull requests as its title.
 */
export function parseQuickAdd(text: string, today: string): QuickAdd {
  const result: QuickAdd = { title: "", due_date: null, priority: "medium", categories: [], tickets: [], prs: [] };
  const title: string[] = [];
  for (const word of text.trim().split(/\s+/)) {
    const due = word.startsWith("@") ? parseDue(word.slice(1), today) : null;
    const priority = PRIORITIES[word.toLowerCase()];
    if (due) result.due_date = due;
    else if (priority) result.priority = priority;
    else if (/^#\p{L}[\p{L}\p{N}_-]*$/u.test(word)) {
      const name = word.slice(1);
      if (!result.categories.some((c) => c.toLowerCase() === name.toLowerCase())) result.categories.push(name);
    }
    else if (linearTicket(word)) result.tickets.push(word);
    else if (githubPr(word)) result.prs.push(word);
    else title.push(word);
  }
  const links = [...result.tickets.map(linearTicket), ...result.prs.map((url) => prName(githubPr(url)!))];
  result.title = title.join(" ") || links.join(" ");
  return result;
}
