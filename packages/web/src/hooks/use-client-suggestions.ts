import { useCallback, useRef, useState } from "react";
import type { ContractorThreadOption, ListContractorThreadOptionsResponse } from "@comms-hub/contracts";
import { useCommsHub } from "@comms-hub/react";

import { useHubRefresh } from "@/hooks/use-hub-refresh";

const STORAGE_KEY = "comms-hub-people-ignored";
const PAGE = 100;

function readIgnored(): readonly string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((key) => typeof key === "string") : [];
  } catch {
    return [];
  }
}

/** Every conversation of these clients. The view leaves out the ones that are shared or ignored. */
export function useClientSuggestions(personId: string, clientIds: readonly string[]) {
  const { client } = useCommsHub();
  const [threads, setThreads] = useState<readonly ContractorThreadOption[]>([]);
  const [failed, setFailed] = useState(false);
  const [ignored, setIgnored] = useState(readIgnored);
  const latest = useRef(0);
  const key = JSON.stringify([...clientIds].sort());

  const refresh = useCallback(async () => {
    const request = ++latest.current;
    const readClient = async (clientId: string) => {
      const found: ContractorThreadOption[] = [];
      let cursor: string | null = null;
      do {
        const page: ListContractorThreadOptionsResponse | undefined = await client.listContractorThreadOptions?.({ clientId, limit: PAGE, cursor: cursor ?? undefined });
        found.push(...(page?.threads ?? []));
        cursor = page?.nextCursor ?? null;
      } while (cursor !== null && request === latest.current);
      return found;
    };
    try {
      const found = (await Promise.all((JSON.parse(key) as string[]).map(readClient))).flat();
      if (request !== latest.current) return;
      setThreads(found);
      setFailed(false);
    } catch {
      if (request === latest.current) setFailed(true);
    }
  }, [client, key]);
  useHubRefresh(refresh, false);

  const ignore = (threadId: string) => {
    const next = [...new Set([...readIgnored(), `${personId}:${threadId}`])];
    setIgnored(next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      return;
    }
  };

  return {
    suggestions: threads.filter((thread) => !ignored.includes(`${personId}:${thread.id}`)),
    failed,
    refresh,
    ignore,
  };
}
