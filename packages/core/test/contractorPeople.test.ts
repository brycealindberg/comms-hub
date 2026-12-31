import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { CommsHubApiError, CommsHubClient, type ContractorChange, type UpdateContractorRequest } from "@comms-hub/contracts";
import { CommsHub, SqliteStore, validateConfig } from "../src/index.ts";
import {
  AUDIENCE, FLOOR, KIM, NOW, PUBLIC_URL, SAM, TEAM, as, database, jwt, person, receive, setup, snapshot,
} from "./contractorHelpers.ts";

const refusedWith = (status: number, code: string) => (err: unknown) => {
  assert.ok(err instanceof CommsHubApiError, String(err));
  assert.deepEqual([err.status, err.code], [status, code]);
  return true;
};
const kinds = (changes: readonly ContractorChange[]) => changes.map(({ kind }) => kind);

/** Runs a hub, again and again on the same database. */
function onOneDatabase(t: TestContext, dir = mkdtempSync(join(tmpdir(), "comms-contractor-seed-"))) {
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return async <T>(people: readonly object[] | undefined, look: (store: SqliteStore, hub: CommsHub) => T, more: object = {}): Promise<T> => {
    const config = validateConfig({
      server: { dbPath: join(dir, "hub.db"), mediaDir: dir },
      contractorAccess: { enabled: true, cloudflareAccess: { teamDomain: TEAM, audience: AUDIENCE }, people },
      ...more,
    } as Parameters<typeof validateConfig>[0], {});
    const hub = new CommsHub({ config, nowFn: () => NOW });
    try {
      return look(hub.store, hub);
    } finally {
      await hub.stop();
    }
  };
}

test("the config's people are copied into the database once, also when all of them are removed later", async (t) => {
  const run = onOneDatabase(t);
  const everyone = (store: SqliteStore) => store.listContractorPeople().map(({ id, email }) =>
    [id, email, store.listContractorGrants(id).map(({ threadId, visibleFrom }) => [threadId, visibleFrom])]);

  assert.deepEqual(await run(undefined, everyone), []);
  const seeded = [["kim", "kim@example.test", [["th_2", FLOOR]]], ["sam", "sam@example.test", [["th_1", FLOOR], ["th_2", FLOOR]]]];
  const listed = [person("sam", ["th_1", "th_2"]), person("kim", ["th_2"])];
  assert.deepEqual(await run(listed, everyone), seeded);
  assert.deepEqual(await run([person("sam", ["th_3"]), person("eve", ["th_1"])], everyone), seeded);
  await run(listed, (store) => {
    for (const each of store.listContractorPeople()) store.removeContractorPerson(each, NOW);
  });
  assert.deepEqual(await run(listed, everyone), []);
});

test("a database from the version that kept people in the config keeps its drafts and gets those people", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "comms-contractor-upgrade-"));
  const run = onOneDatabase(t, dir);
  const threadId = await run(undefined, (store, hub) => {
    const { threadId } = receive(hub, "ana", { text: "Hello" });
    store.addContractorDraft({
      personId: "sam", personName: "Sam", threadId, text: "Hi", textHash: "", files: [], sinceMessageId: null, threadHead: 0,
      clientRequestId: "r-1", createdAt: NOW,
    }, 100);
    return threadId;
  });
  const old = new DatabaseSync(join(dir, "hub.db"));
  for (const table of ["contractor_emails", "contractor_reads", "contractor_grants", "contractor_changes", "contractor_people"]) {
    old.exec(`DROP TABLE ${table}`);
  }
  old.close();
  await run([person("sam", [threadId])], (store) => {
    assert.deepEqual(store.listContractorGrants("sam").map((grant) => grant.threadId), [threadId]);
    const [draft, ...more] = store.listVisibleContractorDrafts("sam");
    assert.deepEqual([draft?.text, draft?.state, more], ["Hi", "pending", []]);
    assert.ok(store.withdrawContractorDraft(draft!.id, "sam", NOW));
  });
});

test("the email of someone who was already on the list never opens the owner's side", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "comms-contractor-emails-"));
  const run = onOneDatabase(t, dir);
  await run([person("sam", [])], () => {});
  const old = new DatabaseSync(join(dir, "hub.db"));
  old.exec("DROP TABLE contractor_emails");
  old.close();
  await run([], (store) => {
    const [sam] = store.listContractorPeople();
    store.updateContractorPerson(sam!, { ...sam!, email: "sam.new@example.test" }, NOW);
    assert.deepEqual(["sam@example.test", "sam.new@example.test"].map((email) => store.wasEverContractor(email)), [true, true]);
  });
});

