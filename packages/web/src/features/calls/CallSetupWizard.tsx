import { useId } from "react";
import { Mic } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { CallSetupCheck } from "./types.ts";
import { CallSelect } from "./CallSelect.tsx";
import { currentNotice, notices, noticeSettings, type CallSetup } from "./useCallSetup.ts";

const badges = {
  ready: { label: "Ready", variant: "success" },
  attention: { label: "Needs attention", variant: "warning" },
  optional: { label: "Optional", variant: "secondary" },
  error: { label: "Issue", variant: "danger" },
} as const;

const checkNames = {
  livekit: "Call audio",
  recorder: "Call recording",
  whisper: "Transcripts",
  apns: "iPhone alerts",
  matrix: "WhatsApp calls",
  autoRecord: "Automatic recording",
};

function plainCheck(check: CallSetupCheck) {
  const technical = /\b(livekit|whisper|matrix(?:rtc)?|apns|sfu|jwt|twirp|ice|ogg|websocket)\b/i;
  const label = technical.test(check.label) ? checkNames[check.id] : check.label;
  const summary = technical.test(check.summary)
    ? check.status === "ready" ? "This is set up."
      : check.status === "optional" ? "You can make calls without this."
      : "This needs attention."
    : check.summary;
  const action = check.action && technical.test(check.action)
    ? "Try again in a minute. If this keeps happening, ask the person who set up your calls for help."
    : check.action;
  return { ...check, label, summary, action };
}

const retention = [
  { label: "Forever", value: "0" },
  { label: "30 days", value: "30" },
  { label: "90 days", value: "90" },
  { label: "1 year", value: "365" },
];

export function CallSetupWizard({ setup }: { setup: CallSetup }) {
  const noticeGroup = useId();
  const { status, checks, ready, loadFailed, retry, runTest, testing, feedback, save, saveState } = setup;
  if (loadFailed) return (
    <div role="alert" className="flex flex-wrap items-center gap-2">
      {saveState === "saved" && "Settings saved. "}Couldn’t check your setup.
      <Button variant="outline" className="min-h-11" onClick={retry}>Try again</Button>
    </div>
  );
  if (!status) return <p role="status">Checking your setup…</p>;
  const { autoRecord, retentionDays } = status.settings;
  const { requiresConfirmation, preset } = currentNotice(status.settings);
  const busy = testing || saveState === "saving";
  const days = String(retentionDays);
  return (
    <section aria-label="Call setup" className="grid gap-5 rounded-xl border bg-card p-4 text-card-foreground @3xl:grid-cols-2">
      <div className="min-w-0 space-y-3">
        <h2 className="text-lg font-semibold">
          {ready && autoRecord
            ? requiresConfirmation ? "Call recording is ready" : "Automatic call recording is ready"
            : "One quick check before your first call"}
        </h2>
        {ready && autoRecord && (
          <p>
            {requiresConfirmation
              ? "We’ll wait for you to confirm everyone agrees before recording."
              : "Answer or start any call. We’ll record it and save a transcript in your inbox showing who said what."}
          </p>
        )}
        {runTest && (
          <>
            <Button className="min-h-11" disabled={busy} onClick={runTest}>
              <Mic aria-hidden />{testing ? "Testing…" : "Test my setup"}
            </Button>
            <div role="status" className={cn(
              "rounded-lg empty:hidden",
              feedback && "p-3",
              ready ? "bg-status-success text-status-success-foreground" : "bg-status-warning text-status-warning-foreground",
            )}>
              {testing && "Allow microphone access if your browser asks."}
              {feedback && (
                <>
                  <p>{feedback.microphone || "Your microphone is ready."}</p>
                  {(!feedback.microphone || feedback.result?.ok === false) && (
                    <p>{feedback.result?.summary || "Couldn’t test calling. Check your connection and try again."}</p>
                  )}
                </>
              )}
            </div>
          </>
        )}
        <ul className="divide-y">
          {checks.map(plainCheck).map(({ id, status, label, summary, action }) => (
            <li key={id} className="space-y-1 py-2 wrap-anywhere">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-medium">{label}</span>
                <Badge variant={badges[status].variant}>{badges[status].label}</Badge>
              </div>
              <p className="text-muted-foreground">{summary}</p>
              {action && <p>{action}</p>}
            </li>
          ))}
        </ul>
      </div>
      <div className="min-w-0 space-y-4 border-t pt-4 @3xl:border-t-0 @3xl:border-l @3xl:pt-0 @3xl:pl-5">
        <h2 className="text-lg font-semibold">Automatic Recording Settings</h2>
        <div>
          <Button
            variant="ghost"
            className="h-auto min-h-11 w-full justify-between"
            role="switch"
            aria-checked={autoRecord}
            disabled={!save}
            aria-disabled={busy}
            onClick={() => save?.({ autoRecord: !autoRecord })}
          >
            Record every call automatically
            <span aria-hidden className={cn("flex h-6 w-11 shrink-0 rounded-full p-1", autoRecord ? "justify-end bg-primary" : "bg-muted-foreground")}>
              <span className="size-4 rounded-full bg-background" />
            </span>
          </Button>
          <p className="text-muted-foreground">Make sure everyone agrees before you record a call.</p>
        </div>
        <fieldset disabled={!save} aria-busy={busy}>
          <legend className="font-medium">Recording notice</legend>
          {notices.map(({ value, label }) => (
            <label key={value} className="flex min-h-11 cursor-pointer items-center gap-1.5">
              <input
                type="radio"
                className="size-6 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-ring"
                aria-disabled={busy}
                name={noticeGroup}
                value={value}
                checked={preset === value}
                onChange={() => save?.(noticeSettings(value))}
              />
              {label}
            </label>
          ))}
          {!preset && (
            <p role="status" className="text-muted-foreground">
              {requiresConfirmation
                ? "Current setting: waits for you to confirm before playing a gentle beep."
                : autoRecord
                  ? "Current setting: records automatically with an announcement notice."
                  : "Current setting: choose Start recording to record with an announcement notice."}
            </p>
          )}
        </fieldset>
        <div className="space-y-1">
          <p className="font-medium">Keep recordings for</p>
          <CallSelect
            label="Keep recordings for"
            items={retention.some((item) => item.value === days) ? retention : [...retention, { value: days, label: days + " days" }]}
            value={days}
            disabled={!save || busy}
            onChange={(value) => save?.({ retentionDays: Number(value) })}
          />
        </div>
        <p role="status" className="text-muted-foreground">
          {saveState === "saving" && "Saving…"}
          {saveState === "saved" && "Settings saved for your next call."}
        </p>
        {saveState === "failed" && <p role="alert">Couldn’t save. Check your connection and try again.</p>}
      </div>
    </section>
  );
}
