import type { ContractorThreadOption } from "@comms-hub/contracts";
import type { ReactNode } from "react";

import { Badge } from "@/components/ui/badge";

import { formatChannelLabel, formatRelativeTime } from "../channelMeta";
import { previewLine } from "./peopleMeta";

/** The title, channel, last message and its time, so that the owner recognises the conversation. */
export function ThreadOptionText({ option, children }: { option: ContractorThreadOption; children?: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-1">
      <span className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 truncate text-sm font-medium">{option.title || "Untitled conversation"}</span>
        <Badge variant="outline">{formatChannelLabel(option.channel)}</Badge>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">
          {formatRelativeTime(option.lastMessageAt)}
        </span>
      </span>
      <span dir="auto" className="min-w-0 truncate text-sm font-normal text-muted-foreground">
        {previewLine(option)}
      </span>
      {children}
    </span>
  );
}
