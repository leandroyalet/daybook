//! SQLite persistence for tasks, their checklists and ticket links, categories and goals. This is the single source of truth:
//! every change is written straight to disk and the UI re-reads after each one.

use std::collections::HashMap;
use std::fmt;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

/// Schema migrations, applied in order. `PRAGMA user_version` records how many
/// have run, so only ever append to this list.
const MIGRATIONS: &[&str] = &["
    CREATE TABLE goal (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        title       TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        target_date TEXT,
        status      TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'completed', 'archived')),
        progress    INTEGER CHECK (progress BETWEEN 0 AND 100),
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
    );
    CREATE TABLE task (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        title        TEXT NOT NULL,
        description  TEXT NOT NULL DEFAULT '',
        due_date     TEXT,
        priority     TEXT NOT NULL DEFAULT 'medium'
                     CHECK (priority IN ('low', 'medium', 'high')),
        area         TEXT,
        goal_id      INTEGER REFERENCES goal(id) ON DELETE SET NULL,
        completed_at TEXT,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
    );
    CREATE INDEX task_goal ON task(goal_id);
", "
    CREATE TABLE checklist_item (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id    INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
        title      TEXT NOT NULL,
        done       INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
        created_at TEXT NOT NULL
    );
    CREATE INDEX checklist_task ON checklist_item(task_id);
", "
    -- GTD: a pending task sits in one of four lists. Done is not a status, it is
    -- completed_at, so a reopened task goes back to the list it came from.
    ALTER TABLE task ADD COLUMN status TEXT NOT NULL DEFAULT 'inbox'
        CHECK (status IN ('inbox', 'next', 'waiting', 'someday'));

    -- Categories replace the free-text area: each distinct area becomes a
    -- category with a colour from the palette, and tasks keep theirs.
    CREATE TABLE category (
        id    INTEGER PRIMARY KEY AUTOINCREMENT,
        name  TEXT NOT NULL UNIQUE COLLATE NOCASE,
        color TEXT NOT NULL
    );
    ALTER TABLE task ADD COLUMN category_id INTEGER REFERENCES category(id) ON DELETE SET NULL;
    INSERT INTO category (name, color)
        SELECT name,
               CASE (ROW_NUMBER() OVER (ORDER BY name) - 1) % 10
                   WHEN 0 THEN 'green' WHEN 1 THEN 'blue' WHEN 2 THEN 'orange' WHEN 3 THEN 'purple'
                   WHEN 4 THEN 'yellow' WHEN 5 THEN 'sky' WHEN 6 THEN 'red' WHEN 7 THEN 'lime'
                   WHEN 8 THEN 'pink' ELSE 'gray' END
        FROM (SELECT MIN(area) AS name FROM task WHERE area IS NOT NULL GROUP BY area COLLATE NOCASE);
    UPDATE task SET category_id = (SELECT id FROM category WHERE name = task.area);
    ALTER TABLE task DROP COLUMN area;
    CREATE INDEX task_category ON task(category_id);
", "
    -- Linear tickets attached to a task. The ticket id (ENG-123) is taken from the
    -- URL when the link is added; a task holds each ticket once.
    CREATE TABLE ticket_link (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id    INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
        url        TEXT NOT NULL,
        ticket     TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (task_id, ticket)
    );
", "
    -- A task can carry several categories, so the link moves out of the task row.
    -- The old index goes first: it has the name the new table takes.
    DROP INDEX task_category;
    CREATE TABLE task_category (
        task_id     INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
        category_id INTEGER NOT NULL REFERENCES category(id) ON DELETE CASCADE,
        PRIMARY KEY (task_id, category_id)
    );
    INSERT INTO task_category (task_id, category_id)
        SELECT id, category_id FROM task WHERE category_id IS NOT NULL;
    CREATE INDEX task_category_category ON task_category(category_id);
    ALTER TABLE task DROP COLUMN category_id;
", "
    -- GitHub pull requests attached to a task, as Linear tickets are. `pr` is
    -- owner/repo#number, taken from the URL; a task holds each pull request once.
    CREATE TABLE pr_link (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id    INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
        url        TEXT NOT NULL,
        pr         TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (task_id, pr)
    );
", "
    -- What the user has set, by name. For now: whether the MCP server is on, and its port.
    CREATE TABLE setting (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
    ) WITHOUT ROWID;
", "
    -- Claude Code sessions attached to a task: where the session ran and its id, which
    -- is what `claude --resume` needs, with any further options for it. A task holds each session once.
    CREATE TABLE session_link (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id    INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
        cwd        TEXT NOT NULL,
        session    TEXT NOT NULL,
        flags      TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        UNIQUE (task_id, session)
    );
"];

const PRIORITIES: &[&str] = &["low", "medium", "high"];
const GOAL_STATUSES: &[&str] = &["active", "completed", "archived"];
const TASK_STATUSES: &[&str] = &["inbox", "next", "waiting", "someday"];
const COLORS: &[&str] = &["green", "blue", "orange", "purple", "yellow", "sky", "red", "lime", "pink", "gray"];

/// The port the MCP server listens on until the user picks another.
pub const DEFAULT_MCP_PORT: u16 = 4747;

/// Whether the MCP server is wanted, and where. Off until the user turns it on.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct McpSettings {
    pub enabled: bool,
    pub port: u16,
}

/// A port as the user typed it: a whole number from 1024 to 65535.
pub fn parse_port(text: &str) -> Result<u16> {
    match text.trim().parse::<u16>() {
        Ok(port) if port >= 1024 => Ok(port),
        _ => Err(Error::Invalid("The port must be a whole number from 1024 to 65535.".into())),
    }
}

/// UTC timestamp in ISO 8601 with milliseconds, e.g. 2026-01-31T09:15:00.123Z.
const NOW: &str = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

/// The start of a local day as a timestamp like NOW's; ?1 says which day, as "-6 days" does.
const DONE_SINCE: &str = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', 'localtime', 'start of day', ?1, 'utc')";

/// The SQLite modifier that goes back to the first of `days` days ending today.
fn days_back(days: u32) -> String {
    format!("-{} days", days.saturating_sub(1))
}

const TASK_SELECT: &str = "SELECT id, title, description, due_date, priority, status, goal_id, \
     completed_at, created_at, updated_at FROM task";

const GOAL_SELECT: &str = "SELECT g.id, g.title, g.description, g.target_date, g.status, g.progress, \
     g.created_at, g.updated_at, \
     (SELECT COUNT(*) FROM task t WHERE t.goal_id = g.id), \
     (SELECT COUNT(*) FROM task t WHERE t.goal_id = g.id AND t.completed_at IS NOT NULL) \
     FROM goal g";

#[derive(Debug)]
pub enum Error {
    Invalid(String),
    NotFound,
    Sqlite(rusqlite::Error),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Error::Invalid(msg) => write!(f, "{msg}"),
            Error::NotFound => write!(f, "That item no longer exists."),
            Error::Sqlite(e) => write!(f, "Could not save to the local database: {e}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Error::Sqlite(e)
    }
}

pub type Result<T> = std::result::Result<T, Error>;

/// A task is pending while `completed_at` is null.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Task {
    pub id: i64,
    pub title: String,
    pub description: String,
    /// Local calendar date, YYYY-MM-DD.
    pub due_date: Option<String>,
    pub priority: String,
    /// The GTD list the task is in while pending, and returns to if reopened.
    pub status: String,
    /// The task's categories, by id.
    pub category_ids: Vec<i64>,
    pub goal_id: Option<i64>,
    pub completed_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    /// Checklist items in the order they were added.
    pub checklist: Vec<ChecklistItem>,
    /// Linear tickets in the order they were attached.
    pub tickets: Vec<TicketLink>,
    /// GitHub pull requests in the order they were attached.
    pub prs: Vec<PrLink>,
    /// Claude sessions in the order they were attached.
    #[serde(default)]
    pub sessions: Vec<SessionLink>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChecklistItem {
    pub id: i64,
    pub task_id: i64,
    pub title: String,
    pub done: bool,
}

/// A link to a Linear ticket. The UI shows `ticket` and opens `url` in the browser.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TicketLink {
    pub id: i64,
    pub task_id: i64,
    pub url: String,
    /// The ticket id from the URL, e.g. ENG-123.
    pub ticket: String,
}

/// A link to a GitHub pull request. The UI shows `pr` (without the owner) and opens `url` in the browser.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PrLink {
    pub id: i64,
    pub task_id: i64,
    pub url: String,
    /// The pull request named by the URL, e.g. acme/daybook#12.
    pub pr: String,
}

/// A Claude Code session that worked on the task. The UI shows both parts and builds
/// the command that resumes it; nothing here is ever run by the app.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionLink {
    pub id: i64,
    pub task_id: i64,
    /// The directory the session ran in, an absolute path.
    pub cwd: String,
    /// The session's id, as `claude --resume` takes it.
    pub session: String,
    /// Further options for `claude`, put after the id. Empty for none.
    #[serde(default)]
    pub flags: String,
}

/// `id: None` creates a task; otherwise the existing task is updated.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct TaskInput {
    pub id: Option<i64>,
    pub title: String,
    #[serde(default)]
    pub description: String,
    pub due_date: Option<String>,
    pub priority: String,
    pub status: String,
    /// Replaces the task's categories. Naming one twice is the same as naming it once.
    #[serde(default)]
    pub category_ids: Vec<i64>,
    pub goal_id: Option<i64>,
}

