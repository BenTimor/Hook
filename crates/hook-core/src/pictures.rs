//! Pictures: one identity for every image, wherever Hook shows it.
//!
//! A picture used to be three things — a chat attachment, an embedded data URL
//! in a document, a file an agent saved — with no name in common. Here it is
//! one: `pic_` plus the first 96 bits of the SHA-256 of its bytes. The id is a
//! function of the picture, so the same image is the same id on every machine,
//! in a chat, in a document, and in a tool call — and the store writes it once,
//! under the name it already has.
//!
//! The files live in `<product data>/pictures/<id>.<ext>`, beside the chats and
//! not inside one: deleting a conversation must not empty a document. A chat
//! attachment keeps its own `Attachment.id` for older chats, and
//! [`picture_id`] answers the id either way.
//!
//! Two things reach past this machine, and both are deliberate:
//!
//! - a picture a document references is stored by the Workspace service, in the
//!   document's project, so everyone the document is shared with can see it
//!   (`workspace.rs::upload_picture`, `server/pictures.mjs`);
//! - a chat's pictures are uploaded to the account by the ordinary sync engine,
//!   content-addressed by the same digest.
//!
//! So `load` asks the local store first and the account second, and a reference
//! in a document resolves on a machine that never saw the original.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{json, Value};

use crate::state::AppState;
use crate::store::{
    base64_encode, image_size, sha256_hex, write_atomic, Attachment, MAX_IMAGE_BYTES,
};

/// Every picture id starts with this.
pub const PREFIX: &str = "pic_";

/// How much of the digest an id keeps: 96 bits, so two different pictures
/// sharing an id is not something a person will see.
const ID_DIGITS: usize = 24;

/// The id of these bytes.
pub fn id_from_bytes(bytes: &[u8]) -> String {
    format!("{PREFIX}{}", &sha256_hex(bytes)[..ID_DIGITS])
}

