import test from "node:test";
import assert from "node:assert/strict";
import { EventBroker } from "../src/events/broker.ts";

test("hello identifies broker lifetime and first retained event", () => {
  const broker = new EventBroker(2);
  const hello = (source = broker) => {
    const event = source.createHelloEvent("1");
    assert.ok(event.kind === "hello");
    return event;
  };
  const first = hello();
  assert.match(first.generationId!, /^[0-9a-f-]{36}$/);
  assert.equal(first.replayFloor, 1);
  for (let i = 0; i < 3; i++) broker.publish({ kind: "heartbeat" });
  assert.equal(hello().generationId, first.generationId);
  assert.equal(hello().replayFloor, 2);
  assert.notEqual(hello(new EventBroker()).generationId, first.generationId);
});
