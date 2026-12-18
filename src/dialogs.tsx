import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, RefObject } from "react";
import type {
  Category,
  McpStatus,
  CategoryInput,
  ChecklistItem,
  Goal,
  GoalInput,
  GoalStatus,
  Priority,
  PrLink,
  SessionLink,
  Task,
  TaskInput,
  TaskStatus,
  TicketLink,
} from "./api.ts";
import { Chips, Markdown, Modal, ProgressBar, roveKeys } from "./components.tsx";
import { Icon } from "./icons.tsx";
import type { IconName } from "./icons.tsx";
import { addDays, fromISODate, todayISO, toISODate } from "./lib/dates.ts";
import { COLORS, COLUMNS, claudeSession, githubPr, goalProgress, linearTicket, NOT_A_SESSION, NOT_FLAGS, prName, resumeCommand } from "./lib/domain.ts";
import type { SessionParts } from "./lib/domain.ts";
import { dayHeading, summaryMarkdown, summarySections, taskRefs } from "./lib/summary.ts";
import type { Scope } from "./lib/summary.ts";

/**
 * A task's checklist. On a saved task changes are written at once, independently of
 * the form's Save; on a new one they wait in the dialog and are saved with it.
 */
export interface ChecklistProps {
  items: ChecklistItem[];
  /** Resolves to true once the item is added. */
  onAdd: (title: string) => Promise<boolean>;
  onToggle: (item: ChecklistItem) => void;
  /** Resolves to true once the new text is saved. */
  onRename: (item: ChecklistItem, title: string) => Promise<boolean>;
  onDelete: (item: ChecklistItem) => void;
}

/**
 * A task's links of one kind: its Linear tickets, or its GitHub pull requests. On a
 * saved task changes are written at once, like the checklist; on a new one they wait
 * in the dialog and are attached when it is saved.
 */
export interface LinksProps<L> {
  links: L[];
  /** Attaches valid, not yet attached URLs; resolves to true once done. */
  onAdd: (urls: string[]) => Promise<boolean>;
  /** Opens the link in the system's browser. Absent until the link is saved. */
  onOpen?: (link: L) => void;
  onDelete: (link: L) => void;
}
export type TicketsProps = LinksProps<TicketLink>;
export type PrsProps = LinksProps<PrLink>;

/**
 * A task's Claude sessions. Like its links: written at once on a saved task, kept in
 * the dialog until Save on a new one.
 */
export interface SessionsProps {
  sessions: SessionLink[];
  /** Attaches a valid session the task does not have yet; resolves to true once done. */
  onAdd: (session: SessionParts) => Promise<boolean>;
  onDelete: (link: SessionLink) => void;
}

/** What tells one kind of link from another: how it is recognised, shown and talked about. */
interface LinkKind {
  legend: string;
  icon: IconName;
  /** What one of them is called in a sentence. */
  noun: string;
  example: string;
  /** What the address links to (ENG-123, acme/daybook#12), or null when it is not this kind of link. */
  parse: (url: string) => string | null;
  /** That, as it is shown. */
  show: (parsed: string) => string;
}

const TICKETS: LinkKind = {
  legend: "Linear tickets",
  icon: "ticket",
  noun: "Linear ticket",
  example: "https://linear.app/…/issue/ABC-123",
  parse: linearTicket,
  show: (ticket) => ticket,
};

const PRS: LinkKind = {
  legend: "Pull requests",
  icon: "gitPullRequest",
  noun: "GitHub pull request",
  example: "https://github.com/…/…/pull/123",
  parse: githubPr,
  show: prName,
};

/**
 * Removing a row takes the focused × with it. This puts focus on the × now in its
 * place (or the last one, or `fallback` when no row is left), so the keyboard
 * carries on from where it was. `list` goes on the rows' parent; `mark` is called
 * with the row's position as it is removed.
 */
function useFocusAfterRemoval(count: number, fallback: RefObject<HTMLElement | null>) {
  const list = useRef<HTMLUListElement>(null);
  const at = useRef(-1);
  const before = useRef(count);
  useEffect(() => {
    if (count < before.current && at.current >= 0) {
      const buttons = list.current?.querySelectorAll<HTMLElement>(".remove") ?? [];
      (buttons[Math.min(at.current, buttons.length - 1)] ?? fallback.current)?.focus();
    }
    at.current = -1;
    before.current = count;
  }, [count, fallback]);
  return { list, mark: (index: number) => void (at.current = index) };
}

/**
 * A name edited where it stands. Enter and leaving the field save it; Escape first
 * takes a half-typed change back. An emptied or refused name goes back to what it was.
 */
function EditableText(props: { value: string; label: string; className?: string; onSave: (text: string) => Promise<boolean> }) {
  const [text, setText] = useState(props.value);
  /** Escape took the typing back: the blur that follows must not save it. */
  const undone = useRef(false);
  // Follows what is saved, whoever saved it.
  useEffect(() => setText(props.value), [props.value]);

  async function save() {
    if (undone.current) return;
    const wanted = text.trim();
    if (wanted === props.value || !wanted || !(await props.onSave(wanted))) setText(props.value);
  }

  return (
    <input
      className={props.className}
      value={text}
      aria-label={props.label}
      onChange={(e) => {
        undone.current = false;
        setText(e.target.value);
      }}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) {
          e.preventDefault(); // saves here, and stays; it must not submit a form around it
          void save();
        }
        // With nothing to take back, Escape is left to close the dialog.
        if (e.key === "Escape" && text !== props.value) {
          e.preventDefault();
          undone.current = true;
          setText(props.value);
        }
      }}
    />
  );
}

/**
 * A description is written as Markdown and read as what it makes. One that has
 * something in it opens as it reads; Edit, a click or Enter turns it back into
 * its text, and Preview shows it again.
 */
/** The same day of the month `months` away, or that month's last day when it is shorter. */
function addMonths(day: string, months: number): string {
  const from = fromISODate(day);
  const first = new Date(from.getFullYear(), from.getMonth() + months, 1);
  const length = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  return toISODate(new Date(first.getFullYear(), first.getMonth(), Math.min(from.getDate(), length)));
}

/** Monday first, as narrow as the language has them. 2024-01-01 was a Monday. */
const WEEKDAYS = Array.from({ length: 7 }, (_, i) => {
  const day = new Date(2024, 0, 1 + i);
  return { short: day.toLocaleDateString(undefined, { weekday: "narrow" }), long: day.toLocaleDateString(undefined, { weekday: "long" }) };
});

/**
 * A day, or none. The button says which and opens a month to pick from: the arrow
 * keys move by day and by week, Page Up and Page Down by month, Enter picks,
 * Escape puts the month away. Backspace on the button clears the day.
 */
