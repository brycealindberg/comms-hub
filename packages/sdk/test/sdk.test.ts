import assert from "node:assert/strict";
import test from "node:test";
import { normalizeEmail, normalizePhoneE164, retryWithBackoff } from "../src/index.ts";

test("SDK normalizers handle phones and email headers cleanly", () => {
  assert.equal(normalizePhoneE164("(555) 234-5678"), "+15552345678");
  assert.equal(normalizePhoneE164("+61 412 345 678"), "+61412345678");
  assert.equal(normalizeEmail("Alex <Alex@Example.com>"), "alex@example.com");
});

test("retryWithBackoff retries transient errors and resolves", async () => {
  let calls = 0;
  const result = await retryWithBackoff(
    async () => {
      calls += 1;
      if (calls < 2) throw new Error("transient");
      return "ok";
    },
    { attempts: 3, baseDelayMs: 1, maxDelayMs: 5 },
  );
  assert.equal(result, "ok");
  assert.equal(calls, 2);
});
