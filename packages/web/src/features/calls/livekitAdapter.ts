import type { CallJoinGrant, CallRtcAdapter, CallRtcOptions, CallRtcSession } from "./types.ts";

interface RemoteTrack {
  kind: string;
  attach(): HTMLMediaElement;
  detach(element: HTMLMediaElement): unknown;
}

type TrackEvent = "trackSubscribed" | "trackUnsubscribed";
type RoomEvent =
  "participantConnected" | "participantDisconnected" | "disconnected" | "reconnecting" | "reconnected";
interface RoomListener {
  (event: TrackEvent, listener: (track: RemoteTrack) => void): unknown;
  (event: RoomEvent, listener: () => void): unknown;
}

interface LiveKitRoom {
  connect(url: string, token: string): Promise<void>;
  disconnect(): Promise<void>;
  localParticipant: { setMicrophoneEnabled(enabled: boolean): Promise<unknown> };
  remoteParticipants: {
    readonly size: number;
    values?(): Iterable<{ identity?: string; permissions?: { recorder?: boolean } }>;
  };
  switchActiveDevice?(kind: "audiooutput", deviceId: string): Promise<boolean>;
  on: RoomListener;
  off: RoomListener;
}

export interface LiveKitSdkLike {
  Room: new () => LiveKitRoom;
  RoomEvent: { [K in TrackEvent | RoomEvent as Capitalize<K>]: K };
  Track: { Kind: { Audio: string } };
}

interface LiveKitSession extends CallRtcSession {
  setMicEnabled(enabled: boolean): Promise<void>;
  setAudioOutputDevice(deviceId: string): Promise<void>;
  setOutputDevice(deviceId: string): Promise<void>;
}

/** Pass () => import("livekit-client") and a server URL if the join grant omits it. */
export function createLiveKitCallRtcAdapter(sdkLoader: () => Promise<LiveKitSdkLike>, serverUrl?: string) {
  return {
    async connect(grant: CallJoinGrant, options: CallRtcOptions): Promise<LiveKitSession> {
      const { signal } = options;
      signal.throwIfAborted();
      const url = grant.livekitUrl ?? grant.url ?? serverUrl;
      if (!url || !grant.token) throw new Error("Missing LiveKit URL or token");
      const { Room, RoomEvent, Track } = await sdkLoader();
      signal.throwIfAborted();
      const room = new Room();
      const elements = new Map<RemoteTrack, HTMLMediaElement>();
      let fallbackSink: string | undefined;
      let closed = false;
      let connected = false;
      let closing: Promise<void> | undefined;

      function checkOpen() {
        signal.throwIfAborted();
        if (closed) throw new Error("Call disconnected");
      }

      function attach(track: RemoteTrack) {
        if (closed || track.kind !== Track.Kind.Audio || elements.has(track)) return;
        const element = track.attach();
        elements.set(track, element);
        if (fallbackSink !== undefined) void element.setSinkId?.(fallbackSink).catch(() => {});
      }

      function detach(track: RemoteTrack) {
        const element = elements.get(track);
        if (!element) return;
        elements.delete(track);
        track.detach(element);
        element.remove();
      }

      function count() {
        if (!options.onParticipantCount) return;
        const { remoteParticipants } = room;
        if (!remoteParticipants.values) return options.onParticipantCount(remoteParticipants.size);
        let people = 0;
        for (const participant of remoteParticipants.values()) {
          if (participant.permissions?.recorder === true || participant.identity?.startsWith("recorder-")) continue;
          people++;
        }
        options.onParticipantCount(people);
      }
      function reconnected() {
        options.onReconnected?.();
        count();
      }
      function disconnected() {
        if (closed) return;
        cleanup();
        if (connected) options.onDisconnect();
      }
      const listeners: [RoomEvent, () => void][] = [
        [RoomEvent.ParticipantConnected, count],
        [RoomEvent.ParticipantDisconnected, count],
        [RoomEvent.Reconnecting, () => options.onReconnecting?.()],
        [RoomEvent.Reconnected, reconnected],
        [RoomEvent.Disconnected, disconnected],
      ];
      function cleanup() {
        closed = true;
        signal.removeEventListener("abort", abort);
        for (const [event, listener] of listeners) room.off(event, listener);
        room.off(RoomEvent.TrackSubscribed, attach);
        room.off(RoomEvent.TrackUnsubscribed, detach);
        for (const track of elements.keys()) detach(track);
      }
      async function disconnect() {
        if (!closed) {
          cleanup();
          closing = room.disconnect();
        }
        await closing;
      }
      function abort() {
        void disconnect().catch(() => {});
      }

      async function setMicEnabled(enabled: boolean) {
        checkOpen();
        try {
          await room.localParticipant.setMicrophoneEnabled(enabled);
        } catch (error) {
          if (
            error instanceof Error &&
            (error.name === "NotAllowedError" || error.name === "PermissionDeniedError")
          ) {
            throw new DOMException("Allow microphone access to join the call.", "NotAllowedError");
          }
          throw error;
        }
      }

      async function setAudioOutputDevice(deviceId: string) {
        checkOpen();
        if (await room.switchActiveDevice?.("audiooutput", deviceId).catch(() => false)) {
          fallbackSink = undefined;
          return;
        }
        checkOpen();
        const outputs = [...elements.values()];
        const supported = outputs.length
          ? outputs.every((element) => typeof element.setSinkId === "function")
          : typeof globalThis.HTMLMediaElement?.prototype.setSinkId === "function";
        if (!supported) {
          throw new Error("Audio output selection is unavailable");
        }
        await Promise.all(outputs.map((element) => element.setSinkId(deviceId)));
        fallbackSink = deviceId;
      }

      for (const [event, listener] of listeners) room.on(event, listener);
      room.on(RoomEvent.TrackSubscribed, attach);
      room.on(RoomEvent.TrackUnsubscribed, detach);
      signal.addEventListener("abort", abort, { once: true });
      try {
        await room.connect(url, grant.token);
        await setMicEnabled(true);
        checkOpen();
        count();
        connected = true;
        return {
          setMicEnabled,
          setMuted: (muted) => setMicEnabled(!muted),
          setAudioOutputDevice,
          setOutputDevice: setAudioOutputDevice,
          disconnect,
        };
      } catch (error) {
        await disconnect().catch(() => {});
        throw error;
      }
    },
  } satisfies CallRtcAdapter;
}