/// A named colour label for tasks. `color` is a palette name the UI knows how to paint.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Category {
    pub id: i64,
    pub name: String,
    pub color: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct CategoryInput {
    pub id: Option<i64>,
    pub name: String,
    pub color: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Goal {
    pub id: i64,
    pub title: String,
    pub description: String,
    pub target_date: Option<String>,
    pub status: String,
    /// Manual progress, 0-100. When null the UI derives progress from linked tasks.
    pub progress: Option<i64>,
    pub created_at: String,
    pub updated_at: String,
    pub task_total: i64,
    pub task_done: i64,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct GoalInput {
    pub id: Option<i64>,
    pub title: String,
    #[serde(default)]
    pub description: String,
    pub target_date: Option<String>,
    pub status: String,
    pub progress: Option<i64>,
}

pub struct Db {
    conn: Connection,
}

impl Db {
    pub fn open(path: &Path) -> Result<Db> {
        Db::init(Connection::open(path)?)
    }

    /// A database that lives only as long as it is held, for tests.
    #[cfg(test)]
    pub(crate) fn in_memory() -> Result<Db> {
        Db::init(Connection::open_in_memory()?)
    }

    fn init(mut conn: Connection) -> Result<Db> {
        conn.pragma_update(None, "foreign_keys", true)?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        for (i, sql) in MIGRATIONS.iter().enumerate().skip(version as usize) {
            let tx = conn.transaction()?;
            tx.execute_batch(sql)?;
            tx.pragma_update(None, "user_version", i as i64 + 1)?;
            tx.commit()?;
        }
        Ok(Db { conn })
    }

    // ---- settings ----

    fn setting(&self, key: &str) -> Result<Option<String>> {
        Ok(self.conn.query_row("SELECT value FROM setting WHERE key = ?1", [key], |r| r.get(0)).optional()?)
    }

    pub fn mcp_settings(&self) -> Result<McpSettings> {
        Ok(McpSettings {
            enabled: self.setting("mcp_enabled")?.as_deref() == Some("1"),
            port: self.setting("mcp_port")?.and_then(|p| parse_port(&p).ok()).unwrap_or(DEFAULT_MCP_PORT),
        })
    }

    pub fn set_mcp_settings(&mut self, settings: McpSettings) -> Result<()> {
        let tx = self.conn.transaction()?;
        for (key, value) in [("mcp_enabled", u16::from(settings.enabled)), ("mcp_port", settings.port)] {
            tx.execute("INSERT INTO setting (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2", (key, value.to_string()))?;
        }
        Ok(tx.commit()?)
    }

    // ---- days ----

    /// The local day it is now, YYYY-MM-DD.
    pub fn today(&self) -> Result<String> {
        Ok(self.conn.query_row("SELECT date('now', 'localtime')", [], |r| r.get(0))?)
    }

    /// A day as the day summary names it: "Thu 3 Dec", with the year when it is not this one.
    pub fn day_heading(&self, day: &str) -> Result<String> {
        const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
        const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        let day = self.date(Some(day.to_string()))?.ok_or_else(|| Error::Invalid("A day is required.".into()))?;
        let (weekday, month, number, year, this_year): (i64, i64, i64, String, String) = self.conn.query_row(
            "SELECT CAST(strftime('%w', ?1) AS INTEGER), CAST(strftime('%m', ?1) AS INTEGER), \
             CAST(strftime('%d', ?1) AS INTEGER), strftime('%Y', ?1), strftime('%Y', 'now', 'localtime')",
            [&day],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )?;
        let year = if year == this_year { String::new() } else { format!(" {year}") };
        Ok(format!("{} {number} {}{year}", WEEKDAYS[weekday as usize], MONTHS[month as usize - 1]))
    }

    // ---- tasks ----

    /// Every pending task, and the completed ones: all of them, or with `done_days`
    /// only those completed in that many local days, today included.
    pub fn list_tasks(&self, done_days: Option<u32>) -> Result<Vec<Task>> {
        let mut stmt = self.conn.prepare(&format!(
            "{TASK_SELECT} WHERE completed_at IS NULL OR ?1 IS NULL OR completed_at >= {DONE_SINCE} ORDER BY id"
        ))?;
        let tasks = stmt.query_map([done_days.map(days_back)], task_from_row)?.collect::<rusqlite::Result<_>>()?;
        self.with_parts(tasks)
    }

    /// The tasks completed on the local day `day` (YYYY-MM-DD), the latest first, however long ago that was.
    pub fn list_done_on(&self, day: &str) -> Result<Vec<Task>> {
        let day = self.date(Some(day.to_string()))?.ok_or_else(|| Error::Invalid("A day is required.".into()))?;
        // The day's two midnights are local; 'utc' turns each into a timestamp like the stored ones.
        let mut stmt = self.conn.prepare(&format!(
            "{TASK_SELECT} WHERE completed_at >= strftime('%Y-%m-%dT%H:%M:%fZ', ?1, 'utc') \
             AND completed_at < strftime('%Y-%m-%dT%H:%M:%fZ', ?1, '+1 day', 'utc') \
             ORDER BY completed_at DESC, id DESC"
        ))?;
        let tasks = stmt.query_map([day], task_from_row)?.collect::<rusqlite::Result<_>>()?;
        self.with_parts(tasks)
    }

    /// Gives each task what it carries: its categories, checklist, tickets and pull requests.
    fn with_parts(&self, mut tasks: Vec<Task>) -> Result<Vec<Task>> {
        let mut checklists = self.checklists(None)?;
        let mut tickets = self.tickets(None)?;
        let mut prs = self.prs(None)?;
        let mut sessions = self.sessions(None)?;
        let mut categories = self.task_categories(None)?;
        for task in &mut tasks {
            task.category_ids = categories.remove(&task.id).unwrap_or_default();
            task.checklist = checklists.remove(&task.id).unwrap_or_default();
            task.tickets = tickets.remove(&task.id).unwrap_or_default();
            task.prs = prs.remove(&task.id).unwrap_or_default();
            task.sessions = sessions.remove(&task.id).unwrap_or_default();
        }
        Ok(tasks)
    }

    /// How many completed tasks `list_tasks` leaves out for the same `done_days`.
    pub fn count_older_done(&self, done_days: u32) -> Result<i64> {
        Ok(self.conn.query_row(
            &format!("SELECT COUNT(*) FROM task WHERE completed_at < {DONE_SINCE}"),
            [days_back(done_days)],
            |r| r.get(0),
        )?)
    }

    pub fn get_task(&self, id: i64) -> Result<Task> {
        let mut task = self
            .conn
            .query_row(&format!("{TASK_SELECT} WHERE id = ?1"), [id], task_from_row)
            .optional()?
            .ok_or(Error::NotFound)?;
        task.checklist = self.checklists(Some(id))?.remove(&id).unwrap_or_default();
        task.tickets = self.tickets(Some(id))?.remove(&id).unwrap_or_default();
        task.prs = self.prs(Some(id))?.remove(&id).unwrap_or_default();
        task.sessions = self.sessions(Some(id))?.remove(&id).unwrap_or_default();
        task.category_ids = self.task_categories(Some(id))?.remove(&id).unwrap_or_default();
        Ok(task)
    }

    /// Category ids grouped by task, for one task or for all of them.
    fn task_categories(&self, task_id: Option<i64>) -> Result<HashMap<i64, Vec<i64>>> {
        let mut stmt = self.conn.prepare(
            "SELECT task_id, category_id FROM task_category \
             WHERE ?1 IS NULL OR task_id = ?1 ORDER BY category_id",
        )?;
        let pairs = stmt.query_map([task_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?;
        let mut by_task: HashMap<i64, Vec<i64>> = HashMap::new();
        for pair in pairs {
            let (task, category) = pair?;
            by_task.entry(task).or_default().push(category);
        }
        Ok(by_task)
    }

    /// Checklist items grouped by task, for one task or for all of them.
    fn checklists(&self, task_id: Option<i64>) -> Result<HashMap<i64, Vec<ChecklistItem>>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, task_id, title, done FROM checklist_item \
             WHERE ?1 IS NULL OR task_id = ?1 ORDER BY id",
        )?;
        let items = stmt.query_map([task_id], |r| {
            Ok(ChecklistItem { id: r.get(0)?, task_id: r.get(1)?, title: r.get(2)?, done: r.get(3)? })
        })?;
        let mut by_task: HashMap<i64, Vec<ChecklistItem>> = HashMap::new();
        for item in items {
            let item = item?;
            by_task.entry(item.task_id).or_default().push(item);
        }
        Ok(by_task)
    }

    /// Claude sessions grouped by task, for one task or for all of them.
    fn sessions(&self, task_id: Option<i64>) -> Result<HashMap<i64, Vec<SessionLink>>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, task_id, cwd, session, flags FROM session_link \
             WHERE ?1 IS NULL OR task_id = ?1 ORDER BY id",
        )?;
        let links = stmt.query_map([task_id], |r| {
            Ok(SessionLink { id: r.get(0)?, task_id: r.get(1)?, cwd: r.get(2)?, session: r.get(3)?, flags: r.get(4)? })
        })?;
        let mut by_task: HashMap<i64, Vec<SessionLink>> = HashMap::new();
        for link in links {
            let link = link?;
            by_task.entry(link.task_id).or_default().push(link);
        }
        Ok(by_task)
    }

    /// Pull request links grouped by task, for one task or for all of them.
    fn prs(&self, task_id: Option<i64>) -> Result<HashMap<i64, Vec<PrLink>>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, task_id, url, pr FROM pr_link \
             WHERE ?1 IS NULL OR task_id = ?1 ORDER BY id",
        )?;
        let links = stmt.query_map([task_id], |r| {
            Ok(PrLink { id: r.get(0)?, task_id: r.get(1)?, url: r.get(2)?, pr: r.get(3)? })
        })?;
        let mut by_task: HashMap<i64, Vec<PrLink>> = HashMap::new();
        for link in links {
            let link = link?;
            by_task.entry(link.task_id).or_default().push(link);
        }
        Ok(by_task)
    }

    /// Ticket links grouped by task, for one task or for all of them.
    fn tickets(&self, task_id: Option<i64>) -> Result<HashMap<i64, Vec<TicketLink>>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, task_id, url, ticket FROM ticket_link \
             WHERE ?1 IS NULL OR task_id = ?1 ORDER BY id",
        )?;
        let links = stmt.query_map([task_id], |r| {
            Ok(TicketLink { id: r.get(0)?, task_id: r.get(1)?, url: r.get(2)?, ticket: r.get(3)? })
        })?;
        let mut by_task: HashMap<i64, Vec<TicketLink>> = HashMap::new();
        for link in links {
            let link = link?;
            by_task.entry(link.task_id).or_default().push(link);
        }
        Ok(by_task)
    }

    pub fn save_task(&mut self, input: TaskInput) -> Result<Task> {
        let title = required(&input.title, "A task needs a title.")?;
        let due_date = self.date(input.due_date)?;
        one_of(&input.priority, PRIORITIES, "priority")?;
        one_of(&input.status, TASK_STATUSES, "status")?;
        let fields = params![
            title,
            input.description.trim(),
            due_date,
            input.priority,
            input.status,
            input.goal_id
        ];

        // One transaction, so a task is never saved with only some of its categories.
        let tx = self.conn.transaction()?;
        let id = match input.id {
            None => {
                tx.execute(
                    &format!(
                        "INSERT INTO task (title, description, due_date, priority, status, goal_id, \
                         created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, {NOW}, {NOW})"
                    ),
                    fields,
                )?;
                tx.last_insert_rowid()
            }
            Some(id) => {
                let changed = tx.execute(
                    &format!(
                        "UPDATE task SET title = ?1, description = ?2, due_date = ?3, priority = ?4, \
                         status = ?5, goal_id = ?6, updated_at = {NOW} WHERE id = {id}"
                    ),
                    fields,
                )?;
                found(changed)?;
                id
            }
        };
        tx.execute("DELETE FROM task_category WHERE task_id = ?1", [id])?;
        for category_id in &input.category_ids {
            tx.execute(
                "INSERT OR IGNORE INTO task_category (task_id, category_id) VALUES (?1, ?2)",
                params![id, category_id],
            )?;
        }
        tx.commit()?;
        self.get_task(id)
    }

    pub fn set_task_completed(&mut self, id: i64, completed: bool) -> Result<Task> {
        let changed = self.conn.execute(
            &format!(
                "UPDATE task SET completed_at = CASE WHEN ?2 THEN {NOW} END, updated_at = {NOW} WHERE id = ?1"
            ),
            params![id, completed],
        )?;
        found(changed)?;
        self.get_task(id)
    }

    /// Moves the task to a GTD list. A completed task dropped on a list is pending again.
    pub fn set_task_status(&mut self, id: i64, status: &str) -> Result<Task> {
        one_of(status, TASK_STATUSES, "status")?;
        let changed = self.conn.execute(
            &format!("UPDATE task SET status = ?2, completed_at = NULL, updated_at = {NOW} WHERE id = ?1"),
            params![id, status],
        )?;
        found(changed)?;
        self.get_task(id)
    }

    /// Undoes a move: puts the task back in the list it was in, done on the day it was done.
    pub fn place_task(&mut self, id: i64, status: &str, completed_at: Option<&str>) -> Result<Task> {
        one_of(status, TASK_STATUSES, "status")?;
        let changed = self.conn.execute(
            &format!("UPDATE task SET status = ?2, completed_at = ?3, updated_at = {NOW} WHERE id = ?1"),
            params![id, status, completed_at],
        )?;
        found(changed)?;
        self.get_task(id)
    }

    pub fn delete_task(&mut self, id: i64) -> Result<()> {
        found(self.conn.execute("DELETE FROM task WHERE id = ?1", [id])?)
    }

    /// Undoes a delete: puts the task back as it was, with its id, dates, checklist and
    /// tickets. A category or goal that has gone in the meantime is simply left off.
    pub fn restore_task(&mut self, task: Task) -> Result<Task> {
        let title = required(&task.title, "A task needs a title.")?;
        // Stored links are opened without another check, so they are checked here as on the way in.
        if task.tickets.iter().any(|l| linear_ticket(&l.url).as_deref() != Some(l.ticket.as_str())) {
            return Err(Error::Invalid(NOT_A_TICKET.into()));
        }
        if task.prs.iter().any(|l| github_pr(&l.url).as_deref() != Some(l.pr.as_str())) {
            return Err(Error::Invalid(NOT_A_PR.into()));
        }
        // The copied command is pasted into a terminal, so these are checked again too.
        for link in &task.sessions {
            if claude_session(&link.cwd, &link.session, &link.flags)? != (link.cwd.as_str(), link.session.as_str(), link.flags.as_str()) {
                return Err(Error::Invalid(NOT_A_DIRECTORY.into()));
            }
        }

        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO task (id, title, description, due_date, priority, status, goal_id, \
             completed_at, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, (SELECT id FROM goal WHERE id = ?7), ?8, ?9, ?10)",
            params![
                task.id,
                title,
                task.description,
                task.due_date,
                task.priority,
                task.status,
                task.goal_id,
                task.completed_at,
                task.created_at,
                task.updated_at
            ],
        )?;
        for category_id in &task.category_ids {
            tx.execute(
                "INSERT OR IGNORE INTO task_category (task_id, category_id) SELECT ?1, id FROM category WHERE id = ?2",
                params![task.id, category_id],
            )?;
        }
        for item in &task.checklist {
            tx.execute(
                &format!("INSERT INTO checklist_item (id, task_id, title, done, created_at) VALUES (?1, ?2, ?3, ?4, {NOW})"),
                params![item.id, task.id, item.title, item.done],
            )?;
        }
        for link in &task.tickets {
            tx.execute(
                &format!("INSERT INTO ticket_link (id, task_id, url, ticket, created_at) VALUES (?1, ?2, ?3, ?4, {NOW})"),
                params![link.id, task.id, link.url, link.ticket],
            )?;
        }
        for link in &task.prs {
            tx.execute(
                &format!("INSERT INTO pr_link (id, task_id, url, pr, created_at) VALUES (?1, ?2, ?3, ?4, {NOW})"),
                params![link.id, task.id, link.url, link.pr],
            )?;
        }
        for link in &task.sessions {
            tx.execute(
                &format!("INSERT INTO session_link (id, task_id, cwd, session, flags, created_at) VALUES (?1, ?2, ?3, ?4, ?5, {NOW})"),
                params![link.id, task.id, link.cwd, link.session, link.flags],
            )?;
        }
        tx.commit()?;
        self.get_task(task.id)
    }

    /// The task after a change to what it carries (its checklist, tickets, pull requests or sessions),
    /// which counts as an update of the task itself.
    fn touched(&mut self, task_id: i64) -> Result<Task> {
        self.conn.execute(&format!("UPDATE task SET updated_at = {NOW} WHERE id = ?1"), [task_id])?;
        self.get_task(task_id)
    }

    // ---- checklists ----

    /// Each of these returns the task so the caller sees its whole checklist.
    pub fn add_checklist_item(&mut self, task_id: i64, title: &str) -> Result<Task> {
        let title = required(title, NO_ITEM_TEXT)?;
        self.get_task(task_id)?;
        self.conn.execute(
            &format!("INSERT INTO checklist_item (task_id, title, created_at) VALUES (?1, ?2, {NOW})"),
            params![task_id, title],
        )?;
        self.touched(task_id)
    }

    /// Replaces the task's whole checklist with these items, each with its text and whether it is ticked.
    /// An item with no text refuses them all.
    pub fn set_checklist(&mut self, task_id: i64, items: &[(String, bool)]) -> Result<Task> {
        let items = items.iter().map(|(title, done)| Ok((required(title, NO_ITEM_TEXT)?, *done))).collect::<Result<Vec<_>>>()?;
        self.get_task(task_id)?;
        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM checklist_item WHERE task_id = ?1", [task_id])?;
        for (title, done) in &items {
            tx.execute(
                &format!("INSERT INTO checklist_item (task_id, title, done, created_at) VALUES (?1, ?2, ?3, {NOW})"),
                params![task_id, title, done],
            )?;
        }
        tx.commit()?;
        self.touched(task_id)
    }

    pub fn set_checklist_item_done(&mut self, id: i64, done: bool) -> Result<Task> {
        let task_id = self.checklist_item_task(id)?;
        self.conn.execute("UPDATE checklist_item SET done = ?2 WHERE id = ?1", params![id, done])?;
        self.touched(task_id)
    }

    pub fn delete_checklist_item(&mut self, id: i64) -> Result<Task> {
        let task_id = self.checklist_item_task(id)?;
        self.conn.execute("DELETE FROM checklist_item WHERE id = ?1", [id])?;
        self.touched(task_id)
    }

    pub fn set_checklist_item_title(&mut self, id: i64, title: &str) -> Result<Task> {
        let title = required(title, NO_ITEM_TEXT)?;
        let task_id = self.checklist_item_task(id)?;
        self.conn.execute("UPDATE checklist_item SET title = ?2 WHERE id = ?1", params![id, title])?;
        self.touched(task_id)
    }

    /// Undoes removing an item. It gets its id back, and with it its place in the list.
    pub fn restore_checklist_item(&mut self, item: ChecklistItem) -> Result<Task> {
        let title = required(&item.title, NO_ITEM_TEXT)?;
        self.get_task(item.task_id)?;
        self.conn.execute(
            &format!("INSERT INTO checklist_item (id, task_id, title, done, created_at) VALUES (?1, ?2, ?3, ?4, {NOW})"),
            params![item.id, item.task_id, title, item.done],
        )?;
        self.touched(item.task_id)
    }

    fn checklist_item_task(&self, id: i64) -> Result<i64> {
        self.conn
            .query_row("SELECT task_id FROM checklist_item WHERE id = ?1", [id], |r| r.get(0))
            .optional()?
            .ok_or(Error::NotFound)
    }

    // ---- ticket links ----

    /// Attaches a Linear ticket to the task. Attaching a ticket the task already has changes nothing.
    pub fn add_ticket_link(&mut self, task_id: i64, url: &str) -> Result<Task> {
        let url = url.trim();
        let ticket = linear_ticket(url).ok_or_else(|| Error::Invalid(NOT_A_TICKET.into()))?;
        self.get_task(task_id)?;
        self.conn.execute(
            &format!("INSERT OR IGNORE INTO ticket_link (task_id, url, ticket, created_at) VALUES (?1, ?2, ?3, {NOW})"),
            params![task_id, url, ticket],
        )?;
        self.touched(task_id)
    }

    pub fn delete_ticket_link(&mut self, id: i64) -> Result<Task> {
        let task_id: i64 = self
            .conn
            .query_row("SELECT task_id FROM ticket_link WHERE id = ?1", [id], |r| r.get(0))
            .optional()?
            .ok_or(Error::NotFound)?;
        self.conn.execute("DELETE FROM ticket_link WHERE id = ?1", [id])?;
        self.touched(task_id)
    }

    /// Undoes removing a ticket. The address is checked again, as on the way in.
    pub fn restore_ticket_link(&mut self, link: TicketLink) -> Result<Task> {
        if linear_ticket(&link.url).as_deref() != Some(link.ticket.as_str()) {
            return Err(Error::Invalid(NOT_A_TICKET.into()));
        }
        self.get_task(link.task_id)?;
        self.conn.execute(
            &format!("INSERT INTO ticket_link (id, task_id, url, ticket, created_at) VALUES (?1, ?2, ?3, ?4, {NOW})"),
            params![link.id, link.task_id, link.url, link.ticket],
        )?;
        self.touched(link.task_id)
    }

    /// The address to open for a link. Only URLs that passed `linear_ticket` are ever stored.
    pub fn ticket_link_url(&self, id: i64) -> Result<String> {
        self.conn
            .query_row("SELECT url FROM ticket_link WHERE id = ?1", [id], |r| r.get(0))
            .optional()?
            .ok_or(Error::NotFound)
    }

    // ---- pull request links ----

    /// Attaches a GitHub pull request to the task. Attaching one the task already has changes nothing.
    pub fn add_pr_link(&mut self, task_id: i64, url: &str) -> Result<Task> {
        let url = url.trim();
        let pr = github_pr(url).ok_or_else(|| Error::Invalid(NOT_A_PR.into()))?;
        self.get_task(task_id)?;
        self.conn.execute(
            &format!("INSERT OR IGNORE INTO pr_link (task_id, url, pr, created_at) VALUES (?1, ?2, ?3, {NOW})"),
            params![task_id, url, pr],
        )?;
        self.touched(task_id)
    }

    pub fn delete_pr_link(&mut self, id: i64) -> Result<Task> {
        let task_id: i64 = self
            .conn
            .query_row("SELECT task_id FROM pr_link WHERE id = ?1", [id], |r| r.get(0))
            .optional()?
            .ok_or(Error::NotFound)?;
        self.conn.execute("DELETE FROM pr_link WHERE id = ?1", [id])?;
        self.touched(task_id)
    }

    /// Undoes removing a pull request. The address is checked again, as on the way in.
    pub fn restore_pr_link(&mut self, link: PrLink) -> Result<Task> {
        if github_pr(&link.url).as_deref() != Some(link.pr.as_str()) {
            return Err(Error::Invalid(NOT_A_PR.into()));
        }
        self.get_task(link.task_id)?;
        self.conn.execute(
            &format!("INSERT INTO pr_link (id, task_id, url, pr, created_at) VALUES (?1, ?2, ?3, ?4, {NOW})"),
            params![link.id, link.task_id, link.url, link.pr],
        )?;
        self.touched(link.task_id)
    }

    /// The address to open for a link. Only URLs that passed `github_pr` are ever stored.
    pub fn pr_link_url(&self, id: i64) -> Result<String> {
        self.conn
            .query_row("SELECT url FROM pr_link WHERE id = ?1", [id], |r| r.get(0))
            .optional()?
            .ok_or(Error::NotFound)
    }

    // ---- Claude sessions ----

    /// Attaches a Claude session to the task. Attaching one the task already has changes nothing.
    pub fn add_session_link(&mut self, task_id: i64, cwd: &str, session: &str, flags: &str) -> Result<Task> {
        let (cwd, session, flags) = claude_session(cwd, session, flags)?;
        self.get_task(task_id)?;
        self.conn.execute(
            &format!("INSERT OR IGNORE INTO session_link (task_id, cwd, session, flags, created_at) VALUES (?1, ?2, ?3, ?4, {NOW})"),
            params![task_id, cwd, session, flags],
        )?;
        self.touched(task_id)
    }

    pub fn delete_session_link(&mut self, id: i64) -> Result<Task> {
        let task_id: i64 = self
            .conn
            .query_row("SELECT task_id FROM session_link WHERE id = ?1", [id], |r| r.get(0))
            .optional()?
            .ok_or(Error::NotFound)?;
        self.conn.execute("DELETE FROM session_link WHERE id = ?1", [id])?;
        self.touched(task_id)
    }

    /// Undoes removing a session. Its parts are checked again, as on the way in.
    pub fn restore_session_link(&mut self, link: SessionLink) -> Result<Task> {
        if claude_session(&link.cwd, &link.session, &link.flags)? != (link.cwd.as_str(), link.session.as_str(), link.flags.as_str()) {
            return Err(Error::Invalid(NOT_A_DIRECTORY.into()));
        }
        self.get_task(link.task_id)?;
        self.conn.execute(
            &format!("INSERT OR IGNORE INTO session_link (id, task_id, cwd, session, flags, created_at) VALUES (?1, ?2, ?3, ?4, ?5, {NOW})"),
            params![link.id, link.task_id, link.cwd, link.session, link.flags],
        )?;
        self.touched(link.task_id)
    }

    // ---- categories ----

    pub fn list_categories(&self) -> Result<Vec<Category>> {
        let mut stmt = self.conn.prepare("SELECT id, name, color FROM category ORDER BY name")?;
        let categories = stmt.query_map([], category_from_row)?.collect::<rusqlite::Result<_>>()?;
        Ok(categories)
    }

    pub fn save_category(&mut self, input: CategoryInput) -> Result<Category> {
        let name = required(&input.name, "A category needs a name.")?;
        one_of(&input.color, COLORS, "color")?;
        let taken: bool = self.conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM category WHERE name = ?1 AND id IS NOT ?2)",
            params![name, input.id],
            |r| r.get(0),
        )?;
        if taken {
            return Err(Error::Invalid(format!("There is already a category called \"{name}\".")));
        }

        let id = match input.id {
            None => {
                self.conn.execute("INSERT INTO category (name, color) VALUES (?1, ?2)", params![name, input.color])?;
                self.conn.last_insert_rowid()
            }
            Some(id) => {
                let changed = self
                    .conn
                    .execute("UPDATE category SET name = ?1, color = ?2 WHERE id = ?3", params![name, input.color, id])?;
                found(changed)?;
                id
            }
        };
        Ok(self.conn.query_row("SELECT id, name, color FROM category WHERE id = ?1", [id], category_from_row)?)
    }

    /// Deletes the category; its tasks are kept and simply lose that label.
    pub fn delete_category(&mut self, id: i64) -> Result<()> {
        found(self.conn.execute("DELETE FROM category WHERE id = ?1", [id])?)
    }

    // ---- goals ----

    pub fn list_goals(&self) -> Result<Vec<Goal>> {
        let mut stmt = self.conn.prepare(&format!("{GOAL_SELECT} ORDER BY g.id"))?;
        let goals = stmt.query_map([], goal_from_row)?.collect::<rusqlite::Result<_>>()?;
        Ok(goals)
    }

    pub fn get_goal(&self, id: i64) -> Result<Goal> {
        self.conn
            .query_row(&format!("{GOAL_SELECT} WHERE g.id = ?1"), [id], goal_from_row)
            .optional()?
            .ok_or(Error::NotFound)
    }

    pub fn save_goal(&mut self, input: GoalInput) -> Result<Goal> {
        let title = required(&input.title, "A goal needs a title.")?;
        let target_date = self.date(input.target_date)?;
        one_of(&input.status, GOAL_STATUSES, "status")?;
        if input.progress.is_some_and(|p| !(0..=100).contains(&p)) {
            return Err(Error::Invalid("Progress must be between 0 and 100.".into()));
        }
        let fields = params![title, input.description.trim(), target_date, input.status, input.progress];

        let id = match input.id {
            None => {
                self.conn.execute(
                    &format!(
                        "INSERT INTO goal (title, description, target_date, status, progress, created_at, updated_at) \
                         VALUES (?1, ?2, ?3, ?4, ?5, {NOW}, {NOW})"
                    ),
                    fields,
                )?;
                self.conn.last_insert_rowid()
            }
            Some(id) => {
                let changed = self.conn.execute(
                    &format!(
                        "UPDATE goal SET title = ?1, description = ?2, target_date = ?3, status = ?4, \
                         progress = ?5, updated_at = {NOW} WHERE id = {id}"
                    ),
                    fields,
                )?;
                found(changed)?;
                id
            }
        };
        self.get_goal(id)
    }

    /// Deletes the goal; its tasks are kept and simply unlinked.
    pub fn delete_goal(&mut self, id: i64) -> Result<()> {
        found(self.conn.execute("DELETE FROM goal WHERE id = ?1", [id])?)
    }

    /// Normalises an optional date and rejects anything that is not a real YYYY-MM-DD day.
    fn date(&self, value: Option<String>) -> Result<Option<String>> {
        let Some(value) = optional(value) else {
            return Ok(None);
        };
        // SQLite's date() returns NULL for garbage and rolls over impossible days
        // (Feb 30 -> Mar 2), so only a real, canonical date survives the round trip.
        let valid: bool = self.conn.query_row("SELECT date(?1) IS ?1", [&value], |r| r.get(0))?;
        if valid {
            Ok(Some(value))
        } else {
            Err(Error::Invalid(format!("\"{value}\" is not a valid date.")))
        }
    }
}

