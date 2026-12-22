import { CommsHubClient } from "@comms-hub/contracts";

import { DemoCommsHubClient, isDemoMode, type CommsHubClientLike } from "./demoClient.ts";

export interface HubClientInfo {
  readonly client: CommsHubClientLike;
  readonly demo: boolean;
}

/**
 * `?demo=1` gives the offline fictional client. Otherwise talk to the hub on
 * the same origin; in dev, Vite proxies `/api` to COMMS_DASHBOARD_URL.
 */
export function createHubClient(opts?: { token?: string; baseUrl?: string }): HubClientInfo {
  if (isDemoMode()) return { client: new DemoCommsHubClient(), demo: true };
  const baseUrl = opts?.baseUrl ?? (typeof window === "undefined" ? "" : window.location.origin);
  return { client: new CommsHubClient({ baseUrl, token: opts?.token }), demo: false };
}
