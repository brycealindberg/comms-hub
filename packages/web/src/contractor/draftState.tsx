import type { ContractorDraftView, ContractorDraftViewState } from "@comms-hub/contracts";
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
  not_approved: { label: "Not approved", variant: "danger" },
  withdrawn: { label: "Withdrawn", variant: "secondary" },
};

export function DraftStateBadge({ state }: { state: ContractorDraftViewState }) {
  const { label, variant } = STATES[state];
  return <Badge variant={variant}>{label}</Badge>;
}

export interface DraftHandlers {
  /** Puts the text back in the composer and withdraws the draft. */
  readonly onEdit: (draft: ContractorDraftView) => Promise<void>;
  readonly onWithdraw: (draft: ContractorDraftView) => Promise<void>;
}

/** What happened to a draft, in words, and what can still be done with it. */
export function DraftOutcome({
  draft,
  ownerName,
  onEdit,
  onWithdraw,
}: { draft: ContractorDraftView; ownerName: string } & DraftHandlers) {
  const [busy, setBusy] = useState<"edit" | "withdraw" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (action: "edit" | "withdraw", work: DraftHandlers["onEdit"]) => {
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
        </div>
      )}
    </>
  );
}
