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
        ),
        tool(
            "document_markdown",
            "The exact syntax of Hook's document Markdown, on demand: the colour, highlight, underline and key directives, the callout blocks and how they nest, where each is allowed, what stays literal, the traps, the document direction (`::meta{direction=rtl}` and the `:::rtl` block), pages (`::meta{pages=a4}` with `layout=landscape`, and `::pagebreak{layout=…}`), and the one document option that is not Markdown (title). Call it before you style a document, a task description or a comment, or when you are not sure whether something is allowed. Plain Markdown and plain prose need no lookup.",
            json!({ "type": "object", "properties": {} }),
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
        ),
    ]
}


fn tool(name: &str, description: &str, parameters: Value) -> Value {
    json!({
        "type": "function",
        "function": { "name": name, "description": description, "parameters": parameters }
    })
}
