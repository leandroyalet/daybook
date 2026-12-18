# Daybook

A small, local-first desktop app for personal TODOs and long-term goals.
Tauri 2 + Rust + SQLite underneath, React + TypeScript on top. No accounts,
no internet, no telemetry.

## Run it

Requires Node 22.18+ (24 recommended) and a Rust toolchain, plus the
[Tauri system prerequisites](https://tauri.app/start/prerequisites/) on Windows and Linux.

```sh
npm install
npm run app       # development, with hot reload
npm run bundle    # release build -> src-tauri/target/release/bundle/
npm test          # UI logic tests, type-check + build, then Rust persistence tests
```

## Releases

Pushing a version tag builds the installers for macOS (one app for Apple
silicon and Intel), Linux (`.deb`, `.rpm`, AppImage) and Windows (`.msi`,
`.exe`) on GitHub, and attaches them to a draft release to publish by hand:

```sh
# after setting the same version in package.json, src-tauri/Cargo.toml and src-tauri/tauri.conf.json
git tag v0.2.0 && git push origin v0.2.0
```

The workflow (`.github/workflows/release.yml`) can also be run from the
Actions tab. The builds are not signed: macOS refuses a downloaded copy until
`xattr -cr /Applications/Daybook.app` is run, and Windows warns before running
the installer.

## The board

Daybook follows GTD (Getting Things Done). Tasks live on a board with five
columns, and a task changes status by being **dragged to another column**:

| Column          | What belongs there                                   |
| --------------- | ---------------------------------------------------- |
| Inbox           | Everything new, until you decide what it is          |
| Next actions    | What you can do now                                  |
| Waiting for     | Blocked on someone or something else                 |
| Someday / maybe | Not now                                              |
| Done            | Completed; dragging a card back out reopens it       |

- The **Dashboard** is this board with every task on it.
- A **goal** groups tasks, like a small project. The Goals screen shows goals
  as cards; opening one shows the same board with just that goal's tasks.
  Click the goal's name there for its details.
- Cards show a title and nothing else, plus a strip in the colour of each of
  the task's **categories**. Click a card (or select it and press `Enter`) for its
  details, including its **checklist**. Checklist items are saved as you add,
  tick, reword or remove them, independently of the Save button; on a new
  task they are saved with it. The details also say when a task is done, and
  can complete or reopen it.
- A column's heading says how many of its tasks are **overdue**, since cards
  carry no dates.
- A task can have **Linear tickets** attached: paste a ticket's link
  (`https://linear.app/…/issue/ENG-123/…`) in the task's details, new or
  saved, and it is attached as soon as it is pasted. Only the
  ticket id (`ENG-123`) is shown; clicking it opens the ticket in your default
  browser, and so does `O` on a selected card (with several tickets: the one
  a search matched, else the first).
- **Categories** have a name and a colour, and a task can have several: pick
  them in the task's details. Manage them with the Categories button; click a
  category above the board to show only its tasks. Deleting one asks first and
  says how many tasks carry it.
- A task's or goal's **description is Markdown**: headings, **bold**,
  *italic*, `code` and code blocks, lists, quotes, rules and links. One
  with something in it opens as it reads; **Edit** (or a click, or Enter on
  it) shows its text and **Preview** shows it rendered again. A link opens
  in the system's browser, and only `http(s)` addresses become links.
- A task can have **GitHub pull requests** attached in the same way: paste
  a pull request's link (`https://github.com/…/…/pull/12`) in the task's
  details or in quick add. It shows as `repo#12` and opens in your browser.
  Search finds it by repository, by number (`#12`) or by its pasted link,
  and `O` opens it when the task has no Linear ticket.
- A task can have **Claude sessions** attached: the directory a Claude Code
  session ran in and its session ID, entered in the task's details. Each one
  has a copy button that gives the line that resumes it,
  `cd '/the/directory' && claude --resume <session ID>`, to paste in a
  terminal. Daybook never runs it. A session can carry **flags**, further
  options for `claude` such as `--model opus`, which go at the end of that
  line; they are plain words only (letters, digits, spaces and `- _ = . , /`).
  The line is the same on every system; on Windows it is meant for
  PowerShell 7 or later, which understands `&&`. A session can also attach itself to the
  task it is working on, over MCP (`add_session_link`).
- A **date** is picked from a month that opens under its field: the arrow
  keys move by day and week, `Page Up` / `Page Down` by month, `Enter` picks
  and `Esc` puts the month away. `Backspace` on the field clears the date.
- A saved task's details say when it was created and last updated ("Created
  Dec 3, 9:41 AM · Updated today, 2:05 PM"), read only; the pointer shows the
  full date.
  A change to its checklist, tickets, pull requests or sessions counts as an
  update.
- The **day summary** (`D`) says what was done on a day: the tasks completed
  on it, most recent first, then Next actions and Waiting for as they are
  now. Each task comes with its Linear ticket ids and pull requests. `←` `→`
  go a day back and forward, never past today, and a day older than the Done
  column's seven is read from the database all the same. It covers what the
  board covers (a goal's tasks, the category shown) and ignores the search.
  `C` copies it as Markdown for a standup or a comment; there each ticket and
  pull request is a link: `[DBK-1](…) ([#42](…)): Fix login`, or, with several
  tickets or pull requests, `Fix login | [DBK-1](…), [DBK-2](…) ([#42](…), [#43](…))`.
- **Progress** (`3`, or the chart icon) is a burnup chart: a stepped line of
  how many tasks there are (the scope) and a line of how many are completed,
  each counted from the local day the task was created or completed. It
  covers every task, or, from a goal's board (`3` there, or its Progress
  button), that goal's tasks; `Esc` goes back to the board. The period is
  This week, Last 7 days, Last 30 days (where it opens), This quarter (a point
  a week) or All time (from the first task, or the goal's creation, with a
  point a day, a week or a month as the span grows). Tasks can be narrowed to
  those with a Linear ticket or those without. The **projection** switch
  continues the completed line at the pace of the last 14 days until it meets
  the scope, and says on which day; the axis grows to at most twice the
  period. Point at the chart, or focus it and use `←` `→` `Home` `End`, to
  read a day's numbers. Every completed task counts, however old, so the
  chart reads them all from the database.
- Closing a task or goal with **unsaved edits** (Esc, Cancel or a click
  outside) asks before discarding them.
- **Deleting a task** happens at once, and **Undo** (`Cmd/Ctrl+Z`, or the
  button in the notice) brings it back whole. Undo also takes back a move
  or a completion, and is remembered until the app quits: pressed again,
  it takes back the change before. In a task's details it puts back the
  checklist item, ticket, pull request or session last removed from that task.
- **Save** in a task's details also takes whatever is still typed in
  "Add an item…" or the ticket field, and `Cmd/Ctrl+I` jumps to
  "Add an item…". Deleting a goal or a category cannot be undone, so those ask first,
  with Cancel as the default.
- A goal's board shows its **progress** and target date beside its name.
- Every button and checkbox is a **Tab** stop. Within a group (category chips,
  colours, the Goals tabs, Progress's period and tickets, the two answers to a
  question) `←` `→` move.

The header has one field. It **searches** unless asked to add a task: `F`
(or `/`) puts the caret in it as a search, `N` turns it into quick add, and
the magnifier and the plus at its start show which it is and switch it with
a click. Quick add stays on for the next task; `Esc`, or leaving it empty,
hands the field back to the search, which was kept meanwhile. While a search
is on, the field says how many tasks match and has a button that clears it.

The search narrows the board as you type to the tasks
that contain every word, in their title, description, checklist or Linear
ticket ids. Case and accents do not matter. A ticket is found by its full id
or just its number: `ENG-123`, `eng-123` and `123` all find ENG-123, and so
does pasting the ticket's link. On a goal's board it searches that goal's
tasks; it combines with the category filter. `#42` finds the task with the ID 42, the number an agent names it by; the
task's details show it in their heading. While a search is on, a card
also shows the ticket ids it matched, and its ID when the search named it. `Enter` or `↓` moves from the search box
to the first result; `Esc` on the board clears the search.

Each list has "+ Add a task" at its foot. Within a column, tasks are ordered by
due date, then priority; Done shows the most recent first, and only the tasks
completed in the last seven days, which is all the database is asked for:
"Show older" at its foot loads the rest, and so does a search, which finds a
completed task however old it is.

## Agents (MCP)

Daybook can serve its tasks to an agent on this computer, such as Claude Code,
over the Model Context Protocol. It is off until you turn it on in the
settings (`Cmd/Ctrl+,`, or the gear in the header), where the port can be
changed too (4747 to begin with). While it is on, the settings show the
address to give the agent:

```sh
claude mcp add --transport http daybook http://127.0.0.1:4747/mcp
```

- It listens on the loopback address only, so nothing outside this computer
  can reach it, and a request sent by a web page is refused. Any program on
  this computer can reach it while it is on; there is no sign-in.
- It keeps running while the window is hidden in the tray, and comes back
  with the app if it was left on. If its port is taken, it stays off and the
  settings say so.
- An agent can read (`list_tasks`, `search_tasks`, `get_task`,
  `day_summary`, `list_goals`, `list_categories`) and add or update
  (`add_task`, `update_task`, `move_task`, `complete_task`, `reopen_task`,
  `add_checklist_item`, `set_checklist_item_done`, `set_checklist`,
  `add_goal`, `update_goal`, `add_ticket_link`, `add_pr_link`,
  `add_session_link`). No task, goal or category is deleted, and categories
  are read only. `add_goal` and `update_goal` take every field of a goal:
  title, description, target date, status and progress.
  `set_checklist` replaces a task's checklist, so it is the one tool that
  removes something.
- `add_task` and `update_task` take a checklist, Linear ticket links and
  pull requests in the same call. A pull request can be written as
  `owner/repo#123`.
- A change is checked as the window checks it and refused with the same
  message. A category or goal it names must exist already. The window shows
  an agent's change by itself; `Cmd/Ctrl+Z` does not undo it.
- `list_tasks` searches by the search box's rules, and `day_summary` gives
  the day summary as Markdown, with day names in English.
- `search_tasks` is the looser search: one matching word is enough, the
  tasks holding more of the words come first, and it also reads Claude
  sessions, category names and the goal's title. It returns whole tasks, 20
  at most unless asked otherwise.
- Daybook never asks Linear anything. An agent that can read Linear finds a
  ticket's tasks with the `ticket` of `list_tasks` and completes them when
  the ticket is Done; the server's instructions tell it so.

## Window

On macOS the window has no title bar. The close, minimise and zoom buttons sit
over the left end of the header; drag an empty part of the header to move the
window, and double-click it to zoom. This works with a dialog open too. In
full screen the buttons are hidden and the header starts at the edge.

## Tray

Daybook keeps an icon in the system tray (menu bar on macOS). Closing the
window only hides it; the app keeps running. The tray menu has **Show Daybook**
and **Quit Daybook**. On Linux the tray needs
`libayatana-appindicator3` installed.

## Where the data lives

One SQLite file, `daybook.db`, in the app's local data directory:

| OS      | Path                                                      |
| ------- | --------------------------------------------------------- |
| macOS   | `~/Library/Application Support/com.daybook.desktop/`      |
| Windows | `%LOCALAPPDATA%\com.daybook.desktop\`                     |
| Linux   | `~/.local/share/com.daybook.desktop/`                     |

Every change is written immediately. To back up, copy that file. The theme
choice is the only thing stored elsewhere (the webview's localStorage).

## Keyboard

| Key                | Action                                              |
| ------------------ | --------------------------------------------------- |
| `1` `2` `3`        | Dashboard, Goals, Progress (on a goal's board: that goal's) |
| `F` / `/`          | Search tasks (Enter or ↓: to the results)           |
| `N`                | Add to the Inbox: the field turns to quick add (Enter saves, Shift+Enter: details, Esc: back to search) |
| `O`                | Open the selected task's Linear ticket, or else its pull request |
| `C`                | Category filter (`←` `→` between categories, Space picks) |
| `G`                | New goal                                            |
| `D`                | Day summary (`←` `→` change the day, `C` copies it as Markdown) |
| `←` `→` / `Home` `End` | On the Progress chart: the point before, after, the first, the last |
| `J` `K` / `↓` `↑`  | Move between cards                                  |
| `H` `L` / `←` `→`  | Move between columns                                |
| `Shift` + `←` `→` (or `H` `L`) | Move the selected task to the next column |
| `X` / `Space`      | Complete or reopen the selected task                |
| `Enter` / `E`      | Open the task; on a goal, Enter opens, E: details   |
| `Backspace` / `Delete` | Delete the selected task at once; a goal asks first |
| `Cmd/Ctrl+Z`       | Undo the last move, completion or delete; in a task's details, the last removed item, ticket, pull request or session |
| `Esc`              | Leave a field, dismiss an error, clear the search, close a dialog, go back (from a goal's progress, to its board) |
| `Cmd/Ctrl+Enter`   | Save from inside a dialog                           |
| `Cmd/Ctrl+I`       | In a task's details, go to "Add an item…"           |
| `Cmd/Ctrl+,`       | Settings: the MCP server and its port               |
| `T`                | Theme: system, light, dark                          |
| `?`                | Shortcut help                                       |

Quick add understands a few tokens anywhere in the line:
`Call dentist @fri !high #health`

- `@today` `@tomorrow` `@mon`…`@sun` `@2026-03-01`: due date
- `!high` `!low` (or `!h` `!m` `!l`): priority
- `#name`: category (a name that matches none creates it); repeat for several, `#home #urgent`
- a Linear ticket link: attached to the task, and left out of the title
- a GitHub pull request link: attached likewise

After a task is added, a short notice says what was understood (list, due
date, priority, tickets, any category it created) and whether the current
search or category filter is hiding it.

The same tokens work in a column's "+ Add a task". While a goal's board is
open, tasks you add belong to that goal.

## How it is put together

```
src-tauri/src/db.rs     schema, migrations, validation, all SQL (+ tests)
src-tauri/src/mcp.rs    the MCP server: its tools, and the HTTP listener on the loopback address (+ tests)
src-tauri/src/main.rs   the Tauri commands wrapping db.rs, and the MCP server's switch
src/api.ts              typed wrappers for those commands
src/lib/                pure logic: dates, board columns, quick-add parsing, search, day summary, burnup counts and chart geometry (+ tests)
src/App.tsx             state, keyboard handling, layout
src/views.tsx           the GTD board (Dashboard, a goal) and the Goals screen
src/progress.tsx        the Progress view: its controls and the burnup chart, drawn as hand-written SVG
src/components.tsx      board, columns, cards, tabs, progress bar, modal
src/dialogs.tsx         task details (with checklist and tickets), goal details, categories, day summary, settings, confirm, help
```

Design choices worth knowing:

- **SQLite is the only state.** The UI re-reads tasks and goals after every
  change; there is no client-side cache or state library to get out of sync.
- **Nine tables: `task`, `goal`, `category`, `task_category`, `checklist_item`,
  `ticket_link`, `pr_link`, `session_link` and `setting`** (the MCP server's switch and port). Checklist items, ticket links, pull request
  links and Claude sessions belong to a task and are deleted with it. `task_category` links tasks to their categories.
  Deleting a category keeps its tasks (they lose that label).
- **Done is not a status.** `task.status` is the list (inbox, next, waiting,
  someday); a task is done while `completed_at` is set. So a reopened task
  goes back to the list it was in.
- **Drag and drop is the browser's own**, which is why `dragDropEnabled` is
  off in `tauri.conf.json`: Tauri's file-drop handling would swallow it.
- **Goal progress** is the share of linked tasks completed, unless you set it
  by hand in the goal editor.
- **Deleting a goal keeps its tasks** (they are unlinked).
- **Offline by construction.** The content security policy only allows the
  app's own files and the Tauri IPC channel, so the UI cannot reach the network.
  The MCP server, when turned on, listens on the loopback address and calls nothing.
- **The MCP server is hand-written**: a few hundred lines over the standard
  library's TCP listener, one request per connection, answering in JSON. Its
  search and day summary repeat the rules of `src/lib/` in Rust, since the
  window may be hidden when an agent asks.
  Opening a ticket or pull request hands a stored Linear or GitHub URL to the system's browser; the UI
  passes the link's id, never an address.
- **Schema changes** go at the end of `MIGRATIONS` in `db.rs`; `PRAGMA user_version`
  tracks which have run.
