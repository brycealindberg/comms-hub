export type CallState =
  | "ringing"
  | "active"
  | "recording"
  | "transcribing"
  | "completed"
  | "missed"
  | "declined"
  | "failed";

export interface SpeakerTurn {
  /** Offsets in seconds from the start of the recording. */
  start: number;
  end: number;
  speaker: string;
  text: string;
}

export interface CallTrack {
  id?: string;
  name: "call.ogg" | "remote.ogg" | "local.ogg" | `track-${number}.ogg`;
  speaker: string | null;
  size: number;
  startedAtMs?: number;
}

export interface CallRecord {
  id: string;
  sourceId: string;
  externalId: string;
  direction: "incoming" | "outgoing";
  contact: string;
  state: CallState;
  autoRecord?: boolean;
  requireConsentConfirmation?: boolean;
  recordingStatus?: "starting" | "recording" | "processing" | "failed" | "completed" | null;
  createdAt: number;
  endedAt: number | null;
  transcript: { text: string; turns: SpeakerTurn[] } | null;
  tracks?: CallTrack[];
}

export interface CallRingEvent {
  type: "ring" | "ended" | "updated";
  call: CallRecord;
}

export interface CallSettings {
  autoRecord: boolean;
  consentMode: "off" | "beep" | "announcement";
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

export interface CallJoinGrant {
  call: CallRecord;
  consent: "off" | "beep" | "announcement";
  room: string;
  url?: string;
  livekitUrl?: string;
  roomName?: string;
  identity?: string;
  canRecord?: boolean;
  requireConsentConfirmation?: boolean;
  recordingFailed?: boolean;
  token: string;
}

export interface CallsApiClient {
  getSetupStatus?(signal?: AbortSignal): Promise<CallSetupStatus>;
  updateSettings?(patch: Partial<CallSettings>): Promise<CallSettings>;
  runSelfTest?(): Promise<CallSelfTestResult>;
  listCalls(signal?: AbortSignal): Promise<CallRecord[]>;
  getCall(id: string, signal?: AbortSignal): Promise<CallRecord>;
  getTrack(id: string, name: CallTrack["name"], signal?: AbortSignal): Promise<Blob>;
  /** Abort the signal to release the URL. Without a signal, the caller owns any blob URL. */
  getAudioBlobUrl?(callId: string, trackId?: string, signal?: AbortSignal): Promise<string>;
  dial(input: { sourceId: string; contact: string }): Promise<CallRecord>;
  join(id: string): Promise<CallJoinGrant>;
  confirmConsent?(id: string, notice: CallJoinGrant["consent"], confirmed?: boolean): Promise<CallRecord>;
  decline(id: string): Promise<void>;
  hangup(id: string): Promise<void>;
  subscribeCallEvents(
    onEvent: (event: CallRingEvent) => void,
    onConnection?: (connected: boolean) => void,
  ): () => void;
}

export interface CallRtcSession {
  setMuted(muted: boolean): Promise<void>;
  setOutputDevice?(deviceId: string): Promise<void>;
  disconnect(): void | Promise<void>;
}

export interface CallRtcOptions {
  signal: AbortSignal;
  onDisconnect: () => void;
  onReconnecting?: () => void;
  onReconnected?: () => void;
  onParticipantCount?: (count: number) => void;
}

export interface CallRtcAdapter {
  connect(grant: CallJoinGrant, options: CallRtcOptions): Promise<CallRtcSession>;
}
