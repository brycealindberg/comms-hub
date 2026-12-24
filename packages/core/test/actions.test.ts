import assert from "node:assert/strict";
import test from "node:test";
import {
  createActionDescriptor,
  resolveActionSecret,
  verifyActionDescriptor,
} from "../src/index.ts";
import { HubError } from "../src/errors.ts";

const secret = Buffer.from("test-action-secret");

test("signed action descriptors round-trip and bind their payload", () => {
  const { descriptor, payload } = createActionDescriptor(
    { act: "mark_handled", rid: "r1", tid: "t1", cid: "card-1", ttlSeconds: 60, aid: "a1", n: "nonce-1" },
    secret,
    1_700_000_000_000,
  );
  assert.deepEqual(verifyActionDescriptor(descriptor, secret, 1_700_000_001_000), payload);
  const forged = `${descriptor.slice(0, -1)}${descriptor.endsWith("A") ? "B" : "A"}`;
  assert.throws(() => verifyActionDescriptor(forged, secret, 1_700_000_001_000), HubError);
});

test("descriptor verification rejects expiry, forgery, and replay-shaped input", () => {
  const { descriptor } = createActionDescriptor(
    { act: "skip", rid: "r1", cid: "card-1", ttlSeconds: 1, aid: "a2", n: "nonce-2" },
    secret,
    1_700_000_000_000,
  );
  assert.throws(() => verifyActionDescriptor(descriptor, secret, 1_700_000_002_000), /expired/);
  assert.throws(() => verifyActionDescriptor(`${descriptor}x`, secret, 1_700_000_000_000), /signature is invalid/);
  assert.throws(() => verifyActionDescriptor("v1.bad.bad", secret, 1_700_000_000_000), /signature is invalid/);
});

test("action secret prefers explicit secret and derives from bearer token", () => {
  assert.equal(resolveActionSecret({ actionSecret: " explicit ", hubToken: "token" })?.toString(), "explicit");
  assert.notEqual(resolveActionSecret({ hubToken: "token" })?.toString(), "token");
  assert.equal(resolveActionSecret({}) , null);
});
