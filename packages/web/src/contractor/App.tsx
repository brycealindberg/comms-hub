import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ClientRoute, CommsThread, ContractorDraftView, ContractorSendCheck } from "@comms-hub/contracts";
import {
  BriefcaseIcon,
  InboxIcon,
  KeyRoundIcon,
  MenuIcon,
  MoonIcon,
  PencilLineIcon,
  PlugIcon,
  SearchIcon,
  SunIcon,
  UnplugIcon,
  ZapIcon,
} from "lucide-react";

// From the files, not from the index: that would put the owner's views in this app's build too.
import { getInitials } from "@/components/comms/channelMeta";
import { ClientsView } from "@/components/comms/ClientsView";
import { CommandSearch } from "@/components/comms/CommandSearch";
import { CommsSidebar, NavItem } from "@/components/comms/CommsSidebar";
import { ConversationView } from "@/components/comms/ConversationView";
import { compareThreadsByDecisionPriority } from "@/components/comms/decisionMeta";
import { ThreadList } from "@/components/comms/ThreadList";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Separator } from "@/components/ui/separator";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useTheme } from "@/hooks/use-theme";
import { cn } from "@/lib/utils";

import { draftsInConversation, firstView, toChannelHealth, toHeaderThread, toMessage, toThread } from "./adapt";
import { ContractorApiError, toError, type ContractorClient } from "./client";
import { ConnectView } from "./ConnectView";
import { DraftComposer } from "./DraftComposer";
import { DraftsView } from "./DraftsView";
import { createSearchHook, useConnection, useConversation, useInbox, type Track } from "./hooks";
import { PendingDrafts } from "./PendingDrafts";
import { SendDialog, type SendStop } from "./SendDialog";
import { restoreDraft, unsentKey, type SaveRequest } from "./unsent";

type View = "needs-reply" | "all" | "clients" | "drafts" | "connect";

const VIEWS: readonly { view: View; title: string; icon: typeof ZapIcon }[] = [
  { view: "needs-reply", title: "Needs a reply", icon: ZapIcon },
  { view: "all", title: "All Inbox", icon: InboxIcon },
  { view: "clients", title: "Clients", icon: BriefcaseIcon },
  { view: "drafts", title: "Drafts", icon: PencilLineIcon },
  { view: "connect", title: "Connect AI tools", icon: PlugIcon },
];

const NO_ACCOUNT_NAME = "The owner";
const SIGN_OUT_PATH = "/cdn-cgi/access/logout";

function initialLocation() {
  const params = new URLSearchParams(window.location.search);
  const clientId = params.get("client");
  const view = VIEWS.find((item) => item.view === params.get("view"))?.view;
  return { view: view ?? (clientId ? "clients" : null), clientId, threadId: params.get("thread") } as const;
}

const WIDE = window.matchMedia("(min-width: 64rem)");
const subscribeWide = (listener: () => void) => {
  WIDE.addEventListener("change", listener);
  return () => WIDE.removeEventListener("change", listener);
};
const subscribeShown = (listener: () => void) => {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
};

function LoginEnded() {
  return (
    <main className="flex h-dvh w-full bg-background text-foreground">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <KeyRoundIcon />
          </EmptyMedia>
          <EmptyTitle role="alert">Your login ended</EmptyTitle>
          <EmptyDescription>Sign in again to go on. Text you have not saved is still here afterwards.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button onClick={() => window.location.reload()}>Sign in again</Button>
        </EmptyContent>
      </Empty>
    </main>
  );
}

function AccountRow({ name }: { name: string }) {
  return (
    <>
      <Separator />
      <div className="flex min-w-0 items-center gap-2 px-3 py-2">
        <Avatar className="size-7 shrink-0">
          <AvatarFallback>{getInitials(name)}</AvatarFallback>
        </Avatar>
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={name}>{name}</span>
        {/* A plain link: Button would announce it as a button. */}
        <a href={SIGN_OUT_PATH} className={buttonVariants({ variant: "ghost", size: "sm" })}>
          Sign out
        </a>
      </div>
    </>
  );
}

