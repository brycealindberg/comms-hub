import assert from "node:assert/strict";
import test from "node:test";
import { clearSentDraft, emptyDraft, newerMessages, readDraft, saveDraft } from "../src/components/comms/drafts.ts";
import type { CommsMessage } from "@comms-hub/contracts";

test("draft fields follow their thread, keep the first reviewed head and clear only the sent version", () => {
  saveDraft("one", { subject: "Re", cc: "cc@example.test", all: true }, "old");
  saveDraft("two", { text: "Other" }, "other");
  const files = [{ id: "file", name: "test.txt", transcriptStatus: "none" as const }];
  saveDraft("one", { text: "Draft", files }, "new");
  const draft = readDraft("one");
  assert.deepEqual(draft, { text: "Draft", subject: "Re", cc: "cc@example.test", files, all: true, sinceMessageId: "old" });
  assert.equal(readDraft("two").text, "Other");
  const messages = ["old", "new", "latest"].map(id => ({ id } as CommsMessage));
  assert.deepEqual(newerMessages(messages, draft.sinceMessageId).map(m => m.id), ["new", "latest"]);
  saveDraft("one", { text: "Updated" }, "latest");
  clearSentDraft("one", draft);
  assert.equal(readDraft("one").text, "Updated");
  clearSentDraft("one", readDraft("one"));
  assert.equal(readDraft("one"), emptyDraft);
  saveDraft("one", { text: "First" });
  assert.ok(readDraft("one").sinceMessageId);
});
