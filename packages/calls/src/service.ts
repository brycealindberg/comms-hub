import { randomUUID } from "node:crypto";
import { CallError, type Call, type CallContact, type CallDirectory, type CallEvent, type CallMediaEngine, type CallNotifier,
  type CallRecorder, type CallSourceAdapter, type CallTranscriber, type CompletedCall,
  type CallSelfTestResult, type CallSettings, type CallSetupCheck, type CallSetupStatus,
  type ConsentMode, type ConsentPolicy, type Recording } from "./contracts.ts";
import { persistAudio, removeAudio, storedAudio } from "./audio.ts";
import { parseRecorderUpload } from "./recorder-upload.ts";
import type { CallsStore } from "./store.ts";

const LATE_JOIN_MS = 60000;

export interface CallsOptions {
  store: CallsStore;
  directory?: CallDirectory;
  media: CallMediaEngine;
  transcriber?: CallTranscriber;
  livekitUrl?: string;
  autoRecordDefault?: boolean;
  requireNoticeConfirmation?: boolean;
  retentionDays?: number;
  diagnostics?: () => Promise<CallSetupCheck[]>;
  sources?: CallSourceAdapter[];
  notifiers?: CallNotifier[];
  recorder?: CallRecorder;
  mediaDir?: string;
  maxRecordingBytes?: number;
  consent?: ConsentPolicy;
  onCallCompleted?: (result: CompletedCall) => void | Promise<void>;
  onError?: (error: unknown) => void;
}

export async function parseNativeRecording(form: FormData, call: Call): Promise<Recording[]> {
  if (form.has("metadata") || form.has("tracks") || form.has("mix")) return parseRecorderUpload(form, call.id);
  const recordings: Recording[] = [];
  for (const name of ["remote.ogg", "local.ogg", "call.ogg"] as const) {
    const files = form.getAll(name);
    const audio = files[0];
    if (files.length !== 1 || !(audio instanceof Blob) ||
        (await audio.slice(0, 4).text()) !== "OggS") throw new CallError(400, "Expected three Ogg tracks");
    const speaker = name === "remote.ogg" ? call.contact : name === "local.ogg" ? "Local" : null;
    recordings.push({ name, speaker, audio });
  }
  return recordings;
}

function publicUrl(value?: string) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (!["ws:", "wss:", "http:", "https:"].includes(url.protocol)) return null;
  return url.origin + (url.pathname === "/" ? "" : url.pathname);
}

function recordingCheck(settings: CallSettings): CallSetupCheck {
  const base = { id: "autoRecord", label: "Automatic recording" } as const;
  if (!settings.autoRecord) return {
    ...base, status: "attention", summary: "You start each recording yourself.",
    action: "Turn on automatic recording in Settings.",
  };
  if (settings.requireConsentConfirmation && settings.consentMode !== "off") return {
    ...base, status: "attention", summary: "Recording waits for you to confirm consent.",
    action: "Confirm consent when you join each call.",
  };
  return { ...base, status: "ready", summary: "Recording is set to start when you join." };
}

function configuredChecks(options: CallsOptions): CallSetupCheck[] {
  function check(id: CallSetupCheck["id"], label: string, configured: boolean, optional = false): CallSetupCheck {
    if (configured) return { id, label, status: "ready", summary: label + " is set up." };
    if (optional) return { id, label, status: "optional", summary: "You can make calls without this." };
    return { id, label, status: "attention", summary: label + " needs setup.", action: "Finish setting up " + label.toLowerCase() + "." };
  }
  return [
    check("livekit", "Call audio", Boolean(publicUrl(options.livekitUrl))),
    check("recorder", "Call recording", Boolean(options.recorder)),
    check("whisper", "Transcription", Boolean(options.transcriber)),
    check("apns", "iPhone ringing", Boolean(options.notifiers?.some(n => n.kind === "apns-voip")), true),
    check("matrix", "Matrix calling", Boolean(options.sources?.some(s => s.kind === "matrix-rtc")), true),
  ];
}

