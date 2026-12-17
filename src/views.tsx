import { Icon } from "./icons.tsx";
import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { Category, Goal, GoalStatus, Task, TaskStatus } from "./api.ts";
import { Board, Chips, Column, GoalCard, ProgressBar, roveKeys, TaskCard } from "./components.tsx";
import type { Actions } from "./components.tsx";
import { formatDate, inSentence } from "./lib/dates.ts";
import { boardColumns, COLUMNS, DONE_DAYS, goalProgress } from "./lib/domain.ts";
import type { ColumnId } from "./lib/domain.ts";
import { matchedId, matchedPrs, matchedTickets, matchesSearch, searchTerms } from "./lib/search.ts";

export interface BoardProps {
  tasks: Task[];
  categories: Category[];
  /** The local day, to tell which tasks are overdue. */
  today: string;
  /** The search text, and the one category shown (null for all). App owns both, to clear and to report on them. */
  query: string;
  onQuery: (query: string) => void;
  filter: number | null;
  onFilter: (categoryId: number | null) => void;
  actions: Actions;
  /** A column's composer: adds a task to that list. */
  onAdd: (text: string, status: TaskStatus) => Promise<boolean>;
  /** A card was dropped on a column. */
  onMove: (taskId: number, column: ColumnId) => void;
  onManageCategories: () => void;
  /**
   * Done only ever grows, so the database hands over its last few days. App asks it
   * for every completed task instead while `allDone` is on, and during a search.
   */
  allDone: boolean;
  onAllDone: (all: boolean) => void;
  /** How many completed tasks were left out. */
  olderDone: number;
}

/**
 * The GTD board: Inbox, Next actions, Waiting for, Someday / maybe and Done.
 * Dragging a card to another column is how a task changes status.
 */
function TaskBoard(props: BoardProps & { lead?: ReactNode }) {
  const { tasks, categories, today, actions, query, filter: shown, allDone } = props;
  const terms = useMemo(() => searchTerms(query), [query]);
  const searching = terms.length > 0;
  const columns = useMemo(
    () => boardColumns(tasks.filter((t) => (shown === null || t.category_ids.includes(shown)) && matchesSearch(t, terms))),
    [tasks, shown, terms],
  );
  const found = COLUMNS.reduce((n, { id }) => n + columns[id].length, 0);

  return (
    <>
      {/* A goal's board says which goal it is on a row of its own, so the tools below sit where the Dashboard has them. */}
      {props.lead && <div className="toolbar identity">{props.lead}</div>}
      <div className="toolbar">
        {/* The field and its icon are one box; the ring of the field inside is drawn around both. */}
        <label className="search">
          <Icon name="search" size={14} />
          <input
          type="search"
          data-search
          value={query}
          onChange={(e) => props.onQuery(e.target.value)}
          onKeyDown={(e) => {
            // Into the results, keeping the search. Escape leaves the field too; on the board it clears (see App).
            if (e.key !== "Enter" && e.key !== "ArrowDown") return;
            e.preventDefault();
            document.querySelector<HTMLElement>("[data-row]")?.focus();
          }}
          placeholder="Search…  (/)"
          aria-label="Search tasks"
        />
        </label>
        {searching && (
          <span className="found" role="status">
            {found === 0 ? "No matches" : found === 1 ? "1 match" : `${found} matches`}
          </span>
        )}
        <Chips
          label="Show one category"
          categories={categories}
          pressed={(c) => c.id === shown}
          onToggle={(c) => props.onFilter(c.id === shown ? null : c.id)}
        />
        <button tabIndex={0} data-categories onClick={props.onManageCategories}>
          Categories
        </button>
      </div>
      <Board>
        {COLUMNS.map(({ id, title }) => {
          const all = columns[id];
          return (
            <Column
              key={id}
              title={title}
              count={all.length}
              overdue={id === "done" ? 0 : all.filter((t) => t.due_date !== null && t.due_date < today).length}
              onDropTask={(taskId) => props.onMove(taskId, id)}
              onAdd={id === "done" ? undefined : (text) => props.onAdd(text, id)}
              footer={
                id === "done" &&
                !searching &&
                (allDone || props.olderDone > 0) && (
                  <button className="ghost" tabIndex={0} aria-expanded={allDone} onClick={() => props.onAllDone(!allDone)}>
                    {allDone ? `Show the last ${DONE_DAYS} days` : "Show older"}
                  </button>
                )
              }
            >
              {all.map((t) => (
                <TaskCard
                  key={t.id}
                  task={t}
                  categories={categories.filter((c) => t.category_ids.includes(c.id))}
                  tickets={searching ? [...matchedId(t, terms), ...matchedTickets(t, terms), ...matchedPrs(t, terms)] : undefined}
                  actions={actions}
                />
              ))}
            </Column>
          );
        })}
      </Board>
    </>
  );
}

/** Every task, whatever its goal. */
export function DashboardView(props: BoardProps) {
  return <TaskBoard {...props} />;
}

/** The same board, narrowed to one goal's tasks. */
export function GoalBoardView(props: BoardProps & { goal: Goal; onBack: () => void; onEdit: () => void }) {
  const { goal, onBack, onEdit, ...board } = props;
  return (
    <TaskBoard
      {...board}
      tasks={board.tasks.filter((t) => t.goal_id === goal.id)}
      lead={
        <>
          <button className="link" tabIndex={0} onClick={onBack}>
            <Icon name="arrowLeft" size={14} />
            Goals
          </button>
          <button className="goal-title" tabIndex={0} title="Open goal details (E)" onClick={onEdit}>
            {goal.title}
          </button>
          <GoalFacts goal={goal} today={board.today} />
        </>
      }
    />
  );
}

/** Where a goal stands, beside its name: how far along it is and the day it is aimed at. */
function GoalFacts({ goal, today }: { goal: Goal; today: string }) {
  const progress = goalProgress(goal);
  if (progress === null && !goal.target_date) return null;
  return (
    <span className="goal-facts">
      {progress !== null && (
        <>
          <ProgressBar value={progress} />
          <span className="percent">{progress}%</span>
        </>
      )}
      {goal.target_date && <span>by {inSentence(formatDate(goal.target_date, today))}</span>}
    </span>
  );
}

function Tabs<T extends string>(props: { options: [T, string][]; value: T; onChange: (value: T) => void }) {
  return (
    // One tab stop, on the tab that is showing; ← → move between them.
    <div className="tabs" onKeyDown={roveKeys}>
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

/** Goals as cards; opening one shows its board. */
export function GoalsView({ goals, actions, onNewGoal }: { goals: Goal[]; actions: Actions; onNewGoal: () => void }) {
  const [status, setStatus] = useState<GoalStatus>("active");
  const shown = goals.filter((g) => g.status === status);

  return (
    <>
      <div className="toolbar">
        <Tabs
          options={[
            ["active", "Active"],
            ["completed", "Completed"],
            ["archived", "Archived"],
          ]}
          value={status}
          onChange={setStatus}
        />
        <button tabIndex={0} title="New goal (G)" onClick={onNewGoal}>
          New goal
        </button>
      </div>
      {shown.length === 0 ? (
        <p className="empty">No {status} goals.</p>
      ) : (
        <ul className="goal-grid">
          {shown.map((g) => (
            <GoalCard key={g.id} goal={g} actions={actions} />
          ))}
        </ul>
      )}
    </>
  );
}
