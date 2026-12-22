"use client";
import { createContext, useContext, useMemo, useEffect, type ReactNode } from "react";
import { CommsHubClient } from "@comms-hub/contracts";
import { CommsHubStore, type CommsHubClientLike } from "./store.ts";
export type { CommsHubClientLike } from "./store.ts";

export type CommsHubProviderProps = {
  children?: ReactNode;
  enableEvents?: boolean;
  eventSourceUrl?: string;
} & (
  | { client: CommsHubClientLike; baseUrl?: never; apiPrefix?: never; token?: never }
  | { client?: never; baseUrl?: string; apiPrefix?: string; token?: string }
);
const Context = createContext<CommsHubStore | null>(null);
export function CommsHubProvider({
  client,
  baseUrl = "",
  apiPrefix = "/api",
  token,
  enableEvents = true,
  eventSourceUrl,
  children,
}: CommsHubProviderProps) {
  const store = useMemo(
    () =>
      new CommsHubStore(client ?? new CommsHubClient({ baseUrl, apiPrefix, token }), {
        // EventSource cannot attach an Authorization header.
        eventSourceUrl:
          eventSourceUrl ??
          (!client && !baseUrl && !token ? apiPrefix.replace(/\/+$/, "") + "/events" : undefined),
      }),
    [client, baseUrl, apiPrefix, token, eventSourceUrl],
  );
  useEffect(() => {
    if (!enableEvents) return;
    store.connect();
    return store.disconnect;
  }, [store, enableEvents]);
  return <Context.Provider value={store}>{children}</Context.Provider>;
}
export function useStore() {
  const store = useContext(Context);
  if (!store) throw new Error("Wrap the inbox in CommsHubProvider");
  return store;
}