export class CallsService {
  readonly store: CallsStore;
  readonly mediaDir?: string;
  readonly maxRecordingBytes: number;
  private readonly options: CallsOptions;
  private readonly listeners = new Set<(call: Call) => void>();
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly recordOnPickup = new Set<string>();
  /** The other side's device in the latest call of each room. */
  private readonly peerDevices = new Map<string, { callId: string; device: string }>();

  constructor(options: CallsOptions) {
    this.mediaDir = options.mediaDir;
    this.maxRecordingBytes = options.maxRecordingBytes ?? 250 * 1024 * 1024;
    if (!Number.isSafeInteger(this.maxRecordingBytes) || this.maxRecordingBytes < 1) {
      throw new Error("Invalid recording size limit");
    }
    this.options = options;
    this.store = options.store;
  }

  private defaultSettings(): CallSettings {
    const consentMode = this.options.consent?.mode ?? "off";
    return {
      autoRecord: this.options.autoRecordDefault ?? true,
      consentMode,
      requireConsentConfirmation: consentMode !== "off" && this.options.requireNoticeConfirmation === true,
      retentionDays: this.options.retentionDays ?? 0,
    };
  }

  getSettings(): CallSettings {
    return this.store.getSettings(this.defaultSettings());
  }

  updateSettings(patch: Partial<CallSettings>): CallSettings {
    const settings = this.store.saveSettings(patch, this.defaultSettings());
    for (const id of this.store.ringingBefore(Number.MAX_SAFE_INTEGER)) {
      const call = this.store.getCall(id);
      if (call && call.state === "ringing" && call.endedAt === null) this.publish(call);
    }
    return settings;
  }

  async getSetupStatus(): Promise<CallSetupStatus> {
    const checks = this.options.diagnostics ? await this.options.diagnostics() : configuredChecks(this.options);
    const settings = this.getSettings();
    const results = checks.some(check => check.id === "autoRecord") ? checks : [...checks, recordingCheck(settings)];
    const ready = !results.some(check => check.id !== "apns" && check.id !== "matrix" &&
      (check.status === "attention" || check.status === "error"));
    return { ready, livekitPublicUrl: publicUrl(this.options.livekitUrl), checks: results, settings };
  }

  async runSelfTest(): Promise<CallSelfTestResult> {
    const { ready, checks } = await this.getSetupStatus();
    return {
      ok: ready, testedAt: Date.now(), checks,
      summary: ready ? "Calling, recording and transcription are ready." : "Check the highlighted items before your next call.",
    };
  }

  subscribe(listener: (call: Call) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish(call: Call) {
    call = this.withConfirmation(call);
    for (const listener of this.listeners) {
      try { listener(call); } catch (error) { this.options.onError?.(error); }
    }
    return call;
  }

  private async notify(call: Call, method: "notifyIncomingCall" | "notifyCallEnded") {
    await Promise.all((this.options.notifiers ?? []).map(async notifier => {
      try { await notifier[method](call); } catch (error) { this.options.onError?.(error); }
    }));
  }

  private async serialize<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.pending.get(id) ?? Promise.resolve();
    const current = previous.then(work, work);
    this.pending.set(id, current);
    try {
      return await current;
    } finally {
      if (this.pending.get(id) === current) this.pending.delete(id);
    }
  }

  private source(id: string) {
    return this.options.sources?.find(source => source.id === id);
  }

  async handleMatrixEvent(input: unknown) {
    const event = this.source("matrix-rtc")?.normalize(input);
    if (!event) return;
    if (event.type === "answer") return this.noteJoin(event);
    return this.handleEvent(event);
  }

