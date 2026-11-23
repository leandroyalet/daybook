import type { Task } from "../api.ts";
import { linearTicket } from "./domain.ts";

/** Lower-cased and without accents, so "cafe" finds "Café". */
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * The words of a search, ready to match. A pasted Linear ticket link counts as
 * its ticket id.
 */
export function searchTerms(query: string): string[] {
  return query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => fold(linearTicket(word) ?? word));
}

/**
 * Full-text match: every term must appear somewhere in the task's title,
 * description, checklist or Linear ticket ids, in any case. Because terms match
 * anywhere in a word, a ticket is found by its full id or just its number:
 * "ENG-123", "eng-123" and "123" all find ENG-123.
 */
export function matchesSearch(task: Task, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const text = fold(
    [task.title, task.description, ...task.checklist.map((i) => i.title), ...task.tickets.map((t) => t.ticket)].join("\n"),
  );
  return terms.every((term) => text.includes(term));
}

/** The ids of the task's tickets that a term hits, so a card can show why it matched. */
export function matchedTickets(task: Task, terms: string[]): string[] {
  return task.tickets.map((t) => t.ticket).filter((id) => terms.some((term) => fold(id).includes(term)));
}
