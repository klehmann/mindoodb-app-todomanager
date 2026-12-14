import { describe, expect, it } from "vitest";

import {
  INCOMING_FILES_ACCEPT_ID,
  INCOMING_MAX_BYTES,
  INCOMING_SUBJECT_MAX,
  INCOMING_TEXT_ACCEPT_ID,
  firstUri,
  incomingTodoPrefill,
  splitSubject,
  type IncomingItemLike,
} from "./incomingTodo";

function textItem(text: string): IncomingItemLike {
  return { kind: "text", path: "text.txt", type: "text/plain", text, read: async () => new Blob([text]) };
}

function urlItem(url: string): IncomingItemLike {
  return { kind: "url", path: "link", type: "text/uri-list", text: url, read: async () => new Blob([url]) };
}

function fileItem(name: string, data: string | Uint8Array, type = "application/pdf"): IncomingItemLike {
  const blob = new Blob([data as BlobPart], { type });
  return { kind: "file", path: `folder/${name}`, type, size: blob.size, read: async () => blob };
}

const mailReference = JSON.stringify({
  url: "https://haven.mindoodb.com/open/t_1/mindoodb-app-mail/mails/m_42",
  appId: "mindoodb-app-mail",
  databaseId: "mails",
  docId: "m_42",
  title: "Angebot Firma Meyer",
});

describe("splitSubject", () => {
  it("takes the first non-empty line as subject and the rest as description", () => {
    expect(splitSubject("\n  Angebot prüfen  \nBis Freitag\n\nmit Preisen\n")).toEqual({
      subject: "Angebot prüfen",
      description: "Bis Freitag\n\nmit Preisen",
    });
  });

  it("cuts an overlong first line at a word and keeps it whole in the description", () => {
    const line = `${"word ".repeat(80)}end`;
    const { subject, description } = splitSubject(line);
    expect(subject.length).toBeLessThanOrEqual(INCOMING_SUBJECT_MAX);
    expect(subject.endsWith("…")).toBe(true);
    expect(description).toBe(line.trim());
  });
});

describe("firstUri", () => {
  it("skips comments and blank lines", () => {
    expect(firstUri("# comment\n\nhttps://example.com/a\nhttps://example.com/b")).toBe("https://example.com/a");
    expect(firstUri("")).toBeNull();
  });
});

