import { useState } from "react";
import type {
  AdapterHealth,
  CommsThread,
  ThreadActionRequest,
  CommsContact,
} from "@comms-hub/contracts";
import {
  Archive,
  ArrowLeft,
  Bell,
  BellOff,
  Clock,
  Ellipsis,
  Forward,
  Mail,
  MailOpen,
  Tags,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Popover, PopoverTrigger, PopoverContent, PopoverTitle } from "@/components/ui/popover";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";

export interface ThreadActionsBarProps {
  thread: CommsThread & Partial<Pick<CommsContact, "vipHold" | "doNotContact">>;
  channelHealth?: AdapterHealth;
  onBack?: () => void;
  /** An action without a handler is left out. */
  onMarkRead?: () => Promise<void> | void;
  onSnooze?: (snoozedUntil: number | null) => Promise<void> | void;
  onMute?: (muted: boolean) => Promise<void> | void;
  onPerformAction?: (req: ThreadActionRequest) => Promise<unknown>;
  onOpenForwardDraft?: () => void;
  busyAction?: string | null;
}
function morning(monday = false) {
  const date = new Date();
  date.setDate(date.getDate() + (monday ? (8 - date.getDay()) % 7 || 7 : 1));
  return date.setHours(9, 0, 0, 0);
}
export function ThreadActionsBar({
  thread: t,
  channelHealth,
  onBack,
  onMarkRead,
  onSnooze,
  onMute,
  onPerformAction,
  onOpenForwardDraft,
  busyAction,
}: ThreadActionsBarProps) {
  const c = channelHealth?.capabilities;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [label, setLabel] = useState("");
  const busy = pending || !!busyAction;
  const unread = t.unreadCount > 0;
  const mark = unread ? "Mark read" : "Mark unread";
  const mute = t.muted ? "Unmute" : "Mute";
  const snoozed = t.snoozedUntil && t.snoozedUntil > Date.now();
  async function run(work: () => unknown) {
    if (busy) return;
    setPending(true);
    setError("");
    try {
      const result = await work();
      if (result && typeof result === "object" && "ok" in result && !result.ok)
        throw new Error("Thread action declined");
      return true;
    } catch (e) {
      setError(String(e));
    } finally {
      setPending(false);
    }
  }
  const act = (action: ThreadActionRequest["action"], label?: string) =>
    run(() => onPerformAction?.({ action, ...(label ? { label } : {}) }));
  return (
    <header className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 border-b border-border bg-background p-3">
      {onBack && (
        <Button
          size="icon"
          variant="ghost"
          className="lg:hidden"
          aria-label="Back to threads"
          onClick={onBack}
        >
          <ArrowLeft />
        </Button>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <h2 className="truncate font-semibold" title={t.title}>
          {t.title}
        </h2>
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <Badge variant="outline">{channelHealth?.displayName || t.channel}</Badge>
          {t.isGroup && (
            <Badge variant="secondary" className="tabular-nums">
              {t.participantHandles.length} participants
            </Badge>
          )}
          {t.vipHold && <Badge variant="warning">VIP</Badge>}
          {t.doNotContact && <Badge variant="danger">DNC</Badge>}
          {(t.contactRoleTitle || t.contactRole) && (
            <Badge variant="secondary">{t.contactRoleTitle || t.contactRole}</Badge>
          )}
          {t.labels?.map((value) => (
            <Badge key={value} variant="outline">
              {value}
            </Badge>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-0.5">
        {onMarkRead && (unread || c?.markRead) && (
          <Button
            size="icon"
            variant="ghost"
            disabled={busy}
            title={mark}
            aria-label={mark}
            onClick={() => (unread ? run(onMarkRead) : act("mark_unread"))}
          >
            {unread ? <MailOpen /> : <Mail />}
          </Button>
        )}
        {onSnooze && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  disabled={busy}
                  size="icon"
                  variant="ghost"
                  data-snooze
                  aria-label="Snooze"
                  title="Snooze"
                >
                  <Clock className={snoozed ? "text-primary" : ""} />
                </Button>
              }
            />
            <DropdownMenuContent align="end" className="[&_[role=menuitem]]:min-h-8">
              {snoozed ? (
                <DropdownMenuItem onClick={() => run(() => onSnooze(null))}>
                  Clear snooze
                </DropdownMenuItem>
              ) : (
                <>
                  <DropdownMenuItem onClick={() => run(() => onSnooze(Date.now() + 7200000))}>
                    2 hours
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => run(() => onSnooze(morning()))}>
                    Tomorrow 9 AM
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => run(() => onSnooze(morning(true)))}>
                    Next Monday
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {c?.archive && (
          <Button
            className="hidden sm:inline-flex"
            size="icon"
            variant="ghost"
            disabled={busy}
            title="Archive"
            aria-label="Archive"
            onClick={() => act("archive")}
          >
            <Archive />
          </Button>
        )}
        {c?.labels && (
          <Popover>
            <PopoverTrigger
              render={
                <Button size="icon" variant="ghost" title="Labels" aria-label="Labels">
                  <Tags />
                </Button>
              }
            />
            <PopoverContent align="end" className="max-h-[70dvh] overflow-auto">
              <PopoverTitle>Labels</PopoverTitle>
              {t.labels?.map((value) => (
                <div key={value} className="flex min-w-0 items-center gap-1">
                  <span className="min-w-0 flex-1 truncate">{value}</span>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={"Remove " + value}
                    disabled={busy}
                    onClick={() => act("remove_label", value)}
                  >
                    <X />
                  </Button>
                </div>
              ))}
              <form
                className="flex gap-2"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (label.trim() && (await act("add_label", label.trim()))) setLabel("");
                }}
              >
                <Input
                  disabled={busy}
                  aria-label="New label"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                />
                <Button type="submit" disabled={busy || !label.trim()}>
                  Add
                </Button>
              </form>
              {error && (
                <p role="alert" className="break-words">
                  {error}
                </p>
              )}
            </PopoverContent>
          </Popover>
        )}
        {onMute && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  size="icon"
                  variant="ghost"
                  disabled={busy}
                  title="More actions"
                  aria-label="More actions"
                >
                  <Ellipsis />
                </Button>
              }
            />
            <DropdownMenuContent align="end" className="[&_[role=menuitem]]:min-h-8">
              <DropdownMenuItem onClick={() => run(() => onMute(!t.muted))}>
                {t.muted ? <Bell /> : <BellOff />}
                {mute}
              </DropdownMenuItem>
              {c?.archive && (
                <DropdownMenuItem className="sm:hidden" onClick={() => act("archive")}>
                  <Archive />
                  Archive
                </DropdownMenuItem>
              )}
              {c?.forwardToDraft && (
                <DropdownMenuItem
                  disabled={
                    !channelHealth?.allowSends || (t.isGroup && !channelHealth.allowGroupSends)
                  }
                  onClick={() => (onOpenForwardDraft ? onOpenForwardDraft() : act("forward_draft"))}
                >
                  <Forward />
                  Forward draft
                </DropdownMenuItem>
              )}
              {c?.trash && (
                <DropdownMenuItem variant="destructive" onClick={() => act("trash")}>
                  <Trash2 />
                  Trash
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {error && (
        <p role="alert" className="w-full text-sm [overflow-wrap:anywhere]">
          {error}
        </p>
      )}
    </header>
  );
}
