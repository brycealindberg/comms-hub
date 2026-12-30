import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CommsHubApiError,
  type ContractorPerson,
  type ContractorPersonResponse,
  type ListContractorsResponse,
  type UpdateContractorGrantsRequest,
} from "@comms-hub/contracts";

import { PeopleAccessStore } from "../src/lib/peopleAccessStore.ts";

const ROBIN: ContractorPerson = {
  id: "robin", name: "Robin Hale", email: "robin@example.com", enabled: true, mcpEnabled: false, createdAt: 1,
  lastSeenAt: null, grants: [{ threadId: "a", visibleFrom: 10 }, { threadId: "b", visibleFrom: 10 }],
};
const INES: ContractorPerson = { ...ROBIN, id: "ines", name: "Ines Duarte", email: "ines@example.com" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const listOf = (...people: ContractorPerson[]): ListContractorsResponse => ({
  enabled: true, pageUrl: null, people, threads: [], changes: [],
});
const settled = () => new Promise((resolve) => setImmediate(resolve));

/** A hub whose grant answers wait until the test lets them through. */
async function openStore() {
  let stored = [ROBIN, INES];
  const sent: UpdateContractorGrantsRequest[] = [];
  const answers: ReturnType<typeof deferred<void>>[] = [];
  const store = new PeopleAccessStore({
    listContractors: async () => listOf(...stored),
    updateContractorGrants: async (personId, req): Promise<ContractorPersonResponse> => {
      sent.push(req);
      const answer = deferred<void>();
      answers.push(answer);
      await answer.promise;
      stored = stored.map((person) => person.id !== personId ? person : {
        ...person,
        grants: [
          ...person.grants.filter(({ threadId }) =>
            !req.remove?.includes(threadId) && !req.set?.some((grant) => grant.threadId === threadId)),
          ...(req.set ?? []),
        ],
      });
      return { person: stored.find(({ id }) => id === personId)! };
    },
  });
  await store.refresh();
  const grants = (id = "robin") => Object.fromEntries(
    store.getSnapshot().people.find((person) => person.id === id)!.grants.map((g) => [g.threadId, g.visibleFrom]),
  );
  return { store, sent, answers, grants };
}

test("two quick changes both show at once, are sent in order, and the first answer does not hide the second", async () => {
  const { store, sent, answers, grants } = await openStore();
  const first = store.updateGrants("robin", { set: [{ threadId: "a", visibleFrom: 50 }] });
  const second = store.updateGrants("robin", { remove: ["b"] });
  assert.deepEqual(grants(), { a: 50 });
  await settled();
  assert.equal(sent.length, 1);
  answers[0]!.resolve();
  await first;
  assert.deepEqual(grants(), { a: 50 });
  await settled();
  answers[1]!.resolve();
  await second;
  await settled();
  assert.deepEqual(grants(), { a: 50 });
  assert.deepEqual(grants("ines"), { a: 10, b: 10 });
});

test("a change that fails is taken back and leaves the other change in place", async () => {
  const { store, answers, grants } = await openStore();
  const first = store.updateGrants("robin", { remove: ["a"] });
  const second = store.updateGrants("robin", { set: [{ threadId: "c", visibleFrom: 70 }] });
  assert.deepEqual(grants(), { b: 10, c: 70 });
  await settled();
  answers[0]!.reject(new CommsHubApiError(503, "down", "The hub did not answer."));
  await assert.rejects(first, /did not answer/);
  assert.deepEqual(grants(), { a: 10, b: 10, c: 70 });
  await settled();
  answers[1]!.resolve();
  await second;
  await settled();
  assert.deepEqual(grants(), { a: 10, b: 10, c: 70 });
});

test("a list that was asked for before a change does not bring the old state back", async () => {
  const early = deferred<ListContractorsResponse>();
  const off = { ...ROBIN, enabled: false };
  const lists = [Promise.resolve(listOf(ROBIN)), early.promise, Promise.resolve(listOf(off))];
  const store = new PeopleAccessStore({
    listContractors: () => lists.shift()!,
    updateContractor: async () => ({ person: off }),
  });
  await store.refresh();
  const slow = store.refresh();
  await store.update("robin", { enabled: false });
  early.resolve(listOf(ROBIN));
  await slow;
  assert.equal(store.getSnapshot().people[0]!.enabled, false);
});

test("an older hub without this section turns it off, and asking again turns it on", async () => {
  let updated = false;
  const store = new PeopleAccessStore({
    listContractors: async () => {
      if (!updated) throw new CommsHubApiError(404, "not_found", "Not found");
      return listOf(ROBIN);
    },
  });
  await store.refresh();
  assert.deepEqual(
    [store.getSnapshot().enabled, store.getSnapshot().error, store.getSnapshot().loading], [false, null, false]);
  updated = true;
  await store.refresh();
  assert.equal(store.getSnapshot().enabled, true);
});