describe("incomingTodoPrefill", () => {
  it("maps shared text to subject and description", async () => {
    const prefill = await incomingTodoPrefill({
      acceptId: INCOMING_TEXT_ACCEPT_ID,
      items: [textItem("Call the plumber\nKitchen sink leaks")],
    });
    expect(prefill).toMatchObject({
      subject: "Call the plumber",
      description: "Kitchen sink leaks",
      files: [],
      origin: null,
      fromLabel: null,
      skipped: 0,
    });
  });

  it("uses the URL as subject and description for a bare link", async () => {
    const prefill = await incomingTodoPrefill({
      acceptId: INCOMING_TEXT_ACCEPT_ID,
      items: [urlItem("https://example.com/article")],
    });
    expect(prefill).toMatchObject({ subject: "https://example.com/article", description: "https://example.com/article" });
  });

  it("names the todo after the sent document and links back to it", async () => {
    const prefill = await incomingTodoPrefill({
      acceptId: INCOMING_TEXT_ACCEPT_ID,
      items: [urlItem("https://haven.mindoodb.com/open/t_1/mindoodb-app-mail/mails/m_42")],
      offers: {
        "text/uri-list": "https://haven.mindoodb.com/open/t_1/mindoodb-app-mail/mails/m_42",
        "application/x-mindoo-document": mailReference,
      },
      from: { appId: "mindoodb-app-mail", label: "Mindoo Mail" },
    });
    expect(prefill).toMatchObject({
      subject: "Angebot Firma Meyer",
      description: "https://haven.mindoodb.com/open/t_1/mindoodb-app-mail/mails/m_42",
      fromLabel: "Mindoo Mail",
      origin: { app: "mindoodb-app-mail", id: "mails/m_42", label: "Angebot Firma Meyer" },
    });
  });

  it("prefers the sender's plain text and appends the document link", async () => {
    const prefill = await incomingTodoPrefill({
      acceptId: INCOMING_TEXT_ACCEPT_ID,
      items: [textItem("ignored, offers win")],
      offers: {
        "text/plain": "Angebot prüfen\nPreise vergleichen",
        "application/x-mindoo-document": mailReference,
      },
      from: { appId: "mindoodb-app-mail", label: "Mindoo Mail" },
    });
    expect(prefill?.subject).toBe("Angebot prüfen");
    expect(prefill?.description).toBe(
      "Preise vergleichen\n\nhttps://haven.mindoodb.com/open/t_1/mindoodb-app-mail/mails/m_42",
    );
  });

  it("does not repeat a link the text already holds", async () => {
    const prefill = await incomingTodoPrefill({
      acceptId: INCOMING_TEXT_ACCEPT_ID,
      items: [],
      offers: {
        "text/plain": "Read this\nhttps://example.com/x",
        "text/uri-list": "https://example.com/x",
      },
    });
    expect(prefill?.description).toBe("https://example.com/x");
  });

  it("takes the origin from the sender's document when no reference was offered", async () => {
    const prefill = await incomingTodoPrefill({
      acceptId: INCOMING_TEXT_ACCEPT_ID,
      items: [],
      offers: { "text/plain": "Follow up" },
      from: { appId: "mindoodb-app-crm", label: "Mindoo CRM", databaseId: "crm", docId: "c_1" },
    });
    expect(prefill?.origin).toEqual({ app: "mindoodb-app-crm", id: "crm/c_1", label: "Mindoo CRM" });
  });

  it("ignores a malformed document reference", async () => {
    const prefill = await incomingTodoPrefill({
      acceptId: INCOMING_TEXT_ACCEPT_ID,
      items: [],
      offers: { "text/plain": "Task", "application/x-mindoo-document": "{not json" },
    });
    expect(prefill).toMatchObject({ subject: "Task", description: "", origin: null });
  });

  it("returns null when nothing usable was sent", async () => {
    expect(await incomingTodoPrefill({ acceptId: INCOMING_TEXT_ACCEPT_ID, items: [textItem("   ")] })).toBeNull();
    expect(
      await incomingTodoPrefill({ acceptId: INCOMING_TEXT_ACCEPT_ID, items: [fileItem("a.pdf", "x")] }),
    ).toBeNull();
  });

  it("reads files for the attachment entry and leaves the subject to the caller", async () => {
    const prefill = await incomingTodoPrefill({
      acceptId: INCOMING_FILES_ACCEPT_ID,
      items: [fileItem("Angebot.pdf", "pdf-bytes"), fileItem("Foto.jpg", "jpg", "image/jpeg")],
      from: { appId: "mindoodb-app-mail", label: "Mindoo Mail" },
    });
    expect(prefill?.subject).toBe("");
    expect(prefill?.files.map((file) => [file.name, file.type, file.size])).toEqual([
      ["Angebot.pdf", "application/pdf", 9],
      ["Foto.jpg", "image/jpeg", 3],
    ]);
    expect(prefill?.fromLabel).toBe("Mindoo Mail");
  });

  it("keeps a document link next to files in the description", async () => {
    const prefill = await incomingTodoPrefill({
      acceptId: INCOMING_FILES_ACCEPT_ID,
      items: [fileItem("Angebot.pdf", "x")],
      offers: { "application/x-mindoo-document": mailReference },
    });
    expect(prefill?.description).toBe("https://haven.mindoodb.com/open/t_1/mindoodb-app-mail/mails/m_42");
    expect(prefill?.origin?.id).toBe("mails/m_42");
  });

  it("skips files beyond the size limit", async () => {
    const big = new Uint8Array(INCOMING_MAX_BYTES);
    const prefill = await incomingTodoPrefill({
      acceptId: INCOMING_FILES_ACCEPT_ID,
      items: [fileItem("small.txt", "x", "text/plain"), fileItem("big.bin", big, "application/octet-stream")],
    });
    expect(prefill?.files.map((file) => file.name)).toEqual(["small.txt"]);
    expect(prefill?.skipped).toBe(1);
  });
});
