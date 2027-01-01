"use client";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  computeUnreadSummary,
  filterNeedsYou,
  groupThreadsByClient,
  type DecisionFeedbackRequest,
  type ListThreadsQuery,
  type DigestQuery,
  type SearchQuery,
  type ThreadActionRequest,
} from "@comms-hub/contracts";
import { useStore } from "./context.tsx";
import { ComposerController } from "./composer.ts";
import type { CommsHubClientLike, CommsHubStore } from "./store.ts";

function useSnapshot(store: CommsHubStore) {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
function useLoad<T>(load: (signal: AbortSignal) => Promise<T>, enabled = true, delay = 0) {
  const active = useRef<AbortController | null>(null);
  const [state, set] = useState<{
    load: typeof load;
    data?: T;
    loading: boolean;
    error: Error | null;
  }>();
  const refresh = useCallback(async () => {
    active.current?.abort();
    if (!enabled) return;
    const request = new AbortController();
    active.current = request;
    const { signal } = request;
    set((old) => ({
      load,
      loading: true,
      error: null,
      data: old?.load === load ? old.data : undefined,
    }));
    try {
      const data = await load(signal);
      if (!signal.aborted) set({ load, data, loading: false, error: null });
    } catch (error) {
      if (!signal.aborted)
        set({ load, loading: false, error: error instanceof Error ? error : new Error(String(error)) });
    }
  }, [load, enabled]);
  useEffect(() => {
    const timer = delay > 0 ? setTimeout(refresh, delay) : undefined;
    if (!timer) void refresh();
    return () => {
      clearTimeout(timer);
      active.current?.abort();
    };
  }, [refresh, delay]);
  const current = enabled && state?.load === load ? state : undefined;
  return {
    data: current?.data,
    loading: current?.loading ?? enabled,
    error: current?.error ?? null,
    refresh,
  };
}
export function useCommsHub() {
  const store = useStore();
  const { connectionState, lastSeq } = useSnapshot(store);
  return { client: store.client, store, connectionState, lastSeq, refreshAll: store.refreshAll,
    uploadAttachment: store.uploadAttachment, syncNow: store.syncNow };
}
export function useHubHealth() {
  const store = useStore();
  const { health } = useSnapshot(store);
  const { loading, error, refresh } = useLoad(store.loadHealth);
  return {
    health,
    channels: health?.channels ?? [],
    macEdgeConnected: health?.macEdgeConnected ?? false,
    features: health?.features,
    loading,
    error,
    refresh,
  };
}
export function useThreads(query: ListThreadsQuery = {}) {
  const store = useStore();
  const key = JSON.stringify(query);
  const { lists, listRevision, connectionState } = useSnapshot(store);
  const list = lists[key];
  const load = useCallback(() => store.loadThreads(JSON.parse(key)), [store, key]);
  const { loading, error, refresh } = useLoad(load);
  const [pagination, setPagination] = useState<{ key: string; busy: boolean; error?: Error }>();
  const current = pagination?.key === key ? pagination : undefined;
  const loadMore = useCallback(async () => {
    if (!list?.nextCursor || loading || current?.busy) return;
    setPagination({ key, busy: true });
    try {
      await store.loadMoreThreads(list.query);
      setPagination({ key, busy: false });
    } catch (error) {
      setPagination({ key, busy: false, error: error instanceof Error ? error : new Error(String(error)) });
    }
  }, [store, key, list, loading, current]);
  const revision = useRef(listRevision);
  useEffect(() => {
    if (revision.current === listRevision || current?.busy || connectionState === "catching_up") return;
    const timer = setTimeout(() => {
      revision.current = listRevision;
      void refresh();
    }, 350);
    return () => clearTimeout(timer);
  }, [listRevision, current?.busy, connectionState, refresh]);
  const threads = list?.threads ?? [];
  const clients = list?.clients ?? [];
  const organize = useCallback(
    async (input?: Parameters<CommsHubClientLike["organize"]>[0]) => {
      const response = await store.client.organize(input);
      await store.refreshAll();
      return response;
    },
    [store],
  );
  return {
    threads,
    clients,
    needsYou: query.needsYou ? threads : filterNeedsYou(threads),
    clientGroups: groupThreadsByClient(threads, clients),
    unreadSummary: {
      ...computeUnreadSummary(threads),
      totalUnread: list?.totalUnread ?? 0,
      totalNeedsReply: list?.totalNeedsReply ?? 0,
    },
    totalUnread: list?.totalUnread ?? 0,
    totalNeedsReply: list?.totalNeedsReply ?? 0,
    totalNeedsYou: list?.totalNeedsYou,
    noiseCount: list?.noiseCount,
    nextCursor: list?.nextCursor ?? null,
    loadMore,
    loadingMore: current?.busy ?? false,
    loading,
    error: error ?? current?.error ?? null,
    retry: current?.error ? loadMore : refresh,
    refresh,
    updateThread: store.updateThread,
    markRead: store.markRead,
    submitDecisionFeedback: store.submitDecisionFeedback,
    organize,
  };
}
export function useThreadMessages(threadId: string | null, opts: { limit?: number } = {}) {
  const store = useStore();
  const snapshot = useSnapshot(store);
  const id = threadId ?? "";
  const limit = opts.limit;
  const page = snapshot.pages[id];
  const load = useCallback(() => store.loadMessages(id, limit), [store, id, limit]);
  const { loading, error, refresh } = useLoad(load, !!id);
  const older = useCallback(async () => {
    if (page?.more) await store.loadMessages(id, limit, page.more);
  }, [store, id, limit, page]);
  const [pagination, setPagination] = useState<{ load: typeof older; busy: boolean; error?: Error }>();
  const loadMore = useCallback(async () => {
    if (!page?.more || loading) return;
    setPagination({ load: older, busy: true });
    try {
      await older();
      setPagination({ load: older, busy: false });
    } catch (error) {
      setPagination({
        load: older,
        busy: false,
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }, [page, older, loading]);
  const current = pagination?.load === older ? pagination : undefined;
  const selected = () => {
    if (!threadId) throw new Error("Select a thread");
    return threadId;
  };
  return {
    thread: snapshot.threadsById[id] ?? null,
    messages: snapshot.messagesByThread[id] ?? [],
    pendingOutbox: snapshot.pendingOutboxByThread[id] ?? [],
    truncated: page?.truncated ?? false,
    more: page?.more ?? null,
    loading,
    loadingMore: current?.busy ?? false,
    error: error ?? current?.error ?? null,
    loadMore,
    refresh,
    toggleReaction: (messageId: string, emoji: string, remove?: boolean) =>
      store.toggleReaction(selected(), messageId, emoji, remove),
    editMessage: (messageId: string, text: string) => store.editMessage(selected(), messageId, text),
    deleteMessage: (messageId: string) => store.deleteMessage(selected(), messageId),
    markRead: () => store.markRead(selected()),
    submitDecisionFeedback: (req: DecisionFeedbackRequest) =>
      store.submitDecisionFeedback(selected(), req),
    snooze: (snoozedUntil: number | null) => store.updateThread(selected(), { snoozedUntil }),
    mute: (muted = true) => store.updateThread(selected(), { muted }),
    performAction: async (input: ThreadActionRequest) => {
      const result = await store.client.performThreadAction(selected(), input);
      await store.refreshAll();
      return result;
    },
  };
}
export function useComposer(threadId: string | null) {
  const { client, uploadAttachment, syncNow } = useStore();
  const controller = useMemo(() => new ComposerController(client, threadId), [client, threadId]);
  useEffect(() => controller.discard, [controller]);
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const { prepare, send, rewrite, discard, reset } = controller;
  return { ...state, prepare, send, rewrite, discard, reset, uploadAttachment, syncNow };
}
export type SearchOptions = Omit<SearchQuery, "q"> & { debounceMs?: number };
export function useSearch(
  query: string,
  { channel, clientId, limit, debounceMs = 250 }: SearchOptions = {},
) {
  const { client } = useStore();
  const q = query.trim();
  const load = useCallback(
    (signal: AbortSignal) => client.search({ q, channel, clientId, limit }, signal),
    [client, q, channel, clientId, limit],
  );
  const { data, ...status } = useLoad(load, !!q, debounceMs);
  return { hits: data?.hits ?? [], ...status };
}
export function useDigest(query: DigestQuery = {}) {
  const { client } = useStore();
  const key = JSON.stringify(query);
  const load = useCallback(
    (signal: AbortSignal) => client.digest(JSON.parse(key), signal),
    [client, key],
  );
  const { data, ...status } = useLoad(load);
  return { digest: data ?? null, ...status };
}
export function useProfiles() {
  const store = useStore();
  const { profiles } = useSnapshot(store);
  const { loading, error, refresh } = useLoad(store.loadProfiles);
  return {
    profiles,
    defaultProfile: profiles.find((profile) => profile.isDefault) ?? null,
    loading,
    error,
    refresh,
  };
}
