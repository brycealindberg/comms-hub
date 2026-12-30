import type { ContractorDraftView, ContractorSendCheck } from "@comms-hub/contracts";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/** Why a reply did not go out yet. */
export type SendStop =
  | {
      readonly kind: "confirm";
      readonly draft: ContractorDraftView;
      /** The address that was on the screen. A reply that would now go to another one is refused. */
      readonly recipient: string | undefined;
      readonly checks: readonly ContractorSendCheck[];
      /** The ones before it, so they are not asked again. */
      readonly confirmed: readonly ContractorSendCheck[];
    }
  | { readonly kind: "owner" }
  /** It can have gone out. */
  | { readonly kind: "no-answer" }
  | { readonly kind: "error"; readonly message: string };

const checkText = (check: ContractorSendCheck, ownerName: string): string => ({
  raceOk: "There is a message in this conversation that came after you wrote this. Read it first.",
  resendOk: "The same text went out here a short time ago.",
  moneyOk: "It mentions money or a promise. Make sure every number is right.",
  overrideReason: `It is long, or it has wording ${ownerName} does not use.`,
  ownName: `Your name is in it, but it goes out as ${ownerName}.`,
})[check];

export function SendDialog({
  stop,
  ownerName,
  onClose,
  onConfirm,
}: {
  stop: SendStop | null;
  ownerName: string;
  onClose: () => void;
  onConfirm: (stop: SendStop & { kind: "confirm" }) => Promise<unknown>;
}) {
  // Kept while the window closes, so its text does not disappear first.
  const [shown, setShown] = useState(stop);
  const [sending, setSending] = useState(false);
  if (stop && stop !== shown) setShown(stop);

  const confirm = async (confirmed: SendStop & { kind: "confirm" }) => {
    setSending(true);
    await onConfirm(confirmed);
    setSending(false);
  };

  return (
    <Dialog open={stop !== null} onOpenChange={(open) => !open && !sending && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            {shown?.kind === "confirm" ? "Check this before it goes out"
              : shown?.kind === "owner" ? `${ownerName} has to send this one`
              : shown?.kind === "no-answer" ? "It may have gone out" : "It did not go out"}
          </DialogTitle>
          <DialogDescription className="break-words">
            {shown?.kind === "confirm" ? "It has not been sent yet."
              : shown?.kind === "owner" ? `One of the send checks needs ${ownerName}. Your reply is saved and waits for them.`
              : shown?.kind === "no-answer"
                ? "The hub did not answer. Look at this reply under Drafts before you write it again."
              : shown?.message}
          </DialogDescription>
        </DialogHeader>
        {shown?.kind === "confirm" && (
          <ul className="flex min-w-0 list-disc flex-col gap-1 pl-5">
            {shown.checks.map((check) => <li key={check}>{checkText(check, ownerName)}</li>)}
          </ul>
        )}
        <DialogFooter>
          <Button variant={shown?.kind === "confirm" ? "outline" : "default"} disabled={sending} onClick={onClose}>
            {shown?.kind === "confirm" ? "Not now" : "OK"}
          </Button>
          {shown?.kind === "confirm" && (
            <Button disabled={sending} onClick={() => void confirm(shown)}>
              {sending ? "Sending…" : "Send anyway"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
