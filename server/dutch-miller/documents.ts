import { db, ensureSchema } from "../db.js";

/**
 * Documents: each partner site's own place to keep files.
 *
 * A contract, an insurance certificate, a signed agreement. The person
 * uploading gives the file a NAME in the system ("Contract"), which is
 * what the list shows; the original filename is kept beside it because
 * it is what arrives when somebody downloads.
 *
 * THE RULES, each of which is enforced here or in the route and never
 * by what the page happens to show:
 *
 *   ONE SITE'S FILES ARE NEVER ANOTHER'S. The account is part of every
 *   lookup, so an id from another partner answers exactly as an id that
 *   never existed. A file can be somebody's contract.
 *
 *   NOTHING IS EVER DELETED. "Delete" is an ARCHIVE: the row and its
 *   bytes stay, with who archived it, when and why. No code path here
 *   issues a DELETE. An archived file is visible and downloadable to an
 *   administrator only, and an administrator can bring it back.
 *
 *   THE BYTES LIVE IN POSTGRES, not on a disk the deployment rebuilds,
 *   same as the proof-of-business document.
 *
 *   THE TYPE IS JUDGED ON THE EXTENSION, against a list. The browser's
 *   content-type is whatever the sender said it was, so it decides
 *   nothing. Anything that could run or render as a page (html, svg,
 *   scripts, executables) is not on the list, and downloads are always
 *   served as attachments with the type WE chose, so a stored file can
 *   never execute in this application's origin.
 *
 * NOT DONE, and said so: files are not scanned for malware. A partner
 * could upload an infected Word file; it would sit here and be handed to
 * whoever downloads it. Scanning needs a service this application does
 * not have.
 */

export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;

/** extension -> the content type WE serve it with. */
export const ALLOWED_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  dot: "application/msword",
  dotx: "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
  rtf: "application/rtf",
  odt: "application/vnd.oasis.opendocument.text",
  txt: "text/plain; charset=utf-8",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  csv: "text/csv; charset=utf-8",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odp: "application/vnd.oasis.opendocument.presentation",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  tif: "image/tiff",
  tiff: "image/tiff",
  zip: "application/zip",
  msg: "application/vnd.ms-outlook",
  eml: "message/rfc822",
};

export const allowedExtensions = (): string[] => Object.keys(ALLOWED_TYPES).sort();

const SCHEMA = `
/**
 * One row per file, ever. archived_at is the only thing that "deleting"
 * changes; there is no code that removes a row.
 */
CREATE TABLE IF NOT EXISTS dm_documents (
  id           bigserial   PRIMARY KEY,
  account_id   text        NOT NULL,
  title        text        NOT NULL,
  filename     text        NOT NULL,
  content_type text        NOT NULL,
  size_bytes   integer     NOT NULL DEFAULT 0,
  bytes        bytea       NOT NULL,
  uploaded_at  timestamptz NOT NULL DEFAULT now(),
  uploaded_by  text        NOT NULL DEFAULT '',
  archived_at  timestamptz,
  archived_by  text        NOT NULL DEFAULT '',
  archive_note text        NOT NULL DEFAULT '',
  restored_at  timestamptz,
  restored_by  text        NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS dm_documents_account
  ON dm_documents (account_id, archived_at, uploaded_at DESC);
`;

let ready: Promise<void> | null = null;
const ensure = (): Promise<void> =>
  (ready ??= ensureSchema().then(async () => { await db().query(SCHEMA); }));

/** For a test that needs the schema re-asserted against a fresh database. */
export const resetDocumentsCache = (): void => { ready = null; };

export type DocumentRow = {
  id: string;
  title: string;
  filename: string;
  sizeBytes: number;
  uploadedAt: string;
  uploadedBy: string;
  archived: boolean;
  archivedAt: string | null;
  archivedBy: string;
  archiveNote: string;
};

type Raw = {
  id: string; title: string; filename: string; size_bytes: number;
  uploaded_at: Date; uploaded_by: string; archived_at: Date | null;
  archived_by: string; archive_note: string;
};

const COLS = `id, title, filename, size_bytes, uploaded_at, uploaded_by,
              archived_at, archived_by, archive_note`;

const shape = (r: Raw): DocumentRow => ({
  id: String(r.id),
  title: r.title,
  filename: r.filename,
  sizeBytes: r.size_bytes,
  uploadedAt: r.uploaded_at.toISOString(),
  uploadedBy: r.uploaded_by,
  archived: r.archived_at !== null,
  archivedAt: r.archived_at ? r.archived_at.toISOString() : null,
  archivedBy: r.archived_by,
  archiveNote: r.archive_note,
});

/** The extension, lower-cased, or "" when there is none. */
export function extensionOf(filename: string): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(filename.trim());
  return m ? m[1]!.toLowerCase() : "";
}

/**
 * A filename safe to keep and to put in a header: no path, no control
 * characters, no quotes. What arrives as `..\..\x.pdf` is stored as
 * `x.pdf`.
 */
export function cleanFilename(raw: string): string {
  const base = raw.replace(/\\/g, "/").split("/").pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f"<>|?*:]/g, "").trim();
  return cleaned.slice(0, 200) || "document";
}

export type AddResult =
  | { ok: true; document: DocumentRow }
  | { ok: false; problem: string };

