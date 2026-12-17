import { Children, createContext, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { Icon } from "./icons.tsx";
import { dragWindow } from "./api.ts";
import type { Category, Goal, Task } from "./api.ts";
import { parseMarkdown } from "./lib/markdown.ts";
import type { Block, Inline } from "./lib/markdown.ts";

/** What cards can ask the app to do. Keyboard shortcuts in App call the same functions. */
export interface Actions {
  /** Completes or reopens the task. Keyboard only: with the mouse, cards are dragged to and from Done. */
  toggleTask(task: Task): void;
  /** Opens the task's details: every field plus its checklist. */
  editTask(task: Task): void;
  /** Opens the goal's board. */
  openGoal(goal: Goal): void;
}

/**
 * A board is a row of columns, each a stack of cards that show a title (and a
 * strip in the colour of each of its categories) and nothing else; the rest is one click away
 * in the details dialog.
 *
 * Cards are focusable and carry data-row/data-kind/data-id. The focused one is
 * the selection, and App's key handler reads those attributes.
 */
export function Board({ children }: { children: ReactNode }) {
  return <div className="board">{children}</div>;
}

/** The task being dragged. Kept here because browsers hide drag data until the drop. */
let dragged: number | null = null;

export function Column(props: {
  title: string;
  count?: number;
  /** How many of its tasks are past their due date. Cards do not show dates, so the column says. */
  overdue?: number;
  /** Makes the column a place to drop task cards. */
  onDropTask?: (taskId: number) => void;
  /** Adds a composer at the foot of the column; resolves to true once the task is saved. */
  onAdd?: (text: string) => Promise<boolean>;
  footer?: ReactNode;
  children?: ReactNode;
}) {
  const { title, count, overdue, onDropTask, onAdd, footer, children } = props;
  const [over, setOver] = useState(false);
  const cards = Children.toArray(children); // drops the nulls and falses of conditional rendering

  return (
    <section
      className={over ? "column drop" : "column"}
      data-column
      aria-label={title}
      onDragOver={(e) => {
        if (!onDropTask || dragged === null) return;
        e.preventDefault(); // this is what allows the drop
        e.dataTransfer.dropEffect = "move";
        setOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        if (onDropTask && dragged !== null) onDropTask(dragged);
        dragged = null;
      }}
    >
      <h2 className="column-title">
        <span className="name">{title}</span>
        {count !== undefined && count > 0 && <span className="count">{count}</span>}
        {overdue !== undefined && overdue > 0 && <span className="overdue">{overdue} overdue</span>}
      </h2>
      {cards.length > 0 && <ul className="cards">{cards}</ul>}
      {footer}
      {onAdd && <Composer onAdd={onAdd} />}
    </section>
  );
}

/** "+ Add a task" that turns into an input. Enter saves and stays open for the next one. */
function Composer({ onAdd }: { onAdd: (text: string) => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");

  if (!open) {
    return (
      <button className="ghost add" tabIndex={0} onClick={() => setOpen(true)}>
        <Icon name="plus" size={14} />
        Add a task
      </button>
    );
  }
  return (
    <form
      className="composer"
      onSubmit={async (e) => {
        e.preventDefault();
        if (text.trim() && (await onAdd(text))) setText("");
      }}
    >
      <input
        autoFocus
        value={text}
        placeholder="Task title…"
        aria-label="New task title"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            setText("");
            setOpen(false);
          }
        }}
        onBlur={() => {
          if (!text.trim()) setOpen(false);
        }}
      />
    </form>
  );
}

/** Space around the tilted copy, so its corners and shadow are not cut off. Matches .drag-ghost. */
const GHOST_MARGIN = 16;

/**
 * The picture that follows the pointer is a snapshot the browser takes when the
 * drag starts. To have it tilted, we hand it a tilted copy of the card, parked
 * off screen; the caller removes it once the snapshot is taken.
 */
function tiltedCopy(card: HTMLElement): HTMLElement {
  const copy = card.cloneNode(true) as HTMLElement;
  copy.removeAttribute("data-row"); // not a card the keyboard can select
  copy.style.viewTransitionName = "none"; // names must be unique on the page
  copy.style.width = `${card.offsetWidth}px`;
  const ghost = document.createElement("div");
  ghost.className = "drag-ghost";
  ghost.append(copy);
  document.body.append(ghost);
  return ghost;
}

