import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CliImsgRunner, IMessageAdapter } from "@comms-hub/adapter-imessage";
import { SlackAdapter } from "@comms-hub/adapter-slack";
import { UpworkAdapter, type UpworkTransport } from "@comms-hub/adapter-upwork";
import { WhatsAppAdapter } from "@comms-hub/adapter-whatsapp";
import type { ChannelAdapter } from "@comms-hub/contracts";
import { createHubServer, createMemoryHub } from "@comms-hub/core";
import { MacEdgeWorker } from "@comms-hub/edge-mac";
import { UpworkEdgeWorker } from "../src/upwork-edge.ts";

const SENT_AT = 1_760_000_000_000;

/** Answers every request with the same body, and stands in for a channel's bridge. */
const bridge = (body: object) => (async () => Response.json(body)) as typeof fetch;

/** The Mac's command line tool gives no date for a sent message. `onSend` runs while it is sending. */
function mac(onSend = () => {}): IMessageAdapter {
  const runner = new CliImsgRunner({
    execFileImpl: async (_file, args) => {
      if (args[0] !== "send") return { stdout: "", stderr: "" };
      onSend();
      return { stdout: JSON.stringify({ guid: "sent-1" }), stderr: "" };
    },
  });
  return new IMessageAdapter({ runner, allowSends: true });
}

const upwork = (ts?: number, onSend = () => {}) => new UpworkAdapter({
  accountId: "default", allowSends: true,
  transport: {
    listRooms: async () => ({ rooms: [], hasMore: false, nextCursor: null }),
    sendMessage: async () => {
      onSend();
      return { storyId: "sent-1", ts };
    },
  } as unknown as UpworkTransport,
});

test("an adapter reports a date for a sent message only when the channel gave one", async () => {
  const whatsapp = (extra: object) => new WhatsAppAdapter({
    shimBaseUrl: "http://bridge.example.test", apiKey: "key", allowSends: true,
    fetchImpl: bridge({ success: true, messageId: "sent-1", ...extra }),
  });
  const slack = (body: object) => new SlackAdapter({
    bridgeBaseUrl: "http://bridge.example.test", apiKey: "key", allowSends: true, fetchImpl: bridge({ ok: true, ...body }),
  });
  const cases: [string, ChannelAdapter, string, number | undefined][] = [
    ["whatsapp", whatsapp({ timestamp: SENT_AT / 1000 }), "15550001111@s.whatsapp.net", SENT_AT],
    ["whatsapp", whatsapp({}), "15550001111@s.whatsapp.net", undefined],
    ["slack", slack({ ts: `${SENT_AT / 1000}.000100` }), "acme:C01ENG", SENT_AT],
    ["slack", slack({ id: "sent-1" }), "acme:C01ENG", undefined],
    ["upwork", upwork(SENT_AT), "room_1", SENT_AT],
    ["upwork", upwork(), "room_1", undefined],
    ["imessage", mac(), "7", undefined],
  ];
  for (const [channel, adapter, externalThreadId, expected] of cases) {
    const { outcome, ts } = await adapter.send({
      clientRequestId: randomUUID(), accountId: "default", externalThreadId, text: "On my way", isGroup: false,
    });
    assert.deepEqual([channel, outcome, ts], [channel, "sent", expected]);
  }
});

test("a worker that got no date leaves it to the hub, which uses the time the worker took the message", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: SENT_AT });
  const send = { enabled: true, allowSends: true };
  const hub = createMemoryHub({ config: {
    server: { insecureTestMode: false }, auth: { bearerToken: "user-token", edgeToken: "edge-token" },
    channels: { imessage: send, upwork: { ...send, mode: "edge" } },
  } });
  const server = createHubServer(hub);
  const { baseUrl: hubUrl } = await server.listen(0, "127.0.0.1");
  const stateDir = mkdtempSync(join(tmpdir(), "sent-dates-test-"));
  t.after(async () => {
    await server.close();
    await hub.stop();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const takeAWhile = () => t.mock.timers.tick(30_000);
  const macWorker = new MacEdgeWorker({ edgeId: "mac", hubUrl, edgeToken: "edge-token", adapters: [mac(takeAWhile)] });
  const upworkWorker = new UpworkEdgeWorker({
    hubUrl, edgeToken: "edge-token", adapter: upwork(undefined, takeAWhile), stateDir, allowSends: true,
  });

  for (const [channel, run] of [
    ["imessage", () => macWorker.runTick()], ["upwork", () => upworkWorker.drainOutboxOnce()],
  ] as const) {
    const { thread } = hub.ingestInboundEvent({
      kind: "message.upserted", channel, accountId: "default",
      thread: { externalId: "7", accountId: "default", title: "Ana Lopez", isGroup: false, participantHandles: ["+15550001111"] },
      message: {
        externalId: "in-1", channel, sender: "Ana Lopez", isFromMe: false, ts: Date.now() - 1_000, text: "Are you coming?",
        edits: [], deleted: false, reactions: [], attachments: [], truncated: false,
      },
    });
    const { draftId, textHash } = await hub.prepareMessage({ threadId: thread!.id, text: "On my way" });
    await hub.sendMessage({ draftId, textHash, clientRequestId: randomUUID() });
    const takenAt = Date.now();
    await run();
    const mine = hub.getThreadMessages(thread!.id).messages.filter((message) => message.isFromMe);
    assert.deepEqual(mine.map(({ externalId, ts, extra }) => [externalId, ts, extra?.dated]), [["sent-1", takenAt, undefined]]);
  }
});
