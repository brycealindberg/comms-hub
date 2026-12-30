import { useCallback, useEffect, useRef, useState } from "react";
import type { ContractorThreadOption, ListContractorThreadOptionsQuery } from "@comms-hub/contracts";
import { useCommsHub } from "@comms-hub/react";

const SEARCH_DELAY_MS = 250;
const PAGE = 30;
const FULL_PAGE = 100;

type Filter = Pick<ListContractorThreadOptionsQuery, "q" | "clientId" | "channel">;

interface State {
  readonly threads: readonly ContractorThreadOption[];
  readonly nextCursor: string | null;
  readonly loading: boolean;
  readonly error: Error | null;
}

const EMPTY: State = { threads: [], nextCursor: null, loading: true, error: null };

/** Conversations to choose from, page by page. A new filter starts again and drops answers for the old one. */
export function useThreadOptions({ q, clientId, channel }: Filter) {
  const { client } = useCommsHub();
  const [state, setState] = useState(EMPTY);
  const active = useRef<AbortController | null>(null);
  const latest = useRef(state);
  latest.current = state;

  const load = useCallback(
    async (from: State, everything: boolean): Promise<readonly ContractorThreadOption[] | null> => {
      active.current?.abort();
      const request = new AbortController();
      active.current = request;
      const byId = new Map(from.threads.map((thread) => [thread.id, thread]));
      let cursor = from.nextCursor;
      setState({ ...from, loading: true, error: null });
      try {
        if (!client.listContractorThreadOptions) throw new Error("This hub cannot list conversations");
        do {
          const page = await client.listContractorThreadOptions(
            { q: q || undefined, clientId, channel, cursor: cursor ?? undefined, limit: everything ? FULL_PAGE : PAGE },
            request.signal,
          );
          if (request.signal.aborted) return null;
          for (const thread of page.threads) byId.set(thread.id, thread);
          cursor = page.nextCursor;
        } while (everything && cursor !== null);
      } catch (err) {
        if (request.signal.aborted) return null;
        setState({
          threads: [...byId.values()], nextCursor: cursor, loading: false,
          error: err instanceof Error ? err : new Error(String(err)),
        });
        return null;
      }
      const threads = [...byId.values()];
      setState({ threads, nextCursor: cursor, loading: false, error: null });
      return threads;
    },
    [client, q, clientId, channel],
  );

  useEffect(() => {
    setState(EMPTY);
    const timer = setTimeout(() => void load(EMPTY, false), q ? SEARCH_DELAY_MS : 0);
    return () => {
      clearTimeout(timer);
      active.current?.abort();
    };
  }, [load, q]);

  const loadMore = useCallback(() => load(latest.current, false), [load]);
  /** Loads every page. Null means that it failed, or that the filter changed meanwhile. */
  const loadAll = useCallback(
    async () => (latest.current.nextCursor === null ? latest.current.threads : load(latest.current, true)),
    [load],
  );
  return { ...state, loadMore, loadAll };
}