/// True for a well-formed picture id. Everything that takes one checks it
/// first: an id reaches the filesystem and a URL.
pub fn is_picture_id(value: &str) -> bool {
    value.len() == PREFIX.len() + ID_DIGITS
        && value.starts_with(PREFIX)
        && value[PREFIX.len()..]
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// The four formats Hook stores and draws, recognised by their own header.
pub fn is_picture_bytes(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || bytes.starts_with(b"\xff\xd8\xff")
        || bytes.starts_with(b"GIF8")
        || (bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP")
}

/// The picture id of a chat attachment. New pictures are stored under it; an
/// older one is named by its own digest, which the store recorded anyway.
pub fn picture_id(attachment: &Attachment) -> Option<String> {
    if is_picture_id(&attachment.id) {
        return Some(attachment.id.clone());
    }
    attachment
        .sha256
        .as_deref()
        .map(str::trim)
        .filter(|digest| digest.len() >= ID_DIGITS)
        .map(|digest| format!("{PREFIX}{}", &digest[..ID_DIGITS]))
}

/// One picture this machine holds.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Picture {
    pub id: String,
    pub mime: String,
    pub width: u32,
    pub height: u32,
    pub bytes: u64,
}

impl Picture {
    /// "1024x1024 png": what a model can say about a picture it cannot see.
    pub fn describe(&self) -> String {
        let format = self.mime.trim_start_matches("image/");
        if self.width > 0 && self.height > 0 {
            format!("{}x{} {format}", self.width, self.height)
        } else {
            format.to_string()
        }
    }
}

/// Every picture this computer holds, in one folder.
///
/// There is no index file on purpose: the name is the content, so a picture is
/// still there after a crash mid-write, after a re-install, and on a machine
/// that received it through sync. Listing reads the folder.
#[derive(Debug, Clone)]
pub struct PictureStore {
    root: PathBuf,
}

impl PictureStore {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            root: data_dir.join("pictures"),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The file behind an id, when this machine has it.
    pub fn path(&self, id: &str) -> Option<PathBuf> {
        if !is_picture_id(id) {
            return None;
        }
        let prefix = format!("{id}.");
        fs::read_dir(&self.root)
            .ok()?
            .flatten()
            .find(|entry| entry.file_name().to_string_lossy().starts_with(&prefix))
            .map(|entry| entry.path())
    }

    pub fn has(&self, id: &str) -> bool {
        self.path(id).is_some()
    }

    /// Keep these bytes under the id they already are.
    ///
    /// The same picture arrives here from a composer, a coding agent's
    /// screenshot, a document another machine wrote and the picture endpoint —
    /// and every one of them is one file. A second write of the same bytes is
    /// skipped rather than overwriting what is there.
    pub fn put(&self, bytes: &[u8], mime_hint: Option<&str>) -> Result<Picture, String> {
        if bytes.is_empty() {
            return Err("That picture is empty.".into());
        }
        // The bytes decide what a picture is, never the name it arrived with.
        if !is_picture_bytes(bytes) {
            return Err("That file is not a picture Hook can show (PNG, JPEG, WebP or GIF).".into());
        }
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(format!(
                "That picture is {:.1} MB; the limit is {} MB.",
                bytes.len() as f64 / 1_048_576.0,
                MAX_IMAGE_BYTES / 1_048_576
            ));
        }
        let id = id_from_bytes(bytes);
        let mime = crate::imagegen::mime_of(bytes, mime_hint);
        if self.path(&id).is_none() {
            let file = self.root.join(format!("{id}.{}", crate::store::extension_for(&mime)?));
            fs::create_dir_all(&self.root)
                .map_err(|error| format!("Could not create {}: {error}", self.root.display()))?;
            write_atomic(&file, bytes)?;
        }
        let (width, height) = image_size(bytes).unwrap_or((0, 0));
        Ok(Picture {
            id,
            mime,
            width,
            height,
            bytes: bytes.len() as u64,
        })
    }

    /// The bytes behind an id, and what they are.
    pub fn read(&self, id: &str) -> Result<(Picture, Vec<u8>), String> {
        let path = self
            .path(id)
            .ok_or_else(|| "That picture is not on this machine.".to_string())?;
        let bytes = fs::read(&path).map_err(|_| "That picture is not on this machine.".to_string())?;
        let mime = crate::imagegen::mime_of(&bytes, None);
        let (width, height) = image_size(&bytes).unwrap_or((0, 0));
        Ok((
            Picture {
                id: id.to_string(),
                mime,
                width,
                height,
                bytes: bytes.len() as u64,
            },
            bytes,
        ))
    }

    /// A picture as the window draws it. A data URL, because the `<img>` that
    /// shows it must not be able to reach the network.
    pub fn data_url(&self, id: &str) -> Result<String, String> {
        let (picture, bytes) = self.read(id)?;
        Ok(format!("data:{};base64,{}", picture.mime, base64_encode(&bytes)))
    }

    /// Everything this machine holds. Newest first, which is the order a person
    /// looks for the picture they just made.
    pub fn list(&self) -> Vec<Picture> {
        let Ok(entries) = fs::read_dir(&self.root) else {
            return Vec::new();
        };
        let mut found: Vec<(std::time::SystemTime, Picture)> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().to_string();
                let id = name.split_once('.').map(|(id, _)| id)?.to_string();
                if !is_picture_id(&id) {
                    return None;
                }
                let modified = entry.metadata().ok()?.modified().ok()?;
                let bytes = fs::read(entry.path()).ok()?;
                let mime = crate::imagegen::mime_of(&bytes, None);
                let (width, height) = image_size(&bytes).unwrap_or((0, 0));
                Some((
                    modified,
                    Picture {
                        id,
                        mime,
                        width,
                        height,
                        bytes: bytes.len() as u64,
                    },
                ))
            })
            .collect();
        found.sort_by(|left, right| right.0.cmp(&left.0));
        found.into_iter().map(|(_, picture)| picture).collect()
    }

    pub fn remove(&self, id: &str) -> bool {
        match self.path(id) {
            Some(path) => fs::remove_file(path).is_ok(),
            None => false,
        }
    }
}