  /** Remembers whose device joined an incoming call, so its late hang-up can't end the next call in the room. */
  private noteJoin({ sourceId, externalId, contact, device }: CallEvent): undefined {
    const call = this.store.findOpen(sourceId, externalId);
    if (device && call?.direction === "incoming" && call.contact === contact) {
      this.peerDevices.set(externalId, { callId: call.id, device });
    }
  }

  listContacts(query: string, limit: number): CallContact[] {
    return this.options.directory?.list(query, limit) ?? [];
  }

  /** Finds the call that a Matrix user wants audio for, or starts an incoming one. */
  async admitMatrixParticipant(externalId: string, user: string, device?: string) {
    const sourceId = "matrix-rtc";
    // The bridge can still be joining a call that we already hung up. That isn't a new incoming call.
    if (!this.store.openCalls(sourceId, externalId).length && this.dialJustEnded(sourceId, externalId, device)) return;
    const admitted = await this.handleEvent({ type: "ring", sourceId, externalId, eventId: randomUUID(), contact: user });
    if (!admitted || (this.awaitsPeer(admitted) && await this.source(sourceId)?.isSelf?.(user))) return admitted;
    // A hang-up can be under way. Joining now would leave the other phone in a call that we left.
    return this.serialize(admitted.id, async () => {
      const call = this.store.requireCall(admitted.id);
      if (call.endedAt !== null) return;
      const joined = this.awaitsPeer(call);
      if (joined && this.justEnded(externalId, device)) return;
      if (device && (joined || call.contact === user)) this.peerDevices.set(externalId, { callId: call.id, device });
      return joined ? this.publish(this.store.setContact(call.id, user)) : this.withConfirmation(call);
    });
  }

  private dialJustEnded(sourceId: string, externalId: string, device?: string) {
    const since = Date.now() - LATE_JOIN_MS;
    if (this.store.unjoinedDialEndedSince(sourceId, externalId, since)) return true;
    return this.justEnded(externalId, device)?.direction === "outgoing";
  }

  /** The call that this device was in, if it ended a moment ago. */
  private justEnded(externalId: string, device?: string) {
    const known = this.peerDevices.get(externalId);
    const last = known && known.device === device ? this.store.getCall(known.callId) : undefined;
    return last && last.endedAt !== null && last.endedAt >= Date.now() - LATE_JOIN_MS ? last : undefined;
  }

  private awaitsPeer(call: Call) {
    return call.direction === "outgoing" && call.contact === call.externalId;
  }

  /** Whether an event comes from the other side of this call, not from us or from an earlier call in the room. */
  private async isFromPeer(call: Call, { device, contact }: CallEvent) {
    const known = this.peerDevices.get(call.externalId);
    if (device && known && (known.callId === call.id) !== (known.device === device)) return false;
    if (!this.awaitsPeer(call)) return call.contact === contact;
    return Boolean(device) && !await this.source(call.sourceId)?.isSelf?.(contact);
  }

