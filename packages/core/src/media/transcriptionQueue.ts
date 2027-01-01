import type { ChannelAdapter, CommsMessage } from "@comms-hub/contracts";
import type { SttProvider } from "@comms-hub/voice";
import type { EventBroker } from "../events/broker.ts";
import type { SqliteStore, TranscriptionJob } from "../store/sqliteStore.ts";
import type { MediaStore } from "./store.ts";

interface QueueOptions {
  store: SqliteStore;
  media: MediaStore;
  broker: EventBroker;
  stt: SttProvider;
  adapter: (channel: string) => ChannelAdapter | undefined;
  maxAttachmentBytes: number;
  transcriptionConcurrency?: number;
  transcriptionBackoffMs?: number;
}

/** One Hub owns the database. Jobs remain on disk until their message and search index are updated. */
export class TranscriptionQueue {
  private readonly options: QueueOptions;
  private readonly concurrency: number;
  private readonly active = new Map<string, Promise<void>>();
  private timer?: ReturnType<typeof setTimeout>;
  private scheduled = false;
  private closing = false;
  private blockedUntil = 0;

  constructor(options: QueueOptions) {
    this.options = options;
    this.concurrency = options.transcriptionConcurrency ?? 2;
  }

  enqueue(message: CommsMessage) {
    if (message.isFromMe || message.deleted) return;
    for (const att of message.attachments) {
      if (!att.mime?.startsWith("audio/") || att.transcript || att.transcriptStatus !== "pending") continue;
      this.options.store.enqueueTranscription(message.id, att.id);
      this.wake();
    }
  }

  wake() {
    if (this.closing || this.scheduled || this.active.size >= this.concurrency) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (this.closing) return;
      try {
        this.pump();
      } catch (error) {
        this.persistenceError(error);
      }
    });
  }

  private persistenceError(error: unknown) {
    console.error("comms-hub: transcription storage failed, retaining unfinished jobs", error);
    this.blockedUntil = Date.now() + 5000;
    this.wake();
  }

  private pump() {
    clearTimeout(this.timer);
    if (this.blockedUntil > Date.now()) {
      if (!this.closing) this.timer = setTimeout(() => this.wake(), this.blockedUntil - Date.now());
      return;
    }
    const jobs = this.options.store.transcriptionJobs(this.concurrency);
    for (const job of jobs) {
      if (this.active.has(job.attachmentId)) continue;
      const delay = job.availableAt - Date.now();
      if (delay > 0) {
        if (!this.closing) this.timer = setTimeout(() => this.wake(), delay);
        break;
      }
      const work = this.run(job).catch(error => this.persistenceError(error)).finally(() => {
        this.active.delete(job.attachmentId);
        this.wake();
      });
      this.active.set(job.attachmentId, work);
      if (this.active.size >= this.concurrency) break;
    }
  }

  private async run(job: TranscriptionJob) {
    const { store, media, adapter, stt, broker, maxAttachmentBytes } = this.options;
    const { messageId, attachmentId } = job;
    const message = store.getMessageById(messageId);
    const att = message?.attachments.find(a => a.id === attachmentId);
    const thread = message && store.getThread(message.threadId);
    if (!thread || !message || message.deleted || message.isFromMe || !att?.mime?.startsWith("audio/") ||
        att.transcript || store.getAttachment(attachmentId)?.messageId !== messageId) {
      store.removeTranscription(job);
      return;
    }
    let text: string | null = null;
    try {
      const audio = await media.readAttachment(attachmentId) ??
        await adapter(message.channel)?.downloadAttachment?.(att, thread.accountId, {
          externalThreadId: thread.externalId, externalMessageId: message.externalId, ts: message.ts, maxBytes: maxAttachmentBytes,
        });
      if (audio?.mime.startsWith("audio/") && audio.bytes.length && audio.bytes.length <= maxAttachmentBytes) {
        const result = await stt.transcribe(audio.bytes, { name: audio.name, mimeType: audio.mime });
        text = result.text.trim() || null;
      }
    } catch {
      if (job.attempts < 2) {
        const delay = Math.min(60_000, (this.options.transcriptionBackoffMs ?? 1000) * 2 ** job.attempts);
        store.retryTranscription(job, Date.now() + delay);
        return;
      }
    }
    const updated = store.inTransaction(() => {
      store.removeTranscription(job);
      const current = store.getMessageById(messageId);
      if (current?.isFromMe || !current?.attachments.some(a => a.id === attachmentId && !a.transcript)) return;
      return store.setMessageTranscript(messageId, attachmentId, text);
    });
    if (updated) broker.publish({ kind: "message.updated", threadId: message.threadId, message: updated });
  }

  /** Drain ready work. A delayed retry stays in SQLite until the next startup. */
  async close() {
    this.closing = true;
    clearTimeout(this.timer);
    for (;;) {
      if (this.active.size < this.concurrency) this.pump();
      if (!this.active.size) break;
      await Promise.race(this.active.values());
    }
  }
}
