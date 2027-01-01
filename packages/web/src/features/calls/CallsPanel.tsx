import { useEffect, useId, useRef, useState } from "react";
import {
  AudioLines,
  Bell,
  BellOff,
  ChevronDown,
  Phone,
  PhoneIncoming,
  PhoneOutgoing,
  PhoneCall,
  RefreshCw,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { ActiveCallDock } from "./ActiveCallDock.tsx";
import { CallRecordingPlayer } from "./CallRecordingPlayer.tsx";
import { CallSetupWizard } from "./CallSetupWizard.tsx";
import { useCallSetup } from "./useCallSetup.ts";
import { CallSelect } from "./CallSelect.tsx";
import { IncomingCallBanner } from "./IncomingCallBanner.tsx";
import { createDemoCallsApiClient, type DemoCallsApiClient } from "./api.ts";
import { channelLabel, defaultChannels } from "./channels.ts";
import type { CallRecord, CallRtcAdapter, CallsApiClient } from "./types.ts";
import { useCallController } from "./useCallController.ts";

export interface CallsPanelProps {
  /** Omit the client for a fully local preview. Live calls require an RTC adapter. */
  client?: CallsApiClient;
  background?: boolean;
  rtc?: CallRtcAdapter;
  channels?: { label: string; value: string }[];
}

function status(call: CallRecord) {
  if (call.recordingStatus === "failed") return "Recording failed";
  if (call.recordingStatus === "starting") return "Starting recording";
  switch (call.state) {
    case "completed":
      return call.transcript || call.tracks?.length ? "Recorded" : "Completed";
    case "recording":
      return call.endedAt === null ? "Recording" : "Processing";
    case "active":
      return "In call";
    default:
      return call.state.charAt(0).toUpperCase() + call.state.slice(1);
  }
}

function statusVariant(call: CallRecord) {
  if (call.recordingStatus === "failed") return "danger";
  switch (call.state) {
    case "completed":
      return "success";
    case "missed":
    case "failed":
      return "danger";
    case "transcribing":
    case "ringing":
      return "warning";
    default:
      return "secondary";
  }
}

function RecordingDetail({ client, call }: { client: CallsApiClient; call: CallRecord }) {
  const [detail, setDetail] = useState<CallRecord>();
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setFailed(false);
    setDetail(undefined);
    client
      .getCall(call.id, signal)
      .then((result) => {
        if (!signal.aborted) setDetail(result);
      })
      .catch(() => {
        if (!signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [client, call.id, call.state, attempt]);

  if (failed)
    return (
      <div role="alert">
        Couldn’t load the recording.{" "}
        <Button className="min-h-11" variant="outline" onClick={() => setAttempt((n) => n + 1)}>
          Retry
        </Button>
      </div>
    );
  if (!detail) return <p role="status">Loading recording…</p>;
  return <CallRecordingPlayer call={detail} client={client} />;
}

function callDate(call: CallRecord) {
  return new Date(call.createdAt).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function CallsPanel({ client: supplied, rtc, background, channels = defaultChannels }: CallsPanelProps = {}) {
  const [preview] = useState(createDemoCallsApiClient);
  const client = supplied ?? preview;
  const demo = "simulateRing" in client ? (client as DemoCallsApiClient) : undefined;
  const controller = useCallController(client, demo?.rtc ?? rtc);
  const {
    calls,
    incoming,
    active,
    connecting,
    ringtone,
    canConnect,
    loading,
    loadFailed,
    error,
    offline,
    refresh,
    dial,
    join,
    retryHangup,
    syncRecordingSettings,
  } = controller;
  const setup = useCallSetup(client, !background || !!incoming);
  const settings = setup.status?.settings;
  const previousSettings = useRef<typeof settings>(undefined);
  useEffect(() => {
    if (!settings || setup.saveState === "saving") return;
    const previous = previousSettings.current;
    previousSettings.current = settings;
    if (previous && (settings.consentMode !== previous.consentMode ||
      settings.requireConsentConfirmation !== previous.requireConsentConfirmation)) {
      syncRecordingSettings(settings);
    }
  }, [settings, setup.saveState, syncRecordingSettings]);
  const setupId = useId();
  const [expanded, setExpanded] = useState<boolean>();
  useEffect(() => {
    if (setup.ready === false) setExpanded(true);
  }, [setup.ready]);
  const showSetup = expanded ?? setup.ready === false;
  const [target, setTarget] = useState("");
  const [sourceId, setSourceId] = useState(channels[0]?.value ?? "");
  const [selection, setSelection] = useState<string>();
  const selected =
    calls.find((call) => call.id === selection) ??
    calls.find((call) => call.state === "completed" && (call.transcript || call.tracks?.length));
  const busy = !!active || !!incoming || connecting;
  const locked = !canConnect || busy;
  const controls = (
    <>
      <IncomingCallBanner
        controller={controller}
        settings={settings}
        channel={incoming && channelLabel(incoming.sourceId, channels)}
      />
      <ActiveCallDock controller={controller} />
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
          {error}
          {retryHangup && (
            <Button className="min-h-11" variant="outline" onClick={retryHangup}>
              Retry hangup
            </Button>
          )}
        </div>
      )}
    </>
  );
  if (background) {
    if (!incoming && !active && !connecting && !error) return null;
    return (
      <div className="fixed inset-x-3 top-4 z-40 mx-auto max-w-3xl bg-background">
        {controls}
      </div>
    );
  }

  return (
    <section
      aria-label="Calls"
      className="@container mx-auto flex h-full w-full max-w-6xl min-w-0 flex-col gap-5 overflow-y-auto p-4 text-sm sm:p-6"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <h1 className="text-2xl font-semibold tracking-tight">Calls</h1>
          {demo && <Badge variant="outline">Demo</Badge>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {client.getSetupStatus && (
            <Button
              variant="outline"
              className="min-h-11"
              aria-expanded={showSetup}
              aria-controls={setupId}
              onClick={() => setExpanded(!showSetup)}
            >
              <span aria-hidden className={cn(
                "size-2.5 rounded-full",
                setup.ready == null ? "bg-muted-foreground" : setup.ready ? "bg-status-success-foreground" : "bg-status-warning-foreground",
              )} />
              Setup &amp; Auto-Record
              <span className="sr-only">
                {setup.ready == null ? "Checking" : setup.ready ? "Ready" : "Needs attention"}
              </span>
              <ChevronDown aria-hidden className={cn(showSetup && "rotate-180")} />
            </Button>
          )}
          {demo && (
            <Button
              variant="outline"
              className="min-h-11"
              disabled={busy}
              onClick={() => demo.simulateRing()}
            >
              <PhoneCall />
              Test incoming call
            </Button>
          )}
          <Button
            variant="ghost"
            className="min-h-11"
            aria-pressed={ringtone.enabled}
            onClick={ringtone.toggle}
          >
            {ringtone.enabled ? <Bell /> : <BellOff />}
            {ringtone.enabled ? "Ringer on" : "Ringer off"}
          </Button>
        </div>
      </header>
      {ringtone.blocked && <p role="alert">Sound is blocked. Allow audio in your browser to hear calls.</p>}
      {offline && <p role="status">Reconnecting to call updates…</p>}
      {!demo && !rtc && <p role="status">Calling isn’t available on this device.</p>}
      {controls}
      {client.getSetupStatus && (
        <div id={setupId} hidden={!showSetup}>
          {showSetup && <CallSetupWizard setup={setup} />}
        </div>
      )}
      <form
        aria-label="Dial"
        className="flex flex-wrap items-center gap-2 rounded-xl border bg-card p-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!locked && target.trim() && sourceId) void dial(sourceId, target.trim());
        }}
      >
        <CallSelect
          label="Call channel"
          items={channels.map(({ value }) => ({ value, label: channelLabel(value, channels) }))}
          value={sourceId}
          onChange={setSourceId}
          disabled={busy}
        />
        <div className="min-w-40 flex-1">
          <Input
            required
            maxLength={1024}
            aria-label={demo ? "Number or room" : "Room name"}
            className="min-h-11"
            placeholder={demo ? "Number or room" : "Room name"}
            value={target}
            onChange={(event) => setTarget(event.target.value)}
            spellCheck={false}
            disabled={busy}
          />
        </div>
        <Button
          type="submit"
          className="min-h-11 grow @lg:grow-0"
          disabled={locked || !target.trim() || !sourceId}
        >
          <Phone />
          {demo ? "Call" : "Start room"}
        </Button>
      </form>
      <div className="grid min-w-0 gap-5 @3xl:grid-cols-5">
        <section className="min-w-0 @3xl:col-span-2" aria-label="Recent calls">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-base font-semibold">Recent calls</h2>
            <Button
              size="icon"
              className="size-11"
              variant="ghost"
              aria-label="Refresh calls"
              onClick={refresh}
            >
              <RefreshCw />
            </Button>
          </div>
          {loading && <p role="status">Loading calls…</p>}
          {loadFailed && <p role="alert">Couldn’t load calls. Refresh to try again.</p>}
          {!loading && !loadFailed && !calls.length && <p>No recent calls. Dial above to start one.</p>}
          <ul className="flex max-h-64 flex-col gap-1 overflow-y-auto @3xl:max-h-none">
            {calls.map((call) => {
              const Direction = call.direction === "incoming" ? PhoneIncoming : PhoneOutgoing;
              return (
                <li key={call.id}>
                  <button
                    type="button"
                    aria-pressed={selected?.id === call.id}
                    className={cn(
                      "flex w-full items-center gap-3 rounded-lg p-3 text-left hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                      selected?.id === call.id && "bg-accent text-accent-foreground",
                    )}
                    onClick={() => setSelection(call.id)}
                  >
                    <Direction className="size-4 shrink-0" aria-label={call.direction} />
                    <span className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="truncate font-medium">{call.contact}</span>
                      <span className="text-xs text-muted-foreground">
                        {channelLabel(call.sourceId, channels)} · {callDate(call)}
                      </span>
                    </span>
                    <Badge variant={statusVariant(call)}>{status(call)}</Badge>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
        <section className="flex min-w-0 flex-col gap-4 rounded-xl border bg-card p-4 text-card-foreground @3xl:col-span-3">
          {selected ? (
            <>
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="truncate text-lg font-semibold">{selected.contact}</h2>
                  <p className="text-xs text-muted-foreground">
                    {channelLabel(selected.sourceId, channels)} · {callDate(selected)}
                  </p>
                </div>
                <Badge variant={statusVariant(selected)}>{status(selected)}</Badge>
              </div>
              {selected.state === "completed" || selected.state === "failed" ? (
                <RecordingDetail key={selected.id} client={client} call={selected} />
              ) : (
                <p className="text-muted-foreground">
                  {selected.recordingStatus === "processing"
                    ? "Processing the recording…"
                    : selected.state === "transcribing"
                    ? "The transcript will appear here when it’s ready."
                    : selected.endedAt !== null
                      ? "No recording for this call."
                      : "Call in progress."}
                </p>
              )}
              {selected.endedAt === null && selected.state !== "ringing" && !busy && canConnect && (
                <div>
                  <Button className="min-h-11" onClick={() => void join(selected.id)}>
                    <Phone />
                    Join call
                  </Button>
                </div>
              )}
            </>
          ) : (
            <div className="flex flex-col items-center gap-2 py-12 text-muted-foreground">
              <AudioLines aria-hidden className="size-6" />
              <p>Select a call to view details.</p>
            </div>
          )}
        </section>
      </div>
    </section>
  );
}