fn task_from_row(r: &Row) -> rusqlite::Result<Task> {
    Ok(Task {
        id: r.get(0)?,
        title: r.get(1)?,
        description: r.get(2)?,
        due_date: r.get(3)?,
        priority: r.get(4)?,
        status: r.get(5)?,
        category_ids: Vec::new(),
        goal_id: r.get(6)?,
        completed_at: r.get(7)?,
        created_at: r.get(8)?,
        updated_at: r.get(9)?,
        checklist: Vec::new(),
        tickets: Vec::new(),
        prs: Vec::new(),
        sessions: Vec::new(),
    })
}

fn category_from_row(r: &Row) -> rusqlite::Result<Category> {
    Ok(Category { id: r.get(0)?, name: r.get(1)?, color: r.get(2)? })
}

fn goal_from_row(r: &Row) -> rusqlite::Result<Goal> {
    Ok(Goal {
        id: r.get(0)?,
        title: r.get(1)?,
        description: r.get(2)?,
        target_date: r.get(3)?,
        status: r.get(4)?,
        progress: r.get(5)?,
        created_at: r.get(6)?,
        updated_at: r.get(7)?,
        task_total: r.get(8)?,
        task_done: r.get(9)?,
    })
}

/// The ticket id of a Linear issue URL, upper-cased: https://linear.app/acme/issue/eng-123/fix-login -> ENG-123.
/// None for anything else. src/lib/domain.ts has the same rule for quick add.
pub(crate) fn linear_ticket(url: &str) -> Option<String> {
    if url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    let path = url.strip_prefix("https://linear.app/")?.split(['?', '#']).next()?;
    let mut parts = path.split('/');
    let workspace = parts.next()?;
    if workspace.is_empty() || parts.next()? != "issue" {
        return None;
    }
    let id = parts.next()?;
    let (team, number) = id.split_once('-')?;
    let team_ok = team.starts_with(|c: char| c.is_ascii_alphabetic()) && team.chars().all(|c| c.is_ascii_alphanumeric());
    let number_ok = !number.is_empty() && number.chars().all(|c| c.is_ascii_digit());
    (team_ok && number_ok).then(|| id.to_ascii_uppercase())
}