test("another site cannot change anything in the owner's hub", async (t) => {
  const { client, ownerUrl } = await setup(t);
  // `fetch` does not send `Sec-Fetch-Site` as given.
  const add = (site: string, type: string, path = "/api/contractors") => new Promise<number>((resolve, reject) => {
    const req = request(`${ownerUrl}${path}`, { method: "POST", headers: { "sec-fetch-site": site, "content-type": type } }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on("error", reject);
    req.end(JSON.stringify({ name: "Eve", email: "eve@example.test", url: "https://evil.example.test", events: ["message.received"] }));
  });
  assert.equal(await add("cross-site", "application/json"), 403);
  for (const site of ["cross-site", "same-site"]) {
    assert.equal(await add(site, "text/plain", "/api/webhooks"), 403, site);
    assert.equal(await add(site, "text/plain", "/api/auth/google/start"), 403, site);
  }
  assert.deepEqual([(await client.listContractors()).people, (await client.listWebhooks()).webhooks], [[], []]);
  assert.equal(await add("same-origin", "application/json"), 200);
});

test("the hub refuses to start when someone who was added in the hub is also on the owner's login list", async (t) => {
  const run = onOneDatabase(t);
  const owners = { auth: { tailscaleAllowedLogins: ["Sam.New@Example.test"] } };
  await run([person("sam", []), person("kim", [])], (store) => {
    const sam = store.getContractorPerson("sam")!;
    store.updateContractorPerson(sam, { ...sam, email: "sam.new@example.test", enabled: false }, NOW);
  });
  await assert.rejects(run(undefined, () => {}, owners), /sam\.new@example\.test.*tailscaleAllowedLogins/);
  await run(undefined, (store) => store.removeContractorPerson(store.getContractorPerson("sam")!, NOW));
  assert.equal(await run(undefined, (store) => store.listContractorPeople().length, owners), 1);
});

test("a change to a person or their list applies on the next request, on both listeners", async (t) => {
  const bearerToken = "hub-token-for-test";
  const { hub, get, raw, ownerUrl } = await setup(t, {
    config: { auth: { bearerToken, cloudflareAccess: { enabled: true, teamDomain: TEAM, audience: "owner-audience" } } },
  });
  const client = new CommsHubClient({ baseUrl: ownerUrl, token: bearerToken });
  const [ana, ben] = [receive(hub, "ana", { text: "Hello" }).threadId, receive(hub, "ben", { text: "Hello" }).threadId];
  const messages = `/api/threads/${ana}/messages`;
  /** What Sam gets from each listener: their own list, one conversation, and the owner's API with a login for it. */
  const now = async (email = "sam@example.test") => [
    (await raw("GET", "/api/threads", as(email))).status, (await raw("GET", messages, as(email))).status,
    (await fetch(`${ownerUrl}/api/threads`, { headers: { "cf-access-jwt-assertion": jwt({ aud: ["owner-audience"], email }) } })).status,
  ];
  assert.deepEqual(await now(), [401, 401, 200], "nobody has added Sam yet");

  const kim = (await client.createContractor({ name: "Kim Example", email: "kim@example.test" })).person;
  await client.updateContractorGrants(kim.id, { set: [{ threadId: ana, visibleFrom: 0 }] });
  const { person: sam } = await client.createContractor({ name: " Sam Example ", email: " SAM@Example.test " });
  assert.deepEqual(sam, {
    id: sam.id, name: "Sam Example", email: "sam@example.test", enabled: true, mcpEnabled: true, canSend: false, aiCanSend: false,
    createdAt: NOW, lastSeenAt: null, grants: [],
  });
  assert.deepEqual(await now(), [200, 404, 401]);
  await client.updateContractorGrants(sam.id, { set: [{ threadId: ana, visibleFrom: FLOOR }, { threadId: ben, visibleFrom: 0 }] });
  assert.deepEqual(await now(), [200, 200, 401]);
  const shown = async (who = SAM) => (await get(messages, who)).body.messages.length;
  assert.equal(await shown(), 1);
  await client.updateContractorGrants(sam.id, { set: [{ threadId: ana, visibleFrom: NOW }] });
  assert.deepEqual([await shown(), await shown(KIM)], [0, 1], "a new date for Sam only");
  await client.updateContractorGrants(sam.id, { remove: [ana] });
  assert.deepEqual(await now(), [200, 404, 401]);
  await client.updateContractorGrants(sam.id, { set: [{ threadId: ana, visibleFrom: NOW }] });
  assert.deepEqual((await get(messages)).body, { messages: [], more: null, visibleFrom: NOW, revision: "" });

  await client.updateContractor(sam.id, { enabled: false });
  assert.deepEqual(await now(), [401, 401, 401]);
  const { person: back } = await client.updateContractor(sam.id, { enabled: true });
  assert.deepEqual(new Set(back.grants.map(({ threadId }) => threadId)), new Set([ana, ben]), "being off must not lose the list");
  assert.deepEqual(await now(), [200, 200, 401]);

  await client.updateContractor(sam.id, { email: "sam.new@example.test" });
  assert.deepEqual(await now(), [401, 401, 401], "the old address must not become an owner's login");
  assert.deepEqual(await now("sam.new@example.test"), [200, 200, 401]);

  await client.removeContractor(sam.id);
  assert.deepEqual(await now("sam.new@example.test"), [401, 401, 401]);
  await assert.rejects(client.updateContractor(sam.id, { enabled: true }), refusedWith(404, "contractor_not_found"));
  const { person: again } = await client.createContractor({ name: "Sam Example", email: "sam.new@example.test" });
  assert.notEqual(again.id, sam.id);
  assert.deepEqual(await now("sam.new@example.test"), [200, 404, 401], "someone added again starts with nothing");

  assert.deepEqual((await get("/api/threads", KIM)).body.threads.map((thread: { id: string }) => thread.id), [ana], "Kim was left alone");
  assert.equal((await client.listContractors()).people.length, 2);
});

test("a bad change is refused as a whole and stores nothing", async (t) => {
  const { hub, client, ownerUrl, share } = await setup(t, {
    onSend: () => ({ outcome: "sent", externalMessageId: "first", externalThreadId: "room", recipientIds: ["1@lid"], ts: NOW }),
  });
  const chat = receive(hub, "ana", { text: "Hello" }).threadId;
  const mail = receive(hub, "mail", { text: "Hello" }, { channel: "gmail" }).threadId;
  const other = receive(hub, "feed", { text: "Hello" }, { channel: "instagram" }).threadId;
  receive(hub, "room", { text: "Older chat", ts: NOW - 1, sender: "1@lid", senderId: "1@lid" }, { title: "1@lid", handles: ["1@lid"] });
  const opened = await hub.prepareNewChat({ channel: "whatsapp", address: "+15550100001", text: "Hi" });
  await hub.sendMessage({
    draftId: opened.draftId, textHash: opened.textHash, clientRequestId: crypto.randomUUID(), confirmations: { newChatTo: opened.address },
  });
  assert.notEqual(hub.store.getThread(opened.threadId)?.id, opened.threadId, "the threads should have merged");
  share(person("sam", [chat]), person("kim", []));
  Object.assign(hub.config.auth, { tailscaleAllowedLogins: ["olive@example.test"] });
  const headers = { "tailscale-user-login": "olive@example.test" };

  const good = { threadId: chat, visibleFrom: 5 };
  const [add, sam, grants] = ["POST /api/contractors", "PATCH /api/contractors/sam", "PUT /api/contractors/sam/grants"] as const;
  const eve = { name: "Eve", email: "eve@example.test" };
  const refused: readonly (readonly [route: string, body: unknown, status?: number, type?: string])[] = [
    ...[add, sam, grants].flatMap((route) => [
      [route, [], 400], [route, null, 400], [route, eve, 415, "text/plain"], [route, eve, 415, "application/x-www-form-urlencoded"],
    ] as const),
    [add, { ...eve, name: " " }], [add, { ...eve, name: "x".repeat(81) }], [add, { ...eve, name: 5 }], [add, { email: eve.email }],
    ...["eve", "eve@example", "eve @example.test", "Eve <eve@example.test>", "eve@example.test,sam@example.test", "@example.test", 5, null]
      .map((email) => [add, { ...eve, email }] as const),
    [add, { ...eve, email: "Olive@Example.test" }], [add, { ...eve, email: " SAM@example.test" }, 409],
    [sam, { name: "" }], [sam, { name: "Samuel", email: "sam" }], [sam, { email: "olive@example.test" }],
    [sam, { name: "Samuel", email: "KIM@example.test" }, 409], [sam, { name: "Samuel", enabled: "no" }], [sam, { mcpEnabled: 0 }], [sam, { canSend: 1 }],
    [sam, { canSend: true, aiCanSend: 1 }], [sam, { aiCanSend: true }], [sam, { canSend: true, mcpEnabled: false, aiCanSend: true }],
    ["PATCH /api/contractors/cp_none", { enabled: false }, 404], ["DELETE /api/contractors/cp_none", undefined, 404],
    ["PUT /api/contractors/cp_none/grants", { set: [good] }, 404],
    ...["th_none", mail, other, opened.threadId, 5, null].map((threadId) => [grants, { set: [good, { threadId, visibleFrom: 5 }] }] as const),
    ...[-1, 1.5, NOW + 1, "2026-02-01T00:00:00Z", null, undefined].map((visibleFrom) =>
      [grants, { set: [{ threadId: chat, visibleFrom }] }] as const),
    [grants, { set: [good, good] }], [grants, { set: [good], remove: [chat] }], [grants, { set: [null] }], [grants, { set: good }],
    [grants, { set: [good], remove: [5] }], [grants, { set: [good], remove: chat }],
    [grants, { set: [good], remove: Array.from({ length: 500 }, (_, i) => `th_${i}`) }],
    ...["now", 1.5, "5"].map((expected) => [grants, { set: [{ ...good, expected }] }] as const),
    ...[null, FLOOR + 1, 0].map((expected) => [grants, { set: [{ ...good, expected }] }, 409] as const),
  ];
  const before = snapshot(hub);
  for (const [route, body, status = 400, type = "application/json"] of refused) {
    const [method, path] = route.split(" ");
    const res = await fetch(`${ownerUrl}${path}`, { method, headers: { ...headers, "content-type": type }, body: JSON.stringify(body) });
    assert.equal(res.status, status, `${route} ${JSON.stringify(body)?.slice(0, 120)} ${type}`);
  }
  assert.equal(snapshot(hub), before);

  // The second conversation cannot be stored, so the first one must not be either.
  Object.assign(hub.config.auth, { tailscaleAllowedLogins: [] });
  const ben = receive(hub, "ben", { text: "Hello" }).threadId;
  database(hub).exec(`CREATE TRIGGER disk_full BEFORE INSERT ON contractor_changes WHEN NEW.thread_id = '${ben}'
    BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  const stored = snapshot(hub);
  t.mock.method(console, "error", () => {});
  await assert.rejects(client.updateContractorGrants("sam", { set: [good, { threadId: ben, visibleFrom: 5 }] }));
  assert.equal(snapshot(hub), stored);

  Object.assign(hub.config.contractorAccess, { enabled: false });
  const off = refusedWith(409, "contractor_access_off");
  await assert.rejects(client.createContractor(eve), off);
  await assert.rejects(client.updateContractor("sam", { enabled: false }), off);
  await assert.rejects(client.updateContractorGrants("sam", { set: [good] }), off);
  await assert.rejects(client.removeContractor("sam"), off);
  assert.equal(snapshot(hub), stored);
});

test("a start of now is the hub's own time, and a change made on an outdated list is refused as a whole", async (t) => {
  const { hub, client, clock } = await setup(t);
  const [ana, ben] = [receive(hub, "ana", { text: "Hello" }).threadId, receive(hub, "ben", { text: "Hello" }).threadId];
  const { person: { id } } = await client.createContractor({ name: "Sam", email: "sam@example.test" });
  const stored = async () => (await client.listContractors()).people[0]!.grants;
  clock.now = NOW + 7;
  await client.updateContractorGrants(id, { set: [{ threadId: ana, visibleFrom: "now", expected: null }] });
  assert.deepEqual(await stored(), [{ threadId: ana, visibleFrom: NOW + 7 }]);
  await client.updateContractorGrants(id, { set: [{ threadId: ana, visibleFrom: 5, expected: NOW + 7 }] });
  assert.deepEqual(await stored(), [{ threadId: ana, visibleFrom: 5 }]);

  // Another window took Ana's conversation away while this one still showed it.
  await client.updateContractorGrants(id, { remove: [ana] });
  await assert.rejects(client.updateContractorGrants(id, {
    set: [{ threadId: ben, visibleFrom: 5, expected: null }, { threadId: ana, visibleFrom: 0, expected: 5 }],
  }), refusedWith(409, "grant_changed"));
  assert.deepEqual(await stored(), []);

  // The config file can hold a start in the future, and it must be possible to change that one too.
  hub.store.updateContractorGrants(id, [{ threadId: ben, visibleFrom: NOW + 1000 }], [], NOW);
  await assert.rejects(client.updateContractorGrants(id, { set: [{ threadId: ben, visibleFrom: 5, expected: NOW + 999 }] }),
    refusedWith(409, "grant_changed"));
  await client.updateContractorGrants(id, { set: [{ threadId: ben, visibleFrom: 5, expected: NOW + 1000 }] });
  assert.deepEqual(await stored(), [{ threadId: ben, visibleFrom: 5 }]);
});

test("AI tools may send only while they are on and the person may send, and that does not come back on its own", async (t) => {
  const { client } = await setup(t);
  const { person: { id } } = await client.createContractor({ name: "Sam", email: "sam@example.test" });
  const set = async (change: UpdateContractorRequest) => (await client.updateContractor(id, change)).person.aiCanSend;
  assert.equal(await set({ canSend: true }), false, "it is a decision of its own");
  assert.equal(await set({ aiCanSend: true }), true);
  assert.equal(await set({ name: "Sam Example" }), true);
  for (const off of [{ canSend: false }, { mcpEnabled: false }]) {
    assert.equal(await set(off), false);
    assert.equal(await set({ canSend: true, mcpEnabled: true }), false, JSON.stringify(off));
    assert.equal(await set({ aiCanSend: true }), true);
  }
  const { changes } = await client.listContractors();
  assert.deepEqual(kinds(changes).slice(0, 5), ["ai_send_on", "mcp_on", "ai_send_off", "mcp_off", "ai_send_on"]);
});

test("the history says who, what and when, with the names of that time", async (t) => {
  const { hub, client, clock } = await setup(t);
  const { threadId } = receive(hub, "ana", { text: "Hello" }, { title: "Ana Lopez" });
  const { person: { id } } = await client.createContractor({ name: "Sam", email: "sam@example.test" });
  await client.updateContractorGrants(id, { set: [{ threadId, visibleFrom: 5 }] });
  await client.updateContractorGrants(id, { set: [{ threadId, visibleFrom: 5 }] });
  receive(hub, "ana", { text: "Hello again" }, { title: "Ana Ruiz" });
  clock.now = NOW + 1;
  await client.updateContractorGrants(id, { set: [{ threadId, visibleFrom: 6 }], remove: ["th_never_shared"] });
  await client.updateContractor(id, { name: "Sam Example", enabled: false, mcpEnabled: false, canSend: true });
  await client.updateContractor(id, { name: "Sam Example", enabled: true, mcpEnabled: true, canSend: false });
  await client.updateContractorGrants(id, { remove: [threadId] });
  await client.removeContractor(id);

  const { changes } = await client.listContractors();
  assert.deepEqual(kinds(changes), [
    "person_removed", "thread_removed", "send_off", "mcp_on", "access_on", "send_on", "mcp_off", "access_off", "person_updated",
    "thread_date_changed", "thread_added", "person_added",
  ]);
  const line = { id: "", personId: id, threadId, threadTitle: "Ana Ruiz" };
  assert.deepEqual([changes[1], changes[9], changes[10]].map((change) => ({ ...change, id: "" })), [
    { ...line, at: NOW + 1, personName: "Sam Example", kind: "thread_removed", visibleFrom: null },
    { ...line, at: NOW + 1, personName: "Sam", kind: "thread_date_changed", visibleFrom: 6 },
    { ...line, at: NOW, personName: "Sam", kind: "thread_added", threadTitle: "Ana Lopez", visibleFrom: 5 },
  ]);
  assert.equal(new Set(changes.map((change) => change.id)).size, changes.length);

  for (let i = 0; i < 60; i += 1) {
    const { person: { id: next } } = await client.createContractor({ name: `P${i}`, email: `p${i}@example.test` });
    await client.removeContractor(next);
  }
  const newest = (await client.listContractors()).changes;
  assert.deepEqual([newest.length, newest[0]!.personName, newest[0]!.kind], [100, "P59", "person_removed"]);
});

test("the owner sees each shared conversation once, and why one no longer works", async (t) => {
  const { hub, client, share, get } = await setup(t, {
    config: { clients: [{ id: "acme", name: "Acme", rules: [{ externalThreadId: "ana" }] }] },
  });
  const ana = receive(hub, "ana", { text: "Hello" }, { title: "Ana Lopez" }).threadId;
  const mail = receive(hub, "mail", { text: "Hello" }, { channel: "gmail" }).threadId;
  const gone = receive(hub, "gone", { text: "Hello" }, { title: "Old chat" }).threadId;
  const feed = receive(hub, "feed", { text: "Hello" }, { channel: "instagram" }).threadId;
  receive(hub, "private", { text: "Hello" });
  share(person("sam", [ana, mail, gone, feed]), person("kim", [ana]));
  database(hub).prepare("DELETE FROM threads WHERE id = ?").run(gone);
  await get("/api/me");

  const { enabled, pageUrl, people, threads } = await client.listContractors();
  assert.deepEqual([enabled, pageUrl], [true, PUBLIC_URL]);
  assert.deepEqual(people.map(({ id, lastSeenAt, grants }) => [id, lastSeenAt, grants.length]), [["kim", null, 1], ["sam", NOW, 4]]);
  assert.deepEqual(new Set(threads.map(({ title, clientName, blocked }) => [title, clientName, blocked].join())),
    new Set(["Ana Lopez,Acme,", "Talk with mail,Unsorted,", "Talk with feed,Unsorted,unsupported_channel", "Old chat,,missing"]));
  assert.equal(threads.length, 4);
});

test("the owner finds conversations to share by title, client, person and channel, page by page", async (t) => {
  const { hub, client } = await setup(t, {
    config: { clients: [{ id: "acme", name: "Acme Studio", rules: [{ externalThreadId: "one" }] }] },
  });
  const chat = (room: string, title: string, ts: number, over: object = {}) =>
    receive(hub, room, { text: "Hello", sender: "Someone", ts }, { title, ...over }).threadId;
  const one = chat("one", "Launch plan", NOW - 1);
  const two = chat("two", "Team", NOW - 2, { channel: "slack", handles: ["ben.ortiz"] });
  const three = chat("three", "+15550100003", NOW - 2, { handles: ["+15550100003"] });
  const four = chat("four", "Invoices", NOW - 4, { channel: "gmail" });
  hub.upsertContact({ displayName: "Cleo Park", identities: [{ channel: "whatsapp", handle: "+15550100003" }] });

  const find = async (query: Parameters<typeof client.listContractorThreadOptions>[0]) =>
    (await client.listContractorThreadOptions(query)).threads.map(({ id }) => id);
  assert.deepEqual(new Set(await find({})), new Set([one, two, three, four]));
  for (const [query, expected] of [
    [{ q: "LAUNCH" }, [one]], [{ q: "acme st" }, [one]], [{ q: "Ortiz" }, [two]], [{ q: "cleo" }, [three]], [{ q: "0100003" }, [three]],
    [{ q: "%" }, []], [{ q: "nothing" }, []], [{ clientId: "acme" }, [one]], [{ clientId: "acme", q: "Team" }, []],
    [{ channel: "slack" }, [two]], [{ channel: "gmail" }, [four]],
  ] as const) assert.deepEqual(await find(query), expected, JSON.stringify(query));
  const [email] = (await client.listContractorThreadOptions({ q: "Invoices" })).threads;
  assert.equal(email!.blocked, null);

  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listContractorThreadOptions({ limit: 1, cursor });
    assert.equal(page.threads.length, 1);
    seen.push(page.threads[0]!.id);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  assert.deepEqual([seen.length, new Set(seen)], [4, new Set([one, two, three, four])]);
});

test("when someone was last here is stored at most once a minute, and only for them", async (t) => {
  const { hub, clock, get, share } = await setup(t);
  share(person("sam", []), person("kim", []));
  const seen = () => hub.store.listContractorPeople().map(({ id, lastSeenAt }) => [id, lastSeenAt]);
  await get("/api/me");
  clock.now = NOW + 59_999;
  await get("/api/me");
  assert.deepEqual(seen(), [["kim", null], ["sam", NOW]]);
  clock.now = NOW + 60_000;
  await get("/api/me", SAM);
  assert.deepEqual(seen(), [["kim", null], ["sam", NOW + 60_000]]);
});
