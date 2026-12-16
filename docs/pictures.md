# Pictures

One id per picture, one place its bytes live, and every surface in Hook names it
the same way. This is what lets an agent take a picture from a conversation,
put it in a document, work from it while making another, and save it to a
computer — without ever copying bytes around or describing a picture it cannot
find again.

## The id is the picture

```
pic_1a2b3c4d5e6f708192a3b4c5
```

`pic_` plus the first 96 bits of the SHA-256 of the bytes
(`crates/hook-core/src/pictures.rs::id_from_bytes`). The same image is the same
id on every machine, in every product, in a chat, in a document and in a tool
call, because nothing assigns it: it is computed.

Two consequences worth knowing:

- **Uploading twice stores once.** The account's sync service
  (`PUT /api/sync/media/<sha256>`) and the Workspace service
  (`POST /api/ws/projects/<id>/pictures`) are both content-addressed, so a
  picture that is already there is found, not copied.
- **A picture cannot be edited, only replaced.** A change makes new bytes, so a
  new id. `generate_image` is the way to make one from another (`references`).

A chat attachment keeps `Attachment.id`, which is the picture id for anything
stored since pictures had one home, and an `img_…` name for an older chat.
`pictures::picture_id` answers the id either way, from the digest the store has
recorded since the first sync.

## Where the bytes are

| Where | What it holds | Who can read it |
| --- | --- | --- |
| `<product data>/pictures/<id>.<ext>` | every picture this computer holds, from this account | this machine |
| the account's media (`/api/sync/media/<sha256>`) | the pictures a chat shows, uploaded by the sync engine | the account, when its plan and sync switch allow it |
| the Workspace service (`ws_pictures`, `waitlist-data/workspace/pictures/`) | the pictures a **document** shows | the members of the document's project |

The local folder has no index file: the name is the content, so a picture
survives a crash, a re-install and a round trip through sync. `Store::pictures()`
is the only handle to it, and a chat's `images/<chat id>/` folder is only read
for chats written before this existed.

A document's pictures are in the account's project on purpose: a document is
shared with people, and a reference they cannot fetch is a hole in the page.
`GET /api/ws/pictures/<id>` needs only the id — the server looks the picture up,
learns its project and checks the caller's role there. That is why a reader on
another computer, or a phone, draws the picture without knowing anything about
the project.

Deleting a conversation removes the pictures only it showed
(`Store::delete` → `prune_pictures`). A picture another chat still shows, or one
a document references, is kept: a document's copy is in its project anyway, so
the next read fetches it again.

## In a document

A document is Markdown and travels as text, so a picture inside one is a
reference:

```markdown
![A red panda in a spacesuit](hook:picture/pic_1a2b3c4d5e6f708192a3b4c5)
```

- the editor uploads a dropped or picked file to the document's project and
  writes the id (`apps/workspace/src/components/DocumentEditor.tsx`);
- the read view, the formatted editor, the side panel, the phone sheet and a
  chat reply all resolve it through one cache
  (`packages/markdown/src/pictures.ts`), so a page looks the same wherever it is
  drawn;
- the alt text is the caption, and it is what a reader sees while the bytes
  load, or in place of a picture that is gone.

An older document may still hold a `data:image/…;base64,…` URL: that was how a
picture stayed inside the 512 KB a document may be, and it is still drawn. New
pictures never do that.

## An agent's tools

`pictures` is the one tool that speaks about pictures, and it takes an id for
everything:

| Action | What it does |
| --- | --- |
| `list` | the conversation's pictures (`#1`, `#2`, `#last` and their ids), and — with a `document` — the pictures that document uses |
| `look` | opens a picture for the model and shows it in the chat |
| `save` | writes a copy where the person can find it (a folder, or a full file name) |
| `add_to_document` | uploads it to the document's project and writes the reference under a section, or at the end |

`generate_image`'s `references` takes ids as well as `#3` and paths, so a
picture from a document can be the one a new picture is made from. A picture
that a chat does not have locally is fetched from the account by
`pictures::load` — the local store first, then the Workspace service — so an id
works on a machine that never saw the original.

A sub-agent gets the same tool through its own `EngineHost`; a picture it makes
or opens is a message in the child conversation and syncs with it.

## What this does not do yet

- **Hook Browser's dock** has no channel route for pictures, so a reply there
  draws a reference as its caption. The route would be `channel.rs` →
  `hook_channel.cc` → `hook.mojom` → the dock's transport, the same shape as the
  other read routes (`docs/browser-host.md`).
- **No garbage collection beyond a deleted chat.** A picture removed from a
  document stays in its project; a picture nobody references stays on this
  computer until the conversation that made it is deleted.
- **Older documents are not converted.** A `data:` picture keeps working where
  it is; the editor writes ids for anything new.
