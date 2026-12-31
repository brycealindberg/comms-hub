import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type {
  ChannelId,
  ContractorDraftView,
  ContractorMe,
  ContractorMessagesResponse,
  ContractorThreadsResponse,
  SearchHit,
} from "@comms-hub/contracts";
import type { SearchOptions } from "@comms-hub/react";

import type { SidebarConnectionState } from "@/components/comms/CommsSidebar";

import { keepIfSame, mergeEarlier, mergeLatest, toSearchHit } from "./adapt";
import { ContractorApiError, toError, type ContractorClient } from "./client";
import { isUploading } from "./unsent";

export const LISTS_POLL_MS = 10_000;
export const CONVERSATION_POLL_MS = 5_000;

/** Runs `load` now and then again on a timer. It stops while the tab is hidden and runs at once when it is shown. */
function usePolling(load: ((isPoll: boolean) => void) | null, everyMs: number) {
  useEffect(() => {
    if (!load) return;
    let timer: number | undefined;
    const restart = () => {
      window.clearInterval(timer);
      if (document.hidden) return;
      load(false);
      timer = window.setInterval(() => load(true), everyMs);
    };
    restart();
    document.addEventListener("visibilitychange", restart);
    window.addEventListener("online", restart);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", restart);
      window.removeEventListener("online", restart);
    };
  }, [load, everyMs]);
}

/** Every request goes through `track`, so one place knows whether the hub answers and whether the login still holds. */
export function useConnection() {
  const [state, setState] = useState<SidebarConnectionState>("connecting");
  const [loginEnded, setLoginEnded] = useState(false);

  useEffect(() => {
    const onOffline = () => setState("offline");
    window.addEventListener("offline", onOffline);
    return () => window.removeEventListener("offline", onOffline);
  }, []);

  const track = useCallback(async <T>(work: Promise<T>): Promise<T> => {
    try {
      const result = await work;
      setState("open");
      return result;
    } catch (error) {
      const kind = error instanceof ContractorApiError ? error.kind : "offline";
      if (kind === "login") setLoginEnded(true);
      else if (kind === "refused") setState("open");
      else setState(navigator.onLine ? "reconnecting" : "offline");
      throw error;
    }
  }, []);

  return { state, loginEnded, track };
}

export type Track = ReturnType<typeof useConnection>["track"];

const isTyping = () => document.activeElement?.matches("input, textarea") ?? false;

interface InboxState {
  readonly me: ContractorMe | null;
  readonly lists: ContractorThreadsResponse | null;
  readonly drafts: readonly ContractorDraftView[];
  readonly error: Error | null;
}

/** While `keepOpen` is true or a file uploads, a newer page waits. */
export function useInbox(client: ContractorClient, track: Track, keepOpen: RefObject<boolean>) {
  const [state, setState] = useState<InboxState>({ me: null, lists: null, drafts: [], error: null });
  const latest = useRef(0);
  const busy = useRef(false);
  const personId = useRef<string | null>(null);
  const pageVersion = useRef<string | null>(null);

  const load = useCallback(
    async (isPoll: boolean) => {
      if (isPoll && busy.current) return;
      const request = ++latest.current;
      busy.current = true;
      let update: (old: InboxState) => InboxState;
      try {
        const [answer, lists, { drafts }] = await track(Promise.all([client.me(), client.threads(), client.drafts()]));
        const { pageVersion: version, ...me } = answer;
        personId.current ??= me.id;
        pageVersion.current ??= version;
        // Someone else signed in, in another tab, so nothing that is open here is theirs. Or the hub has a newer page.
        if (personId.current !== me.id || (pageVersion.current !== version && !isTyping() && !isUploading() && !keepOpen.current)) {
          window.location.reload();
          return;
        }
        update = (old) => keepIfSame(old, {
          me: keepIfSame(old.me, me),
          lists: keepIfSame(old.lists, lists),
          drafts: keepIfSame(old.drafts, drafts),
          error: null,
        });
      } catch (error) {
        update = (old) => ({ ...old, error: toError(error) });
      }
      // A newer request, or an action, makes this answer out of date.
      if (request !== latest.current) return;
      busy.current = false;
      setState(update);
    },
    [client, track, keepOpen],
  );
  usePolling(load, LISTS_POLL_MS);

  const refresh = useCallback(() => void load(false), [load]);

  const putDraft = useCallback(
    (draft: ContractorDraftView) => {
      setState((old) => ({ ...old, drafts: [draft, ...old.drafts.filter(({ id }) => id !== draft.id)] }));
      refresh();
    },
    [refresh],
  );

  const markRead = useCallback(
    async (threadId: string, messageId: string) => {
      await track(client.markRead(threadId, messageId));
      refresh();
    },
    [client, track, refresh],
  );

  return { ...state, refresh, putDraft, markRead };
}

