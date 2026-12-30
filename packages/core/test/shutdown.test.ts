import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { Agent, request, type IncomingMessage } from "node:http";
import { connect } from "node:net";
import test, { type TestContext } from "node:test";
import type { AdapterSendResult } from "@comms-hub/contracts";
import { createHubServer, createMemoryHub, shutDown } from "../src/index.ts";
import { NOW, receive, setup } from "./contractorHelpers.ts";

const BODY = JSON.stringify({ edgeId: "mac", channels: [], events: [] });

async function startServer(t: TestContext) {
  const hub = createMemoryHub();
  const handle = createHubServer(hub);
  const { port } = await handle.listen(0);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => {
    agent.destroy();
    handle.server.closeAllConnections();
  });
  const post = () => request({
    host: "127.0.0.1", port, agent, method: "POST", path: "/api/edge/inbound",
    headers: { "content-type": "application/json", "content-length": BODY.length },
  });
  const startRequestWithPartOfItsBody = async () => {
    const arrived = once(handle.server, "request");
    const req = post();
    req.on("error", () => undefined);
    req.write(BODY.slice(0, 5));
    await arrived;
    return req;
  };
  const connectWithoutRequest = async () => {
    const accepted = once(handle.server, "connection");
    const socket = connect(port, "127.0.0.1");
    socket.on("error", () => undefined);
    t.after(() => socket.destroy());
    await accepted;
    return socket;
  };
  return { hub, handle, post, startRequestWithPartOfItsBody, connectWithoutRequest };
}

const settledWithin = (work: Promise<unknown>, ms: number): Promise<boolean> => new Promise((resolve, reject) => {
  const timer = setTimeout(() => resolve(false), ms);
  work.then(() => resolve(true), reject).finally(() => clearTimeout(timer));
});

test("closing answers the request in progress, then drops the connection the client would reuse", async (t) => {
  const { handle, post, startRequestWithPartOfItsBody, connectWithoutRequest } = await startServer(t);
  await connectWithoutRequest();
  const req = await startRequestWithPartOfItsBody();
  const closed = handle.close();
  assert.equal(await settledWithin(closed, 50), false, "closed before the request was answered");

  const answered = once(req, "response") as Promise<[IncomingMessage]>;
  req.end(BODY.slice(5));
  const [res] = await answered;
  assert.equal(res.statusCode, 200);
  assert.equal((await res.setEncoding("utf8").toArray()).join("").includes('"ok":true'), true);
  assert.equal(await settledWithin(closed, 2_000), true, "still open after the answer");

  const next = post();
  next.end(BODY);
  await assert.rejects(once(next, "response"), { code: "ECONNREFUSED" });
});

test("closing does not wait for a connection that never sent a request", async (t) => {
  const { handle, connectWithoutRequest } = await startServer(t);
  await connectWithoutRequest();
  assert.equal(await settledWithin(handle.close(), 2_000), true);
});

test("an event stream opened while closing does not hold the server open", async (t) => {
  const { handle, startRequestWithPartOfItsBody, connectWithoutRequest } = await startServer(t);
  const socket = await connectWithoutRequest();
  const req = await startRequestWithPartOfItsBody();
  const closed = handle.close();
  const asked = once(handle.server, "request");
  socket.write("GET /api/events HTTP/1.1\r\nHost: hub.example.test\r\n\r\n");
  await asked;
  req.end(BODY.slice(5));
  assert.equal(await settledWithin(closed, 2_000), true);
});

test("shutDown saves the result of a send in progress first and starts no other", async (t) => {
  let start = () => {};
  const started = new Promise<void>((resolve) => { start = resolve; });
  let deliver = (_result: AdapterSendResult) => {};
  const delivered = new Promise<AdapterSendResult>((resolve) => { deliver = resolve; });
  const { hub, sent } = await setup(t, {
    onSend: () => {
      start();
      return delivered;
    },
  });
  const { threadId, messageId } = receive(hub, "ana", { text: "Are we on for Friday?" });
  const prepare = async (text: string) => {
    const { draftId, textHash } = await hub.prepareMessage({ threadId, text, sinceMessageId: messageId });
    return { draftId, textHash, clientRequestId: randomUUID() };
  };
  const next = await prepare("See you there");
  const sending = hub.sendMessage(await prepare("Yes, Friday works"));
  await started;
  const stopped = shutDown([], hub, 2_000);
  assert.equal(await settledWithin(stopped, 50), false, "stopped before the send had a result");
  await assert.rejects(hub.sendMessage(next), { code: "hub_stopping" });
  assert.equal(sent.length, 1);

  deliver({ outcome: "sent", externalMessageId: "sent-1", ts: NOW });
  assert.equal((await sending).outbox.state, "sent");
  assert.equal(await stopped, true);
});

test("shutDown reports whether everything stopped in time", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const idle = await startServer(t);
  assert.equal(await shutDown([idle.handle], idle.hub, 2_000), true);
  assert.throws(() => idle.hub.store.listThreads({}), /not open/);

  const stuck = await startServer(t);
  await stuck.startRequestWithPartOfItsBody();
  assert.equal(await shutDown([stuck.handle], stuck.hub, 50), false);
});