export function TaskCard(props: {
  task: Task;
  categories: Category[];
  /** What to show under the title: only while a search is on, the task id, ticket ids and pull requests it matched. */
  tickets?: string[];
  actions: Actions;
}) {
  const { task, categories, tickets, actions } = props;
  const done = task.completed_at !== null;
  const [dragging, setDragging] = useState(false);
  return (
    <li
      className={`card${done ? " done" : ""}${dragging ? " dragging" : ""}`}
      // Names the card for view transitions, so it glides to its new place when the board changes.
      style={{ viewTransitionName: `task-${task.id}` }}
      data-row
      data-kind="task"
      data-id={task.id}
      tabIndex={0}
      draggable
      onDragStart={(e) => {
        dragged = task.id;
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", task.title); // WebKit will not start a drag without data
        const ghost = tiltedCopy(e.currentTarget);
        const box = e.currentTarget.getBoundingClientRect();
        e.dataTransfer.setDragImage(ghost, e.clientX - box.left + GHOST_MARGIN, e.clientY - box.top + GHOST_MARGIN);
        // A frame later, so the picture that follows the pointer is taken before the card fades.
        requestAnimationFrame(() => {
          ghost.remove();
          setDragging(dragged === task.id);
        });
      }}
      onDragEnd={() => {
        dragged = null;
        setDragging(false);
      }}
      onClick={() => actions.editTask(task)}
    >
      {categories.length > 0 && (
        <span className="labels">
          {categories.map((c) => (
            <span key={c.id} className="label" data-color={c.color} role="img" aria-label={c.name} title={c.name} />
          ))}
        </span>
      )}
      <span className="card-title">{task.title}</span>
      {tickets && tickets.length > 0 && <span className="card-tickets">{tickets.join(" · ")}</span>}
    </li>
  );
}

export function GoalCard({ goal, actions }: { goal: Goal; actions: Actions }) {
  return (
    <li className="card" data-row data-kind="goal" data-id={goal.id} tabIndex={0} onClick={() => actions.openGoal(goal)}>
      <span className="card-title">{goal.title}</span>
    </li>
  );
}

export function ProgressBar({ value }: { value: number }) {
  return (
    <span className="progress" role="progressbar" aria-label="Progress" aria-valuenow={value} aria-valuemin={0} aria-valuemax={100}>
      <span style={{ width: `${value}%` }} />
    </span>
  );
}

/**
 * A description as it reads: its Markdown turned into elements (never into HTML, so
 * nothing in it can act as markup). A link is not an anchor either, which would take
 * the whole window to the address; it asks `onOpen` to show it in the system's browser.
 */
export function Markdown({ text, onOpen }: { text: string; onOpen: (url: string) => void }) {
  const parsed = useMemo(() => parseMarkdown(text), [text]);

  const inline = (nodes: Inline[]): ReactNode =>
    nodes.map((n, i) =>
      n.kind === "text" ? n.text
      : n.kind === "break" ? <br key={i} />
      : n.kind === "code" ? <code key={i}>{n.text}</code>
      : n.kind !== "link" ? <n.kind key={i}>{inline(n.children)}</n.kind> // strong, em or del: the element of that name
      : (
        <span
          key={i}
          role="link"
          className="md-link"
          tabIndex={0}
          title={`Open in your browser\n${n.url}`}
          onClick={() => onOpen(n.url)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.metaKey || e.ctrlKey) return;
            e.preventDefault();
            onOpen(n.url);
          }}
        >
          {inline(n.children)}
        </span>
      ),
    );

  const blocks = (all: Block[]): ReactNode =>
    all.map((b, i) => {
      if (b.kind === "heading") {
        // Under the dialog's own title, so a description's top heading is a third-level one.
        const Tag = b.level === 1 ? "h3" : b.level === 2 ? "h4" : "h5";
        return <Tag key={i}>{inline(b.children)}</Tag>;
      }
      if (b.kind === "paragraph") return <p key={i}>{inline(b.children)}</p>;
      if (b.kind === "code") {
        return (
          <pre key={i}>
            <code>{b.text}</code>
          </pre>
        );
      }
      if (b.kind === "quote") return <blockquote key={i}>{blocks(b.blocks)}</blockquote>;
      if (b.kind === "rule") return <hr key={i} />;
      const items = b.items.map((item, j) => {
        // An item's opening words sit on the line of its bullet, not in a paragraph below it.
        const [first, ...rest] = item;
        return <li key={j}>{first?.kind === "paragraph" ? [inline(first.children), blocks(rest)] : blocks(item)}</li>;
      });
      return b.ordered ? (
        <ol key={i} start={b.start}>
          {items}
        </ol>
      ) : (
        <ul key={i}>{items}</ul>
      );
    });

  return <>{blocks(parsed)}</>;
}

/**
 * What went wrong with the last change, for the dialog on top to show. A modal
 * dialog covers and disables the rest of the page, so a message anywhere else
 * would go unseen.
 */
export const DialogError = createContext<string | null>(null);

/**
 * A note on tabIndex={0}, which buttons, checkboxes and sliders carry throughout:
 * WebKit on macOS leaves them out of the Tab order unless a system setting is on,
 * and an explicit tab stop puts them back.
 */

