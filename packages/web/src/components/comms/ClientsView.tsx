import type { AdapterHealth, ClientRoute, CommsThread } from "@comms-hub/contracts";
import { formatMessagePreview } from "@comms-hub/contracts";
import {
  BriefcaseIcon,
  ChevronRightIcon,
  InboxIcon,
  MailOpenIcon,
  MessageCircleReplyIcon,
  MessagesSquareIcon,
  RefreshCwIcon,
  SearchIcon,
  SparklesIcon,
} from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";

import {
  formatChannelLabel,
  formatChannelShort,
  formatRelativeTime,
  getInitials,
  healthByChannel,
} from "./channelMeta";

export interface ClientsViewProps {
  clients: readonly ClientRoute[];
  threads: readonly CommsThread[];
  channels: readonly AdapterHealth[];
  loading?: boolean;
  organizing?: boolean;
  onOrganize?: () => Promise<void> | void;
  onSyncNow?: () => Promise<void> | void;
  syncing?: boolean;
  onSelectClient: (clientId: string) => void;
  /** Who a message from the hub's own account is from. */
  ownName?: string;
  className?: string;
}

type ClientFilter = "all" | "needs-reply" | "unread";

interface ClientEntry {
  readonly id: string;
  readonly name: string;
  readonly slug: string | null;
  readonly isUnsorted: boolean;
  readonly threads: readonly CommsThread[];
  readonly channels: readonly string[];
  readonly needsReplyCount: number;
  readonly unreadCount: number;
  readonly lastMessageAt: number;
  readonly latestThread: CommsThread | null;
}

function Metric({ icon, label, value }: { icon: ReactNode; label: string; value: number }) {
  return (
    <Card size="sm" className="gap-1">
      <CardContent className="flex min-w-0 flex-col gap-1">
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0">
          {icon}
          <span className="truncate">{label}</span>
        </span>
        <span className="text-2xl font-semibold tracking-tight tabular-nums">{value}</span>
      </CardContent>
    </Card>
  );
}

function ClientCard({
  entry,
  healthMap,
  now,
  ownName,
  onSelect,
}: {
  entry: ClientEntry;
  healthMap: ReadonlyMap<string, AdapterHealth>;
  now: number;
  ownName: string;
  onSelect: () => void;
}) {
  const latest = entry.latestThread;
  const preview = useMemo(() => {
    if (!latest) return null;
    const clean = formatMessagePreview(latest.lastMessagePreview, latest.channel, { maxLength: 140 });
    if (!clean) return null;
    if (latest.lastMessageFromMe) return `${ownName}: ${clean}`;
    if (latest.lastMessageSender && latest.lastMessageSender !== latest.title) {
      return `${latest.lastMessageSender}: ${clean}`;
    }
    return clean;
  }, [latest, ownName]);

  const threadLabel =
    entry.threads.length === 0
      ? "No threads yet"
      : entry.threads.length === 1
        ? "1 thread"
        : `${entry.threads.length} threads`;

  return (
    <button
      type="button"
      onClick={onSelect}
      className="group flex w-full min-w-0 flex-col gap-2.5 rounded-xl bg-card p-3.5 text-left text-card-foreground ring-1 ring-border transition-colors outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <span className="flex min-w-0 items-center gap-3">
        <Avatar className="size-9 shrink-0">
          <AvatarFallback className="text-xs font-medium">
            {entry.isUnsorted ? <InboxIcon className="size-4" /> : getInitials(entry.name)}
          </AvatarFallback>
        </Avatar>

        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-sm font-semibold">{entry.name}</span>
            {entry.lastMessageAt > 0 && (
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                {formatRelativeTime(entry.lastMessageAt, now)}
              </span>
            )}
          </span>
          <span className="min-w-0 truncate text-xs text-muted-foreground">
            {threadLabel}
            {entry.slug && entry.slug !== entry.name.toLowerCase() ? ` · ${entry.slug}` : ""}
          </span>
        </span>

        <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
      </span>

      {preview ? (
        <span className="w-full min-w-0 truncate text-xs text-muted-foreground">
          {latest?.title && latest.title !== entry.name ? (
            <span className="font-medium text-foreground">{latest.title}: </span>
          ) : null}
          {preview}
        </span>
      ) : (
        <span className="w-full min-w-0 truncate text-xs text-muted-foreground">
          No recent conversation activity.
        </span>
      )}

      <span className="flex min-w-0 flex-wrap items-center gap-1.5 pt-0.5">
        {entry.needsReplyCount > 0 && (
          <Badge className="tabular-nums">
            {entry.needsReplyCount === 1 ? "1 needs reply" : `${entry.needsReplyCount} need reply`}
          </Badge>
        )}
        {entry.unreadCount > 0 && (
          <Badge variant="secondary" className="tabular-nums">
            {entry.unreadCount} unread
          </Badge>
        )}
        {entry.channels.map((channelId) => {
          const health = healthMap.get(channelId);
          return (
            <Badge
              key={channelId}
              variant="outline"
              className="shrink-0"
              title={formatChannelLabel(channelId, health)}
            >
              {formatChannelShort(channelId, health)}
            </Badge>
          );
        })}
      </span>
    </button>
  );
}

