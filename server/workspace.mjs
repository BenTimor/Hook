import { randomBytes } from "node:crypto";

import { Router, json, raw } from "express";

import { rewriteLegacyMarkup } from "./document-markup.mjs";
import { requireApiUser } from "./tokens.mjs";
import { createPictures } from "./pictures.mjs";

/**
 * Hook Workspace: projects, folders, boards, tasks, comments, documents and the
 * people they are shared with.
 *
 * This is the account service's half of the product, and it is deliberately the
 * whole product: every action a Workspace window can take is an endpoint here
 * first. That is what lets Hook's chat agent create a project, file a task or
 * invite a teammate on a machine where Workspace is not installed.
 *
 * Shape of the data:
 *
 *   ws_projects   one row per project; `owner_subject` is duplicated as an
 *                 `owner` membership so every authorization query is one join
 *   ws_members    roles: owner > manager > editor > viewer
 *   ws_invites    addressed to an email, accepted/declined in the product
 *   ws_folders    pure organization inside a project
 *   ws_boards     a task container with typed columns; one status column
 *   ws_tasks      `status` is the column option, `assignees` the people,
 *                 `fields` holds the rest
 *   ws_comments   `author_kind` says whether a person or their Hook agent wrote
 *   ws_documents  Markdown is the source of truth; `rev` catches stale writes
 *   ws_roadmaps   a project item; its milestones are circles on the timeline
 *   ws_milestones a roadmap child with a date, status and description
 *
 * Every row carries `seq` from one global counter. Clients pull
 * `/api/ws/changes?since=N` and get only rows in projects they belong to, so a
 * device converges on the same view as every other device without merging.
 */
export const ROLES = ["owner", "manager", "editor", "viewer"];
const MILESTONE_STATUSES = new Set(["planned", "active", "done"]);
const RANK = { viewer: 1, editor: 2, manager: 3, owner: 4 };

export const LIMITS = {
  projectsPerAccount: 200,
  membersPerProject: 100,
  foldersPerProject: 500,
  boardsPerProject: 200,
  tasksPerProject: 20_000,
  assigneesPerTask: 20,
  documentsPerProject: 5_000,
  roadmapsPerProject: 500,
  milestonesPerProject: 5_000,
  brainstormsPerProject: 500,
  brainstormIdeasPerBrainstorm: 1_000,
  documentBytes: 512 * 1024,
  commentBytes: 16 * 1024,
  page: 200,
};

const ACTIONS = {
  read: 1,
  write: 2,
  invite: 3,
  manageMembers: 3,
  deleteProject: 4,
  transfer: 4,
};

const TREE_TYPES = {
  folder: { table: "folders", parent: "parent_id" },
  board: { table: "boards", parent: "folder_id" },
  document: { table: "documents", parent: "folder_id" },
  roadmap: { table: "roadmaps", parent: "folder_id" },
  brainstorm: { table: "brainstorms", parent: "folder_id" },
};

/** What a role may do. One table, used by every route and by the tests. */
export function can(role, action) {
  const need = ACTIONS[action];
  if (!need) return false;
  return (RANK[role] ?? 0) >= need;
}

