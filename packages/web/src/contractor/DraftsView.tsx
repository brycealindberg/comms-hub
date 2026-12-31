import type { CommsThread, ContractorDraftView } from "@comms-hub/contracts";
import { PencilLineIcon } from "lucide-react";
import { useMemo } from "react";

import { formatChannelLabel, formatRelativeTime } from "@/components/comms/channelMeta";
import { FileChips } from "@/components/comms/FileChips";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";

import { DraftOutcome, DraftStateBadge, type DraftHandlers } from "./draftState";

function DraftCard({
  draft,
  thread,
  ownerName,
  onOpen,
  ...handlers
}: {
  draft: ContractorDraftView;
  thread: CommsThread | undefined;
  ownerName: string;
  onOpen: () => void;
} & DraftHandlers) {
  return (
    <Card role="article" aria-label={`Draft for ${thread?.title ?? "a conversation"}`}>
      <CardHeader>
        <h4 className="line-clamp-2 min-w-0 text-base leading-snug font-medium break-words">
          {thread?.title ?? "A conversation that is no longer shared with you"}
        </h4>
        <CardDescription>
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <DraftStateBadge draft={draft} canSend={handlers.onSend !== null} />
            {thread && <Badge variant="outline">{formatChannelLabel(thread.channel)}</Badge>}
            {thread?.clientName && <span className="min-w-0 truncate">{thread.clientName}</span>}
            <span className="tabular-nums">{formatRelativeTime(draft.createdAt)}</span>
          </span>
        </CardDescription>
        {thread && (
          <CardAction>
            <Button variant="outline" size="sm" onClick={onOpen}>
              Open conversation
            </Button>
          </CardAction>
        )}
      </CardHeader>
      <CardContent>
        <div className="flex min-w-0 flex-col gap-3">
          {draft.text.trim() && (
            <p dir="auto" className="rounded-lg bg-muted p-3 text-sm break-words whitespace-pre-wrap">
              {draft.text}
            </p>
          )}
          <FileChips files={draft.files} />
          <DraftOutcome draft={draft} ownerName={ownerName} {...handlers} />
        </div>
      </CardContent>
    </Card>
  );
}

export function DraftsView({
  drafts,
  threads,
  ownerName,
  loading,
  onOpenThread,
  ...handlers
}: {
  drafts: readonly ContractorDraftView[];
  threads: readonly CommsThread[];
  ownerName: string;
  loading: boolean;
  onOpenThread: (threadId: string) => void;
} & DraftHandlers) {
  const canSend = handlers.onSend !== null;
  const groups = useMemo(() => {
    const newestFirst = [...drafts].sort((a, b) => b.createdAt - a.createdAt);
    return [
      { title: canSend ? "Not sent yet" : "Waiting for approval", drafts: newestFirst.filter((draft) => draft.state === "waiting") },
      { title: "Earlier", drafts: newestFirst.filter((draft) => draft.state !== "waiting") },
    ].filter((group) => group.drafts.length > 0);
  }, [drafts, canSend]);

  return (
    <section className="flex h-full min-h-0 w-full min-w-0 flex-col bg-background">
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <h2 className="min-w-0 truncate text-base font-semibold tracking-tight">Drafts</h2>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-6 p-4">
          {loading ? (
            <Skeleton className="h-64" />
          ) : (
            groups.map((group) => (
              <section key={group.title} className="flex min-w-0 flex-col gap-3">
                <h3 className="flex items-center gap-2 text-sm font-semibold">
                  {group.title}
                  <span className="text-xs font-normal text-muted-foreground tabular-nums">{group.drafts.length}</span>
                </h3>
                {group.drafts.map((draft) => (
                  <DraftCard
                    key={draft.id}
                    draft={draft}
                    thread={threads.find((thread) => thread.id === draft.threadId)}
                    ownerName={ownerName}
                    onOpen={() => onOpenThread(draft.threadId)}
                    {...handlers}
                  />
                ))}
              </section>
            ))
          )}
          {!loading && drafts.length === 0 && (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <PencilLineIcon />
                </EmptyMedia>
                <EmptyTitle>No drafts yet</EmptyTitle>
                <EmptyDescription>
                  {canSend
                    ? "Replies that you or your AI tools saved wait here until you send them."
                    : `Write a reply in a conversation. It waits here until ${ownerName} approves it.`}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </div>
      </div>
    </section>
  );
}
