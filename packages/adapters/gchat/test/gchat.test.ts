import test from "node:test";
import assert from "node:assert/strict";
import { runAdapterConformanceSuite } from "@comms-hub/adapter-sdk";
import { GoogleChatAdapter } from "../src/index.ts";

const space = { name: "spaces/s", displayName: "Team", spaceType: "SPACE" };
const message = { name: "spaces/s/messages/m", thread: { name: "spaces/s/threads/t" }, text: "Hello",
  createTime: "2025-01-01T10:00:00Z", sender: { name: "users/a", displayName: "Ana" } };
function fixture() {
  const calls: { url: URL; method: string; body: unknown }[] = [];
  const adapter = new GoogleChatAdapter({ accessToken: "fake", allowSends: true, allowGroupSends: true, fetchImpl: async (url, init) => {
    const target = new URL(String(url));
    calls.push({ url: target, method: init?.method ?? "GET", body: init?.body && JSON.parse(String(init.body)) });
    if (target.pathname.endsWith("/spaces")) return Response.json({ spaces: [space] });
    if (init?.method === "POST") return Response.json({ name: "spaces/s/messages/new" });
    return Response.json({ messages: [message] });
  } });
  return { adapter, calls, sampleThreadExternalId: message.thread.name,
    sampleSendRequest: { clientRequestId: "one", accountId: "default", externalThreadId: message.thread.name, text: "Hi", isGroup: true } };
}
runAdapterConformanceSuite("gchat", fixture);
test("groups replies under a space thread, fails closed on missing thread and patches space read state", async () => {
  const { adapter, calls, sampleSendRequest } = fixture();
  const { value: event } = await adapter.syncSince(null).next();
  assert.ok(event);
  assert.equal(event?.thread.externalId, message.thread.name);
  assert.equal((await adapter.fetchThreadHistory(message.thread.name)).messages[0]?.text, "Hello");
  await adapter.send(sampleSendRequest);
  assert.equal(calls.at(-1)?.url.searchParams.get("messageReplyOption"), "REPLY_MESSAGE_OR_FAIL");
  assert.deepEqual(calls.at(-1)?.body, { text: "Hi", thread: message.thread });
  await adapter.markRead(message.thread.name);
  assert.equal(calls.at(-1)?.method, "PATCH");
  assert.equal(calls.at(-1)?.url.pathname, "/v1/users/me/spaces/s/spaceReadState");
});