  async handleEvent(event: CallEvent): Promise<Call | undefined> {
    const { sourceId, eventId, externalId, contact, type } = event;
    const source = "source:" + sourceId;
    const seen = this.store.eventCall(source, eventId);
    if (seen) return this.withConfirmation(seen);
    if (this.store.isEventIgnored(source, eventId)) return;
    const open = this.store.openCalls(sourceId, externalId);
    if (!event.matrixCallId && open.length > 1) {
      this.store.recordIgnoredEvent(source, eventId);
      return;
    }
    const existing = event.matrixCallId
      ? open.find(call => call.matrixCallId === event.matrixCallId)
        ?? (type === "ring" ? open.find(call => !call.matrixCallId) : undefined)
      : open[0];
    if (type === "ring") {
      const call = this.store.transaction(() => {
        const call = existing ?? this.store.createCall({ sourceId, externalId, contact, direction: "incoming" });
        this.store.recordEvent(source, eventId, call.id);
        if (!call.matrixCallId && event.matrixCallId) {
          return this.store.bindMatrixCall(call.id, event.matrixCallId);
        }
        return call;
      });
      if (existing) return this.withConfirmation(call);
      const incoming = this.publish(call);
      await this.notify(incoming, "notifyIncomingCall");
      return incoming;
    }
    const stale = existing?.direction === "outgoing" && event.at !== undefined && event.at < existing.createdAt;
    if (!existing || stale) {
      if (!event.matrixCallId) this.store.recordIgnoredEvent(source, eventId);
      return;
    }
    return this.serialize(existing.id, async () => {
      let call = this.store.requireCall(existing.id);
      if (this.store.eventCall(source, eventId) || this.store.isEventIgnored(source, eventId)) {
        return this.withConfirmation(call);
      }
      if (call.endedAt !== null) {
        this.store.recordIgnoredEvent(source, eventId);
        return this.withConfirmation(call);
      }
      if (sourceId === "matrix-rtc" && !event.matrixCallId && this.store.findOpen(sourceId, externalId)?.id !== call.id) {
        this.store.recordIgnoredEvent(source, eventId);
        return;
      }
      if (sourceId === "matrix-rtc" && type !== "fail" && !await this.isFromPeer(call, event)) {
        if (!event.matrixCallId) this.store.recordIgnoredEvent(source, eventId);
        return;
      }
      // The other side can answer or hang up before the bridge has asked us for the call's audio.
      if (sourceId === "matrix-rtc" && type !== "fail") {
        if (this.awaitsPeer(call)) call = this.store.setContact(call.id, contact);
        if (event.device) this.peerDevices.set(externalId, { callId: call.id, device: event.device });
      }
      if (type === "answer") {
        const updated = this.store.transaction(() => {
          this.store.recordEvent(source, eventId, call.id);
          return call.state === "ringing" ? this.store.transition(call.id, "active") : call;
        });
        return this.publish(updated);
      }
      if (type === "pickup") {
        const answered = call.direction === "outgoing" && call.state === "ringing";
        const updated = this.store.transaction(() => {
          this.store.recordEvent(source, eventId, call.id);
          return answered ? this.store.transition(call.id, "active") : call;
        });
        if (!answered) return this.withConfirmation(updated);
        return (await this.autoRecord(this.publish(updated), this.recordOnPickup.delete(call.id))).call;
      }
      return this.finish(call, type, false, { source, eventId });
    });
  }

  async dial(sourceId: string, contact: string) {
    const source = this.source(sourceId);
    if (!source?.dial) throw new CallError(400, "Source cannot dial");
    const id = randomUUID();
    const target = source.dialTarget?.(contact);
    if (target !== undefined) {
      if (this.options.directory && !this.options.directory.find(sourceId, target)?.callable) {
        throw new CallError(400, "Choose one person to call");
      }
      if (this.store.hasOpenCall(sourceId)) throw new CallError(409, "Another call is in progress");
      const call = this.store.createCall({ sourceId, externalId: target, contact: target, direction: "outgoing" }, id);
      return this.serialize(id, async () => {
        let opened = false;
        try {
          await this.options.media.createRoom(id);
          opened = true;
          await source.dial!(contact, id);
        } catch (error) {
          this.options.onError?.(error);
          await this.finish(call, "fail", false, undefined, !opened);
          throw error instanceof CallError ? error : new CallError(502, "Could not start the call");
        }
        return this.publish(this.store.requireCall(id));
      });
    }
    await this.options.media.createRoom(id);
    try {
      const externalId = await source.dial(contact, id);
      return this.publish(this.store.createCall({ sourceId, externalId, contact, direction: "outgoing" }, id));
    } catch (error) {
      await this.options.media.endRoom(id);
      throw error;
    }
  }

  private notice(call: Call, settings?: CallSettings) {
    const { consent } = this.options;
    return consent?.overrides && Object.hasOwn(consent.overrides, call.contact)
      ? consent.overrides[call.contact]! : (settings ?? this.getSettings()).consentMode;
  }

