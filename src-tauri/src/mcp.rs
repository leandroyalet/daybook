//! Daybook as an MCP server: an agent on this computer reads tasks and adds or
//! updates them. No task, goal or category is deleted here. Two halves: the tools, which work on the
//! database exactly as the window does, and a small HTTP listener on the
//! loopback address that carries MCP's JSON-RPC messages to them.

use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde_json::{json, Map, Value};
use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

use crate::db::{self, Db, Error, GoalInput, Task, TaskInput};

type Result<T> = db::Result<T>;

/// The versions of the protocol this server speaks, newest first.
const PROTOCOLS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];

const LISTS: [&str; 4] = ["inbox", "next", "waiting", "someday"];

// ---- the protocol ----

/// What to send back for a message, and whether it changed the data.
pub struct Reply {
    /// None for a notification, which gets no answer.
    pub body: Option<Value>,
    pub changed: bool,
}

/// Answers one JSON-RPC message, or a batch of them.
pub fn handle(db: &mut Db, message: &Value) -> Reply {
    if let Some(batch) = message.as_array() {
        let mut changed = false;
        let answers: Vec<Value> = batch
            .iter()
            .filter_map(|one| {
                let reply = handle(db, one);
                changed |= reply.changed;
                reply.body
            })
            .collect();
        return Reply { body: (!answers.is_empty()).then_some(Value::Array(answers)), changed };
    }
    let id = message.get("id").filter(|id| !id.is_null()).cloned();
    let Some(method) = message.get("method").and_then(Value::as_str) else {
        // A response to something we never asked, or not a request at all.
        let body = id.is_none().then(|| rpc_error(Value::Null, -32600, "Not a JSON-RPC request."));
        return Reply { body, changed: false };
    };
    let Some(id) = id else {
        return Reply { body: None, changed: false }; // a notification
    };
    let params = message.get("params").cloned().unwrap_or(Value::Null);
    let mut changed = false;
    let result = match method {
        "initialize" => {
            let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or("");
            let version = PROTOCOLS.iter().find(|v| **v == asked).unwrap_or(&PROTOCOLS[0]);
            Ok(json!({
                "protocolVersion": version,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "daybook", "version": env!("CARGO_PKG_VERSION") },
                "instructions": "Daybook is the user's task board. Lists are inbox, next (Next actions), waiting (Waiting for) and someday; a completed task is done. Tasks and goals can be read, added and updated, never deleted. search_tasks finds a task by any text. Daybook never contacts Linear: when you know that a Linear ticket is Done, find its tasks with list_tasks and its ticket parameter, and mark each open one done with complete_task.",
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools() })),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let empty = Map::new();
            let args = params.get("arguments").and_then(Value::as_object).unwrap_or(&empty);
            if !tools().iter().any(|t| t["name"] == name) {
                Err((-32602, format!("There is no tool named \"{name}\".")))
            } else {
                // A refused change is a result the agent can read and act on, not a protocol error.
                Ok(match call(db, name, args) {
                    Ok((text, wrote)) => {
                        changed = wrote;
                        json!({ "content": [{ "type": "text", "text": text }], "isError": false })
                    }
                    Err(e) => json!({ "content": [{ "type": "text", "text": e.to_string() }], "isError": true }),
                })
            }
        }
        _ => Err((-32601, format!("Daybook does not know the method \"{method}\"."))),
    };
    let body = match result {
        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        Err((code, text)) => rpc_error(id, code, &text),
    };
    Reply { body: Some(body), changed }
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

// ---- the tools ----

fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": { "type": "object", "properties": properties, "required": required, "additionalProperties": false },
    })
}

/// Every tool there is. None of them deletes a task, a goal or a category.
pub fn tools() -> Vec<Value> {
    let id = json!({ "type": "integer", "description": "The task's id, as list_tasks gives it." });
    let list = json!({ "type": "string", "enum": LISTS, "description": "inbox, next (Next actions), waiting (Waiting for) or someday (Someday / maybe)." });
    let priority = json!({ "type": "string", "enum": ["low", "medium", "high"] });
    let due = json!({ "type": ["string", "null"], "description": "A local day, YYYY-MM-DD. Null for no due date." });
    let categories = json!({ "type": "array", "items": { "type": "string" }, "description": "Names of existing categories (see list_categories). Replaces the task's categories." });
    let goal = json!({ "type": ["integer", "null"], "description": "The id of an existing goal (see list_goals). Null for no goal." });
    let session_cwd = json!({ "type": "string", "description": "The directory the session runs in, as a full path." });
    let session_id = json!({ "type": "string", "description": "The session's id, as claude --resume takes it: letters, digits, hyphens and underscores." });
    let session_flags = json!({ "type": "string", "description": "Optional. Further options for claude when the session is resumed, such as --model opus. Only letters, digits, spaces and - _ = . , /" });
    let checklist = json!({ "type": "array", "items": { "type": "string" }, "description": "Checklist items to add, in this order." });
    let ticket_links = json!({ "type": "array", "items": { "type": "string" }, "description": "Linear ticket URLs to attach." });
    let pr_links = json!({ "type": "array", "items": { "type": "string" }, "description": "GitHub pull requests to attach, each as its URL or as owner/repo#123." });
    let goal_fields = |with_id: bool| {
        let mut fields = json!({
            "title": { "type": "string" },
            "description": { "type": "string", "description": "Markdown." },
            "target_date": { "type": ["string", "null"], "description": "A local day, YYYY-MM-DD. Null for no target date." },
            "status": { "type": "string", "enum": ["active", "completed", "archived"] },
            "progress": { "type": ["integer", "null"], "minimum": 0, "maximum": 100, "description": "Percent done, set by hand. Null to derive it from the goal's tasks." },
        });
        if with_id {
            fields["id"] = json!({ "type": "integer", "description": "The goal's id, as list_goals gives it." });
        }
        fields
    };
    vec![
        tool(
            "list_tasks",
            "Tasks, optionally narrowed. Each has its id, title, list, whether it is done, due date, priority, categories, goal, Linear ticket ids and pull requests.",
            json!({
                "list": { "type": "string", "enum": ["inbox", "next", "waiting", "someday", "done"], "description": "One list's open tasks, or done for the completed ones." },
                "goal_id": { "type": "integer", "description": "Only this goal's tasks." },
                "category": { "type": "string", "description": "Only the tasks with this category, by name." },
                "ticket": { "type": "string", "description": "Only the tasks with this Linear ticket, as its id (ENG-123) or its URL." },
                "search": { "type": "string", "description": "Every word must appear in the title, description, checklist, ticket ids or pull requests. Case and accents do not matter; 123 finds ENG-123, and #42 finds the task with the id 42." },
            }),
            &[],
        ),
        tool(
            "search_tasks",
            "Finds tasks, open and completed, by any text: words of the title, description or checklist, a Linear ticket id or URL, a pull request, a Claude session's directory or id, a category, the goal's title, or the task's id written #42. A task is found when at least one word appears; those holding more of the words come first. Case and accents do not matter. Each task comes in full, as get_task gives it.",
            json!({
                "query": { "type": "string", "description": "What to look for, such as: token refresh, ENG-123, acme/api#42." },
                "limit": { "type": "integer", "minimum": 1, "description": "The most tasks to return. 20 when left out." },
            }),
            &["query"],
        ),
        tool("get_task", "One task in full: its description, checklist, Linear tickets, pull requests and Claude sessions.", json!({ "id": id }), &["id"]),
        tool(
            "day_summary",
            "What was done on a day, then Next actions and Waiting for as they are now, as Markdown. Linear tickets and pull requests are links.",
            json!({ "day": { "type": "string", "description": "A local day, YYYY-MM-DD. Today when left out." } }),
            &[],
        ),
        tool("list_goals", "The goals, with their ids, status and progress.", json!({}), &[]),
        tool("list_categories", "The categories, with their ids and names.", json!({}), &[]),
        tool(
            "add_task",
            "Adds a task. Only the title is required; it goes to the Inbox with medium priority unless told otherwise.",
            json!({
                "title": { "type": "string" },
                "description": { "type": "string", "description": "Markdown." },
                "due_date": due,
                "priority": priority,
                "list": list,
                "categories": categories,
                "goal_id": goal,
                "checklist": checklist.clone(),
                "ticket_links": ticket_links.clone(),
                "pr_links": pr_links.clone(),
                "sessions": {
                    "type": "array",
                    "items": { "type": "object", "properties": { "cwd": session_cwd.clone(), "session_id": session_id.clone(), "flags": session_flags.clone() }, "required": ["cwd", "session_id"] },
                    "description": "Claude Code sessions to attach.",
                },
            }),
            &["title"],
        ),
        tool(
            "update_task",
            "Changes a task's fields, and can add checklist items, Linear tickets and pull requests to it. What is left out stays as it is.",
            json!({ "id": id, "title": { "type": "string" }, "description": { "type": "string" }, "due_date": due, "priority": priority, "categories": categories, "goal_id": goal, "checklist": checklist, "ticket_links": ticket_links, "pr_links": pr_links }),
            &["id"],
        ),
        tool("move_task", "Puts a task in another list.", json!({ "id": id, "list": list }), &["id", "list"]),
        tool("complete_task", "Marks a task as done.", json!({ "id": id }), &["id"]),
        tool("reopen_task", "Reopens a completed task; it returns to the list it was in.", json!({ "id": id }), &["id"]),
        tool("add_checklist_item", "Adds an item to a task's checklist.", json!({ "id": id, "title": { "type": "string" } }), &["id", "title"]),
        tool(
            "set_checklist_item_done",
            "Ticks or unticks a checklist item.",
            json!({ "item_id": { "type": "integer", "description": "The item's id, as get_task gives it." }, "done": { "type": "boolean" } }),
            &["item_id", "done"],
        ),
        tool(
            "set_checklist",
            "Replaces a task's whole checklist with the given items. The items it had are removed; to keep one, give it again.",
            json!({
                "id": id,
                "items": {
                    "type": "array",
                    "items": { "type": "object", "properties": { "title": { "type": "string" }, "done": { "type": "boolean", "description": "Whether the item is ticked. Not ticked when left out." } }, "required": ["title"] },
                    "description": "The checklist, in order. An empty list clears it.",
                },
            }),
            &["id", "items"],
        ),
        tool("add_goal", "Adds a goal. Only the title is required; it is active unless told otherwise, and its progress comes from its tasks unless one is given.", goal_fields(false), &["title"]),
        tool("update_goal", "Changes a goal's fields. What is left out stays as it is.", goal_fields(true), &["id"]),
        tool("add_ticket_link", "Attaches a Linear ticket to a task, by its URL.", json!({ "id": id, "url": { "type": "string" } }), &["id", "url"]),
        tool("add_pr_link", "Attaches a GitHub pull request to a task, by its URL or as owner/repo#123.", json!({ "id": id, "url": { "type": "string" } }), &["id", "url"]),
        tool(
            "add_session_link",
            "Attaches a Claude Code session to a task, so the user can resume it later. A session working on a task can attach itself.",
            json!({ "id": id, "cwd": session_cwd, "session_id": session_id, "flags": session_flags }),
            &["id", "cwd", "session_id"],
        ),
    ]
}

