import type { CommsHub } from "../supervisor/hub.ts";
import type { HubServerHandle } from "./http.ts";

/** Lets requests and sends in progress finish, then stops the hub. Returns false when that failed or took longer than `limitMs`. */
export async function shutDown(
  servers: readonly HubServerHandle[],
  hub: CommsHub,
  limitMs: number,
): Promise<boolean> {
  const stop = async (): Promise<boolean> => {
    await Promise.all(servers.map((server) => server.close()));
    // WARNING: A send goes on after its client disconnects, and its result must be saved before the store closes.
    await hub.finishSends();
    await hub.stop();
    return true;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      console.error(`comms-hub: still busy after ${limitMs} ms, stopping anyway`);
      resolve(false);
    }, limitMs);
  });
  try {
    return await Promise.race([stop(), limit]);
  } catch (err) {
    console.error("comms-hub: failed to stop cleanly:", err);
    return false;
  } finally {
    clearTimeout(timer);
  }
}
