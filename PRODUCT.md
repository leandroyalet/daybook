# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

One user: its author, a software engineer who uses it alone on their own
desktop. There is no wider audience, so nothing needs onboarding, marketing or
explanation for newcomers. The user already knows the app and its shortcuts.

## Product Purpose

Daybook is a small desktop app for keeping track of tasks and longer-term
goals. Its main job is tracking work tasks through the day, most of them tied
to Linear tickets; personal items are secondary. Success is being able to
capture a task in one line, see where everything stands on one board, and find
any task again quickly, including by its Linear ticket id or number.

## Positioning

A private, single-file task board that never touches the internet. It links to
Linear tickets without integrating with Linear: a pasted ticket URL is stored
and opened in the browser, and nothing is fetched or synced.

## Operating Context

- Runs as a Tauri 2 desktop app (Rust + SQLite underneath, React + TypeScript
  in a webview). It lives in the system tray; closing the window only hides it.
- Tasks sit on a GTD board with five columns: Inbox, Next actions, Waiting
  for, Someday / maybe, Done. A task changes status by being moved to another
  column, by drag and drop or from the keyboard.
- The Dashboard shows every task. A goal groups tasks like a small project and
  has the same board narrowed to its own tasks.
- Tasks are captured in one line with quick-add tokens (`@fri`, `!high`,
  `#category`, a pasted Linear link).
- Linear tickets are opened in the system's default browser.

## Capabilities and Constraints

Capabilities:

- Tasks with title, Markdown description, due date, priority, list, any number of
  categories, an optional goal, a checklist and attached Linear tickets and GitHub pull requests.
- Goals with a target date, status and progress (derived from their tasks or
  set by hand).
- Categories with a name and one of ten stored colour names.
- Search across title, description, checklist and Linear ticket ids; a ticket
  is found by its full id or just its number.
- A burnup chart of scope and completed tasks over a chosen period, for every
  task or one goal, narrowed by Linear ticket, with an optional projection.
- A full set of keyboard shortcuts, and a system / light / dark theme switch.
- An optional local MCP server (off by default, port set by the user) for agents on the same computer.

Firm constraints, confirmed by the user:

- **No internet, ever.** No accounts, sync, telemetry or Linear API calls. The
  content security policy allows only the app's own files and Tauri IPC. One
  local exception, off until the user turns it on: an MCP server on the
  loopback address, through which an agent on this computer reads tasks and
  goals and adds or updates them. It never deletes and never calls out.
- **Keyboard-first.** Every action stays reachable from the keyboard, and
  shortcuts are a primary way of working.
- **Cards show the title only**, plus a colour strip per category. Everything
  else lives in the task's details dialog. One confirmed exception: while a
  search is active, a card also shows the Linear ticket ids the search
  matched, and the task's ID when the search named it (#42). Dates stay off cards; a column's heading says how many of its
  tasks are overdue.
- **Stay small.** No new dependencies or state libraries without a strong
  reason. SQLite is the only state; the UI re-reads after every change.

Terminology: "list" is a task's GTD status; "Done" is not a list but a
completed task; "ticket" always means a Linear ticket.

## Evidence on Hand

- `README.md`: the product's own description of the board, shortcuts, data
  location and design choices.
- No testimonials, customers, benchmarks or press exist, and none are wanted.

## Product Principles

1. Capture is one line; organising can wait.
2. The board is the whole picture: status is where a card sits.
3. The keyboard can do everything the mouse can.
4. The data is one local file the user owns, and it stays on the machine.
5. Prefer the small, direct solution over a new dependency or abstraction.
