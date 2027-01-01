import { useEffect, useRef, useState } from "react";
import { needsConfirmation } from "./recording.ts";
import type { CallsApiClient, CallSettings, CallSetupStatus, CallSelfTestResult } from "./types.ts";

export const notices = [
  { label: "Automatic gentle beep (Recommended)", value: "beep" },
  { label: "Ask me to confirm before recording", value: "announcement" },
  { label: "Automatic without a beep", value: "off" },
] as const;

export function noticeSettings(consentMode: CallSettings["consentMode"]) {
  return { consentMode, requireConsentConfirmation: consentMode === "announcement" };
}

export function currentNotice(settings: CallSettings) {
  const requiresConfirmation = needsConfirmation(settings);
  const preset = notices.find(({ value }) =>
    settings.consentMode === value && requiresConfirmation === (value === "announcement")
  )?.value;
  return { requiresConfirmation, preset };
}

export async function checkMicrophone(devices = globalThis.navigator?.mediaDevices) {
  if (!devices?.getUserMedia) return "Open this page in a browser that supports microphone access.";
  try {
    const stream = await devices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    return "";
  } catch (error) {
    return error instanceof DOMException && error.name === "NotAllowedError"
      ? "Allow microphone access in your browser settings, then test again."
      : "Check that your microphone is connected and available, then test again.";
  }
}

export async function testSetup(client: CallsApiClient, devices?: MediaDevices) {
  const [microphone, result] = await Promise.all([
    checkMicrophone(devices),
    Promise.resolve().then(() => client.runSelfTest?.()).catch(() => undefined),
  ]);
  return { microphone, result };
}

interface TestFeedback {
  microphone: string;
  result?: CallSelfTestResult;
}

export function useCallSetup(client: CallsApiClient, enabled: boolean) {
  const [status, setStatus] = useState<CallSetupStatus>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [feedback, setFeedback] = useState<TestFeedback>();
  const [testing, setTesting] = useState(false);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const current = useRef<AbortSignal | undefined>(undefined);

  useEffect(() => {
    if (!enabled || !client.getSetupStatus) return;
    const controller = new AbortController();
    const { signal } = controller;
    current.current = signal;
    setLoadFailed(false);
    setStatus(undefined);
    setFeedback(undefined);
    setTesting(false);
    setSaveState("idle");
    client.getSetupStatus(signal).then((next) => {
      if (!signal.aborted) setStatus(next);
    }).catch(() => {
      if (!signal.aborted) setLoadFailed(true);
    });
    return () => controller.abort();
  }, [client, enabled, attempt]);

  const busy = testing || saveState === "saving";
  async function save(patch: Partial<CallSettings>) {
    const signal = current.current;
    if (busy || !client.updateSettings || !status || !signal || signal.aborted) return;
    setSaveState("saving");
    setStatus({ ...status, settings: { ...status.settings, ...patch } });
    try {
      const settings = await client.updateSettings(patch);
      if (signal.aborted) return;
      setStatus({ ...status, settings });
      setFeedback((previous) => previous?.microphone ? { microphone: previous.microphone } : undefined);
      const refreshed = await client.getSetupStatus?.(signal).catch(() => undefined);
      if (signal.aborted) return;
      if (refreshed) setStatus(refreshed);
      setLoadFailed(!refreshed);
      setSaveState("saved");
    } catch {
      if (signal.aborted) return;
      setStatus(status);
      setSaveState("failed");
    }
  }

  async function runTest() {
    const signal = current.current;
    if (busy || !client.runSelfTest || !signal || signal.aborted) return;
    setTesting(true);
    setFeedback(undefined);
    const next = await testSetup(client);
    if (!signal.aborted) {
      setFeedback(next);
      setTesting(false);
    }
  }

  const checks = feedback?.result?.checks ?? status?.checks ?? [];
  const ready = !loadFailed && (feedback ? !!feedback.result?.ok && !feedback.microphone : status?.ready);
  return {
    status, ready, checks, loadFailed, retry: () => setAttempt((n) => n + 1),
    feedback, testing, saveState,
    save: client.updateSettings ? save : undefined,
    runTest: client.runSelfTest ? runTest : undefined,
  };
}

export type CallSetup = ReturnType<typeof useCallSetup>;