/** Which roles a manager/owner may hand out. Managers cannot create peers. */
function grantable(actorRole, role) {
  if (!ROLES.includes(role) || role === "owner") return false;
  if (actorRole === "owner") return role === "manager" || role === "editor" || role === "viewer";
  if (actorRole === "manager") return role === "editor" || role === "viewer";
  return false;
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ws_seq (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      next INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ws_projects (
      id TEXT PRIMARY KEY,
      owner_subject TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      seq INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ws_members (
      project_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('owner','manager','editor','viewer')),
      joined_at INTEGER NOT NULL,
      deleted_at INTEGER,
      seq INTEGER NOT NULL,
      PRIMARY KEY (project_id, subject)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ws_invites (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      email TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('manager','editor','viewer')),
      invited_by TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','accepted','declined','revoked')),
      created_at INTEGER NOT NULL,
      responded_at INTEGER,
      seq INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ws_folders (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      parent_id TEXT,
      name TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      seq INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ws_boards (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      folder_id TEXT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      columns TEXT NOT NULL DEFAULT '[]',
      view TEXT NOT NULL DEFAULT 'table',
      views TEXT NOT NULL DEFAULT '[]',
      default_view TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      seq INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ws_tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      board_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      assignee TEXT,
      assignees TEXT NOT NULL DEFAULT '[]',
      fields TEXT NOT NULL DEFAULT '{}',
      position INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      seq INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ws_comments (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      author TEXT NOT NULL,
      author_kind TEXT NOT NULL CHECK (author_kind IN ('user','agent')),
      via_chat_id TEXT,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      seq INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ws_documents (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      folder_id TEXT,
      title TEXT NOT NULL,
      markdown TEXT NOT NULL DEFAULT '',
      -- Old databases only: direction now lives in the Markdown (::meta{...}).
      direction TEXT NOT NULL DEFAULT 'ltr',
      rev INTEGER NOT NULL DEFAULT 1,
      updated_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      seq INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ws_roadmaps (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      folder_id TEXT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      position INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      seq INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ws_milestones (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      roadmap_id TEXT,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      due_date TEXT,
      status TEXT NOT NULL DEFAULT 'planned',
      position INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      seq INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ws_brainstorms (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      folder_id TEXT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      position INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      seq INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ws_brainstorm_ideas (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      brainstorm_id TEXT NOT NULL,
      text TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      seq INTEGER NOT NULL
    ) STRICT;

    -- A person's own lens on a board. This is deliberately not a ws_boards
    -- column: filters and hidden columns must never travel with the project.
    CREATE TABLE IF NOT EXISTS ws_board_prefs (
      subject TEXT NOT NULL,
      board_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      rev INTEGER NOT NULL,
      state TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      PRIMARY KEY (subject, board_id)
    ) STRICT;

    -- Account-wide presentation choices that are not project content.
    CREATE TABLE IF NOT EXISTS ws_user_prefs (
      subject TEXT PRIMARY KEY,
      week_start TEXT NOT NULL DEFAULT 'auto'
        CHECK (week_start IN ('auto','sunday','monday')),
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS ws_roadmaps_project ON ws_roadmaps (project_id, position);
    CREATE INDEX IF NOT EXISTS ws_brainstorms_project ON ws_brainstorms (project_id, position);
    CREATE INDEX IF NOT EXISTS ws_brainstorm_ideas_brainstorm ON ws_brainstorm_ideas (brainstorm_id, position);

    CREATE INDEX IF NOT EXISTS ws_milestones_project ON ws_milestones (project_id, due_date);
    CREATE INDEX IF NOT EXISTS ws_members_subject ON ws_members (subject);
    CREATE INDEX IF NOT EXISTS ws_invites_email ON ws_invites (email, status);
    CREATE INDEX IF NOT EXISTS ws_tasks_board ON ws_tasks (board_id, position);
    CREATE INDEX IF NOT EXISTS ws_comments_task ON ws_comments (task_id, created_at);
    CREATE INDEX IF NOT EXISTS ws_board_prefs_project ON ws_board_prefs (project_id, subject);
    CREATE UNIQUE INDEX IF NOT EXISTS ws_invites_pending
      ON ws_invites (project_id, email) WHERE status = 'pending';
  `);
  // A removed member's private lenses are kept for a re-invite, then dropped.
  db.prepare("DELETE FROM ws_board_prefs WHERE deleted_at IS NOT NULL AND deleted_at < ?").run(
    now() - 30 * 24 * 60 * 60 * 1000,
  );
  // A task used to carry one assignee. The column stays for older readers;
  // `assignees` is the list every current client writes and reads.
  const taskColumns = db.prepare("PRAGMA table_info(ws_tasks)").all();
  if (!taskColumns.some((column) => column.name === "assignees")) {
    db.exec("ALTER TABLE ws_tasks ADD COLUMN assignees TEXT NOT NULL DEFAULT '[]'");
  }
  const boardColumns = db.prepare("PRAGMA table_info(ws_boards)").all();
  if (!boardColumns.some((column) => column.name === "view")) {
    db.exec("ALTER TABLE ws_boards ADD COLUMN view TEXT NOT NULL DEFAULT 'table'");
  }
  if (!boardColumns.some((column) => column.name === "views")) {
    db.exec("ALTER TABLE ws_boards ADD COLUMN views TEXT NOT NULL DEFAULT '[]'");
  }
  if (!boardColumns.some((column) => column.name === "default_view")) {
    db.exec("ALTER TABLE ws_boards ADD COLUMN default_view TEXT");
  }
  const documentColumns = db.prepare("PRAGMA table_info(ws_documents)").all();
  if (!documentColumns.some((column) => column.name === "position")) {
    db.exec("ALTER TABLE ws_documents ADD COLUMN position INTEGER NOT NULL DEFAULT 0");
    // Keep legacy documents in creation order; opening or editing is not a
    // navigation preference. This runs only when the column is first added.
    db.exec("UPDATE ws_documents SET position = -created_at");
  }
  if (!documentColumns.some((column) => column.name === "direction")) {
    db.exec("ALTER TABLE ws_documents ADD COLUMN direction TEXT NOT NULL DEFAULT 'ltr'");
  }
  const milestoneColumns = db.prepare("PRAGMA table_info(ws_milestones)").all();
  if (!milestoneColumns.some((column) => column.name === "roadmap_id")) {
    db.exec("ALTER TABLE ws_milestones ADD COLUMN roadmap_id TEXT");
  }
  db.exec("CREATE INDEX IF NOT EXISTS ws_milestones_roadmap ON ws_milestones (roadmap_id, position)");
  db.prepare("INSERT OR IGNORE INTO ws_seq (id, next) VALUES (1, 0)").run();
  // Old shared views did not record their creator. Adopt them to the project
  // owner once; new views always keep the authenticated creator's identity.
  for (const board of db.prepare("SELECT b.id, b.views, p.owner_subject FROM ws_boards b JOIN ws_projects p ON p.id = b.project_id WHERE b.deleted_at IS NULL AND b.views != '[]'").all()) {
    const views = JSON.parse(board.views);
    if (views.some((view) => !view.owner)) {
      update(db, "boards", board.id, { views: JSON.stringify(views.map((view) => ({ ...view, owner: view.owner || board.owner_subject }))) });
    }
  }
  // Milestones used to be project items; adopt the old rows into one roadmap
  // per project so their timeline survives the model change.
  const stranded = db
    .prepare(
      "SELECT DISTINCT project_id FROM ws_milestones WHERE roadmap_id IS NULL AND deleted_at IS NULL",
    )
    .all();
  for (const row of stranded) {
    const id = newId("rm");
    const at = now();
    db.prepare(
      `INSERT INTO ws_roadmaps
        (id, project_id, folder_id, name, description, position, created_at, updated_at, seq)
       VALUES (?, ?, NULL, 'Roadmap', '', 0, ?, ?, ?)`,
    ).run(id, row.project_id, at, at, nextSeq(db));
    db.prepare(
      "UPDATE ws_milestones SET roadmap_id = ? WHERE project_id = ? AND roadmap_id IS NULL",
    ).run(id, row.project_id);
  }
}

export const SCHEMA = "workspace-v1";

function now() {
  return Date.now();
}

function newId(prefix) {
  return `${prefix}_${randomBytes(9).toString("base64url")}`;
}

/** One global counter: clients keep one cursor, not one per entity kind. */
function nextSeq(db) {
  db.prepare("UPDATE ws_seq SET next = next + 1 WHERE id = 1").run();
  return db.prepare("SELECT next FROM ws_seq WHERE id = 1").get().next;
}

function transaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = work();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // A failed rollback must not hide the original error.
    }
    throw error;
  }
}

function badRequest(res, message, code = "invalid_request") {
  return res.status(400).json({
    error: { message, type: "invalid_request_error", code },
  });
}

function forbidden(res, message = "You do not have permission to do that.") {
  return res.status(403).json({
    error: { message, type: "permission_error", code: "forbidden" },
  });
}

function notFound(res, message = "That item no longer exists.") {
  return res.status(404).json({
    error: { message, type: "invalid_request_error", code: "not_found" },
  });
}

function text(value, max) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length <= max ? trimmed : null;
}

/**
 * A Markdown field keeps its whitespace exactly: a trailing space, a final
 * newline and the space after `#` are part of the document. `text()` is for
 * names, titles and addresses; trimming a document is what made a just-typed
 * space disappear and turned an empty heading's `# ` into a bare `#`.
 */
function source(value, max) {
  if (typeof value !== "string") return null;
  return value.length <= max ? value : null;
}

/** The same rule for a field limited in UTF-8 bytes, as a document is. */
function sourceBytes(value, maxBytes) {
  if (typeof value !== "string") return null;
  return Buffer.byteLength(value, "utf8") <= maxBytes ? value : null;
}

function emailKey(value) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) return null;
  return email;
}

function projectName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 80) return null;
  return name;
}

const COLUMN_TYPES = [
  "status",
  "text",
  "longtext",
  "number",
  "checkbox",
  "select",
  "multiselect",
  "person",
  "date",
  "datetime",
  "daterange",
  "progress",
  "url",
  "email",
  "phone",
];
const OPTION_COLORS = ["slate", "green", "blue", "amber", "red", "purple", "teal", "pink"];

/** Columns are a board's schema; tasks store values keyed by column id. */
function parseColumns(raw) {
  if (!Array.isArray(raw) || raw.length > 24) return null;
  const columns = [];
  let statuses = 0;
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return null;
    const name = text(entry.name, 40);
    const type = COLUMN_TYPES.includes(entry.type) ? entry.type : null;
    if (!name || !type) return null;
    if (type === "status") statuses += 1;
    const column = {
      id: typeof entry.id === "string" && /^col_[A-Za-z0-9_-]{1,24}$/.test(entry.id)
        ? entry.id
        : newId("col"),
      name,
      type,
    };
    if (entry.hidden === true) column.hidden = true;
    if (type === "status" || type === "select" || type === "multiselect") {
      const options = Array.isArray(entry.options)
        ? entry.options
            .slice(0, 40)
            .map((option) => {
              const shaped = {
                id:
                  typeof option?.id === "string" && /^opt_[A-Za-z0-9_-]{1,24}$/.test(option.id)
                    ? option.id
                    : newId("opt"),
                label: text(option?.label, 40) ?? "Untitled",
              };
              if (OPTION_COLORS.includes(option?.color)) shaped.color = option.color;
              return shaped;
            })
        : [];
      if (options.length === 0) {
        options.push({ id: newId("opt"), label: "To do" }, { id: newId("opt"), label: "Done" });
      }
      column.options = options;
    }
    columns.push(column);
  }
  if (statuses > 1) return null;
  return columns;
}

/**
 * A view is a saved preset: which columns it shows and which tasks it keeps.
 * Filter rules combine with "and"; the values inside one rule are "any of".
 * Nothing here knows how a rule is evaluated - the window and the agent tools
 * both filter with the same shape, so the server only decides what is valid.
 */
const FILTER_OPS = [
  "is",
  "is_not",
  "contains",
  "not_contains",
  "gt",
  "lt",
  "between",
  "empty",
  "not_empty",
];
const FILTER_VALUE_OPS = new Set([
  "is",
  "is_not",
  "contains",
  "not_contains",
  "gt",
  "lt",
  "between",
]);
const TEXT_FILTER_TYPES = new Set([
  "text",
  "longtext",
  "url",
  "email",
  "phone",
  "title",
]);
const DATE_FILTER_TYPES = new Set(["date", "datetime", "daterange", "timeline"]);
const OPTION_FILTER_TYPES = new Set(["select", "multiselect", "status"]);
const DATE_TOKENS = new Set(["@today", "@this_week", "@last_7_days", "@next_7_days"]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const LAYOUTS = new Set(["table", "board"]);
const SORTS = new Set(["asc", "desc"]);

function filterOpsFor(column) {
  if (column.type === "title") return ["contains", "not_contains"];
  if (TEXT_FILTER_TYPES.has(column.type)) {
    return ["contains", "not_contains", "empty", "not_empty"];
  }
  if (column.type === "checkbox") return ["is"];
  if (DATE_FILTER_TYPES.has(column.type)) {
    return ["is", "gt", "lt", "between", "empty", "not_empty"];
  }
  if (OPTION_FILTER_TYPES.has(column.type) || column.type === "person") {
    return ["is", "is_not", "empty", "not_empty"];
  }
  return ["is", "gt", "lt", "empty", "not_empty"];
}

function dateFilterValueIsValid(value) {
  return ISO_DATE.test(value) || DATE_TOKENS.has(value);
}

function filterValue(value) {
  const entries = Array.isArray(value) ? value : [value];
  if (entries.length === 0 || entries.length > 20) return null;
  const values = [];
  for (const entry of entries) {
    if (typeof entry !== "string") return null;
    const trimmed = entry.trim();
    if (!trimmed || trimmed.length > 200) return null;
    values.push(trimmed);
  }
  return Array.isArray(value) ? values : values[0];
}

function parseFilters(raw, columns) {
  if (!Array.isArray(raw) || raw.length > 30) return null;
  const byId = new Map(columns.map((column) => [column.id, column]));
  const rules = [];
  const seen = new Set();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return null;
    const field = typeof entry.field === "string" ? entry.field : "";
    const column = field === "title" ? { id: "title", type: "title", options: [] } : byId.get(field);
    if (!column) return null;
    const op = FILTER_OPS.includes(entry.op) ? entry.op : null;
    if (!op || !filterOpsFor(column).includes(op)) return null;
    const rule = {
      id:
        typeof entry.id === "string" && /^fl_[A-Za-z0-9_-]{1,24}$/.test(entry.id)
          ? entry.id
          : newId("fl"),
      field,
      op,
    };
    if (seen.has(rule.id)) rule.id = newId("fl");
    seen.add(rule.id);
    if (FILTER_VALUE_OPS.has(op)) {
      const value = filterValue(entry.value);
      if (value === null) return null;
      const values = Array.isArray(value) ? value : [value];
      if (op === "between") {
        if (!DATE_FILTER_TYPES.has(column.type) || values.length > 2) return null;
        if (!values.every(dateFilterValueIsValid)) return null;
      }
      // An option filter names the board's own options, so a typo is a refusal
      // rather than a filter that can never match.
      if ((op === "is" || op === "is_not") && OPTION_FILTER_TYPES.has(column.type)) {
        const allowed = new Set((column.options ?? []).map((option) => option.id));
        if (!values.every((optionId) => allowed.has(optionId))) return null;
      }
      if (column.type === "checkbox" && !values.every((value) => value === "true" || value === "false")) {
        return null;
      }
      if (TEXT_FILTER_TYPES.has(column.type) && Array.isArray(value)) return null;
      if (DATE_FILTER_TYPES.has(column.type) && op !== "between" && !values.every(dateFilterValueIsValid)) {
        return null;
      }
      rule.value = value;
    }
    rules.push(rule);
  }
  return rules;
}

function parseViewExtras(entry, view, columns) {
  const columnIds = new Set(columns.map((column) => column.id));
  if (entry.columnOrder !== undefined) {
    if (!Array.isArray(entry.columnOrder)) return false;
    view.columnOrder = [...new Set(entry.columnOrder.filter((id) => columnIds.has(id)))];
  }
  if (entry.hiddenColumns !== undefined) {
    if (!Array.isArray(entry.hiddenColumns)) return false;
    view.hiddenColumns = [...new Set(entry.hiddenColumns.filter((id) => columnIds.has(id)))];
  }
  if (entry.sort !== undefined) {
    if (entry.sort === null) {
      view.sort = null;
    } else {
      const field = typeof entry.sort?.field === "string" ? entry.sort.field : "";
      const direction = typeof entry.sort?.direction === "string" ? entry.sort.direction : "";
      if ((field !== "title" && !columnIds.has(field)) || !SORTS.has(direction)) return false;
      view.sort = { field, direction };
    }
  }
  if (entry.groupBy !== undefined) {
    if (entry.groupBy === null) {
      view.groupBy = null;
    } else {
      const column = columns.find((candidate) => candidate.id === entry.groupBy);
      if (!column || (column.type !== "status" && column.type !== "select")) return false;
      view.groupBy = column.id;
    }
  }
  if (entry.layout !== undefined) {
    if (!LAYOUTS.has(entry.layout)) return false;
    view.layout = entry.layout;
  }
  return true;
}

function parseViews(raw, columns, idPrefix = "vw", max = 40) {
  if (!Array.isArray(raw) || raw.length > max) return null;
  const views = [];
  const ids = new Set();
  const idPattern = /^(?:pv|vw)_[A-Za-z0-9_-]{1,32}$/;
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return null;
    const name = text(entry.name, 40);
    if (!name) return null;
    const view = {
      id: typeof entry.id === "string" && idPattern.test(entry.id) ? entry.id : newId(idPrefix),
      name,
      filters: [],
      hiddenColumns: [],
    };
    if (ids.has(view.id)) view.id = newId(idPrefix);
    ids.add(view.id);
    if (entry.filters !== undefined) {
      const filters = parseFilters(entry.filters, columns);
      if (!filters) return null;
      view.filters = filters;
    }
    if (!parseViewExtras(entry, view, columns)) return null;
    views.push(view);
  }
  return views;
}

function pruneFilterValues(rule, columns) {
  if (rule.field === "title") return rule;
  const column = columns.find((candidate) => candidate.id === rule.field);
  if (!column || !filterOpsFor(column).includes(rule.op)) return null;
  if (!FILTER_VALUE_OPS.has(rule.op)) return rule;
  const values = Array.isArray(rule.value) ? rule.value : rule.value === undefined ? [] : [rule.value];
  let next = values;
  if ((rule.op === "is" || rule.op === "is_not") && OPTION_FILTER_TYPES.has(column.type)) {
    const allowed = new Set((column.options ?? []).map((option) => option.id));
    next = values.filter((value) => allowed.has(value));
  }
  if (column.type === "checkbox") {
    next = values.filter((value) => value === "true" || value === "false");
  }
  if (DATE_FILTER_TYPES.has(column.type) && rule.op !== "between") {
    next = values.filter(dateFilterValueIsValid);
  }
  if (next.length === 0) return null;
  return { ...rule, value: Array.isArray(rule.value) ? next : next[0] };
}

/** A column that was removed must not leave a filter pointing at nothing. */
function pruneViews(views, columns) {
  const columnIds = new Set(columns.map((column) => column.id));
  return views.map((view) => {
    const filters = (view.filters ?? [])
      .map((rule) => pruneFilterValues(rule, columns))
      .filter(Boolean);
    const hiddenColumns = (view.hiddenColumns ?? []).filter((id) => columnIds.has(id));
    const columnOrder = (view.columnOrder ?? []).filter((id) => columnIds.has(id));
    const sort =
      view.sort && (view.sort.field === "title" || columnIds.has(view.sort.field))
        ? view.sort
        : null;
    const group = columns.find((column) => column.id === view.groupBy);
    const groupBy =
      group && (group.type === "status" || group.type === "select") ? group.id : null;
    const next = {
      ...view,
      filters,
      hiddenColumns,
      ...(view.columnOrder !== undefined ? { columnOrder } : {}),
      ...(view.sort !== undefined ? { sort } : {}),
      ...(view.groupBy !== undefined ? { groupBy } : {}),
    };
    return JSON.stringify(next) === JSON.stringify(view) ? view : next;
  });
}

function parseDefaultView(value, views) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !views.some((view) => view.id === value)) return null;
  return value;
}

function sanitizeRules(raw, columns) {
  if (!Array.isArray(raw)) return [];
  const rules = [];
  const seen = new Set();
  for (const entry of raw.slice(0, 30)) {
    const parsed = parseFilters([entry], columns);
    if (!parsed || parsed.length === 0) continue;
    const rule = parsed[0];
    if (seen.has(rule.id)) rule.id = newId("fl");
    seen.add(rule.id);
    rules.push(rule);
  }
  return rules;
}

function normalizeViewExtras(raw, columns) {
  const out = {};
  const holder = {};
  if (!parseViewExtras(raw ?? {}, holder, columns)) return out;
  for (const key of ["columnOrder", "hiddenColumns", "sort", "groupBy", "layout"]) {
    if (holder[key] !== undefined) out[key] = holder[key];
  }
  return out;
}

function normalizeWorking(raw, columns) {
  const source = raw && typeof raw === "object" ? raw : {};
  const extras = normalizeViewExtras(source, columns);
  return {
    filters: sanitizeRules(source.filters, columns),
    hiddenColumns: extras.hiddenColumns ?? [],
    columnOrder: extras.columnOrder ?? [],
    sort: extras.sort ?? null,
    groupBy: extras.groupBy ?? null,
    layout: extras.layout ?? "table",
  };
}

function normalizePersonalViews(raw, columns) {
  if (!Array.isArray(raw)) return [];
  const views = [];
  const ids = new Set();
  for (const entry of raw.slice(0, 40)) {
    if (!entry || typeof entry !== "object") continue;
    const name = text(entry.name, 40);
    if (!name) continue;
    const id =
      typeof entry.id === "string" && /^(?:pv|vw)_[A-Za-z0-9_-]{1,32}$/.test(entry.id)
        ? entry.id
        : newId("pv");
    if (ids.has(id)) continue;
    ids.add(id);
    const extras = normalizeViewExtras(entry, columns);
    views.push({
      id,
      name,
      filters: sanitizeRules(entry.filters, columns),
      hiddenColumns: extras.hiddenColumns ?? [],
      columnOrder: extras.columnOrder ?? [],
      sort: extras.sort ?? null,
      groupBy: extras.groupBy ?? null,
      layout: extras.layout ?? "table",
    });
  }
  return views;
}

function normalizePersonalState(raw, columns, sharedViews) {
  const source = raw && typeof raw === "object" ? raw : {};
  const views = normalizePersonalViews(source.views, columns);
  const sharedIds = new Set((sharedViews ?? []).map((view) => view.id));
  const requestedActive =
    source.active && typeof source.active.viewId === "string" ? source.active.viewId : null;
  const personalIds = new Set(views.map((view) => view.id));
  const activeViewId =
    requestedActive && (personalIds.has(requestedActive) || sharedIds.has(requestedActive))
      ? requestedActive
      : null;
  return {
    active: { viewId: activeViewId },
    working: normalizeWorking(source.working, columns),
    views,
    ...(source.allTasks ? { allTasks: normalizeWorking(source.allTasks, columns) } : {}),
  };
}

function assignViewOwners(views, previous, subject) {
  const owners = new Map(previous.map((view) => [view.id, view.owner]));
  return views.map((view) => ({ ...view, owner: owners.get(view.id) || subject }));
}

function readBoardPrefs(db, boardId, subject) {
  const row = db.prepare("SELECT rev, state FROM ws_board_prefs WHERE subject = ? AND board_id = ? AND deleted_at IS NULL").get(subject, boardId);
  let state = null;
  try { state = row ? JSON.parse(row.state) : null; } catch { /* Treat invalid legacy JSON as an empty state. */ }
  return { state, rev: row?.rev ?? 0 };
}

function privateViewOwners(db, boardId) {
  const owners = new Map();
  for (const row of db.prepare("SELECT subject, state FROM ws_board_prefs WHERE board_id = ? AND deleted_at IS NULL").all(boardId)) {
    try { for (const view of JSON.parse(row.state).views || []) owners.set(view.id, row.subject); } catch { /* Invalid legacy state has no views. */ }
  }
  return owners;
}

function writeBoardPrefs(db, board, subject, state, rev) {
  db.prepare(`INSERT INTO ws_board_prefs (subject, board_id, project_id, rev, state, updated_at, deleted_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL) ON CONFLICT(subject, board_id) DO UPDATE SET
    project_id = excluded.project_id, rev = excluded.rev, state = excluded.state, updated_at = excluded.updated_at, deleted_at = NULL`)
    .run(subject, board.id, board.project_id, rev, JSON.stringify(state), now());
}

function ownedViewState(raw, columns, sharedViews, subject) {
  const state = normalizePersonalState(raw, columns, sharedViews);
  state.views = state.views.filter((view) => !sharedViews.some((shared) => shared.id === view.id))
    .map((view) => ({ ...view, owner: subject }));
  // The working lens can intentionally differ from the saved definition.
  // Visibility changes preserve that draft; Save/Reset remain explicit.
  if (raw?.active?.viewId && !state.active.viewId) state.working = state.allTasks ?? normalizeWorking({}, columns);
  return state;
}

function parseWeekStart(value) {
  return value === "auto" || value === "sunday" || value === "monday" ? value : null;
}

export function createWorkspaceRouter({ db, env = {} }) {
  migrate(db);
  // Tasks written before an invitation was accepted may still point at the
  // address it was sent to; adopt them once, on the way up.
  adoptAssignees(db);
  // Documents and descriptions written before the dialect existed carry inline
  // HTML from the old toolbar; rewrite exactly that, every boot, idempotently.
  adoptMarkdownDirectives(db);
  const router = Router();
  // Documents are up to 512 KB of Markdown; everything else is much smaller.
  // A picture's bytes are not JSON, so the upload route reads them raw.
  router.use(json({ limit: "1mb" }));
  const pictures = createPictures({ db, env });
  const limit = { ...LIMITS, ...(env.WORKSPACE_LIMITS ?? {}) };

  const member = (projectId, subject) =>
    db
      .prepare(
        "SELECT role FROM ws_members WHERE project_id = ? AND subject = ? AND deleted_at IS NULL",
      )
      .get(projectId, subject) ?? null;

  const project = (projectId) =>
    db
      .prepare("SELECT * FROM ws_projects WHERE id = ? AND deleted_at IS NULL")
      .get(projectId) ?? null;

  // Every id Hook hands out already says what it is, but a stale caller can
  // still ask the wrong route (a preview uses the route its kind names). Name
  // that kind instead of claiming the item is gone.
  const ENTITY_KINDS = [
    ["ws_tasks", "task"],
    ["ws_documents", "document"],
    ["ws_boards", "board"],
    ["ws_brainstorms", "brainstorm"],
    ["ws_brainstorm_ideas", "idea"],
    ["ws_roadmaps", "roadmap"],
    ["ws_milestones", "milestone"],
    ["ws_folders", "folder"],
  ];
  const KIND_OF_TABLE = Object.fromEntries(ENTITY_KINDS.map(([table, kind]) => [table, kind]));

  function wrongKind(req, res, expectedTable, id) {
    for (const [table, kind] of ENTITY_KINDS) {
      if (table === expectedTable) continue;
      const row = db
        .prepare(`SELECT project_id, deleted_at FROM ${table} WHERE id = ?`)
        .get(id);
      if (!row || row.deleted_at) continue;
      const result = requireApiUser(db, req, res);
      if (!result) return;
      if (!member(row.project_id, result.google_subject)) {
        notFound(res);
        return;
      }
      const expected = KIND_OF_TABLE[expectedTable] ?? "item";
      res.status(409).json({
        error: {
          message: `That item is a ${kind}, not a ${expected}.`,
          type: "invalid_request_error",
          code: "wrong_kind",
        },
      });
      return;
    }
    notFound(res);
  }

  /** Resolve the signed-in account and their role in a project. */
  function actor(req, res, projectId, action) {
    const result = requireApiUser(db, req, res);
    if (!result) return null;
    const subject = result.google_subject;
    const row = member(projectId, subject);
    if (!row) {
      forbidden(res, "You are not a member of this project.");
      return null;
    }
    if (action && !can(row.role, action)) {
      forbidden(res);
      return null;
    }
    return { subject, role: row.role, row };
  }

  function projectIdOf(req, res, table, id) {
    const row = db
      .prepare(`SELECT project_id, deleted_at FROM ${table} WHERE id = ?`)
      .get(id);
    if (!row) {
      wrongKind(req, res, table, id);
      return null;
    }
    if (row.deleted_at) {
      notFound(res);
      return null;
    }
    return row.project_id;
  }

  // ── Projects ──────────────────────────────────────────────────────────────

  router.get("/projects", (req, res) => {
    const result = requireApiUser(db, req, res);
    if (!result) return;
    const subject = result.google_subject;
    const projects = db
      .prepare(
        `SELECT p.*, m.role
         FROM ws_projects p
         JOIN ws_members m ON m.project_id = p.id AND m.subject = ? AND m.deleted_at IS NULL
         WHERE p.deleted_at IS NULL
         ORDER BY p.updated_at DESC`,
      )
      .all(subject)
      .map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description,
        // The account subject of the owner, plus whether that is the caller:
        // clients show "you" without knowing their own subject.
        owner: row.owner_subject,
        mine: row.owner_subject === subject,
        role: row.role,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        seq: row.seq,
      }));
    res.json({ projects });
  });

  router.post("/projects", (req, res) => {
    const result = requireApiUser(db, req, res);
    if (!result) return;
    const subject = result.google_subject;
    const name = projectName(req.body?.name);
    if (!name) return badRequest(res, "Give the project a name (80 characters at most).");
    const description = source(req.body?.description ?? "", 2000);
    if (description === null) return badRequest(res, "That description is too long.");

    const owned = db
      .prepare(
        "SELECT COUNT(*) AS total FROM ws_projects WHERE owner_subject = ? AND deleted_at IS NULL",
      )
      .get(subject).total;
    if (owned >= limit.projectsPerAccount) {
      return badRequest(res, "You have reached the project limit.", "project_quota");
    }

    const at = now();
    const id = newId("wp");
    const seq = transaction(db, () => {
      const seq = nextSeq(db);
      db.prepare(
        `INSERT INTO ws_projects (id, owner_subject, name, description, created_at, updated_at, seq)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, subject, name, description, at, at, seq);
      const memberSeq = nextSeq(db);
      db.prepare(
        `INSERT INTO ws_members (project_id, subject, role, joined_at, seq)
         VALUES (?, ?, 'owner', ?, ?)`,
      ).run(id, subject, at, memberSeq);
      return seq;
    });
    res.status(201).json({
      project: { id, name, description, owner: true, role: "owner", createdAt: at, updatedAt: at, seq },
    });
  });

  router.patch("/projects/:id", (req, res) => {
    const id = req.params.id;
    const who = actor(req, res, id, "write");
    if (!who) return;
    const current = project(id);
    if (!current) return notFound(res);
    const name = req.body?.name === undefined ? current.name : projectName(req.body.name);
    if (!name) return badRequest(res, "Give the project a name (80 characters at most).");
    const description =
      req.body?.description === undefined
        ? current.description
        : source(req.body.description, 2000);
    if (description === null) return badRequest(res, "That description is too long.");

    const at = now();
    const seq = nextSeq(db);
    db.prepare(
      "UPDATE ws_projects SET name = ?, description = ?, updated_at = ?, seq = ? WHERE id = ?",
    ).run(name, description, at, seq, id);
    res.json({ project: { ...shapeProject({ ...current, name, description, updated_at: at, seq }), role: who.role } });
  });

  router.delete("/projects/:id", (req, res) => {
    const id = req.params.id;
    const who = actor(req, res, id, "deleteProject");
    if (!who) return;
    const at = now();
    const seq = nextSeq(db);
    db.prepare("UPDATE ws_projects SET deleted_at = ?, updated_at = ?, seq = ? WHERE id = ?").run(
      at,
      at,
      seq,
      id,
    );
    // Personal lenses are not project content, but they have no meaning once
    // the project is gone.
    db.prepare("UPDATE ws_board_prefs SET deleted_at = ? WHERE project_id = ?").run(at, id);
    res.json({ ok: true });
  });

  /** Ownership moves to an accepted manager, and the old owner becomes one. */
  router.post("/projects/:id/owner", (req, res) => {
    const id = req.params.id;
    const who = actor(req, res, id, "transfer");
    if (!who) return;
    const target = typeof req.body?.subject === "string" ? req.body.subject : "";
    if (!target || target === who.subject) {
      return badRequest(res, "Choose another member to own the project.");
    }
    const targetRow = member(id, target);
    if (!targetRow || targetRow.role !== "manager") {
      return badRequest(
        res,
        "Ownership can only go to someone who accepted the invitation and is a manager.",
        "not_a_manager",
      );
    }
    const at = now();
    transaction(db, () => {
      const transferSeq = nextSeq(db);
      db.prepare("UPDATE ws_projects SET owner_subject = ?, updated_at = ?, seq = ? WHERE id = ?").run(
        target,
        at,
        transferSeq,
        id,
      );
      const oldSeq = nextSeq(db);
      db.prepare("UPDATE ws_members SET role = 'manager', seq = ? WHERE project_id = ? AND subject = ?").run(
        oldSeq,
        id,
        who.subject,
      );
      const newSeq = nextSeq(db);
      db.prepare("UPDATE ws_members SET role = 'owner', seq = ? WHERE project_id = ? AND subject = ?").run(
        newSeq,
        id,
        target,
      );
    });
    res.json({ ok: true, owner: target });
  });

  // ── Members and invites ───────────────────────────────────────────────────

  // Account-wide presentation choices. These are not project content, so they
  // live outside a project and travel with the account.
  router.get("/me/prefs", (req, res) => {
    const result = requireApiUser(db, req, res);
    if (!result) return;
    const row = db.prepare("SELECT week_start FROM ws_user_prefs WHERE subject = ?").get(
      result.google_subject,
    );
    res.json({ weekStart: row?.week_start ?? "auto" });
  });

  router.patch("/me/prefs", (req, res) => {
    const result = requireApiUser(db, req, res);
    if (!result) return;
    const weekStart = parseWeekStart(req.body?.weekStart);
    if (!weekStart) return badRequest(res, "Choose auto, sunday or monday.");
    db.prepare(
      `INSERT INTO ws_user_prefs (subject, week_start, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(subject) DO UPDATE SET week_start = excluded.week_start, updated_at = excluded.updated_at`,
    ).run(result.google_subject, weekStart, now());
    res.json({ weekStart });
  });

  router.get("/projects/:id/members", (req, res) => {
    const id = req.params.id;
    const who = actor(req, res, id, "read");
    if (!who) return;
    res.json({
      members: listMembers(db, id),
      // Someone invited has no account on this project yet, so the address is
      // the only handle on them — and how a task reaches them. The list is for
      // the people who can invite, like the invitations endpoint itself.
      pending: can(who.role, "invite") ? listPendingInvites(db, id) : [],
    });
  });

  router.patch("/projects/:id/members/:subject", (req, res) => {
    const id = req.params.id;
    const who = actor(req, res, id, "manageMembers");
    if (!who) return;
    const target = req.params.subject;
    const role = req.body?.role;
    const targetRow = member(id, target);
    if (!targetRow) return notFound(res, "That person is not a member of this project.");
    if (targetRow.role === "owner") return badRequest(res, "Transfer ownership instead of changing the owner's role.");
    if (!grantable(who.role, role)) return forbidden(res, "You cannot grant that role.");
    if (targetRow.role === "manager" && who.role !== "owner") {
      return forbidden(res, "Only the owner can change a manager's role.");
    }
    const seq = nextSeq(db);
    db.prepare("UPDATE ws_members SET role = ?, seq = ? WHERE project_id = ? AND subject = ?").run(
      role,
      seq,
      id,
      target,
    );
    res.json({ member: { subject: target, role } });
  });

  router.delete("/projects/:id/members/:subject", (req, res) => {
    const id = req.params.id;
    const who = actor(req, res, id, "manageMembers");
    if (!who) return;
    const target = req.params.subject;
    const targetRow = member(id, target);
    if (!targetRow) return notFound(res, "That person is not a member of this project.");
    if (targetRow.role === "owner") {
      return badRequest(res, "The owner cannot be removed. Transfer ownership first.");
    }
    if (targetRow.role === "manager" && who.role !== "owner") {
      return forbidden(res, "Only the owner can remove a manager.");
    }
    // A tombstone, not a DELETE: the changes feed has to tell every device.
    const at = now();
    const seq = nextSeq(db);
    db.prepare(
      "UPDATE ws_members SET deleted_at = ?, seq = ? WHERE project_id = ? AND subject = ?",
    ).run(at, seq, id, target);
    // Personal lenses follow the membership. They are kept for a re-invite,
    // but they are not readable while the person is out of the project.
    db.prepare(
      "UPDATE ws_board_prefs SET deleted_at = ? WHERE subject = ? AND project_id = ? AND deleted_at IS NULL",
    ).run(at, target, id);
    res.json({ ok: true });
  });

  router.get("/projects/:id/invites", (req, res) => {
    const id = req.params.id;
    const who = actor(req, res, id, "manageMembers");
    if (!who) return;
    res.json({ invites: listPendingInvites(db, id) });
  });

  router.post("/projects/:id/invites", (req, res) => {
    const id = req.params.id;
    const who = actor(req, res, id, "invite");
    if (!who) return;
    const email = emailKey(req.body?.email);
    if (!email) return badRequest(res, "Enter a valid email address.");
    const role = req.body?.role ?? "editor";
    if (!grantable(who.role, role)) {
      return forbidden(
        res,
        who.role === "manager"
          ? "Managers can invite viewers and editors. Ask the owner for another manager."
          : "You cannot invite with that role.",
      );
    }
    const total = db
      .prepare("SELECT COUNT(*) AS total FROM ws_members WHERE project_id = ?")
      .get(id).total;
    if (total >= limit.membersPerProject) {
      return badRequest(res, "This project has reached its member limit.", "member_quota");
    }
    const existing = db
      .prepare(
        "SELECT * FROM ws_invites WHERE project_id = ? AND email = ? AND status = 'pending'",
      )
      .get(id, email);
    if (existing) {
      // Re-inviting someone pending is a role change, not a duplicate.
      if (!grantable(who.role, role)) return forbidden(res);
      const seq = nextSeq(db);
      db.prepare("UPDATE ws_invites SET role = ?, invited_by = ?, seq = ? WHERE id = ?").run(
        role,
        who.subject,
        seq,
        existing.id,
      );
      return res.json({ invite: shapeInvite({ ...existing, role, seq }) });
    }
    const invite = {
      id: newId("iv"),
      project_id: id,
      email,
      role,
      invited_by: who.subject,
      status: "pending",
      created_at: now(),
      responded_at: null,
    };
    invite.seq = nextSeq(db);
    db.prepare(
      `INSERT INTO ws_invites
         (id, project_id, email, role, invited_by, status, created_at, responded_at, seq)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, ?)`,
    ).run(invite.id, id, email, role, who.subject, invite.created_at, invite.seq);
    res.status(201).json({ invite: shapeInvite(invite) });
  });

  router.delete("/invites/:id", (req, res) => {
    const invite = db.prepare("SELECT * FROM ws_invites WHERE id = ?").get(req.params.id);
    if (!invite) return notFound(res);
    const who = actor(req, res, invite.project_id, "invite");
    if (!who) return;
    if (invite.status !== "pending") return badRequest(res, "That invitation is already answered.");
    const seq = nextSeq(db);
    db.prepare("UPDATE ws_invites SET status = 'revoked', responded_at = ?, seq = ? WHERE id = ?").run(
      now(),
      seq,
      invite.id,
    );
    res.json({ ok: true });
  });

  /** Invitations waiting for me: the inbox Workspace shows, and the agent can read. */
  router.get("/invites", (req, res) => {
    const result = requireApiUser(db, req, res);
    if (!result) return;
    const email = emailKey(result.email);
    const invites = email
      ? db
          .prepare(
            `SELECT i.*, p.name AS project_name, p.owner_subject,
                    sender.name AS inviter_name, sender.email AS inviter_email
             FROM ws_invites i
             JOIN ws_projects p ON p.id = i.project_id AND p.deleted_at IS NULL
             LEFT JOIN waitlist_signups sender ON sender.google_subject = i.invited_by
             WHERE i.email = ? AND i.status = 'pending'
             ORDER BY i.created_at DESC`,
          )
          .all(email)
          .map((row) => ({
            ...shapeInvite(row), projectName: row.project_name,
            inviterName: row.inviter_name ?? null, inviterEmail: row.inviter_email ?? null,
          }))
      : [];
    res.json({ invites });
  });

  router.post("/invites/:id/accept", (req, res) => acceptInvite(req, res, "accepted"));
  router.post("/invites/:id/decline", (req, res) => acceptInvite(req, res, "declined"));

  function acceptInvite(req, res, status) {
    const result = requireApiUser(db, req, res);
    if (!result) return;
    const subject = result.google_subject;
    const invite = db.prepare("SELECT * FROM ws_invites WHERE id = ?").get(req.params.id);
    if (!invite) return notFound(res);
    const mine = emailKey(result.email);
    if (!mine || invite.email !== mine) {
      return forbidden(res, "That invitation is for a different email address.");
    }
    if (invite.status !== "pending") return badRequest(res, "That invitation is already answered.");

    const at = now();
    transaction(db, () => {
      const inviteSeq = nextSeq(db);
      db.prepare("UPDATE ws_invites SET status = ?, responded_at = ?, seq = ? WHERE id = ?").run(
        status,
        at,
        inviteSeq,
        invite.id,
      );
      if (status === "accepted") {
        const seq = nextSeq(db);
        db.prepare(
          `INSERT INTO ws_members (project_id, subject, role, joined_at, seq)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(project_id, subject)
           DO UPDATE SET role = excluded.role, deleted_at = NULL, seq = excluded.seq`,
        ).run(invite.project_id, subject, invite.role, at, seq);
        // A re-invite restores the personal lenses that were kept when the
        // membership was removed.
        db.prepare(
          "UPDATE ws_board_prefs SET deleted_at = NULL WHERE subject = ? AND project_id = ? AND deleted_at IS NOT NULL",
        ).run(subject, invite.project_id);
        // Work handed to the address while the invitation was pending belongs
        // to the account now: until this moment the email was one of the
        // assignees. Each row gets its own seq so every device adopts it from
        // the feed.
        const assigned = db
          .prepare(
            `SELECT id, assignee, assignees FROM ws_tasks
              WHERE project_id = ? AND deleted_at IS NULL`,
          )
          .all(invite.project_id);
        for (const task of assigned) {
          const before = taskAssignees(task);
          if (!before.some((value) => emailKey(value) === invite.email)) continue;
          const after = resolveAssignees(
            db,
            invite.project_id,
            before.map((value) => (emailKey(value) === invite.email ? subject : value)),
          );
          db.prepare(
            "UPDATE ws_tasks SET assignee = ?, assignees = ?, updated_at = ?, seq = ? WHERE id = ?",
          ).run(after[0] ?? null, JSON.stringify(after), at, nextSeq(db), task.id);
        }
      }
    });
    res.json({ ok: true, status });
  }

  // ── Folders ───────────────────────────────────────────────────────────────

  // One operation moves an item and orders mixed siblings atomically. The
  // browser sends an anchor, never a partial batch of independent row writes.
  router.patch("/projects/:id/tree", (req, res) => {
    const projectId = req.params.id;
    if (!actor(req, res, projectId, "write")) return;
    const { kind, id, parentId, beforeId = null } = req.body ?? {};
    if (!Object.hasOwn(TREE_TYPES, kind) || typeof id !== "string" ||
        (parentId !== null && (typeof parentId !== "string" || !parentId)) ||
        (beforeId !== null && typeof beforeId !== "string")) {
      return badRequest(res, "Choose an item and a destination in this project.");
    }
    const spec = TREE_TYPES[kind];
    const item = db.prepare(`SELECT * FROM ws_${spec.table} WHERE id = ? AND project_id = ? AND deleted_at IS NULL`).get(id, projectId);
    if (!item) return notFound(res);
    if (parentId !== null) {
      let ancestor = parentId;
      const visited = new Set();
      while (ancestor) {
        if (visited.has(ancestor) || (kind === "folder" && ancestor === id)) {
          return badRequest(res, "A folder cannot be moved into itself or its descendants.");
        }
        visited.add(ancestor);
        const folder = db.prepare("SELECT * FROM ws_folders WHERE id = ? AND project_id = ? AND deleted_at IS NULL").get(ancestor, projectId);
        if (!folder) return badRequest(res, "That destination folder does not exist in this project.");
        ancestor = folder.parent_id;
      }
    }
    const original = treeSiblings(db, projectId, parentId);
    const siblings = original.filter((entry) => entry.id !== id);
    const index = beforeId === null ? siblings.length : siblings.findIndex((entry) => entry.id === beforeId);
    if (index < 0) return badRequest(res, "The destination changed. Try moving the item again.");
    siblings.splice(index, 0, { ...item, kind });
    if (item[spec.parent] === parentId && siblings.every((entry, index) => entry.id === original[index]?.id)) {
      return res.json({ changes: [] });
    }
    const changes = transaction(db, () => siblings.flatMap((entry, position) => {
      const target = TREE_TYPES[entry.kind];
      const fields = {};
      if (entry.position !== position) fields.position = position;
      if (entry.id === id && entry[target.parent] !== parentId) fields[target.parent] = parentId;
      if (!Object.keys(fields).length) return [];
      const saved = update(db, target.table, entry.id, fields);
      return [shapeChange({ ...saved, markdown: undefined, kind: entry.kind })];
    }));
    res.json({ changes });
  });

  router.get("/projects/:id/folders", (req, res) => {
    const id = req.params.id;
    if (!actor(req, res, id, "read")) return;
    res.json({ folders: list(db, "folders", id) });
  });

  router.post("/projects/:id/folders", (req, res) => {
    const id = req.params.id;
    if (!actor(req, res, id, "write")) return;
    const name = text(req.body?.name, 80);
    if (!name) return badRequest(res, "Give the folder a name (80 characters at most).");
    const parent = req.body?.parentId ?? null;
    if (parent && !db.prepare("SELECT id FROM ws_folders WHERE id = ? AND project_id = ? AND deleted_at IS NULL").get(parent, id)) {
      return badRequest(res, "That parent folder does not exist.");
    }
    const row = insert(db, "folders", {
      project_id: id,
      parent_id: parent,
      name,
      ...(Number.isSafeInteger(req.body?.position) ? { position: req.body.position } : {}),
    });
    res.status(201).json({ folder: shapeFolder(row) });
  });

  router.patch("/folders/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_folders", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "write")) return;
    const fields = {};
    if (req.body?.name !== undefined) {
      const name = text(req.body.name, 80);
      if (!name) return badRequest(res, "Give the folder a name (80 characters at most).");
      fields.name = name;
    }
    if (req.body?.parentId !== undefined) {
      if (req.body.parentId && req.body.parentId === req.params.id) {
        return badRequest(res, "A folder cannot contain itself.");
      }
      fields.parent_id = req.body.parentId ?? null;
    }
    if (Number.isSafeInteger(req.body?.position)) fields.position = req.body.position;
    res.json({ folder: shapeFolder(update(db, "folders", req.params.id, fields)) });
  });

  router.delete("/folders/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_folders", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "write")) return;
    // A folder is a container: deleting it deletes what it holds. Subfolders
    // come too, with the boards inside them, their tasks and comments, and the
    // documents. Every row is tombstoned separately so the feed pages safely.
    const tree = db
      .prepare("SELECT id, parent_id FROM ws_folders WHERE project_id = ? AND deleted_at IS NULL")
      .all(projectId);
    const folders = new Set([req.params.id]);
    for (const folder of folders) {
      for (const row of tree) if (row.parent_id === folder) folders.add(row.id);
    }
    const ids = [...folders];
    const marks = ids.map(() => "?").join(",");
    transaction(db, () => {
      const boardIds = tombstone(db, "ws_boards", `folder_id IN (${marks})`, ids);
      if (boardIds.length > 0) {
        const boardMarks = boardIds.map(() => "?").join(",");
        const taskIds = tombstone(db, "ws_tasks", `board_id IN (${boardMarks})`, boardIds);
        if (taskIds.length > 0) {
          tombstone(
            db,
            "ws_comments",
            `task_id IN (${taskIds.map(() => "?").join(",")})`,
            taskIds,
          );
        }
      }
      tombstone(db, "ws_documents", `folder_id IN (${marks})`, ids);
      const roadmapIds = tombstone(db, "ws_roadmaps", `folder_id IN (${marks})`, ids);
      if (roadmapIds.length > 0) {
        tombstone(
          db,
          "ws_milestones",
          `roadmap_id IN (${roadmapIds.map(() => "?").join(",")})`,
          roadmapIds,
        );
      }
      const brainstormIds = tombstone(db, "ws_brainstorms", `folder_id IN (${marks})`, ids);
      if (brainstormIds.length > 0) {
        tombstone(
          db,
          "ws_brainstorm_ideas",
          `brainstorm_id IN (${brainstormIds.map(() => "?").join(",")})`,
          brainstormIds,
        );
      }
      tombstone(db, "ws_folders", `id IN (${marks})`, ids);
    });
    res.json({ ok: true });
  });

  // ── Boards ────────────────────────────────────────────────────────────────

  router.get("/projects/:id/boards", (req, res) => {
    const id = req.params.id;
    if (!actor(req, res, id, "read")) return;
    res.json({ boards: list(db, "boards", id).map(shapeBoard) });
  });

  router.get("/boards/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_boards", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "read")) return;
    const row = db.prepare("SELECT * FROM ws_boards WHERE id = ?").get(req.params.id);
    res.json({ board: shapeBoard(row) });
  });

  // A personal lens on a board. This route is the only one that may write
  // filters, sort, group, hidden columns or a personal view; `/boards/:id`
  // remains the shared board itself.
  router.get("/boards/:id/prefs", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_boards", req.params.id);
    if (!projectId) return;
    const who = actor(req, res, projectId, "read");
    if (!who) return;
    const board = db.prepare("SELECT * FROM ws_boards WHERE id = ?").get(req.params.id);
    const columns = JSON.parse(board.columns);
    const shared = JSON.parse(board.views || "[]");
    const saved = readBoardPrefs(db, board.id, who.subject);
    if (req.query.views === "2") {
      return res.json({ state: saved.state ? ownedViewState(saved.state, columns, shared, who.subject) : null,
        rev: saved.rev, viewer: who.subject, viewActions: true, board: shapeBoard(board) });
    }
    res.json({ state: saved.state ? normalizePersonalState(saved.state, columns, shared) : null, rev: saved.rev });
  });

  router.patch("/boards/:id/prefs", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_boards", req.params.id);
    if (!projectId) return;
    const who = actor(req, res, projectId, "read");
    if (!who) return;
    if (!req.body?.state || typeof req.body.state !== "object") return badRequest(res, "Send the board state.");
    const board = db.prepare("SELECT * FROM ws_boards WHERE id = ?").get(req.params.id);
    const columns = JSON.parse(board.columns);
    let shared = JSON.parse(board.views || "[]");
    const current = readBoardPrefs(db, board.id, who.subject);
    if (!Number.isSafeInteger(req.body.rev) || req.body.rev < 0) return badRequest(res, "Send the revision you edited.");
    if (current.rev !== req.body.rev) return res.status(409).json({ error: {
      message: "This board view changed on another device. Reload before saving.", type: "conflict_error", code: "stale_prefs",
    }, rev: current.rev });
    const edits = req.body.state.viewChanges;
    if (edits !== undefined && (!Array.isArray(edits) || edits.length > 40)) return badRequest(res, "Those view changes are not valid.");
    if (edits?.length && !can(who.role, "write")) return forbidden(res, "Only editors can change a shared view.");
    for (const edit of edits || []) {
      const index = shared.findIndex((view) => view.id === edit.id);
      if (index < 0) return notFound(res, "That shared view is no longer available.");
      // This outbox changes settings only: names, identities and ownership are
      // never replaced by a stale autosave of another person's settings.
      const settings = Object.fromEntries(["filters", "hiddenColumns", "columnOrder", "sort", "groupBy", "layout"]
        .filter((key) => edit[key] !== undefined).map((key) => [key, edit[key]]));
      const parsed = parseViews([{ ...shared[index], ...settings }], columns);
      if (!parsed) return badRequest(res, "Those view settings are not valid.");
      shared[index] = { ...parsed[0], owner: shared[index].owner };
    }
    const state = normalizePersonalState(req.body.state, columns, shared);
    state.views = state.views.filter((view) => !shared.some((entry) => entry.id === view.id)).map((view) => ({ ...view, owner: who.subject }));
    const privateOwners = privateViewOwners(db, board.id);
    if (state.views.some((view) => privateOwners.has(view.id) && privateOwners.get(view.id) !== who.subject)) return forbidden(res, "That view belongs to another account.");
    if (JSON.stringify(state).length > 128 * 1024) return badRequest(res, "That board state is too large.", "board_prefs_too_large");
    const rev = current.rev + 1;
    const updated = transaction(db, () => {
      const row = edits?.length ? update(db, "boards", board.id, { views: JSON.stringify(shared) }) : board;
      writeBoardPrefs(db, row, who.subject, state, rev);
      return row;
    });
    res.json({ state, rev, viewer: who.subject, viewActions: true, board: shapeBoard(updated) });
  });

  // One identity moves atomically between account-private and project storage.
  // Even a project owner cannot change another view creator's visibility.
  router.patch("/boards/:id/views/:viewId", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_boards", req.params.id);
    if (!projectId) return;
    const who = actor(req, res, projectId, "read");
    if (!who) return;
    const board = db.prepare("SELECT * FROM ws_boards WHERE id = ?").get(req.params.id);
    const columns = JSON.parse(board.columns);
    let shared = JSON.parse(board.views || "[]");
    const saved = readBoardPrefs(db, board.id, who.subject);
    if (req.body?.rev !== undefined && saved.rev !== req.body.rev) return res.status(409).json({ error: {
      message: "This view changed before the action. Try again.", type: "conflict_error", code: "stale_prefs",
    }, rev: saved.rev });
    const state = ownedViewState(saved.state, columns, shared, who.subject);
    const privateView = state.views.find((view) => view.id === req.params.viewId);
    const source = privateView || shared.find((view) => view.id === req.params.viewId);
    if (!source) return notFound(res, "That view is no longer available.");
    const previousScope = privateView ? "private" : "project";
    const visibility = req.body?.visibility ?? previousScope;
    if (!["private", "project"].includes(visibility)) return badRequest(res, "Choose private or project visibility.");
    const remove = req.body?.remove === true;
    if ((visibility !== previousScope || remove) && source.owner !== who.subject) return forbidden(res, "Only the view owner can change its visibility or delete it.");
    if (!can(who.role, "write") && ((!privateView && !remove && visibility === "project") || (privateView && visibility === "project"))) return forbidden(res, "Only editors can publish or edit a shared view.");
    const fields = Object.fromEntries(["name", "filters", "hiddenColumns", "columnOrder", "sort", "groupBy", "layout"]
      .filter((key) => req.body?.[key] !== undefined).map((key) => [key, req.body[key]]));
    const parsed = parseViews([{ ...source, ...fields }], columns);
    if (!parsed) return badRequest(res, "Those view settings are not valid.");
    const view = { ...parsed[0], owner: source.owner };
    const replace = (list) => list.some((entry) => entry.id === view.id)
      ? list.map((entry) => entry.id === view.id ? view : entry) : [...list, view];
    state.views = visibility === "private" && !remove ? replace(state.views) : state.views.filter((entry) => entry.id !== view.id);
    shared = visibility === "project" && !remove ? replace(shared) : shared.filter((entry) => entry.id !== view.id);
    if (state.views.length > 40 || shared.length > 40) return badRequest(res, "This visibility already has 40 views. Delete one first.");
    const defaultView = board.default_view === view.id && (remove || visibility === "private") ? null : board.default_view;
    if (remove && state.active.viewId === view.id) state.active.viewId = null;
    const nextState = ownedViewState(state, columns, shared, who.subject);
    const rev = saved.rev + 1;
    const updated = transaction(db, () => {
      const changed = JSON.stringify(shared) !== board.views || defaultView !== board.default_view;
      const row = changed ? update(db, "boards", board.id, { views: JSON.stringify(shared), default_view: defaultView }) : board;
      writeBoardPrefs(db, row, who.subject, nextState, rev);
      return row;
    });
    res.json({ state: nextState, rev, viewer: who.subject, viewActions: true, board: shapeBoard(updated) });
  });

  router.post("/projects/:id/boards", (req, res) => {
    const id = req.params.id;
    const who = actor(req, res, id, "write");
    if (!who) return;
    if (req.body?.defaultView && who.role !== "manager" && who.role !== "owner") {
      return forbidden(res, "Only a manager or owner can set the board's default view.");
    }
    const name = text(req.body?.name, 80);
    if (!name) return badRequest(res, "Give the board a name (80 characters at most).");
    const description = source(req.body?.description ?? "", 2000);
    if (description === null) return badRequest(res, "That description is too long.");
    const columns = parseColumns(
      req.body?.columns ?? [
        {
          name: "Status",
          type: "status",
          options: [
            { label: "To do" },
            { label: "In progress" },
            { label: "Done" },
          ],
        },
        { name: "Assignee", type: "person" },
      ],
    );
    if (!columns) return badRequest(res, "Those columns are not valid.");
    const parsedViews = parseViews(req.body?.views ?? [], columns);
    const views = parsedViews && assignViewOwners(parsedViews, [], who.subject);
    if (!views) return badRequest(res, "Those views are not valid.");
    const defaultView = parseDefaultView(req.body?.defaultView, views);
    if (defaultView === null && req.body?.defaultView) {
      return badRequest(res, "That default view is not on this board.");
    }
    const view = req.body?.view === "board" ? "board" : "table";
    const row = insert(db, "boards", {
      project_id: id,
      folder_id: req.body?.folderId ?? null,
      name,
      description,
      columns: JSON.stringify(columns),
      view,
      views: JSON.stringify(views),
      default_view: defaultView ?? null,
      ...(Number.isSafeInteger(req.body?.position) ? { position: req.body.position } : {}),
    });
    res.status(201).json({ board: shapeBoard(row) });
  });

  router.patch("/boards/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_boards", req.params.id);
    if (!projectId) return;
    const who = actor(req, res, projectId, "write");
    if (!who) return;
    if (
      req.body?.defaultView !== undefined &&
      who.role !== "manager" &&
      who.role !== "owner"
    ) {
      return forbidden(res, "Only a manager or owner can set the board's default view.");
    }
    const fields = {};
    if (req.body?.name !== undefined) {
      const name = text(req.body.name, 80);
      if (!name) return badRequest(res, "Give the board a name (80 characters at most).");
      fields.name = name;
    }
    if (req.body?.description !== undefined) {
      const description = source(req.body.description, 2000);
      if (description === null) return badRequest(res, "That description is too long.");
      fields.description = description;
    }
    if (req.body?.columns !== undefined) {
      const columns = parseColumns(req.body.columns);
      if (!columns) return badRequest(res, "Those columns are not valid.");
      fields.columns = JSON.stringify(columns);
    }
    if (req.body?.view !== undefined) {
      if (req.body.view !== "table" && req.body.view !== "board") {
        return badRequest(res, "That view is not supported.");
      }
      fields.view = req.body.view;
    }
    for (const [key, column] of [
      ["folderId", "folder_id"],
      ["position", "position"],
    ]) {
      if (req.body?.[key] !== undefined) fields[column] = req.body[key];
    }

    // Views are a board's saved presets. They are read against the columns this
    // same request writes, so a view can never point at a property that is not
    // there; a column removed on its own prunes the views it left behind.
    const existing = db.prepare("SELECT * FROM ws_boards WHERE id = ?").get(req.params.id);
    const nextColumns = fields.columns ? JSON.parse(fields.columns) : JSON.parse(existing.columns);
    let views = existing.views ? JSON.parse(existing.views) : [];
    if (req.body?.views !== undefined) {
      const parsed = parseViews(req.body.views, nextColumns);
      if (!parsed) return badRequest(res, "Those views are not valid.");
      if (views.some((view) => !parsed.some((next) => next.id === view.id) && view.owner !== who.subject)) {
        return forbidden(res, "Only the view owner can delete a view.");
      }
      const privateOwners = privateViewOwners(db, existing.id);
      if (parsed.some((view) => !views.some((old) => old.id === view.id) && privateOwners.has(view.id))) {
        return forbidden(res, "Change a private view's visibility instead of copying its identity.");
      }
      views = assignViewOwners(parsed, views, who.subject);
      fields.views = JSON.stringify(views);
    } else if (fields.columns) {
      const pruned = pruneViews(views, nextColumns);
      if (JSON.stringify(pruned) !== JSON.stringify(views)) {
        views = pruned;
        fields.views = JSON.stringify(views);
      }
    }
    let defaultView = existing.default_view ?? null;
    if (req.body?.defaultView !== undefined) {
      const parsed = parseDefaultView(req.body.defaultView, views);
      if (parsed === null && req.body.defaultView) {
        return badRequest(res, "That default view is not on this board.");
      }
      defaultView = parsed ?? null;
      fields.default_view = defaultView;
    }
    // Deleting the default view drops the default with it: a board that opens
    // on a view that is gone is a board that opens on nothing. Only a manager or
    // owner may remove the default, because that is still a default decision.
    if (fields.views !== undefined && defaultView && !views.some((view) => view.id === defaultView)) {
      if (who.role !== "manager" && who.role !== "owner") {
        return forbidden(res, "Only a manager or owner can remove the board's default view.");
      }
      fields.default_view = null;
    }
    res.json({ board: shapeBoard(update(db, "boards", req.params.id, fields)) });
  });

  router.delete("/boards/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_boards", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "write")) return;
    // The board's tasks and their comments go with it: nothing should outlive
    // the only place that could ever show it.
    transaction(db, () => {
      const taskIds = tombstone(db, "ws_tasks", "board_id = ?", [req.params.id]);
      if (taskIds.length > 0) {
        tombstone(
          db,
          "ws_comments",
          `task_id IN (${taskIds.map(() => "?").join(",")})`,
          taskIds,
        );
      }
      tombstone(db, "ws_boards", "id = ?", [req.params.id]);
      db.prepare("UPDATE ws_board_prefs SET deleted_at = ? WHERE board_id = ?").run(
        now(),
        req.params.id,
      );
    });
    res.json({ ok: true });
  });

  // ── Tasks ──────────────────────────────────────────────────────────────────

  router.get("/boards/:id/tasks", (req, res) => {
    const boardId = req.params.id;
    const projectId = projectIdOf(req, res, "ws_boards", boardId);
    if (!projectId) return;
    if (!actor(req, res, projectId, "read")) return;
    const tasks = db
      .prepare(
        "SELECT * FROM ws_tasks WHERE board_id = ? AND deleted_at IS NULL ORDER BY position, created_at, id",
      )
      .all(boardId)
      .map(shapeTask);
    res.json({ tasks });
  });

  router.post("/boards/:id/tasks", (req, res) => {
    const boardId = req.params.id;
    const projectId = projectIdOf(req, res, "ws_boards", boardId);
    if (!projectId) return;
    const who = actor(req, res, projectId, "write");
    if (!who) return;
    const title = text(req.body?.title, 200);
    if (!title) return badRequest(res, "Give the task a title (200 characters at most).");
    const description = sourceBytes(req.body?.description ?? "", limit.documentBytes);
    if (description === null) return badRequest(res, "That description is too long.");
    const board = db.prepare("SELECT columns FROM ws_boards WHERE id = ?").get(boardId);
    const columns = JSON.parse(board.columns);
    const status = normaliseStatus(columns, req.body?.status, null);
    if (status === undefined) return badRequest(res, "That status is not on this board's columns.");
    const assignees = assigneesFrom(db, projectId, req.body, limit);
    if (assignees === undefined) return badRequest(res, "Those assignees are not valid.");
    const fields = normaliseFields(columns, req.body?.fields);
    if (fields === undefined) return badRequest(res, "One of those field values is not valid.");

    const at = now();
    const row = insert(db, "tasks", {
      project_id: projectId,
      board_id: boardId,
      title,
      description,
      status: status ?? defaultStatus(columns),
      assignee: assignees[0] ?? null,
      assignees: JSON.stringify(assignees),
      fields: JSON.stringify(fields),
      position: Number.isSafeInteger(req.body?.position) ? req.body.position : 0,
      created_by: who.subject,
      created_at: at,
    });
    res.status(201).json({ task: shapeTask(row) });
  });

  router.get("/tasks/:id", (req, res) => {
    const task = db.prepare("SELECT * FROM ws_tasks WHERE id = ? AND deleted_at IS NULL").get(req.params.id);
    if (!task) return wrongKind(req, res, "ws_tasks", req.params.id);
    if (!actor(req, res, task.project_id, "read")) return;
    const comments = db
      .prepare(
        "SELECT * FROM ws_comments WHERE task_id = ? AND deleted_at IS NULL ORDER BY created_at",
      )
      .all(task.id)
      .map(shapeComment);
    res.json({ task: shapeTask(task), comments });
  });

  router.patch("/tasks/:id", (req, res) => {
    const task = db.prepare("SELECT * FROM ws_tasks WHERE id = ? AND deleted_at IS NULL").get(req.params.id);
    if (!task) return notFound(res);
    if (!actor(req, res, task.project_id, "write")) return;
    const board = db.prepare("SELECT columns FROM ws_boards WHERE id = ?").get(task.board_id);
    const columns = JSON.parse(board.columns);
    const fields = {};
    if (req.body?.title !== undefined) {
      const title = text(req.body.title, 200);
      if (!title) return badRequest(res, "Give the task a title (200 characters at most).");
      fields.title = title;
    }
    if (req.body?.description !== undefined) {
      const description = sourceBytes(req.body.description, limit.documentBytes);
      if (description === null) return badRequest(res, "That description is too long.");
      fields.description = description;
    }
    if (req.body?.status !== undefined) {
      const status = normaliseStatus(columns, req.body.status, task.status);
      if (status === undefined) return badRequest(res, "That status is not on this board's columns.");
      fields.status = status;
    }
    if (req.body?.assignees !== undefined || req.body?.assignee !== undefined) {
      const assignees = assigneesFrom(db, task.project_id, req.body, limit);
      if (assignees === undefined) return badRequest(res, "Those assignees are not valid.");
      fields.assignees = JSON.stringify(assignees);
      fields.assignee = assignees[0] ?? null;
    }
    if (req.body?.fields !== undefined) {
      // A removed property leaves its old value behind. Drop values that no
      // longer have a column instead of making the next edit fail.
      const merged = { ...JSON.parse(task.fields), ...(req.body.fields ?? {}) };
      const known = new Set(
        columns.filter((column) => column.type !== "status").map((column) => column.id),
      );
      const current = Object.fromEntries(
        Object.entries(merged).filter(([key]) => known.has(key)),
      );
      const next = normaliseFields(columns, current);
      if (next === undefined) return badRequest(res, "One of those field values is not valid.");
      fields.fields = JSON.stringify(next);
    }
    if (Number.isSafeInteger(req.body?.position)) fields.position = req.body.position;
    if (req.body?.boardId !== undefined && req.body.boardId !== task.board_id) {
      const target = db
        .prepare("SELECT project_id FROM ws_boards WHERE id = ? AND deleted_at IS NULL")
        .get(req.body.boardId);
      if (!target || target.project_id !== task.project_id) {
        return badRequest(res, "That board is not in this project.");
      }
      fields.board_id = req.body.boardId;
    }
    res.json({ task: shapeTask(update(db, "tasks", task.id, fields)) });
  });

  router.delete("/tasks/:id", (req, res) => {
    const task = db.prepare("SELECT * FROM ws_tasks WHERE id = ? AND deleted_at IS NULL").get(req.params.id);
    if (!task) return notFound(res);
    if (!actor(req, res, task.project_id, "write")) return;
    remove(db, "tasks", task.id);
    res.json({ ok: true });
  });

  // ── Comments ──────────────────────────────────────────────────────────────

  router.get("/tasks/:id/comments", (req, res) => {
    const task = db.prepare("SELECT * FROM ws_tasks WHERE id = ? AND deleted_at IS NULL").get(req.params.id);
    if (!task) return wrongKind(req, res, "ws_tasks", req.params.id);
    if (!actor(req, res, task.project_id, "read")) return;
    const comments = db
      .prepare("SELECT * FROM ws_comments WHERE task_id = ? AND deleted_at IS NULL ORDER BY created_at")
      .all(task.id)
      .map(shapeComment);
    res.json({ comments });
  });

  router.post("/tasks/:id/comments", (req, res) => {
    const task = db.prepare("SELECT * FROM ws_tasks WHERE id = ? AND deleted_at IS NULL").get(req.params.id);
    if (!task) return notFound(res);
    const who = actor(req, res, task.project_id, "write");
    if (!who) return;
    const body = sourceBytes(req.body?.body, limit.commentBytes);
    if (!body || !body.trim()) return badRequest(res, "Write something first.");
    // The chat agent comments as the user, marked so readers know how it was
    // written and which conversation to open.
    const kind = req.body?.authorKind === "agent" ? "agent" : "user";
    const viaChat = kind === "agent" ? text(req.body?.viaChatId, 64) : null;
    const at = now();
    const row = insert(db, "comments", {
      project_id: task.project_id,
      task_id: task.id,
      author: who.subject,
      author_kind: kind,
      via_chat_id: viaChat,
      body,
      created_at: at,
    });
    res.status(201).json({ comment: shapeComment(row) });
  });

  router.patch("/comments/:id", (req, res) => {
    const comment = db
      .prepare("SELECT * FROM ws_comments WHERE id = ? AND deleted_at IS NULL")
      .get(req.params.id);
    if (!comment) return notFound(res);
    const who = actor(req, res, comment.project_id, "write");
    if (!who) return;
    if (comment.author !== who.subject && !can(who.role, "manageMembers")) {
      return forbidden(res, "Only the author, a manager or the owner can edit a comment.");
    }
    const body = sourceBytes(req.body?.body, limit.commentBytes);
    if (!body || !body.trim()) return badRequest(res, "Write something first.");
    res.json({ comment: shapeComment(update(db, "comments", comment.id, { body })) });
  });

  router.delete("/comments/:id", (req, res) => {
    const comment = db
      .prepare("SELECT * FROM ws_comments WHERE id = ? AND deleted_at IS NULL")
      .get(req.params.id);
    if (!comment) return notFound(res);
    const who = actor(req, res, comment.project_id, "write");
    if (!who) return;
    if (comment.author !== who.subject && !can(who.role, "manageMembers")) {
      return forbidden(res, "Only the author, a manager or the owner can delete a comment.");
    }
    remove(db, "comments", comment.id);
    res.json({ ok: true });
  });

  // ── Documents ─────────────────────────────────────────────────────────────

  router.get("/projects/:id/documents", (req, res) => {
    const id = req.params.id;
    if (!actor(req, res, id, "read")) return;
    res.json({ documents: list(db, "documents", id) });
  });

  router.get("/documents/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_documents", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "read")) return;
    const row = db.prepare("SELECT * FROM ws_documents WHERE id = ?").get(req.params.id);
    res.json({ document: shapeDocument(row) });
  });

  router.post("/projects/:id/documents", (req, res) => {
    const id = req.params.id;
    const who = actor(req, res, id, "write");
    if (!who) return;
    const title = text(req.body?.title, 200) ?? "Untitled";
    const markdown = sourceBytes(req.body?.markdown ?? "", limit.documentBytes);
    if (markdown === null) return badRequest(res, "That document is too large.", "document_too_large");
    const at = now();
    const row = insert(db, "documents", {
      project_id: id,
      folder_id: req.body?.folderId ?? null,
      title,
      markdown,
      rev: 1,
      updated_by: who.subject,
      created_at: at,
    });
    res.status(201).json({ document: shapeDocument(row) });
  });

  router.patch("/documents/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_documents", req.params.id);
    if (!projectId) return;
    const who = actor(req, res, projectId, "write");
    if (!who) return;
    const current = db.prepare("SELECT * FROM ws_documents WHERE id = ?").get(req.params.id);
    const fields = {};
    if (req.body?.title !== undefined) {
      const title = text(req.body.title, 200);
      if (!title) return badRequest(res, "Give the document a title.");
      fields.title = title;
    }
    if (req.body?.folderId !== undefined) fields.folder_id = req.body.folderId ?? null;
    if (req.body?.markdown !== undefined) {
      const markdown = sourceBytes(req.body.markdown, limit.documentBytes);
      if (markdown === null) return badRequest(res, "That document is too large.", "document_too_large");
      // Markdown is the source of truth, so the only merge question is "did you
      // edit the version you read?". A stale write is refused and the current
      // copy is returned for the editor to keep or replace.
      const baseRev = Number.isSafeInteger(req.body?.baseRev) ? req.body.baseRev : null;
      if (baseRev !== null && baseRev !== current.rev) {
        return res.status(409).json({
          error: {
            message: "Someone else edited this document. Your copy was kept.",
            type: "conflict_error",
            code: "stale_revision",
          },
          document: shapeDocument(current),
        });
      }
      if (baseRev === null) fields.conflict = true;
      fields.markdown = markdown;
      fields.rev = current.rev + 1;
      fields.updated_by = who.subject;
    }
    const row = update(db, "documents", current.id, fields);
    res.json({ document: shapeDocument(row) });
  });

  router.delete("/documents/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_documents", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "write")) return;
    remove(db, "documents", req.params.id);
    res.json({ ok: true });
  });

  // ── Milestones ────────────────────────────────────────────────────────────

  // ── Roadmaps & milestones ─────────────────────────────────────────────────

  router.get("/projects/:id/milestones", (req, res) => {
    const id = req.params.id;
    if (!actor(req, res, id, "read")) return;
    res.json({ milestones: list(db, "milestones", id) });
  });

  router.get("/projects/:id/roadmaps", (req, res) => {
    const id = req.params.id;
    if (!actor(req, res, id, "read")) return;
    res.json({ roadmaps: list(db, "roadmaps", id) });
  });

  router.get("/roadmaps/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_roadmaps", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "read")) return;
    const row = db.prepare("SELECT * FROM ws_roadmaps WHERE id = ?").get(req.params.id);
    res.json({ roadmap: shapeRoadmap(row) });
  });

  router.post("/projects/:id/roadmaps", (req, res) => {
    const id = req.params.id;
    const who = actor(req, res, id, "write");
    if (!who) return;
    const total = db
      .prepare("SELECT COUNT(*) AS total FROM ws_roadmaps WHERE project_id = ? AND deleted_at IS NULL")
      .get(id).total;
    if (total >= limit.roadmapsPerProject) {
      return badRequest(res, "This project has reached its roadmap limit.", "roadmap_quota");
    }
    const name = text(req.body?.name, 200) ?? "Roadmap";
    const description = source(req.body?.description ?? "", 2000);
    if (description === null) return badRequest(res, "That description is too long.");
    const row = insert(db, "roadmaps", {
      project_id: id,
      folder_id: req.body?.folderId ?? null,
      name,
      description,
      ...(Number.isSafeInteger(req.body?.position) ? { position: req.body.position } : {}),
      created_at: now(),
    });
    res.status(201).json({ roadmap: shapeRoadmap(row) });
  });

  router.patch("/roadmaps/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_roadmaps", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "write")) return;
    const current = db.prepare("SELECT * FROM ws_roadmaps WHERE id = ?").get(req.params.id);
    const fields = {};
    if (req.body?.name !== undefined) {
      const name = text(req.body.name, 200);
      if (!name) return badRequest(res, "Give the roadmap a name.");
      fields.name = name;
    }
    if (req.body?.description !== undefined) {
      const description = source(req.body.description, 2000);
      if (description === null) return badRequest(res, "That description is too long.");
      fields.description = description;
    }
    if (req.body?.folderId !== undefined) fields.folder_id = req.body.folderId ?? null;
    if (Number.isSafeInteger(req.body?.position)) fields.position = req.body.position;
    res.json({ roadmap: shapeRoadmap(update(db, "roadmaps", current.id, fields)) });
  });

  router.delete("/roadmaps/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_roadmaps", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "write")) return;
    transaction(db, () => {
      tombstone(db, "ws_milestones", "roadmap_id = ?", [req.params.id]);
      tombstone(db, "ws_roadmaps", "id = ?", [req.params.id]);
    });
    res.json({ ok: true });
  });

  router.get("/roadmaps/:id/milestones", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_roadmaps", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "read")) return;
    const rows = db
      .prepare(
        "SELECT * FROM ws_milestones WHERE roadmap_id = ? AND deleted_at IS NULL ORDER BY position, due_date, updated_at",
      )
      .all(req.params.id);
    res.json({ milestones: rows.map(shapeMilestone) });
  });

  router.post("/roadmaps/:id/milestones", (req, res) => {
    const roadmapId = req.params.id;
    const projectId = projectIdOf(req, res, "ws_roadmaps", roadmapId);
    if (!projectId) return;
    const who = actor(req, res, projectId, "write");
    if (!who) return;
    const total = db
      .prepare("SELECT COUNT(*) AS total FROM ws_milestones WHERE roadmap_id = ? AND deleted_at IS NULL")
      .get(roadmapId).total;
    if (total >= limit.milestonesPerProject) {
      return badRequest(res, "This roadmap has reached its milestone limit.", "milestone_quota");
    }
    const title = text(req.body?.title, 200) ?? "Milestone";
    const description = sourceBytes(req.body?.description ?? "", limit.documentBytes);
    if (description === null) return badRequest(res, "That description is too long.");
    const dueDate = req.body?.dueDate ?? null;
    if (dueDate !== null && (typeof dueDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate))) {
      return badRequest(res, "That milestone date is not valid.");
    }
    const status = req.body?.status ?? "planned";
    if (!MILESTONE_STATUSES.has(status)) return badRequest(res, "That milestone status is not valid.");
    const row = insert(db, "milestones", {
      project_id: projectId,
      roadmap_id: roadmapId,
      title,
      description,
      due_date: dueDate,
      status,
      position: Number.isSafeInteger(req.body?.position) ? req.body.position : 0,
      created_at: now(),
    });
    res.status(201).json({ milestone: shapeMilestone(row) });
  });

  router.get("/milestones/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_milestones", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "read")) return;
    const row = db.prepare("SELECT * FROM ws_milestones WHERE id = ?").get(req.params.id);
    res.json({ milestone: shapeMilestone(row) });
  });

  router.patch("/milestones/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_milestones", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "write")) return;
    const current = db.prepare("SELECT * FROM ws_milestones WHERE id = ?").get(req.params.id);
    const fields = {};
    if (req.body?.title !== undefined) {
      const title = text(req.body.title, 200);
      if (!title) return badRequest(res, "Give the milestone a title.");
      fields.title = title;
    }
    if (req.body?.description !== undefined) {
      const description = sourceBytes(req.body.description, limit.documentBytes);
      if (description === null) return badRequest(res, "That description is too long.");
      fields.description = description;
    }
    if (req.body?.dueDate !== undefined) {
      const dueDate = req.body.dueDate;
      if (dueDate !== null && (typeof dueDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate))) {
        return badRequest(res, "That milestone date is not valid.");
      }
      fields.due_date = dueDate;
    }
    if (req.body?.status !== undefined) {
      if (!MILESTONE_STATUSES.has(req.body.status)) {
        return badRequest(res, "That milestone status is not valid.");
      }
      fields.status = req.body.status;
    }
    if (Number.isSafeInteger(req.body?.position)) fields.position = req.body.position;
    res.json({ milestone: shapeMilestone(update(db, "milestones", current.id, fields)) });
  });

  router.delete("/milestones/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_milestones", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "write")) return;
    remove(db, "milestones", req.params.id);
    res.json({ ok: true });
  });

  // ── Brainstorms ───────────────────────────────────────────────────────────

  router.get("/projects/:id/brainstorms", (req, res) => {
    const id = req.params.id;
    if (!actor(req, res, id, "read")) return;
    res.json({ brainstorms: list(db, "brainstorms", id) });
  });

  router.get("/projects/:id/brainstorm-ideas", (req, res) => {
    const id = req.params.id;
    if (!actor(req, res, id, "read")) return;
    const rows = db
      .prepare(
        "SELECT * FROM ws_brainstorm_ideas WHERE project_id = ? AND deleted_at IS NULL ORDER BY position, created_at",
      )
      .all(id);
    res.json({ ideas: rows.map(shapeBrainstormIdea) });
  });

  router.get("/brainstorms/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_brainstorms", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "read")) return;
    const row = db.prepare("SELECT * FROM ws_brainstorms WHERE id = ?").get(req.params.id);
    res.json({ brainstorm: shapeBrainstorm(row) });
  });

  router.post("/projects/:id/brainstorms", (req, res) => {
    const id = req.params.id;
    const who = actor(req, res, id, "write");
    if (!who) return;
    const total = db
      .prepare("SELECT COUNT(*) AS total FROM ws_brainstorms WHERE project_id = ? AND deleted_at IS NULL")
      .get(id).total;
    if (total >= limit.brainstormsPerProject) {
      return badRequest(res, "This project has reached its brainstorm limit.", "brainstorm_quota");
    }
    const name = text(req.body?.name, 120) ?? "Brainstorm";
    const description = source(req.body?.description ?? "", 2000);
    if (description === null) return badRequest(res, "That description is too long.");
    const row = insert(db, "brainstorms", {
      project_id: id,
      folder_id: req.body?.folderId ?? null,
      name,
      description,
      ...(Number.isSafeInteger(req.body?.position) ? { position: req.body.position } : {}),
      created_at: now(),
    });
    res.status(201).json({ brainstorm: shapeBrainstorm(row) });
  });

  router.patch("/brainstorms/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_brainstorms", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "write")) return;
    const current = db.prepare("SELECT * FROM ws_brainstorms WHERE id = ?").get(req.params.id);
    const fields = {};
    if (req.body?.name !== undefined) {
      const name = text(req.body.name, 120);
      if (!name) return badRequest(res, "Give the brainstorm a word or name.");
      fields.name = name;
    }
    if (req.body?.description !== undefined) {
      const description = source(req.body.description, 2000);
      if (description === null) return badRequest(res, "That description is too long.");
      fields.description = description;
    }
    if (req.body?.folderId !== undefined) fields.folder_id = req.body.folderId ?? null;
    if (Number.isSafeInteger(req.body?.position)) fields.position = req.body.position;
    res.json({ brainstorm: shapeBrainstorm(update(db, "brainstorms", current.id, fields)) });
  });

  router.delete("/brainstorms/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_brainstorms", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "write")) return;
    transaction(db, () => {
      tombstone(db, "ws_brainstorm_ideas", "brainstorm_id = ?", [req.params.id]);
      tombstone(db, "ws_brainstorms", "id = ?", [req.params.id]);
    });
    res.json({ ok: true });
  });

  router.get("/brainstorms/:id/ideas", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_brainstorms", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "read")) return;
    const rows = db
      .prepare(
        "SELECT * FROM ws_brainstorm_ideas WHERE brainstorm_id = ? AND deleted_at IS NULL ORDER BY position, created_at",
      )
      .all(req.params.id);
    res.json({ ideas: rows.map(shapeBrainstormIdea) });
  });

  router.post("/brainstorms/:id/ideas", (req, res) => {
    const brainstormId = req.params.id;
    const projectId = projectIdOf(req, res, "ws_brainstorms", brainstormId);
    if (!projectId) return;
    if (!actor(req, res, projectId, "write")) return;
    const total = db
      .prepare(
        "SELECT COUNT(*) AS total FROM ws_brainstorm_ideas WHERE brainstorm_id = ? AND deleted_at IS NULL",
      )
      .get(brainstormId).total;
    if (total >= limit.brainstormIdeasPerBrainstorm) {
      return badRequest(res, "This brainstorm has reached its idea limit.", "brainstorm_idea_quota");
    }
    const textValue = text(req.body?.text, 500);
    if (!textValue) return badRequest(res, "Write an idea first.");
    const row = insert(db, "brainstorm_ideas", {
      project_id: projectId,
      brainstorm_id: brainstormId,
      text: textValue,
      position: Number.isSafeInteger(req.body?.position)
        ? req.body.position
        : total,
      created_at: now(),
    });
    res.status(201).json({ idea: shapeBrainstormIdea(row) });
  });

  router.patch("/ideas/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_brainstorm_ideas", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "write")) return;
    const idea = db
      .prepare("SELECT * FROM ws_brainstorm_ideas WHERE id = ? AND deleted_at IS NULL")
      .get(req.params.id);
    if (!idea) return notFound(res);
    const fields = {};
    if (req.body?.text !== undefined) {
      const value = text(req.body.text, 500);
      if (!value) return badRequest(res, "Write an idea first.");
      fields.text = value;
    }
    if (req.body?.position !== undefined) {
      if (!Number.isSafeInteger(req.body.position)) {
        return badRequest(res, "That position is not a whole number.");
      }
      fields.position = req.body.position;
    }
    if (Object.keys(fields).length === 0) {
      return res.json({ idea: shapeBrainstormIdea(idea) });
    }
    res.json({ idea: shapeBrainstormIdea(update(db, "brainstorm_ideas", idea.id, fields)) });
  });

  router.delete("/ideas/:id", (req, res) => {
    const projectId = projectIdOf(req, res, "ws_brainstorm_ideas", req.params.id);
    if (!projectId) return;
    if (!actor(req, res, projectId, "write")) return;
    remove(db, "brainstorm_ideas", req.params.id);
    res.json({ ok: true });
  });

  router.get("/changes", (req, res) => {
    const result = requireApiUser(db, req, res);
    if (!result) return;
    const subject = result.google_subject;
    const email = emailKey(result.email);
    const since = Math.max(0, Number.parseInt(req.query.since, 10) || 0);
    const page = Math.min(
      limit.page,
      Math.max(1, Number.parseInt(req.query.limit, 10) || limit.page),
    );
    const mine = "SELECT project_id FROM ws_members WHERE subject = ? AND deleted_at IS NULL";

    // Per table rather than one UNION: each row keeps its own shape, and the
    // cursor is a plain max(seq). Membership filtering happens here, at read
    // time, so a device never sees a row for a project it left.
    const rows = [
      ...db
        // The feed carries the project's own row, so it also carries the
        // reader's role and whether they own it: without those the client
        // would lose the ability to write after its first poll.
        .prepare(
          `SELECT p.*, m.role AS member_role, (p.owner_subject = ?) AS is_mine
             FROM ws_projects p
             JOIN ws_members m ON m.project_id = p.id AND m.subject = ? AND m.deleted_at IS NULL
            WHERE p.seq > ?`,
        )
        .all(subject, subject, since)
        .map((row) => ({
          kind: "project",
          ...row,
          role: row.member_role,
          mine: Boolean(row.is_mine),
        })),
      ...db
        .prepare(`SELECT * FROM ws_folders WHERE seq > ? AND project_id IN (${mine})`)
        .all(since, subject)
        .map((row) => ({ kind: "folder", ...row })),
      ...db
        .prepare(`SELECT * FROM ws_boards WHERE seq > ? AND project_id IN (${mine})`)
        .all(since, subject)
        .map((row) => ({ kind: "board", ...row })),
      ...db
        .prepare(`SELECT * FROM ws_tasks WHERE seq > ? AND project_id IN (${mine})`)
        .all(since, subject)
        .map((row) => ({ kind: "task", ...row })),
      ...db
        .prepare(`SELECT * FROM ws_comments WHERE seq > ? AND project_id IN (${mine})`)
        .all(since, subject)
        .map((row) => ({ kind: "comment", ...row })),
      ...db
        .prepare(`SELECT * FROM ws_documents WHERE seq > ? AND project_id IN (${mine})`)
        .all(since, subject)
        .map((row) => ({ kind: "document", ...row })),
      ...db
        .prepare(`SELECT * FROM ws_roadmaps WHERE seq > ? AND project_id IN (${mine})`)
        .all(since, subject)
        .map((row) => ({ kind: "roadmap", ...row })),
      ...db
        .prepare(`SELECT * FROM ws_milestones WHERE seq > ? AND project_id IN (${mine})`)
        .all(since, subject)
        .map((row) => ({ kind: "milestone", ...row })),
      ...db
        .prepare(`SELECT * FROM ws_brainstorms WHERE seq > ? AND project_id IN (${mine})`)
        .all(since, subject)
        .map((row) => ({ kind: "brainstorm", ...row })),
      ...db
        .prepare(`SELECT * FROM ws_brainstorm_ideas WHERE seq > ? AND project_id IN (${mine})`)
        .all(since, subject)
        .map((row) => ({ kind: "brainstorm_idea", ...row })),
      ...db
        // A member row without the account's name is just a subject number on
        // screen, so the feed carries the same profile the members list does.
        .prepare(
          `SELECT m.*, s.email AS member_email, s.name AS member_name
             FROM ws_members m
             LEFT JOIN waitlist_signups s ON s.google_subject = m.subject
            WHERE m.seq > ? AND m.project_id IN (${mine})`,
        )
        .all(since, subject)
        .map((row) => ({ kind: "member", id: `${row.project_id}:${row.subject}`, ...row })),
      ...(email
        ? db
            .prepare(
              "SELECT * FROM ws_invites WHERE seq > ? AND email = ? AND status = 'pending'",
            )
            .all(since, email)
            .map((row) => ({ kind: "invite", ...row }))
        : []),
    ].sort((left, right) => left.seq - right.seq);

    // A page is bounded by rows and by bytes: a document can be half a megabyte,
    // and a device that asked for changes should not receive 200 of them.
    const budget = 4 * 1024 * 1024;
    const changes = [];
    let bytes = 0;
    let hasMore = false;
    for (const row of rows) {
      if (changes.length >= page) {
        hasMore = true;
        break;
      }
      const cost = 512 + (typeof row.markdown === "string" ? row.markdown.length : 0);
      if (changes.length > 0 && bytes + cost > budget) {
        hasMore = true;
        break;
      }
      bytes += cost;
      changes.push(shapeChange(row));
    }

    res.json({
      cursor: changes.length ? changes[changes.length - 1].seq : since,
      hasMore,
      changes,
    });
  });

  // ── Pictures ──────────────────────────────────────────────────────────────

  // A document references a picture by id; the bytes live in the document's
  // project, so everyone the document is shared with sees it (server/pictures.mjs).
  router.post(
    "/projects/:id/pictures",
    raw({ type: ["image/*", "application/octet-stream"], limit: "9mb" }),
    (req, res) => {
      const projectId = req.params.id;
      const who = actor(req, res, projectId, "write");
      if (!who) return;
      const bytes = Buffer.isBuffer(req.body) ? req.body : null;
      if (!bytes || !bytes.length) {
        return badRequest(res, "Send the picture's bytes as the request body.");
      }
      const result = pictures.put({ project: projectId, subject: who.subject, bytes });
      if (result.error) return badRequest(res, result.error, result.code ?? "invalid_picture");
      res.status(201).json({ picture: result.picture });
    },
  );

  // Reading needs no project: the picture knows its own, and this person's role
  // in it is the whole answer. That is what lets a document's picture resolve
  // from a window that only has the Markdown.
  router.get("/pictures/:id", (req, res) => {
    const result = requireApiUser(db, req, res);
    if (!result) return;
    const subject = result.google_subject;
    const found = pictures.read(req.params.id, (projectId) => Boolean(member(projectId, subject)));
    if (found.error) {
      return res
        .status(found.status ?? 404)
        .json({ error: { message: found.error, type: "invalid_request_error", code: "not_found" } });
    }
    res.type(found.picture.mime).send(found.bytes);
  });

  return { router, schema: SCHEMA };
}

// ── Row helpers ───────────────────────────────────────────────────────────────

function list(db, kind, projectId) {
  const order = kind === "documents"
    ? "position, created_at DESC, id"
    : kind === "milestones"
      ? "CASE WHEN due_date IS NULL THEN 1 ELSE 0 END, due_date, position, updated_at"
      : "position, updated_at";
  const rows = db
    .prepare(`SELECT * FROM ws_${kind} WHERE project_id = ? AND deleted_at IS NULL ORDER BY ${order}`)
    .all(projectId);
  if (kind === "folders") return rows.map(shapeFolder);
  if (kind === "roadmaps") return rows.map(shapeRoadmap);
  if (kind === "milestones") return rows.map(shapeMilestone);
  if (kind === "brainstorms") return rows.map(shapeBrainstorm);
  if (kind === "brainstorm_ideas") return rows.map(shapeBrainstormIdea);
  return kind === "documents" ? rows.map(shapeDocumentMeta) : rows;
}

const PREFIX = {
  folders: "fd",
  boards: "bd",
  tasks: "tk",
  comments: "cm",
  documents: "dc",
  roadmaps: "rm",
  milestones: "ms",
  brainstorms: "bs",
  brainstorm_ideas: "bi",
};

function treeSiblings(db, projectId, parentId) {
  const kinds = Object.keys(TREE_TYPES);
  return Object.entries(TREE_TYPES).flatMap(([kind, spec]) => {
    const created = kind === "document" ? "created_at" : "0 AS created_at";
    const parent = parentId === null
      ? `(${spec.parent} IS NULL OR ${spec.parent} NOT IN (SELECT id FROM ws_folders WHERE project_id = ? AND deleted_at IS NULL))`
      : `${spec.parent} = ?`;
    return db.prepare(`SELECT id, project_id, ${spec.parent}, position, ${created} FROM ws_${spec.table} WHERE project_id = ? AND ${parent} AND deleted_at IS NULL`)
      .all(projectId, parentId ?? projectId).map((row) => ({ ...row, kind }));
  }).sort((left, right) => left.position - right.position ||
    kinds.indexOf(left.kind) - kinds.indexOf(right.kind) ||
    (right.created_at ?? 0) - (left.created_at ?? 0) || left.id.localeCompare(right.id));
}

function treeHeadPosition(db, projectId, parentId) {
  let minimum = 0;
  for (const spec of Object.values(TREE_TYPES)) {
    const parent = parentId === null
      ? `(${spec.parent} IS NULL OR ${spec.parent} NOT IN (SELECT id FROM ws_folders WHERE project_id = ? AND deleted_at IS NULL))`
      : `${spec.parent} = ?`;
    const row = db.prepare(`SELECT MIN(position) AS position FROM ws_${spec.table} WHERE project_id = ? AND ${parent} AND deleted_at IS NULL`)
      .get(projectId, parentId ?? projectId);
    if (row.position !== null) minimum = Math.min(minimum, row.position);
  }
  return minimum - 1;
}

function insert(db, kind, values) {
  const columns = {
    id: values.id ?? newId(PREFIX[kind] ?? "ws"),
    ...values,
    updated_at: values.updated_at ?? now(),
  };
  const tree = Object.values(TREE_TYPES).find((spec) => spec.table === kind);
  if (tree && !Number.isSafeInteger(columns.position)) {
    columns.position = treeHeadPosition(db, values.project_id, values[tree.parent] ?? null);
  }
  columns.seq = nextSeq(db);
  const keys = [...Object.keys(columns), "seq"];
  db.prepare(
    `INSERT INTO ws_${kind} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
  ).run(...keys.map((key) => columns[key]));
  return db.prepare(`SELECT * FROM ws_${kind} WHERE id = ?`).get(columns.id) ?? null;
}

function update(db, kind, id, fields) {
  const tree = Object.values(TREE_TYPES).find((spec) => spec.table === kind);
  if (tree && fields[tree.parent] !== undefined && !Number.isSafeInteger(fields.position)) {
    const current = db.prepare(`SELECT * FROM ws_${kind} WHERE id = ?`).get(id);
    if (current && current[tree.parent] !== fields[tree.parent]) {
      fields = { ...fields, position: treeHeadPosition(db, current.project_id, fields[tree.parent]) };
    }
  }
  const keys = Object.keys(fields).filter((key) => key !== "conflict");
  const seq = nextSeq(db);
  const assignments = [...keys.map((key) => `${key} = ?`), "updated_at = ?", "seq = ?"];
  const values = [...keys.map((key) => fields[key]), now(), seq, id];
  db.prepare(`UPDATE ws_${kind} SET ${assignments.join(", ")} WHERE id = ?`).run(...values);
  return db.prepare(`SELECT * FROM ws_${kind} WHERE id = ?`).get(id);
}

/** Soft-delete rows and give each its own seq, so the feed can page safely. */
function tombstone(db, table, where, params) {
  const rows = db
    .prepare(`SELECT id FROM ${table} WHERE ${where} AND deleted_at IS NULL`)
    .all(...params);
  if (rows.length === 0) return [];
  const at = now();
  const mark = db.prepare(
    `UPDATE ${table} SET deleted_at = ?, updated_at = ?, seq = ? WHERE id = ?`,
  );
  for (const row of rows) mark.run(at, at, nextSeq(db), row.id);
  return rows.map((row) => row.id);
}

function remove(db, kind, id) {
  const at = now();
  const seq = nextSeq(db);
  db.prepare(
    `UPDATE ws_${kind} SET deleted_at = ?, updated_at = ?, seq = ? WHERE id = ?`,
  ).run(at, at, seq, id);
}

function listMembers(db, projectId) {
  return db
    .prepare(
      `SELECT m.subject, m.role, m.joined_at AS joinedAt, s.email, s.name
       FROM ws_members m
       LEFT JOIN waitlist_signups s ON s.google_subject = m.subject
       WHERE m.project_id = ? AND m.deleted_at IS NULL
       ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 WHEN 'editor' THEN 2 ELSE 3 END,
                m.joined_at`,
    )
    .all(projectId);
}

/** Invitations nobody has answered yet: an address, a role, and nothing else. */
function listPendingInvites(db, projectId) {
  return db
    .prepare(
      `SELECT * FROM ws_invites
        WHERE project_id = ? AND status = 'pending'
        ORDER BY created_at DESC`,
    )
    .all(projectId)
    .map(shapeInvite);
}

/** The account a project already has at this address, or null. */
function memberSubjectForEmail(db, projectId, email) {
  const row = db
    .prepare(
      `SELECT m.subject
         FROM ws_members m
         JOIN waitlist_signups s ON s.google_subject = m.subject
        WHERE m.project_id = ? AND m.deleted_at IS NULL AND lower(s.email) = ?
        LIMIT 1`,
    )
    .get(projectId, email);
  return row?.subject ?? null;
}

/**
 * What an `assignee` string means.
 *
 * A member is referenced by their account subject. Someone who was invited but
 * has not accepted has no subject in this project yet, so a task points at the
 * address the invitation went to; `acceptInvite` rewrites those rows. An
 * address that already belongs to a member resolves to the subject here, so an
 * agent that read the address from the invitation never stores it.
 */
function resolveAssignee(db, projectId, value) {
  const raw = typeof value === "string" ? value.trim() : String(value);
  if (!raw) return null;
  const email = emailKey(raw);
  if (!email) return raw;
  return memberSubjectForEmail(db, projectId, email) ?? email;
}

/** The list a task holds, falling back to the single value from older rows. */
function taskAssignees(row) {
  let list = [];
  if (row.assignees) {
    try {
      const parsed = JSON.parse(row.assignees);
      if (Array.isArray(parsed)) {
        list = parsed
          .filter((value) => typeof value === "string" && value.trim())
          .map((value) => value.trim());
      }
    } catch {
      // A malformed row falls back to the legacy column.
    }
  }
  return list.length || !row.assignee ? list : [row.assignee];
}

function resolveAssignees(db, projectId, values) {
  const seen = new Set();
  const assignees = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const resolved = resolveAssignee(db, projectId, value);
    if (!resolved) continue;
    const key = resolved.includes("@") ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    assignees.push(resolved);
  }
  return assignees;
}

/**
 * Read a create/patch body's assignees.
 *
 * `assignees` is the current shape; `assignee` stays accepted so an older
 * window or the chat agent can still write one person. Returns `undefined`
 * when the input is invalid.
 */
function assigneesFrom(db, projectId, body, limits) {
  let values;
  if (body?.assignees !== undefined) {
    if (!Array.isArray(body.assignees)) return undefined;
    values = body.assignees;
  } else if (body?.assignee !== undefined) {
    values = body.assignee === null ? [] : [body.assignee];
  } else {
    return [];
  }
  if (values.length > (limits?.assigneesPerTask ?? 20)) return undefined;
  if (values.some((value) => typeof value !== "string")) return undefined;
  return resolveAssignees(db, projectId, values);
}

/**
 * Tasks that still point at an address whose person has since joined.
 *
 * Idempotent and only writes rows that actually change, so the first start
 * after this rule existed repairs the old rows (and tells every device through
 * the changes feed) and every later start does nothing. It also fills the
 * `assignees` column for rows written before it existed.
 */
/**
 * The old toolbar wrote `<span class="hook-color-red">`, `<mark>` and `<u>`.
 * The document dialect replaced them, so the stored text is rewritten once —
 * and again on any boot that finds a stale client wrote one back. `seq` and
 * `updated_at` move so every device converges; a document's `rev` moves too, so
 * an open editor is told the copy changed instead of overwriting it.
 */
function adoptMarkdownDirectives(db) {
  const targets = [
    { table: "ws_documents", column: "markdown", limit: LIMITS.documentBytes, revision: true },
    { table: "ws_tasks", column: "description", limit: LIMITS.documentBytes, revision: false },
    { table: "ws_comments", column: "body", limit: LIMITS.commentBytes, revision: false },
  ];
  const at = now();
  transaction(db, () => {
    for (const { table, column, limit, revision } of targets) {
      const rows = db
        .prepare(`SELECT id, ${column} AS value FROM ${table} WHERE deleted_at IS NULL`)
        .all();
      for (const row of rows) {
        const before = row.value;
        if (typeof before !== "string") continue;
        const after = rewriteLegacyMarkup(before);
        // A rewrite that would break the column's limit is left for the author.
        if (after === before || after.length > limit) continue;
        const sets = [`${column} = ?`, "updated_at = ?", "seq = ?"];
        if (revision) sets.push("rev = rev + 1");
        db.prepare(`UPDATE ${table} SET ${sets.join(", ")} WHERE id = ?`).run(
          after,
          at,
          nextSeq(db),
          row.id,
        );
      }
    }
  });
}

function adoptAssignees(db) {
  const rows = db
    .prepare(
      `SELECT id, project_id, assignee, assignees FROM ws_tasks
        WHERE deleted_at IS NULL`,
    )
    .all();
  if (rows.length === 0) return;
  const at = now();
  transaction(db, () => {
    for (const row of rows) {
      const before = taskAssignees(row);
      const after = resolveAssignees(db, row.project_id, before);
      if (
        JSON.stringify(before) === JSON.stringify(after) &&
        (row.assignee ?? null) === (after[0] ?? null)
      ) {
        continue;
      }
      db.prepare(
        "UPDATE ws_tasks SET assignee = ?, assignees = ?, updated_at = ?, seq = ? WHERE id = ?",
      ).run(after[0] ?? null, JSON.stringify(after), at, nextSeq(db), row.id);
    }
  });
}

/** Folders are the one table whose rows are not shaped by hand anywhere else. */
function shapeFolder(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    parentId: row.parent_id,
    name: row.name,
    position: row.position,
    updatedAt: row.updated_at,
    seq: row.seq,
  };
}

function shapeProject(row) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    owner: row.owner_subject,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    seq: row.seq,
  };
}

