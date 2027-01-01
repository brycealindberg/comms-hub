import {
  CommsHubApiError,
  formatMessagePreview,
  type CommsMessage,
  type CommsThread,
  type ContractorDraft,
  type ContractorDraftRecipient,
  type GateApprovals,
  type PrepareMessageResponse,
} from "@comms-hub/contracts";
import { useCommsHub, useThreadMessages } from "@comms-hub/react";
import { AlertTriangleIcon, CheckIcon, PencilLineIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldLabel } from "@/components/ui/field";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

import { formatChannelLabel, formatRelativeTime } from "./channelMeta";
import { FileChips } from "./FileChips";
import { PolicyGateDialog } from "./PolicyGateDialog";

const LATEST_MESSAGES = 3;
const MAX_REASON_CHARS = 1000;

interface Notice {
  readonly tone: "success" | "warning";
  readonly text: string;
}

export interface ContractorDraftsViewProps {
  enabled: boolean;
  drafts: readonly ContractorDraft[];
  edits: Map<string, string>;
  threads: readonly CommsThread[];
  loading: boolean;
  error: Error | null;
  onRefresh: () => Promise<void>;
  onSelectThread: (threadId: string) => void;
  className?: string;
}

function messageText(message: CommsMessage): string {
  if (message.deleted) return "Message deleted";
  return [
    formatMessagePreview(message.text, message.channel, { maxLength: 600 }),
    ...message.attachments.map((file) => (file.transcript ? `Voice note: ${file.transcript}` : `File: ${file.name}`)),
  ]
    .filter(Boolean)
    .join("\n");
}

function noticeFor(draft: ContractorDraft): Notice {
  switch (draft.delivery?.state) {
    case "sent":
      return { tone: "success", text: `Sent to ${draft.threadTitle}.` };
    case "uncertain":
      return {
        tone: "warning",
        text: `It is not clear whether the message to ${draft.threadTitle} went out. Check the conversation before you write again.`,
      };
    default:
      return { tone: "success", text: `Approved. The message to ${draft.threadTitle} is waiting to be sent.` };
  }
}

function LatestMessages({ threadId }: { threadId: string }) {
  const { messages, loading, error } = useThreadMessages(threadId);
  if (error) return <p className="text-sm text-status-danger-foreground">Couldn't load the conversation.</p>;
  if (messages.length === 0) {
    return loading ? (
      <Skeleton className="h-16" />
    ) : (
      <p className="text-sm text-muted-foreground">No messages yet.</p>
    );
  }
  return (
    <ol className="flex min-w-0 flex-col gap-2.5 rounded-lg bg-muted p-3" aria-label="Latest messages">
      {messages.slice(-LATEST_MESSAGES).map((message) => (
        <li key={message.id} className="flex min-w-0 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="min-w-0 truncate text-sm font-medium">
              {message.isFromMe ? "You" : message.sender}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {formatRelativeTime(message.ts)}
            </span>
          </span>
          <span dir="auto" className="line-clamp-6 text-sm break-words whitespace-pre-wrap">
            {messageText(message)}
          </span>
        </li>
      ))}
    </ol>
  );
}

