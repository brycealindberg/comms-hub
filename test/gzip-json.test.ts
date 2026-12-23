import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import test, { type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import { CommsHubClient, type InboundEvent } from "@comms-hub/contracts";
import { createHubServer, createMemoryHub } from "@comms-hub/core";
import { createDashboardServer } from "@comms-hub/dashboard";

const TOKEN = randomUUID();
const UNICODE = "Zażółć gęślą jaźń 👩‍👩‍👧 こんにちは \u2028 end";

function incoming(index: number): InboundEvent {
  return {
    kind: "message.upserted", channel: "whatsapp", accountId: "default",
    thread: {
      externalId: `room-${index}`, accountId: "default", title: `Person ${index}`,
      isGroup: false, participantHandles: [`person-${index}`],
    },
    message: {
      externalId: `message-${index}`, channel: "whatsapp", sender: `Person ${index}`, senderId: `person-${index}`,
      isFromMe: false, ts: 1_700_000_000_000 + index, text: `${UNICODE} ${index}`,
      edits: [], deleted: false, reactions: [], attachments: [], truncated: false,
    },
  };
}

async function serve(t: TestContext) {
  const hub = createMemoryHub({ config: { auth: { bearerToken: TOKEN }, server: { insecureTestMode: false } } });
  for (let index = 0; index < 20; index += 1) hub.ingestInboundEvent(incoming(index));
  const handle = createHubServer(hub);
  const { baseUrl } = await handle.listen(0);
  t.after(async () => { await handle.close(); await hub.stop(); });
  return { hub, handle, baseUrl };
}

interface Reply { status: number; headers: IncomingHttpHeaders; bytes: Buffer }

function call(url: string, acceptEncoding?: string, method = "GET"): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` };
    if (acceptEncoding !== undefined) headers["accept-encoding"] = acceptEncoding;
    const req = request(url, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, bytes: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

function assertPlain(reply: Reply): void {
  assert.equal(reply.headers["content-encoding"], undefined);
  assert.equal(reply.headers.vary, undefined);
  assert.equal(reply.headers["content-length"], String(reply.bytes.byteLength));
}

function assertGzip(reply: Reply, expected: Buffer): void {
  assert.equal(reply.headers["content-encoding"], "gzip");
  assert.equal(reply.headers.vary, "Accept-Encoding");
  assert.equal(reply.headers["content-length"], String(reply.bytes.byteLength));
  assert.ok(reply.bytes.byteLength < expected.byteLength);
  assert.deepEqual(gunzipSync(reply.bytes), expected);
}

test("large JSON is gzipped only for requests that accept it, with the same bytes inside", async (t) => {
  const { baseUrl } = await serve(t);
  const url = `${baseUrl}/api/threads?limit=100`;
  const plain = await call(url);
  assertPlain(plain);
  assert.ok(plain.bytes.toString("utf8").includes("👩‍👩‍👧 こんにちは"));
  assert.equal((JSON.parse(plain.bytes.toString("utf8")) as { threads: unknown[] }).threads.length, 20);

  for (const header of ["gzip", "gzip, deflate, br", "br;q=1.0, GZIP ; q=0.5", "*", "identity;q=0, *;q=0.1"]) {
    await t.test(`gzip for "${header}"`, async () => {
      const reply = await call(url, header);
      assert.equal(reply.status, 200);
      assert.equal(reply.headers["content-type"], plain.headers["content-type"]);
      assert.equal(reply.headers["cache-control"], "no-store");
      assertGzip(reply, plain.bytes);
    });
  }
  for (const header of ["", "identity", "br", "gzip;q=0", "gzip;q=0.000, *", "*;q=0", "gzip;q=bad"]) {
    await t.test(`plain for "${header}"`, async () => {
      const reply = await call(url, header);
      assertPlain(reply);
      assert.deepEqual(reply.bytes, plain.bytes);
    });
  }
});

test("small JSON stays plain, large errors keep their status and HEAD keeps the plain length", async (t) => {
  const { baseUrl } = await serve(t);
  const small = await call(`${baseUrl}/api/nope`, "gzip");
  assert.equal(small.status, 404);
  assertPlain(small);

  const longUrl = `${baseUrl}/api/${"x".repeat(2000)}`;
  const plain = await call(longUrl);
  const zipped = await call(longUrl, "gzip");
  assert.equal(zipped.status, 404);
  assertGzip(zipped, plain.bytes);

  const head = await call(longUrl, "gzip", "HEAD");
  assert.equal(head.status, 404);
  assert.equal(head.headers["content-encoding"], undefined);
  assert.equal(head.headers["content-length"], String(plain.bytes.byteLength + 1));
  assert.equal(head.bytes.byteLength, 0);
});

test("files and the event stream are never compressed", async (t) => {
  const { hub, baseUrl } = await serve(t);
  const bytes = Buffer.from("plain text ".repeat(500));
  const saved = await hub.saveAttachment({ bytes, name: "note.txt", mime: "text/plain", messageId: null });
  const file = await call(`${baseUrl}/api/attachments/${saved.id}`, "gzip");
  assert.equal(file.status, 200);
  assertPlain(file);
  assert.deepEqual(file.bytes, bytes);

  const abort = new AbortController();
  const stream = await fetch(`${baseUrl}/api/events`, {
    headers: { authorization: `Bearer ${TOKEN}`, "accept-encoding": "gzip" }, signal: abort.signal,
  });
  assert.equal(stream.headers.get("content-encoding"), null);
  assert.match(stream.headers.get("content-type") ?? "", /^text\/event-stream/);
  abort.abort();
});

test("a connection lost while compressing gets no answer and the hub keeps serving", async (t) => {
  const { hub, handle, baseUrl } = await serve(t);
  const url = `${baseUrl}/api/threads?limit=100`;
  let lost: ServerResponse | undefined;
  handle.server.prependOnceListener("request", (_req, res: ServerResponse) => { lost = res; });
  const listThreads = hub.listThreads.bind(hub);
  t.mock.method(hub, "listThreads", (query: Parameters<typeof listThreads>[0]) => {
    lost?.socket?.destroy();
    return listThreads(query);
  }, { times: 1 });

  await assert.rejects(call(url, "gzip"), { code: "ECONNRESET" });
  const next = await call(url, "gzip");
  assert.equal(next.status, 200);
  assertGzip(next, (await call(url)).bytes);
  assert.equal(lost?.destroyed, true);
  assert.equal(lost?.headersSent, false);
});

test("the client library and the dashboard proxy read gzipped answers", async (t) => {
  const { hub, baseUrl } = await serve(t);
  const encodings: (string | null)[] = [];
  const client = new CommsHubClient({
    baseUrl, token: TOKEN,
    fetchImpl: async (input, init) => {
      const res = await fetch(input, init);
      encodings.push(res.headers.get("content-encoding"));
      return res;
    },
  });
  assert.deepEqual(await client.listThreads({ limit: 100 }), JSON.parse(JSON.stringify(hub.listThreads({ limit: 100 }))));
  assert.deepEqual(encodings, ["gzip"]);

  const dashboard = createDashboardServer({ hubUrl: baseUrl, hubToken: TOKEN });
  const { baseUrl: dashboardUrl } = await dashboard.listen(0);
  t.after(() => dashboard.close());
  const plain = await call(`${dashboardUrl}/api/threads?limit=100`);
  assertPlain(plain);
  assertGzip(await call(`${dashboardUrl}/api/threads?limit=100`, "gzip"), plain.bytes);
});
