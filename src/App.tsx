import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { flushSync } from "react-dom";
import * as api from "./api.ts";
import type { Category, Goal, GoalInput, Task, TaskInput, TaskStatus } from "./api.ts";
import { DialogError } from "./components.tsx";
import type { Actions } from "./components.tsx";
import { CategoriesDialog, ConfirmDialog, GoalDialog, HelpDialog, TaskDialog } from "./dialogs.tsx";
import { formatDate, inSentence, toISODate, todayISO } from "./lib/dates.ts";
import { COLUMNS, columnOf, findCategory, linearTicket, nextColor } from "./lib/domain.ts";
import type { ColumnId } from "./lib/domain.ts";
import { parseQuickAdd } from "./lib/quickAdd.ts";
import { matchedTickets, matchesSearch, searchTerms } from "./lib/search.ts";
import { applyTheme, loadTheme, nextTheme } from "./theme.ts";
import { DashboardView, GoalBoardView, GoalsView } from "./views.tsx";

type View = { name: "dashboard" | "goals" } | { name: "goal"; id: number };

type Dialog =
  // `created`: categories made on the way to opening the dialog, still to be mentioned once it closes.
  // `tickets` and `checklist`: what a new task will get once it is saved and has an id to hang them on.
  | { kind: "task"; input: TaskInput; tickets?: string[]; checklist?: PendingItem[]; created?: string[] }
  | { kind: "goal"; input: GoalInput }
  | { kind: "categories" }
  | { kind: "help" }
  | null;

type PendingItem = { title: string; done: boolean };

/** A passing remark. With `undo`, it offers to put back what was just removed. */
interface Notice {
  text: string;
  undo?: boolean;
}

/**
 * Something removed that can be put back: a task, or a checklist item or ticket of
 * the task `taskId`. `what` is how it is named in a sentence.
 */
interface Removal {
  what: string;
  taskId: number;
  whole: boolean;
  restore: () => Promise<unknown>;
}

/** How many removals are remembered for undoing. They last until the app quits. */
const UNDO_LIMIT = 50;

/** A question to answer before something is lost; see ConfirmDialog. */
interface Confirm {
  title: string;
  message: string;
  action: string;
  back?: string;
  focus?: "action" | "back";
  onConfirm: () => void;
}

/** How long a notice stays before it clears itself. */
const NOTICE_MS = 6000;

const NAV: ["dashboard" | "goals", string][] = [
  ["dashboard", "Dashboard"],
  ["goals", "Goals"],
];

const rows = () => [...document.querySelectorAll<HTMLElement>("[data-row]")];

