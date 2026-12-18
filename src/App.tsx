import { Icon } from "./icons.tsx";
import type { IconName } from "./icons.tsx";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { flushSync } from "react-dom";
import * as api from "./api.ts";
import type { Category, Goal, GoalInput, Task, TaskInput, TaskStatus } from "./api.ts";
import { DialogError } from "./components.tsx";
import type { Actions } from "./components.tsx";
import { CategoriesDialog, ConfirmDialog, GoalDialog, HelpDialog, SettingsDialog, SummaryDialog, TaskDialog } from "./dialogs.tsx";
import { formatDate, inSentence, toISODate, todayISO } from "./lib/dates.ts";
import { COLUMNS, DONE_DAYS, columnOf, findCategory, githubPr, linearTicket, nextColor, prName } from "./lib/domain.ts";
import type { SessionParts } from "./lib/domain.ts";
import type { ColumnId } from "./lib/domain.ts";
import { parseQuickAdd } from "./lib/quickAdd.ts";
import { matchedTickets, matchesSearch, searchTerms } from "./lib/search.ts";
import { applyTheme, loadTheme, nextTheme } from "./theme.ts";
import { ProgressView } from "./progress.tsx";
import { DashboardView, GoalBoardView, GoalsView } from "./views.tsx";

/** `progress` shows every task, or with `goalId` one goal's. */
type View = { name: "dashboard" | "goals" } | { name: "goal"; id: number } | { name: "progress"; goalId: number | null };

type Dialog =
  // `created`: categories made on the way to opening the dialog, still to be mentioned once it closes.
  // `tickets`, `prs` and `checklist`: what a new task will get once it is saved and has an id to hang them on.
  | { kind: "task"; input: TaskInput; tickets?: string[]; prs?: string[]; sessions?: PendingSession[]; checklist?: PendingItem[]; created?: string[] }
  | { kind: "goal"; input: GoalInput }
  | { kind: "categories" }
  | { kind: "help" }
  | { kind: "summary" }
  | { kind: "settings" }
  | null;

type PendingItem = { title: string; done: boolean };
type PendingSession = SessionParts;

/** A passing remark. With `undo`, it offers to take back the change it reports. */
interface Notice {
  text: string;
  undo?: Change;
}

/**
 * A change that can be taken back: a task deleted, moved or completed, or a
 * checklist item, ticket, pull request or session removed from the task `taskId`.
 */
interface Change {
  taskId: number;
  /** About the task as a whole, so the selection goes back to its card; false for something inside it. */
  whole: boolean;
  /** What to say once it is taken back. */
  undone: string;
  /** For something inside a task: what was done, said beside the Undo in that task's details. */
  did?: string;
  revert: () => Promise<unknown>;
}

/** How many changes are remembered for undoing. They last until the app quits. */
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

const NAV: [View, string, IconName][] = [
  [{ name: "dashboard" }, "Dashboard", "squareKanban"],
  [{ name: "goals" }, "Goals", "target"],
  [{ name: "progress", goalId: null }, "Progress", "chartLine"],
];

