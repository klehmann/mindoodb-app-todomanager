/**
 * Changes the user took back in Haven, e.g. by discarding an agent's draft, in
 * whole or one document at a time. The app follows in place; with an app SDK or a
 * Haven that predates the event, Haven reloads the app's window instead.
 */
import type { MindooDBAppSession } from "mindoodb-app-sdk";

export interface DocumentsRevertedEvent {
  databaseId: string;
  /** `removed`: the document was new and is gone. `restored`: it is as it was before. */
  documents: Array<{ docId: string; outcome: "removed" | "restored" }>;
}

type RevertAwareSession = MindooDBAppSession & {
  onDocumentsReverted?(listener: (event: DocumentsRevertedEvent) => void): () => void;
};

export type RevertedOutcomes = ReadonlyMap<string, "removed" | "restored">;

/** Calls `listener` with what became of each document. Returns the unsubscribe function. */
export function onDocumentsReverted(
  session: MindooDBAppSession,
  listener: (databaseId: string, outcomes: RevertedOutcomes) => void,
): () => void {
  const aware = session as RevertAwareSession;
  if (!aware.onDocumentsReverted) return () => undefined;
  return aware.onDocumentsReverted(({ databaseId, documents }) =>
    listener(databaseId, new Map(documents.map(({ docId, outcome }) => [docId, outcome]))),
  );
}

/**
 * A form after its document was restored: what is stored now, except for fields the
 * user had edited (they differ from `before`, what the form was filled with).
 */
export function withoutTakenBack<T extends object>(form: T, before: T, now: T): T {
  const same = (key: keyof T) => JSON.stringify(form[key]) === JSON.stringify(before[key]);
  const result = { ...now };
  for (const key of Object.keys(form) as (keyof T)[]) if (!same(key)) result[key] = form[key];
  return result;
}