type Args = Map<String, Value>;

fn invalid(message: String) -> Error {
    Error::Invalid(message)
}

fn text<'a>(args: &'a Args, key: &str) -> Result<Option<&'a str>> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        Some(_) => Err(invalid(format!("\"{key}\" must be text."))),
    }
}

/// The sessions an add_task call names, each as its directory, its id and its flags (empty for none).
fn sessions(args: &Args) -> Result<Vec<(String, String, String)>> {
    let wrong = || invalid("\"sessions\" must be a list of { \"cwd\", \"session_id\", \"flags\" (optional) }.".into());
    match args.get("sessions") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(all)) => all
            .iter()
            .map(|one| {
                let part = |key: &str| one.get(key).and_then(Value::as_str).map(str::to_string).ok_or_else(wrong);
                let flags = match one.get("flags") {
                    None | Some(Value::Null) => String::new(),
                    Some(Value::String(flags)) => flags.clone(),
                    Some(_) => return Err(wrong()),
                };
                Ok((part("cwd")?, part("session_id")?, flags))
            })
            .collect(),
        Some(_) => Err(wrong()),
    }
}

/// What a call wants added to a task: checklist items, ticket links and pull requests as links.
struct Additions {
    checklist: Vec<String>,
    tickets: Vec<String>,
    prs: Vec<String>,
}

impl Additions {
    /// Read and judged before anything is saved, so one refused link or item refuses the whole call.
    fn of(args: &Args) -> Result<Additions> {
        let all = Additions {
            checklist: texts(args, "checklist")?.unwrap_or_default(),
            tickets: texts(args, "ticket_links")?.unwrap_or_default(),
            prs: texts(args, "pr_links")?.unwrap_or_default().iter().map(|pr| db::pr_url(pr)).collect(),
        };
        if all.checklist.iter().any(|item| item.trim().is_empty()) {
            return Err(invalid(db::NO_ITEM_TEXT.into()));
        }
        if all.tickets.iter().any(|url| db::linear_ticket(url.trim()).is_none()) {
            return Err(invalid(db::NOT_A_TICKET.into()));
        }
        if all.prs.iter().any(|url| db::github_pr(url).is_none()) {
            return Err(invalid(db::NOT_A_PR.into()));
        }
        Ok(all)
    }

    fn save(&self, db: &mut Db, id: i64) -> Result<()> {
        for item in &self.checklist {
            db.add_checklist_item(id, item)?;
        }
        for url in &self.tickets {
            db.add_ticket_link(id, url)?;
        }
        for url in &self.prs {
            db.add_pr_link(id, url)?;
        }
        Ok(())
    }
}

/// The items a set_checklist call gives, each as its text and whether it is ticked.
fn checklist_items(args: &Args) -> Result<Vec<(String, bool)>> {
    let wrong = || invalid("\"items\" must be a list of { \"title\", \"done\" (optional) }.".into());
    match args.get("items") {
        Some(Value::Array(all)) => all
            .iter()
            .map(|one| {
                let title = one.get("title").and_then(Value::as_str).ok_or_else(wrong)?;
                let done = match one.get("done") {
                    None | Some(Value::Null) => false,
                    Some(Value::Bool(done)) => *done,
                    Some(_) => return Err(wrong()),
                };
                Ok((title.to_string(), done))
            })
            .collect(),
        _ => Err(wrong()),
    }
}

fn required_text<'a>(args: &'a Args, key: &str) -> Result<&'a str> {
    text(args, key)?.ok_or_else(|| invalid(format!("\"{key}\" is required.")))
}

fn number(args: &Args, key: &str) -> Result<Option<i64>> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value.as_i64().map(Some).ok_or_else(|| invalid(format!("\"{key}\" must be a whole number."))),
    }
}

fn required_number(args: &Args, key: &str) -> Result<i64> {
    number(args, key)?.ok_or_else(|| invalid(format!("\"{key}\" is required.")))
}

fn texts(args: &Args, key: &str) -> Result<Option<Vec<String>>> {
    let wrong = || invalid(format!("\"{key}\" must be a list of texts."));
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(items)) => items.iter().map(|i| i.as_str().map(str::to_string).ok_or_else(wrong)).collect::<Result<_>>().map(Some),
        Some(_) => Err(wrong()),
    }
}

/// The ids of the categories with these names. One that does not exist is refused: an agent's typo must not become a category.
fn category_ids(db: &Db, names: &[String]) -> Result<Vec<i64>> {
    let known = db.list_categories()?;
    names
        .iter()
        .map(|name| {
            let wanted = name.trim().to_lowercase();
            known.iter().find(|c| c.name.to_lowercase() == wanted).map(|c| c.id).ok_or_else(|| invalid(format!("There is no category named \"{name}\".")))
        })
        .collect()
}

