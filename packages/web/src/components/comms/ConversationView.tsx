import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  CommsThread,
  CommsMessage,
  DecisionAction,
  DecisionFeedbackRequest,
  OutboxRecord,
} from "@comms-hub/contracts";
import { ArrowDown, MessagesSquare } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Empty, EmptyTitle, EmptyDescription } from "@/components/ui/empty";
import { cn } from "@/lib/utils";
import { ThreadActionsBar, type ThreadActionsBarProps } from "./ThreadActionsBar";
import { MessageRow, type MessageRowProps } from "./MessageRow";
import { collectMentionNames } from "./FormattedMessageBody";
import { DECISION_FEEDBACK_CHOICES, getDecisionBadgeMeta } from "./decisionMeta";

export interface ConversationViewProps
  extends
    Omit<ThreadActionsBarProps, "thread">,
    Pick<
      MessageRowProps,
      | "onReply"
      | "onToggleReaction"
      | "onEditMessage"
      | "onDeleteMessage"
      | "attachmentUrl"
      | "hasEditHistory"
    > {
  thread: CommsThread | null;
  messages: readonly CommsMessage[];
  pendingOutbox: readonly OutboxRecord[];
  loading: boolean;
  loadingMore?: boolean;
  more?: string | null;
  error?: Error | null;
  onLoadMore?: () => Promise<void> | void;
  onDecisionFeedback?: (req: DecisionFeedbackRequest) => Promise<unknown>;
  /** Shown after the newest message. Keep it stable, because a new value scrolls a reader who is at the end. */
  afterMessages?: ReactNode;
  composerSlot?: ReactNode;
  highlightMessageId?: string | null;
  className?: string;
}
function dayLabel(ts: number) {
  const day = new Date(ts);
  const now = new Date();
  if (now.toDateString() === day.toDateString()) return "Today";
  now.setDate(now.getDate() - 1);
  if (now.toDateString() === day.toDateString()) return "Yesterday";
  return day.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}
const states = {
  prepared: "Prepared",
  queued: "Queued",
  dispatching: "Sending",
  sent: "Sent",
  uncertain: "Uncertain",
  failed_before_send: "Failed",
  denied: "Denied",
};

