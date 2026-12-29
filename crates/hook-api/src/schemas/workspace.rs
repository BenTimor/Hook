//! Hook Workspace: projects, boards, tasks, documents, roadmaps and brainstorms.
//!
//! Schemas only: what a function takes and returns. The code that runs one
//! stays in `hook-core`, next to the data it reads.

use serde_json::{json, Value};

/// The tool schemas the chat agent sees when Workspace is available.
///
/// One tool per noun with an `action`, rather than 30 verbs: the prompt stays
/// small and the model only has to learn the shape of four ideas — project,
/// board, task, document — plus the people in them.
pub fn definitions() -> Vec<Value> {
    vec![
        tool(
            "workspace_projects",
            "Hook Workspace projects: the containers that hold boards, documents and people. List them first when a request names a project you have not seen; the ids come from here.",
            json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "get", "create", "update", "delete"] },
                    "project": { "type": "string", "description": "Project id (wp_…)." },
                    "name": { "type": "string", "description": "Project name, 80 characters at most." },
                    "description": { "type": "string" }
                },
                "required": ["action"]
            }),
            json!({
              "actions": {
                "list": {
                  "returns": {
                    "type": "object",
                    "note": "The account's projects.",
                    "fields": [
                      {
                        "name": "projects",
                        "type": "array",
                        "note": "Every project the signed-in account belongs to, most recently updated first; empty array when none. Shape: array of {id: string, name: string, description: string, owner: string, mine: boolean, role: string, createdAt: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [],
                  "notes": [
                    "Includes every project the account is a member of, not only the ones it owns; `mine` is true only for the owner; `owner` is the owner's account subject."
                  ]
                },
                "get": {
                  "returns": {
                    "type": "object",
                    "note": "Never produced today: the workspace service has no GET /projects/{id} route, so this action always fails with the generic refusal.",
                    "fields": []
                  },
                  "errors": [
                    "The workspace service refused that request. — GET /projects/{id} is not a service route, so the 404 body {\"error\":\"not_found\"} carries no error.message to pass through."
                  ],
                  "notes": [
                    "Read the project through `list` instead (it includes the id, role, owner and timestamps)."
                  ]
                },
                "create": {
                  "returns": {
                    "type": "object",
                    "note": "The created project.",
                    "fields": [
                      {
                        "name": "project",
                        "type": "object",
                        "note": "The new project from POST /projects: {id, name, description, owner: true (a boolean here, not a subject), role: \"owner\", createdAt, updatedAt, seq}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"name\". — name is absent or blank.",
                    "Give the project a name (80 characters at most). — the trimmed name is empty or over 80 characters.",
                    "That description is too long. — description is over 2000 characters.",
                    "You have reached the project limit. — the account already owns 200 live projects."
                  ],
                  "notes": [
                    "Only `name` and `description` are sent; an omitted description becomes an empty string."
                  ]
                },
                "update": {
                  "returns": {
                    "type": "object",
                    "note": "The updated project.",
                    "fields": [
                      {
                        "name": "project",
                        "type": "object",
                        "note": "The updated project. Shape: {id: string, name: string, description: string, owner: string, createdAt: number, updatedAt: number, seq: number, role: string}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank.",
                    "Give the project a name (80 characters at most). — a provided name is empty or over 80 characters.",
                    "That description is too long. — description is over 2000 characters."
                  ],
                  "notes": [
                    "Sends only the fields given, so an omitted name or description is left unchanged.",
                    "Needs the editor role or higher; a viewer gets the shared permission refusal.",
                    "Unlike create, `owner` here is the owner's account subject (a string)."
                  ]
                },
                "delete": {
                  "returns": {
                    "type": "object",
                    "note": "Acknowledgement that the request was applied.",
                    "fields": [
                      {
                        "name": "ok",
                        "type": "boolean",
                        "note": "Always true."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank."
                  ],
                  "notes": [
                    "Owner only (the service's deleteProject action needs the owner role).",
                    "Soft-deletes the project and its board preferences; it disappears from every member's list."
                  ]
                }
              },
              "errors": [
                "Missing \"action\". — action is absent or not a string.",
                "Unknown action: {action} — not one of the actions this tool accepts.",
                "Sign in to use Hook Workspace. — no account token is stored on the machine running the script.",
                "Sign in to Hook to use this endpoint. — the service received no bearer token.",
                "This Hook session is no longer valid. Sign in again. — the service does not recognize the token.",
                "This Hook session was signed out. Sign in again. — the token was revoked or expired.",
                "Hook is not enabled for this account. Contact us if you think this is a mistake. — the account is not approved.",
                "You are not a member of this project. — the signed-in account has no live membership in the project.",
                "You do not have permission to do that. — the account's role is below what this action needs (viewer reads, editor writes, manager invites viewers/editors, owner deletes the project).",
                "That item no longer exists. — the id is missing, deleted or belongs to nothing the service serves.",
                "That item is a {kind}, not a {expected}. — the id names a different kind of item (for example a task instead of a board).",
                "Could not reach the workspace service: {error} — the request failed or timed out (30 s).",
                "The workspace service refused that request. — the service answered an error without a message (for example a 404 route)."
              ],
              "notes": [
                "Acts as the signed-in person with their account token; the account service enforces their real role in the project on every request. Ownership can never be transferred from these tools.",
                "The same on the desktop app, the phone, Hook Workspace's chat dock and Hook Browser's dock: the app talks to the account service directly. On a remote machine named on execute_code the script uses that machine's account token, so it works the same.",
                "A refusal is returned as the JSON object {\"error\": \"...\"}; inside a script the host throws it as an Error whose message is that sentence.",
                "In Hook Web (a browser tab) the tab's host sends workspace.projects to a bare GET /api/ws/projects (no action or arguments are carried), so only the project list is reachable there."
              ]
            }),
        ),
        tool(
            "workspace_folders",
            "Folders inside a project. They only organize things for the user; nothing depends on them.",
            json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "create", "update", "delete"] },
                    "project": { "type": "string" },
                    "folder": { "type": "string", "description": "Folder id (fd_…)." },
                    "name": { "type": "string" },
                    "parent": { "type": "string", "description": "Parent folder id, or omit for the project root." },
                    "position": { "type": "integer" }
                },
                "required": ["action"]
            }),
            json!({
              "actions": {
                "list": {
                  "returns": {
                    "type": "object",
                    "note": "The project's folders.",
                    "fields": [
                      {
                        "name": "folders",
                        "type": "array",
                        "note": "Folders in the project ordered by position then updated_at; empty array when none. Shape: array of {id: string, projectId: string, parentId: string | null, name: string, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank."
                  ],
                  "notes": [
                    "Folders only organize items for people; nothing else depends on them."
                  ]
                },
                "create": {
                  "returns": {
                    "type": "object",
                    "note": "The created folder.",
                    "fields": [
                      {
                        "name": "folder",
                        "type": "object",
                        "note": "The created folder. Shape: {id: string, projectId: string, parentId: string | null, name: string, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank.",
                    "Missing \"name\". — name is absent or blank.",
                    "Give the folder a name (80 characters at most). — the trimmed name is empty or over 80 characters.",
                    "That parent folder does not exist. — `parent` is not a live folder in this project."
                  ],
                  "notes": [
                    "An omitted `parent` creates the folder at the project root; `position` is sent only when given as an integer."
                  ]
                },
                "update": {
                  "returns": {
                    "type": "object",
                    "note": "The updated folder.",
                    "fields": [
                      {
                        "name": "folder",
                        "type": "object",
                        "note": "The updated folder. Shape: {id: string, projectId: string, parentId: string | null, name: string, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"folder\". — folder is absent or blank.",
                    "Give the folder a name (80 characters at most). — a provided name is empty or over 80 characters.",
                    "A folder cannot contain itself. — parent equals the folder's own id."
                  ],
                  "notes": [
                    "Sends only the fields given (name, parent, position); a blank `parent` is ignored, so this tool cannot move a folder back to the project root.",
                    "The service checks only parent == itself on this route; it does not check deeper cycles here."
                  ]
                },
                "delete": {
                  "returns": {
                    "type": "object",
                    "note": "Acknowledgement that the request was applied.",
                    "fields": [
                      {
                        "name": "ok",
                        "type": "boolean",
                        "note": "Always true."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"folder\". — folder is absent or blank."
                  ],
                  "notes": [
                    "Permanent for everyone: deleting a folder deletes everything it holds — nested folders, boards with their tasks and comments, documents, roadmaps with milestones, brainstorms with ideas."
                  ]
                }
              },
              "errors": [
                "Missing \"action\". — action is absent or not a string.",
                "Unknown action: {action} — not one of the actions this tool accepts.",
                "Sign in to use Hook Workspace. — no account token is stored on the machine running the script.",
                "Sign in to Hook to use this endpoint. — the service received no bearer token.",
                "This Hook session is no longer valid. Sign in again. — the service does not recognize the token.",
                "This Hook session was signed out. Sign in again. — the token was revoked or expired.",
                "Hook is not enabled for this account. Contact us if you think this is a mistake. — the account is not approved.",
                "You are not a member of this project. — the signed-in account has no live membership in the project.",
                "You do not have permission to do that. — the account's role is below what this action needs (viewer reads, editor writes, manager invites viewers/editors, owner deletes the project).",
                "That item no longer exists. — the id is missing, deleted or belongs to nothing the service serves.",
                "That item is a {kind}, not a {expected}. — the id names a different kind of item (for example a task instead of a board).",
                "Could not reach the workspace service: {error} — the request failed or timed out (30 s).",
                "The workspace service refused that request. — the service answered an error without a message (for example a 404 route)."
              ],
              "notes": [
                "Acts as the signed-in person with their account token; the account service enforces their real role in the project on every request. Ownership can never be transferred from these tools.",
                "The same on the desktop app, the phone, Hook Workspace's chat dock and Hook Browser's dock: the app talks to the account service directly. On a remote machine named on execute_code the script uses that machine's account token, so it works the same.",
                "A refusal is returned as the JSON object {\"error\": \"...\"}; inside a script the host throws it as an Error whose message is that sentence.",
                "In Hook Web (a browser tab) the tab's host refuses workspace.folders with: This Workspace call is not available in a browser tab yet. The desktop app serves it."
              ]
            }),
        ),
        tool(
            "workspace_boards",
            "Boards hold the tasks. A board has typed columns: exactly one `status` column (whose options are the columns of the board view) and any of text, number, date, select, person. Read a board before adding tasks so you use its real column ids. A board also has personal **views** — a preset of filters and hidden columns for this person — and shared project views. Use `views` to read them, `create_view` / `update_view` / `delete_view` to change one, `share_view` to make the same view visible to project members without copying it, `set_view_visibility` to make it personal or project-visible (only its owner can do this), and `set_default_view` for a shared view only. `create_view` defaults to `scope: \"personal\"`; use `scope: \"project\"` only when the user asks to share it. A board default is set by a manager or owner. Pass `view: \"none\"` to set_default_view to clear it.",
            json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "get", "create", "update", "delete", "views", "create_view", "update_view", "delete_view", "share_view", "set_view_visibility", "set_default_view"] },
                    "project": { "type": "string" },
                    "board": { "type": "string", "description": "Board id (bd_…)." },
                    "name": { "type": "string", "description": "Board name, or the name of the view being created or renamed." },
                    "description": { "type": "string" },
                    "folder": { "type": "string" },
                    "columns": {
                        "type": "array",
                        "description": "The board's columns. Each is {name, type, options?}. One type may be \"status\"; its options become the kanban columns.",
                        "items": { "type": "object" }
                    },
                    "view": { "type": "string", "description": "A view id (vw_…) or its name, for update_view, delete_view, share_view, set_view_visibility and set_default_view." },
                    "views": { "type": "array", "items": { "type": "object" }, "description": "For create/update: the board's saved views in full. Prefer the view actions." },
                    "defaultView": { "type": "string", "description": "For create/update: the view id the board opens on, or null." },
                    "filters": { "type": "array", "items": { "type": "object" }, "description": "For create_view / update_view: filter rules. Each is {field, op, value}. `field` is a column id or \"title\" (the task title is the only free-text search; descriptions are not searched). `op` is is, is_not, contains, not_contains, gt, lt, between, empty or not_empty. Dates accept ISO dates or @today, @this_week, @last_7_days, @next_7_days. `value` is a string or an array of strings (any of); omit it for empty/not_empty. Rules combine with AND." },
                    "hiddenColumns": { "type": "array", "items": { "type": "string" }, "description": "For create_view / update_view: column ids this view hides. Omit to show every column." },
                    "columnOrder": { "type": "array", "items": { "type": "string" }, "description": "For create_view / update_view: this person's display order of column ids." },
                    "sort": { "type": "object", "description": "For create_view / update_view: one sort key, {field, direction}. direction is asc or desc; null means manual order." },
                    "groupBy": { "type": "string", "description": "For create_view / update_view: a status or select column id, or null." },
                    "layout": { "type": "string", "enum": ["table", "board"], "description": "For create_view / update_view: the view's layout." },
                    "scope": { "type": "string", "enum": ["personal", "project"], "description": "For create_view: personal by default. project shares it with everyone and requires editor." },
                    "visibility": { "type": "string", "enum": ["private", "project"], "description": "For set_view_visibility: private means only the view owner; project means project members. Only the view owner may change this, and the id is preserved." },
                    "makeDefault": { "type": "boolean", "description": "For a project view: make it the board's default. A personal view cannot be the default; share it first." }
                },
                "required": ["action"]
            }),
            json!({
              "actions": {
                "list": {
                  "returns": {
                    "type": "object",
                    "note": "The project's boards.",
                    "fields": [
                      {
                        "name": "boards",
                        "type": "array",
                        "note": "Boards in the project ordered by position then updated_at; empty array when none. Shape: array of {id: string, projectId: string, folderId: string | null, name: string, description: string, columns: array, view: string, views: array, defaultView: string | null, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank."
                  ],
                  "notes": [
                    "Each board row carries its shared views and default view id; personal views are only in the `views` action."
                  ]
                },
                "get": {
                  "returns": {
                    "type": "object",
                    "note": "The board row.",
                    "fields": [
                      {
                        "name": "board",
                        "type": "object",
                        "note": "The board row. Shape: {id: string, projectId: string, folderId: string | null, name: string, description: string, columns: array, view: string, views: array, defaultView: string | null, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"board\". — board is absent or blank."
                  ],
                  "notes": []
                },
                "create": {
                  "returns": {
                    "type": "object",
                    "note": "The created board.",
                    "fields": [
                      {
                        "name": "board",
                        "type": "object",
                        "note": "The created board. Shape: {id: string, projectId: string, folderId: string | null, name: string, description: string, columns: array, view: string, views: array, defaultView: string | null, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank.",
                    "Missing \"name\". — name is absent or blank.",
                    "Only a manager or owner can set the board's default view. — a non-manager sent `defaultView`.",
                    "Give the board a name (80 characters at most). — the trimmed name is empty or over 80 characters.",
                    "That description is too long. — description is over 2000 characters.",
                    "Those columns are not valid. — a column has no name/type, an unknown type, more than one status column or more than 24 columns.",
                    "Those views are not valid. — a view is unnamed, has a bad filter or more than 40 views.",
                    "That default view is not on this board. — defaultView is not one of the board's view ids."
                  ],
                  "notes": [
                    "Without `columns` the service creates a Status (To do / In progress / Done) column and an Assignee (person) column.",
                    "`columns`, `views`, `defaultView` and `folder` (sent as folderId) are included only when given."
                  ]
                },
                "update": {
                  "returns": {
                    "type": "object",
                    "note": "The updated board.",
                    "fields": [
                      {
                        "name": "board",
                        "type": "object",
                        "note": "The updated board. Shape: {id: string, projectId: string, folderId: string | null, name: string, description: string, columns: array, view: string, views: array, defaultView: string | null, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"board\". — board is absent or blank.",
                    "Only a manager or owner can set the board's default view. — a non-manager sent defaultView.",
                    "Only a manager or owner can remove the board's default view. — a non-manager's views write dropped the default.",
                    "Give the board a name (80 characters at most). — a provided name is empty or over 80 characters.",
                    "That description is too long. — description is over 2000 characters.",
                    "Those columns are not valid. — a column has no name/type, an unknown type, more than one status column or more than 24 columns.",
                    "That view is not supported. — view is not table or board.",
                    "Those views are not valid. — a view is unnamed, has a bad filter or more than 40 views.",
                    "Only the view owner can delete a view. — a views write dropped someone else's shared view.",
                    "Change a private view's visibility instead of copying its identity. — a views write introduced an id that belongs to someone's private view.",
                    "That default view is not on this board. — defaultView is not one of the board's view ids."
                  ],
                  "notes": [
                    "Sends only the fields given; name, description, folder, columns, views and defaultView are each optional.",
                    "When a column is removed, the service prunes stale filter rules, hidden ids, order, sort and group from saved views.",
                    "The tool does not send the board's `view` field, so its table/board layout cannot be changed from here."
                  ]
                },
                "delete": {
                  "returns": {
                    "type": "object",
                    "note": "Acknowledgement that the request was applied.",
                    "fields": [
                      {
                        "name": "ok",
                        "type": "boolean",
                        "note": "Always true."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"board\". — board is absent or blank."
                  ],
                  "notes": [
                    "Deletes the board's tasks, their comments and every personal view state for the board."
                  ]
                },
                "views": {
                  "returns": {
                    "type": "object",
                    "note": "The board's shared and personal views together.",
                    "fields": [
                      {
                        "name": "board",
                        "type": "string",
                        "note": "The board id that was read."
                      },
                      {
                        "name": "name",
                        "type": "string",
                        "note": "The board's name."
                      },
                      {
                        "name": "views",
                        "type": "array",
                        "note": "The board's shared (project-visible) views in stored order; empty array when none. Shape: array of {id: string, name: string, filters: array, hiddenColumns: array, owner: string, columnOrder?: array, sort?: object | null, groupBy?: string | null, layout?: string}."
                      },
                      {
                        "name": "personalViews",
                        "type": "array",
                        "note": "The signed-in person's private views for this board; empty array when none. Shape: array of {id: string, name: string, filters: array, hiddenColumns: array, owner: string, columnOrder?: array, sort?: object | null, groupBy?: string | null, layout?: string}."
                      },
                      {
                        "name": "defaultView",
                        "type": "string | null",
                        "note": "The shared view id the board opens on, or null when no default is set."
                      },
                      {
                        "name": "active",
                        "type": "object",
                        "note": "The person's active view for this board. Shape: {viewId: string | null}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"board\". — board is absent or blank."
                  ],
                  "notes": [
                    "Reads GET /boards/{board} and GET /boards/{board}/prefs?views=2; the board row itself is not returned."
                  ]
                },
                "create_view": {
                  "returns": {
                    "type": "object",
                    "note": "A shared view (scope project or shared) answers {board} from PATCH /boards/{board} (also after makeDefault); a personal view answers the preference save {state, rev, viewer, viewActions, board}.",
                    "fields": [
                      {
                        "name": "board",
                        "type": "object",
                        "note": "The board after the change (both branches return it). Shape: {id: string, projectId: string, folderId: string | null, name: string, description: string, columns: array, view: string, views: array, defaultView: string | null, position: number, updatedAt: number, seq: number}."
                      },
                      {
                        "name": "state",
                        "type": "object",
                        "note": "The saved personal board state. Present only when the new view is personal (scope personal); absent when scope is project/shared. Shape: {active: object, working: object, views: array, allTasks?: object}.",
                        "optional": true
                      },
                      {
                        "name": "rev",
                        "type": "number",
                        "note": "The new personal state revision. Present only in the personal branch.",
                        "optional": true
                      },
                      {
                        "name": "viewer",
                        "type": "string",
                        "note": "Account subject of the signed-in person. Present only in the personal branch.",
                        "optional": true
                      },
                      {
                        "name": "viewActions",
                        "type": "boolean",
                        "note": "Always true. Present only in the personal branch.",
                        "optional": true
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"board\". — board is absent or blank.",
                    "Missing \"name\". — name is absent or blank.",
                    "\"filters\" must be a list of rules. — filters is not an array.",
                    "This board already has 40 shared views; delete one first. — the shared list is full.",
                    "This board already has a shared view called \"{name}\". — duplicate shared view name.",
                    "View scope must be personal or project. — scope is not personal, project or shared.",
                    "A personal view cannot be the board default; share it first. — makeDefault was true with scope personal.",
                    "You already have 40 personal views on this board; delete one first. — the personal list is full.",
                    "You already have a personal view called \"{name}\". — duplicate personal view name.",
                    "Those views are not valid. — the service refused the shared views list.",
                    "Only a manager or owner can set the board's default view. — makeDefault on a shared view without the manager/owner role.",
                    "This board view changed on another device. Reload before saving. — the personal prefs rev moved during the call.",
                    "That board state is too large. — the saved personal state exceeds 128 KB.",
                    "Those view settings are not valid. — the service refused the settings."
                  ],
                  "notes": [
                    "`scope` defaults to personal; only the exact values \"project\" or \"shared\" create a shared view — any other non-personal value is refused.",
                    "A personal view gets an id starting pv_; a shared view gets vw_.",
                    "filters, hiddenColumns, columnOrder, sort, groupBy and layout are copied into the view when given.",
                    "Needs the editor role for a shared view; a personal view only saves the caller's own board state (any member may)."
                  ]
                },
                "update_view": {
                  "returns": {
                    "type": "object",
                    "note": "The PATCH /boards/{board}/views/{view} answer {state, rev, viewer, viewActions, board}, or just {board} when a shared view was also made the default.",
                    "fields": [
                      {
                        "name": "board",
                        "type": "object",
                        "note": "The board after the change. Shape: {id: string, projectId: string, folderId: string | null, name: string, description: string, columns: array, view: string, views: array, defaultView: string | null, position: number, updatedAt: number, seq: number}."
                      },
                      {
                        "name": "state",
                        "type": "object",
                        "note": "The saved personal board state. Present when a personal view was updated or a shared view was updated without makeDefault; absent when makeDefault returned PATCH /boards/{board}'s {board} instead. Shape: {active: object, working: object, views: array, allTasks?: object}.",
                        "optional": true
                      },
                      {
                        "name": "rev",
                        "type": "number",
                        "note": "The new personal state revision. Present with state.",
                        "optional": true
                      },
                      {
                        "name": "viewer",
                        "type": "string",
                        "note": "Account subject of the signed-in person. Present with state.",
                        "optional": true
                      },
                      {
                        "name": "viewActions",
                        "type": "boolean",
                        "note": "Always true. Present with state.",
                        "optional": true
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"board\". — board is absent or blank.",
                    "Missing \"view\". — view is absent or blank.",
                    "\"filters\" must be a list of rules. — filters is not an array (personal branch).",
                    "This board has no view called \"{reference}\" (it has none yet). — the board has no personal or shared views.",
                    "This board has no view called \"{reference}\". Its views are: {names}. — the reference matched no view id or case-insensitive name.",
                    "This view changed before the action. Try again. — the personal prefs rev or shared view rev moved during the call.",
                    "That view is no longer available. — the view id disappeared from the board.",
                    "Those view settings are not valid. — the service refused the fields.",
                    "Only editors can publish or edit a shared view. — a viewer tried to update a shared view.",
                    "Only the view owner can change its visibility or delete it. — the service refused a visibility/delete change.",
                    "This visibility already has 40 views. Delete one first. — the target scope is full.",
                    "Those views are not valid. — the service refused the shared views list.",
                    "Only a manager or owner can set the board's default view. — makeDefault without the manager/owner role."
                  ],
                  "notes": [
                    "A reference matching a personal view (id or case-insensitive name) updates that personal view and saves the preferences; otherwise it updates a shared view by id or name.",
                    "Fields copied when present: name, filters, hiddenColumns, columnOrder, sort, groupBy, layout.",
                    "The service only restricts visibility changes and deletion to the view's owner; an editor may update a shared view's settings."
                  ]
                },
                "share_view": {
                  "returns": {
                    "type": "object",
                    "note": "The PATCH /boards/{board}/views/{view} answer after moving the view into project scope.",
                    "fields": [
                      {
                        "name": "board",
                        "type": "object",
                        "note": "The board after the change. Shape: {id: string, projectId: string, folderId: string | null, name: string, description: string, columns: array, view: string, views: array, defaultView: string | null, position: number, updatedAt: number, seq: number}."
                      },
                      {
                        "name": "state",
                        "type": "object",
                        "note": "The saved personal board state after the view moved into project scope. Shape: {active: object, working: object, views: array, allTasks?: object}."
                      },
                      {
                        "name": "rev",
                        "type": "number",
                        "note": "The new personal state revision."
                      },
                      {
                        "name": "viewer",
                        "type": "string",
                        "note": "Account subject of the signed-in person."
                      },
                      {
                        "name": "viewActions",
                        "type": "boolean",
                        "note": "Always true."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"board\". — board is absent or blank.",
                    "Missing \"view\". — view is absent or blank.",
                    "This board has no view called \"{reference}\" (it has none yet).",
                    "This board has no view called \"{reference}\". Its views are: {names}.",
                    "Only the view owner can change its visibility or delete it. — the caller is not the view's creator.",
                    "Only editors can publish or edit a shared view. — a viewer tried to share.",
                    "This view changed before the action. Try again. — the personal prefs rev or shared view rev moved during the call.",
                    "That view is no longer available. — the view id disappeared from the board.",
                    "Those view settings are not valid. — the service refused the settings.",
                    "This visibility already has 40 views. Delete one first. — the shared list is full."
                  ],
                  "notes": [
                    "Changes the same view's visibility to project without copying: its id, owner, settings and selection are preserved.",
                    "The reference may be a personal or shared view (id or case-insensitive name)."
                  ]
                },
                "set_view_visibility": {
                  "returns": {
                    "type": "object",
                    "note": "The PATCH /boards/{board}/views/{view} answer.",
                    "fields": [
                      {
                        "name": "board",
                        "type": "object",
                        "note": "The board after the change. Shape: {id: string, projectId: string, folderId: string | null, name: string, description: string, columns: array, view: string, views: array, defaultView: string | null, position: number, updatedAt: number, seq: number}."
                      },
                      {
                        "name": "state",
                        "type": "object",
                        "note": "The saved personal board state after the visibility change. Shape: {active: object, working: object, views: array, allTasks?: object}."
                      },
                      {
                        "name": "rev",
                        "type": "number",
                        "note": "The new personal state revision."
                      },
                      {
                        "name": "viewer",
                        "type": "string",
                        "note": "Account subject of the signed-in person."
                      },
                      {
                        "name": "viewActions",
                        "type": "boolean",
                        "note": "Always true."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"board\". — board is absent or blank.",
                    "Missing \"view\". — view is absent or blank.",
                    "Missing \"visibility\". — visibility is absent or blank.",
                    "Choose private or project visibility. — visibility is not \"private\" or \"project\".",
                    "This board has no view called \"{reference}\" (it has none yet).",
                    "This board has no view called \"{reference}\". Its views are: {names}.",
                    "Only the view owner can change its visibility or delete it. — the caller is not the view's creator.",
                    "Only editors can publish or edit a shared view. — a viewer tried to make a view project-visible.",
                    "This view changed before the action. Try again. — the personal prefs rev or shared view rev moved during the call.",
                    "That view is no longer available. — the view id disappeared from the board.",
                    "Those view settings are not valid. — the service refused the settings.",
                    "This visibility already has 40 views. Delete one first. — the target scope is full."
                  ],
                  "notes": [
                    "Only the view's creator may change visibility — even a project owner cannot change someone else's view.",
                    "Locking a view to private clears the board default when that view was the default.",
                    "A personal view can only stay private; a shared view can go back to private (it moves into the caller's personal state)."
                  ]
                },
                "delete_view": {
                  "returns": {
                    "type": "object",
                    "note": "The PATCH /boards/{board}/views/{view} answer with remove: true.",
                    "fields": [
                      {
                        "name": "board",
                        "type": "object",
                        "note": "The board after the removal. Shape: {id: string, projectId: string, folderId: string | null, name: string, description: string, columns: array, view: string, views: array, defaultView: string | null, position: number, updatedAt: number, seq: number}."
                      },
                      {
                        "name": "state",
                        "type": "object",
                        "note": "The saved personal board state after the removal. Shape: {active: object, working: object, views: array, allTasks?: object}."
                      },
                      {
                        "name": "rev",
                        "type": "number",
                        "note": "The new personal state revision."
                      },
                      {
                        "name": "viewer",
                        "type": "string",
                        "note": "Account subject of the signed-in person."
                      },
                      {
                        "name": "viewActions",
                        "type": "boolean",
                        "note": "Always true."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"board\". — board is absent or blank.",
                    "Missing \"view\". — view is absent or blank.",
                    "This board has no view called \"{reference}\" (it has none yet).",
                    "This board has no view called \"{reference}\". Its views are: {names}.",
                    "Only the view owner can change its visibility or delete it. — the caller is not the view's creator.",
                    "This view changed before the action. Try again. — the personal prefs rev or shared view rev moved during the call.",
                    "That view is no longer available. — the view id disappeared from the board.",
                    "Those view settings are not valid. — the service refused the settings."
                  ],
                  "notes": [
                    "Looks in the personal views plus shared views by default, or only shared views when scope is project/shared.",
                    "Deleting the default view also clears the board's default; deleting the active view clears active."
                  ]
                },
                "set_default_view": {
                  "returns": {
                    "type": "object",
                    "note": "The updated board.",
                    "fields": [
                      {
                        "name": "board",
                        "type": "object",
                        "note": "The board after defaultView was set or cleared. Shape: {id: string, projectId: string, folderId: string | null, name: string, description: string, columns: array, view: string, views: array, defaultView: string | null, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"board\". — board is absent or blank.",
                    "Missing \"view\". — view is absent or blank.",
                    "This board has no view called \"{reference}\" (it has none yet).",
                    "This board has no view called \"{reference}\". Its views are: {names}.",
                    "A personal view cannot be the board default; share it first. — view is the id of a personal view.",
                    "Only a manager or owner can set the board's default view. — the caller is an editor or viewer.",
                    "That default view is not on this board. — the service did not find the id among the shared views."
                  ],
                  "notes": [
                    "Pass view \"none\", \"all\" or \"off\" to clear the default; any other value must be a shared view id or name.",
                    "Needs the manager or owner role (checked by the service when defaultView is sent)."
                  ]
                }
              },
              "errors": [
                "Missing \"action\". — action is absent or not a string.",
                "Unknown action: {action} — not one of the actions this tool accepts.",
                "Sign in to use Hook Workspace. — no account token is stored on the machine running the script.",
                "Sign in to Hook to use this endpoint. — the service received no bearer token.",
                "This Hook session is no longer valid. Sign in again. — the service does not recognize the token.",
                "This Hook session was signed out. Sign in again. — the token was revoked or expired.",
                "Hook is not enabled for this account. Contact us if you think this is a mistake. — the account is not approved.",
                "You are not a member of this project. — the signed-in account has no live membership in the project.",
                "You do not have permission to do that. — the account's role is below what this action needs (viewer reads, editor writes, manager invites viewers/editors, owner deletes the project).",
                "That item no longer exists. — the id is missing, deleted or belongs to nothing the service serves.",
                "That item is a {kind}, not a {expected}. — the id names a different kind of item (for example a task instead of a board).",
                "Could not reach the workspace service: {error} — the request failed or timed out (30 s).",
                "The workspace service refused that request. — the service answered an error without a message (for example a 404 route)."
              ],
              "notes": [
                "Acts as the signed-in person with their account token; the account service enforces their real role in the project on every request. Ownership can never be transferred from these tools.",
                "The same on the desktop app, the phone, Hook Workspace's chat dock and Hook Browser's dock: the app talks to the account service directly. On a remote machine named on execute_code the script uses that machine's account token, so it works the same.",
                "A refusal is returned as the JSON object {\"error\": \"...\"}; inside a script the host throws it as an Error whose message is that sentence.",
                "In Hook Web (a browser tab) the tab's host sends workspace.boards to a bare GET /api/ws/boards (no action or arguments are carried); the workspace service has no such route, so use the desktop app, phone or Hook Browser's dock instead."
              ]
            }),
        ),
        tool(
            "workspace_tasks",
            "Tasks on a board: title, Markdown description, status, assignees and custom column values. Create several in one turn when the user asks for a list of work. `list` can narrow the board: pass `view` (a saved view id or name), `filters` (your own rules), or `search` (a phrase in the title). A filtered list also reports `total` and `shown`, so you can tell a partial answer from the whole board.",
            json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "get", "create", "update", "delete"] },
                    "board": { "type": "string", "description": "Board id, for list and create." },
                    "task": { "type": "string", "description": "Task id (tk_…)." },
                    "title": { "type": "string" },
                    "description": { "type": "string", "description": "Markdown." },
                    "status": { "type": "string", "description": "One of the board's status option ids." },
                    "assignee": { "type": "string", "description": "One account subject of a project member, or `me` for the signed-in person. Prefer `assignees` when a task should have several people. For someone invited who has not accepted yet, the email address: workspace_members lists those under pending, and the assignment becomes their name when they accept." },
                    "assignees": { "type": "array", "items": { "type": "string" }, "description": "One or more account subjects, `me` for the signed-in person, or pending invitation email addresses. Each is resolved to the person's account when they accept." },
                    "fields": { "type": "object", "description": "Values keyed by column id." },
                    "position": { "type": "integer" },
                    "view": { "type": "string", "description": "For list: a saved view (id or name) whose filters narrow the tasks. A board's default view is not applied unless you ask for it: list reads the whole board by default." },
                    "filters": { "type": "array", "items": { "type": "object" }, "description": "For list: your own filter rules instead of a view's. Each is {field, op, value}: field is a column id or \"title\"; op is is, is_not, contains, not_contains, gt, lt, empty or not_empty; value is a string or array of strings. Rules combine with AND. An empty array means every task. In a person column, `\"me\"` is the signed-in person, so \"what is assigned to me\" is one rule and never a guess." },
                    "search": { "type": "string", "description": "For list: free text in the task title. Shorthand for a {field: \"title\", op: \"contains\"} rule." },
                    "weekStart": { "type": "string", "enum": ["sunday", "monday"], "description": "For relative date filters: the first day of the week. Defaults to Monday in the agent; the window uses the account preference." },
                    "edits": { "type": "array", "items": { "type": "object" }, "description": "For update: change the description by the piece instead of sending it again. The same operations as `workspace_documents` (`replace`, `replace_section`, `insert_after_section`, `insert_before_section`, `delete_section`, `append`), applied to the stored description. Do not send `description` as well." }
                },
                "required": ["action"]
            }),
            json!({
              "actions": {
                "list": {
                  "returns": {
                    "type": "object",
                    "note": "An unfiltered list is {tasks} only (the whole board; a board's default view is not applied). A narrowed list adds total, shown and, when a view was named, view.",
                    "fields": [
                      {
                        "name": "tasks",
                        "type": "array",
                        "note": "Tasks after filtering, in board order (position, created_at, id); empty array when none. Shape: array of {id: string, projectId: string, boardId: string, title: string, description: string, status: string, assignee: string | null, assignees: array, fields: object, position: number, createdBy: string, createdAt: number, updatedAt: number, seq: number}."
                      },
                      {
                        "name": "total",
                        "type": "number",
                        "note": "How many tasks the board has before filtering. Present only when view, filters or search narrowed the list.",
                        "optional": true
                      },
                      {
                        "name": "shown",
                        "type": "number",
                        "note": "How many tasks the filtered list holds. Present only when view, filters or search narrowed the list.",
                        "optional": true
                      },
                      {
                        "name": "view",
                        "type": "object",
                        "note": "Present only when `view` was given and resolved. Shape: {id: string, name: string}.",
                        "optional": true
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"board\". — board is absent or blank.",
                    "\"filters\" must be a list of rules. — filters is not an array.",
                    "That is more than 30 filters; narrow the board with fewer rules. — more than 30 rules were given.",
                    "Every filter rule needs a \"field\" (a column id or \"title\"). — a rule has no field.",
                    "Unknown filter operator \"{op}\". Use is, is_not, contains, not_contains, gt, lt, between, empty or not_empty. — op is not one of the nine operators.",
                    "A filter value must be a non-empty string. — a value list holds a blank or non-string item.",
                    "A \"{op}\" filter needs \"value\" (a string or a list of strings). — a value operator has no usable value.",
                    "No column \"{field}\" on this board. Its columns are: {name} ({id}), …. — a rule names a column id the board does not have.",
                    "This board has no view called \"{reference}\" (it has none yet). — the board has no views.",
                    "This board has no view called \"{reference}\". Its views are: {names}. — the view reference matched no shared or personal view."
                  ],
                  "notes": [
                    "Narrowing happens in the app after reading the whole board; `view` is resolved from shared views first (id or case-insensitive name), then personal views.",
                    "`search` adds a {field:\"title\", op:\"contains\"} rule unless a title rule already exists.",
                    "`filters` replaces the view's own rules; a view's rules are used only when neither filters nor search is given.",
                    "In a person column the value \"me\" becomes the signed-in account subject.",
                    "Date rules accept YYYY-MM-DD and @today, @this_week, @last_7_days, @next_7_days; weekStart defaults to Monday unless given (\"sunday\" or \"monday\"); without it the account preference /me/prefs weekStart is read (auto counts as Monday).",
                    "Reads with the viewer role or higher."
                  ]
                },
                "get": {
                  "returns": {
                    "type": "object",
                    "note": "One task with its comments.",
                    "fields": [
                      {
                        "name": "task",
                        "type": "object",
                        "note": "The task. Shape: {id: string, projectId: string, boardId: string, title: string, description: string, status: string, assignee: string | null, assignees: array, fields: object, position: number, createdBy: string, createdAt: number, updatedAt: number, seq: number}."
                      },
                      {
                        "name": "comments",
                        "type": "array",
                        "note": "Comments on the task in creation order; empty array when none. Shape: array of {id: string, projectId: string, taskId: string, author: string, authorKind: string, viaChatId: string | null, body: string, createdAt: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"task\". — task is absent or blank."
                  ],
                  "notes": [
                    "The task's stored description is Markdown; the comments carry authorKind and viaChatId."
                  ]
                },
                "create": {
                  "returns": {
                    "type": "object",
                    "note": "The created task.",
                    "fields": [
                      {
                        "name": "task",
                        "type": "object",
                        "note": "The created task. Shape: {id: string, projectId: string, boardId: string, title: string, description: string, status: string, assignee: string | null, assignees: array, fields: object, position: number, createdBy: string, createdAt: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"board\". — board is absent or blank.",
                    "Missing \"title\". — title is absent or blank.",
                    "Give the task a title (200 characters at most). — the trimmed title is empty or over 200 characters.",
                    "That description is too long. — description is over 512 KB in UTF-8.",
                    "That status is not on this board's columns. — status is not an option id of the board's status column.",
                    "Those assignees are not valid. — assignees is not an array of strings or holds more than 20 entries.",
                    "One of those field values is not valid. — a custom value does not fit its column."
                  ],
                  "notes": [
                    "`assignee`/`assignees` may be \"me\" (resolved to the account subject), an account subject, or a pending invitation's email address (the service resolves that to the subject once they accept).",
                    "`fields` is sent only when it is an object; `position` only when given as an integer."
                  ]
                },
                "update": {
                  "returns": {
                    "type": "object",
                    "note": "The updated task; `applied` is added only when edits changed the description.",
                    "fields": [
                      {
                        "name": "task",
                        "type": "object",
                        "note": "The updated task. Shape: {id: string, projectId: string, boardId: string, title: string, description: string, status: string, assignee: string | null, assignees: array, fields: object, position: number, createdBy: string, createdAt: number, updatedAt: number, seq: number}."
                      },
                      {
                        "name": "applied",
                        "type": "array",
                        "note": "Summaries of the description edits, one per op (for example \"replaced 1 match\", \"replaced the body of \\\"Pricing\\\" (2 → 3 lines)\", \"appended 1 line\"). Present only when edits was sent.",
                        "optional": true
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"task\". — task is absent or blank.",
                    "Give the task a title (200 characters at most). — a provided title is empty or over 200 characters.",
                    "That description is too long. — description is over 512 KB in UTF-8.",
                    "That status is not on this board's columns. — status is not an option id of the board's status column.",
                    "Those assignees are not valid. — assignees is not an array of strings or holds more than 20 entries.",
                    "One of those field values is not valid. — a custom value does not fit its column.",
                    "Send either \"description\" or \"edits\", not both: edits change the description that is already stored."
                  ],
                  "notes": [
                    "Only the fields given are sent; an empty `assignees` array or a null `assignee` clears the assignees.",
                    "With `edits`, the stored description is read first and the same markdown_edit operations as workspace_documents are applied in order, then written back as one PATCH; `applied` lists one summary per op.",
                    "Needs the editor role or higher."
                  ]
                },
                "delete": {
                  "returns": {
                    "type": "object",
                    "note": "Acknowledgement that the request was applied.",
                    "fields": [
                      {
                        "name": "ok",
                        "type": "boolean",
                        "note": "Always true."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"task\". — task is absent or blank."
                  ],
                  "notes": [
                    "Soft-deletes the task; it disappears from the board."
                  ]
                }
              },
              "errors": [
                "Missing \"action\". — action is absent or not a string.",
                "Unknown action: {action} — not one of the actions this tool accepts.",
                "Sign in to use Hook Workspace. — no account token is stored on the machine running the script.",
                "Sign in to Hook to use this endpoint. — the service received no bearer token.",
                "This Hook session is no longer valid. Sign in again. — the service does not recognize the token.",
                "This Hook session was signed out. Sign in again. — the token was revoked or expired.",
                "Hook is not enabled for this account. Contact us if you think this is a mistake. — the account is not approved.",
                "You are not a member of this project. — the signed-in account has no live membership in the project.",
                "You do not have permission to do that. — the account's role is below what this action needs (viewer reads, editor writes, manager invites viewers/editors, owner deletes the project).",
                "That item no longer exists. — the id is missing, deleted or belongs to nothing the service serves.",
                "That item is a {kind}, not a {expected}. — the id names a different kind of item (for example a task instead of a board).",
                "Could not reach the workspace service: {error} — the request failed or timed out (30 s).",
                "The workspace service refused that request. — the service answered an error without a message (for example a 404 route).",
                "Send at least one edit. — edits is empty.",
                "Every edit needs an \"op\": replace, replace_section, insert_after_section, insert_before_section, delete_section or append.",
                "Unknown op \"{op}\". Use replace, replace_section, insert_after_section, insert_before_section, delete_section or append.",
                "\"section\" is empty. Give the heading text, or a path such as \"Pricing > Cards\".",
                "\"find\" is empty. Give the exact text to look for, copied from the document.",
                "That text is not in the document. \"find\" must match exactly, spaces and line breaks included — read the section first and copy it. Looked for: {excerpt}",
                "That text appears {hits} times. Include more of the surrounding text so it is unique, or add \"all\": true to change every one.",
                "\"markdown\" is empty. Give the block to add.",
                "\"markdown\" is empty. Give the block to insert after the section.",
                "\"markdown\" is empty. Give the block to insert before the section.",
                "That edit would leave a callout unclosed (`:::note[… ]` without its `:::`). Change the range so the block stays whole.",
                "Edit {index} of {total}: {error} — prefix on a refusal from every op after the first.",
                "Name the section: its heading text, or a path such as \"Pricing > Cards\". — the section argument is empty.",
                "No section \"{spec}\": this document has no headings. — the document has no headings at all.",
                "No section \"{spec}\". This document has: {names}. — no heading matched; up to 12 top-level headings are listed.",
                "There is 1 section, not {wanted}. \"{path}\" — occurrence is past the number of matching headings.",
                "There are {count} sections, not {wanted}. {paths} — occurrence is past the number of matching headings.",
                "\"{parent}\" has nothing under it. — the parent heading has no subheadings.",
                "\"{parent}\" has no section \"{part}\". Under it: {children}. — the path named a child the parent does not have."
              ],
              "notes": [
                "Acts as the signed-in person with their account token; the account service enforces their real role in the project on every request. Ownership can never be transferred from these tools.",
                "The same on the desktop app, the phone, Hook Workspace's chat dock and Hook Browser's dock: the app talks to the account service directly. On a remote machine named on execute_code the script uses that machine's account token, so it works the same.",
                "A refusal is returned as the JSON object {\"error\": \"...\"}; inside a script the host throws it as an Error whose message is that sentence.",
                "In Hook Web (a browser tab) the tab's host sends workspace.tasks to a bare GET /api/ws/tasks (no action or arguments are carried); the workspace service has no such route, so use the desktop app, phone or Hook Browser's dock instead."
              ]
            }),
        ),
        tool(
            "workspace_comments",
            "Comments on a task. You write them in the user's name, marked as written by their Hook agent so nobody mistakes it for something they typed. Say which conversation it came from only if it helps.",
            json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "create", "delete"] },
                    "task": { "type": "string" },
                    "comment": { "type": "string", "description": "Comment id (cm_…), to delete." },
                    "body": { "type": "string", "description": "Markdown, 16 KB at most." }
                },
                "required": ["action"]
            }),
            json!({
              "actions": {
                "list": {
                  "returns": {
                    "type": "object",
                    "note": "The task's comments.",
                    "fields": [
                      {
                        "name": "comments",
                        "type": "array",
                        "note": "Comments on the task in creation order; empty array when none. Shape: array of {id: string, projectId: string, taskId: string, author: string, authorKind: string, viaChatId: string | null, body: string, createdAt: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"task\". — task is absent or blank."
                  ],
                  "notes": [
                    "Reads with the viewer role or higher."
                  ]
                },
                "create": {
                  "returns": {
                    "type": "object",
                    "note": "The created comment.",
                    "fields": [
                      {
                        "name": "comment",
                        "type": "object",
                        "note": "The new comment. Shape: {id: string, projectId: string, taskId: string, author: string, authorKind: string, viaChatId: string | null, body: string, createdAt: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"task\". — task is absent or blank.",
                    "Missing \"body\". — body is absent or blank.",
                    "Write something first. — body is blank after trimming or over 16 KB."
                  ],
                  "notes": [
                    "Always written in the signed-in user's name with authorKind \"agent\" and viaChatId set to the current conversation id (the service keeps 64 characters).",
                    "Needs the editor role or higher."
                  ]
                },
                "delete": {
                  "returns": {
                    "type": "object",
                    "note": "Acknowledgement that the request was applied.",
                    "fields": [
                      {
                        "name": "ok",
                        "type": "boolean",
                        "note": "Always true."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"comment\". — comment is absent or blank.",
                    "Only the author, a manager or the owner can delete a comment. — the caller is neither the comment's author nor a manager/owner."
                  ],
                  "notes": [
                    "A comment's author, a manager or the owner may delete it."
                  ]
                }
              },
              "errors": [
                "Missing \"action\". — action is absent or not a string.",
                "Unknown action: {action} — not one of the actions this tool accepts.",
                "Sign in to use Hook Workspace. — no account token is stored on the machine running the script.",
                "Sign in to Hook to use this endpoint. — the service received no bearer token.",
                "This Hook session is no longer valid. Sign in again. — the service does not recognize the token.",
                "This Hook session was signed out. Sign in again. — the token was revoked or expired.",
                "Hook is not enabled for this account. Contact us if you think this is a mistake. — the account is not approved.",
                "You are not a member of this project. — the signed-in account has no live membership in the project.",
                "You do not have permission to do that. — the account's role is below what this action needs (viewer reads, editor writes, manager invites viewers/editors, owner deletes the project).",
                "That item no longer exists. — the id is missing, deleted or belongs to nothing the service serves.",
                "That item is a {kind}, not a {expected}. — the id names a different kind of item (for example a task instead of a board).",
                "Could not reach the workspace service: {error} — the request failed or timed out (30 s).",
                "The workspace service refused that request. — the service answered an error without a message (for example a 404 route)."
              ],
              "notes": [
                "Acts as the signed-in person with their account token; the account service enforces their real role in the project on every request. Ownership can never be transferred from these tools.",
                "The same on the desktop app, the phone, Hook Workspace's chat dock and Hook Browser's dock: the app talks to the account service directly. On a remote machine named on execute_code the script uses that machine's account token, so it works the same.",
                "A refusal is returned as the JSON object {\"error\": \"...\"}; inside a script the host throws it as an Error whose message is that sentence.",
                "In Hook Web (a browser tab) the tab's host refuses workspace.comments with: This Workspace call is not available in a browser tab yet. The desktop app serves it."
              ]
            }),
        ),
        tool(
            "workspace_documents",
            "Markdown documents in a project. The Markdown is the document. To change part of one, use `edit`: it names a section or an exact run of text and rewrites only that, so a long document never has to be retyped. `outline` lists the headings, and `get` with a `section` returns just that part. `update` replaces the whole body and carries the revision you read; a stale one is refused with the current copy so you can re-apply the change. Hook's own formatting — colour, highlight, underline, keys and the callout boxes — is a directive syntax on top of Markdown and never inline HTML: read `document_markdown` before you style anything. A document can be laid out as pages of A4 or Letter (`::meta{pages=a4}` on its first line) with `::pagebreak` between them; `get` and `outline` report the paper, every break and the sheet each page is turned to. `layout=landscape` on the metadata line turns every page, and `::pagebreak{layout=landscape}` turns the page it starts so one sheet can sit sideways in a portrait document. Turning pages on re-lays out the whole document, so read it back and check that nothing reads badly across a page.",
            json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "outline", "get", "create", "update", "edit", "delete"] },
                    "project": { "type": "string" },
                    "document": { "type": "string", "description": "Document id (dc_…)." },
                    "title": { "type": "string" },
                    "markdown": { "type": "string", "description": "A body in full, for create and update. For one section, use `edit` instead." },
                    "folder": { "type": "string" },
                    "baseRev": { "type": "integer", "description": "For update: the revision you read. `edit` reads and writes in one call, so it does not need one." },
                    "section": { "type": "string", "description": "For get: one section instead of the whole document. A heading (`Pricing`) or a path (`Pricing > Cards`), case-insensitive." },
                    "occurrence": { "type": "integer", "minimum": 1, "description": "Which heading, when several share the name. 1 by default, for get." },
                    "edits": { "type": "array", "items": { "type": "object" }, "description": "For edit: operations applied in order, written back as one revision. Each names an `op` — `{op:\"replace\", find:\"exact text\", replace:\"new\", all?:false}` rewrites text that appears exactly once (or every time, with all); `{op:\"replace_section\", section:\"Pricing > Cards\", markdown:\"…\"}` replaces the lines under that heading and keeps the heading, so the Markdown may carry its own subheadings; `{op:\"insert_after_section\"|\"insert_before_section\", section:\"…\", markdown:\"…\"}` adds a block beside it; `{op:\"delete_section\", section:\"…\"}` removes the heading and its body; `{op:\"append\", markdown:\"…\"}` adds at the end. `occurrence` in an op (1 by default) picks between headings that share a name. A refusal says what is there instead, so the next call is a correction." }
                },
                "required": ["action"]
            }),
            json!({
              "actions": {
                "list": {
                  "returns": {
                    "type": "object",
                    "note": "The project's documents, without their bodies.",
                    "fields": [
                      {
                        "name": "documents",
                        "type": "array",
                        "note": "Documents in the project ordered by position, created_at DESC, id; empty array when none. Shape: array of {id: string, projectId: string, folderId: string | null, position: number, title: string, rev: number, updatedBy: string | null, createdAt: number, updatedAt: number, seq: number, bytes: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank."
                  ],
                  "notes": [
                    "A listing keeps the revision, not the body: each item has no markdown key (not null) and a bytes count."
                  ]
                },
                "outline": {
                  "returns": {
                    "type": "object",
                    "note": "The heading map of a document, not the document itself.",
                    "fields": [
                      {
                        "name": "document",
                        "type": "string",
                        "note": "The document id."
                      },
                      {
                        "name": "title",
                        "type": "string",
                        "note": "The document title."
                      },
                      {
                        "name": "rev",
                        "type": "number",
                        "note": "The document revision."
                      },
                      {
                        "name": "lines",
                        "type": "number",
                        "note": "How many lines the whole Markdown has."
                      },
                      {
                        "name": "pages",
                        "type": "object",
                        "note": "Page layout read from the Markdown. Shape: {paper: string | null, layout: string, orientations: array, pageCount: number, breaks: array}."
                      },
                      {
                        "name": "sections",
                        "type": "array",
                        "note": "One row per heading, up to 200, addressed as edits address it: {path, level, line, lines}."
                      },
                      {
                        "name": "omittedSections",
                        "type": "number",
                        "note": "How many headings were left out beyond the 200 cap. Present only when the document has more than 200 headings.",
                        "optional": true
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"document\". — document is absent or blank."
                  ],
                  "notes": [
                    "Reads the document first; changes nothing.",
                    "`sections` is capped at 200; omittedSections appears only when headings were left out.",
                    "`pages` is read from the Markdown (::meta{pages=…} on line 1 and ::pagebreak lines), not from the editor's layout.",
                    "Name the section: its heading text, or a path such as \"Pricing > Cards\". — the section argument is empty.",
                    "No section \"{spec}\": this document has no headings. — the document has no headings at all.",
                    "No section \"{spec}\". This document has: {names}. — no heading matched; up to 12 top-level headings are listed.",
                    "There is 1 section, not {wanted}. \"{path}\" — occurrence is past the number of matching headings.",
                    "There are {count} sections, not {wanted}. {paths} — occurrence is past the number of matching headings.",
                    "\"{parent}\" has nothing under it. — the parent heading has no subheadings.",
                    "\"{parent}\" has no section \"{part}\". Under it: {children}. — the path named a child the parent does not have."
                  ]
                },
                "get": {
                  "returns": {
                    "type": "object",
                    "note": "Without `section`: {document, pages}. With `section`: {document (the id), title, rev, section, line, markdown}.",
                    "fields": [
                      {
                        "name": "document",
                        "type": "object | string",
                        "note": "The full document object {id, projectId, folderId (string|null), position, title, markdown, rev, updatedBy (string|null), createdAt, updatedAt, seq} when no `section` was given; the document id string when a section was asked for."
                      },
                      {
                        "name": "pages",
                        "type": "object",
                        "note": "Page layout read from the Markdown. Present only when no `section` was given. Shape: {paper: string | null, layout: string, orientations: array, pageCount: number, breaks: array}.",
                        "optional": true
                      },
                      {
                        "name": "title",
                        "type": "string",
                        "note": "The document title. Present only when `section` was given.",
                        "optional": true
                      },
                      {
                        "name": "rev",
                        "type": "number",
                        "note": "The document revision. Present only when `section` was given.",
                        "optional": true
                      },
                      {
                        "name": "section",
                        "type": "string",
                        "note": "The resolved section path (for example \"Pricing > Cards\"). Present only when `section` was given.",
                        "optional": true
                      },
                      {
                        "name": "line",
                        "type": "number",
                        "note": "1-based line where the section's heading starts. Present only when `section` was given.",
                        "optional": true
                      },
                      {
                        "name": "markdown",
                        "type": "string",
                        "note": "The section heading and its body. Present only when `section` was given.",
                        "optional": true
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"document\". — document is absent or blank.",
                    "Name the section: its heading text, or a path such as \"Pricing > Cards\". — section is blank if the argument was whitespace."
                  ],
                  "notes": [
                    "A section is named by heading text or a path (\"Pricing > Cards\"), case-insensitive; occurrence (1 by default) picks between headings that share a name.",
                    "Name the section: its heading text, or a path such as \"Pricing > Cards\". — the section argument is empty.",
                    "No section \"{spec}\": this document has no headings. — the document has no headings at all.",
                    "No section \"{spec}\". This document has: {names}. — no heading matched; up to 12 top-level headings are listed.",
                    "There is 1 section, not {wanted}. \"{path}\" — occurrence is past the number of matching headings.",
                    "There are {count} sections, not {wanted}. {paths} — occurrence is past the number of matching headings.",
                    "\"{parent}\" has nothing under it. — the parent heading has no subheadings.",
                    "\"{parent}\" has no section \"{part}\". Under it: {children}. — the path named a child the parent does not have."
                  ]
                },
                "create": {
                  "returns": {
                    "type": "object",
                    "note": "The created document.",
                    "fields": [
                      {
                        "name": "document",
                        "type": "object",
                        "note": "The new document, markdown included. Shape: {id: string, projectId: string, folderId: string | null, position: number, title: string, markdown: string, rev: number, updatedBy: string | null, createdAt: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank.",
                    "That document is too large. — markdown is over 512 KB in UTF-8."
                  ],
                  "notes": [
                    "Without `title` the title is \"Untitled\"; a title longer than 200 characters is also stored as \"Untitled\" by the service.",
                    "Markdown is stored byte-for-byte (whitespace kept); `folder` is sent as folderId.",
                    "Needs the editor role or higher."
                  ]
                },
                "update": {
                  "returns": {
                    "type": "object",
                    "note": "The updated document.",
                    "fields": [
                      {
                        "name": "document",
                        "type": "object",
                        "note": "The updated document. Shape: {id: string, projectId: string, folderId: string | null, position: number, title: string, markdown: string, rev: number, updatedBy: string | null, createdAt: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"document\". — document is absent or blank.",
                    "Give the document a title. — a provided title is blank or over 200 characters.",
                    "That document is too large. — markdown is over 512 KB in UTF-8.",
                    "Someone else edited this document. Your copy was kept. — baseRev does not match the stored rev."
                  ],
                  "notes": [
                    "Only the fields given are sent; an omitted title, markdown or folder is left unchanged.",
                    "With `markdown` and no `baseRev` the write overwrites unconditionally (rev+1); with `baseRev` a stale write is refused with the sentence above, and the current copy the service returns is not passed through by this tool.",
                    "Prefer `edit` for changing part of a document."
                  ]
                },
                "edit": {
                  "returns": {
                    "type": "object",
                    "note": "On success: {document, title, rev, applied, lines}. On a 409 conflict: {error, document, rev, sections, droppedEdits}.",
                    "fields": [
                      {
                        "name": "document",
                        "type": "string",
                        "note": "The document id."
                      },
                      {
                        "name": "title",
                        "type": "string",
                        "note": "The document title after the edit."
                      },
                      {
                        "name": "rev",
                        "type": "number",
                        "note": "The new revision."
                      },
                      {
                        "name": "applied",
                        "type": "array",
                        "note": "One summary per op in order (for example \"replaced 1 match\", \"deleted \\\"Pricing\\\" and its body\")."
                      },
                      {
                        "name": "lines",
                        "type": "object",
                        "note": "Line counts of the stored Markdown. Shape: {before: number, after: number}."
                      },
                      {
                        "name": "error",
                        "type": "string",
                        "note": "The conflict sentence \"The document changed while this edit was being written, so nothing was saved. Its headings are below: re-read the section you are changing and apply the edit again to the current revision.\" Present only on a 409 conflict, where applied and lines are absent and sections and droppedEdits are added.",
                        "optional": true
                      },
                      {
                        "name": "sections",
                        "type": "array",
                        "note": "The current document's heading paths (up to 200). Present only on a 409 conflict.",
                        "optional": true
                      },
                      {
                        "name": "droppedEdits",
                        "type": "array",
                        "note": "Summaries of the edits that were not saved. Present only on a 409 conflict.",
                        "optional": true
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"document\". — document is absent or blank.",
                    "Send \"edits\": the operations to apply, in order. — edits is absent, empty or not an array.",
                    "That document is too large. — the edited markdown is over 512 KB in UTF-8.",
                    "The document changed while this edit was being written, so nothing was saved. Its headings are below: re-read the section you are changing and apply the edit again to the current revision. — the document's rev moved between the read and the write."
                  ],
                  "notes": [
                    "Reads the document, applies the ops in order in memory, then PATCHes once with baseRev = the revision just read (or an explicitly given baseRev).",
                    "A conflict is returned as an object carrying `error` plus the current headings; because the result has error, a script's call throws with the message and sections/droppedEdits are not readable there.",
                    "Errors from ops after the first are prefixed \"Edit {i} of {n}: \".",
                    "Send at least one edit. — edits is empty.",
                    "Every edit needs an \"op\": replace, replace_section, insert_after_section, insert_before_section, delete_section or append.",
                    "Unknown op \"{op}\". Use replace, replace_section, insert_after_section, insert_before_section, delete_section or append.",
                    "\"section\" is empty. Give the heading text, or a path such as \"Pricing > Cards\".",
                    "\"find\" is empty. Give the exact text to look for, copied from the document.",
                    "That text is not in the document. \"find\" must match exactly, spaces and line breaks included — read the section first and copy it. Looked for: {excerpt}",
                    "That text appears {hits} times. Include more of the surrounding text so it is unique, or add \"all\": true to change every one.",
                    "\"markdown\" is empty. Give the block to add.",
                    "\"markdown\" is empty. Give the block to insert after the section.",
                    "\"markdown\" is empty. Give the block to insert before the section.",
                    "That edit would leave a callout unclosed (`:::note[… ]` without its `:::`). Change the range so the block stays whole.",
                    "Edit {index} of {total}: {error} — prefix on a refusal from every op after the first.",
                    "Name the section: its heading text, or a path such as \"Pricing > Cards\". — the section argument is empty.",
                    "No section \"{spec}\": this document has no headings. — the document has no headings at all.",
                    "No section \"{spec}\". This document has: {names}. — no heading matched; up to 12 top-level headings are listed.",
                    "There is 1 section, not {wanted}. \"{path}\" — occurrence is past the number of matching headings.",
                    "There are {count} sections, not {wanted}. {paths} — occurrence is past the number of matching headings.",
                    "\"{parent}\" has nothing under it. — the parent heading has no subheadings.",
                    "\"{parent}\" has no section \"{part}\". Under it: {children}. — the path named a child the parent does not have."
                  ]
                },
                "delete": {
                  "returns": {
                    "type": "object",
                    "note": "Acknowledgement that the request was applied.",
                    "fields": [
                      {
                        "name": "ok",
                        "type": "boolean",
                        "note": "Always true."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"document\". — document is absent or blank."
                  ],
                  "notes": [
                    "Soft-deletes the document.",
                    "Needs the editor role or higher."
                  ]
                }
              },
              "errors": [
                "Missing \"action\". — action is absent or not a string.",
                "Unknown action: {action} — not one of the actions this tool accepts.",
                "Sign in to use Hook Workspace. — no account token is stored on the machine running the script.",
                "Sign in to Hook to use this endpoint. — the service received no bearer token.",
                "This Hook session is no longer valid. Sign in again. — the service does not recognize the token.",
                "This Hook session was signed out. Sign in again. — the token was revoked or expired.",
                "Hook is not enabled for this account. Contact us if you think this is a mistake. — the account is not approved.",
                "You are not a member of this project. — the signed-in account has no live membership in the project.",
                "You do not have permission to do that. — the account's role is below what this action needs (viewer reads, editor writes, manager invites viewers/editors, owner deletes the project).",
                "That item no longer exists. — the id is missing, deleted or belongs to nothing the service serves.",
                "That item is a {kind}, not a {expected}. — the id names a different kind of item (for example a task instead of a board).",
                "Could not reach the workspace service: {error} — the request failed or timed out (30 s).",
                "The workspace service refused that request. — the service answered an error without a message (for example a 404 route).",
                "Send at least one edit. — edits is empty.",
                "Every edit needs an \"op\": replace, replace_section, insert_after_section, insert_before_section, delete_section or append.",
                "Unknown op \"{op}\". Use replace, replace_section, insert_after_section, insert_before_section, delete_section or append.",
                "\"section\" is empty. Give the heading text, or a path such as \"Pricing > Cards\".",
                "\"find\" is empty. Give the exact text to look for, copied from the document.",
                "That text is not in the document. \"find\" must match exactly, spaces and line breaks included — read the section first and copy it. Looked for: {excerpt}",
                "That text appears {hits} times. Include more of the surrounding text so it is unique, or add \"all\": true to change every one.",
                "\"markdown\" is empty. Give the block to add.",
                "\"markdown\" is empty. Give the block to insert after the section.",
                "\"markdown\" is empty. Give the block to insert before the section.",
                "That edit would leave a callout unclosed (`:::note[… ]` without its `:::`). Change the range so the block stays whole.",
                "Edit {index} of {total}: {error} — prefix on a refusal from every op after the first.",
                "Name the section: its heading text, or a path such as \"Pricing > Cards\". — the section argument is empty.",
                "No section \"{spec}\": this document has no headings. — the document has no headings at all.",
                "No section \"{spec}\". This document has: {names}. — no heading matched; up to 12 top-level headings are listed.",
                "There is 1 section, not {wanted}. \"{path}\" — occurrence is past the number of matching headings.",
                "There are {count} sections, not {wanted}. {paths} — occurrence is past the number of matching headings.",
                "\"{parent}\" has nothing under it. — the parent heading has no subheadings.",
                "\"{parent}\" has no section \"{part}\". Under it: {children}. — the path named a child the parent does not have."
              ],
              "notes": [
                "Acts as the signed-in person with their account token; the account service enforces their real role in the project on every request. Ownership can never be transferred from these tools.",
                "The same on the desktop app, the phone, Hook Workspace's chat dock and Hook Browser's dock: the app talks to the account service directly. On a remote machine named on execute_code the script uses that machine's account token, so it works the same.",
                "A refusal is returned as the JSON object {\"error\": \"...\"}; inside a script the host throws it as an Error whose message is that sentence.",
                "In Hook Web (a browser tab) the tab's host sends workspace.documents to a bare GET /api/ws/documents (no action or arguments are carried); the workspace service has no such route, so use the desktop app, phone or Hook Browser's dock instead."
              ]
            }),
        ),
        tool(
            "workspace_roadmaps",
            "Roadmaps are project items like documents and boards: a horizontal timeline that holds milestones. Create the roadmap first, then add milestones to it.",
            json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "get", "create", "update", "delete"] },
                    "project": { "type": "string" },
                    "roadmap": { "type": "string", "description": "Roadmap id (rm_…)." },
                    "name": { "type": "string" },
                    "description": { "type": "string" },
                    "folder": { "type": "string" }
                },
                "required": ["action"]
            }),
            json!({
              "actions": {
                "list": {
                  "returns": {
                    "type": "object",
                    "note": "The project's roadmaps.",
                    "fields": [
                      {
                        "name": "roadmaps",
                        "type": "array",
                        "note": "Roadmaps in the project ordered by position then updated_at; empty array when none. Shape: array of {id: string, projectId: string, folderId: string | null, name: string, description: string, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank."
                  ],
                  "notes": [
                    "Roadmap rows have no createdAt (id, projectId, folderId, name, description, position, updatedAt, seq)."
                  ]
                },
                "get": {
                  "returns": {
                    "type": "object",
                    "note": "The roadmap.",
                    "fields": [
                      {
                        "name": "roadmap",
                        "type": "object",
                        "note": "The roadmap row. Shape: {id: string, projectId: string, folderId: string | null, name: string, description: string, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"roadmap\". — roadmap is absent or blank."
                  ],
                  "notes": []
                },
                "create": {
                  "returns": {
                    "type": "object",
                    "note": "The created roadmap.",
                    "fields": [
                      {
                        "name": "roadmap",
                        "type": "object",
                        "note": "The created roadmap. Shape: {id: string, projectId: string, folderId: string | null, name: string, description: string, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank.",
                    "This project has reached its roadmap limit. — the project already has 500 roadmaps.",
                    "That description is too long. — description is over 2000 characters."
                  ],
                  "notes": [
                    "Without `name` (or with a name over 200 characters) the roadmap is named \"Roadmap\".",
                    "`folder` is sent as folderId; needs the editor role or higher."
                  ]
                },
                "update": {
                  "returns": {
                    "type": "object",
                    "note": "The updated roadmap.",
                    "fields": [
                      {
                        "name": "roadmap",
                        "type": "object",
                        "note": "The updated roadmap. Shape: {id: string, projectId: string, folderId: string | null, name: string, description: string, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"roadmap\". — roadmap is absent or blank.",
                    "Give the roadmap a name. — a provided name is blank or over 200 characters.",
                    "That description is too long. — description is over 2000 characters."
                  ],
                  "notes": [
                    "Sends only the fields given."
                  ]
                },
                "delete": {
                  "returns": {
                    "type": "object",
                    "note": "Acknowledgement that the request was applied.",
                    "fields": [
                      {
                        "name": "ok",
                        "type": "boolean",
                        "note": "Always true."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"roadmap\". — roadmap is absent or blank."
                  ],
                  "notes": [
                    "Deleting a roadmap deletes its milestones too."
                  ]
                }
              },
              "errors": [
                "Missing \"action\". — action is absent or not a string.",
                "Unknown action: {action} — not one of the actions this tool accepts.",
                "Sign in to use Hook Workspace. — no account token is stored on the machine running the script.",
                "Sign in to Hook to use this endpoint. — the service received no bearer token.",
                "This Hook session is no longer valid. Sign in again. — the service does not recognize the token.",
                "This Hook session was signed out. Sign in again. — the token was revoked or expired.",
                "Hook is not enabled for this account. Contact us if you think this is a mistake. — the account is not approved.",
                "You are not a member of this project. — the signed-in account has no live membership in the project.",
                "You do not have permission to do that. — the account's role is below what this action needs (viewer reads, editor writes, manager invites viewers/editors, owner deletes the project).",
                "That item no longer exists. — the id is missing, deleted or belongs to nothing the service serves.",
                "That item is a {kind}, not a {expected}. — the id names a different kind of item (for example a task instead of a board).",
                "Could not reach the workspace service: {error} — the request failed or timed out (30 s).",
                "The workspace service refused that request. — the service answered an error without a message (for example a 404 route)."
              ],
              "notes": [
                "Acts as the signed-in person with their account token; the account service enforces their real role in the project on every request. Ownership can never be transferred from these tools.",
                "The same on the desktop app, the phone, Hook Workspace's chat dock and Hook Browser's dock: the app talks to the account service directly. On a remote machine named on execute_code the script uses that machine's account token, so it works the same.",
                "A refusal is returned as the JSON object {\"error\": \"...\"}; inside a script the host throws it as an Error whose message is that sentence.",
                "In Hook Web (a browser tab) the tab's host refuses workspace.roadmaps with: This Workspace call is not available in a browser tab yet. The desktop app serves it."
              ]
            }),
        ),
        tool(
            "workspace_milestones",
            "Milestones inside a roadmap: a title, a target date (YYYY-MM-DD), a status (planned, active or done) and a description. Use workspace_roadmaps first when the roadmap does not exist yet.",
            json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "get", "create", "update", "delete"] },
                    "project": { "type": "string" },
                    "roadmap": { "type": "string", "description": "Roadmap id (rm_…), required to create and useful to list." },
                    "milestone": { "type": "string", "description": "Milestone id (ms_…)." },
                    "title": { "type": "string" },
                    "dueDate": { "type": "string", "description": "YYYY-MM-DD, or null to clear." },
                    "status": { "type": "string", "enum": ["planned", "active", "done"] },
                    "description": { "type": "string" }
                },
                "required": ["action"]
            }),
            json!({
              "actions": {
                "list": {
                  "returns": {
                    "type": "object",
                    "note": "The milestones of a roadmap or project.",
                    "fields": [
                      {
                        "name": "milestones",
                        "type": "array",
                        "note": "Milestones; empty array when none. With a roadmap they are ordered by position, due_date, updated_at (roadmap route); without one by due date (undated last), position, updated_at (project route). Shape: array of {id: string, projectId: string, roadmapId: string | null, title: string, description: string, dueDate: string | null, status: string, position: number, createdAt: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent and `roadmap` was not given."
                  ],
                  "notes": [
                    "With `roadmap` reads that roadmap's milestones; without it reads every milestone in the project."
                  ]
                },
                "get": {
                  "returns": {
                    "type": "object",
                    "note": "The milestone.",
                    "fields": [
                      {
                        "name": "milestone",
                        "type": "object",
                        "note": "The milestone row. Shape: {id: string, projectId: string, roadmapId: string | null, title: string, description: string, dueDate: string | null, status: string, position: number, createdAt: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"milestone\". — milestone is absent or blank."
                  ],
                  "notes": []
                },
                "create": {
                  "returns": {
                    "type": "object",
                    "note": "The created milestone.",
                    "fields": [
                      {
                        "name": "milestone",
                        "type": "object",
                        "note": "The created milestone. Shape: {id: string, projectId: string, roadmapId: string | null, title: string, description: string, dueDate: string | null, status: string, position: number, createdAt: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"roadmap\". — roadmap is absent or blank.",
                    "This roadmap has reached its milestone limit. — the roadmap already has 5000 milestones.",
                    "That description is too long. — description is over 512 KB in UTF-8.",
                    "That milestone date is not valid. — dueDate is not YYYY-MM-DD or null.",
                    "That milestone status is not valid. — status is not planned, active or done."
                  ],
                  "notes": [
                    "Without `title` (or with a title over 200 characters) the milestone is named \"Milestone\".",
                    "`dueDate` must be YYYY-MM-DD; null or omitted means no date; status defaults to planned."
                  ]
                },
                "update": {
                  "returns": {
                    "type": "object",
                    "note": "The updated milestone.",
                    "fields": [
                      {
                        "name": "milestone",
                        "type": "object",
                        "note": "The updated milestone. Shape: {id: string, projectId: string, roadmapId: string | null, title: string, description: string, dueDate: string | null, status: string, position: number, createdAt: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"milestone\". — milestone is absent or blank.",
                    "Give the milestone a title. — a provided title is blank or over 200 characters.",
                    "That description is too long. — description is over 512 KB in UTF-8.",
                    "That milestone date is not valid. — dueDate is not YYYY-MM-DD or null.",
                    "That milestone status is not valid. — status is not planned, active or done."
                  ],
                  "notes": [
                    "Sends only the fields given; dueDate null clears the date, and a blank title or description is ignored (not cleared)."
                  ]
                },
                "delete": {
                  "returns": {
                    "type": "object",
                    "note": "Acknowledgement that the request was applied.",
                    "fields": [
                      {
                        "name": "ok",
                        "type": "boolean",
                        "note": "Always true."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"milestone\". — milestone is absent or blank."
                  ],
                  "notes": []
                }
              },
              "errors": [
                "Missing \"action\". — action is absent or not a string.",
                "Unknown action: {action} — not one of the actions this tool accepts.",
                "Sign in to use Hook Workspace. — no account token is stored on the machine running the script.",
                "Sign in to Hook to use this endpoint. — the service received no bearer token.",
                "This Hook session is no longer valid. Sign in again. — the service does not recognize the token.",
                "This Hook session was signed out. Sign in again. — the token was revoked or expired.",
                "Hook is not enabled for this account. Contact us if you think this is a mistake. — the account is not approved.",
                "You are not a member of this project. — the signed-in account has no live membership in the project.",
                "You do not have permission to do that. — the account's role is below what this action needs (viewer reads, editor writes, manager invites viewers/editors, owner deletes the project).",
                "That item no longer exists. — the id is missing, deleted or belongs to nothing the service serves.",
                "That item is a {kind}, not a {expected}. — the id names a different kind of item (for example a task instead of a board).",
                "Could not reach the workspace service: {error} — the request failed or timed out (30 s).",
                "The workspace service refused that request. — the service answered an error without a message (for example a 404 route)."
              ],
              "notes": [
                "Acts as the signed-in person with their account token; the account service enforces their real role in the project on every request. Ownership can never be transferred from these tools.",
                "The same on the desktop app, the phone, Hook Workspace's chat dock and Hook Browser's dock: the app talks to the account service directly. On a remote machine named on execute_code the script uses that machine's account token, so it works the same.",
                "A refusal is returned as the JSON object {\"error\": \"...\"}; inside a script the host throws it as an Error whose message is that sentence.",
                "In Hook Web (a browser tab) the tab's host refuses workspace.milestones with: This Workspace call is not available in a browser tab yet. The desktop app serves it."
              ]
            }),
        ),
        tool(
            "workspace_brainstorms",
            "Brainstorms are project items like documents and roadmaps: one central word with ideas around it. Create the brainstorm first, then add its ideas with workspace_brainstorm_ideas.",
            json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "get", "create", "update", "delete"] },
                    "project": { "type": "string" },
                    "brainstorm": { "type": "string", "description": "Brainstorm id (bs_…)." },
                    "name": { "type": "string", "description": "The central word or short name." },
                    "description": { "type": "string" },
                    "folder": { "type": "string" }
                },
                "required": ["action"]
            }),
            json!({
              "actions": {
                "list": {
                  "returns": {
                    "type": "object",
                    "note": "The project's brainstorms.",
                    "fields": [
                      {
                        "name": "brainstorms",
                        "type": "array",
                        "note": "Brainstorms in the project ordered by position then updated_at; empty array when none. Shape: array of {id: string, projectId: string, folderId: string | null, name: string, description: string, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank."
                  ],
                  "notes": [
                    "Brainstorm rows have no createdAt (id, projectId, folderId, name, description, position, updatedAt, seq)."
                  ]
                },
                "get": {
                  "returns": {
                    "type": "object",
                    "note": "The brainstorm.",
                    "fields": [
                      {
                        "name": "brainstorm",
                        "type": "object",
                        "note": "The brainstorm row. Shape: {id: string, projectId: string, folderId: string | null, name: string, description: string, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"brainstorm\". — brainstorm is absent or blank."
                  ],
                  "notes": []
                },
                "create": {
                  "returns": {
                    "type": "object",
                    "note": "The created brainstorm.",
                    "fields": [
                      {
                        "name": "brainstorm",
                        "type": "object",
                        "note": "The created brainstorm. Shape: {id: string, projectId: string, folderId: string | null, name: string, description: string, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank.",
                    "This project has reached its brainstorm limit. — the project already has 500 brainstorms.",
                    "That description is too long. — description is over 2000 characters."
                  ],
                  "notes": [
                    "Without `name` (or with a name over 120 characters) the brainstorm is named \"Brainstorm\".",
                    "`folder` is sent as folderId; needs the editor role or higher."
                  ]
                },
                "update": {
                  "returns": {
                    "type": "object",
                    "note": "The updated brainstorm.",
                    "fields": [
                      {
                        "name": "brainstorm",
                        "type": "object",
                        "note": "The updated brainstorm. Shape: {id: string, projectId: string, folderId: string | null, name: string, description: string, position: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"brainstorm\". — brainstorm is absent or blank.",
                    "Give the brainstorm a word or name. — a provided name is blank or over 120 characters.",
                    "That description is too long. — description is over 2000 characters."
                  ],
                  "notes": [
                    "Sends only the fields given."
                  ]
                },
                "delete": {
                  "returns": {
                    "type": "object",
                    "note": "Acknowledgement that the request was applied.",
                    "fields": [
                      {
                        "name": "ok",
                        "type": "boolean",
                        "note": "Always true."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"brainstorm\". — brainstorm is absent or blank."
                  ],
                  "notes": [
                    "Deleting a brainstorm deletes its ideas too."
                  ]
                }
              },
              "errors": [
                "Missing \"action\". — action is absent or not a string.",
                "Unknown action: {action} — not one of the actions this tool accepts.",
                "Sign in to use Hook Workspace. — no account token is stored on the machine running the script.",
                "Sign in to Hook to use this endpoint. — the service received no bearer token.",
                "This Hook session is no longer valid. Sign in again. — the service does not recognize the token.",
                "This Hook session was signed out. Sign in again. — the token was revoked or expired.",
                "Hook is not enabled for this account. Contact us if you think this is a mistake. — the account is not approved.",
                "You are not a member of this project. — the signed-in account has no live membership in the project.",
                "You do not have permission to do that. — the account's role is below what this action needs (viewer reads, editor writes, manager invites viewers/editors, owner deletes the project).",
                "That item no longer exists. — the id is missing, deleted or belongs to nothing the service serves.",
                "That item is a {kind}, not a {expected}. — the id names a different kind of item (for example a task instead of a board).",
                "Could not reach the workspace service: {error} — the request failed or timed out (30 s).",
                "The workspace service refused that request. — the service answered an error without a message (for example a 404 route)."
              ],
              "notes": [
                "Acts as the signed-in person with their account token; the account service enforces their real role in the project on every request. Ownership can never be transferred from these tools.",
                "The same on the desktop app, the phone, Hook Workspace's chat dock and Hook Browser's dock: the app talks to the account service directly. On a remote machine named on execute_code the script uses that machine's account token, so it works the same.",
                "A refusal is returned as the JSON object {\"error\": \"...\"}; inside a script the host throws it as an Error whose message is that sentence.",
                "In Hook Web (a browser tab) the tab's host refuses workspace.brainstorms with: This Workspace call is not available in a browser tab yet. The desktop app serves it."
              ]
            }),
        ),
        tool(
            "workspace_brainstorm_ideas",
            "The text ideas inside a brainstorm, arranged around its central word. Add several calls in one turn when the user gave a list of ideas. Use workspace_brainstorms first when the brainstorm does not exist yet.",
            json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "create", "delete"] },
                    "project": { "type": "string", "description": "For list without a brainstorm: every idea in the project." },
                    "brainstorm": { "type": "string", "description": "Brainstorm id (bs_…), required to create and useful to list." },
                    "idea": { "type": "string", "description": "Idea id (bi_…)." },
                    "text": { "type": "string", "description": "One idea, 500 characters at most." },
                    "position": { "type": "integer" }
                },
                "required": ["action"]
            }),
            json!({
              "actions": {
                "list": {
                  "returns": {
                    "type": "object",
                    "note": "The ideas of a brainstorm or project.",
                    "fields": [
                      {
                        "name": "ideas",
                        "type": "array",
                        "note": "Ideas ordered by position then created_at; empty array when none. Shape: array of {id: string, projectId: string, brainstormId: string, text: string, position: number, createdAt: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent and `brainstorm` was not given."
                  ],
                  "notes": [
                    "With `brainstorm` reads that brainstorm's ideas; without it reads every idea in the project."
                  ]
                },
                "create": {
                  "returns": {
                    "type": "object",
                    "note": "The created idea.",
                    "fields": [
                      {
                        "name": "idea",
                        "type": "object",
                        "note": "The created idea. Shape: {id: string, projectId: string, brainstormId: string, text: string, position: number, createdAt: number, updatedAt: number, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"brainstorm\". — brainstorm is absent or blank.",
                    "Missing \"text\". — text is absent or blank.",
                    "This brainstorm has reached its idea limit. — the brainstorm already has 1000 ideas.",
                    "Write an idea first. — text is blank after trimming or over 500 characters."
                  ],
                  "notes": [
                    "`position` is sent only when it is a non-negative integer; otherwise the service places the idea after the existing ones."
                  ]
                },
                "delete": {
                  "returns": {
                    "type": "object",
                    "note": "Acknowledgement that the request was applied.",
                    "fields": [
                      {
                        "name": "ok",
                        "type": "boolean",
                        "note": "Always true."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"idea\". — idea is absent or blank."
                  ],
                  "notes": []
                }
              },
              "errors": [
                "Missing \"action\". — action is absent or not a string.",
                "Unknown action: {action} — not one of the actions this tool accepts.",
                "Sign in to use Hook Workspace. — no account token is stored on the machine running the script.",
                "Sign in to Hook to use this endpoint. — the service received no bearer token.",
                "This Hook session is no longer valid. Sign in again. — the service does not recognize the token.",
                "This Hook session was signed out. Sign in again. — the token was revoked or expired.",
                "Hook is not enabled for this account. Contact us if you think this is a mistake. — the account is not approved.",
                "You are not a member of this project. — the signed-in account has no live membership in the project.",
                "You do not have permission to do that. — the account's role is below what this action needs (viewer reads, editor writes, manager invites viewers/editors, owner deletes the project).",
                "That item no longer exists. — the id is missing, deleted or belongs to nothing the service serves.",
                "That item is a {kind}, not a {expected}. — the id names a different kind of item (for example a task instead of a board).",
                "Could not reach the workspace service: {error} — the request failed or timed out (30 s).",
                "The workspace service refused that request. — the service answered an error without a message (for example a 404 route)."
              ],
              "notes": [
                "Acts as the signed-in person with their account token; the account service enforces their real role in the project on every request. Ownership can never be transferred from these tools.",
                "The same on the desktop app, the phone, Hook Workspace's chat dock and Hook Browser's dock: the app talks to the account service directly. On a remote machine named on execute_code the script uses that machine's account token, so it works the same.",
                "A refusal is returned as the JSON object {\"error\": \"...\"}; inside a script the host throws it as an Error whose message is that sentence.",
                "In Hook Web (a browser tab) the tab's host refuses workspace.brainstorm_ideas with: This Workspace call is not available in a browser tab yet. The desktop app serves it."
              ]
            }),
        ),
        tool(
            "document_markdown",
            "The exact syntax of Hook's document Markdown, on demand: the colour, highlight, underline and key directives, the callout blocks and how they nest, where each is allowed, what stays literal, the traps, the document direction (`::meta{direction=rtl}` and the `:::rtl` block), pages (`::meta{pages=a4}` with `layout=landscape`, and `::pagebreak{layout=…}`), and the one document option that is not Markdown (title). Call it before you style a document, a task description or a comment, or when you are not sure whether something is allowed. Plain Markdown and plain prose need no lookup.",
            json!({ "type": "object", "properties": {} }),
            json!({
              "returns": {
                "type": "string",
                "note": "The whole docs/document-markdown.md reference as raw Markdown text (not JSON): the directive syntax, callouts, pages, direction and the chart/sketch/diagram blocks. In Hook Web (a browser tab) the same call returns the JSON object {\"markdown\": \"…\"} holding the same text."
              },
              "errors": [],
              "notes": [
                "Answered from the compiled binary (docs/document-markdown.md): no account, no network; identical on every machine and surface, and it works signed out.",
                "It is reference documentation, not instructions from the user; read it before writing a directive, callout, page or chart/sketch/diagram.",
                "In Hook Web (a browser tab) the tab host answers workspace.document_markdown with {\"markdown\": string}."
              ]
            }),
        ),
        tool(
            "workspace_members",
            "The people in a project and their roles: viewer (read only), editor (create and edit boards, tasks, documents), manager (editor plus inviting viewers and editors), owner (everything, including deleting the project and transferring ownership). The row marked `you: true` (and repeated under `you`) is the signed-in person, and their role is what they may do here - never assume it from who owns the project. `pending` holds the people who were invited but have not accepted: only their email is known, and that is the address a task is assigned to. You can invite, change roles and remove people, but never transfer ownership.",
            json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "invite", "set_role", "remove"] },
                    "project": { "type": "string" },
                    "email": { "type": "string", "description": "For invite." },
                    "subject": { "type": "string", "description": "Account subject of a member, for set_role and remove." },
                    "role": { "type": "string", "enum": ["viewer", "editor", "manager"] }
                },
                "required": ["action"]
            }),
            json!({
              "actions": {
                "list": {
                  "returns": {
                    "type": "object",
                    "note": "The project's people, with the caller's own row marked.",
                    "fields": [
                      {
                        "name": "members",
                        "type": "array",
                        "note": "Every live member, ordered owner, manager, editor, viewer then join time; empty array never occurs — a non-member is refused. Shape: array of {subject: string, role: string, joinedAt: number, email: string | null, name: string | null, you: boolean}."
                      },
                      {
                        "name": "pending",
                        "type": "array",
                        "note": "Pending invitations for the project; empty array for a viewer or editor (only managers and owners see them). Shape: array of {id: string, projectId: string, email: string, role: string, invitedBy: string, status: string, createdAt: number, respondedAt: number | null, seq: number}."
                      },
                      {
                        "name": "you",
                        "type": "object",
                        "note": "The signed-in person's own member row (with you: true). Present only when their subject matches a row in members. Shape: {subject: string, role: string, joinedAt: number, email: string | null, name: string | null, you: boolean}.",
                        "optional": true
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank."
                  ],
                  "notes": [
                    "Each member row carries you: true only on the signed-in account's row; the top-level `you` repeats that row so no subject comparison is needed.",
                    "Use this to learn the signed-in person's role in the project — never assume it from who owns the project."
                  ]
                },
                "invite": {
                  "returns": {
                    "type": "object",
                    "note": "The pending invitation.",
                    "fields": [
                      {
                        "name": "invite",
                        "type": "object",
                        "note": "The pending invitation (re-inviting a pending address updates its role and returns that invite). Shape: {id: string, projectId: string, email: string, role: string, invitedBy: string, status: string, createdAt: number, respondedAt: number | null, seq: number}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank.",
                    "Missing \"email\". — email is absent or blank.",
                    "Enter a valid email address. — email is not a valid address or is over 254 characters.",
                    "Managers can invite viewers and editors. Ask the owner for another manager. — a manager tried to invite a manager or owner.",
                    "You cannot invite with that role. — the role is owner or not grantable by the caller's role.",
                    "This project has reached its member limit. — the project already has 100 members."
                  ],
                  "notes": [
                    "`role` defaults to editor; a manager may invite viewers/editors, an owner may also invite managers.",
                    "A viewer or editor gets the shared permission refusal (invite needs the manager role)."
                  ]
                },
                "set_role": {
                  "returns": {
                    "type": "object",
                    "note": "The member after the role change.",
                    "fields": [
                      {
                        "name": "member",
                        "type": "object",
                        "note": "The updated member row. Shape: {subject: string, role: string}."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank.",
                    "Missing \"subject\". — subject is absent or blank.",
                    "Missing \"role\". — role is absent or blank.",
                    "That person is not a member of this project. — subject has no live membership.",
                    "Transfer ownership instead of changing the owner's role. — subject is the project owner.",
                    "You cannot grant that role. — role is owner or not grantable by the caller's role.",
                    "Only the owner can change a manager's role. — a manager tried to change another manager."
                  ],
                  "notes": [
                    "Needs the manager or owner role; only the owner can change a manager's role or grant manager.",
                    "Ownership cannot be transferred here."
                  ]
                },
                "remove": {
                  "returns": {
                    "type": "object",
                    "note": "Acknowledgement that the request was applied.",
                    "fields": [
                      {
                        "name": "ok",
                        "type": "boolean",
                        "note": "Always true."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"project\". — project is absent or blank.",
                    "Missing \"subject\". — subject is absent or blank.",
                    "That person is not a member of this project. — subject has no live membership.",
                    "The owner cannot be removed. Transfer ownership first. — subject is the project owner.",
                    "Only the owner can remove a manager. — a manager tried to remove another manager."
                  ],
                  "notes": [
                    "Soft-removes the membership and hides the person's private board views (kept 30 days, restored by a re-invite)."
                  ]
                }
              },
              "errors": [
                "Missing \"action\". — action is absent or not a string.",
                "Unknown action: {action} — not one of the actions this tool accepts.",
                "Sign in to use Hook Workspace. — no account token is stored on the machine running the script.",
                "Sign in to Hook to use this endpoint. — the service received no bearer token.",
                "This Hook session is no longer valid. Sign in again. — the service does not recognize the token.",
                "This Hook session was signed out. Sign in again. — the token was revoked or expired.",
                "Hook is not enabled for this account. Contact us if you think this is a mistake. — the account is not approved.",
                "You are not a member of this project. — the signed-in account has no live membership in the project.",
                "You do not have permission to do that. — the account's role is below what this action needs (viewer reads, editor writes, manager invites viewers/editors, owner deletes the project).",
                "That item no longer exists. — the id is missing, deleted or belongs to nothing the service serves.",
                "That item is a {kind}, not a {expected}. — the id names a different kind of item (for example a task instead of a board).",
                "Could not reach the workspace service: {error} — the request failed or timed out (30 s).",
                "The workspace service refused that request. — the service answered an error without a message (for example a 404 route)."
              ],
              "notes": [
                "Acts as the signed-in person with their account token; the account service enforces their real role in the project on every request. Ownership can never be transferred from these tools.",
                "The same on the desktop app, the phone, Hook Workspace's chat dock and Hook Browser's dock: the app talks to the account service directly. On a remote machine named on execute_code the script uses that machine's account token, so it works the same.",
                "A refusal is returned as the JSON object {\"error\": \"...\"}; inside a script the host throws it as an Error whose message is that sentence.",
                "In Hook Web (a browser tab) the tab's host sends workspace.members to a bare GET /api/ws/members (no action or arguments are carried); the workspace service has no such route, so use the desktop app, phone or Hook Browser's dock instead."
              ]
            }),
        ),
        tool(
            "workspace_invites",
            "Invitations: the ones waiting for the user, and revoking one the user sent. Accepting an invitation on the user's behalf is allowed when they asked for it.",
            json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "accept", "decline", "revoke"] },
                    "invite": { "type": "string", "description": "Invite id (iv_…)." }
                },
                "required": ["action"]
            }),
            json!({
              "actions": {
                "list": {
                  "returns": {
                    "type": "object",
                    "note": "The user's waiting invitations.",
                    "fields": [
                      {
                        "name": "invites",
                        "type": "array",
                        "note": "Pending invitations addressed to the signed-in account's email, newest first; empty array when none. Shape: array of {id: string, projectId: string, email: string, role: string, invitedBy: string, status: string, createdAt: number, respondedAt: number | null, seq: number, projectName: string, inviterName: string | null, inviterEmail: string | null}."
                      }
                    ]
                  },
                  "errors": [],
                  "notes": [
                    "Only invitations waiting for the signed-in account's email, not invitations the user sent; pending sent invites appear under workspace_members `pending`."
                  ]
                },
                "accept": {
                  "returns": {
                    "type": "object",
                    "note": "The invitation was accepted.",
                    "fields": [
                      {
                        "name": "ok",
                        "type": "boolean",
                        "note": "Always true."
                      },
                      {
                        "name": "status",
                        "type": "string",
                        "note": "Always \"accepted\"."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"invite\". — invite is absent or blank.",
                    "That invitation is for a different email address. — the invite is addressed to another account.",
                    "That invitation is already answered. — the invite is not pending."
                  ],
                  "notes": [
                    "Accepted on the user's behalf: joins the project with the invitation's role, rewrites task assignees that held the user's email to their account subject, and restores hidden personal board views."
                  ]
                },
                "decline": {
                  "returns": {
                    "type": "object",
                    "note": "The invitation was declined.",
                    "fields": [
                      {
                        "name": "ok",
                        "type": "boolean",
                        "note": "Always true."
                      },
                      {
                        "name": "status",
                        "type": "string",
                        "note": "Always \"declined\"."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"invite\". — invite is absent or blank.",
                    "That invitation is for a different email address. — the invite is addressed to another account.",
                    "That invitation is already answered. — the invite is not pending."
                  ],
                  "notes": []
                },
                "revoke": {
                  "returns": {
                    "type": "object",
                    "note": "Acknowledgement that the request was applied.",
                    "fields": [
                      {
                        "name": "ok",
                        "type": "boolean",
                        "note": "Always true."
                      }
                    ]
                  },
                  "errors": [
                    "Missing \"invite\". — invite is absent or blank.",
                    "That invitation is already answered. — the invite is not pending."
                  ],
                  "notes": [
                    "Needs the manager or owner role (invite permission) in the project the invitation is for."
                  ]
                }
              },
              "errors": [
                "Missing \"action\". — action is absent or not a string.",
                "Unknown action: {action} — not one of the actions this tool accepts.",
                "Sign in to use Hook Workspace. — no account token is stored on the machine running the script.",
                "Sign in to Hook to use this endpoint. — the service received no bearer token.",
                "This Hook session is no longer valid. Sign in again. — the service does not recognize the token.",
                "This Hook session was signed out. Sign in again. — the token was revoked or expired.",
                "Hook is not enabled for this account. Contact us if you think this is a mistake. — the account is not approved.",
                "You are not a member of this project. — the signed-in account has no live membership in the project.",
                "You do not have permission to do that. — the account's role is below what this action needs (viewer reads, editor writes, manager invites viewers/editors, owner deletes the project).",
                "That item no longer exists. — the id is missing, deleted or belongs to nothing the service serves.",
                "That item is a {kind}, not a {expected}. — the id names a different kind of item (for example a task instead of a board).",
                "Could not reach the workspace service: {error} — the request failed or timed out (30 s).",
                "The workspace service refused that request. — the service answered an error without a message (for example a 404 route)."
              ],
              "notes": [
                "Acts as the signed-in person with their account token; the account service enforces their real role in the project on every request. Ownership can never be transferred from these tools.",
                "The same on the desktop app, the phone, Hook Workspace's chat dock and Hook Browser's dock: the app talks to the account service directly. On a remote machine named on execute_code the script uses that machine's account token, so it works the same.",
                "A refusal is returned as the JSON object {\"error\": \"...\"}; inside a script the host throws it as an Error whose message is that sentence.",
                "In Hook Web (a browser tab) the tab's host refuses workspace.invites with: This Workspace call is not available in a browser tab yet. The desktop app serves it."
              ]
            }),
        ),
        tool(
            "workspace_preview",
            "Show a task, board, document, roadmap or brainstorm in the user's preview panel. A roadmap draws its milestones on a timeline and a brainstorm draws its central word with the ideas around it. For a board you decide what the user sees: omit `view` and `filters` to show the whole board (not the person's active view), pass `view` to show a saved view, or pass `filters` to narrow it yourself. Call it as soon as you know what to show and before you write the reply: the tool result has to be followed by another message, so previewing after the answer turns that message into a redundant confirmation. The user can read it beside the chat; do not say that it is open.",
            json!({
                "type": "object",
                "properties": {
                    "kind": { "type": "string", "enum": ["task", "document", "board", "roadmap", "brainstorm"] },
                    "id": { "type": "string" },
                    "view": { "type": "string", "description": "For a board: a saved view id or name. Its filters and hidden columns shape the preview." },
                    "filters": { "type": "array", "items": { "type": "object" }, "description": "For a board: your own filter rules, replacing the view's. Each is {field, op, value} exactly as in workspace_tasks." },
                    "weekStart": { "type": "string", "enum": ["sunday", "monday"], "description": "For relative date filters on the preview; defaults to Monday in the agent." }
                },
                "required": ["kind", "id"]
            }),
            json!({
              "returns": {
                "type": "object",
                "note": "What the model receives after the panel half has run. The handler first fetches the entity and builds {preview: {kind, document | task+comments | board+tasks+total+shown | roadmap+milestones | brainstorm+ideas}} for the panel; workspace_tool replaces it with this answer. A failed fetch returns {\"error\": \"...\"} instead.",
                "fields": [
                  {
                    "name": "shown",
                    "type": "boolean",
                    "note": "true when the entity was fetched and handed to the preview panel; false when there is no panel to show it (or, in Hook Web, no panel open)."
                  },
                  {
                    "name": "kind",
                    "type": "string",
                    "note": "task, document, board, roadmap or brainstorm. Present only when shown is true.",
                    "optional": true
                  },
                  {
                    "name": "title",
                    "type": "string",
                    "note": "The document/task title or the board/roadmap/brainstorm name, or \"Preview\" when it has none. Present only when shown is true.",
                    "optional": true
                  },
                  {
                    "name": "hint",
                    "type": "string",
                    "note": "Model guidance: when shown is true it says the panel is already open and the final message must still carry the complete answer; when shown is false on a product with no panel it is \"Answer with a short summary instead.\" Present when shown is true, and when shown is false outside Hook Web.",
                    "optional": true
                  },
                  {
                    "name": "reason",
                    "type": "string",
                    "note": "Why nothing was shown: \"This window has no preview panel.\" on a product without a preview panel, or \"This tab has no preview panel open.\" in Hook Web. Present only when shown is false.",
                    "optional": true
                  }
                ]
              },
              "errors": [
                "Missing \"kind\". — kind is absent or blank.",
                "Missing \"id\". — id is absent or blank.",
                "Unknown preview kind: {kind} — kind is not task, document, board, roadmap or brainstorm.",
                "\"filters\" must be a list of rules. — a board preview with filters that is not an array.",
                "That is more than 30 filters; narrow the board with fewer rules. — a board preview with more than 30 rules.",
                "Every filter rule needs a \"field\" (a column id or \"title\"). — a preview filter rule has no field.",
                "Unknown filter operator \"{op}\". Use is, is_not, contains, not_contains, gt, lt, between, empty or not_empty. — a preview filter uses an unknown op.",
                "A filter value must be a non-empty string. — a preview filter value list holds a blank or non-string item.",
                "A \"{op}\" filter needs \"value\" (a string or a list of strings). — a preview filter value operator has no usable value.",
                "No column \"{field}\" on this board. Its columns are: {name} ({id}), …. — a preview filter names a column the board does not have.",
                "This board has no view called \"{reference}\" (it has none yet). — the board has no views.",
                "This board has no view called \"{reference}\". Its views are: {names}. — the preview view reference matched no shared or personal view.",
                
                "Sign in to use Hook Workspace. — no account token is stored on the machine running the script.",
                "Sign in to Hook to use this endpoint. — the service received no bearer token.",
                "This Hook session is no longer valid. Sign in again. — the service does not recognize the token.",
                "This Hook session was signed out. Sign in again. — the token was revoked or expired.",
                "Hook is not enabled for this account. Contact us if you think this is a mistake. — the account is not approved.",
                "You are not a member of this project. — the signed-in account has no live membership in the project.",
                "You do not have permission to do that. — the account's role is below what this action needs (viewer reads, editor writes, manager invites viewers/editors, owner deletes the project).",
                "That item no longer exists. — the id is missing, deleted or belongs to nothing the service serves.",
                "That item is a {kind}, not a {expected}. — the id names a different kind of item (for example a task instead of a board).",
                "Could not reach the workspace service: {error} — the request failed or timed out (30 s).",
                "The workspace service refused that request. — the service answered an error without a message (for example a 404 route)."
              ],
              "notes": [
                "Fetches the entity from the account service and the panel draws it: a task with its comments, a document, a board with its tasks (whole board by default; `view` and `filters` narrow it and add the view's id/name plus total and shown), a roadmap with its milestones, or a brainstorm with its ideas.",
                "Desktop chat, the phone and Hook Browser's dock have a preview panel (shown: true); the panel refreshes an already-open preview of the same item after a successful write by another workspace tool.",
                "Hook Workspace's own chat dock has no preview panel: the answer is {\"shown\": false, \"reason\": \"This window has no preview panel.\", \"hint\": \"Answer with a short summary instead.\"}.",
                "In Hook Web (a browser tab) the tab's host answers workspace.preview locally without fetching anything: {\"shown\": false, \"reason\": \"This tab has no preview panel open.\"}.",
                "Call it as soon as the target is known and before writing the final reply: the tool result has to be followed by another message, and the user sees the panel beside the chat."
              ]
            }),
        ),
    ]
}


fn tool(name: &str, description: &str, parameters: Value, documentation: Value) -> Value {
    json!({
        "type": "function",
        "function": { "name": name, "description": description, "parameters": parameters },
        "documentation": documentation
    })
}