function RejectDialog({
  personName,
  busy,
  error,
  onCancel,
  onReject,
}: {
  personName: string;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onReject: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  const reasonId = useId();
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onCancel()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Reject this draft?</DialogTitle>
          <DialogDescription>Nothing is sent. {personName} sees that it was not approved.</DialogDescription>
        </DialogHeader>
        <Field>
          <FieldLabel htmlFor={reasonId}>Reason for {personName} (optional)</FieldLabel>
          <Textarea
            id={reasonId}
            value={reason}
            maxLength={MAX_REASON_CHARS}
            disabled={busy}
            onChange={(event) => setReason(event.target.value)}
          />
        </Field>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => onReject(reason)}>
            {busy ? "Rejecting…" : "Reject draft"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The card shows something that is no longer true, so the list is read again. */
const RELOAD_CODES: readonly string[] = ["draft_already_decided", "draft_thread_changed", "draft_recipient_changed"];

function DraftCard({
  draft,
  edited,
  onEdit,
  canOpen,
  onOpen,
  onDecided,
}: {
  draft: ContractorDraft;
  edited: string | undefined;
  onEdit: (text: string) => void;
  canOpen: boolean;
  onOpen: () => void;
  onDecided: (notice: Notice) => Promise<void>;
}) {
  const { client } = useCommsHub();
  const [text, setText] = useState(edited ?? draft.text);
  const [delivery, setDelivery] = useState(draft.delivery);
  const [review, setReview] = useState<{
    prepared: PrepareMessageResponse;
    text: string;
    recipient: ContractorDraftRecipient | null;
  } | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const requestId = useRef<string | null>(null);
  const titleId = useId();
  const textId = useId();
  const warningId = useId();
  const nobodyToAnswer = draft.channel === "gmail" && !draft.recipient;

  useEffect(() => setDelivery(draft.delivery), [draft.delivery]);

  const run = async (action: "approve" | "reject", work: () => Promise<void>) => {
    if (busy) return;
    setBusy(action);
    setError(null);
    try {
      await work();
    } catch (err) {
      if (err instanceof CommsHubApiError && RELOAD_CODES.includes(err.code)) {
        setReview(null);
        await onDecided({ tone: "warning", text: `${err.message}. Nothing more was sent.` });
      } else {
        setError(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      setBusy(null);
    }
  };

  /** The recipient is the one on the screen when the owner clicked, also after a list that was loaded since. */
  const approve = (
    approvedText: string,
    recipient: ContractorDraftRecipient | null,
    options: { confirmations?: GateApprovals; overrideStyleReason?: string } = {},
  ) =>
    run("approve", async () => {
      if (!client.approveContractorDraft) throw new Error("This hub cannot approve drafts");
      requestId.current ??= crypto.randomUUID();
      const { draft: next, prepared } = await client.approveContractorDraft(draft.id, {
        threadId: draft.threadId,
        text: approvedText,
        clientRequestId: requestId.current,
        ...(recipient && { recipient: recipient.address }),
        ...options,
      });
      setReview(prepared && { prepared, text: approvedText, recipient });
      setDelivery(next.delivery);
      if (next.state !== "pending") await onDecided(noticeFor(next));
      else if (!prepared) requestId.current = null;
    });

  const reject = (reason: string) =>
    run("reject", async () => {
      if (!client.rejectContractorDraft) throw new Error("This hub cannot reject drafts");
      await client.rejectContractorDraft(draft.id, reason.trim() ? { reason } : {});
      await onDecided({ tone: "success", text: `Rejected. Nothing was sent to ${draft.threadTitle}.` });
    });

  return (
    <Card role="article" aria-labelledby={titleId}>
      <CardHeader>
        <h3 id={titleId} className="line-clamp-2 min-w-0 text-base leading-snug font-medium break-words">
          {draft.threadTitle}
        </h3>
        <CardDescription>
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <Badge variant="outline">{formatChannelLabel(draft.channel)}</Badge>
            <span>
              Written by <span className="font-medium text-foreground">{draft.personName}</span>
            </span>
            <span className="tabular-nums">{formatRelativeTime(draft.createdAt)}</span>
          </span>
        </CardDescription>
        {canOpen && (
          <CardAction>
            <Button variant="outline" size="sm" onClick={onOpen}>
              Open conversation
            </Button>
          </CardAction>
        )}
      </CardHeader>
      <CardContent>
        <div className="flex min-w-0 flex-col gap-4">
          <LatestMessages threadId={draft.threadId} />
          {draft.recipient && (
            <p className="text-sm break-words">
              Goes only to{" "}
              {draft.recipient.name && <bdi className="font-medium">{draft.recipient.name}</bdi>}{" "}
              <bdi className="font-mono text-xs break-all">{draft.recipient.address}</bdi>
            </p>
          )}
          {nobodyToAnswer && (
            <Alert variant="warning">
              <AlertTriangleIcon />
              <AlertTitle>Nobody to send this to</AlertTitle>
              <AlertDescription>
                The conversation has no email from one other person that this reply could go to.
              </AlertDescription>
            </Alert>
          )}
          {draft.staleWarning && (
            <Alert variant="warning" id={warningId}>
              <AlertTriangleIcon aria-hidden="true" />
              <AlertTitle>Check this draft</AlertTitle>
              <AlertDescription>{draft.staleWarning}</AlertDescription>
            </Alert>
          )}
          <Field>
            <FieldLabel htmlFor={textId}>Reply to send</FieldLabel>
            <Textarea
              id={textId}
              aria-describedby={draft.staleWarning ? warningId : undefined}
              dir="auto"
              value={text}
              disabled={busy !== null}
              onChange={(event) => {
                setText(event.target.value);
                onEdit(event.target.value);
              }}
            />
          </Field>
          {draft.files.length > 0 && (
            <div className="flex min-w-0 flex-col gap-1">
              <p className="text-sm font-medium">Files that go with it</p>
              <FileChips files={draft.files} hrefOf={(id) => client.attachmentUrl(id)} />
            </div>
          )}
          {delivery?.state === "failed_before_send" && (
            <Alert variant="warning">
              <AlertTriangleIcon />
              <AlertTitle>The last try was not sent</AlertTitle>
              <AlertDescription>{delivery.error || "You can approve it again."}</AlertDescription>
            </Alert>
          )}
          {error && !review && !rejecting && (
            <Alert variant="destructive">
              <AlertTriangleIcon />
              <AlertDescription>{error.message}</AlertDescription>
            </Alert>
          )}
        </div>
      </CardContent>
      <CardFooter>
        <div className="flex w-full flex-wrap justify-end gap-2">
          <Button variant="outline" disabled={busy !== null} onClick={() => setRejecting(true)}>
            Reject
          </Button>
          <Button
            disabled={busy !== null || (!text.trim() && draft.files.length === 0) || nobodyToAnswer}
            onClick={() => void approve(text, draft.recipient)}
          >
            {busy === "approve" ? "Checking…" : "Approve and send"}
          </Button>
        </div>
      </CardFooter>

      <PolicyGateDialog
        prepared={review && { ...review.prepared, text: review.text, targetTitle: review.recipient?.address ?? draft.threadTitle }}
        sending={busy === "approve"}
        error={error}
        attachmentUrl={(id) => client.attachmentUrl(id)}
        onCancel={() => {
          setReview(null);
          setError(null);
        }}
        onConfirmSend={(options) => approve(review?.text ?? text, review ? review.recipient : draft.recipient, options)}
      />
      {rejecting && (
        <RejectDialog
          personName={draft.personName}
          busy={busy === "reject"}
          error={error?.message ?? null}
          onCancel={() => {
            setRejecting(false);
            setError(null);
          }}
          onReject={(reason) => void reject(reason)}
        />
      )}
    </Card>
  );
}

export function ContractorDraftsView({
  enabled,
  drafts,
  edits,
  threads,
  loading,
  error,
  onRefresh,
  onSelectThread,
  className,
}: ContractorDraftsViewProps) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => noticeRef.current?.focus(), [notice]);

  return (
    <section className={cn("flex h-full min-h-0 w-full min-w-0 flex-col bg-background", className)}>
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <h2 className="min-w-0 truncate text-base font-semibold tracking-tight">Drafts to approve</h2>
        <Button variant="outline" size="sm" className="ml-auto h-8" onClick={() => void onRefresh()}>
          <RefreshCwIcon />
          Refresh
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-4 p-4">
          {notice && (
            <Alert ref={noticeRef} tabIndex={-1} role="status" variant={notice.tone}>
              {notice.tone === "success" ? <CheckIcon /> : <AlertTriangleIcon />}
              <AlertDescription>{notice.text}</AlertDescription>
            </Alert>
          )}
          {error && (
            <Alert variant="destructive">
              <AlertTriangleIcon />
              <AlertTitle>Couldn't load the drafts</AlertTitle>
              <AlertDescription>{error.message}</AlertDescription>
            </Alert>
          )}
          {loading ? (
            <Skeleton className="h-64" />
          ) : (
            drafts.map((draft) => {
              const key = `${draft.id}:${draft.threadId}`;
              return (
                <DraftCard
                  key={key}
                  draft={draft}
                  edited={edits.get(key)}
                  onEdit={(text) => edits.set(key, text)}
                  canOpen={threads.some((thread) => thread.id === draft.threadId)}
                  onOpen={() => onSelectThread(draft.threadId)}
                  onDecided={async (next) => {
                    setNotice(next);
                    await onRefresh();
                  }}
                />
              );
            })
          )}
          {!loading && !error && drafts.length === 0 && (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <PencilLineIcon />
                </EmptyMedia>
                <EmptyTitle>{enabled ? "Nothing to approve" : "Contractor access is off"}</EmptyTitle>
                <EmptyDescription>
                  {enabled
                    ? "Replies written by a contractor wait here until you approve them."
                    : "Set up contractorAccess in the hub's config to let a contractor write drafts."}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </div>
      </div>
    </section>
  );
}