  private requiresConfirmation(call: Call, settings = this.getSettings()): boolean {
    if (this.notice(call, settings) === "off") return false;
    return settings.consentMode === "off"
      ? this.options.requireNoticeConfirmation === true : settings.requireConsentConfirmation;
  }

  withConfirmation<T extends Call>(call: T, settings = this.getSettings()) {
    const contactName = this.options.directory?.find(call.sourceId, call.externalId)?.name;
    return {
      ...call,
      ...(contactName && { contactName }),
      autoRecord: Boolean(this.options.recorder && settings.autoRecord),
      requireConsentConfirmation: this.requiresConfirmation(call, settings),
    };
  }

  private async startRecording(call: Call, notice: ConsentMode) {
    try {
      await this.options.recorder?.startRecording(call, notice);
    } catch (error) {
      this.options.onError?.(error);
      throw new CallError(502, "Recorder unavailable");
    }
    return this.publish(this.store.startCapture(call.id, this.options.recorder?.reportsStatus === true));
  }

  private async autoRecord(call: Call, requested: boolean) {
    const settings = this.getSettings();
    const automatic = Boolean(this.options.recorder && settings.autoRecord);
    if (call.state !== "active" || call.recordingStatus || !(requested || automatic) ||
        this.requiresConfirmation(call, settings)) return { call, recordingFailed: false };
    try {
      return { call: await this.startRecording(call, this.notice(call, settings)), recordingFailed: false };
    } catch (error) {
      if (!(error instanceof CallError) || error.status !== 502) throw error;
      return { call, recordingFailed: true };
    }
  }

  recordingStatus(id: string, status: "recording" | "failed") {
    return this.serialize(id, async () => {
      const call = this.store.requireCall(id);
      if (!call.recordingStage) throw new CallError(409, "Recording not requested");
      if (call.state !== "recording") return this.withConfirmation(call);
      if (status === "failed") return this.publish(this.store.failCapture(id));
      return call.recordingStatus === "starting" ? this.publish(this.store.confirmCapture(id)) : this.withConfirmation(call);
    });
  }

  async expireRinging(before: number) {
    for (const id of this.store.ringingBefore(before)) {
      await this.serialize(id, async () => {
        const call = this.store.requireCall(id);
        if (call.state !== "ringing") return;
        try { await this.finish(call, "hangup", call.direction === "outgoing"); }
        catch (error) { this.options.onError?.(error); }
      });
    }
  }

  async reconcileStaleRecordings(startBefore: number, processBefore = startBefore) {
    for (const id of this.store.staleRecordings(startBefore, processBefore)) {
      await this.serialize(id, async () => {
        const call = this.store.requireCall(id);
        const updated = call.recordingUpdatedAt ?? call.createdAt;
        if (call.recordingStatus === "starting" && updated < startBefore) {
          try { await this.options.recorder?.stopRecording(call); }
          catch (error) { this.options.onError?.(error); }
        } else if (call.recordingStatus !== "processing" || updated >= processBefore) return;
        this.publish(this.store.failCapture(id));
      });
    }
  }

  confirmConsent(id: string, notice: unknown, confirmed = true) {
    return this.serialize(id, async () => {
      const call = this.store.requireCall(id);
      if (!this.options.recorder || call.recordingStatus || call.state !== "active" || call.endedAt !== null) {
        throw new CallError(409, "Recording unavailable");
      }
      const settings = this.getSettings();
      const mode = this.notice(call, settings);
      const needsConfirm = this.requiresConfirmation(call, settings);
      const policy = { requiredNotice: mode, requireConsentConfirmation: needsConfirm };
      if (!confirmed && needsConfirm) throw new CallError(400, "Confirm consent before recording", policy);
      if (notice !== mode) throw new CallError(400, "Confirm the required notice", policy);
      return this.startRecording(call, mode);
    });
  }