function shapeBoard(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    folderId: row.folder_id,
    name: row.name,
    description: row.description,
    columns: JSON.parse(row.columns),
    view: row.view ?? "table",
    views: row.views ? JSON.parse(row.views) : [],
    defaultView: row.default_view ?? null,
    position: row.position,
    updatedAt: row.updated_at,
    seq: row.seq,
  };
}

function shapeTask(row) {
  const assignees = taskAssignees(row);
  return {
    id: row.id,
    projectId: row.project_id,
    boardId: row.board_id,
    title: row.title,
    description: row.description,
    status: row.status,
    assignee: assignees[0] ?? null,
    assignees,
    fields: JSON.parse(row.fields),
    position: row.position,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    seq: row.seq,
  };
}

function shapeComment(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    taskId: row.task_id,
    author: row.author,
    authorKind: row.author_kind,
    viaChatId: row.via_chat_id,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    seq: row.seq,
  };
}

/** A listing keeps the revision, not the body. */
function shapeDocumentMeta(row) {
  const document = shapeDocument(row);
  return {
    ...document,
    markdown: undefined,
    bytes: typeof row.markdown === "string" ? row.markdown.length : 0,
  };
}

function shapeDocument(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    folderId: row.folder_id,
    position: row.position,
    title: row.title,
    markdown: row.markdown,
    rev: row.rev,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    seq: row.seq,
  };
}

