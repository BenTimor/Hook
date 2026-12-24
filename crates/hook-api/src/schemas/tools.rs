//! Hook's own tools: the conversation, machines, projects, web search and pictures, plus the browser's.
//!
//! Schemas only: what a function takes and returns. The code that runs one
//! stays in `hook-core`, next to the data it reads.

use serde_json::{json, Value};

/// Tool surface offered to the chat model. The chat agent never touches files
/// directly: it organises projects and delegates all code work to a coding
/// agent, then reports back in prose.
pub fn definitions() -> Value {
    let mut tools = json!([
        {
            "type": "function",
            "function": {
                "name": "set_title",
                "description": "Name this conversation, or rename it. In your first reply, call it before anything else: the title is how the user finds the conversation in their list, and it is never written from their message. After that, call it again only when the user asks for a different name. Three to six words saying what the conversation is for, in the language the user writes in, with no quotes and no full stop.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "title": { "type": "string", "description": "A name for the conversation, e.g. 'Fixing the invoice totals'." }
                    },
                    "required": ["title"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "list_projects",
                "description": "List every project on the user's account with its description and whether it is a git repo. On a phone, name the machine whose projects you want; on a desktop you may omit it. Call this before deciding where a task belongs.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The exact machine name from list_machines. Required on a phone; omit on a desktop to use this computer." }
                    },
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "create_project",
                "description": "Create a new, empty project folder on one of the user's machines and give it a description. Only use this when the work needs a brand new home. Name the machine, even on a desktop; call list_machines first.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "description": "Folder name, e.g. 'invoice-parser'. Letters, digits, spaces, dots, dashes and underscores." },
                        "description": { "type": "string", "description": "One or two sentences: what this project is and what belongs in it." },
                        "machine": { "type": "string", "description": "The exact machine name from list_machines. Use 'this computer' on the desktop that will hold the folder." }
                    },
                    "required": ["name", "description", "machine"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "delete_project",
                "description": "Delete a project: take it out of the projects list and off the account, and move its folder to that computer's trash. Use it when the user asks to clean up duplicates ('site (2)') or a project they no longer want. Nothing is destroyed: the folder can be restored for seven days with restore_project. Name the machine, even on a desktop; call list_machines first.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "project": { "type": "string", "description": "The project's name, exactly as list_projects shows it." },
                        "machine": { "type": "string", "description": "The exact machine name from list_machines. Use 'this computer' on the desktop that holds the folder." }
                    },
                    "required": ["project", "machine"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "restore_project",
                "description": "Bring back a project that was deleted in the last seven days, or answer with what is in the trash. A deleted project's folder moves to a trash for seven days; after that its copy is gone. Call it with no `project` to see what can still come back, and with one to restore it.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "project": { "type": "string", "description": "The name of a deleted project, as the list this tool answers without a project shows it." },
                        "machine": { "type": "string", "description": "The exact machine name from list_machines. Use 'this computer' on the desktop whose trash it is." }
                    },
                    "required": ["machine"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "update_project_description",
                "description": "Rewrite a project's description so you can find it again later. Keep it short and factual: what the project is, its stack, and what is worth knowing.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "project": { "type": "string", "description": "Project folder name." },
                        "description": { "type": "string", "description": "The new description, one or two sentences." }
                    },
                    "required": ["project", "description"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "remember_in_project",
                "description": "Write one short note into the project's AGENTS.md, the file every agent in that folder reads. Use it when the user tells you something that should shape all future work in that repository: the package manager, how the tests are run, a rule that keeps being broken, a deploy detail. Only from what the user said - never a guess about the codebase, and never a secret. The note stays in a marked block Hook owns; the rest of the file is untouched.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "project": { "type": "string", "description": "Project folder name." },
                        "note": { "type": "string", "description": "One short line, imperative, e.g. 'Use pnpm, not npm.' or 'Run the tests with pnpm test before committing.'" }
                    },
                    "required": ["project", "note"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "list_machines",
                "description": "Which of the user's computers are running Hook right now and what each can host. Call this before choosing a machine when the conversation does not already name one. Every execute_code call takes the exact machine name from this list, even when there is only one.",
                "parameters": { "type": "object", "properties": {}, "additionalProperties": false }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "list_folders",
                "description": "The folders inside one folder of a machine, so work can start where the user means. Call it with no `path` for the places to start from: the folders the user starred there, their home folder, the projects folder and the drives. Then pass a `path` the answer listed to look one level deeper. Folders only; it never reads the files in them.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The exact machine name from list_machines." },
                        "path": { "type": "string", "description": "A full path this machine's previous answer listed. Leave it out to start from the places it offers." }
                    },
                    "required": ["machine"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "web_search",
                "description": "Search the live web and return titles, URLs, snippets and summaries. Use it when the answer depends on current information (recent releases, prices, news, people, documentation) rather than general reasoning or what the user already told you. Cite the URLs you use in your answer.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "Search query, 1-128 characters. Supports site:, after:, before:, lang:, and \"exact phrase\"." },
                        "count": { "type": "integer", "minimum": 1, "maximum": 10, "description": "How many results to return. Default 6." }
                    },
                    "required": ["query"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "look_at_picture",
                "description": "Open a picture that is already on this computer and look at it yourself: a screenshot an agent saved, a photo or chart the user points at, an image inside a project. You get the picture, not a description of it, so use it whenever the answer depends on what is actually in the image.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Path to the image file on this computer, e.g. 'C:/Users/me/Pictures/shot.png' or a path an agent reported." }
                    },
                    "required": ["path"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "generate_image",
                "description": "Make a picture from a description. The picture appears in this conversation for the user to look at, and `save_to` writes a copy to a folder or file on this computer as well (a picture without `save_to` and with attach=false goes to Pictures/Hook). Describe what should be in the frame - subject, style, light, composition - and put any words that must appear in the image in quotes. Give `references` to work from a picture that already exists: a change to it, a style to carry over, two things to combine.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "prompt": { "type": "string", "description": "What the picture shows, in one or two sentences. Say the medium or style when it matters (a photo, a flat illustration, a watercolour)." },
                        "aspect_ratio": { "type": "string", "enum": ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "9:20", "20:9", "9:21", "21:9", "2.35:1"], "description": "Shape of the picture. A portrait for a person standing, 16:9 for a landscape or a slide, 1:1 for an icon or a profile picture. Omit for the model's own choice." },
                        "count": { "type": "integer", "minimum": 1, "maximum": 4, "description": "How many pictures to make. Default 1; each one costs the user money." },
                        "references": {
                            "type": "array",
                            "items": { "type": "string" },
                            "maxItems": 10,
                            "description": "Pictures to work from, at most 10. `#3` is the third picture in this conversation (they are numbered from 1 in the order they appear, and every picture tool says which number it was given), `#last` is the newest one, a `pic_…` id is any picture Hook holds (one from a document, one a tool listed), and anything else is the path of an image file on this computer. Use this to change, extend or restyle a picture instead of describing it again from scratch."
                        },
                        "save_to": { "type": "string", "description": "A folder or a file path on this computer to also write the picture to, e.g. 'C:/Users/me/Desktop/cover.png'. Omit to leave it in the conversation only." },
                        "attach": { "type": "boolean", "description": "Whether the picture belongs in this conversation. Default true. Use false when the user only asked for a file." }
                    },
                    "required": ["prompt"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "attach_image",
                "description": "Put a picture that is already on this computer into this conversation, so the user sees it. Use it for a screenshot or a file a coding agent produced, a picture the user points at, or a picture you generated earlier and want to show again. The picture is copied into the chat; the original stays where it is.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Path to the image file on this computer, e.g. 'C:/Users/me/Pictures/shot.png'." },
                        "caption": { "type": "string", "description": "One short line to show under the picture. Optional." }
                    },
                    "required": ["path"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "progress_note",
                "description": "Say what the script is doing right now, in one short line the person reads under the conversation while they wait. Call it when what you are doing changes - the search is done, the fix is next - and it replaces the line instead of adding to it. The last note stays until you call it again or the turn ends. Write it for the person, in their language, as a short phrase without a full stop ('Checking the auth tests'); never a log line, a path, code or a tool name. It takes no machine: the script already runs on one.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "text": { "type": "string", "description": "One short line, e.g. 'Searching the project for the redirect'." }
                    },
                    "required": ["text"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "no_update",
                "description": "Say nothing to the user for this progress batch. Use this when there is nothing worth interrupting them for: routine steps, 'still working', 'building now', 'I'll report back', a run that merely settled, no new picture, no milestone.",
                "parameters": { "type": "object", "properties": {}, "additionalProperties": false }
            }
        }
    ]);
    // `ask_user_question` is written on its own: one more level inside this
    // literal reaches `json!`'s recursion limit, and the tool is long enough to
    // deserve its own paragraph.
    if let Some(list) = tools.as_array_mut() {
        list.insert(1, question_definition());
    }
    tools
}