  join(id: string, identity: string, record = false) {
    return this.serialize(id, async () => {
      let call = this.store.requireCall(id);
      if (call.endedAt !== null) throw new CallError(409, "Call has ended");
      const { media, recorder, livekitUrl } = this.options;
      if (record && !recorder) {
        const settings = this.getSettings();
        if (this.requiresConfirmation(call, settings)) throw new CallError(409, "Recorder unavailable");
        if (this.notice(call, settings) !== "off") throw new CallError(409, "Recording notice unavailable");
      }
      if (call.direction === "incoming") {
        await media.createRoom(id);
        if (call.state === "ringing") await this.source(call.sourceId)?.answer?.(call.externalId, id);
      }
      const token = await media.mintParticipantToken({ identity, room: id });
      const waiting = call.direction === "outgoing" && this.source(call.sourceId)?.reportsPickup;
      if (call.state === "ringing" && !waiting) call = this.publish(this.store.transition(id, "active"));
      if (call.state === "ringing" && record) this.recordOnPickup.add(id);
      const settings = this.getSettings();
      const mode = this.notice(call, settings);
      const effectiveRequireConfirmation = this.requiresConfirmation(call, settings);
      const started = await this.autoRecord(call, record);
      call = started.call;
      const { recordingFailed } = started;
      return { call: { ...call, requireConsentConfirmation: effectiveRequireConfirmation },
        room: id, roomName: id, identity, livekitUrl, token, consent: mode,
        canRecord: Boolean(recorder), recordingFailed, requireConsentConfirmation: effectiveRequireConfirmation };
    });
  }

  decline(id: string) {
    return this.serialize(id, async () => {
      const call = this.store.requireCall(id);
      if (call.state !== "ringing") throw new CallError(409, "Call is not ringing");
      return this.finish(call, "decline", true);
    });
  }

  hangup(id: string) {
    return this.serialize(id, () => this.finish(this.store.requireCall(id), "hangup", true));
  }

  private async attempt(step: () => unknown, tries = 1) {
    for (let left = tries; left > 0; left--) {
      try { return await step(); } catch (error) { this.options.onError?.(error); }
    }
  }

  private async finish(call: Call, reason: "decline" | "hangup" | "fail", local: boolean,
    event?: { source: string; eventId: string }, roomClosed = false) {
    if (call.endedAt !== null) return this.withConfirmation(call);
    const { id, state } = call;
    const adapter = this.source(call.sourceId);
    this.recordOnPickup.delete(id);
    // Close the call even when a step fails. A call that stays open blocks the next one.
    if (local && reason === "decline" && adapter?.decline) {
      await this.attempt(() => adapter.decline!(call.externalId, call.matrixCallId), 2);
    } else if (local || call.direction === "outgoing" || state !== "ringing") {
      // Leave our side after a remote hang-up too. Otherwise the next call can't start.
      await this.attempt(() => adapter?.hangup?.(call.externalId), 2);
    }
    if (state === "recording") await this.attempt(() => this.options.recorder?.stopRecording(call));
    if (!roomClosed && (state !== "ringing" || call.direction === "outgoing")) {
      await this.attempt(() => this.options.media.endRoom(id));
    }
    const ended = this.publish(this.store.transaction(() => {
      if (event) this.store.recordEvent(event.source, event.eventId, id);
      if (reason === "fail" || call.recordingStatus === "failed") return this.store.transition(id, "failed");
      if (state === "ringing") return this.store.transition(id, reason === "decline" ? "declined" : "missed");
      if (state === "recording" || call.recordingStatus === "processing") return this.store.finishRecording(id);
      return this.store.transition(id, "completed");
    }));
    await this.notify(ended, "notifyCallEnded");
    if (ended.state === "completed" && ended.recordingStage !== "ingested") {
      await this.options.onCallCompleted?.({ call: ended, recordings: [] });
    }
    return ended;
  }