interface ConversationProblem {
  readonly threadId: string;
  readonly error: Error;
  /** Someone asked for more messages, so the answer is shown whatever it is. */
  readonly asked: boolean;
}

export function useConversation(client: ContractorClient, track: Track, threadId: string | null) {
  const [pages, setPages] = useState<Readonly<Record<string, ContractorMessagesResponse>>>({});
  const [problem, setProblem] = useState<ConversationProblem | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const latest = useRef(0);
  const busy = useRef(false);

  const fail = useCallback((threadId: string, error: unknown, asked: boolean) => {
    setProblem({ threadId, error: toError(error), asked });
    // It is not shared any more, so what was loaded must not stay or come back later.
    if (error instanceof ContractorApiError && error.status === 404) setPages(({ [threadId]: _, ...others }) => others);
  }, []);

  const load = useCallback(
    async (isPoll: boolean) => {
      if (!threadId || (isPoll && busy.current)) return;
      const request = ++latest.current;
      busy.current = true;
      try {
        const page = await track(client.messages(threadId));
        if (request !== latest.current) return;
        setPages((old) => {
          const next = keepIfSame(old[threadId], mergeLatest(old[threadId], page));
          return next && next !== old[threadId] ? { ...old, [threadId]: next } : old;
        });
        setProblem(null);
      } catch (error) {
        if (request !== latest.current) return;
        fail(threadId, error, false);
      } finally {
        if (request === latest.current) busy.current = false;
      }
    },
    [client, track, threadId, fail],
  );
  usePolling(threadId ? load : null, CONVERSATION_POLL_MS);

  const page = threadId ? pages[threadId] : undefined;
  const more = page?.more ?? null;

  const loadMore = useCallback(async () => {
    if (!threadId || !more) return;
    setLoadingMore(true);
    try {
      const earlier = await track(client.messages(threadId, more));
      setPages((old) => {
        const current = old[threadId];
        return current ? { ...old, [threadId]: mergeEarlier(current, earlier, more) } : old;
      });
      setProblem(null);
    } catch (error) {
      fail(threadId, error, true);
    } finally {
      setLoadingMore(false);
    }
  }, [client, track, threadId, more, fail]);

  const refresh = useCallback(() => void load(false), [load]);
  const shown = problem?.threadId === threadId ? problem : null;
  // The status pill already shows a lost connection, so messages that are on the screen need no second notice.
  const hidden = page && !shown?.asked && shown?.error instanceof ContractorApiError && shown.error.kind === "offline";
  return {
    page,
    loading: !page && !shown,
    loadingMore,
    error: hidden ? null : shown?.error ?? null,
    loadMore,
    refresh,
  };
}

/** Search for the shared search window. The result has the same shape as the owner's `useSearch`. */
export function createSearchHook(client: ContractorClient, track: Track) {
  return function useContractorHits(query: string, { channel, limit, debounceMs = 250 }: SearchOptions) {
    const q = query.trim();
    const key = `${channel ?? ""}\n${q}`;
    const [result, setResult] = useState<{ key: string; hits: readonly SearchHit[]; error: Error | null } | null>(null);

    useEffect(() => {
      if (!q) return;
      let current = true;
      const timer = window.setTimeout(async () => {
        try {
          const { hits } = await track(client.search({ q, channel: channel as ChannelId | undefined, limit }));
          if (current) setResult({ key, hits: hits.map((hit) => toSearchHit(hit, q)), error: null });
        } catch (error) {
          if (current) setResult({ key, hits: [], error: toError(error) });
        }
      }, debounceMs);
      return () => {
        current = false;
        window.clearTimeout(timer);
      };
    }, [q, key, channel, limit, debounceMs]);

    return useMemo(() => ({
      hits: q && result ? result.hits : [],
      loading: !!q && result?.key !== key,
      error: result?.key === key ? result.error : null,
    }), [q, key, result]);
  };
}
