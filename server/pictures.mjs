import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * The pictures a Hook Workspace document shows.
 *
 * A document is Markdown and travels as text, so a picture inside one is a
 * reference — `![caption](hook:picture/pic_…)` — and the bytes live here, on
 * the account, under the document's project. That is what makes a shared
 * document show its pictures to the other people in it: the poster's computer is
 * not in the room.
 *
 * The id is derived from the bytes (the first 96 bits of their SHA-256), which
 * is the same rule the desktop uses (`crates/hook-core/src/pictures.rs`), so one
 * picture is one id on every device and one file here. Uploading the same
 * picture twice stores it once.
 *
 * Who may read a picture is decided by the project it belongs to, not by who
 * uploaded it: a member of the project reads it, everyone else does not. The
 * row is looked up first, because a reader fetching a picture out of a document
 * knows the id and nothing else.
 */

export const PICTURE_ID = /^pic_[0-9a-f]{24}$/;
/** One picture. The desktop downscales before it uploads; this is the ceiling. */
export const MAX_PICTURE_BYTES = 8 * 1024 * 1024;
export const PICTURE_LIMITS = {
  picturesPerProject: 2_000,
  pictureBytes: MAX_PICTURE_BYTES,
};

const MIME_EXTENSION = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** The format the bytes actually are, or null. A label is never taken on trust. */
export function sniffMime(bytes) {
  if (!bytes || bytes.length < 12) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") {
    return "image/webp";
  }
  if (bytes.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  return null;
}

/** Width and height from the header, as a display hint. */
export function pictureSize(bytes, mime) {
  try {
    if (mime === "image/png" && bytes.length > 24) {
      return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
    }
    if (mime === "image/gif" && bytes.length > 10) {
      return [bytes.readUInt16LE(6), bytes.readUInt16LE(8)];
    }
    if (mime === "image/webp" && bytes.toString("latin1", 12, 16) === "VP8X" && bytes.length > 30) {
      return [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)];
    }
    if (mime === "image/jpeg") {
      let at = 2;
      while (at + 9 < bytes.length) {
        if (bytes[at] !== 0xff) {
          at += 1;
          continue;
        }
        const marker = bytes[at + 1];
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)];
        }
        const length = bytes.readUInt16BE(at + 2);
        if (length < 2) break;
        at += 2 + length;
      }
    }
  } catch {
    // A header Hook cannot read is a size hint of zero, not a failure.
  }
  return [0, 0];
}

export function pictureId(bytes) {
  return `pic_${createHash("sha256").update(bytes).digest("hex").slice(0, 24)}`;
}

export function pictureRoot(env = {}) {
  return resolve(env.WORKSPACE_PICTURES_ROOT || "waitlist-data/workspace/pictures");
}

/**
 * The store itself: the table, the files, and the two questions the router
 * asks — "store this in a project" and "give me this picture for someone who
 * may read it".
 */
export function createPictures({ db, env = {}, limits = PICTURE_LIMITS }) {
  migrate(db);
  const root = pictureRoot(env);
  const caps = { ...PICTURE_LIMITS, ...limits };

  const fileOf = (id, mime) => join(root, `${id}.${MIME_EXTENSION[mime] ?? "png"}`);

  function put({ project, subject, bytes }) {
    const mime = sniffMime(bytes);
    if (!mime) {
      return { error: "That file is not a PNG, JPEG, WebP or GIF picture." };
    }
    if (bytes.length > caps.pictureBytes) {
      return {
        error: `That picture is over the ${Math.round(caps.pictureBytes / (1024 * 1024))} MB limit.`,
        code: "picture_too_large",
      };
    }
    const digest = createHash("sha256").update(bytes).digest("hex");
    const id = `pic_${digest.slice(0, 24)}`;
    const existing = db
      .prepare("SELECT * FROM ws_pictures WHERE id = ? AND project_id = ?")
      .get(id, project);
    if (existing) return { picture: shapePicture(existing) };

    const count = db
      .prepare("SELECT COUNT(*) AS total FROM ws_pictures WHERE project_id = ?")
      .get(project).total;
    if (count >= caps.picturesPerProject) {
      return {
        error: `This project already holds ${caps.picturesPerProject.toLocaleString("en")} pictures.`,
        code: "pictures_full",
      };
    }

    const file = fileOf(id, mime);
    mkdirSync(dirname(file), { recursive: true });
    // A second upload of the same bytes, into another project, finds the file
    // already here: the id is the content, so the file is written once.
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(temporary, bytes);
      renameSync(temporary, file);
    } catch {
      // Another request wrote the same picture a moment earlier; its file is
      // the same bytes.
    }

    const [width, height] = pictureSize(bytes, mime);
    db.prepare(
      `INSERT OR IGNORE INTO ws_pictures
         (id, project_id, subject, sha256, mime, width, height, size, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, project, subject, digest, mime, width, height, bytes.length, Date.now());
    const row = db
      .prepare("SELECT * FROM ws_pictures WHERE id = ? AND project_id = ?")
      .get(id, project);
    return { picture: shapePicture(row) };
  }

  /**
   * The bytes, for a caller the router has already vetted: `allowed` says
   * whether this person may read this picture's project.
   */
  function read(id, allowed) {
    if (!PICTURE_ID.test(id)) return { error: "Invalid picture id.", status: 400 };
    const rows = db.prepare("SELECT * FROM ws_pictures WHERE id = ?").all(id);
    if (!rows.length) return { error: "That picture is not here.", status: 404 };
    const row = rows.find((candidate) => allowed(candidate.project_id));
    if (!row) return { error: "That picture is not here.", status: 404 };
    const file = fileOf(row.id, row.mime);
    try {
      return { picture: shapePicture(row), bytes: readFileSync(file) };
    } catch {
      return { error: "That picture is not here.", status: 404 };
    }
  }

  return { put, read, fileOf, root };
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ws_pictures (
      id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      mime TEXT NOT NULL,
      width INTEGER NOT NULL DEFAULT 0,
      height INTEGER NOT NULL DEFAULT 0,
      size INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (id, project_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS ws_pictures_project ON ws_pictures(project_id);
  `);
}

function shapePicture(row) {
  return {
    id: row.id,
    mime: row.mime,
    width: row.width,
    height: row.height,
    size: row.size,
    projectId: row.project_id,
    createdAt: row.created_at,
  };
}