/** Add a file to one partner's place. */
export async function addDocument(opts: {
  accountId: string; title: string; filename: string; bytes: Buffer; by: string;
}): Promise<AddResult> {
  await ensure();
  const filename = cleanFilename(opts.filename);
  const ext = extensionOf(filename);
  if (!ext || !(ext in ALLOWED_TYPES)) {
    return {
      ok: false,
      problem: `That kind of file cannot be uploaded${ext ? ` (.${ext})` : ""}. `
        + "PDF, Word, Excel, PowerPoint, text, pictures and zip files are accepted.",
    };
  }
  if (opts.bytes.length === 0) return { ok: false, problem: "That file is empty." };
  if (opts.bytes.length > MAX_DOCUMENT_BYTES) {
    return { ok: false, problem: "That file is larger than 20 MB." };
  }
  // The name in the system. Blank takes the filename without its
  // extension, so nobody is stopped for not typing one.
  const fallback = filename.replace(/\.[^.]+$/, "") || "Document";
  const title = (opts.title.trim() || fallback).slice(0, 120);
  const { rows } = await db().query<Raw>(
    `INSERT INTO dm_documents
       (account_id, title, filename, content_type, size_bytes, bytes, uploaded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING ${COLS}`,
    [opts.accountId, title, filename, ALLOWED_TYPES[ext], opts.bytes.length,
      opts.bytes, opts.by]);
  return { ok: true, document: shape(rows[0]!) };
}

/** What is on file for one partner, newest first. Never the bytes. */
export async function listDocuments(
  accountId: string, archived: boolean,
): Promise<DocumentRow[]> {
  await ensure();
  const { rows } = await db().query<Raw>(
    `SELECT ${COLS} FROM dm_documents
      WHERE account_id = $1 AND (archived_at IS NOT NULL) = $2
      ORDER BY uploaded_at DESC, id DESC`, [accountId, archived]);
  return rows.map(shape);
}

export async function countArchived(accountId: string): Promise<number> {
  await ensure();
  const { rows } = await db().query<{ n: string }>(
    `SELECT count(*) AS n FROM dm_documents
      WHERE account_id = $1 AND archived_at IS NOT NULL`, [accountId]);
  return Number(rows[0]?.n ?? 0);
}

/**
 * The bytes.
 *
 * The account is part of the LOOKUP. `includeArchived` is false unless
 * the caller is an administrator: an archived file answers exactly as
 * an id that never existed for everybody else.
 */
export async function documentFile(
  accountId: string, id: string, includeArchived: boolean,
): Promise<{ title: string; filename: string; contentType: string; bytes: Buffer } | null> {
  await ensure();
  if (!/^\d{1,15}$/.test(id)) return null;
  const { rows } = await db().query<{
    title: string; filename: string; content_type: string; bytes: Buffer;
  }>(
    `SELECT title, filename, content_type, bytes FROM dm_documents
      WHERE id = $1 AND account_id = $2
        AND ($3 OR archived_at IS NULL)`,
    [Number(id), accountId, includeArchived]);
  const r = rows[0];
  return r
    ? { title: r.title, filename: r.filename, contentType: r.content_type, bytes: r.bytes }
    : null;
}

export type ChangeResult =
  | { ok: true; document: DocumentRow }
  | { ok: false; problem: string; notFound?: boolean };

/**
 * Archive a file: it leaves the list and keeps everything.
 *
 * A reason is required and enforced HERE, not by the form, so a direct
 * request cannot skip it. Archiving what is already archived is refused
 * rather than overwriting who archived it first and why.
 */
export async function archiveDocument(opts: {
  accountId: string; id: string; by: string; note: string;
}): Promise<ChangeResult> {
  await ensure();
  const note = opts.note.trim();
  if (note.length < 5) {
    return { ok: false, problem: "Say why it is being archived (at least 5 characters)." };
  }
  if (!/^\d{1,15}$/.test(opts.id)) return { ok: false, problem: "No such file.", notFound: true };
  const { rows } = await db().query<Raw>(
    `UPDATE dm_documents
        SET archived_at = now(), archived_by = $3, archive_note = $4
      WHERE id = $1 AND account_id = $2 AND archived_at IS NULL
      RETURNING ${COLS}`,
    [Number(opts.id), opts.accountId, opts.by, note.slice(0, 500)]);
  if (rows[0]) return { ok: true, document: shape(rows[0]) };
  return { ok: false, problem: "No such file.", notFound: true };
}

/** Bring an archived file back. The archive note stays on the record. */
export async function restoreDocument(opts: {
  accountId: string; id: string; by: string;
}): Promise<ChangeResult> {
  await ensure();
  if (!/^\d{1,15}$/.test(opts.id)) return { ok: false, problem: "No such file.", notFound: true };
  const { rows } = await db().query<Raw>(
    `UPDATE dm_documents
        SET archived_at = NULL, restored_at = now(), restored_by = $3
      WHERE id = $1 AND account_id = $2 AND archived_at IS NOT NULL
      RETURNING ${COLS}`,
    [Number(opts.id), opts.accountId, opts.by]);
  if (rows[0]) return { ok: true, document: shape(rows[0]) };
  return { ok: false, problem: "No such file.", notFound: true };
}
