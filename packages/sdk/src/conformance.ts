import assert from "node:assert/strict";
import test from "node:test";
import {
  validateEnvelope,
  type AdapterSendRequest,
  type ChannelAdapter,
  type InboundEvent,
} from "@comms-hub/contracts";

export interface ConformanceFixture {
  readonly adapter: ChannelAdapter;
  readonly readOnly?: boolean;
  readonly sampleThreadExternalId: string;
  readonly sampleSendRequest: AdapterSendRequest;
}

export function runAdapterConformanceSuite(
  suiteName: string,
  createFixture: () => Promise<ConformanceFixture> | ConformanceFixture,
): void {
  test(`${suiteName} conformance: manifest and health contract`, async () => {
    const { adapter } = await createFixture();
    assert.ok(adapter.manifest.id.length > 0, "manifest.id must be non-empty");
    assert.ok(adapter.manifest.displayName.length > 0, "manifest.displayName must be non-empty");
    assert.ok(
      adapter.manifest.hostAffinity === "cloud" || adapter.manifest.hostAffinity === "mac",
      "hostAffinity must be cloud or mac",
    );
    const health = await adapter.health();
    assert.equal(health.channel, adapter.manifest.id);
    assert.equal(health.hostAffinity, adapter.manifest.hostAffinity);
  });

  test(`${suiteName} conformance: syncSince yields valid inbound events`, async () => {
    const { adapter } = await createFixture();
    const events: InboundEvent[] = [];
    for await (const ev of adapter.syncSince(null)) {
      events.push(ev);
    }
    assert.ok(events.length > 0, "syncSince(null) should yield at least one fixture event");
    for (const ev of events) {
      assert.equal(ev.channel, adapter.manifest.id);
      if (ev.kind === "message.upserted") {
        assert.ok(ev.thread.externalId.length > 0);
        assert.ok(ev.message.externalId.length > 0);
        assert.equal(typeof ev.message.text, "string");
      }
    }
  });

  test(`${suiteName} conformance: fetchThreadHistory returns valid msgschema/2 envelope`, async () => {
    const { adapter, sampleThreadExternalId } = await createFixture();
    const env = await adapter.fetchThreadHistory(sampleThreadExternalId, { limit: 20 });
    const problems = validateEnvelope(env);
    assert.deepEqual(problems, [], `envelope problems: ${problems.join("; ")}`);
    assert.equal(env.channel, adapter.manifest.id);
  });

  test(`${suiteName} conformance: send respects idempotency key and returns receipt`, async () => {
    const { adapter, sampleSendRequest, readOnly } = await createFixture();
    const first = await adapter.send(sampleSendRequest);
    if (readOnly) {
      assert.equal(adapter.manifest.capabilities.reply, false);
      assert.equal((await adapter.health()).allowSends, false);
      assert.equal(first.outcome, "failed_before_send");
      assert.equal((await adapter.send(sampleSendRequest)).outcome, "failed_before_send");
      return;
    }
    assert.equal(first.outcome, "sent");
    assert.ok(first.externalMessageId, "sent outcome should return externalMessageId");
    const second = await adapter.send(sampleSendRequest);
    assert.equal(second.outcome, "sent");
    assert.equal(second.externalMessageId, first.externalMessageId);
  });
}