pub(crate) const NO_ITEM_TEXT: &str = "A checklist item needs some text.";
pub(crate) const NOT_A_TICKET: &str = "That is not a Linear ticket link (https://linear.app/…/issue/ABC-123).";
pub(crate) const NOT_A_PR: &str = "That is not a GitHub pull request link (https://github.com/…/…/pull/123).";

/// The pull request of a GitHub URL, as owner/repo#number in lower case:
/// https://github.com/Acme/Daybook/pull/12/files -> acme/daybook#12.
/// None for anything else. src/lib/domain.ts has the same rule for quick add.
pub(crate) fn github_pr(url: &str) -> Option<String> {
    if url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    let path = url.strip_prefix("https://github.com/")?.split(['?', '#']).next()?;
    let mut parts = path.split('/');
    let name = |part: &str| !part.is_empty() && part.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    let (owner, repo) = (parts.next()?, parts.next()?);
    if !name(owner) || !name(repo) || parts.next()? != "pull" {
        return None;
    }
    let number = parts.next()?;
    let number_ok = !number.is_empty() && number.len() <= 9 && number.chars().all(|c| c.is_ascii_digit());
    number_ok.then(|| format!("{owner}/{repo}#{number}").to_ascii_lowercase())
}

/// A pull request as an agent may write it, owner/repo#123, as its link.
/// Anything else is given back as it came, for github_pr to judge.
pub(crate) fn pr_url(text: &str) -> String {
    let text = text.trim();
    if let Some((repo, number)) = text.split_once('#') {
        let url = format!("https://github.com/{repo}/pull/{number}");
        if !text.contains(':') && number.chars().all(|c| c.is_ascii_digit()) && github_pr(&url).is_some() {
            return url;
        }
    }
    text.to_string()
}

