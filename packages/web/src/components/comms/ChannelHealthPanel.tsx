import type { AdapterHealth, HubHealthResponse } from "@comms-hub/contracts";
import {
  AlertTriangleIcon,
  CloudIcon,
  DatabaseIcon,
  KeyRoundIcon,
  LaptopIcon,
  RadioTowerIcon,
  RefreshCwIcon,
  ServerIcon,
} from "lucide-react";
import { lazy, Suspense, useState, type ReactNode } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

import {
  formatChannelLabel,
  formatChannelShort,
  formatRelativeTime,
  formatStatusLabel,
  formatTransportLabel,
  getStatusTone,
  listActiveCapabilities,
  toneBadgeVariant,
  toneDotClass,
} from "./channelMeta";
import type { HubConnection } from "./GoogleAuthDialog";
const IntegrationsPanel = lazy(async () => ({ default: (await import("./IntegrationsPanel")).IntegrationsPanel }));

export interface ChannelHealthPanelProps {
  health: HubHealthResponse | null;
  loading?: boolean;
  onRefresh?: () => Promise<void> | void;
  onSyncChannel?: (channel: string) => Promise<void> | void;
  syncingChannel?: string | null;
  hub?: HubConnection;
  rulesPanel?: ReactNode;
  onGoogleConnected?: () => void;
  className?: string;
}

const SAME_ORIGIN_HUB: HubConnection = { baseUrl: "" };

function MetaRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-6 min-w-0 items-center justify-between gap-3 text-sm">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="flex min-w-0 items-center justify-end gap-1 truncate text-right">{children}</span>
    </div>
  );
}

function OnOff({ on, label }: { on: boolean; label: string }) {
  return (
    <Badge variant={on ? "success" : "secondary"}>
      {label}: {on ? "On" : "Off"}
    </Badge>
  );
}

