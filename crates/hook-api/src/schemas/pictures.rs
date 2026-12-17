//! The one picture manager, with an `action`.
//!
//! Schemas only: what a function takes and returns. The code that runs one
//! stays in `hook-core`, next to the data it reads.

use serde_json::{json, Value};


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
