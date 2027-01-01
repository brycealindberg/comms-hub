import { useEffect } from "react";
import { PhoneIncoming, Phone, PhoneOff } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { needsConfirmation } from "./recording.ts";
import { channelLabel } from "./channels.ts";
import type { CallSettings } from "./types.ts";
import type { CallController } from "./useCallController.ts";

export function IncomingCallBanner({
  controller,
  channel,
  settings,
}: {
  controller: CallController;
  channel?: string;
  settings?: CallSettings;
}) {
  const { incoming, answer, decline, declining, canConnect } = controller;

  useEffect(() => {
    if (!incoming || declining) return;
    function shortcut(event: KeyboardEvent) {
      if (
        !event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.repeat ||
        event.isComposing ||
        event.defaultPrevented
      )
        return;
      if (
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable || event.target.closest("input,textarea,select,[role=combobox]"))
      )
        return;
      const key = event.key.toLowerCase();
      if (key === "a" && canConnect) {
        event.preventDefault();
        void answer();
      } else if (key === "x") {
        event.preventDefault();
        void decline();
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [incoming, answer, decline, declining, canConnect]);

  if (!incoming) return null;
  const willAutoRecord = incoming.autoRecord ?? Boolean(settings?.autoRecord);
  const willConfirm = incoming.requireConsentConfirmation ?? (settings ? needsConfirmation(settings) : false);
  return (
    <aside
      aria-label="Incoming call"
      className="fixed inset-x-3 top-4 z-40 flex flex-col gap-4 rounded-xl border bg-popover p-4 text-popover-foreground shadow-lg sm:right-6 sm:left-auto sm:w-96"
    >
      <div role="status" className="flex items-center gap-3">
        <PhoneIncoming aria-hidden className="size-5 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <p className="text-xs text-muted-foreground">Incoming call</p>
          <p className="truncate font-semibold">{incoming.contact}</p>
          {willAutoRecord && (
            <p className="text-sm">
              {willConfirm
                ? "You’ll confirm before recording."
                : "Recording starts when you answer."}
            </p>
          )}
        </div>
        <Badge variant="secondary">{channel ?? channelLabel(incoming.sourceId)}</Badge>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Button
          className="min-h-11"
          variant="outline"
          aria-keyshortcuts="Alt+X"
          title="Decline (Alt+X)"
          disabled={declining}
          onClick={decline}
        >
          <PhoneOff />
          Decline
        </Button>
        <Button
          className="min-h-11"
          aria-keyshortcuts="Alt+A"
          title="Answer (Alt+A)"
          disabled={!canConnect || declining}
          onClick={answer}
        >
          <Phone />
          Answer
        </Button>
      </div>
    </aside>
  );
}
