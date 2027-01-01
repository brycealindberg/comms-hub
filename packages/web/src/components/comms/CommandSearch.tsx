import type { AdapterHealth, ChannelId, SearchHit } from "@comms-hub/contracts";
import { formatMessagePreview } from "@comms-hub/contracts";
import { useSearch, type SearchOptions } from "@comms-hub/react";
import {
  ArrowRightIcon,
  BriefcaseIcon,
  LoaderCircleIcon,
  NewspaperIcon,
  RadioTowerIcon,
  SearchIcon,
  SearchXIcon,
  UsersIcon,
  ZapIcon,
} from "lucide-react";
import { useEffect, useId, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";

import type { NavView } from "./CommsSidebar";
import { formatChannelLabel, formatChannelShort, formatRelativeTime, healthByChannel } from "./channelMeta";

export interface CommandSearchProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  channels: readonly AdapterHealth[];
  onSelectThread: (threadId: string, messageId?: string) => void;
  onSelectView?: (view: NavView) => void;
  showPeople?: boolean;
  /** Shown before anything is typed, instead of the owner's views. */
  quickActions?: readonly QuickAction[];
  /** Must be the same hook on every render. */
  useHits?: (query: string, options: SearchOptions) => Pick<ReturnType<typeof useSearch>, "hits" | "loading" | "error">;
}

export interface QuickAction {
  readonly label: string;
  readonly icon: ReactNode;
  readonly onSelect: () => void;
}

const QUICK_ACTIONS: ReadonlyArray<{ view: NavView; label: string; icon: ReactNode }> = [
  { view: "needs-you", label: "Go to Needs You", icon: <ZapIcon /> },
  { view: "clients", label: "Go to Clients", icon: <BriefcaseIcon /> },
  { view: "people", label: "Go to People & access", icon: <UsersIcon /> },
  { view: "digest", label: "Go to Digest", icon: <NewspaperIcon /> },
  { view: "channels", label: "Go to Channels & Bridges", icon: <RadioTowerIcon /> },
];

const SNIPPET_MARK = /^(?:<mark>(.*)<\/mark>|<b>(.*)<\/b>|\[(.+)\])$/;
const DANGLING_LINK_TARGET = /^\((?:https?:\/\/|mailto:)[^\s)]*\)/i;

function cleanSnippetSegment(text: string, channel: ChannelId) {
  if (!text.trim()) return text ? " " : "";
  const lead = /^\s/.test(text) ? " " : "";
  const trail = /\s$/.test(text) ? " " : "";
  const clean = formatMessagePreview(text, channel, { maxLength: 2000 });
  return clean ? lead + clean + trail : lead || trail;
}

function HighlightedSnippet({ text, channel }: { text: string; channel: ChannelId }) {
  const segments = useMemo(() => {
    const parts = text.split(/(<mark>.*?<\/mark>|<b>.*?<\/b>|\[[^\]]+\])/g).filter(Boolean);
    const out: { mark: boolean; text: string }[] = [];
    let afterBracket = false;
    for (const part of parts) {
      const match = SNIPPET_MARK.exec(part);
      if (match) {
        out.push({ mark: true, text: match[1] ?? match[2] ?? match[3] ?? "" });
        afterBracket = match[3] !== undefined;
        continue;
      }
      const plain = afterBracket ? part.replace(DANGLING_LINK_TARGET, "") : part;
      afterBracket = false;
      const clean = cleanSnippetSegment(plain, channel);
      if (clean) out.push({ mark: false, text: clean });
    }
    return out;
  }, [text, channel]);
  return (
    <>
      {segments.map((segment, i) =>
        segment.mark ? (
          <mark key={i} className="rounded-sm bg-accent px-0.5 text-accent-foreground">
            {segment.text}
          </mark>
        ) : (
          <span key={i}>{segment.text}</span>
        ),
      )}
    </>
  );
}

function HitPreview({ hit }: { hit: SearchHit }) {
  const fallback = useMemo(
    () =>
      hit.snippet ? "" : formatMessagePreview(hit.message.text, hit.message.channel, { maxLength: 200 }),
    [hit.snippet, hit.message.text, hit.message.channel],
  );
  if (hit.snippet) return <HighlightedSnippet text={hit.snippet} channel={hit.message.channel} />;
  return <span>{fallback}</span>;
}

