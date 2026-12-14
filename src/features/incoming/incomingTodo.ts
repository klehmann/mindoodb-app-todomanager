/**
 * Content handed to To Do Manager through Haven's "send to app" (`accepts` in
 * `public/haven-app.json`), mapped to a prefilled "New todo" dialog:
 *
 * - `new-todo`: shared text or a link. The first line becomes the subject, the
 *   rest the description; a link goes into the description, and a document
 *   another app sent (`application/x-mindoo-document`) becomes the todo's origin.
 * - `new-todo-attachments`: files. One todo named after the file (or "3 files"),
 *   the files are attached when the todo is created.
 *
 * Only the mapping lives here; the dialog and the create path are the app's own.
 */
import type { TodoOrigin } from "@/features/todos/composables/todoTypes";

export const INCOMING_TEXT_ACCEPT_ID = "new-todo";
export const INCOMING_FILES_ACCEPT_ID = "new-todo-attachments";

/** Longest subject taken from shared text; the rest of a long line stays in the description. */
export const INCOMING_SUBJECT_MAX = 200;
/** Most files one incoming todo takes (Haven sends at most 20). */
export const INCOMING_MAX_FILES = 20;
/**
 * Largest delivery the attachment entry takes (all files together), as
 * `maxBytes` in haven-app.json: uploads read each file into memory first.
 */
export const INCOMING_MAX_BYTES = 50 * 1024 * 1024;

const DOCUMENT_TYPE = "application/x-mindoo-document";

export interface IncomingItemLike {
  kind: string;
  path: string;
  type: string;
  size?: number;
  text?: string;
  read(): Promise<Blob>;
}

export interface IncomingContentLike {
  acceptId: string;
  items: IncomingItemLike[];
  offers?: Record<string, string>;
  from?: { appId: string; label: string; databaseId?: string; docId?: string };
}

export interface IncomingTodoPrefill {
  /** Empty for files: the caller names the todo after them (in the user's language). */
  subject: string;
  description: string;
  files: File[];
  origin: TodoOrigin | null;
  /** The sending app, by name. */
  fromLabel: string | null;
  /** Items left out (too many or too large files). */
  skipped: number;
}

interface DocumentReference {
  url: string;
  appId: string;
  databaseId: string;
  docId: string;
  title: string;
}

function readDocumentReference(data: string | undefined): DocumentReference | null {
  if (!data) return null;
  try {
    const raw = JSON.parse(data) as Record<string, unknown>;
    const url = typeof raw.url === "string" ? raw.url.trim() : "";
    if (!/^https?:\/\//i.test(url)) return null;
    const text = (key: string) => (typeof raw[key] === "string" ? (raw[key] as string).trim() : "");
    return { url, appId: text("appId"), databaseId: text("databaseId"), docId: text("docId"), title: text("title") };
  } catch {
    return null;
  }
}

/** The first link of a `text/uri-list` (comment lines start with `#`). */
export function firstUri(list: string | undefined): string | null {
  const line = (list ?? "")
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry && !entry.startsWith("#"));
  return line || null;
}

/** Subject from the first line, description from the rest; an overlong first line is cut and kept whole below. */
export function splitSubject(text: string): { subject: string; description: string } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const index = lines.findIndex((line) => line.trim());
  if (index < 0) return { subject: "", description: "" };
  const first = lines[index].trim().replace(/\s+/g, " ");
  const rest = lines.slice(index + 1).join("\n").trim();
  if (first.length <= INCOMING_SUBJECT_MAX) {
    return { subject: first, description: rest };
  }
  const cut = first.slice(0, INCOMING_SUBJECT_MAX - 1);
  const space = cut.lastIndexOf(" ");
  const subject = `${(space > INCOMING_SUBJECT_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
  return { subject, description: [first, rest].filter(Boolean).join("\n") };
}

function fileName(item: IncomingItemLike) {
  return item.path.split("/").pop() || "file";
}

function originOf(reference: DocumentReference | null, from: IncomingContentLike["from"]): TodoOrigin | null {
  if (reference?.appId && reference.databaseId && reference.docId) {
    return {
      app: reference.appId,
      id: `${reference.databaseId}/${reference.docId}`,
      ...(reference.title ? { label: reference.title } : {}),
    };
  }
  if (from?.appId && from.databaseId && from.docId) {
    return { app: from.appId, id: `${from.databaseId}/${from.docId}`, ...(from.label ? { label: from.label } : {}) };
  }
  return null;
}

function withLink(description: string, link: string | null) {
  if (!link || description.includes(link)) return description;
  return [description, link].filter(Boolean).join("\n\n");
}

/**
 * What the dialog starts with, or null when nothing usable was sent. Reads the
 * files' bytes (files the todo cannot take are counted in `skipped`).
 */
export async function incomingTodoPrefill(content: IncomingContentLike): Promise<IncomingTodoPrefill | null> {
  const offers = content.offers && Object.keys(content.offers).length > 0 ? content.offers : null;
  const reference = readDocumentReference(offers?.[DOCUMENT_TYPE]);
  let text = "";
  let link: string | null = reference?.url ?? null;
  if (offers) {
    // All representations of what another app sent: they stand in for its text items.
    text = (offers["text/plain"] ?? offers["text/markdown"] ?? "").trim();
    link ??= firstUri(offers["text/uri-list"]);
  }

  const files: File[] = [];
  let skipped = 0;
  let bytes = 0;
  const texts: string[] = [];
  for (const item of content.items) {
    if (item.kind === "file") {
      if (content.acceptId !== INCOMING_FILES_ACCEPT_ID || files.length >= INCOMING_MAX_FILES) {
        skipped += 1;
        continue;
      }
      const data = await item.read();
      if (bytes + data.size > INCOMING_MAX_BYTES) {
        skipped += 1;
        continue;
      }
      bytes += data.size;
      files.push(new File([data], fileName(item), { type: item.type || data.type || "application/octet-stream" }));
    } else if (!offers) {
      const value = (item.text ?? "").trim();
      if (!value) continue;
      if (item.kind === "url" || item.type === "text/uri-list") {
        link ??= firstUri(value);
      } else {
        texts.push(value);
      }
    }
  }
  if (!offers) {
    text = texts.join("\n\n");
  }

  const fromLabel = content.from?.label?.trim() || null;
  const origin = originOf(reference, content.from);

  if (content.acceptId === INCOMING_FILES_ACCEPT_ID && files.length > 0) {
    return { subject: "", description: withLink(text, link), files, origin, fromLabel, skipped };
  }

  let subject = "";
  let description = "";
  if (text) {
    ({ subject, description } = splitSubject(text));
    description = withLink(description, link === subject ? null : link);
  } else if (link) {
    subject = splitSubject(reference?.title || link).subject;
    description = link;
  }
  if (!subject) return null;
  return { subject, description, files: [], origin, fromLabel, skipped };
}