export function ConversationView(props: ConversationViewProps) {
  const { thread, className } = props;
  if (!thread)
    return (
      <Empty className={className}>
        <MessagesSquare />
        <EmptyTitle>{props.error ? "Could not open conversation" : props.loading ? "Loading conversation…" : "Select a conversation"}</EmptyTitle>
        {props.error ? <p role="alert">{props.error.message}</p> : !props.loading && (
          <EmptyDescription>Choose a thread to read its messages.</EmptyDescription>
        )}
        {props.onBack && <Button variant="outline" onClick={props.onBack}>Back to threads</Button>}
      </Empty>
    );
  return <Timeline key={thread.id} {...props} thread={thread} />;
}
function Timeline({
  thread,
  channelHealth,
  messages,
  pendingOutbox,
  loading,
  loadingMore,
  more,
  error,
  onLoadMore,
  onDecisionFeedback,
  afterMessages,
  composerSlot,
  highlightMessageId,
  className,
  onReply,
  onToggleReaction,
  onEditMessage,
  onDeleteMessage,
  attachmentUrl,
  hasEditHistory,
  ...actions
}: ConversationViewProps & { thread: CommsThread }) {
  const pane = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const previous = useRef<{ first?: string; height: number }>({ height: 0 });
  const [away, setAway] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [failure, setFailure] = useState("");
  const [submittingDecision, setSubmittingDecision] = useState<DecisionAction | null>(null);
  const [decisionNote, setDecisionNote] = useState<string | null>(null);
  const decisionBadge = getDecisionBadgeMeta(thread.decision);
  async function handleDecisionFeedback(action: DecisionAction) {
    if (!onDecisionFeedback || submittingDecision) return;
    setSubmittingDecision(action);
    setDecisionNote(null);
    try {
      await onDecisionFeedback({ actualAction: action });
      setDecisionNote("Saved");
    } catch (e) {
      setDecisionNote(e instanceof Error ? e.message : "Failed to save");
    } finally {
      setSubmittingDecision(null);
    }
  }
  const mentionNames = useMemo(() => collectMentionNames(messages), [messages]);
  const first = messages[0]?.id;
  const last = messages.at(-1)?.id;
  const available = !!highlightMessageId && messages.some((m) => m.id === highlightMessageId);
  function jump(id: string) {
    const row = Array.from(
      pane.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [],
    ).find((el) => el.dataset.messageId === id);
    if (!row) return;
    row.scrollIntoView({ block: "center" });
    row.focus({ preventScroll: true });
    setFlash(id);
  }
  useLayoutEffect(() => {
    const el = pane.current!;
    const old = previous.current;
    if (old.first && old.first !== first && messages.some((m) => m.id === old.first))
      el.scrollTop += el.scrollHeight - old.height;
    else if (pinned.current) el.scrollTop = el.scrollHeight;
    previous.current = { first, height: el.scrollHeight };
  }, [first, last, messages, pendingOutbox, afterMessages, loading]);
  useLayoutEffect(() => {
    if (available && highlightMessageId) jump(highlightMessageId);
  }, [available, highlightMessageId]);
  useEffect(() => {
    if (flash) {
      const timer = setTimeout(() => setFlash(null), 1800);
      return () => clearTimeout(timer);
    }
  }, [flash]);
  async function earlier() {
    setFetching(true);
    setFailure("");
    try {
      await onLoadMore?.();
    } catch (e) {
      setFailure(String(e));
    } finally {
      setFetching(false);
    }
  }
  return (
    <section
      data-conversation
      aria-label="Conversation"
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background",
        className,
      )}
    >
      <ThreadActionsBar thread={thread} channelHealth={channelHealth} {...actions} />
      {(thread.decision || onDecisionFeedback) && (
        <div
          aria-label="Thread triage decision"
          className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-2 text-xs"
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {decisionBadge && <Badge variant={decisionBadge.variant}>{decisionBadge.label}</Badge>}
            {thread.decision?.reason && (
              <span className="min-w-0 truncate text-muted-foreground" title={thread.decision.reason}>
                {thread.decision.reason}
              </span>
            )}
            {decisionNote && (
              <span className="shrink-0 font-medium text-foreground">{decisionNote}</span>
            )}
          </div>
          {onDecisionFeedback && (
            <div className="flex shrink-0 flex-wrap items-center gap-1" role="group" aria-label="Decision feedback">
              {DECISION_FEEDBACK_CHOICES.map((choice) => {
                const isSelected = thread.decision?.action === choice.action;
                return (
                  <Button
                    data-done={choice.action === "fyi_keep" ? "" : undefined}
                    key={choice.action}
                    type="button"
                    size="sm"
                    variant={isSelected ? "secondary" : "ghost"}
                    className="h-7 px-2 text-xs whitespace-nowrap"
                    disabled={submittingDecision !== null}
                    aria-pressed={isSelected}
                    onClick={() => void handleDecisionFeedback(choice.action)}
                  >
                    {choice.label}
                  </Button>
                );
              })}
            </div>
          )}
        </div>
      )}
      <div className="relative min-h-0 flex-1">
        <div
          data-timeline
          ref={pane}
          className="flex h-full flex-col gap-3 overflow-y-auto overscroll-contain p-3 [overflow-anchor:none] sm:p-5 [&>*]:shrink-0"
          onScroll={(e) => {
            const el = e.currentTarget;
            pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            setAway(!pinned.current);
          }}
        >
          {more && (
            <Button
              className="self-center"
              variant="outline"
              disabled={!onLoadMore || loadingMore || fetching}
              onClick={earlier}
            >
              {loadingMore || fetching ? "Loading…" : "Load earlier messages"}
            </Button>
          )}
          {(error || failure) && (
            <p
              role="alert"
              className="rounded-lg bg-status-danger p-2 text-sm text-status-danger-foreground [overflow-wrap:anywhere]"
            >
              {error?.message || failure}
            </p>
          )}
          {!messages.length &&
            (loading ? (
              <div className="flex flex-col gap-4" aria-label="Loading conversation">
                <Skeleton className="h-16 w-2/3" />
                <Skeleton className="h-24 w-1/2 self-end" />
                <Skeleton className="h-16 w-3/4" />
              </div>
            ) : (
              !error && (
                <Empty>
                  <EmptyTitle>No messages yet</EmptyTitle>
                </Empty>
              )
            ))}
          {messages.map((message, i) => {
            const prev = messages[i - 1];
            return (
              <div key={message.id} className="flex min-w-0 flex-col gap-3">
                {(!prev ||
                  new Date(prev.ts).toDateString() !== new Date(message.ts).toDateString()) && (
                  <div className="flex items-center gap-3 text-xs font-medium text-muted-foreground tabular-nums">
                    <span className="h-px flex-1 bg-muted" />
                    {dayLabel(message.ts)}
                    <span className="h-px flex-1 bg-muted" />
                  </div>
                )}
                <MessageRow
                  message={message}
                  allMessages={messages}
                  mentionNames={mentionNames}
                  capabilities={channelHealth?.capabilities}
                  allowSends={
                    channelHealth?.channel === thread.channel &&
                    channelHealth.allowSends &&
                    (!thread.isGroup ||
                      (channelHealth.allowGroupSends && channelHealth.capabilities.groupSend))
                  }
                  attachmentUrl={attachmentUrl}
                  onReply={onReply}
                  onToggleReaction={onToggleReaction}
                  onEditMessage={onEditMessage}
                  onDeleteMessage={onDeleteMessage}
                  onJumpToMessage={jump}
                  hasEditHistory={hasEditHistory}
                  highlighted={flash === message.id}
                />
              </div>
            );
          })}
          {afterMessages}
        </div>
        {away && (
          <Button
            size="icon-lg"
            variant="outline"
            className="absolute right-4 bottom-3 rounded-full shadow-md"
            aria-label="Latest messages"
            onClick={() => {
              const el = pane.current!;
              el.scrollTop = el.scrollHeight;
            }}
          >
            <ArrowDown />
          </Button>
        )}
      </div>
      {!!pendingOutbox.length && (
        <div
          aria-live="polite"
          className="flex max-h-40 shrink-0 flex-col gap-1 overflow-y-auto border-t border-border bg-muted p-2"
        >
          {pendingOutbox.map((o) =>
            o.state === "failed_before_send" || o.state === "denied" || o.state === "uncertain" ? (
              <div key={o.draftId} role="alert" className="rounded-lg bg-status-danger px-3 py-1 text-sm text-status-danger-foreground [overflow-wrap:anywhere]">
                <strong>{o.state === "uncertain" ? "Delivery uncertain. Check the channel before resending." : "Message not sent."}</strong>
                <span> · {new Date(o.updatedAt).toLocaleString()}</span>
                {o.error && <p>{o.error}</p>}
                <details>
                  <summary className="cursor-pointer py-2">Inspect delivery</summary>
                  <p>{states[o.state]}</p>
                  {o.subject && <p>{o.subject}</p>}
                  <p className="whitespace-pre-wrap">{o.text}</p>
                  {o.attachmentIds?.map(id => <a className="block underline" key={id} href={attachmentUrl(id)}>Attachment · {id}</a>)}
                  <p className="text-xs">Draft · {o.draftId}</p>
                </details>
              </div>
            ) : (
              <div key={o.draftId} className="flex min-w-0 items-center gap-2 text-xs">
                <Badge variant={o.state === "sent" ? "success" : "outline"}>
                  {states[o.state]}
                </Badge>
                <span className="truncate" title={o.error || o.text}>
                  {o.error || o.text}
                </span>
              </div>
            )
          )}
        </div>
      )}
      {composerSlot}
    </section>
  );
}