/// Find one picture by id alone: this machine first, then the account.
///
/// `chat` is only a hint — an older chat keeps its pictures in its own folder,
/// and that is where a picture nobody has touched since lives.
pub async fn load(
    state: &AppState,
    chat: Option<&str>,
    id: &str,
) -> Result<(Picture, Vec<u8>), String> {
    if !is_picture_id(id) {
        return Err(format!("`{id}` is not a picture id (they look like pic_1a2b3c…)."));
    }
    if let Ok(found) = state.store.pictures().read(id) {
        return Ok(found);
    }
    if let Some(chat) = chat {
        if let Ok(path) = state.store.image_file(chat, id) {
            if let Ok(bytes) = fs::read(&path) {
                let picture = state.store.pictures().put(&bytes, None)?;
                return Ok((picture, bytes));
            }
        }
    }
    // A picture a document uses belongs to the document's project on the
    // account; the server checks this person's role before answering.
    let (bytes, mime) = state
        .workspace
        .fetch_picture(id)
        .await
        .map_err(|_| format!("There is no picture {id} on this machine or in the account's documents."))?;
    let picture = state.store.pictures().put(&bytes, Some(&mime))?;
    Ok((picture, bytes))
}

/// The picture references inside a document's Markdown, in reading order.
///
/// A document is text: the only thing that says "this is a picture" is an
/// image whose address is `hook:picture/<id>`. Kept a plain scanner rather than
/// a Markdown parser, because the only question is which ids are named.
pub fn references(markdown: &str) -> Vec<(String, String)> {
    let needle = "](hook:picture/";
    let mut found: Vec<(String, String)> = Vec::new();
    let mut at = 0;
    while let Some(hit) = markdown[at..].find(needle) {
        let after = at + hit + needle.len();
        let Some(end) = markdown[after..].find(')').map(|end| after + end) else {
            break;
        };
        let id = markdown[after..end].trim();
        // The alt text is between the `![` and the `](`.
        let alt = markdown[..at + hit]
            .rfind("![")
            .map(|start| markdown[start + 2..at + hit].to_string())
            .unwrap_or_default();
        if is_picture_id(id) && !found.iter().any(|(seen, _)| seen == id) {
            found.push((id.to_string(), alt));
        }
        at = end + 1;
    }
    found
}

/// The Markdown that puts a picture in a document.
pub fn reference_markdown(caption: &str, id: &str) -> String {
    let caption = caption.replace(['\n', '\r'], " ").trim().to_string();
    format!("![{caption}](hook:picture/{id})")
}

// ---------------------------------------------------------------------------
// The agent's half
// ---------------------------------------------------------------------------

/// The one tool that speaks about pictures. Everything else that shows, reads
/// or saves one takes an id from here (or from a picture message in the chat).
pub fn handles(name: &str) -> bool {
    name == "pictures"
}

pub fn definitions() -> Vec<Value> {
    vec![json!({
        "type": "function",
        "function": {
            "name": "pictures",
            "description": "Every picture in Hook has one id, pic_…, and this tool works with it: list what the conversation and a document hold, look at one, save one to this computer, or put one into a Hook Workspace document. A picture can be one from the conversation, one a document already uses, a file on this computer, or one generate_image just made. add_to_document uploads it to the document's project first, so the people the document is shared with can see it too.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "look", "save", "add_to_document"] },
                    "picture": { "type": "string", "description": "A picture id (pic_…). Omit it for add_to_document only to use `path`." },
                    "path": { "type": "string", "description": "A file on this computer: an image to add to a document, or where `save` writes it (a folder or a full file name)." },
                    "document": { "type": "string", "description": "Document id (dc_…), for add_to_document — and for list, to see the pictures a document uses." },
                    "caption": { "type": "string", "description": "For add_to_document: the alt text stored with the picture. Write what it shows; it is also what a reader sees when the picture cannot load." },
                    "section": { "type": "string", "description": "For add_to_document: a heading to put the picture under (`Pricing > Cards`). Omit to add it at the end of the document." },
                    "occurrence": { "type": "integer", "minimum": 1, "description": "Which heading, when several share the name. 1 by default." }
                },
                "required": ["action"],
                "additionalProperties": false
            }
        }
    })]
}

pub async fn execute(
    state: &AppState,
    chat_id: &str,
    _name: &str,
    args: &Value,
) -> crate::turn::ToolOutcome {
    let action = args.get("action").and_then(Value::as_str).unwrap_or_default();
    match action {
        "list" => crate::turn::ToolOutcome::text(list(state, chat_id, args).await),
        "look" => look(state, chat_id, args).await,
        "save" => save(state, chat_id, args).await,
        "add_to_document" => crate::turn::ToolOutcome::text(add_to_document(state, chat_id, args).await),
        other => crate::turn::ToolOutcome::text(
            json!({
                "error": format!("`{other}` is not a pictures action. Use list, look, save or add_to_document.")
            })
            .to_string(),
        ),
    }
}