function shapeRoadmap(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    folderId: row.folder_id,
    name: row.name,
    description: row.description,
    position: row.position,
    updatedAt: row.updated_at,
    seq: row.seq,
  };
}

function shapeBrainstorm(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    folderId: row.folder_id,
    name: row.name,
    description: row.description,
    position: row.position,
    updatedAt: row.updated_at,
    seq: row.seq,
  };
}

function shapeBrainstormIdea(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    brainstormId: row.brainstorm_id,
    text: row.text,
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    seq: row.seq,
  };
}

function shapeMilestone(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    roadmapId: row.roadmap_id,
    title: row.title,
    description: row.description,
    dueDate: row.due_date,
    status: ["planned", "active", "done"].includes(row.status) ? row.status : "planned",
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    seq: row.seq,
  };
}

function shapeInvite(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    email: row.email,
    role: row.role,
    invitedBy: row.invited_by,
    status: row.status,
    createdAt: row.created_at,
    respondedAt: row.responded_at,
    seq: row.seq,
  };
}

/** The changes feed carries tombstones, so clients can delete their copy. */
function shapeChange(row) {
  const change = {
    kind: row.kind,
    id: row.id,
    seq: row.seq,
    deleted: row.deleted_at != null,
    updatedAt: row.updated_at,
  };
  if (row.project_id) change.projectId = row.project_id;
  switch (row.kind) {
    case "project":
      Object.assign(change, shapeProject(row));
      // The feed selects these alongside the row; the window needs them to
      // know what it may do with the project it is looking at.
      if (row.member_role) change.role = row.member_role;
      if (row.is_mine !== undefined) change.mine = Boolean(row.is_mine);
      break;
    case "folder":
      Object.assign(change, {
        parentId: row.parent_id,
        name: row.name,
        position: row.position,
      });
      break;
    case "board":
      Object.assign(change, {
        folderId: row.folder_id,
        name: row.name,
        columns: row.columns ? JSON.parse(row.columns) : [],
        view: row.view ?? "table",
        views: row.views ? JSON.parse(row.views) : [],
        defaultView: row.default_view ?? null,
        position: row.position,
      });
      break;
    case "task": {
      const assignees = taskAssignees(row);
      Object.assign(change, {
        boardId: row.board_id,
        title: row.title,
        description: row.description,
        status: row.status,
        assignee: assignees[0] ?? null,
        assignees,
        fields: row.fields ? JSON.parse(row.fields) : {},
        position: row.position,
        createdBy: row.created_by,
        createdAt: row.created_at,
      });
      break;
    }
    case "comment":
      Object.assign(change, {
        taskId: row.task_id,
        body: row.body,
        author: row.author,
        authorKind: row.author_kind,
        viaChatId: row.via_chat_id,
      });
      break;
    case "document":
      Object.assign(change, {
        folderId: row.folder_id,
        position: row.position,
        createdAt: row.created_at,
        title: row.title,
        markdown: row.markdown,
        rev: row.rev,
        updatedBy: row.updated_by,
      });
      break;
    case "roadmap":
      Object.assign(change, {
        folderId: row.folder_id,
        name: row.name,
        description: row.description,
        position: row.position,
      });
      break;
    case "milestone":
      Object.assign(change, {
        roadmapId: row.roadmap_id,
        title: row.title,
        description: row.description,
        dueDate: row.due_date,
        status: ["planned", "active", "done"].includes(row.status) ? row.status : "planned",
        position: row.position,
      });
      break;
    case "brainstorm":
      Object.assign(change, {
        folderId: row.folder_id,
        name: row.name,
        description: row.description,
        position: row.position,
      });
      break;
    case "brainstorm_idea":
      Object.assign(change, {
        brainstormId: row.brainstorm_id,
        text: row.text,
        position: row.position,
      });
      break;
    case "member":
      Object.assign(change, { subject: row.subject, role: row.role });
      if (row.member_email) change.email = row.member_email;
      if (row.member_name) change.name = row.member_name;
      break;
    case "invite":
      Object.assign(change, {
        email: row.email,
        role: row.role,
        status: row.status,
      });
      break;
    default:
      break;
  }
  return change;
}