fn existing_goal(db: &Db, id: i64) -> Result<i64> {
    match db.get_goal(id) {
        Ok(_) => Ok(id),
        Err(Error::NotFound) => Err(invalid(format!("There is no goal with the id {id}."))),
        Err(e) => Err(e),
    }
}

fn a_list(name: &str) -> Result<&str> {
    if LISTS.contains(&name) {
        Ok(name)
    } else {
        Err(invalid(format!("\"{name}\" is not a list. The lists are inbox, next, waiting and someday.")))
    }
}

/// Lower-cased and without accents, as the search box folds text.
fn fold(text: &str) -> String {
    text.nfd().filter(|c| !is_combining_mark(*c)).collect::<String>().to_lowercase()
}

/// The task a search word names by its id, written #42.
fn names_task(word: &str, task: &Task) -> bool {
    word.strip_prefix('#').is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()) && n.parse() == Ok(task.id))
}

/// The search box's rules: every word must appear somewhere in what the task holds, and a
/// pasted ticket or pull request link counts as the ticket or pull request it names.
fn matches_search(task: &Task, query: &str) -> bool {
    let mut held = vec![task.title.as_str(), task.description.as_str()];
    held.extend(task.checklist.iter().map(|i| i.title.as_str()));
    held.extend(task.tickets.iter().map(|t| t.ticket.as_str()));
    held.extend(task.prs.iter().map(|p| p.pr.as_str()));
    let held = fold(&held.join("\n"));
    query.split_whitespace().all(|word| {
        let term = db::linear_ticket(word).or_else(|| db::github_pr(word)).unwrap_or_else(|| word.to_string());
        names_task(word, task) || held.contains(&fold(&term))
    })
}

/// How many of the query's words the task holds, anywhere: in what the search box reads, and
/// also in its Claude sessions, its categories' names and its goal's title.
fn words_held(task: &Task, query: &str, categories: &std::collections::HashMap<i64, String>, goals: &std::collections::HashMap<i64, String>) -> usize {
    let mut held = vec![task.title.as_str(), task.description.as_str()];
    held.extend(task.checklist.iter().map(|i| i.title.as_str()));
    held.extend(task.tickets.iter().map(|t| t.ticket.as_str()));
    held.extend(task.prs.iter().map(|p| p.pr.as_str()));
    held.extend(task.sessions.iter().flat_map(|s| [s.cwd.as_str(), s.session.as_str()]));
    held.extend(task.category_ids.iter().filter_map(|id| categories.get(id)).map(String::as_str));
    held.extend(task.goal_id.and_then(|id| goals.get(&id)).map(String::as_str));
    let held = fold(&held.join("\n"));
    let mut words: Vec<String> = query.split_whitespace().map(|word| fold(&db::linear_ticket(word).or_else(|| db::github_pr(&db::pr_url(word))).unwrap_or_else(|| word.to_string()))).collect();
    words.sort();
    words.dedup();
    words.iter().filter(|word| names_task(word, task) || held.contains(word.as_str())).count()
}

fn names_of(db: &Db) -> Result<std::collections::HashMap<i64, String>> {
    Ok(db.list_categories()?.into_iter().map(|c| (c.id, c.name)).collect())
}

/// A task as an agent sees it. `full` adds what only get_task gives.
fn task_json(task: &Task, categories: &std::collections::HashMap<i64, String>, full: bool) -> Value {
    let mut out = json!({
        "id": task.id,
        "title": task.title,
        "list": task.status,
        "done": task.completed_at.is_some(),
        "completed_at": task.completed_at,
        "due_date": task.due_date,
        "priority": task.priority,
        "categories": task.category_ids.iter().filter_map(|id| categories.get(id)).collect::<Vec<_>>(),
        "goal_id": task.goal_id,
        "tickets": task.tickets.iter().map(|t| &t.ticket).collect::<Vec<_>>(),
        "pull_requests": task.prs.iter().map(|p| &p.pr).collect::<Vec<_>>(),
    });
    if full {
        out["description"] = json!(task.description);
        out["checklist"] = json!(task.checklist.iter().map(|i| json!({ "item_id": i.id, "title": i.title, "done": i.done })).collect::<Vec<_>>());
        out["tickets"] = json!(task.tickets.iter().map(|t| json!({ "ticket": t.ticket, "url": t.url })).collect::<Vec<_>>());
        out["pull_requests"] = json!(task.prs.iter().map(|p| json!({ "pull_request": p.pr, "url": p.url })).collect::<Vec<_>>());
        out["sessions"] = json!(task.sessions.iter().map(|s| json!({ "cwd": s.cwd, "session_id": s.session, "flags": s.flags })).collect::<Vec<_>>());
    }
    out
}

fn shown(task: &Task, db: &Db) -> Result<String> {
    Ok(task_json(task, &names_of(db)?, true).to_string())
}

/// The day summary as the window copies it (src/lib/summary.ts has the same rule): tickets are links by
/// their id and pull requests links by their number; with at most one of each they lead the line, with
/// several of either they follow the title. An empty section reads None.
fn day_summary(db: &Db, day: &str) -> Result<String> {
    let heading = db.day_heading(day)?;
    let done = db.list_done_on(day)?;
    let rank = |t: &Task| ["high", "medium", "low"].iter().position(|p| *p == t.priority).unwrap_or(1);
    let mut open: Vec<Task> = db.list_tasks(Some(1))?.into_iter().filter(|t| t.completed_at.is_none()).collect();
    // The board's order: earliest due first (undated last), then priority, then oldest.
    open.sort_by(|a, b| (a.due_date.is_none(), &a.due_date, rank(a), a.id).cmp(&(b.due_date.is_none(), &b.due_date, rank(b), b.id)));
    let line = |t: &Task| {
        let tickets = t.tickets.iter().map(|l| format!("[{}]({})", l.ticket, l.url)).collect::<Vec<_>>().join(", ");
        let prs = t.prs.iter().map(|l| format!("[#{}]({})", l.pr.rsplit('#').next().unwrap_or(&l.pr), l.url)).collect::<Vec<_>>().join(", ");
        let refs = match (tickets.is_empty(), prs.is_empty()) {
            (true, true) => return format!("- {}", t.title),
            (false, true) => tickets,
            (true, false) => format!("({prs})"),
            (false, false) => format!("{tickets} ({prs})"),
        };
        if t.tickets.len() > 1 || t.prs.len() > 1 {
            format!("- {} | {refs}", t.title)
        } else {
            format!("- {refs}: {}", t.title)
        }
    };
    let section = |title: &str, tasks: Vec<&Task>| {
        let lines = if tasks.is_empty() { "None".to_string() } else { tasks.into_iter().map(line).collect::<Vec<_>>().join("\n") };
        format!("### {title}\n{lines}")
    };
    Ok([
        format!("## {heading}"),
        section("Done", done.iter().collect()),
        section("Next actions", open.iter().filter(|t| t.status == "next").collect()),
        section("Waiting for", open.iter().filter(|t| t.status == "waiting").collect()),
    ]
    .join("\n\n"))
}