/// A browser, on the machine that has one.
///
/// The message a browser sends already carries the active tab, its address and
/// its title; these tools are for everything else — the other tabs, the page
/// itself (which is far too large to travel with every message), and doing
/// something to it.
///
/// `run_js` and `browser_cdp` are deliberately the last two: a page can do
/// anything through them, so a capability that is missing here is a Rust change
/// and not a new schema.
pub fn browser_definitions() -> Vec<Value> {
    let list = json!([
        {
            "type": "function",
            "function": {
                "name": "list_tabs",
                "description": "List the tabs open in Hook Browser on a machine: each tab's short stable id (like `t3`), title, address and whether it is selected. On a machine whose user is browsing, this is how you find out what they are looking at. Pass that id as `tab` to every other browser tool; opening or closing other tabs never changes it.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The machine with the browser, by name from list_machines. Always required, even for this computer: the conversation has to say where the browser is." }
                    },
                    "required": ["machine"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_page",
                "description": "Read a tab's visible text, including open shadow roots, slots and visible top-layer dialogs. Returns one slice and the page's headings; a long page is read in pieces, so pass `offset` (the `next` value from the previous read) instead of asking again. The numbers in `headings` are not offsets - to find a section, use find_in_page on its words.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The machine with the browser, by name from list_machines." },
                        "tab": { "type": "string", "description": "The tab id from list_tabs, like `t3`." },
                        "offset": { "type": "integer", "minimum": 0, "description": "Characters to skip. Default 0; use the `next` value from the last read." },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 40000, "description": "How many characters to return. Default 8000, which is usually enough to answer from." }
                    },
                    "required": ["machine", "tab"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "find_in_page",
                "description": "Search inside a tab for words or a pattern, without reading the whole page: returns up to ten short snippets with the character offset of each, which read_page can start from. Sees open shadow DOM, slots and visible top-layer dialogs. Faster and cheaper than paging through a long page.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The machine with the browser, by name from list_machines." },
                        "tab": { "type": "string", "description": "The tab id from list_tabs, like `t3`." },
                        "query": { "type": "string", "description": "The words to look for, case-insensitive. With `regex` set, a regular expression." },
                        "regex": { "type": "boolean", "description": "Treat `query` as a regular expression. Default false." }
                    },
                    "required": ["machine", "tab", "query"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "wait_for_text",
                "description": "Wait until literal text or a regular expression is visible in a tab, or with `gone: true` until it disappears. Resolves as soon as the condition is true and returns where it matched (snippet and character offset); on timeout it returns an error naming the condition, how long it waited and a snippet of what the page actually shows. Reads the same visible text as run_js's __hook.text(), including open shadow roots and top-layer dialogs. Use it instead of sleep loops after an SPA action or while a dialog closes.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The machine with the browser, by name from list_machines." },
                        "tab": { "type": "string", "description": "The tab id from list_tabs, like `t3`." },
                        "text": { "type": "string", "description": "Literal text to wait for (case-insensitive). Pass this or regex, not both." },
                        "regex": { "type": "string", "description": "Regular expression (case-insensitive) to wait for. Pass this or text, not both." },
                        "gone": { "type": "boolean", "description": "Wait until the text or pattern is no longer visible. Default false (wait for it to appear)." },
                        "timeout_ms": { "type": "integer", "minimum": 50, "maximum": 30000, "description": "How long to wait before failing. Default 10000." }
                    },
                    "required": ["machine", "tab"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "screenshot_tab",
                "description": "Look at a tab: capture what it shows now as a picture in this conversation, which you can see and the user sees too. Use it when how the page looks matters - a rendering bug, a chart or image, a layout, a game, a visual check after your change - and the page's text is not enough. A picture costs tokens like any other, so take one when you need it rather than after every step.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The machine with the browser, by name from list_machines. Always required, even for this computer: the conversation has to say where the browser is." },
                        "tab": { "type": "string", "description": "The tab id from list_tabs, like `t3`. Required: name the tab to capture." }
                    },
                    "required": ["machine", "tab"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "open_tab",
                "description": "Open a new tab and resolve only once it is attached, its real page has loaded and it is answering; returns its short stable id, final title and URL so the next call can act on it. Normally it opens as the selected tab in the visible strip (name the source tab with `tab`). With `hidden: true` it opens out of the strip in the same browser profile and signed-in session, takes no focus and never becomes active, and can be revealed later with browser.show. Use this instead of window.open in a script: a popup is blocked and leaves no id to use.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The machine with the browser, by name from list_machines." },
                        "tab": { "type": "string", "description": "The source tab id, like `t3`. Required for a visible tab; optional when hidden is true." },
                        "url": { "type": "string", "description": "The address to open. Omit it for an empty tab." },
                        "hidden": { "type": "boolean", "description": "Open a hidden background tab: full profile and cookies, absent from the visible tab strip, no focus or active state. Default false." }
                    },
                    "required": ["machine"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "show_tab",
                "description": "Move a hidden tab into the user's visible tab strip and select it, bringing its window forward. Its stable id stays the same. Use browser.tabs to see which tabs are hidden; browser.open with hidden: true creates one.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The machine with the browser, by name from list_machines." },
                        "tab": { "type": "string", "description": "The id of the hidden tab to show, from list_tabs." }
                    },
                    "required": ["machine", "tab"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "switch_tab",
                "description": "Select a tab and bring its window to the front, the way clicking it in the strip would. Do this before typing into or scrolling a tab the user is not looking at.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The machine with the browser, by name from list_machines." },
                        "tab": { "type": "string", "description": "The tab id to select, from list_tabs." }
                    },
                    "required": ["machine", "tab"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "close_tab",
                "description": "Close one tab. Other tabs keep their ids, so a saved id stays valid unless that tab itself is closed or gone.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The machine with the browser, by name from list_machines." },
                        "tab": { "type": "string", "description": "The id of the tab to close, from list_tabs." }
                    },
                    "required": ["machine", "tab"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "navigate",
                "description": "Send a tab to an address and wait for it to load, then answer where it landed, its title and whether it finished. Use this instead of assigning location in run_js: a navigation destroys the page's script, so a run_js that navigates never gets to answer.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The machine with the browser, by name from list_machines." },
                        "tab": { "type": "string", "description": "The id of the tab to navigate, from list_tabs." },
                        "url": { "type": "string", "description": "The address to open in that tab." }
                    },
                    "required": ["machine", "tab", "url"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "run_js",
                "description": "Run JavaScript in a tab and return what it evaluates to. `await` and `return` both work at the top level, and the page's own globals are in scope. A `__hook` helper is installed for you: snapshot() lists the interactive elements in composed reading order with a stable ref each, including open shadow roots, slots, custom elements and visible top-layer dialogs; find(text) says where the words are and which element holds them; text(selector?) is the visible text; click(ref), type(ref, value), fill(ref, value), press(key), scroll({to:'bottom'|by:600|target:ref}) and waitFor('text'|'sel:css'|'url:fragment', {timeout_ms}) each act and return what happened; state() includes the visible dialogs, and frames(), errors() and sleep(ms) are there too. A ref belongs to the document that made it, so take a fresh snapshot after a navigation. Throw instead of guessing: the error comes back to you. Return a JSON-able value - the answer is capped at 60,000 characters. Use browser_cdp for trusted clicks and keys, downloads and emulation, and screenshot_tab to look at the page.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The machine with the browser, by name from list_machines." },
                        "tab": { "type": "string", "description": "The id of the tab to run it in, from list_tabs." },
                        "code": { "type": "string", "description": "The JavaScript. A short script that returns JSON beats a long one that console.logs." },
                        "timeout_ms": { "type": "integer", "minimum": 1000, "maximum": 40000, "description": "How long the script may run before the browser stops it. Default 20000." }
                    },
                    "required": ["machine", "tab", "code"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "browser_fill",
                "description": "Fill a text field in a tab like typing or pasting: an <input> (text-like), <textarea> or contenteditable, including framework-controlled fields and fields inside open shadow DOM. Replaces the value with the native setter and fires input and change events. Name it by a snapshot ref or a CSS selector. Returns the field's new length, so a long Store description fits in one call instead of a huge run_js.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The machine with the browser, by name from list_machines." },
                        "tab": { "type": "string", "description": "The tab id from list_tabs, like `t3`." },
                        "ref": { "type": "string", "description": "An element ref from run_js's __hook.snapshot(), like `e4`." },
                        "selector": { "type": "string", "description": "A CSS selector for the field, also searched inside open shadow roots." },
                        "text": { "type": "string", "description": "The complete text to put in the field. Replaces its current value; empty clears it." }
                    },
                    "required": ["machine", "tab", "text"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "browser_upload",
                "description": "Put local files into a page's <input type=file> in one call — hidden or off-screen inputs, custom-styled uploaders and inputs inside open shadow DOM included. Name the input by a snapshot ref or CSS selector; pass absolute paths on the machine running Hook Browser. Works with multiple files when the input has the multiple attribute, fires the native input and change events frameworks listen for, and rejects missing paths, folders, non-file targets and accept mismatches with a clear error. Returns the selected files' names, sizes and the input's accept.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The machine with the browser, by name from list_machines." },
                        "tab": { "type": "string", "description": "The tab id from list_tabs, like `t3`." },
                        "ref": { "type": "string", "description": "An element ref for the file input from run_js's __hook.snapshot(), like `e4`." },
                        "selector": { "type": "string", "description": "A CSS selector for the file input, searched through open shadow roots too." },
                        "files": { "type": "array", "minItems": 1, "items": { "type": "string" }, "description": "Absolute paths of local files on the machine running the browser." }
                    },
                    "required": ["machine", "tab", "files"],
                    "additionalProperties": false
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "browser_cdp",
                "description": "Send one Chrome DevTools Protocol command to a tab and return its result object. This is the escape hatch for what run_js cannot do: trusted input (Input.dispatchMouseEvent and Input.dispatchKeyEvent are the only clicks and keys a page counts as the user's), navigation (Page.navigate, Page.reload, Page.navigateToHistoryEntry), emulation (Emulation.setDeviceMetricsOverride, setCPUThrottlingRate, setGeolocationOverride), files (DOM.setFileInputFiles), the accessibility tree (Accessibility.getFullAXTree), dialogs (Page.handleJavaScriptDialog), and the page's own tool registry (WebMCP.*). A binary result - a screenshot, a PDF - is dropped and reported as `omitted`: use `screenshot_tab` to see the page, and `run_js` to read it.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "machine": { "type": "string", "description": "The machine with the browser, by name from list_machines." },
                        "tab": { "type": "string", "description": "The id of the tab to send it to, from list_tabs." },
                        "method": { "type": "string", "description": "The protocol method, like `Page.captureScreenshot` or `Input.dispatchMouseEvent`." },
                        "params": { "type": "object", "description": "The command's own parameters, exactly as the protocol defines them." }
                    },
                    "required": ["machine", "tab", "method"],
                    "additionalProperties": false
                }
            }
        }
    ]);
    list.as_array().cloned().unwrap_or_default()
}

