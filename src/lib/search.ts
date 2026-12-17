import type { Task } from "../api.ts";
import { githubPr, linearTicket, prName } from "./domain.ts";

/** Lower-cased and without accents, so "cafe" finds "Café". */
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * The words of a search, ready to match. A pasted Linear ticket link counts as
 * its ticket id, and a pasted pull request link as its pull request.
 */
export function searchTerms(query: string): string[] {
  return query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => fold(linearTicket(word) ?? githubPr(word) ?? word));
}

/** The task a term names by its id, written #42: 42. Null for any other term. */
const idOf = (term: string) => (/^#\d+$/.test(term) ? Number(term.slice(1)) : null);

/**
 * Full-text match: every term must appear somewhere in the task's title,
 * description, checklist, Linear ticket ids or pull requests, in any case.
 * Because terms match anywhere in a word, a ticket is found by its full id or
 * just its number: "ENG-123", "eng-123" and "123" all find ENG-123. A pull
 * request likewise: "daybook#12", "#12" and "12" all find acme/daybook#12.
 * A term written #42 also finds the task with the id 42; a bare 42 does not.
 */
export function matchesSearch(task: Task, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const text = fold(
    [task.title, task.description, ...task.checklist.map((i) => i.title), ...task.tickets.map((t) => t.ticket), ...task.prs.map((p) => p.pr)].join("\n"),
  );
  return terms.every((term) => idOf(term) === task.id || text.includes(term));
}

/** The task's id as it is shown, #42, when a term names it; so a card can show why it matched. */
export function matchedId(task: Task, terms: string[]): string[] {
  return terms.some((term) => idOf(term) === task.id) ? [`#${task.id}`] : [];
}

/** The ids of the task's tickets that a term hits, so a card can show why it matched. */
export function matchedTickets(task: Task, terms: string[]): string[] {
  return task.tickets.map((t) => t.ticket).filter((id) => terms.some((term) => fold(id).includes(term)));
}

/** The same for its pull requests, as they are shown (daybook#12). */
export function matchedPrs(task: Task, terms: string[]): string[] {
  return task.prs.filter((p) => terms.some((term) => fold(p.pr).includes(term))).map((p) => prName(p.pr));
}