pub(crate) const NOT_A_DIRECTORY: &str = "The working directory must be a full path, such as /Users/me/project.";
pub(crate) const NOT_A_SESSION: &str = "A session ID has only letters, digits, hyphens and underscores.";
pub(crate) const NOT_FLAGS: &str = "Flags have only letters, digits, spaces and these: - _ = . , /";

/// The parts of a Claude session, as they are stored, or why they are refused.
/// The UI builds a command from them that is pasted into a terminal, so all are kept
/// narrow: a full path on one line, an id that cannot be read as anything but a word
/// (it may not start with a hyphen, or `claude --resume` would take it for an option),
/// and flags with nothing in them that a shell reads as more than plain words.
pub(crate) fn claude_session<'a>(cwd: &'a str, session: &'a str, flags: &'a str) -> Result<(&'a str, &'a str, &'a str)> {
    let cwd = cwd.trim_matches([' ', '\t']);
    let mut chars = cwd.chars();
    let (first, second) = (chars.next(), chars.next());
    let absolute = first == Some('/') || (first.is_some_and(|c| c.is_ascii_alphabetic()) && second == Some(':'));
    if !absolute || cwd.chars().any(char::is_control) {
        return Err(Error::Invalid(NOT_A_DIRECTORY.into()));
    }
    let session = session.trim_matches([' ', '\t']);
    let word = !session.is_empty() && session.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'));
    if !word || session.starts_with('-') {
        return Err(Error::Invalid(NOT_A_SESSION.into()));
    }
    let flags = flags.trim_matches(' ');
    if !flags.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_' | '=' | '.' | ',' | '/')) {
        return Err(Error::Invalid(NOT_FLAGS.into()));
    }
    Ok((cwd, session, flags))
}

fn required(value: &str, message: &str) -> Result<String> {
    let value = value.trim();
    if value.is_empty() {
        Err(Error::Invalid(message.into()))
    } else {
        Ok(value.to_string())
    }
}