/// The one tool whose answer comes from the person reading, not from a store:
/// written choices with a description, checkboxes, or a plain sentence. The
/// shape is `question::Question`; `docs/questions.md` is the reference.
fn question_definition() -> Value {
    json!({
        "type": "function",
        "function": {
            "name": "ask_user_question",
            "description": "Ask the user a question, or several at once, and wait for their answer. Use it when the next step is their decision rather than yours: which of two approaches, which name, which folder, whether to delete something, a detail only they know. A question can offer written choices (a radio list, or checkboxes when multiSelect is true) or no choices at all for a free-text answer; the card always offers 'Something else' and a note, so never write those as options. Ask everything you need in one call - the user answers them together and submits once - instead of one question per message. Do not ask what a tool can tell you, and do not ask a question whose answer would not change what you do next.",
            "parameters": {
                "type": "object",
                "properties": {
                    "questions": {
                        "type": "array",
                        "description": "One to six questions, asked together in one card.",
                        "minItems": 1,
                        "maxItems": 6,
                        "items": {
                            "type": "object",
                            "properties": {
                                "question": { "type": "string", "description": "The question itself, as a person reads it, ending in '?'." },
                                "header": { "type": "string", "description": "Two or three words naming the decision, drawn as a chip: 'Database', 'Folder', 'Scope'." },
                                "options": {
                                    "type": "array",
                                    "description": "The written choices, two to eight. Leave it out for a free-text question.",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "label": { "type": "string", "description": "The choice itself, one to five words." },
                                            "description": { "type": "string", "description": "One line saying what it means or what it costs: the part that makes choosing possible." }
                                        },
                                        "required": ["label"],
                                        "additionalProperties": false
                                    }
                                },
                                "multiSelect": { "type": "boolean", "description": "True for checkboxes (any number of choices); false or omitted for a single choice." }
                            },
                            "required": ["question"],
                            "additionalProperties": false
                        }
                    }
                },
                "required": ["questions"],
                "additionalProperties": false
            }
        }
    })
}
