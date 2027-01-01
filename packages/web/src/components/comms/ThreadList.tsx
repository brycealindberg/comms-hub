import type { AdapterHealth, CommsThread } from "@comms-hub/contracts";
import { formatMessagePreview } from "@comms-hub/contracts";
import {
  ArrowLeftIcon,
  BellOffIcon,
  ClockIcon,
  InboxIcon,
  Rows3Icon,
  Rows2Icon,
  RefreshCwIcon,
  SearchIcon,
  SparklesIcon,
  UsersIcon,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";

import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

import {
  formatChannelLabel,
  formatChannelShort,
  formatRelativeTime,
  getInitials,
  healthByChannel,
} from "./channelMeta";
import { threadOffsets, threadWindow, windowThreshold } from "./threadWindow";
import { getDecisionBadgeMeta, shouldShowListDecisionBadge } from "./decisionMeta";

export interface ThreadListProps {
  threads: readonly CommsThread[];
  channels: readonly AdapterHealth[];
  selectedThreadId: string | null;
  onSelectThread: (threadId: string) => void;
  selectedChannel: string | null;
  onSelectChannel: (channel: string | null) => void;
  showNoise: boolean;
  onToggleShowNoise?: () => void;
  loading?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  error?: Error | null;
  onRetry?: () => void;
  globalNavigation?: boolean;
  organizing?: boolean;
  onOrganize?: () => Promise<void> | void;
  onSyncNow?: () => Promise<void> | void;
  syncing?: boolean;
  title: string;
  onBack?: () => void;
  backLabel?: string;
  emptyMessage?: string;
  /** Who a message from the hub's own account is from. */
  ownName?: string;
  /** More badges for a row. */
  renderBadges?: (thread: CommsThread) => ReactNode;
  className?: string;
}

function formatNoiseKind(kind: string): string {
  const text = kind.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function hasLabel(thread: CommsThread, label: string): boolean {
  return (thread.labels ?? []).some((l) => l.toLowerCase() === label);
}

function ThreadRow({
  thread,
  position,
  total,
  health,
  active,
  compact,
  showNoise,
  now,
  ownName,
  badges,
  onSelect,
}: {
  thread: CommsThread;
  position: number;
  total: number;
  health: AdapterHealth | undefined;
  active: boolean;
  compact: boolean;
  showNoise: boolean;
  now: number;
  ownName: string;
  badges: ReactNode;
  onSelect: () => void;
}) {
  const snoozed = thread.snoozedUntil !== null && thread.snoozedUntil > now;
  const vip = hasLabel(thread, "vip");
  const dnc = hasLabel(thread, "dnc");
  const cleanPreview = useMemo(
    () => formatMessagePreview(thread.lastMessagePreview, thread.channel, { maxLength: 160 }),
    [thread.lastMessagePreview, thread.channel],
  );
  const preview = thread.lastMessageFromMe
    ? `${ownName}: ${cleanPreview}`
    : thread.isGroup && thread.lastMessageSender
      ? `${thread.lastMessageSender}: ${cleanPreview}`
      : cleanPreview;
  const unread = thread.unreadCount > 0;
  const decisionBadge = shouldShowListDecisionBadge(thread.decision)
    ? getDecisionBadgeMeta(thread.decision)
    : null;
  const decisionReason = thread.decision?.reason?.trim() || null;

  return (
    <li role="option" aria-posinset={position} aria-setsize={total} aria-selected={active} id={`thread-${thread.id}`}>
      <button
        type="button"
        onClick={onSelect}
        tabIndex={-1}
        data-thread-id={thread.id}
        className={cn(
          "flex min-h-[68px] w-full min-w-0 items-start gap-3 rounded-lg px-3 py-2.5 text-left transition-colors outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50",
          compact && "min-h-12 gap-2 py-1.5",
          active && "bg-accent text-accent-foreground hover:bg-accent",
        )}
      >
        <div className="relative shrink-0">
          <Avatar>
            <AvatarFallback className="text-xs font-medium">
              {thread.isGroup ? <UsersIcon className="size-4" /> : getInitials(thread.title)}
            </AvatarFallback>
          </Avatar>
          <span
            className="absolute -right-1.5 -bottom-1 inline-flex h-4 min-w-4 items-center justify-center rounded border border-border bg-background px-0.5 text-[9px] leading-none font-semibold text-foreground"
            title={formatChannelLabel(thread.channel, health)}
          >
            {formatChannelShort(thread.channel, health)}
          </span>
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className={cn("min-w-0 flex-1 truncate text-sm", unread ? "font-semibold" : "font-medium")}>
              {thread.title || "Untitled thread"}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {formatRelativeTime(thread.lastMessageAt, now)}
            </span>
          </div>
          <p className="min-w-0 truncate text-xs text-muted-foreground">{preview || "No messages yet"}</p>
          {!compact && decisionReason && (
            <p className="min-w-0 truncate text-[11px] text-muted-foreground/85" title={decisionReason}>
              {decisionReason}
            </p>
          )}
          <div className="flex min-w-0 flex-wrap items-center gap-1 pt-0.5">
            {decisionBadge ? (
              <Badge variant={decisionBadge.variant}>{decisionBadge.label}</Badge>
            ) : (
              thread.needsReply && <Badge>Needs reply</Badge>
            )}
            {unread && (
              <Badge variant="secondary" className="tabular-nums" aria-label={`${thread.unreadCount} unread`}>
                {thread.unreadCount}
              </Badge>
            )}
            {badges}
            {vip && <Badge variant="warning">VIP</Badge>}
            {dnc && <Badge variant="danger">DNC</Badge>}
            {thread.contactRole && (
              <Badge variant="outline" className="max-w-32 truncate">
                {thread.contactRoleTitle ?? thread.contactRole}
              </Badge>
            )}
            {showNoise && thread.noiseKind && (
              <Badge variant="outline">{formatNoiseKind(thread.noiseKind)}</Badge>
            )}
            {snoozed && (
              <ClockIcon className="size-3.5 text-muted-foreground" aria-label="Snoozed" />
            )}
            {thread.muted && (
              <BellOffIcon className="size-3.5 text-muted-foreground" aria-label="Muted" />
            )}
          </div>
        </div>
      </button>
    </li>
  );
}

export function ThreadList({
  threads,
  channels,
  selectedThreadId,
  onSelectThread,
  selectedChannel,
  onSelectChannel,
  showNoise,
  onToggleShowNoise,
  loading = false,
  loadingMore,
  onLoadMore,
  error,
  onRetry,
  globalNavigation,
  organizing = false,
  onOrganize,
  onSyncNow,
  syncing = false,
  title,
  onBack,
  backLabel = "Back",
  emptyMessage = "You're all caught up.",
  ownName = "You",
  renderBadges,
  className,
}: ThreadListProps) {
  const [compact, setCompact] = useState(false);
  const [filter, setFilter] = useState("");
  const listRef = useRef<HTMLUListElement>(null);
  const healthMap = useMemo(() => healthByChannel(channels), [channels]);
  const now = Date.now();

  const unreadByChannel = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of threads) counts.set(t.channel, (counts.get(t.channel) ?? 0) + t.unreadCount);
    return counts;
  }, [threads]);

  const pillChannels = useMemo(() => {
    const ids = new Set(channels.map((ch) => ch.channel as string));
    for (const t of threads) ids.add(t.channel);
    return [...ids];
  }, [channels, threads]);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return threads.filter((t) => {
      if (selectedChannel && t.channel !== selectedChannel) return false;
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        t.lastMessagePreview.toLowerCase().includes(q) ||
        t.lastMessageSender.toLowerCase().includes(q) ||
        (t.clientName ?? "").toLowerCase().includes(q)
      );
    });
  }, [threads, selectedChannel, filter]);

  const viewport = useRef<HTMLDivElement>(null);
  const windowed = visible.length > windowThreshold;
  const heights = useMemo(() => new Map<string, number>(), [compact, selectedChannel, title]);
  const [revision, setRevision] = useState(0);
  const offsets = useMemo(() => windowed ? threadOffsets(visible, heights, compact) : [],
    [windowed, visible, heights, compact, revision]);
  const [range, setRange] = useState({ start: 0, end: 24 });
  const start = windowed ? Math.min(range.start, visible.length - 1) : 0;
  const end = windowed ? Math.min(range.end, visible.length) : visible.length;
  const rendered = windowed ? visible.slice(start, end) : visible;

  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0;
  }, [filter, selectedChannel, title]);

  useLayoutEffect(() => {
    const pane = viewport.current;
    if (!pane || !windowed) return;
    function update() {
      if (!pane) return;
      const next = threadWindow(offsets, pane.scrollTop, pane.clientHeight);
      setRange(prev => prev.start === next.start && prev.end === next.end ? prev : next);
    }
    update();
    const observer = new ResizeObserver(update);
    observer.observe(pane);
    pane.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      pane.removeEventListener("scroll", update);
    };
  }, [windowed, offsets]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!windowed || !list) return;
    const observer = new ResizeObserver(entries => {
      let changed = false;
      for (const { target, contentRect } of entries) {
        const id = target.id.slice("thread-".length);
        if (contentRect.height > 0 && heights.get(id) !== contentRect.height) {
          heights.set(id, contentRect.height);
          changed = true;
        }
      }
      if (changed) setRevision(v => v + 1);
    });
    for (const row of list.children) observer.observe(row);
    return () => observer.disconnect();
  }, [windowed, start, end, visible, heights]);

  const move = useCallback(
    (delta: number) => {
      if (visible.length === 0) return;
      const idx = visible.findIndex((t) => t.id === selectedThreadId);
      const next = idx === -1 ? (delta > 0 ? 0 : visible.length - 1) : idx + delta;
      const clamped = Math.max(0, Math.min(visible.length - 1, next));
      const target = visible[clamped];
      if (!target) return;
      onSelectThread(target.id);
      const pane = viewport.current;
      if (pane && windowed && (clamped < start || clamped >= end)) {
        pane.scrollTop = offsets[clamped]!;
        setRange(threadWindow(offsets, pane.scrollTop, pane.clientHeight));
        return;
      }
      listRef.current
        ?.querySelector(`[data-thread-id="${CSS.escape(target.id)}"]`)
        ?.scrollIntoView({ block: "nearest" });
    },
    [visible, selectedThreadId, onSelectThread, windowed, start, end, offsets],
  );

  useEffect(() => {
    if (!globalNavigation) return;
    function navigate(event: KeyboardEvent) {
      if (event.key !== "j" && event.key !== "k") return;
      if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey ||
          document.querySelector('[role="dialog"], [role="menu"], [data-popup-open]') ||
          (event.target instanceof HTMLElement && (event.target.isContentEditable ||
            event.target.closest('input, textarea, select, [role="textbox"], [role="combobox"]')))) return;
      event.preventDefault();
      move(event.key === "j" ? 1 : -1);
    }
    window.addEventListener("keydown", navigate);
    return () => window.removeEventListener("keydown", navigate);
  }, [globalNavigation, move]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLUListElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "j" || event.key === "ArrowDown") {
      event.preventDefault();
      move(1);
    } else if (event.key === "k" || event.key === "ArrowUp") {
      event.preventDefault();
      move(-1);
    }
  };

  return (
    <section className={cn("flex h-full min-h-0 w-full min-w-0 flex-col bg-background", className)}>
      <header className="sticky top-0 z-10 flex flex-col gap-2 border-b border-border bg-background px-3 pt-3 pb-2">
        <div className="flex min-w-0 items-center gap-2">
          {onBack && (
            <Button
              variant="ghost"
              size="icon"
              className="size-8 shrink-0"
              onClick={onBack}
              aria-label={`Back to ${backLabel}`}
              title={`Back to ${backLabel}`}
            >
              <ArrowLeftIcon className="size-4" />
            </Button>
          )}
          <h2 className="min-w-0 truncate text-base font-semibold tracking-tight">{title}</h2>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{visible.length}</span>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="icon"
              aria-label="Compact thread list"
              title={compact ? "Use comfortable spacing" : "Use compact spacing"}
              aria-pressed={compact}
              onClick={() => setCompact(!compact)}
            >
              {compact ? <Rows2Icon /> : <Rows3Icon />}
            </Button>
            {onToggleShowNoise && (
              <Button
                variant={showNoise ? "secondary" : "ghost"}
                size="sm"
                className="h-8"
                onClick={onToggleShowNoise}
                aria-pressed={showNoise}
              >
                <BellOffIcon />
                <span className="hidden sm:inline">Noise</span>
              </Button>
            )}
            {onOrganize && (
              <Button
                variant="ghost"
                size="sm"
                className="h-8"
                onClick={() => void onOrganize()}
                aria-label={organizing ? "Organizing" : "Organize"}
                disabled={organizing}
              >
                <SparklesIcon className={cn(organizing && "animate-pulse")} />
                <span className="hidden sm:inline">{organizing ? "Organizing…" : "Organize"}</span>
              </Button>
            )}
            {onSyncNow && (
              <Button
                variant="ghost"
                size="icon"
                onClick={() => void onSyncNow()}
                disabled={syncing}
                aria-label="Sync now"
              >
                <RefreshCwIcon className={cn(syncing && "animate-spin")} />
              </Button>
            )}
          </div>
        </div>

        <div className="relative">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter threads…"
            aria-label="Filter threads"
            className="h-8 pl-8"
          />
        </div>

        {pillChannels.length > 0 && (
          <div
            className="-mx-3 flex min-w-0 gap-1.5 overflow-x-auto px-3 pb-0.5 [scrollbar-width:none]"
            role="toolbar"
            aria-label="Filter by channel"
          >
            <Button
              variant={selectedChannel === null ? "secondary" : "ghost"}
              size="sm"
              className="h-8 shrink-0"
              aria-pressed={selectedChannel === null}
              onClick={() => onSelectChannel(null)}
            >
              All
            </Button>
            {pillChannels.map((id) => {
              const health = healthMap.get(id);
              const unread = unreadByChannel.get(id) ?? 0;
              const active = selectedChannel === id;
              return (
                <Button
                  key={id}
                  variant={active ? "secondary" : "ghost"}
                  size="sm"
                  className="h-8 shrink-0"
                  aria-pressed={active}
                  title={formatChannelLabel(id, health)}
                  onClick={() => onSelectChannel(active ? null : id)}
                >
                  {formatChannelShort(id, health)}
                  {unread > 0 && (
                    <Badge variant="default" className="h-4 min-w-4 px-1 text-[10px] tabular-nums">
                      {unread}
                    </Badge>
                  )}
                </Button>
              );
            })}
          </div>
        )}
      </header>

      <div ref={viewport} className="min-h-0 flex-1 overflow-y-auto">
        {error && (
          <div role="alert" className="p-3 text-sm [overflow-wrap:anywhere]">
            {error.message}
            <Button variant="outline" onClick={onRetry}>Retry</Button>
          </div>
        )}
        {loading && threads.length === 0 ? (
          <div className="flex flex-col gap-1 p-2" aria-busy="true" aria-label="Loading threads">
            {Array.from({ length: 7 }, (_, i) => (
              <div key={i} className="flex min-h-[68px] items-start gap-3 px-3 py-2.5">
                <Skeleton className="size-8 shrink-0 rounded-full" />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <Skeleton className="h-3.5 w-2/5" />
                  <Skeleton className="h-3 w-4/5" />
                </div>
              </div>
            ))}
          </div>
        ) : visible.length === 0 ? !error && !onLoadMore && (
          <Empty className="h-full">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <InboxIcon />
              </EmptyMedia>
              <EmptyTitle>{filter || selectedChannel ? "No matching threads" : "Nothing here"}</EmptyTitle>
              <EmptyDescription>
                {filter || selectedChannel ? "Try another filter or channel." : emptyMessage}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ul
            ref={listRef}
            role="listbox"
            aria-label={title}
            aria-activedescendant={rendered.some(t => t.id === selectedThreadId) ? `thread-${selectedThreadId}` : undefined}
            tabIndex={0}
            onKeyDown={onKeyDown}
            style={windowed ? {
              "--thread-before": `${offsets[start]}px`,
              "--thread-after": `${offsets[visible.length]! - offsets[end]!}px`,
            } as CSSProperties : undefined}
            className="flex flex-col gap-0.5 px-2 thread-window outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
          >
            {rendered.map((thread, index) => (
              <ThreadRow
                key={thread.id}
                thread={thread}
                position={start + index + 1}
                total={visible.length}
                health={healthMap.get(thread.channel)}
                compact={compact}
                active={thread.id === selectedThreadId}
                showNoise={showNoise}
                now={now}
                ownName={ownName}
                badges={renderBadges?.(thread)}
                onSelect={() => onSelectThread(thread.id)}
              />
            ))}
          </ul>
        )}
        {onLoadMore && (
          <div className="p-2">
            <Button className="w-full" variant="outline" disabled={loadingMore || loading} onClick={onLoadMore}>
              {loadingMore ? "Loading…" : "Load more"}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
