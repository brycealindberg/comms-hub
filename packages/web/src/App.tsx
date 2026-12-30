import { useCallback, useEffect, useMemo, useState } from "react";
import type { CommsMessage, ListThreadsQuery } from "@comms-hub/contracts";
import {
  CommsHubProvider,
  useCommsHub,
  useHubHealth,
  useProfiles,
  useThreadMessages,
  useThreads,
} from "@comms-hub/react";
import { MenuIcon, MoonIcon, SearchIcon, SunIcon } from "lucide-react";

import {
  ChannelHealthPanel,
  ClientsView,
  CommandSearch,
  CommsSidebar,
  ComposerBar,
  ContractorDraftsView,
  ConversationView,
  DigestView,
  PeopleView,
  ThreadList,
  type NavView,
} from "@/components/comms";
import { compareThreadsByDecisionPriority } from "@/components/comms/decisionMeta";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useContractorDrafts } from "@/hooks/use-contractor-drafts";
import { usePeopleAccess } from "@/hooks/use-people-access";
import { useTheme } from "@/hooks/use-theme";
import { DemoCommsHubClient } from "@/lib/demoClient";
import { createHubClient } from "@/lib/hubClient";
import { cn } from "@/lib/utils";

const VIEW_TITLES: Record<NavView, string> = {
  "needs-you": "Needs You",
  drafts: "Drafts to approve",
  people: "People & access",
  all: "All Inbox",
  clients: "Clients",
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

function InboxWorkspace({ demoMode }: { demoMode: boolean }) {
  const { client, connectionState, syncNow, refreshAll } = useCommsHub();
  const { health, channels, features, loading: healthLoading, refresh: refreshHealth } = useHubHealth();
  const { profiles } = useProfiles();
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
  const [searchOpen, setSearchOpen] = useState(false);
  const [replyTo, setReplyTo] = useState<CommsMessage | null>(null);
  const [highlightMessageId, setHighlightMessageId] = useState<string | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);
  const [syncingChannel, setSyncingChannel] = useState<string | null>(null);
  const [organizing, setOrganizing] = useState(false);

  const threadQuery = useMemo<ListThreadsQuery>(
    () => ({
      includeSnoozed: true,
      excludeNoise: false,
      limit: 200,
    }),
    [],
  );

  const {
    threads: allThreads,
    clients,
    needsYou,
    unreadSummary,
    loading: threadsLoading,
    organize,
  } = useThreads(threadQuery);

  const noiseThreads = useMemo(
    () => allThreads.filter((t) => t.noiseKind !== null && t.noiseKind !== undefined),
    [allThreads],
  );

  const needsYouClean = useMemo(
    () => needsYou.filter((t) => !t.noiseKind).sort(compareThreadsByDecisionPriority),
    [needsYou],
  );

  const visibleThreads = useMemo(() => {
    let list = allThreads;
    if (activeView === "needs-you") {
      list = needsYouClean;
    } else if (activeView === "noise") {
      list = noiseThreads;
    } else if (activeView === "all" || activeView === "clients") {
      list = allThreads.filter((t) => !t.noiseKind);
    }
    if (selectedClientId) {
      list = list.filter((t) => (t.clientId || "unsorted") === selectedClientId);
    }
    if (selectedChannel) {
      list = list.filter((t) => t.channel === selectedChannel);
    }
    return list;
  }, [activeView, allThreads, needsYouClean, noiseThreads, selectedClientId, selectedChannel]);

  const effectiveThreadId = useMemo(() => {
    if (selectedThreadId && visibleThreads.some((t) => t.id === selectedThreadId)) {
      return selectedThreadId;
    }
    if (selectedClientId) {
      return visibleThreads[0]?.id ?? null;
    }
    if (selectedThreadId && allThreads.some((t) => t.id === selectedThreadId)) {
      return selectedThreadId;
    }
    return visibleThreads[0]?.id ?? allThreads[0]?.id ?? null;
  }, [selectedThreadId, visibleThreads, allThreads, selectedClientId]);

  const selectedThread = useMemo(
    () => allThreads.find((t) => t.id === effectiveThreadId) ?? null,
    [allThreads, effectiveThreadId],
  );

  const selectedChannelHealth = useMemo(
    () => (selectedThread ? channels.find((c) => c.channel === selectedThread.channel) : undefined),
    [channels, selectedThread],
  );

  const {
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

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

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

  const handleSelectView = useCallback((view: NavView) => {
    setActiveView(view);
    setSelectedClientId(null);
    setSelectedPersonId(null);
    setSelectedChannel(null);
    setMobileNavOpen(false);
    setMobilePane("list");
  }, []);

  const handleSelectClient = useCallback((clientId: string) => {
    setActiveView("clients");
    setSelectedClientId(clientId);
    setSelectedChannel(null);
    setSelectedThreadId(null);
    setMobileNavOpen(false);
    setMobilePane("list");
  }, []);

  const handleSelectThread = useCallback((threadId: string, messageId?: string) => {
    setSelectedThreadId(threadId);
    setReplyTo(null);
    setHighlightMessageId(messageId ?? null);
    setMobilePane("thread");
    setActiveView((curr) =>
      curr === "drafts" || curr === "people" || curr === "digest" || curr === "channels" || (curr === "clients" && selectedClientId === null)
        ? "all"
        : curr,
    );
  }, [selectedClientId]);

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

  const isInboxView =
    activeView === "needs-you" ||
    activeView === "all" ||
    activeView === "noise" ||
    (activeView === "clients" && selectedClientId !== null);

  const sidebarElement = (
    <CommsSidebar
      activeView={activeView}
      onSelectView={handleSelectView}
      clientCount={namedClientCount}
      needsYouCount={needsYouClean.length}
      draftCount={contractorDrafts.enabled ? contractorDrafts.drafts.length : null}
      showPeople={people.state.enabled}
      totalUnread={unreadSummary.totalUnread}
      noiseCount={noiseThreads.length}
      channels={channels}
      connectionState={connectionState}
      theme={theme}
      onToggleTheme={toggleTheme}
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
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground">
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
          {sidebarElement}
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
                onSelectChannel={setSelectedChannel}
                showNoise={activeView === "noise"}
                loading={threadsLoading}
                organizing={organizing}
                onOrganize={handleOrganize}
                onSyncNow={handleSyncAll}
                syncing={syncingAll}
                title={listTitle}
                onBack={
                  activeView === "clients" && selectedClientId !== null
                    ? () => setSelectedClientId(null)
                    : undefined
                }
                backLabel="Clients"
                emptyMessage={
                  activeView === "needs-you"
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
                onBack={() => setMobilePane("list")}
                onReply={(msg) => setReplyTo(msg)}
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
                  selectedThread ? (
                    <ComposerBar
                      thread={selectedThread}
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
              hub={hubConnection}
              onGoogleConnected={handleGoogleConnected}
            />
          </div>
        )}
      </main>

      <CommandSearch
        open={searchOpen}
        onOpenChange={setSearchOpen}
        channels={channels}
        onSelectThread={handleSelectThread}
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
      <InboxWorkspace demoMode={demo} />
    </CommsHubProvider>
  );
}

export default App;
