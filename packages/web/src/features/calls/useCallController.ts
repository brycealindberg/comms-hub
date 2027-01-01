import { useCallback, useEffect, useRef, useState } from "react";
import { needsConfirmation, requestRecording, type JoinedCall } from "./recording.ts";
import type { CallSettings, CallRecord, CallRtcAdapter, CallRtcSession, CallsApiClient } from "./types.ts";
import { useRingtone } from "./useRingtone.ts";

interface Connection {
  abort: AbortController;
  id?: string;
  session?: CallRtcSession;
}

function close(connection: Connection) {
  connection.abort.abort();
  void Promise.resolve()
    .then(() => connection.session?.disconnect())
    .catch(() => {});
}

function useAudioOutputs(enabled: boolean) {
  const [outputs, setOutputs] = useState<MediaDeviceInfo[]>([]);
  useEffect(() => {
    const devices = navigator.mediaDevices;
    if (!enabled || !devices?.enumerateDevices) return;
    let disposed = false;
    async function update() {
      const list = await devices.enumerateDevices().catch(() => []);
      if (!disposed) setOutputs(list.filter((device) => device.kind === "audiooutput" && device.deviceId));
    }
    void update();
    devices.addEventListener("devicechange", update);
    return () => {
      disposed = true;
      devices.removeEventListener("devicechange", update);
      setOutputs([]);
    };
  }, [enabled]);
  return outputs;
}

