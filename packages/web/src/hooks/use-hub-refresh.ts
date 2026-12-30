import { useEffect, useRef } from "react";
import { useCommsHub } from "@comms-hub/react";

const POLL_MS = 30_000;

/** Asks once, then again when the tab becomes visible or the event stream comes back, and every 30 s while `polling`. */
export function useHubRefresh(refresh: () => Promise<void>, polling: boolean) {
  const { connectionState } = useCommsHub();
  const lost = useRef(false);

  useEffect(() => {
    void refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refresh]);

  useEffect(() => {
    if (connectionState === "reconnecting") lost.current = true;
    if (connectionState !== "connected" || !lost.current) return;
    lost.current = false;
    void refresh();
  }, [connectionState, refresh]);

  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [polling, refresh]);
}
