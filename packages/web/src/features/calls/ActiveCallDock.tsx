import { Mic, MicOff, PhoneOff, Volume2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CallSelect } from "./CallSelect.tsx";
import { formatCallTime } from "./timing.ts";
import type { CallController } from "./useCallController.ts";

export function ActiveCallDock({ controller }: { controller: CallController }) {
  const {
    active,
    connecting,
    muted,
    toggleMute,
    elapsed,
    outputs,
    output,
    selectOutput,
    adjusting,
    canSelectOutput,
    hangup,
  } = controller;
  if (!active && !connecting) return null;
  const recording = active?.call.recordingStatus;
  const starting = recording === "starting";
  const capturing = recording === "recording" || (!recording && active?.call.state === "recording");
  const requiresConfirmation = active?.requireConsentConfirmation && active.consent !== "off";
  const automatic = !requiresConfirmation && !active?.startedManually;
  const items = [
    { label: "Default speaker", value: "default" },
    ...outputs
      .filter((device) => device.deviceId !== "default")
      .map((device, index) => ({
        label: device.label || "Speaker " + (index + 1),
        value: device.deviceId,
      })),
  ];

  return (
    <aside
      aria-label="Call controls"
      className="sticky top-2 z-20 flex flex-wrap items-center gap-3 rounded-xl border bg-card p-3 text-card-foreground shadow-md"
    >
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
        <div className="flex items-center gap-3">
          <span aria-live="polite" className="truncate font-semibold">
            {active ? active.call.contact : "Connecting…"}
            {active && <span className="sr-only">{muted ? " Microphone muted" : " Microphone on"}</span>}
          </span>
          {active && (
            <span role="timer" className="text-sm tabular-nums">
              {formatCallTime(elapsed)}
            </span>
          )}
        </div>
        {active && (
          <div role="status" className="flex flex-wrap items-center gap-2">
            {recording === "failed" && <Badge variant="danger">Recording failed</Badge>}
            {active.canRecord && active.call.state === "active" && !recording && (
              <>
                {requiresConfirmation && <span>Ask everyone if it’s okay to record first.</span>}
                <Button className="min-h-11" variant="outline" disabled={adjusting} onClick={controller.confirmConsent}>
                  {requiresConfirmation ? "Confirm consent and record" : "Start recording"}
                </Button>
              </>
            )}
            {(starting || capturing) && (
              <>
                <Badge variant={starting ? "secondary" : "success"}>
                  {starting
                    ? automatic ? "Starting recording automatically…" : "Starting recording…"
                    : automatic ? "Recording automatically" : "Recording"}
                </Badge>
                {capturing && active.consent === "beep" && (
                  <span className="text-xs text-muted-foreground">Gentle beep notice enabled</span>
                )}
              </>
            )}
          </div>
        )}
      </div>
      <div className="flex max-w-full flex-wrap items-center gap-2">
        {active && (
          <>
            <Button
              className="min-h-11"
              variant={muted ? "secondary" : "outline"}
              onClick={toggleMute}
              disabled={adjusting}
            >
              {muted ? <MicOff /> : <Mic />}
              {muted ? "Unmute" : "Mute"}
            </Button>
            <div className="flex max-w-48 items-center gap-1">
              <Volume2 className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0">
                <CallSelect
                  label="Audio output"
                  value={output}
                  items={items}
                  onChange={selectOutput}
                  disabled={!canSelectOutput || adjusting || items.length === 1}
                />
              </div>
            </div>
          </>
        )}
        <Button className="min-h-11" variant="destructive" onClick={hangup}>
          <PhoneOff />
          {connecting ? "Cancel" : "Hang up"}
        </Button>
      </div>
    </aside>
  );
}
