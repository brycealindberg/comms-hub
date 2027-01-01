import { randomUUID } from "node:crypto";
import type { CommsHubEvent } from "@comms-hub/contracts";

export type PublishableHubEvent =
  | Omit<Extract<CommsHubEvent, { kind: "hello" }>, "seq" | "ts">
  | Omit<Extract<CommsHubEvent, { kind: "heartbeat" }>, "seq" | "ts">
  | Omit<Extract<CommsHubEvent, { kind: "message.created" }>, "seq" | "ts">
  | Omit<Extract<CommsHubEvent, { kind: "message.updated" }>, "seq" | "ts">
  | Omit<Extract<CommsHubEvent, { kind: "thread.updated" }>, "seq" | "ts">
  | Omit<Extract<CommsHubEvent, { kind: "decision.updated" }>, "seq" | "ts">
  | Omit<Extract<CommsHubEvent, { kind: "outbox.updated" }>, "seq" | "ts">
  | Omit<Extract<CommsHubEvent, { kind: "draft.prepared" }>, "seq" | "ts">
  | Omit<Extract<CommsHubEvent, { kind: "channel.health" }>, "seq" | "ts">;

export type EventListener = (event: CommsHubEvent) => void;

export interface EventSubscription {
  readonly replay: readonly CommsHubEvent[];
  readonly unsubscribe: () => void;
}

export function formatSseFrame(event: CommsHubEvent): string {
  return `id: ${event.seq}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`;
}

export class EventBroker {
  private readonly maxBufferSize: number;
  private readonly buffer: CommsHubEvent[] = [];
  private readonly listeners = new Set<EventListener>();
  private readonly generationId = randomUUID();
  private seq = 0;

  constructor(maxBufferSize: number = 1000) {
    this.maxBufferSize = Math.max(1, maxBufferSize);
  }

  get currentSeq(): number {
    return this.seq;
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }

  publish(payload: PublishableHubEvent): CommsHubEvent {
    this.seq += 1;
    const event = {
      ...payload,
      seq: this.seq,
      ts: Date.now(),
    } as CommsHubEvent;

    this.buffer.push(event);
    if (this.buffer.length > this.maxBufferSize) {
      this.buffer.splice(0, this.buffer.length - this.maxBufferSize);
    }

    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
      continue;
    }
    }
    return event;
  }

  createHelloEvent(version: string): CommsHubEvent {
    return {
      seq: this.seq,
      ts: Date.now(),
      kind: "hello",
      version,
      generationId: this.generationId,
      replayFloor: this.buffer[0]?.seq ?? this.seq + 1,
    };
  }

  createHeartbeatEvent(): CommsHubEvent {
    return {
      seq: this.seq,
      ts: Date.now(),
      kind: "heartbeat",
    };
  }

  replaySince(since?: number): CommsHubEvent[] {
    if (since === undefined || !Number.isFinite(since)) {
      return [];
    }
    return this.buffer.filter((ev) => ev.seq > since);
  }

  subscribe(since: number | undefined, listener: EventListener): EventSubscription {
    const replay = this.replaySince(since);
    this.listeners.add(listener);
    let active = true;
    return {
      replay,
      unsubscribe: () => {
        if (active) {
          active = false;
          this.listeners.delete(listener);
        }
      },
    };
  }

  clearSubscribers(): void {
    this.listeners.clear();
  }
}