export function useCallController(client: CallsApiClient, rtc?: CallRtcAdapter) {
  const [calls, setCalls] = useState<CallRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [offline, setOffline] = useState(false);
  const [joined, setJoined] = useState<JoinedCall>();
  const syncRecordingSettings = useCallback((settings: CallSettings) => {
    setJoined((current) => {
      if (!current || current.call.state !== "active" || current.call.recordingStatus) return current;
      return { ...current, consent: settings.consentMode, requireConsentConfirmation: needsConfirmation(settings) };
    });
  }, []);
  const latest = calls.find((call) => call.id === joined?.call.id);
  const active = joined && { ...joined, call: latest?.recordingStatus || latest?.state === "recording" ? latest : joined.call };
  const [connecting, setConnecting] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [error, setError] = useState("");
  const [ending, setEnding] = useState<{ id: string; failed: boolean }>();
  const [elapsed, setElapsed] = useState(0);
  const [muted, setMuted] = useState(false);
  const [output, setOutput] = useState("default");
  const [adjusting, setAdjusting] = useState(false);
  const connection = useRef<Connection | null>(null);
  const generation = useRef(0);
  const request = useRef<AbortController | null>(null);
  const incoming =
    !active && !connecting
      ? calls.find(
          (call) => call.direction === "incoming" && call.state === "ringing" && call.endedAt === null,
        )
      : undefined;
  const ringtone = useRingtone(!!incoming && !declining);
  const outputs = useAudioOutputs(!!active);

  const release = useCallback(() => {
    const current = connection.current;
    connection.current = null;
    if (current) close(current);
    setConnecting(false);
    setJoined(undefined);
    setMuted(false);
    setOutput("default");
    setAdjusting(false);
    setElapsed(0);
  }, []);

  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = (request.current = new AbortController());
    const { signal } = controller;
    try {
      const list = await client.listCalls(signal);
      if (signal.aborted) return;
      setCalls(list);
      setLoadFailed(false);
      if (list.some((call) => call.id === connection.current?.id && call.endedAt !== null)) release();
    } catch {
      if (!signal.aborted) setLoadFailed(true);
    } finally {
      if (!signal.aborted) {
        request.current = null;
        setLoading(false);
      }
    }
  }, [client, release]);

  useEffect(() => {
    setCalls([]);
    setLoading(true);
    setOffline(false);
    setError("");
    setEnding(undefined);
    setDeclining(false);
    void refresh();
    const unsubscribe = client.subscribeCallEvents(
      ({ call }) => {
        if (call.endedAt !== null && connection.current?.id === call.id) release();
        setCalls((list) =>
          [call, ...list.filter((item) => item.id !== call.id)].sort((a, b) => b.createdAt - a.createdAt),
        );
        if (request.current && !request.current.signal.aborted) void refresh();
      },
      (connected) => {
        setOffline(!connected);
        if (connected) void refresh();
      },
    );
    return () => {
      generation.current++;
      unsubscribe();
      request.current?.abort();
      const id = connection.current?.id;
      release();
      if (id) void client.hangup(id).catch(() => {});
    };
  }, [client, refresh, release]);

  useEffect(() => {
    if (!joined) return;
    const start = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [joined?.call.id]);

  async function end(id: string) {
    const run = generation.current;
    setEnding({ id, failed: false });
    setError("");
    try {
      await client.hangup(id);
      if (run !== generation.current) return;
      setEnding(undefined);
    } catch {
      if (run !== generation.current) return;
      setEnding({ id, failed: true });
    }
    void refresh();
  }

  async function connect(input: { sourceId: string; contact: string } | string) {
    if (connection.current || declining || ending || !rtc) return;
    const current: Connection = { abort: new AbortController() };
    const { signal } = current.abort;
    connection.current = current;
    setConnecting(true);
    setError("");
    const run = generation.current;
    let owned = false;
    try {
      const id = typeof input === "string" ? input : (await client.dial(input)).id;
      current.id = id;
      owned = typeof input !== "string";
      if (signal.aborted) {
        if (run === generation.current) await end(id);
        else await client.hangup(id);
        return;
      }
      const grant = await client.join(id);
      owned = true;
      if (signal.aborted) return;
      const session = await rtc.connect(grant, {
        signal,
        onDisconnect() {
          if (signal.aborted) return;
          release();
          void end(id);
        },
      });
      if (signal.aborted) {
        await session.disconnect();
        return;
      }
      current.session = session;
      setJoined({
        call: grant.call,
        consent: grant.consent,
        canRecord: grant.canRecord && !!client.confirmConsent,
        requireConsentConfirmation: (grant.requireConsentConfirmation ?? grant.call.requireConsentConfirmation)
          && grant.consent !== "off",
      });
      if (grant.recordingFailed) setError("Recording didn’t start. The call is still connected.");
      setConnecting(false);
      void refresh();
    } catch {
      if (signal.aborted) return;
      release();
      if (owned && current.id) await end(current.id);
      else void refresh();
      if (run === generation.current) setError("Couldn’t connect. Check microphone access and try again.");
    }
  }

  async function decline() {
    if (!incoming || declining || connection.current) return;
    const run = generation.current;
    setDeclining(true);
    setError("");
    try {
      await client.decline(incoming.id);
    } catch {
      if (run === generation.current) setError("Couldn’t decline the call. Try again.");
    } finally {
      if (run === generation.current) {
        setDeclining(false);
        void refresh();
      }
    }
  }

  async function adjust(deviceId?: string) {
    const current = connection.current;
    const session = current?.session;
    if (!current || !session || adjusting) return;
    setAdjusting(true);
    setError("");
    try {
      if (deviceId !== undefined) {
        if (!session.setOutputDevice) throw new Error();
        await session.setOutputDevice(deviceId);
        if (!current.abort.signal.aborted) setOutput(deviceId);
      } else {
        await session.setMuted(!muted);
        if (!current.abort.signal.aborted) setMuted(!muted);
      }
    } catch {
      if (!current.abort.signal.aborted) setError("Couldn’t change audio settings. Try again.");
    } finally {
      if (!current.abort.signal.aborted) setAdjusting(false);
    }
  }

  return {
    calls,
    loading,
    loadFailed,
    offline,
    refresh,
    error: ending?.failed ? "The server couldn’t confirm hangup." : error,
    active,
    incoming,
    connecting,
    declining,
    ringtone,
    muted,
    elapsed,
    adjusting,
    output,
    outputs,
    syncRecordingSettings,
    async confirmConsent() {
      if (!active?.canRecord || !client.confirmConsent || adjusting) return;
      if (active.call.state !== "active" || active.call.recordingStatus) return;
      const current = connection.current;
      if (current?.id !== active.call.id) return;
      setAdjusting(true);
      setError("");
      const result = await requestRecording(active, client.confirmConsent.bind(client), current.abort.signal);
      if (result && current === connection.current) {
        setJoined(result.active);
        setError(result.error);
        setAdjusting(false);
      }
    },
    canConnect: !!rtc && !ending,
    canSelectOutput: !!connection.current?.session?.setOutputDevice,
    dial: (sourceId: string, contact: string) => connect({ sourceId, contact }),
    join: (id: string) => connect(id),
    answer: () => incoming && connect(incoming.id),
    decline,
    toggleMute: () => adjust(),
    selectOutput: (id: string) => adjust(id),
    hangup() {
      const id = connection.current?.id;
      release();
      if (id) void end(id);
    },
    retryHangup: ending?.failed ? () => end(ending.id) : undefined,
  };
}

export type CallController = ReturnType<typeof useCallController>;