function DateField(props: { label: string; value: string | null; onChange: (day: string | null) => void }) {
  const today = todayISO();
  const [open, setOpen] = useState(false);
  /** The day the keys are on, which also decides the month shown. */
  const [day, setDay] = useState(props.value ?? today);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const month = useRef<HTMLDivElement>(null);
  /** The day was just moved to by a key (or the month just opened): focus goes with it. */
  const follow = useRef(false);
  const label = useId();

  // The month is laid over the dialog, not inside its scrolling body, which would cut it off:
  // under its button, or above it where there is no room below. Placed again whenever its
  // height may have changed (a month of five weeks or six) or what is behind it scrolled.
  useLayoutEffect(() => {
    if (!open) return;
    function place() {
      const box = month.current;
      const from = button.current?.getBoundingClientRect();
      if (!box || !from) return;
      const below = from.bottom + 4;
      const top = below + box.offsetHeight > innerHeight - 8 ? Math.max(8, from.top - 4 - box.offsetHeight) : below;
      box.style.top = `${top}px`;
      box.style.left = `${Math.max(8, Math.min(from.left, innerWidth - box.offsetWidth - 8))}px`;
    }
    place();
    addEventListener("resize", place);
    document.addEventListener("scroll", place, true);
    return () => {
      removeEventListener("resize", place);
      document.removeEventListener("scroll", place, true);
    };
  }, [open, day]);

  // The keys move the focus along with the day, into another month when it comes to that.
  // The two month buttons do not: pressed again and again, they keep the focus.
  useEffect(() => {
    if (!open || !follow.current) return;
    follow.current = false;
    root.current?.querySelector<HTMLElement>("[data-day][tabindex='0']")?.focus();
  }, [open, day]);

  function close() {
    setOpen(false);
    button.current?.focus();
  }
  function pick(value: string | null) {
    props.onChange(value);
    close();
  }

  const shown = fromISODate(day);
  const first = `${day.slice(0, 8)}01`;
  const blanks = (fromISODate(first).getDay() + 6) % 7;
  const length = new Date(shown.getFullYear(), shown.getMonth() + 1, 0).getDate();
  const text = props.value
    ? fromISODate(props.value).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" })
    : "No date";

  return (
    <div
      ref={root}
      className="field date"
      onBlur={() => {
        // Put away once focus has gone elsewhere. Looked at a frame later: changing month
        // replaces the day that had the focus, and the new one takes it only after that.
        requestAnimationFrame(() => {
          if (!root.current?.contains(document.activeElement)) setOpen(false);
        });
      }}
    >
      <span id={label}>{props.label}</span>
      <button
        ref={button}
        type="button"
        className={props.value ? "date-button" : "date-button unset"}
        tabIndex={0}
        aria-expanded={open}
        aria-label={`${props.label}: ${text}`}
        onClick={() => {
          setDay(props.value ?? today);
          follow.current = !open;
          setOpen(!open);
        }}
        onKeyDown={(e) => {
          if ((e.key === "Backspace" || e.key === "Delete") && props.value) props.onChange(null);
        }}
      >
        <Icon name="calendar" size={14} />
        {text}
      </button>
      {open && (
        <div
          ref={month}
          className="calendar"
          role="group"
          aria-labelledby={label}
          onKeyDown={(e) => {
            const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
            if (e.key === "Escape") close();
            else if (step !== undefined && (e.target as HTMLElement).matches("[data-day]")) setDay(addDays(day, step));
            else if (e.key === "PageUp") setDay(addMonths(day, -1));
            else if (e.key === "PageDown") setDay(addMonths(day, 1));
            else return;
            follow.current = e.key !== "Escape";
            // Handled here: Escape must not go on to close the dialog around the month.
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          <div className="calendar-head">
            <button type="button" tabIndex={0} aria-label="Previous month" onClick={() => setDay(addMonths(day, -1))}>
              <Icon name="chevronLeft" />
            </button>
            <span aria-live="polite">{shown.toLocaleDateString(undefined, { month: "long", year: "numeric" })}</span>
            <button type="button" tabIndex={0} aria-label="Next month" onClick={() => setDay(addMonths(day, 1))}>
              <Icon name="chevronRight" />
            </button>
          </div>
          <div className="calendar-days">
            {WEEKDAYS.map((w) => (
              <span key={w.long} className="weekday" title={w.long} aria-hidden="true">
                {w.short}
              </span>
            ))}
            {Array.from({ length }, (_, i) => {
              const date = addDays(first, i);
              return (
                <button
                  key={i}
                  type="button"
                  data-day
                  // One tab stop in the month; the arrow keys do the rest.
                  tabIndex={date === day ? 0 : -1}
                  className={date === today ? "today" : undefined}
                  style={i === 0 ? { gridColumnStart: blanks + 1 } : undefined}
                  aria-pressed={date === props.value}
                  aria-label={fromISODate(date).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}
                  onClick={() => pick(date)}
                >
                  {i + 1}
                </button>
              );
            })}
          </div>
          <div className="calendar-foot">
            <button type="button" tabIndex={0} onClick={() => pick(today)}>
              Today
            </button>
            {props.value && (
              <button type="button" tabIndex={0} onClick={() => pick(null)}>
                No date
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Description(props: { value: string; onChange: (text: string) => void; onOpenLink: (url: string) => void }) {
  const written = props.value.trim() !== "";
  const [editing, setEditing] = useState(!written);
  const area = useRef<HTMLTextAreaElement>(null);
  /** Editing was asked for from the preview: focus goes into the text, at its end. */
  const entering = useRef(false);
  const label = useId();
  const asText = editing || !written;

  useEffect(() => {
    if (!editing || !entering.current) return;
    entering.current = false;
    const field = area.current;
    field?.focus();
    field?.setSelectionRange(field.value.length, field.value.length);
  }, [editing]);

  function edit() {
    entering.current = true;
    setEditing(true);
  }

  return (
    <div className="field description">
      <span className="field-head">
        <span id={label}>Description</span>
        {written ? (
          <button type="button" className="link" tabIndex={0} onClick={() => (asText ? setEditing(false) : edit())}>
            {asText ? "Preview" : "Edit"}
          </button>
        ) : (
          <span>Markdown works here</span>
        )}
      </span>
      {asText ? (
        <textarea
          ref={area}
          rows={Math.min(14, Math.max(3, props.value.split("\n").length + 1))}
          value={props.value}
          aria-labelledby={label}
          onChange={(e) => props.onChange(e.target.value)}
        />
      ) : (
        <div
          className="markdown"
          tabIndex={0}
          role="group"
          aria-labelledby={label}
          title="Click or press Enter to edit"
          onClick={(e) => {
            // Not when the click was on a link, or was the end of selecting some of the text to copy.
            if ((e.target as HTMLElement).closest("[role='link']") || !getSelection()?.isCollapsed) return;
            edit();
          }}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget || e.key !== "Enter" || e.metaKey || e.ctrlKey) return;
            e.preventDefault();
            edit();
          }}
        >
          <Markdown text={props.value} onOpen={props.onOpenLink} />
        </div>
      )}
    </div>
  );
}

export function TaskDialog(props: {
  initial: TaskInput;
  goals: Goal[];
  categories: Category[];
  checklist?: ChecklistProps;
  tickets?: TicketsProps;
  prs?: PrsProps;
  sessions?: SessionsProps;
  /** When a saved task was created and last changed: each as it reads ("today, 9:41 AM") and in full, for the tooltip. */
  dates?: { created: [string, string]; updated: [string, string] };
  /** A saved task's place on the board: `since` is the day it was completed, null while it is pending. */
  done?: { since: string | null; list: string; onToggle: () => void };
  /** The item, ticket, pull request or session last removed from this task, which can be put back. */
  undo?: { text: string; onUndo: () => void };
  /** Opens a link from the description in the system's browser. */
  onOpenLink: (url: string) => void;
  /** `typed`: what was left in the add fields without being entered, to be saved along with the task. */
  onSave: (input: TaskInput, typed: { item: string; tickets: string[]; prs: string[]; sessions: SessionParts[] }) => void;
  onDelete?: () => void;
  /** Asked to close; `dirty` says there are edits that Save has not written. */
  onClose: (dirty: boolean) => void;
}) {
  const [form, setForm] = useState(props.initial);
  const set = (patch: Partial<TaskInput>) => setForm({ ...form, ...patch });
  // The text in "Add an item…" and in the two link fields. Kept here because, typed but
  // not entered, it is an unsaved edit like any other: Save takes it, closing asks first.
  const [item, setItem] = useState("");
  const [ticket, setTicket] = useState("");
  const [pr, setPr] = useState("");
  const [cwd, setCwd] = useState("");
  const [session, setSession] = useState("");
  const [flags, setFlags] = useState("");
  /** The link field Save found something in that is not a link of its kind. */
  const [refused, setRefused] = useState<"ticket" | "pr" | null>(null);
  /** Why Save would not take what is typed in the session fields. */
  const [refusedSession, setRefusedSession] = useState<string | null>(null);
  // On a new task, links and the checklist wait for Save too, so a change to any is an unsaved edit.
  const waiting =
    form.id === null
      ? JSON.stringify([
          props.tickets?.links.map((l) => l.url),
          props.prs?.links.map((l) => l.url),
          props.sessions?.sessions.map((s) => [s.cwd, s.session, s.flags]),
          props.checklist?.items.map((i) => [i.title, i.done]),
        ])
      : "";
  const [waitingAtOpen] = useState(waiting);
  const dirty =
    !sameFields(inOrder(form), inOrder(props.initial)) || waiting !== waitingAtOpen || [item, ticket, pr, cwd, session, flags].some((text) => text.trim() !== "");
  const close = () => props.onClose(dirty);
  // Offer active goals, plus whatever goal the task is already linked to.
  const goals = props.goals.filter((g) => g.status === "active" || g.id === props.initial.goal_id);

  function submit(e: FormEvent) {
    e.preventDefault();
    // What is typed in a link field must be links not yet attached; anything else is said
    // in that field, and nothing is saved until it is fixed or emptied.
    const tickets = typedLinks(TICKETS, ticket, props.tickets?.links ?? []);
    if (!tickets) return setRefused("ticket");
    const prs = typedLinks(PRS, pr, props.prs?.links ?? []);
    if (!prs) return setRefused("pr");
    // The same goes for a session: its directory and its id, or nothing at all.
    const sessions: SessionParts[] = [];
    if (cwd.trim() || session.trim() || flags.trim()) {
      const typed = claudeSession(cwd, session, flags);
      if (typeof typed === "string") return setRefusedSession(typed);
      if (!props.sessions?.sessions.some((s) => s.session === typed.session)) sessions.push(typed);
    }
    props.onSave(form, { item: item.trim(), tickets, prs, sessions });
  }

  return (
    <Modal title={form.id === null ? "New task" : `Task #${form.id}`} tall dirty={dirty} onClose={close}>
      {/* data-save: the form Cmd/Ctrl+Enter submits, from anywhere in the dialog (see App's key handler). */}
      <form data-save onSubmit={submit}>
        <div className="dialog-body">
          {/* The title is the dialog's heading: it needs no caption of its own. */}
          <div className="task-main">
          {/* As tall as its text: the heading is not cut short. The wrapper holds a hidden copy of
              the text, which gives the height; the field lies over it (see styles.css). */}
          <div className="task-title" data-text={form.title || "Title"}>
          <textarea
            rows={1}
            value={form.title}
            placeholder="Title"
            aria-label="Title"
            // One line of text, however many it takes to show: a pasted line break becomes a space.
            onChange={(e) => set({ title: e.target.value.replace(/\s*\n\s*/g, " ") })}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.metaKey || e.ctrlKey) return;
              e.preventDefault(); // as in a one-line field, Enter saves
              e.currentTarget.form?.requestSubmit();
            }}
            required
          />
          </div>
          <Description value={form.description} onChange={(description) => set({ description })} onOpenLink={props.onOpenLink} />
          <div className="fields">
            <DateField label="Due date" value={form.due_date} onChange={(due_date) => set({ due_date })} />
            <label>
              Priority
              <select value={form.priority} onChange={(e) => set({ priority: e.target.value as Priority })}>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </select>
            </label>
            <label>
              List
              <select value={form.status} onChange={(e) => set({ status: e.target.value as TaskStatus })}>
                {COLUMNS.filter((c) => c.id !== "done").map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Goal
              <select
                value={form.goal_id ?? ""}
                onChange={(e) => set({ goal_id: e.target.value ? Number(e.target.value) : null })}
              >
                <option value="">None</option>
                {goals.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.title}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {props.categories.length > 0 && (
            <div className="field">
              Categories
              <Chips
                label="Categories"
                categories={props.categories}
                pressed={(c) => form.category_ids.includes(c.id)}
                onToggle={(c) =>
                  set({
                    category_ids: form.category_ids.includes(c.id)
                      ? form.category_ids.filter((id) => id !== c.id)
                      : [...form.category_ids, c.id],
                  })
                }
              />
            </div>
          )}
          {props.dates && (
            <p className="hint task-dates">
              Created <span title={props.dates.created[1]}>{props.dates.created[0]}</span> · Updated{" "}
              <span title={props.dates.updated[1]}>{props.dates.updated[0]}</span>
            </p>
          )}
          </div>
          {/* Set apart from the fields beside them: on a saved task these are written at once, not by Save. */}
          {/* Focusable from code only: somewhere for focus to rest when the control that had it goes. */}
          <div className="instant" tabIndex={-1}>
            <p className="hint">
              {form.id === null
                ? "Tickets, pull requests, the checklist and sessions are saved with the task."
                : "These are saved as you change them. The other fields wait for Save."}
            </p>
            {props.done && (
              <p className="state">
                {props.done.since && (
                  <span>
                    {/* "Completed today", but "Completed on Mar 3". */}
                    Completed {/day$/.test(props.done.since) ? "" : "on "}
                    {props.done.since}. Reopening returns it to {props.done.list}.
                  </span>
                )}
                <button type="button" tabIndex={0} onClick={props.done.onToggle}>
                  {!props.done.since && <Icon name="check" size={14} />}
                  {props.done.since ? "Reopen" : "Mark as done"}
                </button>
              </p>
            )}
            {props.tickets && (
              <Links
                kind={TICKETS}
                {...props.tickets}
                text={ticket}
                refused={refused === "ticket"}
                onText={(text) => {
                  setTicket(text);
                  setRefused(null);
                }}
              />
            )}
            {props.prs && (
              <Links
                kind={PRS}
                {...props.prs}
                text={pr}
                refused={refused === "pr"}
                onText={(text) => {
                  setPr(text);
                  setRefused(null);
                }}
              />
            )}
            {props.checklist && <Checklist {...props.checklist} text={item} onText={setItem} />}
            {props.sessions && (
              <Sessions
                {...props.sessions}
                cwd={cwd}
                session={session}
                refused={refusedSession}
                onCwd={(text) => {
                  setCwd(text);
                  setRefusedSession(null);
                }}
                onSession={(text) => {
                  setSession(text);
                  setRefusedSession(null);
                }}
                flags={flags}
                onFlags={(text) => {
                  setFlags(text);
                  setRefusedSession(null);
                }}
              />
            )}
            {props.undo && (
              <p className="state" role="status">
                <span>{props.undo.text}</span>
                <button
                  type="button"
                  className="link"
                  tabIndex={0}
                  title="Put it back (⌘Z or Ctrl+Z)"
                  onClick={(e) => {
                    e.currentTarget.closest<HTMLElement>(".instant")?.focus(); // this button is about to go
                    props.undo!.onUndo();
                  }}
                >
                  Undo
                </button>
              </p>
            )}
          </div>
        </div>
        <DialogButtons onDelete={props.onDelete} onClose={close} />
      </form>
    </Modal>
  );
}

/** A task's fields with its categories in a fixed order: picking one off and on again is not an edit. */
const inOrder = (input: TaskInput) => ({ ...input, category_ids: [...input.category_ids].sort() });

/** Whether a form still holds what it was opened with. */
function sameFields(a: object, b: object): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function Checklist(props: ChecklistProps & { text: string; onText: (text: string) => void }) {
  const { items, onAdd, onToggle, onRename, onDelete, text } = props;
  const add = useRef<HTMLInputElement>(null);
  const removed = useFocusAfterRemoval(items.length, add);
  const percent = items.length ? Math.round((items.filter((i) => i.done).length / items.length) * 100) : 0;

  return (
    <fieldset className="checklist">
      <legend>
        <Icon name="listChecks" size={14} />
        Checklist
      </legend>
      {items.length > 0 && (
        <div className="checklist-progress">
          <span className="percent">{percent}%</span>
          <ProgressBar value={percent} />
        </div>
      )}
      <ul ref={removed.list}>
        {items.map((item, i) => (
          <li key={item.id} className={item.done ? "done" : undefined}>
            <input
              type="checkbox"
              tabIndex={0}
              aria-label={`Done: ${item.title}`}
              checked={item.done}
              onChange={() => onToggle(item)}
            />
            <EditableText className="item" value={item.title} label="Checklist item" onSave={(title) => onRename(item, title)} />
            <button
              type="button"
              className="remove"
              tabIndex={0}
              aria-label={`Remove "${item.title}"`}
              onClick={() => {
                removed.mark(i);
                onDelete(item);
              }}
            >
              <Icon name="x" size={14} />
            </button>
          </li>
        ))}
      </ul>
      <input
        ref={add}
        value={text}
        data-add-item
        placeholder="Add an item…"
        title="Add a checklist item (⌘I or Ctrl+I from anywhere in the dialog)"
        aria-label="Add a checklist item"
        onChange={(e) => props.onText(e.target.value)}
        onKeyDown={(e) => {
          // Plain Enter adds the item; it must not submit the task form around it.
          if (e.key !== "Enter" || e.metaKey || e.ctrlKey) return;
          e.preventDefault();
          if (!text.trim()) return;
          // Cleared only once it is saved: a refused or dropped add leaves the words to try again.
          void onAdd(text).then((added) => added && props.onText(""));
        }}
      />
    </fieldset>
  );
}

/** The words of a pasted or typed line, when every one of them is a link of that kind. */
function linkUrls(kind: LinkKind, text: string): string[] | null {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => kind.parse(w) !== null) ? words : null;
}

/** What Save takes from a link field: the links typed there that are not attached yet. Null when it holds something else. */
function typedLinks(kind: LinkKind, text: string, attached: { url: string }[]): string[] | null {
  if (!text.trim()) return [];
  const have = new Set(attached.map((l) => kind.parse(l.url)));
  return linkUrls(kind, text)?.filter((url) => !have.has(kind.parse(url))) ?? null;
}

/**
 * Attached links show only what they link to (ENG-123, daybook#12), and that is
 * the link. Pasting a link attaches it at once (several at a time too); typing
 * one enables the button, which names what it is about to attach.
 */
function Links<L extends { id: number; url: string }>(
  props: LinksProps<L> & { kind: LinkKind; text: string; refused: boolean; onText: (text: string) => void },
) {
  const { kind, links, onAdd, onOpen, onDelete, text } = props;
  const setText = props.onText;
  const name = (url: string) => kind.show(kind.parse(url)!);
  const [note, setNote] = useState<{ error: boolean; text: string } | null>(null);
  /** What was just attached, so its chip can announce itself. */
  const [fresh, setFresh] = useState<string[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const removed = useFocusAfterRemoval(links.length, input);
  const ready = linkUrls(kind, text);

  const notALink = { error: true, text: `That is not a ${kind.noun} link. It should look like ${kind.example}` };
  // Save found something in the field that is not a link: say so here, where it can be fixed.
  useEffect(() => {
    if (!props.refused) return;
    setNote(notALink);
    input.current?.focus();
  }, [props.refused]);

  async function attach(from: string) {
    const urls = linkUrls(kind, from);
    if (!urls) return setNote(notALink);
    const have = new Set(links.map((l) => kind.parse(l.url)));
    const repeated: string[] = [];
    const wanted = urls.filter((url) => {
      const parsed = kind.parse(url)!;
      if (have.has(parsed)) return repeated.push(name(url)), false;
      return have.add(parsed), true;
    });
    const already = repeated.length > 0 ? { error: false, text: `${[...new Set(repeated)].join(", ")} is already attached.` } : null;
    if (wanted.length > 0 && !(await onAdd(wanted))) return; // the app shows why; the text stays to be fixed
    setFresh(wanted.map(name));
    setText("");
    setNote(already);
    input.current?.focus();
  }

  return (
    <fieldset className="links">
      <legend>
        <Icon name={kind.icon} size={14} />
        {kind.legend}
      </legend>
      {links.length > 0 && (
        <ul ref={removed.list}>
          {links.map((link, i) => (
            <li key={link.id} className={fresh.includes(name(link.url)) ? "fresh" : undefined}>
              {onOpen ? (
                <button type="button" className="link" tabIndex={0} title={`Open in your browser\n${link.url}`} onClick={() => onOpen(link)}>
                  {name(link.url)}
                </button>
              ) : (
                <span title={link.url}>{name(link.url)}</span>
              )}
              <button
                type="button"
                className="remove"
                tabIndex={0}
                aria-label={`Remove ${name(link.url)}`}
                onClick={() => {
                  removed.mark(i);
                  onDelete(link);
                }}
              >
                <Icon name="x" size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="add">
        <input
          ref={input}
          value={text}
          placeholder={`Paste a ${kind.noun} link…`}
          aria-label={`Add a ${kind.noun} link`}
          aria-invalid={note?.error ?? false}
          onChange={(e) => {
            setText(e.target.value);
            setNote(null);
          }}
          onPaste={(e) => {
            // A pasted link needs no further step, unless it is being pasted into other text.
            const pasted = e.clipboardData.getData("text");
            const replacesAll = e.currentTarget.selectionEnd! - e.currentTarget.selectionStart! === text.length;
            if (!replacesAll || !linkUrls(kind, pasted)) return;
            e.preventDefault();
            void attach(pasted);
          }}
          onKeyDown={(e) => {
            // Plain Enter attaches the link; it must not submit the task form around it.
            if (e.key !== "Enter" || e.metaKey || e.ctrlKey) return;
            e.preventDefault();
            if (text.trim()) void attach(text);
          }}
        />
        <button type="button" tabIndex={0} disabled={!ready} onClick={() => void attach(text)}>
          {ready ? `Attach ${ready.map(name).join(", ")}` : "Attach"}
        </button>
      </div>
      <p className={note?.error ? "hint error-text" : "hint"} role="status">
        {note?.text}
      </p>
    </fieldset>
  );
}

/**
 * The Claude Code sessions that worked on the task. Each shows where it ran and its id,
 * and gives the line that resumes it in a terminal. The app never runs anything itself.
 */
function Sessions(
  props: SessionsProps & {
    cwd: string;
    session: string;
    flags: string;
    refused: string | null;
    onCwd: (text: string) => void;
    onSession: (text: string) => void;
    onFlags: (text: string) => void;
  },
) {
  const { sessions, onAdd, onDelete, cwd, session, flags } = props;
  const [note, setNote] = useState<{ error: boolean; text: string } | null>(null);
  const box = useRef<HTMLFieldSetElement>(null);
  const where = useRef<HTMLInputElement>(null);
  const which = useRef<HTMLInputElement>(null);
  const how = useRef<HTMLInputElement>(null);
  const removed = useFocusAfterRemoval(sessions.length, where);

  /** Says what is wrong in the field it is about. */
  function refuse(message: string) {
    setNote({ error: true, text: message });
    (message === NOT_A_SESSION ? which : message === NOT_FLAGS ? how : where).current?.focus();
  }
  // Save found the fields half filled or not valid: say so here, where it can be fixed.
  useEffect(() => {
    if (props.refused) refuse(props.refused);
  }, [props.refused]);

  async function attach() {
    const parts = claudeSession(cwd, session, flags);
    if (typeof parts === "string") return refuse(parts);
    const have = sessions.some((s) => s.session === parts.session);
    if (!have && !(await onAdd(parts))) return; // the app shows why; the text stays to be fixed
    props.onCwd("");
    props.onSession("");
    props.onFlags("");
    setNote(have ? { error: false, text: `${parts.session} is already attached.` } : null);
    where.current?.focus();
  }

  async function copy(link: SessionLink) {
    const copied = await copyText(resumeCommand(link.cwd, link.session, link.flags), box.current!);
    setNote(copied ? { error: false, text: "Copied. Paste it in a terminal to resume the session." } : { error: true, text: "The command could not be copied." });
  }

  // Plain Enter attaches the session; it must not submit the task form around it.
  const onEnter = (e: React.KeyboardEvent) => {
    if (e.key !== "Enter" || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    if (cwd.trim() || session.trim() || flags.trim()) void attach();
  };
  const wrong = note?.error ? (note.text === NOT_A_SESSION ? "session" : note.text === NOT_FLAGS ? "flags" : "cwd") : null;

  return (
    <fieldset className="links sessions" ref={box}>
      <legend>
        <Icon name="terminal" size={14} />
        Claude sessions
      </legend>
      {sessions.length > 0 && (
        <ul ref={removed.list}>
          {sessions.map((link, i) => (
            <li key={link.id}>
              <span className="where">{link.cwd}</span>
              <code>{link.session}</code>
              {link.flags && <code className="flags">{link.flags}</code>}
              <button
                type="button"
                className="copy"
                tabIndex={0}
                aria-label={`Copy the command that resumes ${link.session}`}
                title={`Copy the command that resumes it\n${resumeCommand(link.cwd, link.session, link.flags)}`}
                onClick={() => void copy(link)}
              >
                <Icon name="copy" size={14} />
              </button>
              <button
                type="button"
                className="remove"
                tabIndex={0}
                aria-label={`Remove the session ${link.session}`}
                onClick={() => {
                  removed.mark(i);
                  setNote(null);
                  onDelete(link);
                }}
              >
                <Icon name="x" size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="add">
        <input
          ref={where}
          value={cwd}
          placeholder="Working directory"
          aria-label="Working directory of the session"
          aria-invalid={wrong === "cwd"}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(e) => {
            props.onCwd(e.target.value);
            setNote(null);
          }}
          onKeyDown={onEnter}
        />
        <input
          ref={which}
          value={session}
          placeholder="Session ID"
          aria-label="Session ID"
          aria-invalid={wrong === "session"}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(e) => {
            props.onSession(e.target.value);
            setNote(null);
          }}
          onKeyDown={onEnter}
        />
        <input
          ref={how}
          value={flags}
          placeholder="Flags (optional)"
          title="Options added after the session ID, such as --model opus"
          aria-label="Flags for the claude command, optional"
          aria-invalid={wrong === "flags"}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(e) => {
            props.onFlags(e.target.value);
            setNote(null);
          }}
          onKeyDown={onEnter}
        />
        <button type="button" tabIndex={0} disabled={!cwd.trim() || !session.trim()} onClick={() => void attach()}>
          Add
        </button>
      </div>
      <p className={note?.error ? "hint error-text" : "hint"} role="status">
        {note?.text}
      </p>
    </fieldset>
  );
}

export function GoalDialog(props: {
  initial: GoalInput;
  /** The saved goal, when there is one, for its task counts. */
  goal?: Goal;
  /** Opens a link from the description in the system's browser. */
  onOpenLink: (url: string) => void;
  onSave: (input: GoalInput) => void;
  onDelete?: () => void;
  /** Asked to close; `dirty` says there are edits that Save has not written. */
  onClose: (dirty: boolean) => void;
}) {
  const [form, setForm] = useState(props.initial);
  const set = (patch: Partial<GoalInput>) => setForm({ ...form, ...patch });
  const dirty = !sameFields(form, props.initial);
  const close = () => props.onClose(dirty);

  const fromTasks = props.goal ? (goalProgress({ ...props.goal, progress: null }) ?? 0) : 0;

  function submit(e: FormEvent) {
    e.preventDefault();
    props.onSave(form);
  }

  return (
    <Modal title={form.id === null ? "New goal" : "Goal"} dirty={dirty} onClose={close}>
      <form data-save onSubmit={submit}>
        <div className="dialog-body">
          <label>
            Title
            <input value={form.title} onChange={(e) => set({ title: e.target.value })} required />
          </label>
          <Description value={form.description} onChange={(description) => set({ description })} onOpenLink={props.onOpenLink} />
          <div className="fields">
            <DateField label="Target date" value={form.target_date} onChange={(target_date) => set({ target_date })} />
            <label>
              Status
              <select value={form.status} onChange={(e) => set({ status: e.target.value as GoalStatus })}>
                <option value="active">Active</option>
                <option value="completed">Completed</option>
                <option value="archived">Archived</option>
              </select>
            </label>
          </div>
          {props.goal && props.goal.task_total > 0 && (
            <p className="goal-facts">
              {props.goal.task_done} of {props.goal.task_total} tasks done
              {form.progress === null && (
                <>
                  <ProgressBar value={fromTasks} />
                  <span className="percent">{fromTasks}%</span>
                </>
              )}
            </p>
          )}
          <label className="inline">
            <input
              type="checkbox"
              tabIndex={0}
              checked={form.progress !== null}
              onChange={(e) => set({ progress: e.target.checked ? 0 : null })}
            />
            Set progress by hand instead of from linked tasks
          </label>
          {form.progress !== null && (
            <label className="inline">
              <input
                type="range"
                tabIndex={0}
                min={0}
                max={100}
                step={5}
                value={form.progress}
                onChange={(e) => set({ progress: Number(e.target.value) })}
                aria-label="Progress"
              />
              <span className="percent">{form.progress}%</span>
            </label>
          )}
        </div>
        <DialogButtons onDelete={props.onDelete} onClose={close} />
      </form>
    </Modal>
  );
}

/** Categories are saved as they are edited, like checklist items; there is no Save button. */
export function CategoriesDialog(props: {
  categories: Category[];
  /** The colour a new category starts with. */
  nextColor: string;
  onSave: (input: CategoryInput) => Promise<boolean>;
  onDelete: (category: Category) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  // The dialog would otherwise open with the first category's name selected for renaming.
  const fresh = useRef<HTMLInputElement>(null);
  useEffect(() => fresh.current?.focus(), []);
  const removed = useFocusAfterRemoval(props.categories.length, fresh);

  return (
    <Modal title="Categories" onClose={props.onClose}>
      <div className="dialog-body">
        {props.categories.length === 0 && <p className="empty">No categories yet.</p>}
        <ul className="categories" ref={removed.list}>
          {props.categories.map((c, i) => (
            <CategoryRow
              key={c.id}
              category={c}
              onSave={props.onSave}
              onDelete={() => {
                removed.mark(i);
                props.onDelete(c);
              }}
            />
          ))}
        </ul>
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim()) return;
            void props.onSave({ id: null, name, color: props.nextColor }).then((saved) => saved && setName(""));
          }}
        >
          <input
            ref={fresh}
            value={name}
            placeholder="New category…"
            aria-label="New category name"
            onChange={(e) => setName(e.target.value)}
          />
          <button type="submit" tabIndex={0}>
            Add
          </button>
        </form>
      </div>
      <div className="buttons">
        <span className="spacer" />
        <button type="button" tabIndex={0} onClick={props.onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}

function CategoryRow(props: { category: Category; onSave: (input: CategoryInput) => Promise<boolean>; onDelete: () => void }) {
  const { category } = props;

  return (
    <li>
      <EditableText value={category.name} label="Category name" onSave={(name) => props.onSave({ ...category, name })} />
      {/* One tab stop, on the colour in use; ← → move along the row. */}
      <span className="swatches" role="group" aria-label={`Colour of ${category.name}`} onKeyDown={roveKeys}>
        {COLORS.map((color) => (
          <button
            key={color}
            type="button"
            className="swatch"
            data-color={color}
            aria-label={color}
            aria-pressed={color === category.color}
            tabIndex={color === category.color ? 0 : -1}
            onClick={() => void props.onSave({ ...category, color })}
          />
        ))}
      </span>
      <button type="button" className="remove" tabIndex={0} aria-label={`Delete ${category.name}`} onClick={props.onDelete}>
        <Icon name="x" size={14} />
      </button>
    </li>
  );
}

function DialogButtons(props: { onDelete?: () => void; onClose: () => void }) {
  return (
    <div className="buttons">
      {props.onDelete && (
        <button type="button" className="danger" tabIndex={0} onClick={props.onDelete}>
          Delete
        </button>
      )}
      <span className="spacer" />
      <button type="button" tabIndex={0} onClick={props.onClose}>
        Cancel
      </button>
      <button type="submit" className="primary" tabIndex={0}>
        Save
      </button>
    </div>
  );
}

/** A question asked before something is lost. The buttons name what each one does. */
export function ConfirmDialog(props: {
  title: string;
  message: string;
  /** The button that goes ahead, e.g. "Delete". */
  action: string;
  /** The button that backs out; "Cancel" unless said otherwise. */
  back?: string;
  /** Which button Enter presses when the question appears; the one that goes ahead unless said otherwise. */
  focus?: "action" | "back";
  onConfirm: () => void;
  onClose: () => void;
}) {
  const first = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false); // a second press must not repeat the action
  useEffect(() => first.current?.focus(), []);
  const onBack = props.focus === "back";
  return (
    <Modal title={props.title} onClose={props.onClose}>
      <div className="dialog-body">
        <p>{props.message}</p>
        {/* ← → move between the two answers, as Tab does. */}
      </div>
      <div className="buttons" onKeyDown={roveKeys}>
        <span className="spacer" />
        <button type="button" tabIndex={0} ref={onBack ? first : undefined} onClick={props.onClose}>
          {props.back ?? "Cancel"}
        </button>
        <button
          type="button"
          className="danger"
          tabIndex={0}
          ref={onBack ? undefined : first}
          disabled={busy}
          onClick={() => {
            setBusy(true);
            props.onConfirm();
          }}
        >
          {props.action}
        </button>
      </div>
    </Modal>
  );
}

const SHORTCUTS: [string, [string, string][]][] = [
  [
    "Getting around",
    [
      ["1 2 3", "Dashboard, Goals, Progress (on a goal's board, that goal's progress)"],
      ["J K or ↓ ↑", "Move between cards"],
      ["H L or ← →", "Move between columns"],
      ["F or /", "Search tasks: text, a Linear ticket by id or number (ENG-123, 123), or a pull request (daybook#12). Enter or ↓ goes to the results"],
      ["C", "Category filter (← → between categories, Space to pick)"],
      ["Tab", "Every button and checkbox; ← → within chips, colours, tabs and a question's two answers"],
      ["Esc", "Leave a field, dismiss an error, clear the search, close a dialog, go back"],
    ],
  ],
  [
    "Tasks",
    [
      ["N", "Add a task to the Inbox: the search field becomes quick add (Enter saves, Shift+Enter opens details, Esc back to search)"],
      ["Enter or E", "Open the selected task"],
      ["X or Space", "Complete or reopen it"],
      ["Shift + ← →", "Move it to the next column (H and L work too)"],
      ["O", "Open its Linear ticket in the browser (the one a search matched, else its first); with no ticket, its pull request"],
      ["Backspace", "Delete it at once (Delete works too)"],
      ["⌘/Ctrl + Z", "Undo the last move, completion or delete. Again for the one before"],
    ],
  ],
  [
    "In a task's details",
    [
      ["⌘/Ctrl + Enter", "Save, from anywhere in the dialog"],
      ["⌘/Ctrl + I", "Go to “Add an item…” in the checklist"],
      ["⌘/Ctrl + Z", "Put back the checklist item, ticket, pull request or session just removed"],
    ],
  ],
  [
    "Goals",
    [
      ["G", "New goal"],
      ["Enter", "Open the selected goal's board"],
      ["E", "Open its details"],
      ["Backspace", "Delete it, after asking"],
    ],
  ],
  [
    "Progress",
    [
      ["3", "Burnup chart of every task; on a goal's board, of that goal's tasks"],
      ["← →", "On the chart: the point before, the point after (Home, End: the first, the last)"],
      ["Esc", "From a goal's progress, back to its board"],
    ],
  ],
  [
    "Day summary",
    [
      ["D", "What was done today, with Next actions and Waiting for as they are now"],
      ["← →", "The day before, the day after (never past today)"],
      ["C", "Copy it as Markdown, for a standup or a comment"],
    ],
  ],
  [
    "Daybook",
    [
      ["⌘/Ctrl + ,", "Settings: the MCP server and its port"],
      ["T", "Switch theme (system, light, dark)"],
      ["?", "Show this help"],
    ],
  ],
];

export function HelpDialog({ onClose }: { onClose: () => void }) {
  // Opened at its top: the dialog would otherwise start at its only button, which is at the foot.
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => top.current?.focus(), []);
  return (
    <Modal title="Keyboard shortcuts" wide onClose={onClose}>
      <div className="dialog-body">
        <div className="shortcuts" ref={top} tabIndex={-1}>
          {SHORTCUTS.map(([group, keys]) => (
            <section key={group}>
              <h3>{group}</h3>
              <dl>
                {keys.map(([key, what]) => (
                  <div key={key}>
                    <dt>{key}</dt>
                    <dd>{what}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
        <p className="hint">
          Quick add understands <code>@today</code> <code>@tomorrow</code> <code>@fri</code>{" "}
          <code>@2026-03-01</code> for the due date, <code>!high</code> <code>!low</code> for priority and{" "}
          <code>#name</code> for a category (a new name creates one; several are fine). A pasted Linear ticket or GitHub pull request
          link is attached to the task. Descriptions are Markdown: <code># heading</code> <code>**bold**</code>{" "}
          <code>*italic*</code> <code>`code`</code> <code>- list</code> <code>1. list</code> <code>&gt; quote</code>{" "}
          <code>[text](https://…)</code>.
        </p>
      </div>
      <div className="buttons">
        <span className="spacer" />
        <button type="button" tabIndex={0} onClick={onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}

/** Puts text on the clipboard. `within` is where a stand-in field may go if the webview refuses the direct way. */
async function copyText(text: string, within: HTMLElement): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Some webviews only copy what is selected. Inside the dialog, since everything outside an open one is inert.
    const field = document.createElement("textarea");
    field.value = text;
    field.style.cssText = "position: fixed; opacity: 0";
    within.append(field);
    const before = document.activeElement as HTMLElement | null;
    field.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      field.remove();
      before?.focus();
    }
  }
}

/**
 * A day at a glance, to read out or paste: what was completed on it, then Next actions
 * and Waiting for as they are now. ← → change the day, C copies it as Markdown.
 */
export function SummaryDialog(props: {
  today: string;
  /** The board's tasks; the day's completed ones are asked for here, since the board holds only the recent ones. */
  tasks: Task[];
  scope: Scope;
  loadDone: (day: string) => Promise<Task[]>;
  /** Reports what went wrong, or with null that it no longer is. */
  onError: (message: string | null) => void;
  onClose: () => void;
}) {
  const { today, tasks, scope, loadDone, onError } = props;
  const [day, setDay] = useState(today);
  const [done, setDone] = useState<{ day: string; tasks: Task[] } | null>(null);
  const [copied, setCopied] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  // Opened at its top, as the help is: the dialog would otherwise start at a button in its foot.
  useEffect(() => body.current?.focus(), []);

  useEffect(() => {
    let current = true;
    loadDone(day).then(
      (found) => current && setDone({ day, tasks: found }),
      (e) => current && onError(String(e)),
    );
    return () => {
      current = false;
    };
  }, [day, loadDone, onError]);

  // Nothing of another day is shown under this one's name while its own is on the way.
  const loaded = done?.day === day;
  const sections = summarySections(tasks, loaded ? done.tasks : [], scope);
  const heading = dayHeading(day, today);

  function move(step: number) {
    const next = addDays(day, step);
    if (next > today) return;
    setCopied(false);
    onError(null);
    setDay(next);
  }

  async function copy() {
    if (!loaded || !body.current) return;
    const ok = await copyText(summaryMarkdown(heading, sections), body.current);
    setCopied(ok);
    onError(ok ? null : "The summary could not be copied to the clipboard.");
  }

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowLeft") move(-1);
      else if (e.key === "ArrowRight") move(1);
      else if (e.key.toLowerCase() === "c") {
        if (!e.repeat) void copy();
      } else return;
      e.preventDefault();
    }
    // Registered again every render, so the handler works on the day now shown.
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  return (
    <Modal title={heading} onClose={props.onClose}>
      <div className="dialog-body summary" ref={body} tabIndex={-1}>
        {sections.map((section, i) => (
          <section key={section.title}>
            <h3>{section.title}</h3>
            {i === 0 && !loaded ? null : section.tasks.length === 0 ? (
              <p className="none">None</p>
            ) : (
              <ul>
                {section.tasks.map((task) => {
                  const refs = taskRefs(task);
                  return (
                    <li key={task.id}>
                      <span>{task.title}</span>
                      {refs.length > 0 && <span className="refs">{refs.join(" · ")}</span>}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        ))}
      </div>
      <div className="buttons">
        <button type="button" tabIndex={0} title="The day before (←)" aria-label="The day before" onClick={() => move(-1)}>
          <Icon name="chevronLeft" />
        </button>
        <button
          type="button"
          tabIndex={0}
          title="The day after (→)"
          aria-label="The day after"
          // Not `disabled`: the button keeps the focus it may have, and so its place in the Tab order.
          aria-disabled={day === today}
          onClick={() => move(1)}
        >
          <Icon name="chevronRight" />
        </button>
        <span className="spacer" />
        <span className="copied" role="status">
          {copied && "Copied"}
        </span>
        <button type="button" tabIndex={0} title="Copy as Markdown (C)" onClick={() => void copy()}>
          Copy
        </button>
        <button type="button" tabIndex={0} onClick={props.onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}

/**
 * What the user sets. For now one thing: the MCP server, through which an agent on this
 * computer reads tasks and adds or updates them. It is off until turned on here.
 * Both the switch and the port are saved as they change, like a task's checklist.
 */
export function SettingsDialog(props: {
  load: () => Promise<McpStatus>;
  /** Saves the switch and the port as typed; a port that is not one is refused. */
  save: (enabled: boolean, port: string) => Promise<McpStatus>;
  /** Reports what went wrong, or with null that it no longer is. */
  onError: (message: string | null) => void;
  onClose: () => void;
}) {
  const { load, save, onError } = props;
  const [mcp, setMcp] = useState<McpStatus | null>(null);
  const [port, setPort] = useState("");
  const [copied, setCopied] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const portId = useId();

  /** Shows the server as it now is, with whatever keeps it from running. */
  const show = (now: McpStatus) => {
    setMcp(now);
    setPort(String(now.port));
    onError(now.error);
  };
  useEffect(() => {
    load().then(show, (e) => onError(String(e)));
    // Once, on opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!mcp) return <Modal title="Settings" onClose={props.onClose}>{null}</Modal>;

  const apply = (enabled: boolean) => {
    setCopied(false);
    // Refused (not a port): the message says so, and the saved port stays as it was.
    save(enabled, port).then(show, (e) => onError(String(e)));
  };
  const address = `http://127.0.0.1:${mcp.port}/mcp`;

  return (
    <Modal title="Settings" onClose={props.onClose}>
      <div className="dialog-body settings" ref={body}>
        <h3>MCP server</h3>
        <p className="hint">
          Lets an agent on this computer read your tasks and add or update them. It listens on this computer only, and nothing can
          be deleted through it.
        </p>
        <div className="setting">
          <span id={`${portId}-server`}>Server</span>
          <button
            type="button"
            className="toggle"
            role="switch"
            aria-checked={mcp.enabled}
            aria-labelledby={`${portId}-server`}
            tabIndex={0}
            onClick={() => apply(!mcp.enabled)}
          />
          <span className="state-word">{mcp.enabled ? "On" : "Off"}</span>
        </div>
        <div className="setting">
          <label htmlFor={portId}>Port</label>
          <input
            id={portId}
            className="port"
            inputMode="numeric"
            value={port}
            onChange={(e) => setPort(e.target.value)}
            // Saved on leaving the field or on Enter, as a checklist item's new name is.
            onBlur={() => port.trim() !== String(mcp.port) && apply(mcp.enabled)}
            onKeyDown={(e) => e.key === "Enter" && port.trim() !== String(mcp.port) && apply(mcp.enabled)}
            aria-describedby={`${portId}-range`}
          />
          <span id={`${portId}-range`} className="range">
            1024 to 65535
          </span>
        </div>
        {/* Always there, so it can be given to an agent before the server is turned on. */}
        <div className="setting">
          <span>Address</span>
          <code>{address}</code>
          <button
            type="button"
            className="ghost"
            tabIndex={0}
            onClick={() =>
              void copyText(address, body.current!).then((ok) => {
                setCopied(ok);
                onError(ok ? null : "The address could not be copied to the clipboard.");
              })
            }
          >
            Copy
          </button>
          <span className="copied" role="status">
            {copied && "Copied"}
          </span>
        </div>
      </div>
      <div className="buttons">
        <span className="spacer" />
        <button type="button" tabIndex={0} onClick={props.onClose}>
          Close
        </button>
      </div>
    </Modal>
  );
}
