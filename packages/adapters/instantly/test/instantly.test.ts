import test from "node:test";
import assert from "node:assert/strict";
import { runAdapterConformanceSuite } from "@comms-hub/adapter-sdk";
import { InstantlyAdapter } from "../src/index.ts";

const lead = { id: "a", thread_id: "t", ue_type: 2, from_address_email: "a@example.test", eaccount: "b@example.test",
  subject: "Hello", body: { text: "question" }, timestamp_email: "2025-01-01T10:00:00Z", is_unread: true };
function fixture(type = 2) {
  const requests: { url: URL; body: unknown }[] = [];
  const adapter = new InstantlyAdapter({ apiKey: "key", allowSends: true, fetchImpl: async (url, init) => {
    const target = new URL(String(url));
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer key");
    requests.push({ url: target, body: init?.body && JSON.parse(String(init.body)) });
    if (target.pathname.endsWith("/a")) return Response.json({ ...lead, ue_type: type });
    if (target.pathname.endsWith("/reply")) return Response.json({ uuid: "receipt" });
    return Response.json({ items: [lead] });
  } });
  return { adapter, requests, sampleThreadExternalId: "t",
    sampleSendRequest: { clientRequestId: "one", accountId: "default", externalThreadId: "t", replyToExternalId: "a", text: "Hi", isGroup: false } };
}
runAdapterConformanceSuite("instantly", fixture);

test("filters unread, searches body, marks read and sends exactly once to a received lead message", async () => {
  const { adapter, requests, sampleSendRequest } = fixture();
  assert.equal((await adapter.unread()).length, 1);
  assert.equal(requests[0]?.url.searchParams.get("is_unread"), "true");
  assert.equal((await adapter.listThreads())[0]?.externalId, "t");
  assert.equal((await adapter.search("question")).length, 1);
  assert.equal((await adapter.fetchThreadHistory("t")).messages[0]?.senderId, lead.from_address_email);
  await adapter.markRead("t");
  assert.ok(requests.at(-1)?.url.pathname.endsWith("/emails/threads/t/mark-as-read"));
  await Promise.all([adapter.send(sampleSendRequest), adapter.send(sampleSendRequest)]);
  assert.deepEqual(requests.filter(r => r.url.pathname.endsWith("/reply")).map(r => r.body), [
    { reply_to_uuid: "a", eaccount: lead.eaccount, subject: "Re: Hello", body: { text: "Hi", html: "Hi" } },
  ]);
  assert.equal((await fixture(1).adapter.send(sampleSendRequest)).outcome, "failed_before_send");
  assert.equal((await adapter.send({ ...sampleSendRequest, clientRequestId: "two", externalThreadId: "wrong" })).outcome, "failed_before_send");
});

test("a missing reply receipt stays uncertain and a repeated request does not retry the write", async () => {
  let writes = 0;
  const adapter = new InstantlyAdapter({ apiKey: "fake", allowSends: true, fetchImpl: async (_, init) => {
    if (init?.method !== "POST") return Response.json(lead);
    writes++;
    return new Response(null, { status: 503 });
  } });
  const { sampleSendRequest } = fixture();
  assert.equal((await adapter.send(sampleSendRequest)).outcome, "uncertain");
  assert.equal((await adapter.send(sampleSendRequest)).outcome, "uncertain");
  assert.equal(writes, 1);
});