function SearchBody({
  channels,
  onClose,
  onSelectThread,
  onSelectView,
  showPeople = false,
  quickActions,
  useHits = useSearch,
}: Omit<CommandSearchProps, "open" | "onOpenChange"> & { onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [channel, setChannel] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const { hits, loading, error } = useHits(query, {
    channel: channel ?? undefined,
    limit: 40,
    debounceMs: 200,
  });
  const healthMap = useMemo(() => healthByChannel(channels), [channels]);
  const hasQuery = query.trim().length > 0;
  const now = Date.now();

  const actions = useMemo(
    () =>
      quickActions ??
      (onSelectView
        ? QUICK_ACTIONS.filter(({ view }) => view !== "people" || showPeople)
            .map(({ view, ...action }) => ({ ...action, onSelect: () => onSelectView(view) }))
        : []),
    [quickActions, onSelectView, showPeople],
  );
  const itemCount = hasQuery ? hits.length : actions.length;
  const active = Math.max(0, Math.min(cursor, itemCount - 1));
  const resultsId = useId();
  const activeId = itemCount ? `${resultsId}-${active}` : undefined;
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  const pickHit = (hit: SearchHit) => {
    onSelectThread(hit.message.threadId, hit.message.id);
    onClose();
  };
  const pickAction = (action: QuickAction) => {
    action.onSelect();
    onClose();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setCursor(Math.min(itemCount - 1, active + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setCursor(Math.max(0, active - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (hasQuery) {
        const hit = hits[active];
        if (hit) pickHit(hit);
      } else {
        const action = actions[active];
        if (action) pickAction(action);
      }
    }
  };

  return (
    <div className="flex min-h-0 flex-col">
      <div className="flex min-w-0 items-center gap-2 border-b border-border px-3">
        <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
        <input
          autoFocus
          role="combobox"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={resultsId}
          aria-activedescendant={activeId}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setCursor(0);
          }}
          onKeyDown={onKeyDown}
          placeholder="Search messages across every channel…"
          aria-label="Search messages"
          className="h-12 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
        {hasQuery && loading && (
          <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-muted-foreground" aria-label="Searching" />
        )}
      </div>

      {channels.length > 0 && (
        <div
          className="flex min-w-0 gap-1.5 overflow-x-auto border-b border-border px-3 py-2 [scrollbar-width:none]"
          role="toolbar"
          aria-label="Filter search by channel"
        >
          <Button
            size="sm"
            variant={channel === null ? "secondary" : "ghost"}
            className="h-8 shrink-0"
            aria-pressed={channel === null}
            onClick={() => setChannel(null)}
          >
            All channels
          </Button>
          {channels.map((ch) => {
            const selected = channel === ch.channel;
            return (
              <Button
                key={ch.channel}
                size="sm"
                variant={selected ? "secondary" : "ghost"}
                className="h-8 shrink-0"
                aria-pressed={selected}
                onClick={() => setChannel(selected ? null : ch.channel)}
              >
                {formatChannelLabel(ch.channel, ch)}
              </Button>
            );
          })}
        </div>
      )}

      <ScrollArea className="max-h-[min(60vh,28rem)]">
        <div className="flex flex-col gap-0.5 p-1.5" id={resultsId} role="listbox" aria-label="Results">
          {!hasQuery ? (
            actions.length > 0 ? (
              <>
                <p className="px-2 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">Quick navigation</p>
                {actions.map((action, i) => (
                  <button
                    key={action.label}
                    type="button"
                    role="option"
                    id={`${resultsId}-${i}`}
                    tabIndex={-1}
                    aria-selected={i === active}
                    onMouseEnter={() => setCursor(i)}
                    onClick={() => pickAction(action)}
                    className={cn(
                      "flex min-h-9 w-full min-w-0 items-center gap-2.5 rounded-md px-2 text-left text-sm whitespace-nowrap [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
                      i === active && "bg-accent text-accent-foreground",
                    )}
                  >
                    {action.icon}
                    <span className="min-w-0 flex-1 truncate">{action.label}</span>
                    <ArrowRightIcon />
                  </button>
                ))}
              </>
            ) : (
              <p className="px-2 py-6 text-center text-sm text-muted-foreground">
                Type to search every channel.
              </p>
            )
          ) : error ? (
            <p className="px-2 py-6 text-center text-sm text-status-danger-foreground" role="alert">
              Search failed: {error.message}
            </p>
          ) : hits.length === 0 && !loading ? (
            <Empty className="py-8">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <SearchXIcon />
                </EmptyMedia>
                <EmptyTitle>No matches</EmptyTitle>
                <EmptyDescription>Nothing found for “{query.trim()}”.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            hits.map((hit, i) => {
              const health = healthMap.get(hit.message.channel);
              return (
                <button
                  key={hit.message.id}
                  type="button"
                  role="option"
                  id={`${resultsId}-${i}`}
                  tabIndex={-1}
                  aria-selected={i === active}
                  onMouseEnter={() => setCursor(i)}
                  onClick={() => pickHit(hit)}
                  className={cn(
                    "flex min-h-14 w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-2 text-left",
                    i === active && "bg-accent text-accent-foreground",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Badge variant="outline" className="shrink-0" title={formatChannelLabel(hit.message.channel, health)}>
                      {formatChannelShort(hit.message.channel, health)}
                    </Badge>
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">
                      {hit.threadTitle || "Untitled thread"}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      {formatRelativeTime(hit.message.ts, now)}
                    </span>
                  </span>
                  <span className="min-w-0 truncate text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">
                      {hit.message.isFromMe ? "You" : hit.message.sender}:
                    </span>{" "}
                    <HitPreview hit={hit} />
                  </span>
                </button>
              );
            })
          )}
        </div>
      </ScrollArea>
    </div>
  );
}

export function CommandSearch({
  open,
  onOpenChange,
  channels,
  onSelectThread,
  onSelectView,
  showPeople,
  quickActions,
  useHits,
}: CommandSearchProps) {
  return (
    <Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DialogContent
        showCloseButton={false}
        className="top-[15%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl"
      >
        <DialogTitle className="sr-only">Search messages</DialogTitle>
        <DialogDescription className="sr-only">
          Full-text search across every connected channel.
        </DialogDescription>
        {open && (
          <SearchBody
            channels={channels}
            onClose={() => onOpenChange(false)}
            onSelectThread={onSelectThread}
            onSelectView={onSelectView}
            showPeople={showPeople}
            quickActions={quickActions}
            useHits={useHits}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