export function ClientsView({
  clients,
  threads,
  channels,
  loading = false,
  organizing = false,
  onOrganize,
  onSyncNow,
  syncing = false,
  onSelectClient,
  ownName = "You",
  className,
}: ClientsViewProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ClientFilter>("all");
  const healthMap = useMemo(() => healthByChannel(channels), [channels]);
  const now = Date.now();

  const entries = useMemo<ClientEntry[]>(() => {
    const cleanThreads = threads.filter((t) => !t.noiseKind);
    const byId = new Map<string, CommsThread[]>();
    for (const thread of cleanThreads) {
      const key = thread.clientId || "unsorted";
      const list = byId.get(key);
      if (list) list.push(thread);
      else byId.set(key, [thread]);
    }

    const seen = new Set<string>();
    const out: ClientEntry[] = [];

    const buildEntry = (
      id: string,
      name: string,
      slug: string | null,
      isUnsorted: boolean,
    ): ClientEntry => {
      const bucket = [...(byId.get(id) ?? [])].sort((a, b) => b.lastMessageAt - a.lastMessageAt);
      let unreadCount = 0;
      let needsReplyCount = 0;
      const channelSet = new Set<string>();
      for (const t of bucket) {
        channelSet.add(t.channel);
        const snoozed = t.snoozedUntil !== null && t.snoozedUntil > now;
        if (!t.muted && !snoozed) {
          unreadCount += t.unreadCount;
          if (t.needsReply) needsReplyCount += 1;
        }
      }
      const latestThread = bucket[0] ?? null;
      return {
        id,
        name,
        slug,
        isUnsorted,
        threads: bucket,
        channels: [...channelSet],
        needsReplyCount,
        unreadCount,
        lastMessageAt: latestThread?.lastMessageAt ?? 0,
        latestThread,
      };
    };

    for (const client of clients) {
      seen.add(client.id);
      out.push(buildEntry(client.id, client.name, client.slug ?? null, client.id === "unsorted"));
    }

    for (const [id, bucket] of byId.entries()) {
      if (seen.has(id)) continue;
      const isUnsorted = id === "unsorted";
      const name = bucket[0]?.clientName ?? (isUnsorted ? "Unsorted" : id);
      out.push(buildEntry(id, name, null, isUnsorted));
    }

    return out.sort((a, b) => {
      if (a.isUnsorted !== b.isUnsorted) return a.isUnsorted ? 1 : -1;
      if (b.needsReplyCount !== a.needsReplyCount) return b.needsReplyCount - a.needsReplyCount;
      if (b.unreadCount !== a.unreadCount) return b.unreadCount - a.unreadCount;
      if (b.lastMessageAt !== a.lastMessageAt) return b.lastMessageAt - a.lastMessageAt;
      return a.name.localeCompare(b.name);
    });
  }, [clients, threads, now]);

  const totals = useMemo(() => {
    const namedClients = entries.filter((e) => !e.isUnsorted);
    return {
      clientCount: namedClients.length,
      needsReply: entries.reduce((sum, e) => sum + e.needsReplyCount, 0),
      unread: entries.reduce((sum, e) => sum + e.unreadCount, 0),
      threads: entries.reduce((sum, e) => sum + e.threads.length, 0),
    };
  }, [entries]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((entry) => {
      if (filter === "needs-reply" && entry.needsReplyCount === 0) return false;
      if (filter === "unread" && entry.unreadCount === 0) return false;
      if (!q) return true;
      if (entry.name.toLowerCase().includes(q)) return true;
      if (entry.slug?.toLowerCase().includes(q)) return true;
      return entry.threads.some(
        (t) =>
          t.title.toLowerCase().includes(q) ||
          t.lastMessageSender.toLowerCase().includes(q) ||
          t.lastMessagePreview.toLowerCase().includes(q),
      );
    });
  }, [entries, filter, query]);

  const namedFiltered = useMemo(() => filtered.filter((e) => !e.isUnsorted), [filtered]);
  const unsortedEntry = useMemo(() => filtered.find((e) => e.isUnsorted) ?? null, [filtered]);

  return (
    <section className={cn("flex h-full min-h-0 w-full min-w-0 flex-col bg-background", className)}>
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-baseline gap-2">
          <h2 className="min-w-0 truncate text-base font-semibold tracking-tight">Clients</h2>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {totals.clientCount}
          </span>
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div className="relative w-52 max-w-full">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter clients…"
              aria-label="Filter clients"
              className="h-8 pl-8"
            />
          </div>

          <ToggleGroup
            variant="outline"
            size="sm"
            value={[filter]}
            onValueChange={(value: string[]) => {
              const next = value[0];
              if (next === "all" || next === "needs-reply" || next === "unread") {
                setFilter(next);
              }
            }}
            aria-label="Filter clients by status"
          >
            <ToggleGroupItem value="all" className="h-8 px-2.5 whitespace-nowrap">
              All
            </ToggleGroupItem>
            <ToggleGroupItem value="needs-reply" className="h-8 px-2.5 whitespace-nowrap">
              Needs reply
            </ToggleGroupItem>
            <ToggleGroupItem value="unread" className="h-8 px-2.5 whitespace-nowrap">
              Unread
            </ToggleGroupItem>
          </ToggleGroup>

          {onOrganize && (
            <Button
              variant="outline"
              size="sm"
              className="h-8 whitespace-nowrap"
              onClick={() => void onOrganize()}
              disabled={organizing}
            >
              <SparklesIcon className={cn(organizing && "animate-pulse")} />
              {organizing ? "Organizing…" : "Organize"}
            </Button>
          )}

          {onSyncNow && (
            <Button
              variant="outline"
              size="sm"
              className="h-8 whitespace-nowrap"
              onClick={() => void onSyncNow()}
              disabled={syncing}
            >
              <RefreshCwIcon className={cn(syncing && "animate-spin")} />
              Refresh
            </Button>
          )}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex min-w-0 flex-col gap-5 p-4">
          {loading && entries.length === 0 ? (
            <>
              <div className="grid grid-cols-[repeat(2,minmax(0,1fr))] gap-2 md:grid-cols-[repeat(4,minmax(0,1fr))]">
                {Array.from({ length: 4 }, (_, i) => (
                  <Skeleton key={i} className="h-[74px] rounded-xl" />
                ))}
              </div>
              <div className="grid grid-cols-[minmax(0,1fr)] gap-3 lg:grid-cols-[repeat(2,minmax(0,1fr))]">
                {Array.from({ length: 4 }, (_, i) => (
                  <Skeleton key={i} className="h-32 rounded-xl" />
                ))}
              </div>
            </>
          ) : (
            <>
              <div className="grid grid-cols-[repeat(2,minmax(0,1fr))] gap-2 md:grid-cols-[repeat(4,minmax(0,1fr))]">
                <Metric icon={<BriefcaseIcon />} label="Clients" value={totals.clientCount} />
                <Metric icon={<MessageCircleReplyIcon />} label="Needs reply" value={totals.needsReply} />
                <Metric icon={<MailOpenIcon />} label="Unread" value={totals.unread} />
                <Metric icon={<MessagesSquareIcon />} label="Active threads" value={totals.threads} />
              </div>

              {filtered.length === 0 ? (
                <Empty className="py-12">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <BriefcaseIcon />
                    </EmptyMedia>
                    <EmptyTitle>
                      {query || filter !== "all" ? "No matching clients" : "No clients yet"}
                    </EmptyTitle>
                    <EmptyDescription>
                      {query || filter !== "all"
                        ? "Try clearing the filter or searching another name."
                        : "Configured client routes and grouped conversations will appear here."}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <>
                  {namedFiltered.length > 0 && (
                    <section className="flex min-w-0 flex-col gap-2">
                      <h3 className="flex items-center gap-2 text-sm font-semibold [&_svg]:size-4 [&_svg]:text-muted-foreground">
                        <BriefcaseIcon />
                        Client workspaces
                        <span className="text-xs font-normal text-muted-foreground tabular-nums">
                          {namedFiltered.length}
                        </span>
                      </h3>
                      <div className="grid grid-cols-[minmax(0,1fr)] gap-3 lg:grid-cols-[repeat(2,minmax(0,1fr))]">
                        {namedFiltered.map((entry) => (
                          <ClientCard
                            key={entry.id}
                            entry={entry}
                            healthMap={healthMap}
                            now={now}
                            ownName={ownName}
                            onSelect={() => onSelectClient(entry.id)}
                          />
                        ))}
                      </div>
                    </section>
                  )}

                  {unsortedEntry && (
                    <section className="flex min-w-0 flex-col gap-2">
                      <h3 className="flex items-center gap-2 text-sm font-semibold [&_svg]:size-4 [&_svg]:text-muted-foreground">
                        <InboxIcon />
                        Unassigned
                      </h3>
                      <div className="grid grid-cols-[minmax(0,1fr)] gap-3 lg:grid-cols-[repeat(2,minmax(0,1fr))]">
                        <ClientCard
                          entry={unsortedEntry}
                          healthMap={healthMap}
                          now={now}
                          ownName={ownName}
                          onSelect={() => onSelectClient(unsortedEntry.id)}
                        />
                      </div>
                    </section>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
