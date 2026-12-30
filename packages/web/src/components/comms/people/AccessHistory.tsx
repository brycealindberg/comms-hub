import type { ContractorChange } from "@comms-hub/contracts";
import { useState } from "react";

import { Button } from "@/components/ui/button";

import { describeChange, formatMoment, groupChanges } from "./peopleMeta";

const SHOWN = 5;

export function AccessHistory({ changes }: { changes: readonly ContractorChange[] }) {
  const [all, setAll] = useState(false);
  const groups = groupChanges(changes);
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h3 className="text-sm font-semibold">History</h3>
      {groups.length === 0 ? (
        <p className="text-sm text-muted-foreground">No changes yet.</p>
      ) : (
        <ol className="flex min-w-0 flex-col gap-2">
          {(all ? groups : groups.slice(0, SHOWN)).map((group) => (
            <li key={group[0]?.id} className="flex min-w-0 flex-col text-sm sm:flex-row sm:gap-3">
              <span className="shrink-0 text-muted-foreground tabular-nums sm:w-40">
                {formatMoment(group[0]?.at ?? 0)}
              </span>
              <span className="min-w-0 break-words">{describeChange(group)}</span>
            </li>
          ))}
        </ol>
      )}
      {groups.length > SHOWN && (
        <Button variant="outline" size="sm" className="self-start" onClick={() => setAll((old) => !old)}>
          {all ? "Show less" : `Show all ${groups.length}`}
        </Button>
      )}
    </section>
  );
}
