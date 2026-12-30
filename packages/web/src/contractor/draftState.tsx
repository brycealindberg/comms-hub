import type { ContractorDraftView, ContractorDraftViewState, ContractorThreadView } from "@comms-hub/contracts";
import { AlertTriangleIcon } from "lucide-react";
import { useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

import { toError } from "./client";

const STATES: Readonly<
  Record<ContractorDraftViewState, { label: string; variant: "warning" | "success" | "danger" | "secondary" }>
> = {
  waiting: { label: "Waiting for approval", variant: "warning" },
  approved: { label: "Approved", variant: "success" },
  sent: { label: "Sent", variant: "success" },
  uncertain: { label: "May not have gone out", variant: "warning" },
  not_approved: { label: "Not approved", variant: "danger" },
  withdrawn: { label: "Withdrawn", variant: "secondary" },
};

export const draftStateLabel = (draft: ContractorDraftView, canSend: boolean): string =>
  draft.state === "waiting" && canSend ? "Not sent yet"
    : draft.state === "approved" && draft.sentByMe ? "On its way" : STATES[draft.state].label;

export function DraftStateBadge({ draft, canSend }: { draft: ContractorDraftView; canSend: boolean }) {
  return <Badge variant={STATES[draft.state].variant}>{draftStateLabel(draft, canSend)}</Badge>;
}

export function GoesOnlyTo({ replyTo }: { replyTo: NonNullable<ContractorThreadView["replyTo"]> }) {
  return (
    <>
      Goes only to <bdi className="font-medium text-foreground">{replyTo.name}</bdi>
      {replyTo.address && <> <bdi className="[overflow-wrap:anywhere]">({replyTo.address})</bdi></>}.
    </>
  );
}

export interface DraftHandlers {
  /** Puts the text back in the composer and withdraws the draft. */
  readonly onEdit: (draft: ContractorDraftView) => Promise<void>;
  readonly onWithdraw: (draft: ContractorDraftView) => Promise<void>;
  /** Null for someone whose drafts wait for the owner. */
  readonly onSend: ((draft: ContractorDraftView) => Promise<unknown>) | null;
  /** Who a reply in this conversation goes to. */
  readonly replyToOf: (threadId: string) => ContractorThreadView["replyTo"];
}

/** What happened to a draft, in words, and what can still be done with it. */
export function DraftOutcome({
  draft,
  ownerName,
  onEdit,
  onWithdraw,
  onSend,
  replyToOf,
}: { draft: ContractorDraftView; ownerName: string } & DraftHandlers) {
  const [busy, setBusy] = useState<"edit" | "withdraw" | "send" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const replyTo = draft.state === "waiting" && onSend ? replyToOf(draft.threadId) : null;

  const run = async (action: NonNullable<typeof busy>, work: NonNullable<DraftHandlers["onSend"]>) => {
    setBusy(action);
    setError(null);
    try {
      await work(draft);
    } catch (err) {
      setError(toError(err).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      {draft.state === "not_approved" && (
        <p className="text-sm break-words whitespace-pre-wrap">
          <span className="font-medium">{ownerName}:</span>{" "}
          {draft.reason || <span className="text-muted-foreground">No reason was given.</span>}
        </p>
      )}
      {draft.changed && (draft.state === "approved" || draft.state === "sent") && (
        <p className="text-sm text-muted-foreground">{ownerName} changed the wording before it went out.</p>
      )}
      {draft.state === "uncertain" && (
        <p className="text-sm text-muted-foreground">Ask {ownerName} whether it arrived before you write it again.</p>
      )}
      {draft.failed && onSend && (
        <p className="text-sm text-muted-foreground">The last try did not go out. Send it again, or ask {ownerName}.</p>
      )}
      {replyTo?.name && <p className="text-xs text-muted-foreground"><GoesOnlyTo replyTo={replyTo} /></p>}
      {error && (
        <Alert variant="destructive">
          <AlertTriangleIcon />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {draft.state === "waiting" && (
        <div className="flex flex-wrap justify-end gap-1">
          <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void run("withdraw", onWithdraw)}>
            {busy === "withdraw" ? "Withdrawing…" : "Withdraw"}
          </Button>
          <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void run("edit", onEdit)}>
            {busy === "edit" ? "Opening…" : "Edit"}
          </Button>
          {onSend && (
            <Button
              size="sm"
              disabled={busy !== null || (replyTo !== null && replyTo.name === null)}
              onClick={() => void run("send", onSend)}
            >
              {busy === "send" ? "Sending…" : "Send"}
            </Button>
          )}
        </div>
      )}
    </>
  );
}