function draftBadge(thread: CommsThread) {
  const count = thread.pendingOutboxCount ?? 0;
  return count > 0 && <Badge variant="warning">{count === 1 ? "Draft waiting" : `${count} drafts waiting`}</Badge>;
}

function Workspace({
  client,
  demo,
  track,
  connection,
}: {
  client: ContractorClient;
  demo: boolean;
  track: Track;
  connection: ReturnType<typeof useConnection>["state"];
}) {
  // A reload during a send, or with its question open, would hide what became of the reply.
  const sending = useRef(false);
  const { me, lists, drafts, error, refresh, putDraft, markRead } = useInbox(client, track, sending);
  const { theme, toggle: toggleTheme } = useTheme();
  const [useHits] = useState(() => createSearchHook(client, track));

  const [start] = useState(initialLocation);
  const [chosenView, setActiveView] = useState<View | null>(start.view);
  const activeView = chosenView ?? "needs-reply";
  const [selectedClientId, setSelectedClientId] = useState<string | null>(start.clientId);
  const [selectedChannel, setSelectedChannel] = useState<string | null>(null);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(start.threadId);
  const [mobilePane, setMobilePane] = useState<"list" | "thread">(start.threadId ? "thread" : "list");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [highlightMessageId, setHighlightMessageId] = useState<string | null>(null);
  const [focusThreadId, setFocusThreadId] = useState<string | null>(null);

  const [sendStop, setSendStop] = useState<SendStop | null>(null);
  const showStop = useCallback((stop: SendStop | null) => {
    sending.current = stop !== null;
    setSendStop(stop);
  }, []);

  const ownerName = me?.ownerName ?? NO_ACCOUNT_NAME;
  const personId = me?.id;
  const threads = useMemo(() => (lists?.threads ?? []).map(toThread), [lists]);
  const channels = useMemo(() => (lists?.channels ?? []).map(toChannelHealth), [lists]);
  const clients = useMemo<ClientRoute[]>(() => {
    const names = new Map(threads.map((thread) => [thread.clientId, thread.clientName ?? "Unsorted"]));
    names.delete("unsorted");
    return [...names].map(([id, name]) => ({ id, name }));
  }, [threads]);
  const needsReply = useMemo(
    () => threads.filter((thread) => thread.needsReply).sort(compareThreadsByDecisionPriority),
    [threads],
  );
  // Chosen once, when the first list arrives, so a later poll cannot switch the view.
  if (lists && !chosenView) setActiveView(firstView(threads));
  const waitingCount = useMemo(() => drafts.filter((draft) => draft.state === "waiting").length, [drafts]);

  const visibleThreads = useMemo(
    () =>
      (activeView === "needs-reply" ? needsReply : threads).filter(
        (thread) =>
          (!selectedClientId || thread.clientId === selectedClientId) &&
          (!selectedChannel || thread.channel === selectedChannel),
      ),
    [activeView, needsReply, threads, selectedClientId, selectedChannel],
  );

  const inboxShown = activeView === "needs-reply" || activeView === "all" || (activeView === "clients" && !!selectedClientId);
  const selectedThread =
    threads.find((thread) => thread.id === selectedThreadId && (!selectedClientId || thread.clientId === selectedClientId)) ??
    visibleThreads[0] ??
    (selectedClientId ? null : threads[0]) ??
    null;
  const threadId = selectedThread?.id ?? null;
  const replyToOf = useCallback((id: string) => lists?.threads.find((thread) => thread.id === id)?.replyTo ?? null, [lists]);
  if (lists && threadId !== selectedThreadId) {
    // The choice is kept, so a new order after the next poll cannot open another conversation.
    setSelectedThreadId(threadId);
    // A link to a conversation that is not shared, or is not shared any more.
    if (selectedThreadId) setMobilePane("list");
  }

  const conversation = useConversation(client, track, inboxShown ? threadId : null);
  const channel = selectedThread?.channel;
  const converted = useMemo(
    () => (channel ? (conversation.page?.messages ?? []).map((message) => toMessage(message, channel)) : []),
    [conversation.page, channel],
  );
  const [imagesLoaded, setImagesLoaded] = useState(0);
  // An image makes the conversation taller when it arrives. A new list lets a reader who is at the end stay there.
  const messages = useMemo(() => [...converted], [converted, imagesLoaded]);
  const headerThread = useMemo(() => selectedThread && toHeaderThread(selectedThread), [selectedThread]);

  const wide = useSyncExternalStore(subscribeWide, () => WIDE.matches);
  const tabShown = useSyncExternalStore(subscribeShown, () => !document.hidden);
  const reading = tabShown && inboxShown && (wide || mobilePane === "thread") && !!conversation.page;
  const unreadCount = selectedThread?.unreadCount ?? 0;
  const lastShownId = conversation.page?.messages.at(-1)?.id;
  const markedId = useRef<string | null>(null);
  useEffect(() => {
    if (!reading || !threadId || !lastShownId || unreadCount === 0 || connection !== "open") return;
    // The count can include a message that is not on the screen yet, so the same last message is marked only once.
    if (markedId.current === lastShownId) return;
    markedId.current = lastShownId;
    markRead(threadId, lastShownId).catch(() => {
      // A failure only leaves the number in the list. The next change tries again.
      markedId.current = null;
    });
  }, [reading, threadId, lastShownId, unreadCount, connection, markRead]);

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

  const attachmentUrl = useCallback((id: string) => client.attachmentUrl(id), [client]);
  const clearFocus = useCallback(() => setFocusThreadId(null), []);

  const selectView = useCallback((view: View) => {
    setActiveView(view);
    setSelectedClientId(null);
    setSelectedChannel(null);
    setMobileNavOpen(false);
    setMobilePane("list");
  }, []);

  const selectClient = (clientId: string) => {
    setSelectedClientId(clientId);
    setSelectedChannel(null);
    setSelectedThreadId(null);
    setMobilePane("list");
  };

  const openThread = useCallback(
    (id: string, messageId?: string) => {
      const inClient = !!selectedClientId && threads.some((t) => t.id === id && t.clientId === selectedClientId);
      setSelectedThreadId(id);
      setHighlightMessageId(messageId ?? null);
      setMobilePane("thread");
      if (!inClient) {
        setSelectedClientId(null);
        setActiveView((view) => (view === "needs-reply" ? view : "all"));
      }
    },
    [selectedClientId, threads],
  );

  const saveDraft = useCallback(
    (id: string, request: SaveRequest) =>
      track(client.saveDraft(id, { ...request, lastShownMessageId: lastShownId ?? null })),
    [client, track, lastShownId],
  );
  const uploadFile = useCallback((id: string, file: File) => track(client.uploadFile(id, file)), [client, track]);
  const withdrawDraft = useCallback(
    async (draft: ContractorDraftView) => {
      try {
        putDraft(await track(client.withdrawDraft(draft.id)));
      } catch (err) {
        // The owner may have decided in the meantime, so the card needs the new state.
        refresh();
        throw err;
      }
    },
    [client, track, putDraft, refresh],
  );
  const editDraft = useCallback(
    async (draft: ContractorDraftView) => {
      await withdrawDraft(draft);
      if (personId) restoreDraft(unsentKey(personId, draft.threadId), draft);
      openThread(draft.threadId);
      setFocusThreadId(draft.threadId);
    },
    [withdrawDraft, openThread, personId],
  );

  const { refresh: refreshConversation } = conversation;
  const sendDraft = useCallback(
    async (
      draft: ContractorDraftView,
      recipient = replyToOf(draft.threadId)?.address ?? undefined,
      confirmed: readonly ContractorSendCheck[] = [],
    ) => {
      sending.current = true;
      try {
        const answer = await track(client.sendDraft(draft.id, { threadId: draft.threadId, recipient, confirmed }));
        putDraft(answer.draft);
        refreshConversation();
        showStop(
          answer.needsOwner ? { kind: "owner" }
            : answer.confirm.length > 0 ? { kind: "confirm", draft, recipient, checks: answer.confirm, confirmed }
            : answer.draft.failed ? { kind: "error", message: "The channel did not take it." } : null,
        );
        return answer.draft;
      } catch (err) {
        // The card is the only place that shows what became of it, and it needs the new state.
        putDraft(draft);
        showStop(err instanceof ContractorApiError && err.kind === "offline"
          ? { kind: "no-answer" } : { kind: "error", message: toError(err).message });
        return null;
      }
    },
    [client, track, putDraft, refreshConversation, replyToOf, showStop],
  );
  const onSend = me?.canSend ? sendDraft : null;

  const pendingDrafts = useMemo(
    () => (threadId ? draftsInConversation(drafts, threadId, Date.now()) : []),
    [drafts, threadId],
  );
  const afterMessages = useMemo(
    () =>
      pendingDrafts.length > 0 && conversation.page ? (
        <PendingDrafts
          drafts={pendingDrafts}
          ownerName={ownerName}
          onEdit={editDraft}
          onWithdraw={withdrawDraft}
          onSend={onSend}
          replyToOf={replyToOf}
        />
      ) : null,
    [pendingDrafts, conversation.page, ownerName, editDraft, withdrawDraft, onSend, replyToOf],
  );

  const quickActions = useMemo(
    () => VIEWS.map(({ view, title, icon: Icon }) => ({ label: `Go to ${title}`, icon: <Icon />, onSelect: () => selectView(view) })),
    [selectView],
  );

  const viewTitle = VIEWS.find(({ view }) => view === activeView)?.title ?? "";
  const listTitle = selectedClientId
    ? clients.find(({ id }) => id === selectedClientId)?.name ?? "Unsorted"
    : viewTitle;
  const counts: Partial<Record<View, number>> = {
    "needs-reply": needsReply.length,
    all: threads.reduce((sum, thread) => sum + thread.unreadCount, 0),
    clients: clients.length,
    drafts: waitingCount,
  };

  const sidebar = (
    <CommsSidebar
      nav={VIEWS.map(({ view, title, icon: Icon }) => (
        <NavItem
          key={view}
          icon={<Icon />}
          label={title}
          count={counts[view]}
          emphasis={view === "needs-reply"}
          active={activeView === view}
          onClick={() => selectView(view)}
        />
      ))}
      footer={me && <AccountRow name={me.name} />}
      channels={channels}
      connectionState={connection}
      theme={theme}
      onToggleTheme={toggleTheme}
      onOpenSearch={() => {
        setMobileNavOpen(false);
        setSearchOpen(true);
      }}
      demoMode={demo}
      className="h-full"
    />
  );

  const loading = !lists;
  const nothingShared = lists?.threads.length === 0;

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground">
      <header className="flex h-13 shrink-0 items-center justify-between gap-2 border-b border-border bg-sidebar px-3 lg:hidden">
        <div className="flex min-w-0 items-center gap-2">
          <Button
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
            variant="ghost"
            size="icon"
            className="size-9"
            aria-label="Search messages"
            onClick={() => setSearchOpen(true)}
          >
            <SearchIcon className="size-4" />
          </Button>
          <Button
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

      <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
        <SheetContent side="left" className="w-72 p-0">
          <SheetHeader className="sr-only">
            <SheetTitle>Comms Hub Navigation</SheetTitle>
          </SheetHeader>
          {sidebar}
        </SheetContent>
      </Sheet>

      <main
        className={cn(
          "grid min-h-0 flex-1 grid-cols-1",
          inboxShown && !nothingShared && !(error && loading)
            ? "lg:grid-cols-[248px_340px_minmax(0,1fr)]"
            : "lg:grid-cols-[248px_minmax(0,1fr)]",
        )}
      >
        <div className="hidden min-h-0 lg:block">{sidebar}</div>

        {error && loading ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <UnplugIcon />
              </EmptyMedia>
              <EmptyTitle role="alert">Could not load your conversations</EmptyTitle>
              <EmptyDescription>{error.message}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button onClick={refresh}>Try again</Button>
            </EmptyContent>
          </Empty>
        ) : activeView === "drafts" ? (
          <DraftsView
            drafts={drafts}
            threads={threads}
            ownerName={ownerName}
            loading={loading}
            onOpenThread={openThread}
            onEdit={editDraft}
            onWithdraw={withdrawDraft}
            onSend={onSend}
            replyToOf={replyToOf}
          />
        ) : activeView === "connect" ? (
          <ConnectView me={me} />
        ) : nothingShared ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <InboxIcon />
              </EmptyMedia>
              <EmptyTitle>No conversations yet</EmptyTitle>
              <EmptyDescription>
                {ownerName} chooses which conversations you can open. They show up here as soon as one is shared.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : inboxShown ? (
          <>
            <div
              className={cn("min-h-0 min-w-0", mobilePane === "thread" ? "hidden lg:flex lg:flex-col" : "flex flex-col")}
            >
              <ThreadList
                threads={visibleThreads}
                channels={channels}
                selectedThreadId={threadId}
                onSelectThread={openThread}
                selectedChannel={selectedChannel}
                onSelectChannel={setSelectedChannel}
                showNoise={false}
                loading={loading}
                title={listTitle}
                onBack={selectedClientId ? () => setSelectedClientId(null) : undefined}
                backLabel="Clients"
                emptyMessage={
                  activeView === "needs-reply"
                    ? "You are all caught up — no conversations waiting on a reply."
                    : "No conversations match the current filter."
                }
                ownName={ownerName}
                renderBadges={draftBadge}
                className="min-h-0 flex-1"
              />
            </div>
            <div
              className={cn("min-h-0 min-w-0", mobilePane === "list" ? "hidden lg:flex lg:flex-col" : "flex flex-col")}
              onLoadCapture={() => setImagesLoaded((count) => count + 1)}
            >
              <ConversationView
                thread={headerThread}
                channelHealth={channels.find((item) => item.channel === channel)}
                messages={messages}
                pendingOutbox={NO_OUTBOX}
                loading={conversation.loading}
                loadingMore={conversation.loadingMore}
                more={conversation.page?.more}
                error={conversation.error}
                attachmentUrl={attachmentUrl}
                hasEditHistory={false}
                onLoadMore={conversation.loadMore}
                onBack={() => setMobilePane("list")}
                afterMessages={afterMessages}
                highlightMessageId={highlightMessageId}
                className="min-h-0 flex-1"
                composerSlot={
                  threadId && personId && (
                    <DraftComposer
                      key={threadId}
                      threadId={threadId}
                      textKey={unsentKey(personId, threadId)}
                      ownerName={ownerName}
                      replyTo={replyToOf(threadId)}
                      filesRefused={lists?.threads.find(({ id }) => id === threadId)?.filesRefused ?? null}
                      focus={focusThreadId === threadId}
                      onFocused={clearFocus}
                      onUpload={uploadFile}
                      onSave={saveDraft}
                      onSaved={putDraft}
                      onSend={onSend}
                    />
                  )
                }
              />
            </div>
          </>
        ) : (
          <div className="min-h-0 min-w-0 overflow-y-auto">
            <ClientsView
              clients={clients}
              threads={threads}
              channels={channels}
              loading={loading}
              onSelectClient={selectClient}
              ownName={ownerName}
            />
          </div>
        )}
      </main>

      <CommandSearch
        open={searchOpen}
        onOpenChange={setSearchOpen}
        channels={channels}
        onSelectThread={openThread}
        quickActions={quickActions}
        useHits={useHits}
      />
      <SendDialog
        stop={sendStop}
        ownerName={ownerName}
        onClose={() => showStop(null)}
        onConfirm={({ draft, recipient, checks, confirmed }) => sendDraft(draft, recipient, [...confirmed, ...checks])}
      />
    </div>
  );
}

const NO_OUTBOX: readonly [] = [];

export function App({ client, demo }: { client: ContractorClient; demo: boolean }) {
  const { state, loginEnded, track } = useConnection();
  if (loginEnded) return <LoginEnded />;
  return <Workspace client={client} demo={demo} track={track} connection={state} />;
}
