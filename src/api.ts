// Thin typed wrappers over the Rust commands in src-tauri/src/main.rs.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

export type Priority = "low" | "medium" | "high";
/** The GTD list a pending task is in. "Done" is not one of them: that is `completed_at`. */
export type TaskStatus = "inbox" | "next" | "waiting" | "someday";
export type GoalStatus = "active" | "completed" | "archived";

export interface Task {
  id: number;
  title: string;
  description: string;
  /** Local calendar day, YYYY-MM-DD. */
  due_date: string | null;
  priority: Priority;
  /** Kept while the task is completed, so reopening returns it to the same list. */
  status: TaskStatus;
  /** The ids of the task's categories; empty when it has none. */
  category_ids: number[];
  goal_id: number | null;
  /** UTC timestamp; null while the task is pending. */
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  /** In the order the items were added. */
  checklist: ChecklistItem[];
  /** Linear tickets, in the order they were attached. */
  tickets: TicketLink[];
  /** GitHub pull requests, in the order they were attached. */
  prs: PrLink[];
  /** Claude sessions, in the order they were attached. */
  sessions: SessionLink[];
}

export interface ChecklistItem {
  id: number;
  task_id: number;
  title: string;
  done: boolean;
}

/** A link to a Linear ticket. */
export interface TicketLink {
  id: number;
  task_id: number;
  url: string;
  /** The ticket id taken from the URL, e.g. ENG-123. This is what is shown. */
  ticket: string;
}

/** A link to a GitHub pull request. */
export interface PrLink {
  id: number;
  task_id: number;
  url: string;
  /** The pull request named by the URL, e.g. acme/daybook#12. Shown without the owner (see prName). */
  pr: string;
}

/** A Claude Code session that worked on a task: where it ran, and the id `claude --resume` takes. */
export interface SessionLink {
  id: number;
  task_id: number;
  cwd: string;
  session: string;
  /** Further options for `claude`, put after the id in the copied command. Empty for none. */
  flags: string;
}

/** A named colour label. `color` is one of the palette names in lib/domain.ts. */
export interface Category {
  id: number;
  name: string;
  color: string;
}

export interface Goal {
  id: number;
  title: string;
  description: string;
  target_date: string | null;
  status: GoalStatus;
  /** Manual progress 0-100; null means "derive it from linked tasks". */
  progress: number | null;
  created_at: string;
  updated_at: string;
  task_total: number;
  task_done: number;
}

/** `id: null` creates; otherwise updates. */
export type TaskInput = { id: number | null } & Pick<
  Task,
  "title" | "description" | "due_date" | "priority" | "status" | "category_ids" | "goal_id"
>;
export type CategoryInput = { id: number | null } & Pick<Category, "name" | "color">;
export type GoalInput = { id: number | null } & Pick<
  Goal,
  "title" | "description" | "target_date" | "status" | "progress"
>;

/** Every pending task, and the completed ones: all of them, or only those of the last `doneDays` days. */
export const listTasks = (doneDays: number | null) => invoke<Task[]>("list_tasks", { doneDays });
/** How many completed tasks `listTasks` leaves out for the same `doneDays`. */
export const countOlderDone = (doneDays: number) => invoke<number>("count_older_done", { doneDays });
/** The tasks completed on the local day `day` (YYYY-MM-DD), the latest first, however long ago. */
export const listDoneOn = (day: string) => invoke<Task[]>("list_done_on", { day });
export const saveTask = (input: TaskInput) => invoke<Task>("save_task", { input });
export const setTaskCompleted = (id: number, completed: boolean) =>
  invoke<Task>("set_task_completed", { id, completed });
export const setTaskStatus = (id: number, status: TaskStatus) => invoke<Task>("set_task_status", { id, status });
export const deleteTask = (id: number) => invoke<void>("delete_task", { id });
/** Undoes a delete: the task comes back as it was, checklist and tickets included. */
/** Puts a task back where a move took it from: its list, and the moment it was completed (null for pending). */
export const placeTask = (id: number, status: TaskStatus, completedAt: string | null) =>
  invoke<Task>("place_task", { id, status, completedAt });
export const restoreTask = (task: Task) => invoke<Task>("restore_task", { task });

export const addChecklistItem = (taskId: number, title: string) =>
  invoke<Task>("add_checklist_item", { taskId, title });
export const setChecklistItemDone = (id: number, done: boolean) =>
  invoke<Task>("set_checklist_item_done", { id, done });
export const deleteChecklistItem = (id: number) => invoke<Task>("delete_checklist_item", { id });
export const setChecklistItemTitle = (id: number, title: string) =>
  invoke<Task>("set_checklist_item_title", { id, title });
/** Undoes a removal: the item returns to its place in the list. */
export const restoreChecklistItem = (item: ChecklistItem) => invoke<Task>("restore_checklist_item", { item });

export const addTicketLink = (taskId: number, url: string) => invoke<Task>("add_ticket_link", { taskId, url });
export const deleteTicketLink = (id: number) => invoke<Task>("delete_ticket_link", { id });
/** Undoes a removal. */
export const restoreTicketLink = (link: TicketLink) => invoke<Task>("restore_ticket_link", { link });
/** Opens the ticket in the system's default browser. */
export const openTicketLink = (id: number) => invoke<void>("open_ticket_link", { id });

export const addPrLink = (taskId: number, url: string) => invoke<Task>("add_pr_link", { taskId, url });
export const deletePrLink = (id: number) => invoke<Task>("delete_pr_link", { id });
/** Undoes a removal. */
export const restorePrLink = (link: PrLink) => invoke<Task>("restore_pr_link", { link });
/** Opens the pull request in the system's default browser. */
export const addSessionLink = (taskId: number, cwd: string, session: string, flags: string) =>
  invoke<Task>("add_session_link", { taskId, cwd, session, flags });
export const deleteSessionLink = (id: number) => invoke<Task>("delete_session_link", { id });
export const restoreSessionLink = (link: SessionLink) => invoke<Task>("restore_session_link", { link });
export const openPrLink = (id: number) => invoke<void>("open_pr_link", { id });

export const listCategories = () => invoke<Category[]>("list_categories");
export const saveCategory = (input: CategoryInput) => invoke<Category>("save_category", { input });
export const deleteCategory = (id: number) => invoke<void>("delete_category", { id });

export const listGoals = () => invoke<Goal[]>("list_goals");
export const saveGoal = (input: GoalInput) => invoke<Goal>("save_goal", { input });
export const deleteGoal = (id: number) => invoke<void>("delete_goal", { id });

/** The MCP server as the settings show it: whether it is on, its port, and why it is not running if it should be. */
export interface McpStatus {
  enabled: boolean;
  port: number;
  error: string | null;
}
export const getMcp = () => invoke<McpStatus>("get_mcp");
/** Turns the MCP server on or off and sets its port, given as typed. A port that is not one is refused. */
export const setMcp = (enabled: boolean, port: string) => invoke<McpStatus>("set_mcp", { enabled, port });
/** Calls `then` whenever an agent has changed the data through the MCP server. Resolves to what stops it. */
export const onChanged = (then: () => void) => listen("changed", then);

/** Opens a web link from a description in the system's browser. Anything but http(s) is refused. */
export const openLink = (url: string) => invoke<void>("open_link", { url });

/** Starts moving the window with the pointer, as dragging a title bar would. */
export const dragWindow = () => getCurrentWindow().startDragging();
/** Whether the window fills the screen; on macOS its close, minimise and zoom buttons are then hidden. */
export const isFullscreen = () => getCurrentWindow().isFullscreen();
