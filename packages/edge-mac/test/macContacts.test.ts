import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fingerprintEdgeContacts, loadEdgeConfig, loadMacAddressBookContacts, MacEdgeWorker } from "../src/index.ts";

const file = "AddressBook-v22.abcddb";

function addressBook(dir: string, rows: string) {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, file));
  try {
    db.exec(`
      CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZUNIQUEID TEXT, ZFIRSTNAME TEXT,
        ZLASTNAME TEXT, ZNICKNAME TEXT, ZORGANIZATION TEXT);
      CREATE TABLE ZABCDPHONENUMBER (ZOWNER INTEGER, ZFULLNUMBER TEXT);
      CREATE TABLE ZABCDEMAILADDRESS (ZOWNER INTEGER, ZADDRESS TEXT);
      ${rows}
    `);
  } finally {
    db.close();
  }
}

test("AddressBook reads available sources, merges stable IDs, skips unusable rows and sorts deterministically", t => {
  const root = mkdtempSync(join(tmpdir(), "fake-addressbook-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(loadMacAddressBookContacts(root), []);
  addressBook(root, `
    INSERT INTO ZABCDRECORD VALUES
      (1,'card',' Sam ', ' Lee ', 'Sammy', 'Example'),
      (2,NULL,NULL,NULL,' Nick ', 'Example'),
      (3,'blank',' ',NULL,NULL,NULL),
      (4,'empty','No','Address',NULL,NULL);
    INSERT INTO ZABCDPHONENUMBER VALUES (1,' 0412 345 678 '),(1,'0412 345 678'),(3,'1111111'),(4,' ');
    INSERT INTO ZABCDEMAILADDRESS VALUES (1,' SAM@Example.Test '),(1,'sam@example.test'),(2,'nick@example.test');
  `);
  addressBook(join(root, "Sources", "work"), `
    INSERT INTO ZABCDRECORD VALUES (1,'card','Sam','Lee',NULL,NULL),(2,NULL,NULL,NULL,' ',' The Company ');
    INSERT INTO ZABCDPHONENUMBER VALUES (1,'+15551010101'),(2,'5551111111');
    INSERT INTO ZABCDEMAILADDRESS VALUES (1,'abc@example.test');
  `);
  const broken = join(root, "Sources", "broken");
  mkdirSync(broken);
  writeFileSync(join(broken, file), "not a database");
  const contacts = loadMacAddressBookContacts(root);
  assert.deepEqual(contacts, [
    { externalId: "card", displayName: "Sam Lee", phones: ["+15551010101", "0412 345 678"],
      emails: ["abc@example.test", "sam@example.test"] },
    { externalId: "root:2", displayName: "Nick", phones: [], emails: ["nick@example.test"] },
    { externalId: "work:2", displayName: "The Company", phones: ["5551111111"], emails: [] },
  ]);
  const digest = fingerprintEdgeContacts(contacts);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(fingerprintEdgeContacts(loadMacAddressBookContacts(root)), digest);
  assert.notEqual(fingerprintEdgeContacts(contacts.slice(1)), digest);

  const locked = new DatabaseSync(join(root, file));
  try {
    locked.exec("BEGIN EXCLUSIVE");
    assert.deepEqual(loadMacAddressBookContacts(root).map(c => c.externalId), ["card", "work:2"]);
  } finally {
    locked.close();
  }
});

test("Mac worker checks at startup and every ten minutes, uploading only changed contacts per lifecycle", async () => {
  assert.equal(loadEdgeConfig({ env: {} }).syncContacts, true);
  assert.equal(loadEdgeConfig({ env: { COMMS_EDGE_SYNC_CONTACTS: "false" } }).syncContacts, false);
  let now = 0;
  let loads = 0;
  let name = "Sam";
  const posts: unknown[] = [];
  const summaries: unknown[] = [];
  const opts = {
    hubUrl: "https://hub.invalid", adapters: [], edgeToken: "test", edgeId: "mac", now: () => now,
    wakeGraceDelayMs: 0,
    contactsLoader: () => {
      loads++;
      return [{ externalId: "1", displayName: name, phones: ["+15551010101"], emails: [] }];
    },
    logger: {
      info(msg: string, meta?: Record<string, unknown>) { if (msg === "Mac contacts synced") summaries.push(meta); },
      warn: () => {}, error: () => {},
    },
    fetchImpl: (async (input, init) => {
      if (String(input).endsWith("/contacts")) {
        posts.push({ body: JSON.parse(String(init?.body)), method: init?.method,
          auth: new Headers(init?.headers).get("authorization") });
        return Response.json({ ok: true, synced: 1, identities: 3, threadsUpdated: 2 });
      }
      return Response.json({ ok: true, items: [] });
    }) satisfies typeof fetch,
  };
  const worker = new MacEdgeWorker(opts);
  await worker.runTick();
  assert.deepEqual(posts, [{ method: "POST", auth: "Bearer test", body: { edgeId: "mac", contacts: [
    { externalId: "1", displayName: "Sam", phones: ["+15551010101"], emails: [] },
  ] } }]);
  assert.deepEqual(summaries, [{ synced: 1, identities: 3, threadsUpdated: 2 }]);
  now = 599_999;
  await worker.runTick();
  assert.equal(loads, 1);
  now++;
  await worker.runTick();
  assert.equal(loads, 2);
  assert.equal(posts.length, 1);
  name = "Sam Lee";
  now += 600_000;
  await worker.runTick();
  assert.equal(posts.length, 2);
  await new MacEdgeWorker(opts).runTick();
  assert.equal(posts.length, 3);
  await new MacEdgeWorker({ ...opts, contactsLoader: undefined }).runTick();
  assert.equal(posts.length, 3);
});

test("loader and hub failures leave inbound and pull running and do not cache failed syncs", async () => {
  let now = 0;
  let attempts = 0;
  let warnings = 0;
  const other: string[] = [];
  const worker = new MacEdgeWorker({
    hubUrl: "https://hub.invalid", adapters: [], now: () => now, contactsSyncIntervalMs: 100,
    contactsLoader() {
      if (!now) throw new Error("locked");
      return [{ externalId: "1", displayName: "Sam", phones: ["5551010101"], emails: [] }];
    },
    logger: { info: () => {}, warn: () => { warnings++; }, error: () => {} },
    fetchImpl: async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/edge/contacts") {
        attempts++;
        if (attempts === 1) return new Response("unavailable", { status: 503 });
        if (attempts === 2) throw new Error("fetch failed");
        return Response.json({ ok: true, synced: 1, identities: 3, threadsUpdated: 0 });
      }
      other.push(path);
      return Response.json({ ok: true, items: [] });
    },
  });
  for (now = 0; now <= 300; now += 100) {
    const tick = await worker.runTick();
    assert.equal(tick.hubReachable, true);
    assert.deepEqual(tick.errors, []);
    if (now === 200) assert.equal(attempts, 3);
  }
  assert.equal(warnings, 2);
  assert.equal(attempts, 3);
  assert.deepEqual(other, Array(4).fill(["/api/edge/inbound", "/api/edge/pull"]).flat());
});
