import type { ContractorDraftView } from "@comms-hub/contracts";

import { formatRelativeTime } from "@/components/comms/channelMeta";
import { FileChips } from "@/components/comms/FileChips";

import { DraftOutcome, DraftStateBadge, type DraftHandlers } from "./draftState";

/** Drafts at the end of a conversation. They look like an own message, with a dashed edge until they are sent. */
export function PendingDrafts({
  drafts,
  ownerName,
  ...handlers
}: { drafts: readonly ContractorDraftView[]; ownerName: string } & DraftHandlers) {
  return (
    <ul className="flex min-w-0 flex-col gap-3" aria-label="Your drafts">
      {drafts.map((draft) => (
        <li key={draft.id} className="flex min-w-0 flex-col items-end">
          <div className="flex w-fit max-w-[94%] min-w-0 flex-col gap-2 rounded-2xl rounded-br-sm border border-dashed border-input bg-card px-3 py-2 text-sm break-words [overflow-wrap:anywhere] sm:max-w-[80%]">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <strong className="text-foreground">{draft.sentByMe ? "Your reply" : "Your draft"}</strong>
              <time className="tabular-nums">{formatRelativeTime(draft.createdAt)}</time>
              <DraftStateBadge draft={draft} canSend={handlers.onSend !== null} />
            </div>
            {draft.text.trim() && <p dir="auto" className="whitespace-pre-wrap">{draft.text}</p>}
            <FileChips files={draft.files} />
            <DraftOutcome draft={draft} ownerName={ownerName} {...handlers} />
          </div>
        </li>
      ))}
    </ul>
  );
}
