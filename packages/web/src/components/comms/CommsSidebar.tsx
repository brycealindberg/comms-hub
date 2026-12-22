import type { AdapterHealth, ClientRoute, CommsThread } from "@comms-hub/contracts";
import {
  BellOffIcon,
  ChevronRightIcon,
  InboxIcon,
  MoonIcon,
  NewspaperIcon,
  RadioTowerIcon,
  RefreshCwIcon,
  SearchIcon,
  SunIcon,
  ZapIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

import { formatChannelLabel, formatChannelShort, getStatusTone, toneDotClass } from "./channelMeta";

export type NavView = "needs-you" | "all" | "noise" | "digest" | "channels";

export type SidebarConnectionState =
  | "connecting"
  | "open"
  | "reconnecting"
  | "closed"
  | "connected"
  | "offline";

export interface CommsSidebarProps {
  activeView: NavView;
  selectedClientId: string | null;
  onSelectView: (view: NavView, clientId?: string | null) => void;
  clients: readonly ClientRoute[];
  clientGroups: ReadonlyMap<string, readonly CommsThread[]>;
  needsYouCount: number;
  totalUnread: number;
  noiseCount: number;
  channels: readonly AdapterHealth[];
  connectionState: SidebarConnectionState;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  onOpenSearch: () => void;
  onSyncNow?: () => Promise<void> | void;
  syncing?: boolean;
  demoMode?: boolean;
  className?: string;
}

const CONNECTION_PILL: Record<
  SidebarConnectionState,
  { label: string; className: string; dot: string }
> = {
  open: {
    label: "Live",
    className: "bg-status-success text-status-success-foreground",
    dot: "bg-status-success-foreground",
  },
  connected: {
    label: "Live",
    className: "bg-status-success text-status-success-foreground",
    dot: "bg-status-success-foreground",
  },
  reconnecting: {
    label: "Reconnecting",
    className: "bg-status-warning text-status-warning-foreground",
    dot: "bg-status-warning-foreground animate-pulse",
  },
  connecting: {
    label: "Connecting",
    className: "bg-muted text-muted-foreground",
    dot: "bg-muted-foreground animate-pulse",
  },
  closed: {
    label: "Offline",
    className: "bg-status-danger text-status-danger-foreground",
    dot: "bg-status-danger-foreground",
  },
  offline: {
    label: "Offline",
    className: "bg-status-danger text-status-danger-foreground",
    dot: "bg-status-danger-foreground",
  },
};

function NavItem({
  icon,
  label,
  count,
  countLabel,
  active,
  emphasis,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  count?: number;
  countLabel?: string;
  active: boolean;
  emphasis?: boolean;
  onClick: () => void;
}) {
  const badgeText = countLabel ?? (count !== undefined && count > 0 ? String(count) : null);
  return (
    <Button
      variant="ghost"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={cn(
        "h-9 w-full min-w-0 justify-start gap-2.5 px-2.5 text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
        active && "bg-sidebar-accent text-sidebar-accent-foreground",
      )}
    >
      <span className="flex size-4 shrink-0 items-center justify-center">{icon}</span>
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      {badgeText !== null && (
        <Badge
          variant={emphasis ? "default" : "secondary"}
          className="ml-auto min-w-5 px-1.5 tabular-nums"
        >
          {badgeText}
        </Badge>
      )}
    </Button>
  );
}

export function CommsSidebar({
  activeView,
  selectedClientId,
  onSelectView,
  clients,
  clientGroups,
  needsYouCount,
  totalUnread,
  noiseCount,
  channels,
  connectionState,
  theme,
  onToggleTheme,
  onOpenSearch,
  onSyncNow,
  syncing = false,
  demoMode = false,
  className,
}: CommsSidebarProps) {
  const [clientsOpen, setClientsOpen] = useState(true);
  const pill = CONNECTION_PILL[connectionState];
  const connected = channels.filter((ch) => ch.status === "connected").length;
  const isView = (view: NavView) => activeView === view && selectedClientId === null;

  return (
    <aside
      className={cn(
        "flex h-full min-h-0 w-full min-w-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground",
        className,
      )}
      aria-label="Primary navigation"
    >
      <div className="flex flex-col gap-2.5 px-3 pt-3 pb-2">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-sidebar-primary text-sidebar-primary-foreground">
              <ZapIcon className="size-4" />
            </span>
            <span className="truncate text-sm font-semibold tracking-tight whitespace-nowrap">
              Comms Hub
            </span>
          </div>
          {onSyncNow && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="shrink-0"
                    onClick={() => void onSyncNow()}
                    disabled={syncing}
                    aria-label="Sync now"
                  />
                }
              >
                <RefreshCwIcon className={cn(syncing && "animate-spin")} />
              </TooltipTrigger>
              <TooltipContent>Sync now</TooltipContent>
            </Tooltip>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={cn(
              "inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full px-2 text-xs font-medium whitespace-nowrap",
              pill.className,
            )}
            role="status"
          >
            <span className={cn("size-1.5 rounded-full", pill.dot)} aria-hidden />
            {pill.label}
          </span>
          {demoMode && (
            <Badge variant="outline" className="shrink-0">
              Demo
            </Badge>
          )}
        </div>

        <Button
          variant="outline"
          onClick={onOpenSearch}
          className="h-9 w-full min-w-0 justify-start gap-2 bg-background px-2.5 font-normal text-muted-foreground"
        >
          <SearchIcon />
          <span className="min-w-0 flex-1 truncate text-left">Search messages…</span>
          <kbd className="ml-auto inline-flex h-5 shrink-0 items-center rounded border border-border bg-muted px-1.5 font-mono text-[10px] text-muted-foreground">
            ⌘K
          </kbd>
        </Button>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <nav className="flex flex-col gap-0.5 px-2 pb-3" aria-label="Views">
          <NavItem
            icon={<ZapIcon />}
            label="Needs You"
            count={needsYouCount}
            emphasis
            active={isView("needs-you")}
            onClick={() => onSelectView("needs-you", null)}
          />
          <NavItem
            icon={<InboxIcon />}
            label="All Inbox"
            count={totalUnread}
            active={isView("all")}
            onClick={() => onSelectView("all", null)}
          />
          <NavItem
            icon={<BellOffIcon />}
            label="Noise & Alerts"
            count={noiseCount}
            active={isView("noise")}
            onClick={() => onSelectView("noise", null)}
          />
          <NavItem
            icon={<NewspaperIcon />}
            label="Digest"
            active={isView("digest")}
            onClick={() => onSelectView("digest", null)}
          />
          <NavItem
            icon={<RadioTowerIcon />}
            label="Channels & Bridges"
            countLabel={channels.length > 0 ? `${connected}/${channels.length}` : undefined}
            active={isView("channels")}
            onClick={() => onSelectView("channels", null)}
          />

          {clients.length > 0 && (
            <div className="mt-3 flex flex-col gap-0.5">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setClientsOpen((open) => !open)}
                aria-expanded={clientsOpen}
                className="h-8 w-full justify-start gap-1.5 px-2 text-xs font-medium tracking-wide text-muted-foreground uppercase hover:bg-sidebar-accent"
              >
                <ChevronRightIcon
                  className={cn("transition-transform", clientsOpen && "rotate-90")}
                />
                By Client
              </Button>
              {clientsOpen &&
                clients.map((client) => {
                  const threads = clientGroups.get(client.id) ?? [];
                  const unread = threads.reduce((sum, t) => sum + t.unreadCount, 0);
                  const needs = threads.filter((t) => t.needsReply).length;
                  const active = activeView === "all" && selectedClientId === client.id;
                  return (
                    <Button
                      key={client.id}
                      variant="ghost"
                      onClick={() => onSelectView("all", client.id)}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "h-8 w-full min-w-0 justify-start gap-2 pr-2 pl-7 font-normal text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
                        active && "bg-sidebar-accent font-medium text-sidebar-accent-foreground",
                      )}
                    >
                      <span className="min-w-0 flex-1 truncate text-left">{client.name}</span>
                      {needs > 0 && (
                        <Badge className="min-w-5 px-1.5 tabular-nums" aria-label={`${needs} need a reply`}>
                          {needs}
                        </Badge>
                      )}
                      {unread > 0 && (
                        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                          {unread}
                        </span>
                      )}
                    </Button>
                  );
                })}
            </div>
          )}
        </nav>
      </ScrollArea>

      <Separator />
      <div className="flex min-w-0 items-center gap-2 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden" aria-label="Channel status">
          {channels.length === 0 ? (
            <span className="truncate text-xs text-muted-foreground">No channels</span>
          ) : (
            channels.map((ch) => (
              <Tooltip key={ch.channel}>
                <TooltipTrigger
                  render={
                    <span
                      className="inline-flex h-6 shrink-0 cursor-default items-center gap-1 rounded-md px-1 text-[10px] font-medium text-muted-foreground"
                      tabIndex={0}
                    />
                  }
                >
                  <span
                    className={cn("size-1.5 rounded-full", toneDotClass(getStatusTone(ch.status)))}
                    aria-hidden
                  />
                  {formatChannelShort(ch.channel, ch)}
                </TooltipTrigger>
                <TooltipContent>
                  {formatChannelLabel(ch.channel, ch)}: {ch.status}
                </TooltipContent>
              </Tooltip>
            ))
          )}
        </div>
        <Button
          variant="ghost"
          size="icon"
          onClick={onToggleTheme}
          aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          className="shrink-0"
        >
          {theme === "dark" ? <SunIcon /> : <MoonIcon />}
        </Button>
      </div>
    </aside>
  );
}
