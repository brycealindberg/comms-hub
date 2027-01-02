import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { CallError, type Call, type CallDevice, type CallSettings, type CallState, type CallTrack,
  type NotifierKind, type Transcript } from "./contracts.ts";

const transitions: Record<CallState, CallState[]> = {
  ringing: ["active", "missed", "declined", "failed"],
  active: ["recording", "completed", "failed"],
  recording: ["transcribing", "failed"],
  transcribing: ["completed", "failed"],
  completed: [], missed: [], declined: [], failed: [],
};

const migration = `
  CREATE TABLE IF NOT EXISTS calls (
    id TEXT PRIMARY KEY, sourceId TEXT NOT NULL, externalId TEXT NOT NULL,
    direction TEXT NOT NULL, contact TEXT NOT NULL, state TEXT NOT NULL,
    createdAt INTEGER NOT NULL, endedAt INTEGER, transcript TEXT
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS calls_open ON calls(sourceId, externalId) WHERE endedAt IS NULL;
  CREATE INDEX IF NOT EXISTS calls_recent ON calls(createdAt DESC);
  CREATE TABLE IF NOT EXISTS call_tracks (
    callId TEXT NOT NULL REFERENCES calls(id), name TEXT NOT NULL,
    speaker TEXT, size INTEGER NOT NULL, PRIMARY KEY(callId, name)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS call_devices (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, token TEXT NOT NULL,
    active INTEGER NOT NULL, UNIQUE(kind, token)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS call_events (
    source TEXT NOT NULL, eventId TEXT NOT NULL, callId TEXT NOT NULL REFERENCES calls(id),
    PRIMARY KEY(source, eventId)
  ) STRICT;
`;

function decode(row: Record<string, unknown>): Call {
  return { ...row, transcript: row.transcript ? JSON.parse(String(row.transcript)) : null } as Call;
}

export class CallsStore {
  readonly db: DatabaseSync;

