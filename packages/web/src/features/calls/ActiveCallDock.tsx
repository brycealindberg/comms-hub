import { Mic, MicOff, PhoneOff, Volume2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CallSelect } from "./CallSelect.tsx";
import { formatCallTime } from "./timing.ts";
import type { CallController } from "./useCallController.ts";

const notices = { off: "Off", beep: "Beep", announcement: "Announcement" };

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
  const items = [
    { label: "System output", value: "default" },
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
      <div className="flex min-w-0 flex-1 flex-col gap-1">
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
            {active.call.recordingStatus === "starting" && <span>Starting recording…</span>}
            {active.call.recordingStatus === "failed" && <Badge variant="danger">Recording failed</Badge>}
            {active.call.state === "active" && !active.call.recordingStatus && active.canRecord && (
              <>
                <span className="text-sm">
                  {active.consent === "off" ? "Get everyone’s consent first."
                    : `Give the ${notices[active.consent].toLowerCase()} and get everyone’s consent first.`}
                </span>
                <Button variant="outline" disabled={adjusting} onClick={controller.confirmConsent}>
                  Confirm consent and record
                </Button>
              </>
            )}
            {active.call.state === "recording" && active.call.recordingStatus !== "starting" && (
              <>
                <Badge variant="danger">Recording · Per-Track Opus</Badge>
                <span className="text-xs text-muted-foreground">
                  Consent notice · {notices[active.consent]}
                </span>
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