/// Runs a tool. Gives what to tell the agent, and whether anything was written.
fn call(db: &mut Db, name: &str, args: &Args) -> Result<(String, bool)> {
    match name {
        "list_tasks" => {
            let list = text(args, "list")?;
            if let Some(list) = list.filter(|l| *l != "done") {
                a_list(list)?;
            }
            let goal = number(args, "goal_id")?;
            let category = match text(args, "category")? {
                Some(name) => Some(category_ids(db, &[name.to_string()])?[0]),
                None => None,
            };
            let search = text(args, "search")?.unwrap_or("");
            // A ticket's link names the ticket; anything else is taken as the id itself.
            let ticket = text(args, "ticket")?.map(|t| db::linear_ticket(t.trim()).unwrap_or_else(|| t.trim().to_ascii_uppercase()));
            let names = names_of(db)?;
            let found: Vec<Value> = db
                .list_tasks(None)?
                .iter()
                .filter(|t| match list {
                    None => true,
                    Some("done") => t.completed_at.is_some(),
                    Some(list) => t.completed_at.is_none() && t.status == list,
                })
                .filter(|t| goal.is_none() || t.goal_id == goal)
                .filter(|t| category.is_none_or(|c| t.category_ids.contains(&c)))
                .filter(|t| ticket.as_ref().is_none_or(|ticket| t.tickets.iter().any(|l| &l.ticket == ticket)))
                .filter(|t| matches_search(t, search))
                .map(|t| task_json(t, &names, false))
                .collect();
            Ok((Value::Array(found).to_string(), false))
        }
        "search_tasks" => {
            let query = required_text(args, "query")?;
            if query.trim().is_empty() {
                return Err(invalid("\"query\" needs at least one word.".into()));
            }
            let limit = match number(args, "limit")? {
                None => 20,
                Some(limit) if limit >= 1 => limit as usize,
                Some(_) => return Err(invalid("\"limit\" must be 1 or more.".into())),
            };
            let names = names_of(db)?;
            let goals: std::collections::HashMap<i64, String> = db.list_goals()?.into_iter().map(|g| (g.id, g.title)).collect();
            let all = db.list_tasks(None)?;
            let mut found: Vec<(usize, &Task)> = all.iter().map(|t| (words_held(t, query, &names, &goals), t)).filter(|(held, _)| *held > 0).collect();
            // Stable, so tasks holding as many words stay oldest first.
            found.sort_by(|a, b| b.0.cmp(&a.0));
            let found: Vec<Value> = found.into_iter().take(limit).map(|(_, t)| task_json(t, &names, true)).collect();
            Ok((Value::Array(found).to_string(), false))
        }
        "get_task" => Ok((shown(&db.get_task(required_number(args, "id")?)?, db)?, false)),
        "day_summary" => {
            let day = match text(args, "day")? {
                Some(day) => day.to_string(),
                None => db.today()?,
            };
            Ok((day_summary(db, &day)?, false))
        }
        "list_goals" => Ok((json!(db.list_goals()?).to_string(), false)),
        "list_categories" => {
            let all: Vec<Value> = db.list_categories()?.iter().map(|c| json!({ "id": c.id, "name": c.name })).collect();
            Ok((Value::Array(all).to_string(), false))
        }
        "add_task" => {
            let input = TaskInput {
                id: None,
                title: required_text(args, "title")?.to_string(),
                description: text(args, "description")?.unwrap_or("").to_string(),
                due_date: text(args, "due_date")?.map(str::to_string),
                priority: text(args, "priority")?.unwrap_or("medium").to_string(),
                status: a_list(text(args, "list")?.unwrap_or("inbox"))?.to_string(),
                category_ids: category_ids(db, &texts(args, "categories")?.unwrap_or_default())?,
                goal_id: number(args, "goal_id")?.map(|id| existing_goal(db, id)).transpose()?,
            };
            let additions = Additions::of(args)?;
            let sessions = sessions(args)?;
            let id = db.save_task(input)?.id;
            let attach = |db: &mut Db| -> Result<Task> {
                additions.save(db, id)?;
                for (cwd, session, flags) in &sessions {
                    db.add_session_link(id, cwd, session, flags)?;
                }
                db.get_task(id)
            };
            match attach(db) {
                Ok(task) => Ok((shown(&task, db)?, true)),
                Err(e) => {
                    // Refused as a whole: a task with only some of what was asked for is not what was asked for.
                    db.delete_task(id)?;
                    Err(e)
                }
            }
        }
        "update_task" => {
            let was = db.get_task(required_number(args, "id")?)?;
            let additions = Additions::of(args)?;
            let input = TaskInput {
                id: Some(was.id),
                title: text(args, "title")?.map(str::to_string).unwrap_or(was.title),
                description: text(args, "description")?.map(str::to_string).unwrap_or(was.description),
                // Null takes the date or the goal off; leaving the key out keeps it.
                due_date: if args.contains_key("due_date") { text(args, "due_date")?.map(str::to_string) } else { was.due_date },
                priority: text(args, "priority")?.map(str::to_string).unwrap_or(was.priority),
                status: was.status,
                category_ids: match texts(args, "categories")? {
                    Some(names) => category_ids(db, &names)?,
                    None => was.category_ids,
                },
                goal_id: if args.contains_key("goal_id") { number(args, "goal_id")?.map(|id| existing_goal(db, id)).transpose()? } else { was.goal_id },
            };
            let id = db.save_task(input)?.id;
            additions.save(db, id)?;
            Ok((shown(&db.get_task(id)?, db)?, true))
        }
        "move_task" => {
            let list = a_list(required_text(args, "list")?)?;
            Ok((shown(&db.set_task_status(required_number(args, "id")?, list)?, db)?, true))
        }
        "complete_task" => Ok((shown(&db.set_task_completed(required_number(args, "id")?, true)?, db)?, true)),
        "reopen_task" => Ok((shown(&db.set_task_completed(required_number(args, "id")?, false)?, db)?, true)),
        "add_checklist_item" => Ok((shown(&db.add_checklist_item(required_number(args, "id")?, required_text(args, "title")?)?, db)?, true)),
        "set_checklist_item_done" => {
            let done = args.get("done").and_then(Value::as_bool).ok_or_else(|| invalid("\"done\" is required: true or false.".into()))?;
            Ok((shown(&db.set_checklist_item_done(required_number(args, "item_id")?, done)?, db)?, true))
        }
        "set_checklist" => Ok((shown(&db.set_checklist(required_number(args, "id")?, &checklist_items(args)?)?, db)?, true)),
        "add_goal" => {
            let input = GoalInput {
                id: None,
                title: required_text(args, "title")?.to_string(),
                description: text(args, "description")?.unwrap_or("").to_string(),
                target_date: text(args, "target_date")?.map(str::to_string),
                status: text(args, "status")?.unwrap_or("active").to_string(),
                progress: number(args, "progress")?,
            };
            Ok((json!(db.save_goal(input)?).to_string(), true))
        }
        "update_goal" => {
            let was = db.get_goal(existing_goal(db, required_number(args, "id")?)?)?;
            let input = GoalInput {
                id: Some(was.id),
                title: text(args, "title")?.map(str::to_string).unwrap_or(was.title),
                description: text(args, "description")?.map(str::to_string).unwrap_or(was.description),
                // Null takes the date or the hand-set progress off; leaving the key out keeps it.
                target_date: if args.contains_key("target_date") { text(args, "target_date")?.map(str::to_string) } else { was.target_date },
                status: text(args, "status")?.map(str::to_string).unwrap_or(was.status),
                progress: if args.contains_key("progress") { number(args, "progress")? } else { was.progress },
            };
            Ok((json!(db.save_goal(input)?).to_string(), true))
        }
        "add_ticket_link" => Ok((shown(&db.add_ticket_link(required_number(args, "id")?, required_text(args, "url")?)?, db)?, true)),
        "add_pr_link" => Ok((shown(&db.add_pr_link(required_number(args, "id")?, &db::pr_url(required_text(args, "url")?))?, db)?, true)),
        "add_session_link" => {
            let flags = text(args, "flags")?.unwrap_or("");
            let task = db.add_session_link(required_number(args, "id")?, required_text(args, "cwd")?, required_text(args, "session_id")?, flags)?;
            Ok((shown(&task, db)?, true))
        }
        _ => Err(invalid(format!("There is no tool named \"{name}\"."))),
    }
}

// ---- the listener ----

/// Answers a parsed JSON-RPC message; None when there is nothing to send back.
pub type Handler = Arc<dyn Fn(&Value) -> Option<Value> + Send + Sync>;

/// The most a request may carry. A task's description is a few kilobytes at most.
const MAX_BODY: usize = 1024 * 1024;
const MAX_HEAD: usize = 16 * 1024;