function ChannelCard({
  channel,
  now,
  onSyncChannel,
  onOpenGooglePermissions,
  syncing,
}: {
  channel: AdapterHealth;
  now: number;
  onSyncChannel?: (channel: string) => Promise<void> | void;
  onOpenGooglePermissions?: () => void;
  syncing: boolean;
}) {
  const tone = getStatusTone(channel.status);
  const capabilities = listActiveCapabilities(channel.capabilities);
  const canSync = onSyncChannel && channel.hostAffinity === "cloud";
  const showGooglePermissions = channel.channel === "gmail" && Boolean(onOpenGooglePermissions);

  return (
    <Card size="sm" className="min-w-0">
      <CardHeader>
        <CardTitle className="flex min-w-0 items-center gap-2">
          <span className="inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-md bg-muted px-1 text-[10px] font-semibold">
            {formatChannelShort(channel.channel, channel)}
          </span>
          <span className="min-w-0 truncate">{formatChannelLabel(channel.channel, channel)}</span>
        </CardTitle>
        <CardDescription className="flex min-w-0 flex-wrap items-center gap-1">
          <Badge variant="outline">{formatTransportLabel(channel.transport)}</Badge>
          <span className="truncate font-mono text-xs">{channel.channel}</span>
        </CardDescription>
        <CardAction>
          <Badge variant={toneBadgeVariant(tone)}>
            <span className={cn("size-1.5 rounded-full", toneDotClass(tone))} aria-hidden />
            {formatStatusLabel(channel.status)}
          </Badge>
        </CardAction>
      </CardHeader>

      <CardContent className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-col gap-1">
          <MetaRow label="Host">
            {channel.hostAffinity === "cloud" ? (
              <CloudIcon className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <LaptopIcon className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="truncate capitalize">{channel.hostAffinity}</span>
          </MetaRow>
          <MetaRow label="Last sync">
            <span className="tabular-nums">{formatRelativeTime(channel.lastSyncAt, now)}</span>
          </MetaRow>
          <MetaRow label="Queue depth">
            <span className="tabular-nums">{channel.queueDepth}</span>
          </MetaRow>
          <MetaRow label="Send policy">
            <OnOff on={channel.allowSends} label="Sends" />
            <OnOff on={channel.allowGroupSends} label="Group sends" />
          </MetaRow>
        </div>

        {channel.lastError && (
          <Alert variant="destructive">
            <AlertTriangleIcon />
            <AlertTitle>Last error</AlertTitle>
            <AlertDescription className="break-words">{channel.lastError}</AlertDescription>
          </Alert>
        )}

        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">Platform capabilities</span>
          {capabilities.length > 0 ? (
            <div className="flex min-w-0 flex-wrap gap-1">
              {capabilities.map((cap) => (
                <Badge key={cap.key} variant="secondary">
                  {cap.label}
                </Badge>
              ))}
            </div>
          ) : (
            <span className="text-xs text-muted-foreground">Read-only channel</span>
          )}
        </div>
      </CardContent>

      {(canSync || showGooglePermissions) && (
        <CardFooter className="justify-end">
          <div className="flex flex-wrap items-center gap-2">
            {showGooglePermissions && (
              <Button variant="outline" size="sm" className="h-8" onClick={onOpenGooglePermissions}>
                <KeyRoundIcon />
                Permissions
              </Button>
            )}
            {canSync && (
              <Button
                variant="outline"
                size="sm"
                className="h-8"
                disabled={syncing}
                onClick={() => void onSyncChannel(channel.channel)}
              >
                <RefreshCwIcon className={cn(syncing && "animate-spin")} />
                {syncing ? "Syncing…" : "Sync now"}
              </Button>
            )}
          </div>
        </CardFooter>
      )}
    </Card>
  );
}

export function ChannelHealthPanel({
  health,
  loading = false,
  onRefresh,
  onSyncChannel,
  syncingChannel = null,
  hub = SAME_ORIGIN_HUB,
  rulesPanel,
  onGoogleConnected,
  className,
}: ChannelHealthPanelProps) {
  const [activeTab, setActiveTab] = useState(() => {
    if (typeof window === "undefined") return "channels";
    const tab = new URLSearchParams(window.location.search).get("tab");
    return (tab === "rules" && rulesPanel) || tab === "google" || tab === "webhooks" || tab === "mcp" ? tab : "channels";
  });
  const now = health?.now ?? Date.now();
  const channels = health?.channels ?? [];
  const connected = channels.filter((ch) => ch.status === "connected").length;
  const features = health?.features;

  return (
    <section className={cn("flex h-full min-h-0 w-full min-w-0 flex-col bg-background", className)}>
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <h2 className="min-w-0 truncate text-base font-semibold tracking-tight">Channels & Bridges</h2>
        {channels.length > 0 && (
          <span className="text-xs text-muted-foreground tabular-nums">
            {connected}/{channels.length} connected
          </span>
        )}
        {onRefresh && (
          <Button
            variant="outline"
            size="sm"
            className="ml-auto h-8"
            onClick={() => void onRefresh()}
            disabled={loading}
          >
            <RefreshCwIcon className={cn(loading && "animate-spin")} />
            Refresh all
          </Button>
        )}
      </header>

      <Tabs value={activeTab} onValueChange={setActiveTab} className="min-h-0 flex-1 gap-0">
        <div className="shrink-0 overflow-x-auto px-4 pt-3 pb-1">
          <TabsList>
            <TabsTrigger value="channels">Channels</TabsTrigger>
            {rulesPanel && <TabsTrigger value="rules">Organize &amp; rules</TabsTrigger>}
            <TabsTrigger value="google" aria-label="Google Permissions">
              <span className="sm:hidden">Google</span>
              <span className="hidden sm:inline">Google Permissions</span>
            </TabsTrigger>
            <TabsTrigger value="webhooks">Webhooks</TabsTrigger>
            <TabsTrigger value="mcp">MCP &amp; API</TabsTrigger>
          </TabsList>
        </div>
        <Suspense fallback={<p role="status" className="p-4">Loading settings…</p>}>
        {rulesPanel && <TabsContent value="rules" className="min-h-0 overflow-y-auto"><div className="p-4">{rulesPanel}</div></TabsContent>}
        <TabsContent value="channels" className="min-h-0 overflow-y-auto">
          <div className="flex min-w-0 flex-col gap-4 p-4">
            {health && (
              <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 rounded-xl bg-card px-4 py-3 text-sm ring-1 ring-border">
                <span className="flex items-center gap-1.5 whitespace-nowrap">
                  <ServerIcon className="size-4 text-muted-foreground" />
                  Hub <span className="font-mono text-xs tabular-nums">v{health.version}</span>
                </span>
                <span className="flex items-center gap-1.5 whitespace-nowrap">
                  <DatabaseIcon className="size-4 text-muted-foreground" />
                  SQLite
                  <Badge variant={health.ok ? "success" : "danger"}>{health.ok ? "OK" : "Error"}</Badge>
                </span>
                <span className="flex items-center gap-1.5 whitespace-nowrap">
                  <LaptopIcon className="size-4 text-muted-foreground" />
                  Mac Edge
                  <Badge variant={health.macEdgeConnected ? "success" : "secondary"}>
                    {health.macEdgeConnected ? "Connected" : "Offline"}
                  </Badge>
                  {health.macEdgeLastSeenAt !== null && (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      seen {formatRelativeTime(health.macEdgeLastSeenAt, now)}
                    </span>
                  )}
                </span>
                {features && (
                  <span className="flex flex-wrap items-center gap-1">
                    {features.ttsEnabled && <Badge variant="outline">TTS</Badge>}
                    {features.sttEnabled && <Badge variant="outline">STT Whisper</Badge>}
                    {features.rewriterEnabled && <Badge variant="outline">Style Rewriter</Badge>}
                    {features.voicePresets.length > 0 && (
                      <Badge variant="outline" className="tabular-nums">
                        {features.voicePresets.length} voice{features.voicePresets.length === 1 ? "" : "s"}
                      </Badge>
                    )}
                  </span>
                )}
              </div>
            )}

            {loading && !health ? (
              <div className="grid grid-cols-[minmax(0,1fr)] gap-3 md:grid-cols-[repeat(2,minmax(0,1fr))] xl:grid-cols-[repeat(3,minmax(0,1fr))]">
                {Array.from({ length: 6 }, (_, i) => (
                  <Skeleton key={i} className="h-64 rounded-xl" />
                ))}
              </div>
            ) : channels.length === 0 ? (
              <Empty className="py-12">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <RadioTowerIcon />
                  </EmptyMedia>
                  <EmptyTitle>No channels configured</EmptyTitle>
                  <EmptyDescription>
                    Enable a built-in adapter, Matrix or HTTP bridge, webhook, edge worker or plugin to see it here.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="grid grid-cols-[minmax(0,1fr)] gap-3 md:grid-cols-[repeat(2,minmax(0,1fr))] xl:grid-cols-[repeat(3,minmax(0,1fr))]">
                {channels.map((ch) => (
                  <ChannelCard
                    key={ch.channel}
                    channel={ch}
                    now={now}
                    onSyncChannel={onSyncChannel}
                    onOpenGooglePermissions={() => setActiveTab("google")}
                    syncing={syncingChannel === ch.channel}
                  />
                ))}
              </div>
            )}

            {health && <IntegrationsPanel section="channels" hub={hub} channels={channels} />}
          </div>
        </TabsContent>
        <TabsContent value="google" className="min-h-0 overflow-y-auto">
          <div className="p-4"><IntegrationsPanel section="google" hub={hub} onGoogleConnected={onGoogleConnected} /></div>
        </TabsContent>
        <TabsContent value="webhooks" keepMounted className="min-h-0 overflow-y-auto">
          <div className="p-4"><IntegrationsPanel section="webhooks" hub={hub} channels={channels} /></div>
        </TabsContent>
        <TabsContent value="mcp" className="min-h-0 overflow-y-auto">
          <div className="p-4"><IntegrationsPanel section="mcp" hub={hub} /></div>
        </TabsContent>
        </Suspense>
      </Tabs>
    </section>
  );
}