fn text(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// What the conversation shows, numbered the way a reply can point at it, and
/// what a document uses when one is named.
async fn list(state: &AppState, chat_id: &str, args: &Value) -> String {
    let chat = state.store.load(chat_id).ok();
    let mut rows = Vec::new();
    if let Some(chat) = &chat {
        for (index, attachment) in crate::turn::chat_pictures(chat).iter().enumerate() {
            let id = picture_id(attachment).unwrap_or_else(|| attachment.id.clone());
            rows.push(json!({
                "number": index + 1,
                "picture": id,
                "where": "chat",
                "size": if attachment.width > 0 {
                    format!("{}x{} {}", attachment.width, attachment.height, attachment.mime.trim_start_matches("image/"))
                } else {
                    attachment.mime.trim_start_matches("image/").to_string()
                },
                "what": attachment.kind,
            }));
        }
    }

    let mut out = json!({
        "chat": rows,
        "note": "A picture in this conversation can also be named as its number (#2) or `#last`.",
    });

    if let Some(document) = text(args, "document") {
        let value = match state.workspace.get(&format!("/documents/{document}")).await {
            Ok(value) => value,
            Err(error) => return json!({ "error": error }).to_string(),
        };
        let document = value.get("document").cloned().unwrap_or(value);
        let markdown = document["markdown"].as_str().unwrap_or_default();
        let refs = references(markdown);
        let pictures: Vec<Value> = refs
            .iter()
            .map(|(id, alt)| {
                json!({
                    "picture": id,
                    "caption": alt,
                    "on_this_computer": state.store.pictures().has(id),
                })
            })
            .collect();
        out["document"] = json!({
            "id": document["id"],
            "title": document["title"],
            "rev": document["rev"],
            "pictures": pictures,
        });
    }
    out.to_string()
}

/// Open a picture for the model, and show it in the conversation.
async fn look(state: &AppState, chat_id: &str, args: &Value) -> crate::turn::ToolOutcome {
    let Some(id) = text(args, "picture") else {
        return crate::turn::ToolOutcome::text(
            json!({ "error": "look needs a picture id (pic_…). Use list to see the ids." })
                .to_string(),
        );
    };
    let (picture, bytes) = match load(state, Some(chat_id), &id).await {
        Ok(found) => found,
        Err(error) => return crate::turn::ToolOutcome::text(json!({ "error": error }).to_string()),
    };
    // The chat shows it too: a picture the agent looked at is worth seeing, and
    // this is what keeps it numberable for the next call.
    let attachment = match state.store.save_image(
        chat_id,
        &picture.mime,
        &bytes,
        picture.width,
        picture.height,
        Some("picture"),
    ) {
        Ok(attachment) => attachment,
        Err(error) => {
            return crate::turn::ToolOutcome::text(json!({ "error": error }).to_string())
        }
    };
    let vision = state
        .vision
        .load(std::sync::atomic::Ordering::Relaxed)
        && !state
            .vision_off
            .load(std::sync::atomic::Ordering::Relaxed);
    if !vision {
        return crate::turn::ToolOutcome {
            text: json!({
                "picture": id,
                "size": picture.describe(),
                "note": "The picture is in the chat for the user, but this model cannot see images, so say what you know for certain and never guess what it shows.",
            })
            .to_string(),
            images: Vec::new(),
            picture: Some((String::new(), vec![attachment])),
        };
    }
    crate::turn::ToolOutcome::pictures(
        json!({
            "picture": id,
            "size": picture.describe(),
            "note": "The picture is attached right after this result. Answer from what you actually see in it.",
        })
        .to_string(),
        String::new(),
        vec![attachment],
    )
}

/// Write a copy where the user can find it.
async fn save(state: &AppState, chat_id: &str, args: &Value) -> crate::turn::ToolOutcome {
    let Some(id) = text(args, "picture") else {
        return crate::turn::ToolOutcome::text(
            json!({ "error": "save needs a picture id (pic_…). Use list to see the ids." })
                .to_string(),
        );
    };
    let (picture, bytes) = match load(state, Some(chat_id), &id).await {
        Ok(found) => found,
        Err(error) => return crate::turn::ToolOutcome::text(json!({ "error": error }).to_string()),
    };
    let target = match text(args, "path") {
        Some(path) => std::path::PathBuf::from(path),
        // `save` with no path is "put it on this computer": the folder every
        // other picture Hook writes goes to.
        None => crate::imagegen::default_folder(),
    };
    let image = crate::imagegen::Generated {
        bytes,
        mime: picture.mime.clone(),
        width: picture.width,
        height: picture.height,
    };
    let name = text(args, "caption").unwrap_or_else(|| picture.id.clone());
    match crate::imagegen::save_copy(&target, &image, &name, 0) {
        Ok(path) => crate::turn::ToolOutcome::text(
            json!({
                "picture": picture.id,
                "saved": path.display().to_string(),
                "note": "The file is on this computer now; the picture itself stays in Hook.",
            })
            .to_string(),
        ),
        Err(error) => crate::turn::ToolOutcome::text(json!({ "error": error }).to_string()),
    }
}

/// Put a picture into a workspace document.
///
/// The bytes go to the document's project first: a document is shared with
/// people, and a reference they cannot fetch is a hole in the page. The
/// Markdown then carries the id, not the picture.
async fn add_to_document(state: &AppState, chat_id: &str, args: &Value) -> String {
    let Some(document_id) = text(args, "document") else {
        return json!({ "error": "add_to_document needs the document id (dc_…)." })
            .to_string();
    };
    // The document, so the picture goes to the project that owns it.
    let value = match state.workspace.get(&format!("/documents/{document_id}")).await {
        Ok(value) => value,
        Err(error) => return json!({ "error": error }).to_string(),
    };
    let document = value.get("document").cloned().unwrap_or(value);
    let project = document["projectId"]
        .as_str()
        .ok_or_else(|| "The workspace service did not say which project that document is in.")
        .map(str::to_string);
    let project = match project {
        Ok(project) => project,
        Err(error) => return json!({ "error": error }).to_string(),
    };

    // Which picture: an id from the conversation or a document, or a file.
    let (picture, bytes) = if let Some(id) = text(args, "picture") {
        match load(state, Some(chat_id), &id).await {
            Ok(found) => found,
            Err(error) => return json!({ "error": error }).to_string(),
        }
    } else if let Some(path) = text(args, "path") {
        let source = PathBuf::from(&path);
        let data = match fs::read(&source) {
            Ok(data) => data,
            Err(error) => return json!({ "error": format!("{path}: {error}") }).to_string(),
        };
        match state.store.pictures().put(&data, crate::store::mime_for_path(&source).ok()) {
            Ok(picture) => (picture, data),
            Err(error) => return json!({ "error": error }).to_string(),
        }
    } else {
        return json!({ "error": "add_to_document needs `picture` (an id) or `path` (a file on this computer)." })
            .to_string();
    };

    // The project's own copy: this is what a reader on another machine fetches.
    if let Err(error) = state
        .workspace
        .upload_picture(&project, &bytes, &picture.mime)
        .await
    {
        return json!({ "error": error }).to_string();
    }

    let caption = text(args, "caption").unwrap_or_default();
    let block = reference_markdown(&caption, &picture.id);
    let markdown = document["markdown"].as_str().unwrap_or_default();
    let (updated, applied) = match crate::markdown_edit::apply(
        markdown,
        &match text(args, "section") {
            Some(section) => json!({
                "op": "insert_after_section",
                "section": section,
                "markdown": block,
                "occurrence": args.get("occurrence").and_then(Value::as_u64).unwrap_or(1),
            }),
            None => json!({ "op": "append", "markdown": block }),
        },
    ) {
        Ok(applied) => applied,
        Err(error) => return json!({ "error": error }).to_string(),
    };
    let rev = document["rev"].as_i64().unwrap_or(0);
    let (status, written) = match state
        .workspace
        .raw(
            reqwest::Method::PATCH,
            &format!("/documents/{document_id}"),
            Some(json!({ "markdown": updated, "baseRev": rev })),
        )
        .await
    {
        Ok(answer) => answer,
        Err(error) => return json!({ "error": error }).to_string(),
    };
    if status == 409 {
        return json!({
            "error": "The document changed while the picture was being written, so nothing was saved. Read it again and add the picture to the current revision.",
            "document": document_id,
            "picture": picture.id,
            "markdown": block,
        })
        .to_string();
    }
    if !(200..300).contains(&status) {
        let message = written
            .get("error")
            .and_then(|error| error.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("The workspace service refused that request.");
        return json!({ "error": message }).to_string();
    }
    let answer = json!({
        "document": document_id,
        "title": written["document"]["title"],
        "rev": written["document"]["rev"],
        "picture": picture.id,
        "size": picture.describe(),
        "markdown": block,
        "note": "The picture is in the document, and in its project, so everyone the document is shared with sees it.",
        "applied": applied,
    })
    .to_string();
    // A panel already showing this document is re-read, exactly as a
    // `workspace_documents` edit is: the picture is on screen without closing
    // and reopening the page.
    crate::turn::workspace_changed(state, chat_id, &json!({ "action": "edit" }), &answer).await;
    answer
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::now_ms;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\x02\0\0\0\x01\x80\x08\x06\0\0\0";

    fn store() -> (PictureStore, PathBuf) {
        let dir = std::env::temp_dir().join(format!("hook-pictures-{}", now_ms()));
        (PictureStore::new(&dir), dir)
    }

    #[test]
    fn the_id_is_the_picture() {
        let id = id_from_bytes(PNG);
        assert!(is_picture_id(&id), "{id}");
        assert_eq!(id, id_from_bytes(PNG));
        assert_ne!(id, id_from_bytes(b"\x89PNG\r\n\x1a\nother"));
        assert!(!is_picture_id("pic_"));
        assert!(!is_picture_id("img_0123456789abcdef01234567"));
        assert!(!is_picture_id("pic_0123456789ABCDEF01234567"));
        assert!(!is_picture_id("../pic_0123456789abcdef01234567"));
    }

    #[test]
    fn the_same_picture_is_one_file() {
        let (store, root) = store();
        let first = store.put(PNG, Some("image/png")).unwrap();
        let second = store.put(PNG, None).unwrap();
        assert_eq!(first.id, second.id);
        assert_eq!(first.width, 512);
        assert_eq!(first.height, 384);
        assert!(store.has(&first.id));
        assert_eq!(store.list().len(), 1, "one picture, one file");
        let (read, bytes) = store.read(&first.id).unwrap();
        assert_eq!(bytes, PNG);
        assert_eq!(read.mime, "image/png");
        assert!(store.data_url(&first.id).unwrap().starts_with("data:image/png;base64,"));
        // A missing id is a sentence, not a panic.
        assert!(store.read("pic_000000000000000000000000").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn references_are_read_out_of_a_document() {
        let markdown = "# Cover\n\n![A red panda](hook:picture/pic_0123456789abcdef01234567)\n\
                        Text with a [link](hook:picture/not-an-id) and then\n\
                        ![And again](hook:picture/pic_0123456789abcdef01234567)\n\
                        ![Second](hook:picture/pic_ffffffffffffffffffffffff)";
        let found = references(markdown);
        assert_eq!(
            found,
            vec![
                ("pic_0123456789abcdef01234567".to_string(), "A red panda".to_string()),
                ("pic_ffffffffffffffffffffffff".to_string(), "Second".to_string()),
            ]
        );
        // Two of them, and the Markdown that writes one.
        let block = reference_markdown(" A red panda\nin space ", "pic_0123456789abcdef01234567");
        assert_eq!(
            block,
            "![A red panda in space](hook:picture/pic_0123456789abcdef01234567)"
        );
        assert_eq!(references(&block).len(), 1);
    }

    #[test]
    fn an_older_attachment_still_answers_a_picture_id() {
        let mut attachment = Attachment {
            id: "img_abc".into(),
            file: "img_abc.png".into(),
            mime: "image/png".into(),
            width: 1,
            height: 1,
            bytes: 1,
            kind: None,
            sha256: Some(id_from_bytes(PNG)[PREFIX.len()..].to_string()),
        };
        assert_eq!(
            picture_id(&attachment).as_deref(),
            Some(id_from_bytes(PNG).as_str())
        );
        attachment.sha256 = None;
        assert_eq!(picture_id(&attachment), None);
        attachment.id = id_from_bytes(PNG);
        assert_eq!(
            picture_id(&attachment).as_deref(),
            Some(id_from_bytes(PNG).as_str())
        );
    }
}
