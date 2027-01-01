import type { AdapterHealth } from "@comms-hub/contracts";
import {
  BellOffIcon,
  BriefcaseIcon,
  InboxIcon,
  MoonIcon,
  NewspaperIcon,
  PencilLineIcon,
  PhoneIcon,
  RadioTowerIcon,
  RefreshCwIcon,
  SearchIcon,
  SquarePenIcon,
  SunIcon,
  UsersIcon,
  ZapIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

import { formatChannelLabel, formatChannelShort, getStatusTone, toneDotClass } from "./channelMeta";

export type NavView = "needs-you" | "drafts" | "people" | "all" | "calls" | "clients" | "noise" | "digest" | "channels";

export type SidebarConnectionState =
  | "connecting"
  | "open"
  | "catching_up"
  | "reconnecting"
  | "closed"
  | "connected"
  | "offline";

export interface CommsSidebarProps {
  activeView?: NavView;
  onSelectView?: (view: NavView) => void;
  clientCount?: number;
  needsYouCount?: number;
  /** Contractor drafts waiting for approval, or null to leave the view out. */
  draftCount?: number | null;
  /** Leaves "People & access" out unless the hub has contractor access. */
  showPeople?: boolean;
  showCalls?: boolean;
  totalUnread?: number;
  noiseCount?: number;
  /** `NavItem`s to show instead of the owner's views. */
  nav?: ReactNode;
  /** A row below the channel status. */
  footer?: ReactNode;
  channels: readonly AdapterHealth[];
  connectionState: SidebarConnectionState;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  onOpenSearch: () => void;
  onNewChat?: () => void;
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
  catching_up: {
    label: "Syncing",
    className: "bg-muted text-muted-foreground",
    dot: "bg-muted-foreground animate-pulse",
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

export function NavItem({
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
  onSelectView = () => {},
  clientCount = 0,
  needsYouCount = 0,
  draftCount = null,
  showPeople = false,
  showCalls = false,
  totalUnread = 0,
  noiseCount = 0,
  nav,
  footer,
  channels,
  connectionState,
  theme,
  onToggleTheme,
  onOpenSearch,
  onNewChat,
  onSyncNow,
  syncing = false,
  demoMode = false,
  className,
}: CommsSidebarProps) {
  const pill = CONNECTION_PILL[connectionState];
  const connected = channels.filter((ch) => ch.status === "connected").length;
  const isView = (view: NavView) => activeView === view;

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

        {onNewChat && <Button size="lg" onClick={onNewChat}><SquarePenIcon />New chat</Button>}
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
          {nav ?? (
            <>
              <NavItem
                icon={<ZapIcon />}
                label="Needs You"
                count={needsYouCount}
                emphasis
                active={isView("needs-you")}
                onClick={() => onSelectView("needs-you")}
              />
              {draftCount !== null && (
                <NavItem
                  icon={<PencilLineIcon />}
                  label="Drafts to approve"
                  count={draftCount}
                  emphasis
                  active={isView("drafts")}
                  onClick={() => onSelectView("drafts")}
                />
              )}
              {showPeople && (
                <NavItem
                  icon={<UsersIcon />}
                  label="People & access"
                  active={isView("people")}
                  onClick={() => onSelectView("people")}
                />
              )}
              <NavItem
                icon={<InboxIcon />}
                label="All Inbox"
                count={totalUnread}
                active={isView("all")}
                onClick={() => onSelectView("all")}
              />
              {showCalls && (
                <NavItem
                  icon={<PhoneIcon />}
                  label="Calls"
                  active={isView("calls")}
                  onClick={() => onSelectView("calls")}
                />
              )}
              <NavItem
                icon={<BriefcaseIcon />}
                label="Clients"
                count={clientCount}
                active={isView("clients")}
                onClick={() => onSelectView("clients")}
              />
              <NavItem
                icon={<BellOffIcon />}
                label="Noise & Alerts"
                count={noiseCount}
                active={isView("noise")}
                onClick={() => onSelectView("noise")}
              />
              <NavItem
                icon={<NewspaperIcon />}
                label="Digest"
                active={isView("digest")}
                onClick={() => onSelectView("digest")}
              />
              <NavItem
                icon={<RadioTowerIcon />}
                label="Channels & Bridges"
                countLabel={channels.length > 0 ? `${connected}/${channels.length}` : undefined}
                active={isView("channels")}
                onClick={() => onSelectView("channels")}
              />
            </>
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
      {footer}
    </aside>
  );
}
