import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import type { CommsMessage } from "@comms-hub/contracts";
import {
  CommsHubProvider,
  useCommsHub,
  useHubHealth,
  useProfiles,
  useThreadMessages,
  useThreads,
} from "@comms-hub/react";
import { MenuIcon, MoonIcon, SearchIcon, SquarePenIcon, SunIcon, WifiOffIcon } from "lucide-react";

import { CommandSearch } from "@/components/comms/CommandSearch";
import { CommsSidebar, type NavView } from "@/components/comms/CommsSidebar";
import { ComposerBar } from "@/components/comms/ComposerBar";
import { ConversationView } from "@/components/comms/ConversationView";
import { ThreadList } from "@/components/comms/ThreadList";
import { compareThreadsByDecisionPriority } from "@/components/comms/decisionMeta";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useContractorDrafts } from "@/hooks/use-contractor-drafts";
import { usePeopleAccess } from "@/hooks/use-people-access";
import { useTheme } from "@/hooks/use-theme";
import { DemoCommsHubClient, type CommsHubClientLike } from "@/lib/demoClient";
import { createHubClient } from "@/lib/hubClient";
import { createHttpCallsApiClient } from "@/features/calls/api";
import { createLiveKitCallRtcAdapter } from "@/features/calls/livekitAdapter";
import { cn } from "@/lib/utils";

const CallsPanel = lazy(async () => ({ default: (await import("@/features/calls/CallsPanel")).CallsPanel }));
const rtc = createLiveKitCallRtcAdapter(() => import("livekit-client"));
const roomChannels = [{ label: "WebRTC", value: "webrtc" }];

const ChannelHealthPanel = lazy(async () => ({ default: (await import("@/components/comms/ChannelHealthPanel")).ChannelHealthPanel }));
const ClientsView = lazy(async () => ({ default: (await import("@/components/comms/ClientsView")).ClientsView }));
const ContractorDraftsView = lazy(async () => ({ default: (await import("@/components/comms/ContractorDraftsView")).ContractorDraftsView }));
const DigestView = lazy(async () => ({ default: (await import("@/components/comms/DigestView")).DigestView }));
const PeopleView = lazy(async () => ({ default: (await import("@/components/comms/PeopleView")).PeopleView }));
const NewChatDialog = lazy(async () => ({ default: (await import("@/components/comms/NewChatDialog")).NewChatDialog }));
const OrganizeSettingsPanel = lazy(async () => ({ default: (await import("@/components/comms/OrganizeSettingsPanel")).OrganizeSettingsPanel }));

const VIEW_TITLES: Record<NavView, string> = {
  "needs-you": "Needs You",
  drafts: "Drafts to approve",
  people: "People & access",
  all: "All Inbox",
  clients: "Clients",
  calls: "Calls",
  noise: "Noise & Alerts",
  digest: "Digest",
  channels: "Channels & Bridges",
};

function initialNavView(): NavView {
  if (typeof window === "undefined") return "needs-you";
  const params = new URLSearchParams(window.location.search);
  const param = params.get("view");
  if (
    param === "needs-you" ||
    param === "drafts" ||
    param === "people" ||
    param === "all" ||
    param === "clients" ||
    param === "calls" ||
    param === "noise" ||
    param === "digest" ||
    param === "channels"
  ) {
    return param;
  }
  if (params.get("client")) return "clients";
  return "needs-you";
}

function initialClientId(): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get("client");
}

function initialThreadId(): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get("thread");
}