/// Trims, and treats blank as absent.
fn optional(value: Option<String>) -> Option<String> {
    value.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn one_of(value: &str, allowed: &[&str], what: &str) -> Result<()> {
    if allowed.contains(&value) {
        Ok(())
    } else {
        Err(Error::Invalid(format!("Unknown {what} \"{value}\".")))
    }
}

fn found(rows_changed: usize) -> Result<()> {
    if rows_changed == 0 {
        Err(Error::NotFound)
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Db {
        Db::init(Connection::open_in_memory().unwrap()).unwrap()
    }

    fn task(title: &str) -> TaskInput {
        TaskInput { title: title.into(), priority: "medium".into(), status: "inbox".into(), ..Default::default() }
    }

    fn category(name: &str, color: &str) -> CategoryInput {
        CategoryInput { id: None, name: name.into(), color: color.into() }
    }

    fn goal(title: &str) -> GoalInput {
        GoalInput { title: title.into(), status: "active".into(), ..Default::default() }
    }

    #[test]
    fn creates_and_lists_tasks() {
        let mut db = db();
        let home = db.save_category(category("Home", "green")).unwrap().id;
        let created = db
            .save_task(TaskInput {
                title: "  Pay rent ".into(),
                description: " by transfer ".into(),
                due_date: Some("2026-03-01".into()),
                priority: "high".into(),
                status: "next".into(),
                category_ids: vec![home],
                ..Default::default()
            })
            .unwrap();

        assert_eq!(created.title, "Pay rent");
        assert_eq!(created.description, "by transfer");
        assert_eq!(created.due_date.as_deref(), Some("2026-03-01"));
        assert_eq!(created.status, "next");
        assert_eq!(created.category_ids, [home]);
        assert_eq!(created.completed_at, None);
        assert!(created.created_at.ends_with('Z'));
        assert_eq!(db.list_tasks(None).unwrap(), vec![created]);
    }

    #[test]
    fn updates_a_task_and_keeps_its_identity() {
        let mut db = db();
        let created = db.save_task(task("Draft")).unwrap();
        let updated = db
            .save_task(TaskInput { id: Some(created.id), priority: "low".into(), status: "waiting".into(), ..task("Final") })
            .unwrap();

        assert_eq!(updated.id, created.id);
        assert_eq!(updated.title, "Final");
        assert_eq!(updated.priority, "low");
        assert_eq!(updated.status, "waiting");
        assert_eq!(updated.created_at, created.created_at);
        assert_eq!(db.list_tasks(None).unwrap().len(), 1);
    }

    #[test]
    fn rejects_invalid_tasks() {
        let mut db = db();
        assert!(matches!(db.save_task(task("   ")), Err(Error::Invalid(_))));
        assert!(matches!(db.save_task(TaskInput { priority: "urgent".into(), ..task("x") }), Err(Error::Invalid(_))));
        for bad in ["tomorrow", "2026-02-30", "2026-1-5", "2026-01-05T10:00"] {
            let input = TaskInput { due_date: Some(bad.into()), ..task("x") };
            assert!(matches!(db.save_task(input), Err(Error::Invalid(_))), "{bad} should be rejected");
        }
        assert!(matches!(db.save_task(TaskInput { status: "done".into(), ..task("x") }), Err(Error::Invalid(_))));
        assert!(db.save_task(TaskInput { goal_id: Some(99), ..task("x") }).is_err(), "unknown goal");
        assert!(db.save_task(TaskInput { category_ids: vec![99], ..task("x") }).is_err(), "unknown category");
        assert!(db.list_tasks(None).unwrap().is_empty());
    }

    #[test]
    fn completes_and_reopens_a_task() {
        let mut db = db();
        let id = db.save_task(task("Call bank")).unwrap().id;

        let done = db.set_task_completed(id, true).unwrap();
        assert!(done.completed_at.is_some());

        let reopened = db.set_task_completed(id, false).unwrap();
        assert_eq!(reopened.completed_at, None);
    }

    #[test]
    fn puts_a_task_back_where_a_move_took_it_from() {
        let mut db = db();
        let id = db.save_task(TaskInput { status: "waiting".into(), ..task("Call bank") }).unwrap().id;
        let done = db.set_task_completed(id, true).unwrap();

        // Dragged out of Done to another list, then undone: done again, on the same day, in its old list.
        db.set_task_status(id, "someday").unwrap();
        let back = db.place_task(id, "waiting", done.completed_at.as_deref()).unwrap();
        assert_eq!((back.status.as_str(), &back.completed_at), ("waiting", &done.completed_at));

        let pending = db.place_task(id, "inbox", None).unwrap();
        assert_eq!((pending.status.as_str(), pending.completed_at), ("inbox", None));

        assert!(matches!(db.place_task(id, "done", None), Err(Error::Invalid(_))));
        assert!(matches!(db.place_task(99, "inbox", None), Err(Error::NotFound)));
    }

    #[test]
    fn moves_a_task_between_lists() {
        let mut db = db();
        let id = db.save_task(task("Call bank")).unwrap().id;
        assert_eq!(db.get_task(id).unwrap().status, "inbox");

        assert_eq!(db.set_task_status(id, "waiting").unwrap().status, "waiting");

        // Completing keeps the list, so reopening puts the task back where it was.
        assert_eq!(db.set_task_completed(id, true).unwrap().status, "waiting");
        assert_eq!(db.set_task_completed(id, false).unwrap().status, "waiting");

        // Moving a completed task to a list reopens it.
        db.set_task_completed(id, true).unwrap();
        let moved = db.set_task_status(id, "next").unwrap();
        assert_eq!((moved.status.as_str(), moved.completed_at), ("next", None));

        assert!(matches!(db.set_task_status(id, "done"), Err(Error::Invalid(_))));
        assert!(matches!(db.set_task_status(99, "next"), Err(Error::NotFound)));
    }

    #[test]
    fn manages_categories() {
        let mut db = db();
        let work = db.save_category(category("  Work ", "blue")).unwrap();
        let home = db.save_category(category("Home", "green")).unwrap();
        assert_eq!(work.name, "Work");
        assert_eq!(db.list_categories().unwrap(), vec![home.clone(), work.clone()], "sorted by name");

        let renamed = db.save_category(CategoryInput { id: Some(work.id), ..category("Office", "red") }).unwrap();
        assert_eq!((renamed.id, renamed.name.as_str(), renamed.color.as_str()), (work.id, "Office", "red"));
        // A category may be saved under its own name, in any case.
        db.save_category(CategoryInput { id: Some(work.id), ..category("office", "red") }).unwrap();

        assert!(matches!(db.save_category(category(" ", "blue")), Err(Error::Invalid(_))));
        assert!(matches!(db.save_category(category("x", "mauve")), Err(Error::Invalid(_))));
        assert!(matches!(db.save_category(category("HOME", "blue")), Err(Error::Invalid(_))), "names are unique");
        assert!(matches!(db.save_category(CategoryInput { id: Some(99), ..category("x", "blue") }), Err(Error::NotFound)));

        // Deleting a category keeps its tasks.
        let t = db.save_task(TaskInput { category_ids: vec![home.id, work.id], ..task("Sort books") }).unwrap();
        db.delete_category(home.id).unwrap();
        assert_eq!(db.get_task(t.id).unwrap().category_ids, [work.id]);
        assert!(matches!(db.delete_category(home.id), Err(Error::NotFound)));
    }

    #[test]
    fn lists_only_the_tasks_completed_lately_when_asked() {
        let mut db = db();
        let pending = db.save_task(task("Pending")).unwrap().id;
        let today = db.save_task(task("Done today")).unwrap().id;
        let old = db.save_task(task("Done long ago")).unwrap().id;
        db.set_task_completed(today, true).unwrap();
        db.set_task_completed(old, true).unwrap();
        db.conn
            .execute(&format!("UPDATE task SET completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-9 days') WHERE id = {old}"), [])
            .unwrap();

        let ids = |days| db.list_tasks(days).unwrap().iter().map(|t| t.id).collect::<Vec<_>>();
        assert_eq!(ids(None), [pending, today, old]);
        assert_eq!(ids(Some(7)), [pending, today]);
        assert_eq!(ids(Some(1)), [pending, today], "one day is today");
        assert_eq!(ids(Some(30)), [pending, today, old]);
        assert_eq!(db.count_older_done(7).unwrap(), 1);
        assert_eq!(db.count_older_done(30).unwrap(), 0);
    }

    #[test]
    fn lists_the_tasks_completed_on_a_local_day() {
        let mut db = db();
        let morning = db.save_task(task("Morning")).unwrap().id;
        let evening = db.save_task(task("Late evening")).unwrap().id;
        let before = db.save_task(task("The day before")).unwrap().id;
        let after = db.save_task(task("The day after")).unwrap().id;
        db.save_task(task("Pending")).unwrap();
        db.add_ticket_link(morning, "https://linear.app/acme/issue/ENG-1/x").unwrap();
        // Local times, stored as the UTC timestamps they are, so the test holds in any time zone.
        let mut at = |id: i64, local: &str| {
            db.set_task_completed(id, true).unwrap();
            db.conn
                .execute("UPDATE task SET completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', ?1, 'utc') WHERE id = ?2", (local, id))
                .unwrap();
        };
        at(morning, "2026-11-23 09:00:00");
        at(evening, "2026-11-23 23:30:00");
        at(before, "2026-11-22 23:59:59");
        at(after, "2026-11-24 00:00:00");

        let done = db.list_done_on("2026-11-23").unwrap();
        assert_eq!(done.iter().map(|t| t.id).collect::<Vec<_>>(), [evening, morning], "the latest first");
        assert_eq!(done[1].tickets[0].ticket, "ENG-1", "with what the task carries");
        assert!(db.list_done_on("2026-11-21").unwrap().is_empty());
        assert!(matches!(db.list_done_on("yesterday"), Err(Error::Invalid(_))));
        assert!(matches!(db.list_done_on("2026-02-30"), Err(Error::Invalid(_))));
    }

    #[test]
    fn tasks_carry_their_claude_sessions() {
        let mut db = db();
        let fix = db.save_task(task("Fix login")).unwrap().id;
        let other = db.save_task(task("Other")).unwrap().id;
        db.add_session_link(fix, " /Users/me/my projects/api ", "first-1", "").unwrap();
        let t = db.add_session_link(fix, "C:\\work\\api", "second_2", " --model opus --add-dir ../web ").unwrap();
        assert_eq!((t.sessions[0].flags.as_str(), t.sessions[1].flags.as_str()), ("", "--model opus --add-dir ../web"));
        let shown: Vec<(&str, &str)> = t.sessions.iter().map(|s| (s.cwd.as_str(), s.session.as_str())).collect();
        assert_eq!(shown, [("/Users/me/my projects/api", "first-1"), ("C:\\work\\api", "second_2")], "trimmed, oldest first");
        assert_eq!(db.add_session_link(fix, "/elsewhere", "first-1", "").unwrap().sessions.len(), 2, "each session once");
        assert_eq!(db.add_session_link(other, "/elsewhere", "first-1", "").unwrap().sessions.len(), 1, "another task may have it");
        assert_eq!(db.list_tasks(None).unwrap().iter().find(|t| t.id == fix).unwrap().sessions, t.sessions);

        for cwd in ["git/api", "~/git/api", "", "/Users/me\nrm -rf x", "1:/x"] {
            assert!(matches!(db.add_session_link(fix, cwd, "abc-123", ""), Err(Error::Invalid(m)) if m == NOT_A_DIRECTORY), "{cwd:?}");
        }
        for session in ["", "abc 123", "abc;rm -rf", "$(whoami)", "--dangerously-skip-permissions", "abc\n", "sesión"] {
            assert!(matches!(db.add_session_link(fix, "/Users/me", session, ""), Err(Error::Invalid(m)) if m == NOT_A_SESSION), "{session:?}");
        }
        for flags in ["--model opus; rm -rf x", "--model $(whoami)", "--name 'my session'", "--model opus && ls", "--a\n--b", "--a\t--b", "`id`", "> out"] {
            assert!(matches!(db.add_session_link(fix, "/Users/me", "abc-123", flags), Err(Error::Invalid(m)) if m == NOT_FLAGS), "{flags:?}");
        }
        assert_eq!(db.get_task(fix).unwrap().sessions.len(), 2, "nothing of a refused session is kept");
        assert!(matches!(db.add_session_link(99, "/Users/me", "abc", ""), Err(Error::NotFound)));

        let first = t.sessions[0].clone();
        assert_eq!(db.delete_session_link(first.id).unwrap().sessions.len(), 1);
        assert_eq!(db.restore_session_link(first.clone()).unwrap().sessions, t.sessions);
        let forged = SessionLink { id: 50, session: "x; rm -rf ~".into(), ..first.clone() };
        assert!(matches!(db.restore_session_link(forged), Err(Error::Invalid(_))));
        let forged = SessionLink { id: 51, session: "other".into(), flags: "; rm -rf ~".into(), ..first };
        assert!(matches!(db.restore_session_link(forged), Err(Error::Invalid(_))));
        assert!(matches!(db.delete_session_link(99), Err(Error::NotFound)));

        // A deleted task takes its sessions with it, and Undo brings them back.
        let whole = db.get_task(fix).unwrap();
        db.delete_task(fix).unwrap();
        assert_eq!(db.restore_task(whole.clone()).unwrap().sessions, whole.sessions);
    }

    #[test]
    fn keeps_the_mcp_settings() {
        let mut db = db();
        assert_eq!(db.mcp_settings().unwrap(), McpSettings { enabled: false, port: 4747 }, "off, on 4747, until changed");
        db.set_mcp_settings(McpSettings { enabled: true, port: 5000 }).unwrap();
        assert_eq!(db.mcp_settings().unwrap(), McpSettings { enabled: true, port: 5000 });
        db.set_mcp_settings(McpSettings { enabled: false, port: 5000 }).unwrap();
        assert_eq!(db.mcp_settings().unwrap(), McpSettings { enabled: false, port: 5000 });
    }

    #[test]
    fn a_port_is_a_whole_number_from_1024_to_65535() {
        assert_eq!(parse_port("4747").unwrap(), 4747);
        assert_eq!(parse_port(" 1024 ").unwrap(), 1024);
        assert_eq!(parse_port("65535").unwrap(), 65535);
        for bad in ["1023", "65536", "0", "47.5", "abc", "", "-4747"] {
            assert!(matches!(parse_port(bad), Err(Error::Invalid(_))), "{bad} should be refused");
        }
    }

    #[test]
    fn names_a_day_for_the_summary() {
        let db = db();
        let this_year: String = db.conn.query_row("SELECT strftime('%Y', 'now', 'localtime')", [], |r| r.get(0)).unwrap();
        assert_eq!(db.day_heading(&format!("{this_year}-01-01")).unwrap().split(' ').skip(1).collect::<Vec<_>>(), ["1", "Jan"]);
        assert_eq!(db.day_heading("2020-12-03").unwrap(), "Thu 3 Dec 2020");
        assert!(db.day_heading("soon").is_err());
    }

    #[test]
    fn areas_become_categories_when_upgrading() {
        // A database as the previous version left it: two migrations in, tasks labelled by area.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(MIGRATIONS[0]).unwrap();
        conn.execute_batch(MIGRATIONS[1]).unwrap();
        conn.execute_batch(
            "INSERT INTO goal (title, created_at, updated_at) VALUES ('Fit', 'c', 'u');
             INSERT INTO task (title, area, goal_id, completed_at, created_at, updated_at) VALUES
                 ('Run', 'Health', 1, NULL, 'c', 'u'),
                 ('Report', 'Work', NULL, '2026-01-01T00:00:00.000Z', 'c', 'u'),
                 ('Stretch', 'health', NULL, NULL, 'c', 'u'),
                 ('Loose end', NULL, NULL, NULL, 'c', 'u');
             INSERT INTO checklist_item (task_id, title, created_at) VALUES (1, 'Shoes', 'c');
             PRAGMA user_version = 2;",
        )
        .unwrap();

        let db = Db::init(conn).unwrap();

        let categories = db.list_categories().unwrap();
        let names: Vec<_> = categories.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["Health", "Work"], "areas differing only in case are one category");
        assert_ne!(categories[0].color, categories[1].color);
        assert!(categories.iter().all(|c| COLORS.contains(&c.color.as_str())));

        let tasks = db.list_tasks(None).unwrap();
        let labels: Vec<_> = tasks.iter().map(|t| t.category_ids.clone()).collect();
        assert_eq!(labels, [vec![categories[0].id], vec![categories[1].id], vec![categories[0].id], vec![]]);
        assert!(tasks.iter().all(|t| t.status == "inbox"));
        assert_eq!(tasks[0].goal_id, Some(1));
        assert_eq!(tasks[0].checklist.len(), 1);
        assert!(tasks[1].completed_at.is_some());
        assert_eq!(db.list_goals().unwrap()[0].task_total, 1);
    }

    #[test]
    fn tasks_carry_several_categories() {
        let mut db = db();
        let home = db.save_category(category("Home", "green")).unwrap().id;
        let work = db.save_category(category("Work", "blue")).unwrap().id;
        let urgent = db.save_category(category("Urgent", "red")).unwrap().id;

        let t = db.save_task(TaskInput { category_ids: vec![work, home, work], ..task("Call the landlord") }).unwrap();
        assert_eq!(t.category_ids, [home, work], "each once");
        let other = db.save_task(TaskInput { category_ids: vec![urgent], ..task("Other") }).unwrap();

        // Saving replaces the set; the list view agrees with get_task.
        let t = db.save_task(TaskInput { id: Some(t.id), category_ids: vec![work, urgent], ..task("Call the landlord") }).unwrap();
        assert_eq!(t.category_ids, [work, urgent]);
        assert_eq!(db.list_tasks(None).unwrap(), vec![t.clone(), other]);

        // A save that names an unknown category changes nothing at all.
        let bad = TaskInput { id: Some(t.id), category_ids: vec![home, 99], ..task("Renamed") };
        assert!(db.save_task(bad).is_err());
        assert_eq!(db.get_task(t.id).unwrap(), t);

        let t = db.save_task(TaskInput { id: Some(t.id), ..task("Call the landlord") }).unwrap();
        assert!(t.category_ids.is_empty());

        // Deleting a task leaves its categories in place.
        db.delete_task(t.id).unwrap();
        assert_eq!(db.list_categories().unwrap().len(), 3);
    }

    #[test]
    fn a_task_keeps_its_category_when_upgrading() {
        // A database as the previous version left it: four migrations in, one category per task.
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..4] {
            conn.execute_batch(sql).unwrap();
        }
        conn.execute_batch(
            "INSERT INTO category (name, color) VALUES ('Home', 'green'), ('Work', 'blue');
             INSERT INTO task (title, category_id, created_at, updated_at) VALUES
                 ('Report', 2, 'c', 'u'), ('Loose end', NULL, 'c', 'u'), ('Tidy', 1, 'c', 'u');
             PRAGMA user_version = 4;",
        )
        .unwrap();

        let mut db = Db::init(conn).unwrap();

        let labels: Vec<_> = db.list_tasks(None).unwrap().iter().map(|t| t.category_ids.clone()).collect();
        assert_eq!(labels, [vec![2], vec![], vec![1]]);
        db.delete_category(2).unwrap();
        assert!(db.list_tasks(None).unwrap()[0].category_ids.is_empty());
    }

    #[test]
    fn missing_items_are_reported() {
        let mut db = db();
        assert!(matches!(db.set_task_completed(1, true), Err(Error::NotFound)));
        assert!(matches!(db.delete_task(1), Err(Error::NotFound)));
        assert!(matches!(db.save_task(TaskInput { id: Some(1), ..task("x") }), Err(Error::NotFound)));
        assert!(matches!(db.save_goal(GoalInput { id: Some(1), ..goal("x") }), Err(Error::NotFound)));
        assert!(matches!(db.delete_goal(1), Err(Error::NotFound)));
    }

    #[test]
    fn deletes_a_task() {
        let mut db = db();
        let id = db.save_task(task("Temp")).unwrap().id;
        db.delete_task(id).unwrap();
        assert!(db.list_tasks(None).unwrap().is_empty());
    }

    #[test]
    fn restores_a_deleted_task() {
        let mut db = db();
        let home = db.save_category(category("Home", "green")).unwrap().id;
        let gone = db.save_category(category("Gone", "red")).unwrap().id;
        let g = db.save_goal(goal("Move house")).unwrap().id;
        let id = db
            .save_task(TaskInput { category_ids: vec![home, gone], goal_id: Some(g), ..task("Pack") })
            .unwrap()
            .id;
        db.add_checklist_item(id, "Boxes").unwrap();
        let item = db.add_checklist_item(id, "Tape").unwrap().checklist[1].id;
        db.set_checklist_item_done(item, true).unwrap();
        db.add_ticket_link(id, "https://linear.app/acme/issue/ENG-123").unwrap();
        let before = db.set_task_completed(id, true).unwrap();

        db.delete_task(id).unwrap();
        assert_eq!(db.restore_task(before.clone()).unwrap(), before, "as it was, ids and dates included");
        assert_eq!(db.list_tasks(None).unwrap(), vec![before.clone()]);
        assert!(db.restore_task(before.clone()).is_err(), "it is already there");

        // What it pointed at may have gone since; the task still comes back.
        db.delete_task(id).unwrap();
        db.delete_category(gone).unwrap();
        db.delete_goal(g).unwrap();
        let back = db.restore_task(before.clone()).unwrap();
        assert_eq!((back.category_ids, back.goal_id), (vec![home], None));

        // Only a real Linear link is ever stored.
        db.delete_task(id).unwrap();
        let mut forged = before;
        forged.tickets[0].url = "https://evil.example/ENG-123".into();
        assert!(matches!(db.restore_task(forged), Err(Error::Invalid(_))));
        assert!(db.list_tasks(None).unwrap().is_empty());
    }

    #[test]
    fn renames_and_restores_what_a_task_carries() {
        let mut db = db();
        let id = db.save_task(task("Plan trip")).unwrap().id;
        db.add_checklist_item(id, "Flights").unwrap();
        db.add_checklist_item(id, "Hotel").unwrap();
        db.add_ticket_link(id, "https://linear.app/acme/issue/ENG-1").unwrap();
        let before = db.add_ticket_link(id, "https://linear.app/acme/issue/ENG-2").unwrap();

        let flights = before.checklist[0].clone();
        let t = db.set_checklist_item_title(flights.id, "  Book flights ").unwrap();
        assert_eq!(t.checklist[0].title, "Book flights");
        assert!(matches!(db.set_checklist_item_title(flights.id, " "), Err(Error::Invalid(_))));
        assert!(matches!(db.set_checklist_item_title(99, "x"), Err(Error::NotFound)));

        // A removed item or ticket comes back where it was, not at the end.
        let renamed = t.checklist[0].clone();
        db.delete_checklist_item(renamed.id).unwrap();
        assert_eq!(db.restore_checklist_item(renamed.clone()).unwrap().checklist, t.checklist);
        assert!(db.restore_checklist_item(renamed).is_err(), "it is already there");

        let first = before.tickets[0].clone();
        db.delete_ticket_link(first.id).unwrap();
        assert_eq!(db.restore_ticket_link(first.clone()).unwrap().tickets, before.tickets);
        assert!(db.restore_ticket_link(first.clone()).is_err(), "it is already there");

        let forged = TicketLink { id: 50, url: "https://evil.example/ENG-9".into(), ticket: "ENG-9".into(), ..first.clone() };
        assert!(matches!(db.restore_ticket_link(forged), Err(Error::Invalid(_))));
        assert!(matches!(db.restore_ticket_link(TicketLink { task_id: 99, id: 51, ..first }), Err(Error::NotFound)));
    }

    #[test]
    fn tasks_carry_their_checklists() {
        let mut db = db();
        let trip = db.save_task(task("Plan trip")).unwrap().id;
        let other = db.save_task(task("Other")).unwrap().id;
        // A change to what a task carries is an update of the task; the other task is left alone.
        db.conn.execute("UPDATE task SET updated_at = '2020-01-01T00:00:00.000Z'", []).unwrap();
        assert!(db.add_ticket_link(trip, "https://linear.app/acme/issue/DBK-1/x").unwrap().updated_at > "2026".to_string());
        assert_eq!(db.get_task(other).unwrap().updated_at, "2020-01-01T00:00:00.000Z");
        db.conn.execute("UPDATE task SET updated_at = '2020-01-01T00:00:00.000Z'", []).unwrap();

        db.add_checklist_item(trip, "  Book flights ").unwrap();
        db.add_checklist_item(other, "Elsewhere").unwrap();
        let t = db.add_checklist_item(trip, "Book hotel").unwrap();
        let titles: Vec<_> = t.checklist.iter().map(|i| i.title.as_str()).collect();
        assert_eq!(titles, ["Book flights", "Book hotel"], "trimmed, in the order added");
        assert!(t.checklist.iter().all(|i| !i.done && i.task_id == trip));

        let hotel = t.checklist[1].id;
        let t = db.set_checklist_item_done(hotel, true).unwrap();
        assert_eq!(t.checklist.iter().map(|i| i.done).collect::<Vec<_>>(), [false, true]);
        assert!(!db.set_checklist_item_done(hotel, false).unwrap().checklist[1].done);

        // Editing the task leaves its checklist alone, and the list view agrees with get_task.
        let t = db.save_task(TaskInput { id: Some(trip), ..task("Plan the trip") }).unwrap();
        assert_eq!(t.checklist.len(), 2);
        assert_eq!(db.list_tasks(None).unwrap()[0], t);
        assert_eq!(db.list_tasks(None).unwrap()[1].checklist.len(), 1);

        let t = db.delete_checklist_item(t.checklist[0].id).unwrap();
        assert_eq!(t.checklist.len(), 1);
        assert_eq!(t.checklist[0].id, hotel);

        assert!(matches!(db.add_checklist_item(trip, "  "), Err(Error::Invalid(_))));
        assert!(matches!(db.add_checklist_item(99, "x"), Err(Error::NotFound)));
        assert!(matches!(db.set_checklist_item_done(99, true), Err(Error::NotFound)));
        assert!(matches!(db.delete_checklist_item(99), Err(Error::NotFound)));

        // Deleting a task takes its checklist with it.
        db.delete_task(trip).unwrap();
        assert!(matches!(db.set_checklist_item_done(hotel, true), Err(Error::NotFound)));
    }

    #[test]
    fn recognises_linear_ticket_urls() {
        for (url, ticket) in [
            ("https://linear.app/acme/issue/ENG-123/fix-the-login", "ENG-123"),
            ("https://linear.app/acme/issue/eng-123", "ENG-123"),
            ("https://linear.app/acme/issue/A2B-7/", "A2B-7"),
            ("https://linear.app/acme/issue/ENG-123/slug?focus=1#comment-9", "ENG-123"),
            ("https://linear.app/acme/issue/ENG-123#comment-9", "ENG-123"),
        ] {
            assert_eq!(linear_ticket(url).as_deref(), Some(ticket), "{url}");
        }
        for bad in [
            "",
            "ENG-123",
            "http://linear.app/acme/issue/ENG-123",
            "https://linear.app.evil.example/acme/issue/ENG-123",
            "https://evil.example/https://linear.app/acme/issue/ENG-123",
            "https://linear.app/acme/project/ENG-123",
            "https://linear.app//issue/ENG-123",
            "https://linear.app/acme/issue/ENG",
            "https://linear.app/acme/issue/ENG-",
            "https://linear.app/acme/issue/-123",
            "https://linear.app/acme/issue/ENG-12a",
            "https://linear.app/acme/issue/ENG-123/a b",
        ] {
            assert_eq!(linear_ticket(bad), None, "{bad}");
        }
    }

    #[test]
    fn recognises_github_pull_request_urls() {
        for (url, pr) in [
            ("https://github.com/acme/daybook/pull/12", "acme/daybook#12"),
            ("https://github.com/Acme/Day-book.rs/pull/12/files", "acme/day-book.rs#12"),
            ("https://github.com/acme/daybook/pull/12?diff=split#discussion_r1", "acme/daybook#12"),
        ] {
            assert_eq!(github_pr(url).as_deref(), Some(pr), "{url}");
        }
        for bad in [
            "",
            "https://github.com/acme/daybook",
            "https://github.com/acme/daybook/issues/12",
            "https://github.com/acme/daybook/pull/",
            "https://github.com/acme/daybook/pull/twelve",
            "https://github.com//daybook/pull/12",
            "http://github.com/acme/daybook/pull/12",
            "https://github.com.evil.example/acme/daybook/pull/12",
            "https://evil.example/github.com/acme/daybook/pull/12",
            "https://github.com/acme/daybook/pull/12 and more",
        ] {
            assert_eq!(github_pr(bad), None, "{bad}");
        }
    }

    #[test]
    fn tasks_carry_their_pull_requests() {
        let mut db = db();
        let fix = db.save_task(task("Fix login")).unwrap().id;
        let url = "https://github.com/acme/daybook/pull/12";

        db.add_pr_link(fix, &format!(" {url} ")).unwrap();
        let t = db.add_pr_link(fix, "https://github.com/acme/api/pull/7").unwrap();
        assert_eq!(t.prs.iter().map(|l| l.pr.as_str()).collect::<Vec<_>>(), ["acme/daybook#12", "acme/api#7"]);
        assert_eq!(db.pr_link_url(t.prs[0].id).unwrap(), url, "trimmed");

        // The same pull request again, even under another address, is not attached twice.
        let t = db.add_pr_link(fix, "https://github.com/Acme/Daybook/pull/12/files").unwrap();
        assert_eq!(t.prs.len(), 2);
        assert_eq!(db.list_tasks(None).unwrap()[0].prs, t.prs);

        // Removed and put back, it returns to its place; a forged address is refused.
        let first = t.prs[0].clone();
        assert_eq!(db.delete_pr_link(first.id).unwrap().prs.len(), 1);
        assert_eq!(db.restore_pr_link(first.clone()).unwrap().prs, t.prs);
        let forged = PrLink { id: 50, url: "https://evil.example/acme/daybook/pull/12".into(), ..first };
        assert!(matches!(db.restore_pr_link(forged), Err(Error::Invalid(_))));

        // A deleted task comes back with its pull requests.
        let whole = db.get_task(fix).unwrap();
        db.delete_task(fix).unwrap();
        assert_eq!(db.restore_task(whole.clone()).unwrap().prs, whole.prs);

        assert!(matches!(db.add_pr_link(fix, "https://github.com/acme/daybook/issues/12"), Err(Error::Invalid(_))));
        assert!(matches!(db.add_pr_link(99, url), Err(Error::NotFound)));
        assert!(matches!(db.delete_pr_link(99), Err(Error::NotFound)));
    }

    #[test]
    fn tasks_carry_their_ticket_links() {
        let mut db = db();
        let fix = db.save_task(task("Fix login")).unwrap().id;
        let other = db.save_task(task("Other")).unwrap().id;
        let url = "https://linear.app/acme/issue/ENG-123/fix-the-login";

        db.add_ticket_link(fix, &format!("  {url} ")).unwrap();
        db.add_ticket_link(other, "https://linear.app/acme/issue/OPS-1").unwrap();
        let t = db.add_ticket_link(fix, "https://linear.app/acme/issue/eng-124").unwrap();
        let shown: Vec<_> = t.tickets.iter().map(|l| l.ticket.as_str()).collect();
        assert_eq!(shown, ["ENG-123", "ENG-124"], "in the order attached");
        assert_eq!(t.tickets[0].url, url, "trimmed");
        assert_eq!(db.ticket_link_url(t.tickets[0].id).unwrap(), url);

        // The same ticket again, even under another address, is not attached twice.
        let t = db.add_ticket_link(fix, "https://linear.app/acme/issue/ENG-123").unwrap();
        assert_eq!(t.tickets.len(), 2);
        assert_eq!(t.tickets[0].url, url);

        // Editing the task leaves its links alone, and the list view agrees with get_task.
        let t = db.save_task(TaskInput { id: Some(fix), ..task("Fix the login") }).unwrap();
        assert_eq!(t.tickets.len(), 2);
        assert_eq!(db.list_tasks(None).unwrap()[0], t);
        assert_eq!(db.list_tasks(None).unwrap()[1].tickets[0].ticket, "OPS-1");

        let kept = t.tickets[1].id;
        let t = db.delete_ticket_link(t.tickets[0].id).unwrap();
        assert_eq!(t.tickets.iter().map(|l| l.id).collect::<Vec<_>>(), [kept]);

        assert!(matches!(db.add_ticket_link(fix, "https://example.com/ENG-1"), Err(Error::Invalid(_))));
        assert!(matches!(db.add_ticket_link(99, url), Err(Error::NotFound)));
        assert!(matches!(db.delete_ticket_link(99), Err(Error::NotFound)));
        assert!(matches!(db.ticket_link_url(99), Err(Error::NotFound)));

        // Deleting a task takes its links with it.
        db.delete_task(fix).unwrap();
        assert!(matches!(db.ticket_link_url(kept), Err(Error::NotFound)));
    }

    #[test]
    fn goals_count_their_tasks() {
        let mut db = db();
        let g = db.save_goal(goal("Run a marathon")).unwrap();
        assert_eq!((g.task_total, g.task_done), (0, 0));

        let a = db.save_task(TaskInput { goal_id: Some(g.id), ..task("Buy shoes") }).unwrap();
        db.save_task(TaskInput { goal_id: Some(g.id), ..task("Run 10k") }).unwrap();
        db.save_task(task("Unrelated")).unwrap();
        db.set_task_completed(a.id, true).unwrap();

        let g = db.get_goal(g.id).unwrap();
        assert_eq!((g.task_total, g.task_done), (2, 1));
        assert_eq!(db.list_goals().unwrap(), vec![g]);
    }

    #[test]
    fn updates_and_validates_goals() {
        let mut db = db();
        let g = db.save_goal(goal("Learn Rust")).unwrap();
        let g = db
            .save_goal(GoalInput {
                id: Some(g.id),
                status: "completed".into(),
                progress: Some(100),
                target_date: Some("2026-12-31".into()),
                ..goal("Learn Rust well")
            })
            .unwrap();
        assert_eq!(g.title, "Learn Rust well");
        assert_eq!(g.status, "completed");
        assert_eq!(g.progress, Some(100));
        assert_eq!(g.target_date.as_deref(), Some("2026-12-31"));

        assert!(matches!(db.save_goal(goal(" ")), Err(Error::Invalid(_))));
        assert!(matches!(db.save_goal(GoalInput { status: "paused".into(), ..goal("x") }), Err(Error::Invalid(_))));
        assert!(matches!(db.save_goal(GoalInput { progress: Some(101), ..goal("x") }), Err(Error::Invalid(_))));
        assert!(matches!(db.save_goal(GoalInput { target_date: Some("soon".into()), ..goal("x") }), Err(Error::Invalid(_))));
    }

    #[test]
    fn deleting_a_goal_keeps_its_tasks() {
        let mut db = db();
        let g = db.save_goal(goal("Declutter")).unwrap();
        let t = db.save_task(TaskInput { goal_id: Some(g.id), ..task("Sort books") }).unwrap();

        db.delete_goal(g.id).unwrap();

        assert!(db.list_goals().unwrap().is_empty());
        assert_eq!(db.get_task(t.id).unwrap().goal_id, None);
    }

    #[test]
    fn data_survives_a_restart() {
        let path = std::env::temp_dir().join(format!("daybook-test-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);

        let (task_before, goal_before) = {
            let mut db = Db::open(&path).unwrap();
            let g = db.save_goal(goal("Persist")).unwrap();
            let t = db.save_task(TaskInput { goal_id: Some(g.id), ..task("Still here") }).unwrap();
            let t = db.set_task_completed(t.id, true).unwrap();
            (t, db.get_goal(g.id).unwrap())
        };

        // Reopening must not re-run migrations or lose anything.
        let mut db = Db::open(&path).unwrap();
        assert_eq!(db.list_tasks(None).unwrap(), vec![task_before.clone()]);
        assert_eq!(db.list_goals().unwrap(), vec![goal_before]);

        // IDs are never reused, even after the newest row is deleted.
        db.delete_task(task_before.id).unwrap();
        assert!(db.save_task(task("New")).unwrap().id > task_before.id);

        drop(db);
        std::fs::remove_file(&path).unwrap();
    }
}
