import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import {
  CommsHubClient, MSGSCHEMA_VERSION,
  type AdapterCapabilities, type AdapterSendRequest, type AdapterSendResult, type ChannelAdapter, type CommsMessage,
  type InboundEvent,
} from "@comms-hub/contracts";
import {
  createContractorServer, createHubServer, createMemoryHub,
  type CommsHub, type CommsHubConfigInput, type ContractorPersonConfig,
} from "../src/index.ts";

export const TEAM = "team.example.test";
export const AUDIENCE = "contractor-audience";
export const PUBLIC_URL = "https://contractors.example.test";
export const VISIBLE_FROM = "2026-02-01T00:00:00Z";
export const FLOOR = Date.parse(VISIBLE_FROM);
export const NOW = FLOOR + 10 * 86_400_000;

const key = generateKeyPairSync("rsa", { modulusLength: 2048 });

/** Stands in for Cloudflare's key endpoint. Any other address fails the test. */
export const fetchImpl = (async (input: string | URL | Request) => {
  if (String(input) !== `https://${TEAM}/cdn-cgi/access/certs`) throw new Error(`Unexpected request to ${String(input)}`);
  return Response.json({ keys: [{ ...key.publicKey.export({ format: "jwk" }), kid: "k1" }] });
}) as typeof fetch;