function InboxWorkspace({ demoMode, client }: { demoMode: boolean; client: CommsHubClientLike }) {
  const { connectionState, syncNow, refreshAll } = useCommsHub();
  const { health, channels, features, loading: healthLoading, refresh: refreshHealth } = useHubHealth();
  const { profiles } = useProfiles();
  const callsEnabled = demoMode || features?.callsEnabled === true;
  const callsClient = useMemo(() => demoMode ? undefined : createHttpCallsApiClient({ baseUrl: "" }), [demoMode]);
  const contractorDrafts = useContractorDrafts();
  const people = usePeopleAccess();
  const { theme, toggle: toggleTheme } = useTheme();

  const [activeView, setActiveView] = useState<NavView>(initialNavView);
  const [selectedClientId, setSelectedClientId] = useState<string | null>(initialClientId);
  const [selectedPersonId, setSelectedPersonId] = useState<string | null>(null);
  const [selectedChannel, setSelectedChannel] = useState<string | null>(null);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(initialThreadId);
  const [mobilePane, setMobilePane] = useState<"list" | "thread">(() =>
    initialThreadId() ? "thread" : "list",
  );
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [offline, setOffline] = useState(() => typeof navigator !== "undefined" && navigator.onLine === false);
  useEffect(() => {
    const update = () => setOffline(navigator.onLine === false);
    window.addEventListener("offline", update);
    window.addEventListener("online", update);
    return () => {
      window.removeEventListener("offline", update);
      window.removeEventListener("online", update);
    };
  }, []);
  const disconnected = offline || connectionState === "offline";
  const [searchOpen, setSearchOpen] = useState(false);
  const [replyTo, setReplyTo] = useState<CommsMessage | null>(null);
  const [highlightMessageId, setHighlightMessageId] = useState<string | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);
  const [syncingChannel, setSyncingChannel] = useState<string | null>(null);
  const [organizing, setOrganizing] = useState(false);

  const {
    threads: allThreads,
    clients,
    totalNeedsYou,
    totalUnread,
    noiseCount,
    nextCursor,
    loadMore: loadMoreThreads,
    loadingMore: loadingMoreThreads,
    loading: threadsLoading,
    error: threadsError,
    retry: retryThreads,
    organize,
  } = useThreads({
    needsYou: activeView === "needs-you",
    includeSnoozed: activeView !== "needs-you",
    excludeNoise: activeView === "all" || !!selectedClientId,
    clientId: selectedClientId ?? undefined,
    channel: selectedChannel ?? undefined,
    limit: 200,
  });

  const visibleThreads = useMemo(() => {
    if (activeView === "needs-you") return [...allThreads].sort(compareThreadsByDecisionPriority);
    if (activeView === "noise") return allThreads.filter(t => t.noiseKind);
    return allThreads;
  }, [activeView, allThreads]);

  const isInboxView =
    activeView === "needs-you" ||
    activeView === "all" ||
    activeView === "noise" ||
    (activeView === "clients" && selectedClientId !== null);
  const effectiveThreadId = isInboxView ? selectedThreadId ?? visibleThreads[0]?.id ?? null : null;
  const {
    thread: directThread,
    refresh: refreshMessages,
    messages,
    pendingOutbox,
    more,
    loading: messagesLoading,
    loadingMore,
    error: messagesError,
    loadMore,
    toggleReaction,
    editMessage,
    deleteMessage,
    markRead,
    submitDecisionFeedback,
    snooze,
    mute,
    performAction,
  } = useThreadMessages(effectiveThreadId);

  const selectedThread = visibleThreads.find(t => t.id === effectiveThreadId) ?? directThread;
  const selectedChannelHealth = channels.find(c => c.channel === selectedThread?.channel);

  useEffect(() => {
    function restore() {
      const thread = initialThreadId();
      setActiveView(initialNavView());
      setSelectedClientId(initialClientId());
      setSelectedThreadId(thread);
      setSelectedChannel(null);
      setReplyTo(null);
      setHighlightMessageId(null);
      setMobilePane(thread ? "thread" : "list");
      setMobileNavOpen(false);
      setSearchOpen(false);
      setNewChatOpen(false);
    }
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.repeat ||
          searchOpen || mobileNavOpen || document.querySelector('[role="dialog"], [role="menu"], [data-popup-open]') ||
          (event.target instanceof HTMLElement && (event.target.isContentEditable ||
            event.target.closest('input, textarea, select, [role="textbox"], [role="combobox"]')))) return;
      const modified = event.metaKey || event.ctrlKey;
      if (modified ? event.key.toLowerCase() === "k" : event.key === "/") {
        event.preventDefault();
        setSearchOpen(true);
        return;
      }
      if (modified || !isInboxView || !selectedThread) return;
      const conversation = document.querySelector<HTMLElement>("[data-conversation]");
      if (!conversation?.getClientRects().length) return;
      if (event.key === "r") conversation.querySelector<HTMLTextAreaElement>("[data-composer]")?.focus();
      else if (event.key === "e") conversation.querySelector<HTMLButtonElement>("[data-done]")?.click();
      else if (event.key === "h") conversation.querySelector<HTMLButtonElement>("[data-snooze]")?.click();
      else return;
      event.preventDefault();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isInboxView, selectedThread, searchOpen, mobileNavOpen]);

  const hubConnection = useMemo(
    () => ({
      baseUrl: typeof window === "undefined" ? "" : window.location.origin,
      demo: demoMode,
      demoClient: client instanceof DemoCommsHubClient ? client : undefined,
    }),
    [client, demoMode],
  );

  const handleGoogleConnected = useCallback(() => {
    void refreshHealth();
    void syncNow("gmail");
  }, [refreshHealth, syncNow]);

  const attachmentUrl = useCallback((id: string) => client.attachmentUrl(id), [client]);

  const navigate = useCallback((view: NavView, clientId: string | null, threadId: string | null, messageId?: string) => {
    const url = new URL(window.location.href);
    url.searchParams.set("view", view);
    if (clientId) url.searchParams.set("client", clientId);
    else url.searchParams.delete("client");
    if (threadId) url.searchParams.set("thread", threadId);
    else url.searchParams.delete("thread");
    if (url.href !== window.location.href) window.history.pushState(null, "", url);
    setActiveView(view);
    setSelectedClientId(clientId);
    setSelectedThreadId(threadId);
    setSelectedPersonId(null);
    setMobileNavOpen(false);
    setMobilePane(threadId ? "thread" : "list");
    setReplyTo(null);
    setHighlightMessageId(messageId ?? null);
  }, []);
  const handleSelectView = useCallback((view: NavView) => {
    setSelectedChannel(null);
    navigate(view, null, null);
  }, [navigate]);
  const handleSelectClient = useCallback((clientId: string) => {
    setSelectedChannel(null);
    navigate("clients", clientId, null);
  }, [navigate]);
  const handleSelectThread = useCallback((threadId: string, messageId?: string) => {
    navigate(isInboxView ? activeView : "all", selectedClientId, threadId, messageId);
  }, [navigate, isInboxView, activeView, selectedClientId]);

  const handleSyncAll = useCallback(async () => {
    if (syncingAll) return;
    setSyncingAll(true);
    try {
      await syncNow();
    } finally {
      setSyncingAll(false);
    }
  }, [syncNow, syncingAll]);

  const handleSyncChannel = useCallback(
    async (channel: string) => {
      if (syncingChannel) return;
      setSyncingChannel(channel);
      try {
        await syncNow(channel);
      } finally {
        setSyncingChannel(null);
      }
    },
    [syncNow, syncingChannel],
  );

  const handleOrganize = useCallback(async () => {
    if (organizing) return;
    setOrganizing(true);
    try {
      await organize();
    } finally {
      setOrganizing(false);
    }
  }, [organize, organizing]);

  const listTitle = useMemo(() => {
    if (selectedClientId) {
      if (selectedClientId === "unsorted") return "Unsorted";
      return clients.find((c) => c.id === selectedClientId)?.name ?? selectedClientId;
    }
    return VIEW_TITLES[activeView];
  }, [activeView, clients, selectedClientId]);

  const namedClientCount = useMemo(
    () => clients.filter((c) => c.id !== "unsorted").length,
    [clients],
  );

  const channelIds = useMemo(() => channels.map(({ channel }) => channel), [channels]);

  const sidebarElement = (
    <CommsSidebar
      activeView={activeView}
      onSelectView={handleSelectView}
      clientCount={namedClientCount}
      needsYouCount={totalNeedsYou ?? (activeView === "needs-you" ? visibleThreads.length : undefined)}
      draftCount={contractorDrafts.enabled ? contractorDrafts.drafts.length : null}
      showPeople={people.state.enabled}
      showCalls={callsEnabled}
      totalUnread={totalUnread}
      noiseCount={noiseCount}
      channels={channels}
      connectionState={connectionState}
      theme={theme}
      onToggleTheme={toggleTheme}
      onNewChat={() => {
        setMobileNavOpen(false);
        setNewChatOpen(true);
      }}
      onOpenSearch={() => {
        setMobileNavOpen(false);
        setSearchOpen(true);
      }}
      onSyncNow={handleSyncAll}
      syncing={syncingAll}
      demoMode={demoMode}
      className="h-full"
    />
  );

  return (
    <div className="safe-area flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground">
      {(disconnected || connectionState === "reconnecting") && (
        <div role="status" className="flex shrink-0 items-center justify-center gap-2 bg-status-warning px-3 py-1 text-xs text-status-warning-foreground">
          <WifiOffIcon className="size-4 shrink-0" aria-hidden />
          {disconnected ? "Offline. Live updates are paused." : "Reconnecting to the hub. Messages may be out of date."}
        </div>
      )}
      {/* Mobile top bar */}
      <header className="flex h-13 shrink-0 items-center justify-between gap-2 border-b border-border bg-sidebar px-3 lg:hidden">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-9 shrink-0"
            aria-label="Open navigation"
            onClick={() => setMobileNavOpen(true)}
          >
            <MenuIcon className="size-4" />
          </Button>
          <span className="truncate text-sm font-semibold">{listTitle}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button variant="ghost" size="icon-lg" aria-label="New chat" onClick={() => setNewChatOpen(true)}>
            <SquarePenIcon />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-9"
            aria-label="Search messages"
            onClick={() => setSearchOpen(true)}
          >
            <SearchIcon className="size-4" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-9"
            aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            onClick={toggleTheme}
          >
            {theme === "dark" ? <SunIcon className="size-4" /> : <MoonIcon className="size-4" />}
          </Button>
        </div>
      </header>

      {/* Mobile navigation drawer */}
      <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
        <SheetContent side="left" className="w-72 p-0">
          <SheetHeader className="sr-only">
            <SheetTitle>Comms Hub Navigation</SheetTitle>
          </SheetHeader>
          <div className="safe-area min-h-0 flex-1">{sidebarElement}</div>
        </SheetContent>
      </Sheet>

      {/* Main workspace grid */}
      <main
        className={cn(
          "grid min-h-0 flex-1 grid-cols-1",
          isInboxView
            ? "lg:grid-cols-[248px_340px_minmax(0,1fr)]"
            : "lg:grid-cols-[248px_minmax(0,1fr)]",
        )}
      >
        {/* Desktop Sidebar */}
        <div className="hidden min-h-0 lg:block">{sidebarElement}</div>

        {callsEnabled && (
          <Suspense fallback={activeView === "calls" && <p role="status">Loading calls…</p>}>
            <CallsPanel
              background={activeView !== "calls"}
              client={callsClient}
              rtc={demoMode ? undefined : rtc}
              channels={demoMode ? undefined : roomChannels}
            />
          </Suspense>
        )}
        <Suspense fallback={<p role="status" className="p-4 text-sm">Loading {listTitle}…</p>}>
        {isInboxView ? (
          <>
            {/* Thread List Pane */}
            <div
              className={cn(
                "min-h-0 min-w-0",
                mobilePane === "thread" ? "hidden lg:flex lg:flex-col" : "flex flex-col",
              )}
            >
              <ThreadList
                threads={visibleThreads}
                channels={channels}
                selectedThreadId={effectiveThreadId}
                onSelectThread={(id) => handleSelectThread(id)}
                selectedChannel={selectedChannel}
                onSelectChannel={channel => {
                  setSelectedChannel(channel);
                  navigate(activeView, selectedClientId, null);
                }}
                globalNavigation={!searchOpen && !mobileNavOpen}
                loadingMore={loadingMoreThreads}
                onLoadMore={nextCursor ? loadMoreThreads : undefined}
                error={threadsError}
                onRetry={retryThreads}
                showNoise={activeView === "noise"}
                loading={threadsLoading}
                organizing={organizing}
                onOrganize={handleOrganize}
                onSyncNow={handleSyncAll}
                syncing={syncingAll}
                title={listTitle}
                onBack={
                  activeView === "clients" && selectedClientId !== null
                    ? () => handleSelectView("clients")
                    : undefined
                }
                backLabel="Clients"
                emptyMessage={
                  activeView === "needs-you" && totalNeedsYou === 0 && !nextCursor && connectionState === "connected"
                    ? "You are all caught up — no conversations waiting on a reply."
                    : "No conversations match the current filter."
                }
                className="min-h-0 flex-1"
              />
            </div>

            {/* Conversation + Composer Pane */}
            <div
              className={cn(
                "min-h-0 min-w-0",
                mobilePane === "list" ? "hidden lg:flex lg:flex-col" : "flex flex-col",
              )}
            >
              <ConversationView
                thread={selectedThread}
                channelHealth={selectedChannelHealth}
                messages={messages}
                pendingOutbox={pendingOutbox}
                loading={messagesLoading}
                loadingMore={loadingMore}
                more={more}
                error={messagesError}
                attachmentUrl={attachmentUrl}
                onLoadMore={loadMore}
                onBack={() => navigate(activeView, selectedClientId, null)}
                onReply={(msg) => {
                  if (!selectedThreadId) handleSelectThread(msg.threadId);
                  setReplyTo(msg);
                }}
                onToggleReaction={async (messageId, emoji, remove) => {
                  await toggleReaction(messageId, emoji, remove);
                }}
                onEditMessage={async (messageId, text) => {
                  await editMessage(messageId, text);
                }}
                onDeleteMessage={async (messageId) => {
                  await deleteMessage(messageId);
                }}
                onMarkRead={async () => {
                  await markRead();
                }}
                onDecisionFeedback={async (req) => {
                  await submitDecisionFeedback(req);
                }}
                onSnooze={async (until) => {
                  await snooze(until);
                }}
                onMute={async (muted) => {
                  await mute(muted);
                }}
                onPerformAction={performAction}
                highlightMessageId={highlightMessageId}
                className="min-h-0 flex-1"
                composerSlot={
                  selectedThread && directThread && !messagesError ? (
                    <ComposerBar
                      thread={selectedThread}
                      messages={messages}
                      draftScope={demoMode ? "demo" : "inbox"}
                      onDraftStart={() => {
                        if (!selectedThreadId) handleSelectThread(selectedThread.id);
                      }}
                      onRefreshMessages={refreshMessages}
                      channelHealth={selectedChannelHealth}
                      hubFeatures={features}
                      profiles={profiles}
                      replyTo={replyTo}
                      onClearReply={() => setReplyTo(null)}
                      attachmentUrl={attachmentUrl}
                      onSent={() => {
                        setReplyTo(null);
                        void refreshAll();
                      }}
                    />
                  ) : null
                }
              />
            </div>
          </>
        ) : activeView === "calls" ? (
          !callsEnabled && <p role="status" className="p-4">{healthLoading ? "Loading calls…" : "Calls are disabled."}</p>
        ) : activeView === "clients" ? (
          <div className="min-h-0 min-w-0 overflow-y-auto">
            <ClientsView
              clients={clients}
              threads={allThreads}
              channels={channels}
              loading={threadsLoading}
              organizing={organizing}
              onOrganize={handleOrganize}
              onSyncNow={handleSyncAll}
              syncing={syncingAll}
              onSelectClient={handleSelectClient}
            />
          </div>
        ) : activeView === "drafts" ? (
          <div className="min-h-0 min-w-0 overflow-y-auto">
            <ContractorDraftsView
              {...contractorDrafts}
              threads={allThreads}
              onRefresh={contractorDrafts.refresh}
              onSelectThread={(id) => handleSelectThread(id)}
            />
          </div>
        ) : activeView === "people" ? (
          <div className="min-h-0 min-w-0">
            <PeopleView
              {...people}
              drafts={contractorDrafts.drafts}
              clients={clients}
              channels={channelIds}
              selectedPersonId={selectedPersonId}
              onSelectPerson={setSelectedPersonId}
            />
          </div>
        ) : activeView === "digest" ? (
          <div className="min-h-0 min-w-0 overflow-y-auto">
            <DigestView channels={channels} onSelectThread={(id) => handleSelectThread(id)} />
          </div>
        ) : (
          <div className="min-h-0 min-w-0 overflow-y-auto">
            <ChannelHealthPanel
              health={health}
              loading={healthLoading}
              onRefresh={refreshHealth}
              onSyncChannel={handleSyncChannel}
              syncingChannel={syncingChannel}
              rulesPanel={<OrganizeSettingsPanel client={client} onSaved={() => void refreshAll()} demo={demoMode} />}
              hub={hubConnection}
              onGoogleConnected={handleGoogleConnected}
            />
          </div>
        )}
        </Suspense>
      </main>

      {newChatOpen && (
        <Suspense fallback={<p role="status">Loading new chat…</p>}>
          <NewChatDialog
            client={client}
            channels={channels}
            onClose={() => setNewChatOpen(false)}
            onOpenThread={id => {
              setNewChatOpen(false);
              setSelectedChannel(null);
              navigate("all", null, id);
              void refreshAll();
            }}
          />
        </Suspense>
      )}

      <CommandSearch
        open={searchOpen}
        onOpenChange={setSearchOpen}
        channels={channels}
        onSelectThread={(id, messageId) => {
          setSelectedChannel(null);
          navigate("all", null, id, messageId);
        }}
        onSelectView={(view) => handleSelectView(view)}
        showPeople={people.state.enabled}
      />
    </div>
  );
}

export function App() {
  const { client, demo } = useMemo(() => createHubClient(), []);
  return (
    <CommsHubProvider client={client}>
      <InboxWorkspace demoMode={demo} client={client} />
    </CommsHubProvider>
  );
}

export default App;