  constructor(db: DatabaseSync | string = ":memory:") {
    this.db = typeof db === "string" ? new DatabaseSync(db) : db;
    this.transaction(() => {
      this.db.exec("CREATE TABLE IF NOT EXISTS calls_migrations (version INTEGER PRIMARY KEY)");
      if (!this.db.prepare("SELECT 1 FROM calls_migrations WHERE version=1").get()) {
        this.db.exec(migration);
        this.db.exec("INSERT INTO calls_migrations VALUES (1)");
      }
      if (!this.db.prepare("SELECT 1 FROM calls_migrations WHERE version=2").get()) {
        this.db.exec(`
          ALTER TABLE call_tracks ADD COLUMN started_at_ms INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE calls ADD COLUMN matrixCallId TEXT;
          ALTER TABLE calls ADD COLUMN recordingStatus TEXT;
          ALTER TABLE calls ADD COLUMN recordingUpdatedAt INTEGER;
          ALTER TABLE calls ADD COLUMN recordingStage TEXT;
          UPDATE calls SET recordingStatus=CASE WHEN endedAt IS NULL THEN 'recording' ELSE 'processing' END,
            recordingUpdatedAt=coalesce(endedAt,createdAt), recordingStage='requested' WHERE state='recording';
          UPDATE calls SET recordingStatus='processing', recordingUpdatedAt=endedAt,
            recordingStage='audio_persisted' WHERE state='transcribing';
          INSERT INTO calls_migrations VALUES (2);
        `);
      }
      if (!this.db.prepare("SELECT 1 FROM calls_migrations WHERE version=3").get()) {
        this.db.exec(`
          DROP INDEX calls_open;
          CREATE UNIQUE INDEX calls_open ON calls(sourceId, externalId, coalesce(matrixCallId, ''))
            WHERE endedAt IS NULL;
          INSERT INTO calls_migrations VALUES (3);
        `);
      }
      if (!this.db.prepare("SELECT 1 FROM calls_migrations WHERE version=4").get()) {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS ignored_call_events (
            source TEXT NOT NULL, eventId TEXT NOT NULL,
            PRIMARY KEY(source, eventId)
          ) STRICT;
          INSERT INTO calls_migrations VALUES (4);
        `);
      }
      if (!this.db.prepare("SELECT 1 FROM calls_migrations WHERE version=5").get()) {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS call_settings (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            auto_record INTEGER NOT NULL,
            consent_mode TEXT NOT NULL,
            require_consent_confirmation INTEGER NOT NULL,
            retention_days INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          ) STRICT;
          INSERT INTO calls_migrations VALUES (5);
        `);
      }
    });
  }

  getSettings(defaults: CallSettings): CallSettings {
    const row = this.db.prepare("SELECT * FROM call_settings WHERE id=1").get();
    if (!row) return defaults;
    return {
      autoRecord: row.auto_record === 1,
      consentMode: row.consent_mode as CallSettings["consentMode"],
      requireConsentConfirmation: row.consent_mode !== "off" && row.require_consent_confirmation === 1,
      retentionDays: Number(row.retention_days),
    };
  }

  saveSettings(patch: Partial<CallSettings>, defaults: CallSettings): CallSettings {
    return this.transaction(() => {
      if (!patch || typeof patch !== "object" || Array.isArray(patch) ||
          Object.keys(patch).some(key => !["autoRecord", "consentMode", "requireConsentConfirmation", "retentionDays"].includes(key))) {
        throw new CallError(400, "Invalid call settings");
      }
      const settings = { ...this.getSettings(defaults), ...patch };
      const { autoRecord, consentMode, retentionDays } = settings;
      if (typeof autoRecord !== "boolean" || typeof settings.requireConsentConfirmation !== "boolean") {
        throw new CallError(400, "Recording and confirmation must be on or off");
      }
      if (!["off", "beep", "announcement"].includes(consentMode)) {
        throw new CallError(400, "Choose off, beep or announcement");
      }
      if (consentMode === "off") {
        if (patch.requireConsentConfirmation === true) {
          throw new CallError(400, "Choose a recording notice before requiring confirmation");
        }
        settings.requireConsentConfirmation = false;
      }
      if (!Number.isInteger(retentionDays) || retentionDays < 0 || retentionDays > 3650) {
        throw new CallError(400, "Choose a whole number of days from 0 to 3650");
      }
      this.db.prepare(`INSERT INTO call_settings
        (id, auto_record, consent_mode, require_consent_confirmation, retention_days, updated_at)
        VALUES (1, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET auto_record=excluded.auto_record, consent_mode=excluded.consent_mode,
          require_consent_confirmation=excluded.require_consent_confirmation,
          retention_days=excluded.retention_days, updated_at=excluded.updated_at`)
        .run(Number(autoRecord), consentMode, Number(settings.requireConsentConfirmation), retentionDays, Date.now());
      return settings;
    });
  }

  transaction<T>(work: () => T): T {
    this.db.exec("SAVEPOINT calls_write");
    try {
      const result = work();
      this.db.exec("RELEASE calls_write");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK TO calls_write; RELEASE calls_write");
      throw error;
    }
  }

  createCall(input: Pick<Call, "sourceId" | "externalId" | "contact" | "direction">, id = String(randomUUID())) {
    this.db.prepare(`INSERT INTO calls (id,sourceId,externalId,contact,direction,state,createdAt)
      VALUES (?,?,?,?,?,'ringing',?)`)
      .run(id, input.sourceId, input.externalId, input.contact, input.direction, Date.now());
    return this.requireCall(id);
  }

  listCalls(limit = 100, offset = 0): Call[] {
    return this.db.prepare("SELECT * FROM calls ORDER BY createdAt DESC, rowid DESC LIMIT ? OFFSET ?")
      .all(limit, offset).map(decode);
  }

  getCall(id: string): Call | undefined {
    const row = this.db.prepare("SELECT * FROM calls WHERE id=?").get(id);
    return row && decode(row);
  }

  requireCall(id: string) {
    const call = this.getCall(id);
    if (!call) throw new CallError(404, "Call not found");
    return call;
  }

  getCallWithTracks(id: string) {
    const call = this.getCall(id);
    if (!call) return;
    const tracks = this.db.prepare("SELECT name,speaker,size,started_at_ms AS startedAtMs FROM call_tracks WHERE callId=?").all(id);
    return { ...call, tracks: tracks.map(row => ({ ...row }) as unknown as CallTrack) };
  }

  openCalls(source: string, externalId: string) {
    return this.db.prepare("SELECT * FROM calls WHERE sourceId=? AND externalId=? AND endedAt IS NULL")
      .all(source, externalId).map(decode);
  }

  hasOpenCall(source: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM calls WHERE sourceId=? AND endedAt IS NULL").get(source));
  }

  /** A dialed call keeps its room as the contact until the other side joins. */
  unjoinedDialEndedSince(source: string, externalId: string, since: number) {
    return Boolean(this.db.prepare(`SELECT 1 FROM calls
      WHERE sourceId=? AND externalId=? AND direction='outgoing' AND contact=externalId AND endedAt >= ?`).get(source, externalId, since));
  }

  setContact(id: string, contact: string) {
    this.db.prepare("UPDATE calls SET contact=? WHERE id=?").run(contact, id);
    return this.requireCall(id);
  }

  findOpen(source: string, externalId: string) {
    const calls = this.openCalls(source, externalId);
    return calls.length === 1 ? calls[0] : undefined;
  }

  eventCall(source: string, eventId: string) {
    const row = this.db.prepare("SELECT callId FROM call_events WHERE source=? AND eventId=?")
      .get(source, eventId);
    return row && this.requireCall(String(row.callId));
  }

  recordEvent(source: string, eventId: string, callId: string): boolean {
    return this.db.prepare("INSERT INTO call_events VALUES (?,?,?) ON CONFLICT DO NOTHING")
      .run(source, eventId, callId).changes === 1;
  }

  isEventIgnored(source: string, eventId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM ignored_call_events WHERE source=? AND eventId=?")
      .get(source, eventId));
  }

  recordIgnoredEvent(source: string, eventId: string): boolean {
    return this.db.prepare("INSERT INTO ignored_call_events VALUES (?,?) ON CONFLICT DO NOTHING")
      .run(source, eventId).changes === 1;
  }

  transition(id: string, next: CallState, transcript?: Transcript): Call {
    const { state, endedAt } = this.requireCall(id);
    if (!transitions[state].includes(next)) throw new CallError(409, "Invalid call transition");
    const ended = transitions[next].length === 0 || next === "transcribing";
    const update = this.db.prepare(`UPDATE calls SET state=?, endedAt=?, transcript=coalesce(?, transcript)
      WHERE id=? AND state=?`).run(next, endedAt ?? (ended ? Date.now() : null),
        transcript ? JSON.stringify(transcript) : null, id, state);
    if (!update.changes) throw new CallError(409, "Call changed");
    return this.requireCall(id);
  }

  bindMatrixCall(id: string, callId: string) {
    this.db.prepare("UPDATE calls SET matrixCallId=? WHERE id=? AND matrixCallId IS NULL").run(callId, id);
    return this.requireCall(id);
  }

  ringingBefore(before: number) {
    return this.db.prepare("SELECT id FROM calls WHERE state='ringing' AND createdAt < ?")
      .all(before).map(row => String(row.id));
  }

  staleRecordings(startBefore: number, processBefore: number) {
    return this.db.prepare(`SELECT id FROM calls WHERE
      (recordingStatus='starting' AND recordingUpdatedAt < ?) OR
      (recordingStatus='processing' AND recordingUpdatedAt < ?)`)
      .all(startBefore, processBefore).map(row => String(row.id));
  }

  startCapture(id: string, asyncStart: boolean) {
    this.db.prepare(`UPDATE calls SET state='recording', recordingStage='requested',
      recordingStatus=?, recordingUpdatedAt=? WHERE id=? AND state='active' AND endedAt IS NULL AND recordingStatus IS NULL`)
      .run(asyncStart ? "starting" : "recording", Date.now(), id);
    return this.requireCall(id);
  }

  confirmCapture(id: string) {
    this.db.prepare(`UPDATE calls SET recordingStatus='recording', recordingUpdatedAt=?
      WHERE id=? AND recordingStatus='starting' AND endedAt IS NULL`).run(Date.now(), id);
    return this.requireCall(id);
  }

  failCapture(id: string) {
    this.db.prepare(`UPDATE calls SET state=CASE WHEN endedAt IS NULL THEN 'active' ELSE 'failed' END,
      recordingStatus='failed', recordingUpdatedAt=? WHERE id=? AND recordingStatus IN ('starting','recording','processing')`)
      .run(Date.now(), id);
    return this.requireCall(id);
  }

  finishRecording(id: string) {
    const now = Date.now();
    this.db.prepare(`UPDATE calls SET endedAt=?, recordingStatus='processing',
      state=CASE WHEN recordingStatus='processing' THEN 'transcribing' ELSE state END,
      recordingUpdatedAt=CASE WHEN recordingStatus='processing' THEN recordingUpdatedAt ELSE ? END
      WHERE id=? AND (state='recording' OR recordingStatus='processing') AND endedAt IS NULL`).run(now, now, id);
    return this.requireCall(id);
  }

  checkpoint(id: string, stage: "audio_persisted" | "transcribed" | "ingested", transcript?: Transcript) {
    const done = stage === "ingested";
    this.db.prepare(`UPDATE calls SET state=CASE WHEN endedAt IS NULL THEN 'active' ELSE ? END,
      recordingStatus=?, recordingUpdatedAt=CASE WHEN recordingStage IS ? THEN recordingUpdatedAt ELSE ? END,
      recordingStage=?, transcript=coalesce(?, transcript) WHERE id=? AND recordingStage IS NOT NULL`)
      .run(done ? "completed" : "transcribing", done ? "completed" : "processing", stage, Date.now(), stage,
        transcript ? JSON.stringify(transcript) : null, id);
    return this.requireCall(id);
  }

  saveTracks(id: string, tracks: CallTrack[]) {
    this.transaction(() => {
      const put = this.db.prepare("INSERT INTO call_tracks (callId,name,speaker,size,started_at_ms) VALUES (?,?,?,?,?)");
      for (const track of tracks) put.run(id, track.name, track.speaker, track.size, track.startedAtMs);
    });
  }

  expiredRecordings(before: number) {
    return this.db.prepare(`SELECT DISTINCT calls.id FROM calls JOIN call_tracks ON calls.id=call_tracks.callId
      WHERE calls.endedAt < ? AND calls.state IN ('completed','failed')`).all(before).map(row => String(row.id));
  }

  forgetTracks(id: string) {
    this.db.prepare("DELETE FROM call_tracks WHERE callId=?").run(id);
  }

  registerDevice(device: CallDevice) {
    this.transaction(() => {
      this.db.prepare("DELETE FROM call_devices WHERE kind=? AND token=?").run(device.kind, device.token);
      this.db.prepare(`INSERT INTO call_devices VALUES (?,?,?,1)
        ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, token=excluded.token, active=1`)
        .run(device.id, device.kind, device.token);
    });
  }

  listDevices(kind: NotifierKind): CallDevice[] {
    return this.db.prepare("SELECT id,kind,token FROM call_devices WHERE kind=? AND active=1")
      .all(kind).map(row => ({ ...row }) as unknown as CallDevice);
  }

  deactivateDevice(id: string, token?: string) {
    this.db.prepare("UPDATE call_devices SET active=0 WHERE id=? AND (? IS NULL OR token=?)")
      .run(id, token ?? null, token ?? null);
  }
}