// ── Board columns ─────────────────────────────────────────────────────────────

function defaultStatus(columns) {
  const status = columns.find((column) => column.type === "status");
  return status?.options?.[0]?.id ?? "";
}

/** `undefined` = invalid, `null` = the column is gone (keep the old value). */
function normaliseStatus(columns, value, current) {
  if (value === undefined || value === null) return current;
  const status = columns.find((column) => column.type === "status");
  if (!status) return "";
  if (typeof value !== "string" || !status.options.some((option) => option.id === value)) {
    return undefined;
  }
  return value;
}

export function validateFields(columns, raw) {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const allowed = new Map(
    columns.filter((column) => column.type !== "status").map((column) => [column.id, column]),
  );
  const values = {};
  for (const [key, value] of Object.entries(raw)) {
    const column = allowed.get(key);
    if (!column) return undefined;
    if (value === null || value === "") {
      values[key] = null;
      continue;
    }
    switch (column.type) {
      case "number":
        if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
        values[key] = value;
        break;
      case "progress":
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
          return undefined;
        }
        values[key] = value;
        break;
      case "checkbox":
        if (typeof value !== "boolean") return undefined;
        values[key] = value;
        break;
      case "date":
        if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
        values[key] = value;
        break;
      case "datetime":
        if (typeof value !== "string" || value.length > 40) return undefined;
        values[key] = value;
        break;
      case "daterange": {
        if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
        const start = typeof value.start === "string" ? value.start : "";
        const end = typeof value.end === "string" ? value.end : "";
        if (start && !/^\d{4}-\d{2}-\d{2}$/.test(start)) return undefined;
        if (end && !/^\d{4}-\d{2}-\d{2}$/.test(end)) return undefined;
        values[key] = { start, end };
        break;
      }
      case "person":
        values[key] = String(value).slice(0, 64);
        break;
      case "select":
        if (typeof value !== "string" || !column.options.some((option) => option.id === value)) {
          return undefined;
        }
        values[key] = value;
        break;
      case "multiselect": {
        if (!Array.isArray(value)) return undefined;
        const options = new Set(column.options.map((option) => option.id));
        const picked = [...new Set(value.filter((entry) => typeof entry === "string"))];
        if (!picked.every((entry) => options.has(entry))) return undefined;
        values[key] = picked;
        break;
      }
      case "longtext":
        if (typeof value !== "string" || value.length > 20_000) return undefined;
        values[key] = value;
        break;
      case "url":
      case "email":
      case "phone":
      case "text":
      default:
        if (typeof value !== "string" || value.length > 2000) return undefined;
        values[key] = value;
        break;
    }
  }
  return values;
}

const normaliseFields = (columns, raw) => validateFields(columns, raw ?? {});
