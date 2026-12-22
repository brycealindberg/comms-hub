import type { AdapterHealth, DigestItem, DigestResponse } from "@comms-hub/contracts";
import { formatMessagePreview } from "@comms-hub/contracts";
import { useDigest } from "@comms-hub/react";
import {
  AlertTriangleIcon,
  BellIcon,
  CircleDollarSignIcon,
  CoffeeIcon,
  FilterXIcon,
  MessageCircleReplyIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  UsersIcon,
} from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";

import {
  formatChannelLabel,
  formatChannelShort,
  formatRelativeTime,
  formatStatusLabel,
  healthByChannel,
} from "./channelMeta";
import { getDecisionBadgeMeta } from "./decisionMeta";

export interface DigestViewProps {
  channels: readonly AdapterHealth[];
  onSelectThread: (threadId: string) => void;
  className?: string;
}

const WINDOWS = [6, 12, 24, 48, 72] as const;

type FreshnessStatus = DigestResponse["channels"][string]["status"];

function freshnessVariant(status: FreshnessStatus, stale: boolean) {
  if (status === "error" || status === "disconnected") return "danger" as const;
  if (stale || status === "degraded") return "warning" as const;
  return "success" as const;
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

function DigestCard({
  item,
  health,
  now,
  onSelect,
}: {
  item: DigestItem;
  health: AdapterHealth | undefined;
  now: number;
  onSelect: () => void;
}) {
  const text = useMemo(
    () => formatMessagePreview(item.text, item.channel, { maxLength: 200 }),
    [item.text, item.channel],
  );
  const decisionBadge = getDecisionBadgeMeta(item.decision);
  return (
    <button
      type="button"
      onClick={onSelect}
      className="flex w-full min-w-0 flex-col gap-1.5 rounded-xl bg-card p-3 text-left text-card-foreground ring-1 ring-border transition-colors outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <span className="flex min-w-0 items-center gap-2">
        <Badge variant="outline" className="shrink-0" title={formatChannelLabel(item.channel, health)}>
          {formatChannelShort(item.channel, health)}
        </Badge>
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{item.sender || item.label}</span>
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {formatRelativeTime(item.ts, now)}
        </span>
      </span>
      {item.label && item.label !== item.sender && (
        <span className="min-w-0 truncate text-xs text-muted-foreground">
          {item.isGroup ? "in " : ""}
          {item.label}
          {item.workspace ? ` · ${item.workspace}` : ""}
        </span>
      )}
      <span className="line-clamp-2 min-w-0 text-sm break-words text-foreground">{text}</span>
      {item.decision?.reason && (
        <span className="min-w-0 truncate text-xs text-muted-foreground">{item.decision.reason}</span>
      )}
      {(decisionBadge || item.money || item.dnc || item.isMention || item.unreadCount > 0 || item.project) && (
        <span className="flex min-w-0 flex-wrap items-center gap-1">
          {decisionBadge && <Badge variant={decisionBadge.variant}>{decisionBadge.label}</Badge>}
          {item.money && (
            <Badge variant="warning">
              <CircleDollarSignIcon />
              Money
            </Badge>
          )}
          {item.dnc && (
            <Badge variant="danger">
              <ShieldAlertIcon />
              DNC
            </Badge>
          )}
          {item.isMention && <Badge variant="secondary">Mention</Badge>}
          {item.unreadCount > 0 && (
            <Badge variant="secondary" className="tabular-nums">
              {item.unreadCount} unread
            </Badge>
          )}
          {item.project && (
            <Badge variant="outline" className="max-w-40 truncate">
              {item.project}
            </Badge>
          )}
        </span>
      )}
    </button>
  );
}

function Section({
  title,
  icon,
  items,
  healthMap,
  now,
  onSelectThread,
}: {
  title: string;
  icon: ReactNode;
  items: readonly DigestItem[];
  healthMap: ReadonlyMap<string, AdapterHealth>;
  now: number;
  onSelectThread: (threadId: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h3 className="flex items-center gap-2 text-sm font-semibold [&_svg]:size-4 [&_svg]:text-muted-foreground">
        {icon}
        {title}
        <span className="text-xs font-normal text-muted-foreground tabular-nums">{items.length}</span>
      </h3>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-2 lg:grid-cols-[repeat(2,minmax(0,1fr))]">
        {items.map((item) => (
          <DigestCard
            key={`${item.hubThreadId}:${item.ts}`}
            item={item}
            health={healthMap.get(item.channel)}
            now={now}
            onSelect={() => onSelectThread(item.hubThreadId)}
          />
        ))}
      </div>
    </section>
  );
}

export function DigestView({ channels, onSelectThread, className }: DigestViewProps) {
  const [hours, setHours] = useState<number>(24);
  const [includeGroups, setIncludeGroups] = useState(true);
  const { digest, loading, error, refresh } = useDigest({ hours, includeGroups });
  const healthMap = useMemo(() => healthByChannel(channels), [channels]);
  const now = digest?.generatedAt ?? Date.now();

  const skipped = digest ? digest.skipped.automated + digest.skipped.quiet_rooms : 0;
  const freshness = digest ? Object.entries(digest.channels) : [];
  const isEmpty =
    digest !== null &&
    digest.items.length === 0 &&
    digest.alerts.length === 0 &&
    digest.groups.length === 0;

  return (
    <section className={cn("flex h-full min-h-0 w-full min-w-0 flex-col bg-background", className)}>
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <h2 className="min-w-0 truncate text-base font-semibold tracking-tight">Digest</h2>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <ToggleGroup
            variant="outline"
            size="sm"
            value={[String(hours)]}
            onValueChange={(value: string[]) => {
              const next = Number(value[0]);
              if (Number.isFinite(next) && next > 0) setHours(next);
            }}
            aria-label="Digest window"
          >
            {WINDOWS.map((w) => (
              <ToggleGroupItem key={w} value={String(w)} className="h-8 px-2.5 tabular-nums">
                {w}h
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Label className="flex h-8 items-center gap-2 text-sm font-normal whitespace-nowrap">
            <Switch checked={includeGroups} onCheckedChange={(checked: boolean) => setIncludeGroups(checked)} />
            Include groups
          </Label>
          <Button variant="outline" size="sm" className="h-8" onClick={() => void refresh()} disabled={loading}>
            <RefreshCwIcon className={cn(loading && "animate-spin")} />
            Refresh
          </Button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex min-w-0 flex-col gap-5 p-4">
          {error && (
            <Alert variant="destructive">
              <AlertTriangleIcon />
              <AlertTitle>Couldn't load the digest</AlertTitle>
              <AlertDescription>{error.message}</AlertDescription>
            </Alert>
          )}

          {loading && !digest ? (
            <>
              <div className="grid grid-cols-[repeat(2,minmax(0,1fr))] gap-2 md:grid-cols-[repeat(4,minmax(0,1fr))]">
                {Array.from({ length: 4 }, (_, i) => (
                  <Skeleton key={i} className="h-[74px] rounded-xl" />
                ))}
              </div>
              <div className="flex flex-col gap-2">
                {Array.from({ length: 4 }, (_, i) => (
                  <Skeleton key={i} className="h-24 rounded-xl" />
                ))}
              </div>
            </>
          ) : digest ? (
            <>
              <div className="grid grid-cols-[repeat(2,minmax(0,1fr))] gap-2 md:grid-cols-[repeat(4,minmax(0,1fr))]">
                <Metric icon={<MessageCircleReplyIcon />} label="Direct asks" value={digest.items.length} />
                <Metric icon={<BellIcon />} label="Alerts" value={digest.alerts.length} />
                <Metric icon={<UsersIcon />} label="Group activity" value={digest.groupCount} />
                <Metric icon={<FilterXIcon />} label="Skipped noise" value={skipped} />
              </div>

              {freshness.length > 0 && (
                <div className="flex min-w-0 flex-wrap items-center gap-1.5" aria-label="Channel freshness">
                  {freshness.map(([id, info]) => {
                    const health = healthMap.get(id);
                    return (
                      <span
                        key={id}
                        className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md border border-border bg-card px-2 text-xs"
                        title={info.error ?? undefined}
                      >
                        <span className="font-medium whitespace-nowrap">{formatChannelLabel(id, health)}</span>
                        <span className="text-muted-foreground tabular-nums">
                          {formatRelativeTime(info.lastSyncAt, now)}
                        </span>
                        {(info.stale || info.status !== "connected") && (
                          <Badge variant={freshnessVariant(info.status, info.stale)}>
                            {info.stale ? "Stale" : formatStatusLabel(info.status)}
                          </Badge>
                        )}
                      </span>
                    );
                  })}
                </div>
              )}

              {isEmpty ? (
                <Empty className="py-12">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <CoffeeIcon />
                    </EmptyMedia>
                    <EmptyTitle>Inbox clear</EmptyTitle>
                    <EmptyDescription>Nothing needs you in the last {digest.windowHours}h.</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <>
                  <Section
                    title="Needs Reply"
                    icon={<MessageCircleReplyIcon />}
                    items={digest.items}
                    healthMap={healthMap}
                    now={now}
                    onSelectThread={onSelectThread}
                  />
                  <Section
                    title="Alerts"
                    icon={<BellIcon />}
                    items={digest.alerts}
                    healthMap={healthMap}
                    now={now}
                    onSelectThread={onSelectThread}
                  />
                  <Section
                    title="Group Activity"
                    icon={<UsersIcon />}
                    items={digest.groups}
                    healthMap={healthMap}
                    now={now}
                    onSelectThread={onSelectThread}
                  />
                </>
              )}
            </>
          ) : null}
        </div>
      </div>
    </section>
  );
}