export default function App() {
  // SQLite is the source of truth: after every change we simply re-read everything.
  const [tasks, setTasks] = useState<Task[]>([]);
  const [goals, setGoals] = useState<Goal[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [view, setView] = useState<View>({ name: "dashboard" });
  const [dialog, setDialog] = useState<Dialog>(null);
  // Asked on top of whatever is open, so cancelling a delete leaves the task dialog and its edits as they were.
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** A passing remark on what just happened, e.g. what quick add understood. */
  const [notice, setNotice] = useState<Notice | null>(null);
  const say = (text: string, undo?: boolean) => setNotice({ text, undo });
  // Kept apart from the notice, so that no later remark can take the way back with it.
  const [removals, setRemovals] = useState<Removal[]>([]);
  const remember = (removal: Removal) => setRemovals((all) => [...all.slice(1 - UNDO_LIMIT), removal]);
  // What narrows the board: a search and one category. Kept here so Escape can
  // clear the search and a new task can be reported as hidden by either.
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<number | null>(null);
  const [today, setToday] = useState(todayISO);
  const [theme, setTheme] = useState(loadTheme);
  const [quick, setQuick] = useState("");
  const quickInput = useRef<HTMLInputElement>(null);

  // Selection is DOM focus on a card. These remember where it was so it can be
  // restored after a board re-renders or a dialog closes: by position, or by
  // task when the card itself moved to another column.
  const lastRow = useRef(-1);
  const restoreRow = useRef(-1);
  const restoreTask = useRef<number | null>(null);
  /** A task just added: Escape from the field it was typed in should land on its card. */
  const landOn = useRef<number | null>(null);
  /** A change is being saved. */
  const busy = useRef(false);

  const reload = useCallback(async () => {
    const [t, g, c] = await Promise.all([api.listTasks(), api.listGoals(), api.listCategories()]);
    const apply = () => {
      setTasks(t);
      setGoals(g);
      setCategories(c);
    };
    // A view transition lets the browser slide every card from where it was to
    // where it is now (see view-transition-name on the cards). Where there is
    // no support, motion is unwanted, or the window is hidden (in the tray),
    // the board simply updates.
    if (document.startViewTransition && !document.hidden && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const transition = document.startViewTransition(() => flushSync(apply));
      // A transition can still be skipped (the window gets hidden, another one starts);
      // the update is applied regardless, so that is nothing to report.
      transition.ready.catch(() => {});
      // The update itself runs a frame later. Wait for it, so whoever called has the new
      // board to work with: restoring the selection against the old one would lose it.
      await transition.updateCallbackDone;
    } else {
      apply();
    }
  }, []);

  /**
   * Runs a change, re-reads the data and reports failure instead of throwing.
   * One at a time: a key pressed twice, or a second Save, would act on a board
   * that is about to change, so whatever arrives before the re-read is dropped.
   */
  async function run(change: () => Promise<unknown>, keepRow = true): Promise<boolean> {
    if (busy.current) return false;
    busy.current = true;
    try {
      await change();
      if (keepRow) restoreRow.current = lastRow.current;
      await reload();
      setError(null);
      return true;
    } catch (e) {
      setError(String(e));
      // A change of several steps may have got part of the way; show what is really there.
      await reload().catch(() => {});
      return false;
    } finally {
      busy.current = false;
    }
  }

  useEffect(() => {
    reload()
      .catch((e) => setError(String(e)))
      .finally(() => setLoaded(true));
  }, [reload]);

  // "Today" can change while the app sits open overnight, in view or not.
  useEffect(() => {
    const refresh = () => setToday(todayISO());
    window.addEventListener("focus", refresh);
    const timer = setInterval(refresh, 60_000);
    return () => {
      window.removeEventListener("focus", refresh);
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    const remember = (e: FocusEvent) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>("[data-row]");
      if (row) lastRow.current = rows().indexOf(row);
    };
    document.addEventListener("focusin", remember);
    return () => document.removeEventListener("focusin", remember);
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    const all = rows();
    const added = all.findIndex((r) => r.dataset.kind === "task" && Number(r.dataset.id) === landOn.current);
    if (added >= 0) lastRow.current = added;
    landOn.current = null; // not on screen (filtered out, another view): then there is nowhere to land
    if (dialog || confirm) return;
    const moved = all.find((r) => r.dataset.kind === "task" && Number(r.dataset.id) === restoreTask.current);
    if (moved) moved.focus();
    else if (restoreRow.current >= 0) all[Math.min(restoreRow.current, all.length - 1)]?.focus();
    restoreRow.current = -1;
    restoreTask.current = null;
  }, [tasks, goals, dialog, confirm]);

  function go(next: View) {
    lastRow.current = -1;
    setQuery("");
    setFilter(null);
    setView(next);
  }

  /** Opens a dialog with a clean slate: an earlier error belongs to the board, not to it. */
  function openDialog(next: Dialog) {
    setError(null);
    setDialog(next);
  }

  function closeDialog() {
    restoreRow.current = lastRow.current;
    setError(null);
    // The dialog is going without a save, so nothing else will say that opening it made a category.
    if (dialog?.kind === "task" && dialog.created?.length) say(createdNotice(dialog.created));
    setDialog(null);
  }

  /** Closes a form dialog, asking first when it holds edits that were not saved. */
  function requestClose(dirty: boolean) {
    if (!dirty) return closeDialog();
    setError(null);
    // A saved task's tickets and checklist are written as they change; only its fields are at stake.
    const savedTask = dialog?.kind === "task" && dialog.input.id !== null;
    setConfirm({
      title: "Discard changes?",
      message: savedTask
        ? "Your edits to the fields have not been saved. Tickets and the checklist already are."
        : "Your edits have not been saved.",
      action: "Discard",
      back: "Keep editing",
      focus: "back",
      onConfirm: () => {
        setConfirm(null);
        closeDialog();
      },
    });
  }

  const createdNotice = (names: string[]) =>
    `Created ${names.length === 1 ? "category" : "categories"} ${names.map((n) => `"${n}"`).join(", ")}.`;

  function closeConfirm() {
    if (!dialog) restoreRow.current = lastRow.current;
    setError(null);
    setConfirm(null);
  }

  function cycleTheme() {
    const next = nextTheme(theme);
    applyTheme(next);
    setTheme(next);
  }

  // ---- actions ----

  const currentGoalId = view.name === "goal" ? view.id : null;

  /** A blank task: in the Inbox, and in the goal whose board is open. */
  const newTask = (patch: Partial<TaskInput> = {}): TaskInput => ({
    id: null,
    title: "",
    description: "",
    due_date: null,
    priority: "medium",
    status: "inbox",
    category_ids: [],
    goal_id: currentGoalId,
    ...patch,
  });

  const newGoal = (): GoalInput => ({
    id: null,
    title: "",
    description: "",
    target_date: null,
    status: "active",
    progress: null,
  });

  const actions: Actions = {
    toggleTask: (t) => void run(() => api.setTaskCompleted(t.id, t.completed_at === null)),
    editTask: (t) => openDialog({ kind: "task", input: t }),
    openGoal: (g) => go({ name: "goal", id: g.id }),
  };

  const editGoal = (g: Goal) => openDialog({ kind: "goal", input: g });

  /** Puts a task in a column: one of the lists, or Done. The selection follows the card. */
  function moveTask(taskId: number, column: ColumnId) {
    const task = tasks.find((t) => t.id === taskId);
    if (!task || columnOf(task) === column) return;
    void run(() => {
      restoreTask.current = taskId;
      return column === "done" ? api.setTaskCompleted(taskId, true) : api.setTaskStatus(taskId, column);
    });
  }

  /** A task goes at once, with no question, because it can be brought back whole. */
  async function deleteTask(task: Task) {
    if (!(await run(() => api.deleteTask(task.id)))) return;
    setDialog(null);
    remember({ what: `"${task.title}"`, taskId: task.id, whole: true, restore: () => api.restoreTask(task) });
    say(`Deleted "${task.title}".`, true);
  }

  /** Puts back the latest removal; asked again, the one before it. */
  async function undo() {
    const last = removals[removals.length - 1];
    if (!last || busy.current) return;
    const ok = await run(() => {
      if (last.whole) restoreTask.current = last.taskId; // the selection goes back to the task
      return last.restore();
    }, false);
    // Whether or not it worked: what cannot be put back now (its task has gone) never will be.
    setRemovals((all) => all.filter((r) => r !== last));
    if (ok && !dialog) say(`Restored ${last.what}.`);
  }

  // A goal or a category cannot be brought back, so these ask first, and Enter
  // answers "Cancel". Whatever dialog the question was asked from stays open
  // underneath, and closes only once its item is gone.
  function confirmDeleteGoal(id: number, title: string) {
    setError(null);
    setConfirm({
      title: "Delete goal?",
      action: "Delete",
      focus: "back",
      message: `The goal "${title}" will be deleted permanently. Its tasks are kept.`,
      onConfirm: async () => {
        if (await run(() => api.deleteGoal(id))) {
          setDialog(null);
          if (currentGoalId === id) go({ name: "goals" });
        }
        setConfirm(null);
      },
    });
  }

  /** Deleting a category takes its label off every task that has it, so it says how many. */
  function confirmDeleteCategory(category: Category) {
    const used = tasks.filter((t) => t.category_ids.includes(category.id)).length;
    setError(null);
    setConfirm({
      title: "Delete category?",
      action: "Delete",
      focus: "back",
      message:
        `The category "${category.name}" will be deleted permanently. ` +
        (used === 0 ? "No task uses it." : `${used === 1 ? "1 task loses" : `${used} tasks lose`} this label; the tasks are kept.`),
      onConfirm: () => {
        // The question goes first, so that focus is back in the Categories dialog when the row disappears.
        setConfirm(null);
        void run(() => api.deleteCategory(category.id));
      },
    });
  }

  /** Saves a task, then gives it Linear tickets and checklist items. Resolves to the task as it ended up. */
  async function saveTask(input: TaskInput, urls: string[], items: PendingItem[] = []): Promise<Task> {
    let saved = await api.saveTask(input);
    for (const url of urls) saved = await api.addTicketLink(saved.id, url);
    for (const item of items) {
      saved = await api.addChecklistItem(saved.id, item.title);
      if (item.done) saved = await api.setChecklistItemDone(saved.checklist[saved.checklist.length - 1].id, true);
    }
    return saved;
  }

  /** The categories for these names, creating the ones that do not exist yet. */
  async function resolveCategories(names: string[]): Promise<{ ids: number[]; created: string[] }> {
    const known = [...categories]; // grows as categories are created, so each gets its own colour
    const ids: number[] = [];
    const created: string[] = [];
    for (const name of names) {
      let category = findCategory(known, name);
      if (!category) {
        category = await api.saveCategory({ id: null, name, color: nextColor(known) });
        known.push(category);
        created.push(category.name);
      }
      ids.push(category.id);
    }
    return { ids, created };
  }

  // The category shown, unless it has been deleted since it was picked.
  const shownFilter = categories.some((c) => c.id === filter) ? filter : null;

  /**
   * Says what became of a new task. Cards show only a title, so this is the one
   * place to see what quick add understood, that a mistyped #name made a new
   * category, and that the task is saved even though the board is not showing it.
   */
  function addedNotice(task: Task, createdCategories: string[]): string {
    const facts = [`Added to ${COLUMNS.find((c) => c.id === task.status)!.title}`];
    if (task.due_date) facts.push(`due ${inSentence(formatDate(task.due_date, today))}`);
    if (task.priority !== "medium") facts.push(`${task.priority} priority`);
    for (const link of task.tickets) facts.push(link.ticket);
    for (const name of createdCategories) facts.push(`new category "${name}"`);
    const hiddenBy: string[] = [];
    if (view.name !== "goals") {
      if (!matchesSearch(task, searchTerms(query))) hiddenBy.push("search");
      if (shownFilter !== null && !task.category_ids.includes(shownFilter)) hiddenBy.push("category filter");
    }
    return `${facts.join(" · ")}.` + (hiddenBy.length > 0 ? ` Hidden by the current ${hiddenBy.join(" and ")}.` : "");
  }

  /** Saves a task typed as one line; each #name that matches no category creates it. */
  async function addTask(text: string, status: TaskStatus): Promise<boolean> {
    const { title, due_date, priority, categories: names, tickets } = parseQuickAdd(text, today);
    if (!title) {
      if (text.trim()) say("A task needs a title. That line had only tokens.");
      return false;
    }
    const done: { task?: Task; created: string[] } = { created: [] };
    const saved = await run(async () => {
      const { ids, created } = await resolveCategories(names);
      done.created = created;
      done.task = await saveTask(newTask({ title, due_date, priority, status, category_ids: ids }), tickets);
      landOn.current = done.task.id;
    }, false);
    if (saved && done.task) say(addedNotice(done.task, done.created));
    return saved;
  }

  /** Shift+Enter in quick add: the line becomes a task dialog to fill in, not a saved task. */
  async function openQuickDetails() {
    const { title, due_date, priority, categories: names, tickets } = parseQuickAdd(quick, today);
    // A #name that matches no category creates it here too; it then shows as chosen in the dialog.
    const found: { ids: number[]; created: string[] } = { ids: [], created: [] };
    const resolved = await run(async () => {
      Object.assign(found, await resolveCategories(names));
    }, false);
    if (!resolved) return;
    const input = newTask({ title, due_date, priority, category_ids: found.ids });
    openDialog({ kind: "task", input, tickets, created: found.created });
  }

  async function submitQuick(e: FormEvent) {
    e.preventDefault();
    if (await addTask(quick, "inbox")) setQuick("");
  }

  // ---- keyboard ----

  useEffect(() => {
    function moveRow(step: number) {
      const all = rows();
      if (all.length === 0) return;
      const current = all.indexOf(document.activeElement?.closest<HTMLElement>("[data-row]") as HTMLElement);
      const next = current < 0 ? (step > 0 ? 0 : all.length - 1) : current + step;
      const row = all[Math.max(0, Math.min(all.length - 1, next))];
      row.focus();
      row.scrollIntoView({ block: "nearest", inline: "nearest" });
    }

    /** Jumps to the top of the nearest column on that side that has something to select. */
    function moveColumn(step: number) {
      const columns = [...document.querySelectorAll<HTMLElement>("[data-column]")];
      const current = columns.indexOf(document.activeElement?.closest<HTMLElement>("[data-column]") as HTMLElement);
      for (let i = current < 0 && step < 0 ? columns.length - 1 : current + step; i >= 0 && i < columns.length; i += step) {
        const row = columns[i].querySelector<HTMLElement>("[data-row]");
        if (!row) continue;
        row.focus();
        row.scrollIntoView({ block: "nearest", inline: "nearest" });
        return;
      }
    }

    /** The keyboard's drag and drop: carries the task one column over. */
    function shiftTask(task: Task, step: number) {
      const target = COLUMNS[COLUMNS.findIndex((c) => c.id === columnOf(task)) + step];
      if (target) moveTask(task.id, target.id);
    }

    function onKey(e: KeyboardEvent) {
      const target = e.target as HTMLElement;
      const typing = target.matches("input:not([type='checkbox'], [type='range']), textarea, select");
      const mod = (e.metaKey || e.ctrlKey) && !e.altKey;
      const open = document.querySelectorAll<HTMLElement>("dialog[open]");
      const top = open.length > 0 ? open[open.length - 1] : null;

      // Undo. Where text is being typed the keys keep their usual meaning, and inside
      // a task's details they only reach what was removed from that task.
      if (mod && !e.shiftKey && e.key.toLowerCase() === "z" && !typing) {
        if (!e.repeat && (top ? dialogUndo : removals.length > 0)) {
          e.preventDefault();
          void undo();
        }
        return;
      }
      if (top) {
        // Cmd/Ctrl+Enter saves the dialog on top, wherever in it focus is. Its other keys are its own.
        if (mod && e.key === "Enter" && !e.repeat) top.querySelector<HTMLFormElement>("form[data-save]")?.requestSubmit();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (typing) {
        if (e.key === "Escape") {
          e.preventDefault(); // a search field would otherwise empty itself, and the results with it
          target.blur();
          // Out of the search, into its results; out of any other field, back to where the selection was.
          const all = rows();
          const index = target.matches("[data-search]") ? 0 : Math.max(0, Math.min(lastRow.current, all.length - 1));
          all[index]?.focus();
        }
        return;
      }

      const row = target.closest<HTMLElement>("[data-row]");
      const onButton = target.closest("button") !== null;
      const activates = (e.key === "Enter" || e.key === " ") && !onButton;
      const id = Number(row?.dataset.id);
      const task = row?.dataset.kind === "task" ? tasks.find((t) => t.id === id) : undefined;
      const goal = row?.dataset.kind === "goal" ? goals.find((g) => g.id === id) : undefined;
      const shownGoal = goals.find((g) => g.id === currentGoalId);
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const right = key === "l" || key === "ArrowRight";
      const left = key === "h" || key === "ArrowLeft";

      // A held key may walk the board, but it must not change it: one press, one change.
      const walking = !e.shiftKey && (left || right || key === "j" || key === "k" || key === "ArrowDown" || key === "ArrowUp");
      if (e.repeat && !walking) {
        if (row) e.preventDefault();
        return;
      }

      if (task && e.shiftKey && (left || right)) shiftTask(task, right ? 1 : -1);
      else if (task && (key === "x" || (activates && key === " "))) actions.toggleTask(task);
      else if (task && (key === "e" || (activates && key === "Enter"))) actions.editTask(task);
      else if (task && key === "o") {
        // Opens the task's ticket. With several, the one the search matched (it is the one
        // the card is showing), else the first.
        const matched = matchedTickets(task, searchTerms(query));
        const ticket = task.tickets.find((t) => matched.includes(t.ticket)) ?? task.tickets[0];
        if (ticket) void api.openTicketLink(ticket.id).catch((err) => setError(String(err)));
        else say("This task has no Linear ticket.");
      } else if (task && (key === "Backspace" || key === "Delete")) void deleteTask(task);
      else if (goal && activates) actions.openGoal(goal);
      else if (goal && key === "e") editGoal(goal);
      else if (goal && (key === "Backspace" || key === "Delete")) confirmDeleteGoal(goal.id, goal.title);
      else if (shownGoal && key === "e") editGoal(shownGoal);
      else if (key === "1") go({ name: "dashboard" });
      else if (key === "2") go({ name: "goals" });
      else if (key === "n") quickInput.current?.focus();
      else if (key === "/") {
        // Search lives on the boards; from the Goals screen it searches every task.
        if (view.name === "goals") flushSync(() => go({ name: "dashboard" }));
        const search = document.querySelector<HTMLInputElement>("[data-search]");
        search?.focus();
        search?.select();
      }
      // The category filter; with no categories yet, the button that makes some.
      else if (key === "c") document.querySelector<HTMLElement>(".toolbar .chip[tabindex='0'], [data-categories]")?.focus();
      else if (key === "g") openDialog({ kind: "goal", input: newGoal() });
      else if (key === "j" || key === "ArrowDown") moveRow(1);
      else if (key === "k" || key === "ArrowUp") moveRow(-1);
      else if (right) moveColumn(1);
      else if (left) moveColumn(-1);
      else if (key === "t") cycleTheme();
      else if (key === "?") openDialog({ kind: "help" });
      else if (key === "Escape" && error) setError(null);
      else if (key === "Escape" && query) setQuery("");
      else if (key === "Escape" && view.name === "goal") go({ name: "goals" });
      else return;
      e.preventDefault();
    }

    // Re-registered every render so the handler always sees current state.
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  // ---- render ----

  const shownGoal = view.name === "goal" ? goals.find((g) => g.id === view.id) : undefined;
  const board = {
    tasks,
    categories,
    today,
    query,
    onQuery: setQuery,
    filter: shownFilter,
    onFilter: setFilter,
    actions,
    onAdd: addTask,
    onMove: moveTask,
    onManageCategories: () => openDialog({ kind: "categories" }),
  };
  // The dialog edits a copy; the checklist and task counts are read live so they follow each change.
  const openTask = dialog?.kind === "task" ? tasks.find((t) => t.id === dialog.input.id) : undefined;
  // A new task has no id to attach tickets or checklist items to yet, so they wait in the dialog until it is saved.
  const pendingTickets = dialog?.kind === "task" && dialog.input.id === null ? (dialog.tickets ?? []) : [];
  const pendingItems = dialog?.kind === "task" && dialog.input.id === null ? (dialog.checklist ?? []) : [];
  const openGoal = dialog?.kind === "goal" ? goals.find((g) => g.id === dialog.input.id) : undefined;
  // In a task's details, undo reaches only the item or ticket last removed from that task.
  const lastRemoval = removals[removals.length - 1];
  const dialogUndo = openTask && !confirm && lastRemoval && !lastRemoval.whole && lastRemoval.taskId === openTask.id ? lastRemoval : undefined;

  return (
    <>
      <header>
        <nav>
          {NAV.map(([name, label], i) => (
            <button
              key={name}
              aria-current={view.name === name || (name === "goals" && view.name === "goal") ? "page" : undefined}
              title={`${label} (${i + 1})`}
              tabIndex={0}
              onClick={() => go({ name })}
            >
              {label}
            </button>
          ))}
        </nav>
        <form className="quick" onSubmit={submitQuick}>
          <input
            ref={quickInput}
            value={quick}
            onChange={(e) => setQuick(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && e.shiftKey) {
                e.preventDefault();
                void openQuickDetails();
              }
            }}
            placeholder={shownGoal ? `Add a task to "${shownGoal.title}"…` : "Add to the Inbox…  (N)   try: Call dentist @fri !high #health"}
            aria-label="Quick add task"
          />
        </form>
        <button title="Switch theme (T)" tabIndex={0} onClick={cycleTheme}>
          {theme === "system" ? "Auto" : theme === "light" ? "Light" : "Dark"}
        </button>
        <button title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts" tabIndex={0} onClick={() => openDialog({ kind: "help" })}>
          ?
        </button>
      </header>

      <main>
        {!loaded ? null : view.name === "dashboard" ? (
          <DashboardView {...board} />
        ) : view.name === "goals" ? (
          <GoalsView goals={goals} actions={actions} onNewGoal={() => openDialog({ kind: "goal", input: newGoal() })} />
        ) : shownGoal ? (
          <GoalBoardView {...board} goal={shownGoal} onBack={() => go({ name: "goals" })} onEdit={() => editGoal(shownGoal)} />
        ) : (
          <p className="empty">This goal no longer exists.</p>
        )}
      </main>

      {/* A dialog shows its own errors (see DialogError); down here they would sit under its backdrop. */}
      {error && !dialog && !confirm ? (
        <button className="toast error" role="alert" title="Dismiss (Esc)" tabIndex={0} onClick={() => setError(null)}>
          {error}
        </button>
      ) : (
        notice &&
        !dialog &&
        !confirm && (
          <p className="toast" role="status">
            {notice.text}
            {notice.undo && removals.length > 0 && (
              <button className="link" tabIndex={0} title="Bring it back (⌘Z or Ctrl+Z)" onClick={() => void undo()}>
                Undo
              </button>
            )}
          </p>
        )
      )}

      <DialogError.Provider value={confirm ? null : error}>
      {dialog?.kind === "task" && (
        <TaskDialog
          initial={dialog.input}
          goals={goals}
          categories={categories}
          checklist={
            openTask
              ? {
                  items: openTask.checklist,
                  onAdd: (title) => void run(() => api.addChecklistItem(openTask.id, title)),
                  onToggle: (item) => void run(() => api.setChecklistItemDone(item.id, !item.done)),
                  onRename: (item, title) => run(() => api.setChecklistItemTitle(item.id, title)),
                  onDelete: (item) =>
                    void run(() => api.deleteChecklistItem(item.id)).then((ok) => {
                      if (ok) remember({ what: `"${item.title}"`, taskId: openTask.id, whole: false, restore: () => api.restoreChecklistItem(item) });
                    }),
                }
              : dialog.input.id === null
                ? {
                    // Not saved yet, so not numbered yet: an item is known by its place in the list.
                    items: pendingItems.map((item, i) => ({ id: -1 - i, task_id: 0, ...item })),
                    onAdd: (title) => setDialog({ ...dialog, checklist: [...pendingItems, { title: title.trim(), done: false }] }),
                    onToggle: (item) =>
                      setDialog({
                        ...dialog,
                        checklist: pendingItems.map((p, i) => (-1 - i === item.id ? { ...p, done: !p.done } : p)),
                      }),
                    onRename: async (item, title) => {
                      setDialog({ ...dialog, checklist: pendingItems.map((p, i) => (-1 - i === item.id ? { ...p, title } : p)) });
                      return true;
                    },
                    onDelete: (item) => setDialog({ ...dialog, checklist: pendingItems.filter((_, i) => -1 - i !== item.id) }),
                  }
                : undefined
          }
          tickets={
            openTask
              ? {
                  links: openTask.tickets,
                  onAdd: (urls) =>
                    run(async () => {
                      for (const url of urls) await api.addTicketLink(openTask.id, url);
                    }),
                  onOpen: (link) => void api.openTicketLink(link.id).catch((e) => setError(String(e))),
                  onDelete: (link) =>
                    void run(() => api.deleteTicketLink(link.id)).then((ok) => {
                      if (ok) remember({ what: link.ticket, taskId: openTask.id, whole: false, restore: () => api.restoreTicketLink(link) });
                    }),
                }
              : dialog.input.id === null
                ? {
                    links: pendingTickets.map((url, i) => ({ id: -1 - i, task_id: 0, url, ticket: linearTicket(url) ?? url })),
                    onAdd: async (urls) => {
                      setDialog({ ...dialog, tickets: [...pendingTickets, ...urls] });
                      return true;
                    },
                    onDelete: (link) => setDialog({ ...dialog, tickets: pendingTickets.filter((url) => url !== link.url) }),
                  }
                : undefined
          }
          done={
            openTask && {
              since: openTask.completed_at && inSentence(formatDate(toISODate(new Date(openTask.completed_at)), today)),
              list: COLUMNS.find((c) => c.id === openTask.status)!.title,
              onToggle: () => actions.toggleTask(openTask),
            }
          }
          undo={dialogUndo && { text: `Removed ${dialogUndo.what}.`, onUndo: () => void undo() }}
          onClose={requestClose}
          onSave={async (input) => {
            let saved: Task | undefined;
            const ok = await run(async () => {
              saved = await saveTask(input, pendingTickets, pendingItems);
              restoreTask.current = saved.id; // the selection stays with the card, wherever the edit sent it
            });
            if (!ok) return;
            setDialog(null);
            if (input.id === null) {
              setQuick("");
              if (saved) say(addedNotice(saved, dialog.created ?? []));
            }
          }}
          onDelete={openTask && (() => void deleteTask(openTask))}
        />
      )}
      {dialog?.kind === "goal" && (
        <GoalDialog
          initial={dialog.input}
          goal={openGoal}
          onClose={requestClose}
          onSave={async (input) => {
            if (await run(() => api.saveGoal(input))) setDialog(null);
          }}
          onDelete={dialog.input.id === null ? undefined : () => confirmDeleteGoal(dialog.input.id!, dialog.input.title)}
        />
      )}
      {dialog?.kind === "categories" && (
        <CategoriesDialog
          categories={categories}
          nextColor={nextColor(categories)}
          onSave={(input) => run(() => api.saveCategory(input))}
          onDelete={confirmDeleteCategory}
          onClose={closeDialog}
        />
      )}
      {dialog?.kind === "help" && <HelpDialog onClose={closeDialog} />}
      </DialogError.Provider>
      {confirm && (
        <DialogError.Provider value={error}>
          <ConfirmDialog {...confirm} onClose={closeConfirm} />
        </DialogError.Provider>
      )}
    </>
  );
}
