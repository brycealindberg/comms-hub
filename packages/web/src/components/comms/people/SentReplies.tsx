import type { ContractorDraft } from "@comms-hub/contracts";
import { useCommsHub } from "@comms-hub/react";
import { useCallback, useState } from "react";

import { FileChips } from "@/components/comms/FileChips";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useHubRefresh } from "@/hooks/use-hub-refresh";

import { formatMoment } from "./peopleMeta";

const SHOWN = 5;

function Outcome({ delivery }: Pick<ContractorDraft, "delivery">) {
  if (delivery?.state === "sent") return null;
  return delivery?.state === "uncertain"
    ? <Badge variant="warning">May not have gone out</Badge>
    : <Badge variant="secondary">On its way</Badge>;
}

/** What this person sent without approval. Nothing is shown until there is something. */
export function SentReplies({ personId }: { personId: string }) {
  const { client } = useCommsHub();
  const [sent, setSent] = useState<readonly ContractorDraft[]>([]);
  const [failed, setFailed] = useState(false);
  const [all, setAll] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const { drafts = [] } = await client.listContractorDrafts?.({ state: "approved" }) ?? {};
      setSent(
        drafts
          .filter((draft) => draft.personId === personId && draft.sentByContractor)
          .sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0)),
      );
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [client, personId]);
  useHubRefresh(refresh, true);

  if (sent.length === 0 && !failed) return null;
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label="Sent without approval">
      <h3 className="text-sm font-semibold">Sent without approval</h3>
      {failed && (
        <div className="flex flex-wrap items-center gap-2 text-sm" role="alert">
          Couldn't load what they sent.
          <Button variant="outline" size="sm" onClick={() => void refresh()}>
            Try again
          </Button>
        </div>
      )}
      <ol className="flex min-w-0 flex-col gap-3">
        {(all ? sent : sent.slice(0, SHOWN)).map((draft) => (
          <li key={draft.id} className="flex min-w-0 flex-col text-sm sm:flex-row sm:gap-3">
            <span className="shrink-0 text-muted-foreground tabular-nums sm:w-40">{formatMoment(draft.decidedAt ?? 0)}</span>
            <span className="flex min-w-0 flex-col items-start gap-1">
              <span className="font-medium break-words">{draft.threadTitle}</span>
              <span dir="auto" className="break-words whitespace-pre-wrap [overflow-wrap:anywhere]">{draft.sentText}</span>
              <FileChips files={draft.files} hrefOf={(id) => client.attachmentUrl(id)} />
              {draft.sentByAiTool && <Badge variant="outline">With their AI tool</Badge>}
              <Outcome delivery={draft.delivery} />
            </span>
          </li>
        ))}
      </ol>
      {sent.length > SHOWN && (
        <Button variant="outline" size="sm" className="self-start" onClick={() => setAll((old) => !old)}>
          {all ? "Show less" : `Show all ${sent.length}`}
        </Button>
      )}
    </section>
  );
}