/** A moment as the task's details show it: its day as it reads in a sentence with the time ("today, 9:41 AM"), and the full local date and time. */
const readStamp = (stamp: string, today: string): [string, string] => {
  const at = new Date(stamp);
  const time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return [`${inSentence(formatDate(toISODate(at), today))}, ${time}`, at.toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" })];
};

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
  const say = (text: string, undo?: Change) => setNotice({ text, undo });
  // Kept apart from the notice, so that no later remark can take the way back with it.
  const [changes, setChanges] = useState<Change[]>([]);
  const remember = (change: Change) => setChanges((all) => [...all.slice(1 - UNDO_LIMIT), change]);
  // What narrows the board: a search and one category. Kept here so Escape can
  // clear the search and a new task can be reported as hidden by either.
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<number | null>(null);
  // The database hands over the completed tasks of the last few days, or all of
  // them when asked, and for a search, which finds a task however old it is.
  const [allDone, setAllDone] = useState(false);
  const [olderDone, setOlderDone] = useState(0);
  const everyDone = allDone || searchTerms(query).length > 0;
  const doneDays = useRef<number | null>(DONE_DAYS);
  doneDays.current = everyDone ? null : DONE_DAYS;
  const [today, setToday] = useState(todayISO);
  const [theme, setTheme] = useState(loadTheme);
  const [quick, setQuick] = useState("");
  const quickInput = useRef<HTMLInputElement>(null);
  // The header has one field: it searches unless asked to add a task. Each mode keeps its own text.
  const [mode, setMode] = useState<"search" | "add">("search");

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
  /** The change being saved closes the dialog it was made in (Save, Delete). */
  const closing = useRef(false);

  const reload = useCallback(async () => {
    const days = doneDays.current;
    const [t, g, c, older] = await Promise.all([
      api.listTasks(days),
      api.listGoals(),
      api.listCategories(),
      days === null ? 0 : api.countOlderDone(days),
    ]);
    const apply = () => {
      setTasks(t);
      setOlderDone(older);
      setGoals(g);
      setCategories(c);
    };
    // A view transition lets the browser slide every card from where it was to
    // where it is now (see view-transition-name on the cards). Where there is
    // no support, motion is unwanted, or the window is hidden (in the tray),
    // the board simply updates. So it does under a dialog that stays open: the
    // sliding cards are drawn above everything, the dialog included.
    const covered = document.querySelector("dialog[open]") !== null && !closing.current;
    if (document.startViewTransition && !document.hidden && !covered && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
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
    // Again whenever the completed tasks wanted change.
  }, [reload, everyDone]);

  // An agent may change the data through the MCP server; the board then shows it without being asked.
  useEffect(() => {
    const listening = api.onChanged(() => void reload().catch((e) => setError(String(e))));
    return () => void listening.then((stop) => stop());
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
    setAllDone(false);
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
        ? "Your edits to the fields have not been saved. Tickets, pull requests and the checklist already are."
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
    toggleTask: (t) => void placeTask(t, () => api.setTaskCompleted(t.id, t.completed_at === null)),
    editTask: (t) => openDialog({ kind: "task", input: t }),
    openGoal: (g) => go({ name: "goal", id: g.id }),
  };

  const editGoal = (g: Goal) => openDialog({ kind: "goal", input: g });

  /** A link in a description, shown in the system's browser. */
  const openLink = (url: string) => void api.openLink(url).catch((e) => setError(String(e)));

  /** Puts a task in a column: one of the lists, or Done. The selection follows the card. */
  function moveTask(taskId: number, column: ColumnId) {
    const task = tasks.find((t) => t.id === taskId);
    if (!task || columnOf(task) === column) return;
    void placeTask(task, () => {
      restoreTask.current = taskId;
      return column === "done" ? api.setTaskCompleted(taskId, true) : api.setTaskStatus(taskId, column);
    });
  }

  /** Moves, completes or reopens a task, remembering where it was so that undo can put it back there. */
  async function placeTask(task: Task, change: () => Promise<unknown>) {
    if (!(await run(change))) return;
    const was = task.completed_at === null ? COLUMNS.find((c) => c.id === task.status)!.title : "Done";
    remember({
      taskId: task.id,
      whole: true,
      undone: `"${task.title}" is back in ${was}.`,
      revert: () => api.placeTask(task.id, task.status, task.completed_at),
    });
  }

  /** A task goes at once, with no question, because it can be brought back whole. */
  async function deleteTask(task: Task) {
    closing.current = true;
    const deleted = await run(() => api.deleteTask(task.id));
    closing.current = false;
    if (!deleted) return;
    setDialog(null);
    const change = { taskId: task.id, whole: true, undone: `Restored "${task.title}".`, revert: () => api.restoreTask(task) };
    remember(change);
    say(`Deleted "${task.title}".`, change);
  }

  /** Takes back the latest change (or the one given); asked again, the one before it. */
  async function undo(change = changes[changes.length - 1]) {
    if (!change || busy.current) return;
    const ok = await run(() => {
      if (change.whole) restoreTask.current = change.taskId; // the selection goes back to the task
      return change.revert();
    }, false);
    // Whether or not it worked: what cannot be taken back now (its task has gone) never will be.
    setChanges((all) => all.filter((c) => c !== change));
    if (ok && !dialog) say(change.undone);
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
        closing.current = true;
        const deleted = await run(() => api.deleteGoal(id));
        closing.current = false;
        if (deleted) {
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
        (used === 0 ? "No task uses it." : `${used === 1 ? "1 task loses" : `${used} tasks lose`} this category; the tasks are kept.`),
      onConfirm: () => {
        // The question goes first, so that focus is back in the Categories dialog when the row disappears.
        setConfirm(null);
        void run(() => api.deleteCategory(category.id));
      },
    });
  }

  /** Saves a task, then gives it Linear tickets, pull requests and checklist items. Resolves to the task as it ended up. */
  async function saveTask(
    input: TaskInput,
    urls: string[],
    prs: string[] = [],
    items: PendingItem[] = [],
    sessions: PendingSession[] = [],
  ): Promise<Task> {
    let saved = await api.saveTask(input);
    for (const url of urls) saved = await api.addTicketLink(saved.id, url);
    for (const url of prs) saved = await api.addPrLink(saved.id, url);
    for (const s of sessions) saved = await api.addSessionLink(saved.id, s.cwd, s.session, s.flags);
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
    for (const link of task.prs) facts.push(prName(link.pr));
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
    const { title, due_date, priority, categories: names, tickets, prs } = parseQuickAdd(text, today);
    if (!title) {
      if (text.trim()) say("A task needs a title. That line had only tokens.");
      return false;
    }
    const done: { task?: Task; created: string[] } = { created: [] };
    const saved = await run(async () => {
      const { ids, created } = await resolveCategories(names);
      done.created = created;
      done.task = await saveTask(newTask({ title, due_date, priority, status, category_ids: ids }), tickets, prs);
      landOn.current = done.task.id;
    }, false);
    if (saved && done.task) say(addedNotice(done.task, done.created));
    return saved;
  }

  /** Shift+Enter in quick add: the line becomes a task dialog to fill in, not a saved task. */
  async function openQuickDetails() {
    const { title, due_date, priority, categories: names, tickets, prs } = parseQuickAdd(quick, today);
    // A #name that matches no category creates it here too; it then shows as chosen in the dialog.
    const found: { ids: number[]; created: string[] } = { ids: [], created: [] };
    const resolved = await run(async () => {
      Object.assign(found, await resolveCategories(names));
    }, false);
    if (!resolved) return;
    const input = newTask({ title, due_date, priority, category_ids: found.ids });
    openDialog({ kind: "task", input, tickets, prs, created: found.created });
  }

  async function submitQuick(e: FormEvent) {
    e.preventDefault();
    if (mode === "search") return; // Enter in a search goes to its results (see the field)
    if (await addTask(quick, "inbox")) setQuick("");
  }

  /** The board a search belongs on: search lives on the boards, not on the Goals or Progress screens. */
  function searchBoard(): View | null {
    if (view.name === "goals") return { name: "dashboard" };
    if (view.name === "progress") return view.goalId !== null ? { name: "goal", id: view.goalId } : { name: "dashboard" };
    return null;
  }

  /** Puts the header field in a mode and the caret in it. A search started away from a board opens the board first. */
  function focusField(next: "search" | "add") {
    const board = next === "search" ? searchBoard() : null;
    flushSync(() => {
      if (board) go(board);
      setMode(next);
    });
    quickInput.current?.focus();
    if (next === "search") quickInput.current?.select();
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
        if (!e.repeat && (top ? dialogUndo : changes.length > 0)) {
          e.preventDefault();
          void undo();
        }
        return;
      }
      if (top) {
        // Cmd/Ctrl+Enter saves the dialog on top, wherever in it focus is. Its other keys are its own.
        if (mod && e.key === "Enter" && !e.repeat) top.querySelector<HTMLFormElement>("form[data-save]")?.requestSubmit();
        // Cmd/Ctrl+I goes straight to the checklist's "Add an item…", which is otherwise many Tabs away.
        if (mod && !e.shiftKey && e.key.toLowerCase() === "i") {
          const add = top.querySelector<HTMLElement>("[data-add-item]");
          if (add) e.preventDefault();
          add?.focus();
        }
        return;
      }
      // Cmd/Ctrl+, opens the settings, as it does in most apps, from a text field too.
      if (mod && !e.shiftKey && e.key === ",") {
        e.preventDefault();
        if (!e.repeat) openDialog({ kind: "settings" });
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
        const pr = task.prs[0];
        if (ticket) void api.openTicketLink(ticket.id).catch((err) => setError(String(err)));
        else if (pr) void api.openPrLink(pr.id).catch((err) => setError(String(err)));
        else say("This task has no Linear ticket or pull request.");
      } else if (task && (key === "Backspace" || key === "Delete")) void deleteTask(task);
      else if (goal && activates) actions.openGoal(goal);
      else if (goal && key === "e") editGoal(goal);
      else if (goal && (key === "Backspace" || key === "Delete")) confirmDeleteGoal(goal.id, goal.title);
      else if (shownGoal && key === "e") editGoal(shownGoal);
      else if (key === "1") go({ name: "dashboard" });
      else if (key === "2") go({ name: "goals" });
      // From a goal's board, that goal's progress; from anywhere else, every task's.
      else if (key === "3") go({ name: "progress", goalId: currentGoalId });
      else if (key === "n") focusField("add");
      else if (key === "f" || key === "/") focusField("search");
      // The category filter; with no categories yet, the button that makes some.
      else if (key === "c") document.querySelector<HTMLElement>(".toolbar .chip[tabindex='0'], [data-categories]")?.focus();
      else if (key === "g") openDialog({ kind: "goal", input: newGoal() });
      else if (key === "d") openDialog({ kind: "summary" });
      else if (key === "j" || key === "ArrowDown") moveRow(1);
      else if (key === "k" || key === "ArrowUp") moveRow(-1);
      else if (right) moveColumn(1);
      else if (left) moveColumn(-1);
      else if (key === "t") cycleTheme();
      else if (key === "?") openDialog({ kind: "help" });
      else if (key === "Escape" && error) setError(null);
      else if (key === "Escape" && query) setQuery("");
      else if (key === "Escape" && view.name === "goal") go({ name: "goals" });
      else if (key === "Escape" && view.name === "progress" && view.goalId !== null) go({ name: "goal", id: view.goalId });
      else return;
      e.preventDefault();
    }

    // Re-registered every render so the handler always sees current state.
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  // ---- render ----

  const shownGoal = view.name === "goal" ? goals.find((g) => g.id === view.id) : undefined;
  const progressGoal = view.name === "progress" ? goals.find((g) => g.id === view.goalId) : undefined;
  const terms = searchTerms(query);
  const found = tasks.filter((t) => (shownFilter === null || t.category_ids.includes(shownFilter)) && matchesSearch(t, terms)).length;
  const board = {
    tasks,
    categories,
    today,
    query,
    allDone,
    onAllDone: setAllDone,
    olderDone,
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
  const pendingPrs = dialog?.kind === "task" && dialog.input.id === null ? (dialog.prs ?? []) : [];
  const pendingSessions = dialog?.kind === "task" && dialog.input.id === null ? (dialog.sessions ?? []) : [];
  const pendingItems = dialog?.kind === "task" && dialog.input.id === null ? (dialog.checklist ?? []) : [];
  const openGoal = dialog?.kind === "goal" ? goals.find((g) => g.id === dialog.input.id) : undefined;
  // In a task's details, undo reaches only the item, ticket, pull request or session last removed from that task.
  const lastChange = changes[changes.length - 1];
  const dialogUndo = openTask && !confirm && lastChange && !lastChange.whole && lastChange.taskId === openTask.id ? lastChange : undefined;

  return (
    <>
      {/* The header stands in for the title bar: dragging its empty parts moves the window, a double click zooms it.
          The quick-add field stops short of the full width to leave a stretch to take hold of. */}
      <header data-tauri-drag-region>
        <nav data-tauri-drag-region>
          {NAV.map(([to, label, icon], i) => (
            <button
              key={to.name}
              aria-current={view.name === to.name || (to.name === "goals" && view.name === "goal") ? "page" : undefined}
              title={`${label} (${i + 1})`}
              aria-label={label}
              tabIndex={0}
              onClick={() => go(to)}
            >
              <Icon name={icon} />
            </button>
          ))}
        </nav>
        <form className="quick" data-mode={mode} onSubmit={submitQuick}>
          {/* What the field does. Both stay in sight, so adding a task is never a hidden turn of the search. */}
          <div className="modes" role="group" aria-label="What the field does">
            <button
              type="button"
              aria-pressed={mode === "search"}
              title="Search (F)"
              aria-label="Search"
              tabIndex={0}
              onClick={() => focusField("search")}
            >
              <Icon name="search" size={14} />
            </button>
            <button
              type="button"
              aria-pressed={mode === "add"}
              title="Add a task (N)"
              aria-label="Add a task"
              tabIndex={0}
              onClick={() => focusField("add")}
            >
              <Icon name="plus" size={14} />
            </button>
          </div>
          <input
            ref={quickInput}
            data-search={mode === "search" ? "" : undefined}
            value={mode === "search" ? query : quick}
            onChange={(e) => {
              if (mode === "add") return setQuick(e.target.value);
              // Typed into from the Goals or Progress screen: the search opens the board it narrows.
              const to = searchBoard();
              if (to) go(to);
              setQuery(e.target.value);
            }}
            onKeyDown={(e) => {
              if (mode === "add") {
                if (e.key === "Enter" && e.shiftKey) {
                  e.preventDefault();
                  void openQuickDetails();
                }
                // Escape leaves the field (see the keyboard handler) and hands it back to the search.
                if (e.key === "Escape") setMode("search");
                return;
              }
              // Into the results, keeping the search. Escape leaves the field too; on the board it clears.
              if (e.key !== "Enter" && e.key !== "ArrowDown") return;
              e.preventDefault();
              document.querySelector<HTMLElement>("[data-row]")?.focus();
            }}
            // Left with nothing typed, it is a search again; a line not yet added waits where it is.
            onBlur={() => mode === "add" && !quick.trim() && setMode("search")}
            placeholder={mode === "search" ? "Search…  (F)" : shownGoal ? `Add a task to "${shownGoal.title}"…` : "Add to the Inbox…  (N)"}
            aria-label={mode === "search" ? "Search tasks" : "Quick add task"}
          />
          {mode === "search" && terms.length > 0 && (
            <>
              <span className="found" role="status">
                {found === 0 ? "No matches" : found === 1 ? "1 match" : `${found} matches`}
              </span>
              <button
                type="button"
                className="clear"
                title="Clear the search (Esc)"
                aria-label="Clear the search"
                tabIndex={0}
                onClick={() => {
                  setQuery("");
                  quickInput.current?.focus();
                }}
              >
                <Icon name="x" size={14} />
              </button>
            </>
          )}
        </form>
        <button
          className="theme"
          title={`Theme: ${theme === "system" ? "follows the system" : theme}. Switch (T)`}
          aria-label={`Theme: ${theme === "system" ? "follows the system" : theme}. Switch`}
          tabIndex={0}
          onClick={cycleTheme}
        >
          <Icon name={theme === "system" ? "monitor" : theme === "light" ? "sun" : "moon"} />
        </button>
        <button title="Settings (⌘, or Ctrl+,)" aria-label="Settings" tabIndex={0} onClick={() => openDialog({ kind: "settings" })}>
          <Icon name="settings" />
        </button>
        <button title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts" tabIndex={0} onClick={() => openDialog({ kind: "help" })}>
          <Icon name="keyboard" />
        </button>
      </header>

      <main>
        {!loaded ? null : view.name === "dashboard" ? (
          <DashboardView {...board} />
        ) : view.name === "goals" ? (
          <GoalsView goals={goals} actions={actions} onNewGoal={() => openDialog({ kind: "goal", input: newGoal() })} />
        ) : view.name === "progress" ? (
          view.goalId !== null && !progressGoal ? (
            <p className="empty">This goal no longer exists.</p>
          ) : (
            // Another goal, or every task, is another opening: it starts again from Last 30 days, projection off.
            <ProgressView
              key={view.goalId ?? "all"}
              tasks={tasks}
              goal={progressGoal}
              today={today}
              load={api.listTasks}
              onError={setError}
              onBack={() => view.goalId !== null && go({ name: "goal", id: view.goalId })}
            />
          )
        ) : shownGoal ? (
          <GoalBoardView
            {...board}
            goal={shownGoal}
            onBack={() => go({ name: "goals" })}
            onEdit={() => editGoal(shownGoal)}
            onProgress={() => go({ name: "progress", goalId: shownGoal.id })}
          />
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
            {notice.undo && changes.includes(notice.undo) && (
              <button className="link" tabIndex={0} title="Bring it back (⌘Z or Ctrl+Z)" onClick={() => void undo(notice.undo)}>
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
                  onAdd: (title) => run(() => api.addChecklistItem(openTask.id, title)),
                  onToggle: (item) => void run(() => api.setChecklistItemDone(item.id, !item.done)),
                  onRename: (item, title) => run(() => api.setChecklistItemTitle(item.id, title)),
                  onDelete: (item) =>
                    void run(() => api.deleteChecklistItem(item.id)).then((ok) => {
                      if (ok) remember({ taskId: openTask.id, whole: false, did: `Removed "${item.title}".`, undone: `Restored "${item.title}" to "${openTask.title}".`, revert: () => api.restoreChecklistItem(item) });
                    }),
                }
              : dialog.input.id === null
                ? {
                    // Not saved yet, so not numbered yet: an item is known by its place in the list.
                    items: pendingItems.map((item, i) => ({ id: -1 - i, task_id: 0, ...item })),
                    onAdd: async (title) => {
                      setDialog({ ...dialog, checklist: [...pendingItems, { title: title.trim(), done: false }] });
                      return true;
                    },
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
                      if (ok) remember({ taskId: openTask.id, whole: false, did: `Removed ${link.ticket}.`, undone: `Restored ${link.ticket} to "${openTask.title}".`, revert: () => api.restoreTicketLink(link) });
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
          prs={
            openTask
              ? {
                  links: openTask.prs,
                  onAdd: (urls) =>
                    run(async () => {
                      for (const url of urls) await api.addPrLink(openTask.id, url);
                    }),
                  onOpen: (link) => void api.openPrLink(link.id).catch((e) => setError(String(e))),
                  onDelete: (link) =>
                    void run(() => api.deletePrLink(link.id)).then((ok) => {
                      const name = prName(link.pr);
                      if (ok) remember({ taskId: openTask.id, whole: false, did: `Removed ${name}.`, undone: `Restored ${name} to "${openTask.title}".`, revert: () => api.restorePrLink(link) });
                    }),
                }
              : dialog.input.id === null
                ? {
                    links: pendingPrs.map((url, i) => ({ id: -1 - i, task_id: 0, url, pr: githubPr(url) ?? url })),
                    onAdd: async (urls) => {
                      setDialog({ ...dialog, prs: [...pendingPrs, ...urls] });
                      return true;
                    },
                    onDelete: (link) => setDialog({ ...dialog, prs: pendingPrs.filter((url) => url !== link.url) }),
                  }
                : undefined
          }
          sessions={
            openTask
              ? {
                  sessions: openTask.sessions,
                  onAdd: (s) => run(() => api.addSessionLink(openTask.id, s.cwd, s.session, s.flags)),
                  onDelete: (link) =>
                    void run(() => api.deleteSessionLink(link.id)).then((ok) => {
                      const name = `the session ${link.session.slice(0, 8)}`;
                      if (ok) remember({ taskId: openTask.id, whole: false, did: `Removed ${name}.`, undone: `Restored ${name} to "${openTask.title}".`, revert: () => api.restoreSessionLink(link) });
                    }),
                }
              : dialog.input.id === null
                ? {
                    sessions: pendingSessions.map((s, i) => ({ id: -1 - i, task_id: 0, ...s })),
                    onAdd: async (s) => {
                      setDialog({ ...dialog, sessions: [...pendingSessions, s] });
                      return true;
                    },
                    onDelete: (link) => setDialog({ ...dialog, sessions: pendingSessions.filter((s) => s.session !== link.session) }),
                  }
                : undefined
          }
          dates={
            openTask && {
              created: readStamp(openTask.created_at, today),
              updated: readStamp(openTask.updated_at, today),
            }
          }
          done={
            openTask && {
              since: openTask.completed_at && inSentence(formatDate(toISODate(new Date(openTask.completed_at)), today)),
              list: COLUMNS.find((c) => c.id === openTask.status)!.title,
              // Not remembered for undo: the button that takes it back is right here.
              onToggle: () => void run(() => api.setTaskCompleted(openTask.id, openTask.completed_at === null)),
            }
          }
          onOpenLink={openLink}
          undo={dialogUndo && { text: dialogUndo.did ?? "", onUndo: () => void undo() }}
          onClose={requestClose}
          onSave={async (input, typed) => {
            // Whatever was left typed in the add fields is taken as meant, and saved too.
            const urls = [...pendingTickets, ...typed.tickets];
            const prs = [...pendingPrs, ...typed.prs];
            const items = typed.item ? [...pendingItems, { title: typed.item, done: false }] : pendingItems;
            let saved: Task | undefined;
            closing.current = true;
            const ok = await run(async () => {
              saved = await saveTask(input, urls, prs, items, [...pendingSessions, ...typed.sessions]);
              restoreTask.current = saved.id; // the selection stays with the card, wherever the edit sent it
            });
            closing.current = false;
            if (!ok) return;
            setDialog(null);
            if (input.id === null) {
              setQuick("");
              setMode("search"); // the line became this task: the field has nothing left to add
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
          onOpenLink={openLink}
          onClose={requestClose}
          onSave={async (input) => {
            closing.current = true;
            const ok = await run(() => api.saveGoal(input));
            closing.current = false;
            if (ok) setDialog(null);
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
      {dialog?.kind === "settings" && <SettingsDialog load={api.getMcp} save={api.setMcp} onError={setError} onClose={closeDialog} />}
      {dialog?.kind === "summary" && (
        // It covers what the board covers: a goal's tasks, the category shown. The search is left out of it.
        <SummaryDialog
          today={today}
          tasks={tasks}
          scope={{ goalId: currentGoalId, categoryId: shownFilter }}
          loadDone={api.listDoneOn}
          onError={setError}
          onClose={closeDialog}
        />
      )}
      </DialogError.Provider>
      {confirm && (
        <DialogError.Provider value={error}>
          <ConfirmDialog {...confirm} onClose={closeConfirm} />
        </DialogError.Provider>
      )}
    </>
  );
}