/// MCP over HTTP at /mcp, on the loopback address only. Runs until stopped or dropped.
pub struct Server {
    port: u16,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Server {
    /// Starts listening on 127.0.0.1:`port`. Fails when the port cannot be had, as when another program holds it.
    pub fn start(port: u16, handler: Handler) -> io::Result<Server> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port))?;
        let port = listener.local_addr()?.port();
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        let thread = thread::spawn(move || {
            for stream in listener.incoming() {
                if stopped.load(Ordering::SeqCst) {
                    break;
                }
                if let Ok(stream) = stream {
                    let handler = handler.clone();
                    thread::spawn(move || {
                        let _ = serve(stream, &handler);
                    });
                }
            }
        });
        Ok(Server { port, stop, thread: Some(thread) })
    }

    pub fn port(&self) -> u16 {
        self.port
    }
}

impl Drop for Server {
    /// Stops listening, and waits until the port is free again.
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // The listener is waiting for a caller; be one, so it looks at the flag.
        let _ = TcpStream::connect((Ipv4Addr::LOCALHOST, self.port));
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Whether a request's Origin is this computer. A web page elsewhere must not reach the server through the user's browser.
fn loopback_origin(origin: &str) -> bool {
    let Some((_, rest)) = origin.split_once("://") else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or("");
    let host = if authority.starts_with('[') {
        authority.split(']').next().map(|h| &h[1..]).unwrap_or("")
    } else {
        authority.rsplit_once(':').map_or(authority, |(host, _)| host)
    };
    matches!(host.to_ascii_lowercase().as_str(), "localhost" | "127.0.0.1" | "::1")
}

fn respond(stream: &mut TcpStream, status: &str, extra: &str, body: &str) -> io::Result<()> {
    let kind = if body.is_empty() { "" } else { "Content-Type: application/json\r\n" };
    write!(stream, "HTTP/1.1 {status}\r\n{kind}{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())?;
    stream.flush()?;
    stream.shutdown(Shutdown::Write)
}

/// One request, one answer, then the connection closes.
fn serve(mut stream: TcpStream, handler: &Handler) -> io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    stream.set_write_timeout(Some(Duration::from_secs(10)))?;
    let mut data = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        if let Some(at) = data.windows(4).position(|w| w == b"\r\n\r\n") {
            break at;
        }
        if data.len() > MAX_HEAD {
            return respond(&mut stream, "431 Request Header Fields Too Large", "", "");
        }
        match stream.read(&mut chunk)? {
            0 => return Ok(()), // the caller went away, or only came to wake the listener
            n => data.extend_from_slice(&chunk[..n]),
        }
    };
    let head = String::from_utf8_lossy(&data[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut request = lines.next().unwrap_or("").split(' ');
    let (method, target) = (request.next().unwrap_or(""), request.next().unwrap_or(""));
    let header = |name: &str| {
        head.split("\r\n").skip(1).find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.trim().eq_ignore_ascii_case(name).then(|| value.trim().to_string())
        })
    };