/**
 * The arrow keys within a group of buttons that share one tab stop: ← → move to
 * the neighbour, Home and End to the ends. Goes on the element around the buttons.
 */
export function roveKeys(e: KeyboardEvent<HTMLElement>) {
  const buttons = [...e.currentTarget.querySelectorAll<HTMLElement>("button")];
  const at = buttons.indexOf(document.activeElement as HTMLElement);
  const last = buttons.length - 1;
  const to =
    e.key === "ArrowRight" ? Math.min(at + 1, last)
    : e.key === "ArrowLeft" ? Math.max(at - 1, 0)
    : e.key === "Home" ? 0
    : e.key === "End" ? last
    : -1;
  if (to < 0) return;
  e.preventDefault();
  e.stopPropagation(); // on the board, the arrows would otherwise move between columns
  buttons[to]?.focus();
}

/** A choice of one, as a row of buttons. `quiet` is the smaller, plainer one that sits beside a main one. */
export function Tabs<T extends string>(props: {
  options: [T, string][];
  value: T;
  onChange: (value: T) => void;
  label?: string;
  quiet?: boolean;
}) {
  return (
    // One tab stop, on the tab that is showing; ← → move between them.
    <div
      className={props.quiet ? "tabs quiet" : "tabs"}
      role={props.label ? "group" : undefined}
      aria-label={props.label}
      onKeyDown={roveKeys}
    >
      {props.options.map(([value, label]) => (
        <button
          key={value}
          aria-pressed={value === props.value}
          tabIndex={value === props.value ? 0 : -1}
          onClick={() => props.onChange(value)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** Category chips as one group: Tab reaches the group, and the arrow keys move within it. */
export function Chips(props: {
  label: string;
  categories: Category[];
  pressed: (category: Category) => boolean;
  onToggle: (category: Category) => void;
}) {
  const [stop, setStop] = useState(0);
  const last = props.categories.length - 1;
  return (
    <div className="filters" role="group" aria-label={props.label} onKeyDown={roveKeys}>
      {props.categories.map((c, i) => (
        <button
          key={c.id}
          type="button"
          className="chip"
          data-color={c.color}
          aria-pressed={props.pressed(c)}
          tabIndex={i === Math.min(stop, last) ? 0 : -1}
          onFocus={() => setStop(i)}
          onClick={() => props.onToggle(c)}
        >
          {c.name}
        </button>
      ))}
    </div>
  );
}

/**
 * Native <dialog>: gives us a focus trap, Escape to close and a backdrop for free.
 * Its title stays at the top and its buttons at the foot; what is between them, in a
 * "dialog-body", scrolls when the dialog is taller than the window (see styles.css).
 * While `dirty`, Escape does not close it; it asks through onClose like every other way out.
 */
export function Modal(props: {
  title: string;
  dirty?: boolean;
  /** Wider than usual (the shortcut help), or of one set height (a task's details). */
  wide?: boolean;
  tall?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const error = useContext(DialogError);
  const alert = useRef<HTMLParagraphElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current!;
    if (!dialog.open) dialog.showModal();
    // Closing, not just unmounting, hands focus back to whatever had it before the dialog opened.
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);
  useEffect(() => {
    alert.current?.scrollIntoView({ block: "nearest" });
  }, [error]);
  return (
    <dialog
      ref={ref}
      className={props.wide ? "wide" : props.tall ? "tall" : undefined}
      aria-labelledby={titleId}
      // The event arrives a moment after the fact. A dialog that is open again by then was only
      // closed by the effect above being re-run (as React's StrictMode does), not by the user.
      onClose={() => {
        if (!ref.current?.open) props.onClose();
      }}
      onCancel={(e) => {
        if (!props.dirty) return;
        e.preventDefault(); // stays open; the owner decides whether the edits may go
        props.onClose();
      }}
      onMouseDown={(e) => {
        // A click on the backdrop closes. The backdrop reports the dialog as its target,
        // and so does the dialog's own padding, so only a click outside its box counts.
        if (e.target !== ref.current) return;
        const box = ref.current.getBoundingClientRect();
        const inside = e.clientX >= box.left && e.clientX <= box.right && e.clientY >= box.top && e.clientY <= box.bottom;
        if (inside) return;
        // The app's header is the window's title bar. Under the backdrop it still is: a press
        // there moves the window, and leaves the dialog alone.
        const header = document.querySelector("header")?.getBoundingClientRect();
        if (header && e.clientY < header.bottom) {
          if (e.button === 0) void dragWindow().catch(() => {});
          return;
        }
        props.onClose();
      }}
    >
      <h2 id={titleId}>{props.title}</h2>
      {error && (
        <p ref={alert} className="dialog-error" role="alert">
          {error}
        </p>
      )}
      {props.children}
    </dialog>
  );
}
