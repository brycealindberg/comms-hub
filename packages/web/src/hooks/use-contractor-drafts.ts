import { useCallback, useEffect, useRef, useState } from "react";
import { CommsHubApiError, type ContractorDraft } from "@comms-hub/contracts";
import { useCommsHub } from "@comms-hub/react";

const POLL_MS = 30_000;

interface State {
  readonly enabled: boolean;
  readonly drafts: readonly ContractorDraft[];
  readonly loading: boolean;
  readonly error: Error | null;
}

export function useContractorDrafts() {
  const { client } = useCommsHub();
  const [state, setState] = useState<State>({ enabled: false, drafts: [], loading: true, error: null });
  /** The owner's edits by draft and conversation. They live here so that opening a conversation does not drop them. */
  const [edits] = useState(() => new Map<string, string>());
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++latest.current;
    let next: Partial<State>;
    try {
      const response = await client.listContractorDrafts?.({ state: "pending" });
      next = { enabled: response?.enabled ?? false, drafts: response?.drafts ?? [], error: null };
    } catch (err) {
      const missing = err instanceof CommsHubApiError && err.status === 404;
      next = missing
        ? { enabled: false, drafts: [], error: null }
        : { error: err instanceof Error ? err : new Error(String(err)) };
    }
    if (request === latest.current) setState((old) => ({ ...old, ...next, loading: false }));
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const polling = state.enabled || state.error !== null;
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [polling, refresh]);

  return { ...state, edits, refresh };
}