    if header("origin").is_some_and(|origin| !loopback_origin(&origin)) {
        return respond(&mut stream, "403 Forbidden", "", "");
    }
    if target.split('?').next() != Some("/mcp") {
        return respond(&mut stream, "404 Not Found", "", "");
    }
    if method != "POST" {
        // No stream of server messages to GET, and no session to DELETE.
        return respond(&mut stream, "405 Method Not Allowed", "Allow: POST\r\n", "");
    }
    let Some(length) = header("content-length").and_then(|l| l.parse::<usize>().ok()) else {
        return respond(&mut stream, "411 Length Required", "", "");
    };
    if length > MAX_BODY {
        return respond(&mut stream, "413 Content Too Large", "", "");
    }
    if header("expect").is_some_and(|e| e.eq_ignore_ascii_case("100-continue")) {
        stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?;
    }
    let mut body = data[head_end + 4..].to_vec();
    while body.len() < length {
        match stream.read(&mut chunk)? {
            0 => return Ok(()),
            n => body.extend_from_slice(&chunk[..n]),
        }
    }
    body.truncate(length);
    match serde_json::from_slice::<Value>(&body) {
        Err(_) => respond(&mut stream, "400 Bad Request", "", &rpc_error(Value::Null, -32700, "That is not JSON.").to_string()),
        Ok(message) => match handler(&message) {
            Some(answer) => respond(&mut stream, "200 OK", "", &answer.to_string()),
            None => respond(&mut stream, "202 Accepted", "", ""),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{CategoryInput, GoalInput};
    use std::sync::Mutex;

    fn db() -> Db {
        let mut db = Db::in_memory().unwrap();
        db.save_category(CategoryInput { id: None, name: "work".into(), color: "blue".into() }).unwrap();
        db.save_goal(GoalInput { id: None, title: "Polish the window".into(), status: "active".into(), ..Default::default() }).unwrap();
        db
    }

    /// Calls a tool as an agent would, giving its text and whether it was refused.
    fn tool_call(db: &mut Db, name: &str, args: Value) -> (String, bool) {
        let message = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": args } });
        let reply = handle(db, &message);
        let result = &reply.body.expect("an answer")["result"];
        let refused = result["isError"].as_bool().unwrap();
        assert_eq!(reply.changed, !refused && !matches!(name, "list_tasks" | "search_tasks" | "get_task" | "day_summary" | "list_goals" | "list_categories"));
        (result["content"][0]["text"].as_str().unwrap().to_string(), refused)
    }

    fn ok(db: &mut Db, name: &str, args: Value) -> Value {
        let (text, refused) = tool_call(db, name, args);
        assert!(!refused, "{name} was refused: {text}");
        serde_json::from_str(&text).unwrap()
    }

    fn refused(db: &mut Db, name: &str, args: Value) -> String {
        let (text, refused) = tool_call(db, name, args);
        assert!(refused, "{name} should have been refused");
        text
    }

    fn titles(tasks: &Value) -> Vec<&str> {
        tasks.as_array().unwrap().iter().map(|t| t["title"].as_str().unwrap()).collect()
    }

    #[test]
    fn introduces_itself_and_lists_its_tools() {
        let mut db = db();
        let hello = handle(&mut db, &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-03-26" } }));
        let result = &hello.body.unwrap()["result"];
        assert_eq!(result["protocolVersion"], "2025-03-26");
        assert_eq!(result["serverInfo"]["name"], "daybook");
        let unknown = handle(&mut db, &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "1999-01-01" } }));
        assert_eq!(unknown.body.unwrap()["result"]["protocolVersion"], PROTOCOLS[0]);

        assert!(handle(&mut db, &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).body.is_none());
        assert_eq!(handle(&mut db, &json!({ "jsonrpc": "2.0", "id": 2, "method": "ping" })).body.unwrap()["result"], json!({}));
        assert_eq!(handle(&mut db, &json!({ "jsonrpc": "2.0", "id": 3, "method": "resources/list" })).body.unwrap()["error"]["code"], -32601);

        let listed = handle(&mut db, &json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/list" })).body.unwrap();
        let names: Vec<&str> = listed["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(
            names,
            [
                "list_tasks", "search_tasks", "get_task", "day_summary", "list_goals", "list_categories", "add_task", "update_task",
                "move_task", "complete_task", "reopen_task", "add_checklist_item", "set_checklist_item_done", "set_checklist",
                "add_goal", "update_goal", "add_ticket_link", "add_pr_link", "add_session_link"
            ],
            "these and no other: no task, goal or category is deleted"
        );
        let missing = handle(&mut db, &json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": { "name": "delete_task", "arguments": { "id": 1 } } }));
        assert_eq!(missing.body.unwrap()["error"]["code"], -32602);
    }

    #[test]
    fn adds_a_task_with_what_was_given() {
        let mut db = db();
        let goal = db.list_goals().unwrap()[0].id;
        let task = ok(
            &mut db,
            "add_task",
            json!({
                "title": "Remove title bar", "list": "next", "priority": "high", "due_date": "2026-12-10", "categories": ["Work"], "goal_id": goal,
                "ticket_links": ["https://linear.app/acme/issue/DBK-2/remove-title-bar"], "pr_links": ["https://github.com/acme/api/pull/42"],
            }),
        );
        assert_eq!(task["list"], "next");
        assert_eq!(task["priority"], "high");
        assert_eq!(task["due_date"], "2026-12-10");
        assert_eq!(task["categories"], json!(["work"]));
        assert_eq!(task["goal_id"], goal);
        assert_eq!(task["tickets"][0]["ticket"], "DBK-2");
        assert_eq!(task["pull_requests"][0]["pull_request"], "acme/api#42");

        let plain = ok(&mut db, "add_task", json!({ "title": "Buy milk" }));
        assert_eq!((plain["list"].as_str(), plain["priority"].as_str()), (Some("inbox"), Some("medium")));
    }

    #[test]
    fn refuses_what_the_window_refuses_and_saves_nothing() {
        let mut db = db();
        assert_eq!(refused(&mut db, "add_task", json!({ "title": "  " })), "A task needs a title.");
        assert_eq!(refused(&mut db, "add_task", json!({ "title": "Buy a lamp", "categories": ["wrok"] })), "There is no category named \"wrok\".");
        assert_eq!(refused(&mut db, "add_task", json!({ "title": "Buy a lamp", "goal_id": 99 })), "There is no goal with the id 99.");
        refused(&mut db, "add_task", json!({ "title": "Buy a lamp", "due_date": "2026-02-30" }));
        refused(&mut db, "add_task", json!({ "title": "Buy a lamp", "list": "done" }));
        // The task itself is fine, but a link is not: the whole change is refused.
        refused(&mut db, "add_task", json!({ "title": "Buy a lamp", "ticket_links": ["https://example.com"] }));
        assert!(db.list_tasks(None).unwrap().is_empty(), "nothing was saved");

        let id = ok(&mut db, "add_task", json!({ "title": "Buy a lamp" }))["id"].as_i64().unwrap();
        assert_eq!(refused(&mut db, "update_task", json!({ "id": id, "title": "" })), "A task needs a title.");
        refused(&mut db, "update_task", json!({ "id": id, "categories": ["wrok"] }));
        refused(&mut db, "move_task", json!({ "id": id, "list": "done" }));
        assert_eq!(refused(&mut db, "get_task", json!({ "id": 99 })), "That item no longer exists.");
        assert_eq!(ok(&mut db, "get_task", json!({ "id": id }))["title"], "Buy a lamp");
    }

    #[test]
    fn updates_moves_completes_and_reopens() {
        let mut db = db();
        let id = ok(&mut db, "add_task", json!({ "title": "Remove title bar", "due_date": "2026-12-10", "categories": ["work"] }))["id"].as_i64().unwrap();

        let updated = ok(&mut db, "update_task", json!({ "id": id, "title": "Remove the title bar", "priority": "high" }));
        assert_eq!(updated["title"], "Remove the title bar");
        assert_eq!(updated["priority"], "high");
        assert_eq!(updated["due_date"], "2026-12-10", "what was left out stays");
        assert_eq!(updated["categories"], json!(["work"]));
        let cleared = ok(&mut db, "update_task", json!({ "id": id, "due_date": null, "categories": [] }));
        assert_eq!(cleared["due_date"], Value::Null);
        assert_eq!(cleared["categories"], json!([]));

        assert_eq!(ok(&mut db, "move_task", json!({ "id": id, "list": "waiting" }))["list"], "waiting");
        assert_eq!(ok(&mut db, "complete_task", json!({ "id": id }))["done"], true);
        let reopened = ok(&mut db, "reopen_task", json!({ "id": id }));
        assert_eq!((reopened["done"].as_bool(), reopened["list"].as_str()), (Some(false), Some("waiting")));
    }

    #[test]
    fn works_on_checklists_and_links() {
        let mut db = db();
        let id = ok(&mut db, "add_task", json!({ "title": "Review auth PR", "description": "Check the token refresh" }))["id"].as_i64().unwrap();
        let task = ok(&mut db, "add_checklist_item", json!({ "id": id, "title": "Read the diff" }));
        assert_eq!(task["checklist"][0]["done"], false);
        let item = task["checklist"][0]["item_id"].as_i64().unwrap();
        assert_eq!(ok(&mut db, "set_checklist_item_done", json!({ "item_id": item, "done": true }))["checklist"][0]["done"], true);
        ok(&mut db, "add_ticket_link", json!({ "id": id, "url": "https://linear.app/acme/issue/DBK-1/x" }));
        ok(&mut db, "add_pr_link", json!({ "id": id, "url": "https://github.com/acme/api/pull/42" }));
        refused(&mut db, "add_pr_link", json!({ "id": id, "url": "https://github.com/acme/api" }));
        ok(&mut db, "add_session_link", json!({ "id": id, "cwd": "/Users/me/git/api", "session_id": "abc-123", "flags": "--model opus" }));
        let bad = json!({ "id": id, "cwd": "/Users/me/git/api", "session_id": "other-1", "flags": "--model opus; rm -rf x" });
        assert_eq!(refused(&mut db, "add_session_link", bad), crate::db::NOT_FLAGS);
        assert_eq!(refused(&mut db, "add_session_link", json!({ "id": id, "cwd": "git/api", "session_id": "abc-123" })), crate::db::NOT_A_DIRECTORY);
        assert_eq!(refused(&mut db, "add_session_link", json!({ "id": id, "cwd": "/Users/me", "session_id": "$(whoami)" })), crate::db::NOT_A_SESSION);

        let full = ok(&mut db, "get_task", json!({ "id": id }));
        assert_eq!(full["description"], "Check the token refresh");
        assert_eq!(full["checklist"][0]["title"], "Read the diff");
        assert_eq!(full["tickets"][0]["ticket"], "DBK-1");
        assert_eq!(full["pull_requests"][0]["pull_request"], "acme/api#42");
        assert_eq!(full["sessions"], json!([{ "cwd": "/Users/me/git/api", "session_id": "abc-123", "flags": "--model opus" }]), "the refused ones left nothing");

        let with = ok(&mut db, "add_task", json!({ "title": "Fix login", "sessions": [{ "cwd": "/Users/me/git/api", "session_id": "abc-123", "flags": "--model opus" }, { "cwd": "/x", "session_id": "plain" }] }));
        assert_eq!(with["sessions"][0]["flags"], "--model opus");
        assert_eq!(with["sessions"][1]["flags"], "");
        let before = db.list_tasks(None).unwrap().len();
        refused(&mut db, "add_task", json!({ "title": "Buy a lamp", "sessions": [{ "cwd": "git/api", "session_id": "abc-123" }] }));
        assert_eq!(db.list_tasks(None).unwrap().len(), before, "no task is left behind");
    }

    #[test]
    fn gives_a_task_its_checklist_and_links_in_one_call() {
        let mut db = db();
        let made = ok(&mut db, "add_task", json!({ "title": "Ship the release", "checklist": ["Bump the version", "Tag it"], "pr_links": ["Acme/API#42"] }));
        assert_eq!(made["checklist"].as_array().unwrap().iter().map(|i| i["title"].as_str().unwrap()).collect::<Vec<_>>(), ["Bump the version", "Tag it"]);
        assert_eq!(made["pull_requests"][0], json!({ "pull_request": "acme/api#42", "url": "https://github.com/Acme/API/pull/42" }));
        let id = made["id"].as_i64().unwrap();

        let more = ok(
            &mut db,
            "update_task",
            json!({ "id": id, "checklist": ["Write the notes"], "ticket_links": ["https://linear.app/acme/issue/DBK-9/polish"], "pr_links": ["https://github.com/acme/api/pull/43", "acme/api#42"] }),
        );
        assert_eq!(more["title"], "Ship the release", "what was left out stays");
        assert_eq!(more["checklist"].as_array().unwrap().len(), 3);
        assert_eq!(more["tickets"][0]["ticket"], "DBK-9");
        assert_eq!(more["pull_requests"].as_array().unwrap().len(), 2, "one it already had is not added twice");

        // One refused part refuses the whole call.
        let bad = json!({ "id": id, "title": "Renamed", "checklist": ["Fine"], "pr_links": ["acme/api"] });
        assert_eq!(refused(&mut db, "update_task", bad), crate::db::NOT_A_PR);
        let bad = json!({ "id": id, "title": "Renamed", "ticket_links": ["DBK-9"] });
        assert_eq!(refused(&mut db, "update_task", bad), crate::db::NOT_A_TICKET);
        let bad = json!({ "id": id, "title": "Renamed", "checklist": ["Fine", "  "] });
        assert_eq!(refused(&mut db, "update_task", bad), crate::db::NO_ITEM_TEXT);
        let same = ok(&mut db, "get_task", json!({ "id": id }));
        assert_eq!((same["title"].as_str(), same["checklist"].as_array().unwrap().len()), (Some("Ship the release"), 3));
        let before = db.list_tasks(None).unwrap().len();
        refused(&mut db, "add_task", json!({ "title": "Buy a lamp", "checklist": [""] }));
        assert_eq!(db.list_tasks(None).unwrap().len(), before);
        assert_eq!(ok(&mut db, "add_pr_link", json!({ "id": id, "url": "acme/web#7" }))["pull_requests"][2]["url"], "https://github.com/acme/web/pull/7");
        refused(&mut db, "add_pr_link", json!({ "id": id, "url": "acme/web#7/files" }));

        let set = ok(&mut db, "set_checklist", json!({ "id": id, "items": [{ "title": "Tag it", "done": true }, { "title": "Publish" }] }));
        assert_eq!(set["checklist"].as_array().unwrap().iter().map(|i| (i["title"].as_str().unwrap(), i["done"].as_bool().unwrap())).collect::<Vec<_>>(), [("Tag it", true), ("Publish", false)]);
        assert_eq!(refused(&mut db, "set_checklist", json!({ "id": id, "items": [{ "title": "Kept" }, { "title": " " }] })), crate::db::NO_ITEM_TEXT);
        refused(&mut db, "set_checklist", json!({ "id": id }));
        assert_eq!(ok(&mut db, "get_task", json!({ "id": id }))["checklist"].as_array().unwrap().len(), 2, "a refused checklist replaces nothing");
        assert_eq!(ok(&mut db, "set_checklist", json!({ "id": id, "items": [] }))["checklist"], json!([]));
    }

    #[test]
    fn searches_everything_a_task_holds() {
        let mut db = db();
        let goal = db.list_goals().unwrap()[0].id;
        ok(&mut db, "add_task", json!({ "title": "Buy milk", "description": "Oat, for the café" }));
        ok(&mut db, "add_task", json!({ "title": "Fix login", "categories": ["work"], "goal_id": goal, "checklist": ["Rotate the token"], "ticket_links": ["https://linear.app/acme/issue/ENG-123/fix-login"], "pr_links": ["acme/api#42"], "sessions": [{ "cwd": "/Users/me/git/portal", "session_id": "abc-123" }] }));
        let done = ok(&mut db, "add_task", json!({ "title": "Fix the token refresh", "description": "login breaks after an hour", "ticket_links": ["https://linear.app/acme/issue/ENG-123/fix-login"] }))["id"].as_i64().unwrap();
        ok(&mut db, "complete_task", json!({ "id": done }));

        let search = |db: &mut Db, args: Value| titles(&ok(db, "search_tasks", args)).into_iter().map(str::to_string).collect::<Vec<_>>();
        assert_eq!(search(&mut db, json!({ "query": "milk nothing-else" })), ["Buy milk"], "one word is enough");
        assert_eq!(search(&mut db, json!({ "query": "CAFE" })), ["Buy milk"]);
        assert_eq!(search(&mut db, json!({ "query": "login token refresh" })), ["Fix the token refresh", "Fix login"], "more words first, the completed one too");
        assert_eq!(search(&mut db, json!({ "query": "login token refresh", "limit": 1 })), ["Fix the token refresh"]);
        assert_eq!(search(&mut db, json!({ "query": "https://linear.app/acme/issue/eng-123/x" })), ["Fix login", "Fix the token refresh"]);
        for by in ["acme/api#42", "https://github.com/acme/api/pull/42/files", "portal", "abc-123", "WORK", "polish", "rotate"] {
            assert_eq!(search(&mut db, json!({ "query": by })), ["Fix login"], "{by}");
        }
        assert_eq!(search(&mut db, json!({ "query": "zebra" })), Vec::<String>::new());
        let full = ok(&mut db, "search_tasks", json!({ "query": "rotate" }));
        assert_eq!((full[0]["checklist"][0]["title"].as_str(), full[0]["sessions"][0]["session_id"].as_str()), (Some("Rotate the token"), Some("abc-123")));
        let milk = ok(&mut db, "list_tasks", json!({ "search": "milk" }))[0]["id"].as_i64().unwrap();
        assert_eq!(search(&mut db, json!({ "query": format!("#{milk}") })), ["Buy milk"]);
        assert_eq!(titles(&ok(&mut db, "list_tasks", json!({ "search": format!("#{milk}") }))), ["Buy milk"]);
        assert!(!titles(&ok(&mut db, "list_tasks", json!({ "search": milk.to_string() }))).contains(&"Buy milk"), "a bare number is not an id");
        refused(&mut db, "search_tasks", json!({ "query": "  " }));
        refused(&mut db, "search_tasks", json!({}));
        refused(&mut db, "search_tasks", json!({ "query": "milk", "limit": 0 }));

        let list = |db: &mut Db, args: Value| titles(&ok(db, "list_tasks", args)).into_iter().map(str::to_string).collect::<Vec<_>>();
        assert_eq!(list(&mut db, json!({ "ticket": "eng-123" })), ["Fix login", "Fix the token refresh"]);
        assert_eq!(list(&mut db, json!({ "ticket": "https://linear.app/acme/issue/ENG-123/fix-login", "list": "done" })), ["Fix the token refresh"]);
        assert_eq!(list(&mut db, json!({ "ticket": "ENG-12" })), Vec::<String>::new(), "the whole id, not a part of it");
    }

    #[test]
    fn adds_and_updates_goals() {
        let mut db = db();
        let made = ok(&mut db, "add_goal", json!({ "title": "Ship 0.3" }));
        assert_eq!((made["status"].as_str(), made["progress"].is_null(), made["target_date"].is_null()), (Some("active"), true, true));
        let id = made["id"].as_i64().unwrap();
        let full = ok(&mut db, "add_goal", json!({ "title": "Write the docs", "description": "For agents", "target_date": "2027-01-31", "status": "archived", "progress": 40 }));
        assert_eq!((full["description"].as_str(), full["target_date"].as_str(), full["status"].as_str(), full["progress"].as_i64()), (Some("For agents"), Some("2027-01-31"), Some("archived"), Some(40)));

        let changed = ok(&mut db, "update_goal", json!({ "id": id, "title": "Ship 0.3.0", "target_date": "2027-02-01", "progress": 10 }));
        assert_eq!((changed["title"].as_str(), changed["target_date"].as_str(), changed["progress"].as_i64(), changed["status"].as_str()), (Some("Ship 0.3.0"), Some("2027-02-01"), Some(10), Some("active")));
        let kept = ok(&mut db, "update_goal", json!({ "id": id, "status": "completed" }));
        assert_eq!((kept["title"].as_str(), kept["target_date"].as_str(), kept["progress"].as_i64()), (Some("Ship 0.3.0"), Some("2027-02-01"), Some(10)), "what is left out stays");
        let cleared = ok(&mut db, "update_goal", json!({ "id": id, "target_date": null, "progress": null }));
        assert!(cleared["target_date"].is_null() && cleared["progress"].is_null());
        assert_eq!(ok(&mut db, "list_goals", json!({})).as_array().unwrap().iter().find(|g| g["id"] == id).unwrap(), &cleared, "as list_goals gives it");

        let goals = db.list_goals().unwrap().len();
        assert_eq!(refused(&mut db, "add_goal", json!({ "title": "  " })), "A goal needs a title.");
        assert_eq!(refused(&mut db, "add_goal", json!({ "title": "Half", "progress": 101 })), "Progress must be between 0 and 100.");
        refused(&mut db, "add_goal", json!({ "title": "Odd", "status": "paused" }));
        refused(&mut db, "add_goal", json!({ "title": "Odd", "target_date": "2027-02-30" }));
        assert_eq!(db.list_goals().unwrap().len(), goals, "nothing was saved");
        assert_eq!(refused(&mut db, "update_goal", json!({ "id": id, "title": "Renamed", "progress": -1 })), "Progress must be between 0 and 100.");
        assert_eq!(db.get_goal(id).unwrap().title, "Ship 0.3.0");
        assert_eq!(refused(&mut db, "update_goal", json!({ "id": 9999, "title": "Nobody" })), "There is no goal with the id 9999.");
    }

    #[test]
    fn lists_tasks_narrowed_as_asked() {
        let mut db = db();
        let goal = db.list_goals().unwrap()[0].id;
        ok(&mut db, "add_task", json!({ "title": "Buy milk" }));
        ok(&mut db, "add_task", json!({ "title": "Remove title bar", "list": "next", "categories": ["work"], "goal_id": goal }));
        ok(&mut db, "add_task", json!({ "title": "Fix login at the Café", "list": "next", "ticket_links": ["https://linear.app/acme/issue/ENG-123/fix-login"] }));
        let done = ok(&mut db, "add_task", json!({ "title": "Fix scrollbar width", "list": "next" }))["id"].as_i64().unwrap();
        ok(&mut db, "complete_task", json!({ "id": done }));

        let list = |db: &mut Db, args: Value| titles(&ok(db, "list_tasks", args)).into_iter().map(str::to_string).collect::<Vec<_>>();
        assert_eq!(list(&mut db, json!({})).len(), 4);
        assert_eq!(list(&mut db, json!({ "list": "next" })), ["Remove title bar", "Fix login at the Café"]);
        assert_eq!(list(&mut db, json!({ "list": "done" })), ["Fix scrollbar width"]);
        assert_eq!(list(&mut db, json!({ "goal_id": goal })), ["Remove title bar"]);
        assert_eq!(list(&mut db, json!({ "category": "WORK" })), ["Remove title bar"]);
        // The search box's rules: a ticket by its number or its link, any case, no accents needed, every word.
        assert_eq!(list(&mut db, json!({ "search": "123" })), ["Fix login at the Café"]);
        assert_eq!(list(&mut db, json!({ "search": "eng-123" })), ["Fix login at the Café"]);
        assert_eq!(list(&mut db, json!({ "search": "https://linear.app/acme/issue/ENG-123/whatever" })), ["Fix login at the Café"]);
        assert_eq!(list(&mut db, json!({ "search": "cafe LOGIN" })), ["Fix login at the Café"]);
        assert!(list(&mut db, json!({ "search": "login milk" })).is_empty());
        refused(&mut db, "list_tasks", json!({ "category": "wrok" }));
        refused(&mut db, "list_tasks", json!({ "list": "later" }));

        assert_eq!(ok(&mut db, "list_goals", json!({}))[0]["title"], "Polish the window");
        assert_eq!(ok(&mut db, "list_categories", json!({}))[0]["name"], "work");
    }

    #[test]
    fn summarises_a_day_as_markdown() {
        let mut db = db();
        let today = db.today().unwrap();
        ok(&mut db, "add_task", json!({ "title": "Buy milk" }));
        ok(&mut db, "add_task", json!({ "title": "Later", "list": "next" }));
        ok(&mut db, "add_task", json!({ "title": "Remove title bar", "list": "next", "due_date": "2026-12-10", "ticket_links": ["https://linear.app/acme/issue/DBK-2/x"] }));
        ok(&mut db, "add_task", json!({ "title": "Design sign-off", "list": "waiting" }));
        let done = ok(&mut db, "add_task", json!({ "title": "Review auth PR", "pr_links": ["https://github.com/acme/api/pull/42"] }))["id"].as_i64().unwrap();
        ok(&mut db, "complete_task", json!({ "id": done }));

        let (summary, _) = tool_call(&mut db, "day_summary", json!({}));
        let heading = db.day_heading(&today).unwrap();
        assert_eq!(
            summary,
            format!("## {heading}\n\n### Done\n- ([#42](https://github.com/acme/api/pull/42)): Review auth PR\n\n### Next actions\n- [DBK-2](https://linear.app/acme/issue/DBK-2/x): Remove title bar\n- Later\n\n### Waiting for\n- Design sign-off")
        );
        let (empty, _) = tool_call(&mut db, "day_summary", json!({ "day": "2020-12-03" }));
        assert!(empty.starts_with("## Thu 3 Dec 2020\n\n### Done\nNone\n\n### Next actions\n"), "{empty}");
        refused(&mut db, "day_summary", json!({ "day": "yesterday" }));
    }

    #[test]
    fn tells_this_computer_from_elsewhere() {
        for origin in ["http://localhost", "http://localhost:3000", "https://127.0.0.1:8443/x", "http://[::1]:5173", "HTTP://LOCALHOST:1"] {
            assert!(loopback_origin(origin), "{origin} is this computer");
        }
        for origin in ["https://example.com", "http://localhost.example.com", "http://127.0.0.1.example.com", "null", "", "http://192.168.1.20:4747"] {
            assert!(!loopback_origin(origin), "{origin} is not this computer");
        }
    }

    /// Sends one raw HTTP request and gives back the status line and the body.
    fn request(port: u16, raw: &str) -> (String, String) {
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        stream.write_all(raw.as_bytes()).unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        let (head, body) = answer.split_once("\r\n\r\n").unwrap_or((&answer, ""));
        (head.lines().next().unwrap_or("").to_string(), body.to_string())
    }

    fn post(port: u16, extra: &str, body: &str) -> (String, String) {
        request(port, &format!("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n{extra}Content-Length: {}\r\n\r\n{body}", body.len()))
    }

    #[test]
    fn serves_mcp_over_http_on_this_computer_only() {
        let db = Arc::new(Mutex::new(db()));
        let shared = db.clone();
        let handler: Handler = Arc::new(move |message| handle(&mut shared.lock().unwrap(), message).body);
        let server = Server::start(0, handler.clone()).unwrap(); // 0: any free port
        let port = server.port();

        let (status, body) = post(port, "", r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"add_task","arguments":{"title":"Buy milk"}}}"#);
        assert_eq!(status, "HTTP/1.1 200 OK");
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["result"]["isError"], false);
        assert_eq!(db.lock().unwrap().list_tasks(None).unwrap()[0].title, "Buy milk");

        assert_eq!(post(port, "", r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#).0, "HTTP/1.1 202 Accepted");
        assert_eq!(post(port, "Origin: http://localhost:3000\r\n", r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#).0, "HTTP/1.1 200 OK");
        assert_eq!(post(port, "Origin: https://example.com\r\n", r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#).0, "HTTP/1.1 403 Forbidden");
        assert_eq!(post(port, "", "not json").0, "HTTP/1.1 400 Bad Request");
        assert_eq!(request(port, "GET /mcp HTTP/1.1\r\nHost: x\r\n\r\n").0, "HTTP/1.1 405 Method Not Allowed");
        assert_eq!(request(port, "POST /other HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n").0, "HTTP/1.1 404 Not Found");

        // The port is taken while the server runs, and free again once it has stopped.
        assert_eq!(Server::start(port, handler.clone()).err().map(|e| e.kind()), Some(io::ErrorKind::AddrInUse));
        drop(server);
        assert!(TcpStream::connect((Ipv4Addr::LOCALHOST, port)).is_err(), "nothing listens once it is off");
        drop(Server::start(port, handler).unwrap());
    }
}
