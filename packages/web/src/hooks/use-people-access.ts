import { useMemo, useSyncExternalStore } from "react";
import { useCommsHub } from "@comms-hub/react";

import { useHubRefresh } from "@/hooks/use-hub-refresh";
import { PeopleAccessStore } from "@/lib/peopleAccessStore";

export function usePeopleAccess() {
  const { client } = useCommsHub();
  const store = useMemo(() => new PeopleAccessStore(client), [client]);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useHubRefresh(store.refresh, state.enabled || state.error !== null);
  return { state, store };
}
