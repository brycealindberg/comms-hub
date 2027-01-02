export type CallScope = "calls:read" | "calls:join" | "calls:dial" | "calls:devices" | "calls:ingest";
export type ConsentMode = "off" | "beep" | "announcement";
export interface ConsentPolicy {
  mode: ConsentMode;
  overrides?: Readonly<Record<string, ConsentMode>>;
}

export interface CallSettings {
  autoRecord: boolean;
  consentMode: ConsentMode;
  requireConsentConfirmation: boolean;
  retentionDays: number;
}

export interface CallSetupCheck {
  id: "livekit" | "recorder" | "whisper" | "apns" | "matrix" | "autoRecord";
  label: string;
  status: "ready" | "attention" | "optional" | "error";
  summary: string;
  action?: string;
}

export interface CallSetupStatus {
  ready: boolean;
  livekitPublicUrl: string | null;
  checks: CallSetupCheck[];
  settings: CallSettings;
}

export interface CallSelfTestResult {
  ok: boolean;
  testedAt: number;
  summary: string;
  checks: CallSetupCheck[];
}

export type CallState = "ringing" | "active" | "recording" | "transcribing"
  | "completed" | "missed" | "declined" | "failed";
export interface Call {
  id: string;
  sourceId: string;
  externalId: string;
  direction: "incoming" | "outgoing";
  contact: string;
  contactName?: string;
  matrixCallId?: string | null;
  state: CallState;
  autoRecord?: boolean;
  requireConsentConfirmation?: boolean;
  recordingStatus?: "starting" | "recording" | "processing" | "failed" | "completed" | null;
  recordingUpdatedAt?: number | null;
  recordingStage?: "requested" | "audio_persisted" | "transcribed" | "ingested" | null;
  createdAt: number;
  endedAt: number | null;
  transcript: Transcript | null;
  audioUrl?: string;
}
export interface CallEvent {
  matrixCallId?: string;
  eventId: string;
  sourceId: string;
  externalId: string;
  contact: string;
  /** `pickup` means the other person answered. `answer` only means someone joined the room. */
  type: "ring" | "answer" | "pickup" | "hangup" | "decline" | "fail";
  /** When the source says it happened. */
  at?: number;
  /** The other side's device. A bridge uses a new one for each call, so it tells an old call's events apart. */
  device?: string;
}
export interface CallContact {
  id: string;
  name: string;
  sourceId: string;
  lastMessageAt: number;
}
export interface CallDirectory {
  list(query: string, limit: number): CallContact[];
  find(sourceId: string, externalId: string): { name: string; callable: boolean } | undefined;
}
export interface CallSourceAdapter {
  readonly id: string;
  readonly kind: "matrix-rtc" | "livekit-sip" | "webrtc-room" | "webhook" | "plugin";
  /** A dialed call stays ringing until this source reports a `pickup`. */
  readonly reportsPickup?: boolean;
  normalize(input: unknown): CallEvent | null;
  /** The external ID a dialed call will have, so that the call exists before the source starts it. */
  dialTarget?(contact: string): string;
  isSelf?(contact: string): Promise<boolean>;
  dial?(contact: string, room: string): Promise<string>;
  answer?(externalId: string, room: string): Promise<void>;
  decline?(externalId: string, matrixCallId?: string | null): Promise<void>;
  hangup?(externalId: string): Promise<void>;
}

export interface ParticipantGrant {
  room: string;
  identity: string;
  canPublish?: boolean;
  canSubscribe?: boolean;
  canPublishData?: boolean;
  hidden?: boolean;
  recorder?: boolean;
}
export interface MediaEvent {
  id: string;
  event: string;
  room?: { name: string };
}
export interface CallMediaEngine {
  createRoom(room: string): Promise<void>;
  mintParticipantToken(grant: ParticipantGrant): string | Promise<string>;
  endRoom(room: string): Promise<void>;
  verifyWebhook(body: Uint8Array, authorization: string): MediaEvent;
}

export type TrackName = "remote.ogg" | "local.ogg" | "call.ogg" | `track-${number}.ogg`;
export interface CallTrack {
  audioUrl?: string;
  name: TrackName;
  speaker: string | null;
  size: number;
  startedAtMs: number;
}
export interface Recording {
  name: TrackName;
  speaker: string | null;
  audio: Blob;
  startedAtMs?: number;
}
export interface CallRecorder {
  readonly reportsStatus?: boolean;
  startRecording(call: Call, consent: ConsentMode): Promise<void>;
  stopRecording(call: Call): Promise<void>;
  parseRecordingIngest(form: FormData, call: Call): Promise<Recording[]>;
}
export interface Segment {
  start: number;
  end: number;
  text: string;
}
export interface SpeakerTranscript {
  speaker: string;
  segments: Segment[];
}
export interface Transcript {
  text: string;
  turns: (Segment & { speaker: string })[];
}
export interface CallTranscriber {
  transcribeTrack(track: Recording): Promise<SpeakerTranscript>;
  mergeSpeakerTranscripts(tracks: SpeakerTranscript[]): Transcript;
}

export type NotifierKind = "sse-web" | "apns-voip" | "webhook" | "ntfy";
export interface CallDevice {
  id: string;
  kind: NotifierKind;
  token: string;
}
export interface CallNotifier {
  readonly kind: NotifierKind;
  notifyIncomingCall(call: Call): Promise<void>;
  notifyCallEnded(call: Call): Promise<void>;
}
export interface CompletedCall {
  call: Call;
  recordings: Recording[];
}
export class CallError extends Error {
  readonly status: number;
  readonly requiredNotice?: ConsentMode;
  readonly requireConsentConfirmation?: boolean;
  constructor(status: number, message: string, policy?: { requiredNotice: ConsentMode; requireConsentConfirmation: boolean }) {
    super(message);
    this.status = status;
    this.requiredNotice = policy?.requiredNotice;
    this.requireConsentConfirmation = policy?.requireConsentConfirmation;
  }
}