  async livekitWebhook(body: Uint8Array, authorization: string) {
    const event = this.options.media.verifyWebhook(body, authorization);
    const id = event.room?.name;
    if (!id || !this.store.getCall(id)) return;
    await this.serialize(id, async () => {
      if (this.store.eventCall("livekit", event.id)) return;
      const call = this.store.requireCall(id);
      if (event.event === "room_finished" && call.endedAt === null) {
        await this.finish(call, "hangup", false, { source: "livekit", eventId: event.id }, true);
      } else {
        this.store.recordEvent("livekit", event.id, id);
      }
    });
  }

  async expireAudio(before: number) {
    const root = this.mediaDir;
    if (!root) return;
    for (const id of this.store.expiredRecordings(before)) {
      await this.serialize(id, async () => {
        const tracks = this.store.getCallWithTracks(id)?.tracks ?? [];
        await removeAudio(root, id, tracks.map(track => track.name));
        this.store.forgetTracks(id);
      });
    }
  }

  ingest(id: string, form: FormData) {
    return this.processRecording(id, form, false);
  }

  deliverRecording(id: string, form: FormData) {
    return this.processRecording(id, form, true);
  }

  private processRecording(id: string, form: FormData, retryable: boolean) {
    return this.serialize(id, async () => {
      let call = this.store.requireCall(id);
      if (retryable && this.store.eventCall("recording-complete", id)) return this.withConfirmation(call);
      const { recorder, transcriber, onCallCompleted } = this.options;
      const stage = call.recordingStage;
      const resume = retryable && stage && stage !== "ingested";
      if (call.state !== "recording" && !resume) throw new CallError(409, "Recording not expected");
      const persisted = resume && (stage === "audio_persisted" || stage === "transcribed");
      const recordings = persisted && this.mediaDir
        ? await storedAudio(this.mediaDir, id, this.store.getCallWithTracks(id)!.tracks)
        : recorder ? await recorder.parseRecordingIngest(form, call) : await parseNativeRecording(form, call);
      if (recordings.reduce((bytes, track) => bytes + track.audio.size, 0) > this.maxRecordingBytes) {
        throw new CallError(413, "Recording too large");
      }
      if (!persisted && this.mediaDir) await persistAudio(this.mediaDir, id, recordings);
      if (!persisted) {
        call = this.store.transaction(() => {
          this.store.saveTracks(id, recordings.map(({ name, speaker, audio, startedAtMs = 0 }) =>
            ({ name, speaker, size: audio.size, startedAtMs })));
          return this.store.checkpoint(id, "audio_persisted");
        });
        this.publish(call);
      }
      try {
        if (stage !== "transcribed") {
          const transcript = transcriber ? await transcribe(transcriber, recordings) : undefined;
          call = this.store.checkpoint(id, "transcribed", transcript);
        }
        await onCallCompleted?.({ call: { ...this.withConfirmation(call), state: call.endedAt === null ? "active" : "completed",
          recordingStatus: "completed" }, recordings });
      } catch (error) {
        if (!retryable) this.publish(this.store.failCapture(id));
        throw error;
      }
      return this.publish(this.store.transaction(() => {
        if (retryable) this.store.recordEvent("recording-complete", id, id);
        return this.store.checkpoint(id, "ingested");
      }));
    });
  }
}

async function transcribe(transcriber: CallTranscriber, recordings: Recording[]) {
  const speakers = await Promise.all(recordings.filter(track => track.name !== "call.ogg")
    .map(async track => {
      const result = await transcriber.transcribeTrack(track);
      const offset = (track.startedAtMs ?? 0) / 1000;
      return { ...result, segments: result.segments.map(segment => ({
        ...segment, start: segment.start + offset, end: segment.end + offset,
      })) };
    }));
  return transcriber.mergeSpeakerTranscripts(speakers);
}