export function jwt(claims: Record<string, unknown> = {}, opts: {
  readonly alg?: string; readonly signWith?: (input: Buffer) => Buffer; readonly privateKey?: KeyObject;
} = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${encode({ alg: opts.alg ?? "RS256", kid: "k1" })}.${encode({
    iss: `https://${TEAM}`, aud: [AUDIENCE], exp: now + 600, nbf: now - 60, email: "sam@example.test", ...claims,
  })}`;
  const signWith = opts.signWith ?? ((data: Buffer) => sign("RSA-SHA256", data, opts.privateKey ?? key.privateKey));
  return `${input}.${signWith(Buffer.from(input)).toString("base64url")}`;
}

export const as = (email: string) => ({ "cf-access-jwt-assertion": jwt({ email }) });
export const SAM = as("sam@example.test");
export const KIM = as("kim@example.test");

export function person(id: string, threadIds: readonly string[], visibleFrom = VISIBLE_FROM): ContractorPersonConfig {
  return {
    id, name: `${id[0]!.toUpperCase()}${id.slice(1)} Example`, email: `${id}@example.test`,
    threads: threadIds.map((threadId) => ({ id: threadId, visibleFrom })),
  };
}

/** A folder as the web build leaves it. */
export function builtPage(t: TestContext, files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), "comms-contractor-page-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

const CAPS: AdapterCapabilities = {
  reply: true, react: true, edit: true, delete: true, markRead: true, attachments: true, voiceNotes: true, subject: false,
  threads: true, realtime: false, groupSend: true, startChats: true,
};

/** Thread ids are random, so people are added once the threads exist. */
export async function setup(t: TestContext, opts: {
  readonly config?: CommsHubConfigInput;
  readonly onSend?: (req: AdapterSendRequest) => Promise<AdapterSendResult> | AdapterSendResult;
  readonly withoutAdapter?: boolean;
  /** What the channel holds of a conversation when the hub reads it again. Without it, the same as the hub. */
  readonly onHistory?: (externalId: string) => Promise<readonly CommsMessage[]> | readonly CommsMessage[];
} = {}) {
  const clock = { now: NOW };
  const channels = ["whatsapp", "gmail"];
  const hub = createMemoryHub({
    nowFn: () => clock.now,
    config: {
      channels: Object.fromEntries(channels.map((id) => [id, { enabled: true, allowSends: true }])),
      ...opts.config,
    },
  });
  // Turned on here, because the config refuses it next to the test mode that opens the owner's API.
  Object.assign(hub.config.contractorAccess, {
    enabled: true, port: 0, cloudflareAccess: { teamDomain: TEAM, audience: AUDIENCE }, publicUrl: PUBLIC_URL,
  });
  const { store } = hub;
  /** Leaves each person with exactly these conversations. Like the config, it takes any id. Email counts as read from Gmail. */
  const share = (...people: readonly ContractorPersonConfig[]) => {
    for (const { threads, ...added } of people) {
      if (!store.getContractorPerson(added.id)) store.addContractorPerson(added, clock.now);
      const earlier = store.listContractorGrants(added.id).map(({ threadId }) => threadId);
      store.updateContractorGrants(added.id, threads.map(({ id, visibleFrom }) => ({ threadId: id, visibleFrom: Date.parse(visibleFrom) })),
        earlier.filter((threadId) => threads.every(({ id }) => id !== threadId)), clock.now);
      for (const { id } of threads) store.setMailCurrent(id);
    }
  };
  const sent: AdapterSendRequest[] = [];
  for (const channel of opts.withoutAdapter ? [] : channels) {
    const adapter: ChannelAdapter = {
      manifest: { id: channel, displayName: channel, hostAffinity: "cloud", version: "0.1.0", capabilities: CAPS },
      health: async () => ({
        channel, hostAffinity: "cloud", status: "connected", allowSends: true, allowGroupSends: false, lastSyncAt: NOW,
        lastError: null, queueDepth: 0, capabilities: CAPS, details: { accountId: "default" },
      }),
      async *syncSince() {},
      fetchThreadHistory: async (externalId) => {
        const held = store.getThreadByExternal(channel, "default", externalId);
        const messages = opts.onHistory ? await opts.onHistory(externalId)
          : held ? store.getThreadMessages(held.id, { limit: 100 })!.messages.filter(({ deleted }) => !deleted) : [];
        return {
          schema: MSGSCHEMA_VERSION, channel, thread: { externalId, title: externalId, isGroup: false }, messages,
          count: messages.length, complete: true, truncated: false, more: null,
        };
      },
      downloadAttachment: async (file) => ({
        bytes: Buffer.from(`bytes of ${file.name}`), mime: file.mime ?? "application/octet-stream", name: file.name ?? "file",
      }),
      async send(req) {
        sent.push(req);
        return opts.onSend ? opts.onSend(req) : { outcome: "sent", externalMessageId: `sent-${sent.length}`, ts: clock.now };
      },
    };
    hub.registerAdapter(adapter);
    await hub.syncChannel(channel);
  }
  const pageDir = builtPage(t, { "contractor.html": "<!doctype html>", "assets/app-1a2b.js": "", "assets/app-1a2b.css": "" });
  const contractorServer = createContractorServer(hub, { fetchImpl, pageDir });
  const ownerServer = createHubServer(hub, { fetchImpl });
  const contractor = await contractorServer.listen();
  const owner = await ownerServer.listen(0, "127.0.0.1");
  t.after(async () => {
    await contractorServer.close();
    await ownerServer.close();
    await hub.stop();
  });

  /** Sends the path exactly as written. `fetch` would tidy dot segments first. */
  const raw = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((resolve, reject) => {
      const { hostname, port } = new URL(contractor.baseUrl);
      const length = body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) };
      const req = request({ hostname, port, method, path, headers: { ...length, ...headers }, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({
          status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString("utf8"),
        }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const get = async (path: string, headers: Record<string, string> = SAM) => {
    const res = await raw("GET", path, headers);
    return { status: res.status, headers: res.headers, text: res.text, body: JSON.parse(res.text) };
  };
  const sameOrigin = {
    origin: contractor.baseUrl, "sec-fetch-site": "same-origin", "content-type": "application/json",
  };
  const saveDraft = async (threadId: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await raw("POST", `/api/threads/${threadId}/drafts`, { ...SAM, ...sameOrigin, ...headers },
      typeof body === "string" ? body : JSON.stringify(body));
    return { status: res.status, body: JSON.parse(res.text) };
  };
  const withdraw = async (draftId: string, headers: Record<string, string> = {}) => {
    const res = await raw("DELETE", `/api/drafts/${draftId}`, { ...SAM, ...sameOrigin, ...headers });
    return { status: res.status, body: JSON.parse(res.text) };
  };
  /** Sends one JSON-RPC message as an AI tool does, so without an origin. */
  const rpc = async (method: string, params: object = {}, headers: Record<string, string> = {}) => {
    const res = await raw("POST", "/mcp", { ...SAM, "content-type": "application/json", ...headers },
      JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
    return { status: res.status, headers: res.headers, body: JSON.parse(res.text) };
  };
  const callTool = async (name: string, args: object = {}, headers: Record<string, string> = {}) => {
    const { result } = (await rpc("tools/call", { name, arguments: args }, headers)).body;
    return { isError: result.isError === true, value: JSON.parse(result.content[0].text) };
  };
  return {
    hub, clock, share, sent, raw, get, saveDraft, withdraw, rpc, callTool, sameOrigin, pageDir,
    baseUrl: contractor.baseUrl, ownerUrl: owner.baseUrl, client: new CommsHubClient({ baseUrl: owner.baseUrl }),
  };
}

type MessageInput = Partial<Omit<CommsMessage, "channel" | "threadId">> & { readonly text: string };

/** Stores one message in a chat and returns the thread and message ids. */
export function receive(hub: CommsHub, room: string, message: MessageInput, over: {
  readonly channel?: string; readonly title?: string; readonly handles?: readonly string[]; readonly isGroup?: boolean;
  readonly accountId?: string;
} = {}): { readonly threadId: string; readonly messageId: string } {
  const channel = over.channel ?? "whatsapp";
  const accountId = over.accountId ?? "default";
  const externalId = message.externalId ?? randomUUID();
  const event: InboundEvent = {
    kind: "message.upserted", channel, accountId,
    thread: {
      externalId: room, accountId, title: over.title ?? `Talk with ${room}`, isGroup: over.isGroup ?? false,
      participantHandles: [...over.handles ?? []],
    },
    message: {
      channel, sender: "Ana Lopez", senderId: `id-of-${room}`, isFromMe: false, ts: NOW, edits: [], deleted: false,
      reactions: [], attachments: [], truncated: false, ...(channel === "imessage" && { extra: { dated: true } }),
      ...message, externalId,
    },
  };
  const threadId = hub.ingestInboundEvent(event).thread!.id;
  const row = database(hub).prepare("SELECT id FROM messages WHERE thread_id = ? AND external_id = ?").get(threadId, externalId);
  return { threadId, messageId: String(row!.id) };
}

/** Stores one email the way the Gmail adapter does. `answers` is who a plain reply to it goes to. */
export function receiveMail(hub: CommsHub, message: MessageInput & {
  readonly labelIds?: readonly string[];
  readonly answers?: readonly { readonly name: string | null; readonly email: string }[] | null;
}, room = "mail", over: { readonly title?: string; readonly isGroup?: boolean; readonly handles?: readonly string[] } = {}) {
  const { labelIds = ["INBOX"], answers = [{ name: "Ana Lopez", email: "ana@example.test" }], ...rest } = message;
  return receive(hub, room, {
    subject: "Launch plan", senderId: "ana@example.test", ...rest,
    extra: { labelIds, ...(answers && { replyTo: answers }), ...rest.extra },
  }, { channel: "gmail", title: "Launch plan", ...over });
}

export function database(hub: CommsHub): DatabaseSync {
  return (hub.store as unknown as { db: DatabaseSync }).db;
}

/** Every row of every table, to prove that a request changed nothing. */
export function snapshot(hub: CommsHub): string {
  const db = database(hub);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%fts%' ORDER BY name").all();
  return JSON.stringify(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${String(name)}"`).all()]));
}

export const file = (id: string, over: Record<string, unknown> = {}) => ({
  id, externalId: `remote-${id}`, name: `${id}.pdf`, mime: "application/pdf", size: 5, transcriptStatus: "none" as const, ...over,
});
