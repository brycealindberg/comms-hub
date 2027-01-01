import test from "node:test";
import assert from "node:assert/strict";
import { runAdapterConformanceSuite } from "@comms-hub/adapter-sdk";
import { ChatwootAdapter } from "../src/index.ts";

function fixture(canReply = true) {
  const calls: { path: string; body: unknown }[] = [];
  const conv = { id: 12, status: "open", unread_count: 1, can_reply: canReply, meta: { sender: { name: "Ana", email: "a@example.test" } } };
  const adapter = new ChatwootAdapter({ accountId: "1", baseUrl: "https://example.test", token: "fake", allowSends: true,
    fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push({ path, body: init?.body && JSON.parse(String(init.body)) });
      if (init?.method === "POST") return Response.json({ id: 123 });
      if (path.endsWith("/12")) return Response.json(conv);
      if (path.endsWith("/conversations")) return Response.json({ data: { payload: [conv] } });
      return Response.json({ payload: [{ id: 42, content: "Internal", private: true, message_type: 1, created_at: 1700000000 }] });
    } });
  return { adapter, calls, sampleThreadExternalId: "12",
    sampleSendRequest: { clientRequestId: "one", accountId: "1", externalThreadId: "12", text: "Hi", isGroup: false } };
}
runAdapterConformanceSuite("chatwoot", fixture);
test("keeps notes private, checks reply permission and uses explicit status and read endpoints", async () => {
  const { adapter, calls, sampleSendRequest } = fixture();
  assert.equal((await adapter.fetchThreadHistory("12")).messages[0]?.extra?.private, true);
  await adapter.send({ ...sampleSendRequest, replyMode: "private_note" });
  assert.deepEqual(calls.at(-1)?.body, { content: "Hi", message_type: "outgoing", private: true });
  assert.equal((await fixture(false).adapter.send(sampleSendRequest)).outcome, "failed_before_send");
  await adapter.performThreadAction({ ...sampleSendRequest, action: "resolve" });
  assert.deepEqual(calls.at(-1)?.body, { status: "resolved" });
  await adapter.markRead("12");
  assert.equal(calls.at(-1)?.path, "/api/v1/accounts/1/conversations/12/update_last_seen");
});
