import { CheckIcon, CopyIcon, ExternalLinkIcon, KeyRoundIcon, TerminalIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import type { DemoCommsHubClient } from "@/lib/demoClient";
import { cn } from "@/lib/utils";

export interface HubConnection {
  readonly baseUrl: string;
  readonly token?: string;
  readonly demo?: boolean;
  readonly demoClient?: DemoCommsHubClient;
}

export class HubRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HubRequestError";
    this.status = status;
  }
}

export async function hubRequest<T>(
  hub: HubConnection,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (hub.token) headers.authorization = `Bearer ${hub.token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${hub.baseUrl.replace(/\/+$/, "")}/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new HubRequestError(res.ok ? 404 : res.status, `Hub did not return JSON (${res.status})`);
    }
  }
  if (!res.ok) {
    const err = (parsed ?? {}) as { message?: string; error?: string };
    throw new HubRequestError(res.status, err.message ?? err.error ?? `Request failed (${res.status})`);
  }
  return parsed as T;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
    } catch {
      setState("failed");
    }
    window.setTimeout(() => setState("idle"), 2000);
  };

  return (
    <Button type="button" variant="outline" size="sm" onClick={() => void copy()}>
      {state === "copied" ? <CheckIcon /> : <CopyIcon />}
      <span aria-live="polite">
        {state === "copied" ? "Copied" : state === "failed" ? "Select and copy manually" : label}
      </span>
    </Button>
  );
}

export function CodeSnippet({ value, label }: { value: string; label?: string }) {
  return (
    <div className="flex min-w-0 flex-col items-start gap-2">
      <pre className="w-full min-w-0 overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed select-all">
        {value}
      </pre>
      <CopyButton value={value} label={label} />
    </div>
  );
}

export type GooglePresetId = "gmail-calendar" | "gmail-only" | "workspace-full" | "custom";

const SCOPE = "https://www.googleapis.com/auth/";

const PRESETS: readonly { id: GooglePresetId; title: string; detail: string; recommended?: boolean }[] = [
  {
    id: "gmail-calendar",
    title: "Gmail + Calendar",
    detail: "Read, send, archive and label mail, plus calendar. Recommended: avoids Workspace RAPT expiry.",
    recommended: true,
  },
  { id: "gmail-only", title: "Gmail only", detail: "Read, send, archive and label mail." },
  {
    id: "workspace-full",
    title: "Full Workspace",
    detail:
      "Gmail, Calendar, read-only Drive, Docs, Sheets and Slides, plus Tasks. Workspace admins with RAPT policies may require periodic re-login.",
  },
  { id: "custom", title: "Custom scopes", detail: "Pick exactly what to grant." },
];

const SCOPE_LABELS: readonly { match: string; label: string }[] = [
  { match: "gmail", label: "Gmail" },
  { match: "mail.google.com", label: "Gmail" },
  { match: "calendar", label: "Calendar" },
  { match: "drive", label: "Drive" },
  { match: "documents", label: "Docs" },
  { match: "spreadsheets", label: "Sheets" },
  { match: "presentations", label: "Slides" },
  { match: "tasks", label: "Tasks" },
  { match: "meetings", label: "Meet" },
];

export function isGooglePresetId(value: string | null | undefined): value is GooglePresetId {
  return PRESETS.some((p) => p.id === value);
}

export function formatGooglePreset(preset: string | null | undefined): string | null {
  return PRESETS.find((p) => p.id === preset)?.title ?? null;
}

export function summarizeGoogleScopes(scopes: readonly string[] | undefined): string | null {
  if (!scopes || scopes.length === 0) return null;
  const labels: string[] = [];
  for (const { match, label } of SCOPE_LABELS) {
    if (scopes.some((s) => s.toLowerCase().includes(match)) && !labels.includes(label)) {
      labels.push(label);
    }
  }
  return labels.length > 0 ? labels.join(" · ") : `${scopes.length} scopes`;
}

const CUSTOM_SCOPES: readonly { scope: string; label: string }[] = [
  { scope: `${SCOPE}gmail.modify`, label: "Gmail: read, send, archive, labels" },
  { scope: `${SCOPE}gmail.settings.basic`, label: "Gmail: basic settings" },
  { scope: `${SCOPE}calendar`, label: "Calendar" },
  { scope: `${SCOPE}drive.readonly`, label: "Drive (read-only)" },
  { scope: `${SCOPE}documents.readonly`, label: "Docs (read-only)" },
  { scope: `${SCOPE}spreadsheets.readonly`, label: "Sheets (read-only)" },
  { scope: `${SCOPE}presentations.readonly`, label: "Slides (read-only)" },
  { scope: `${SCOPE}tasks`, label: "Tasks" },
];

export interface GoogleAccount {
  readonly accountId: string;
  readonly email: string;
  readonly status?: string;
  readonly scopes?: readonly string[];
  readonly preset?: string | null;
  readonly source?: "managed" | "config";
}

interface GoogleStatusResponse {
  readonly configuredClient?: boolean;
  readonly accounts?: readonly GoogleAccount[];
}

export type GoogleStatus =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable"; readonly reason: "demo" | "missing" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly configuredClient: boolean; readonly accounts: readonly GoogleAccount[] };

export interface GoogleAuthState {
  readonly status: GoogleStatus;
  readonly refresh: () => Promise<void>;
  readonly disconnect: (email: string) => Promise<void>;
}

export function useGoogleAuth(hub: HubConnection): GoogleAuthState {
  const { baseUrl, token, demo } = hub;
  const [status, setStatus] = useState<GoogleStatus>(
    demo ? { kind: "unavailable", reason: "demo" } : { kind: "loading" },
  );

  const refresh = useCallback(async () => {
    if (demo) return;
    try {
      const res = await hubRequest<GoogleStatusResponse>({ baseUrl, token }, "GET", "/auth/google/status");
      setStatus({
        kind: "ready",
        configuredClient: res?.configuredClient ?? false,
        accounts: res?.accounts ?? [],
      });
    } catch (err) {
      setStatus(
        err instanceof HubRequestError && err.status === 404
          ? { kind: "unavailable", reason: "missing" }
          : { kind: "error", message: errorMessage(err) },
      );
    }
  }, [baseUrl, token, demo]);

  const disconnect = useCallback(
    async (email: string) => {
      await hubRequest({ baseUrl, token }, "DELETE", `/auth/google/accounts/${encodeURIComponent(email)}`);
      await refresh();
    },
    [baseUrl, token, refresh],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { status, refresh, disconnect };
}

export function GoogleAccountList({
  google,
  onReauthorize,
}: {
  google: GoogleAuthState;
  onReauthorize: (account: GoogleAccount) => void;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { status } = google;

  if (status.kind === "loading") return <Skeleton className="h-14 rounded-lg" />;
  if (status.kind === "error") {
    return (
      <Alert variant="destructive">
        <AlertTitle>Could not load Google accounts</AlertTitle>
        <AlertDescription>{status.message}</AlertDescription>
      </Alert>
    );
  }
  if (status.kind === "unavailable") return null;
  if (status.accounts.length === 0) {
    return <p className="text-sm text-muted-foreground">No Google account is connected yet.</p>;
  }

  const disconnect = async (email: string) => {
    setBusy(email);
    setError(null);
    try {
      await google.disconnect(email);
      setConfirming(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {status.accounts.map((account) => {
        const presetTitle = formatGooglePreset(account.preset);
        const scopeSummary = summarizeGoogleScopes(account.scopes);
        return (
          <div
            key={account.accountId}
            className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2.5"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="min-w-0 truncate text-sm font-medium">{account.email}</span>
                {account.status && (
                  <Badge variant={account.status === "connected" ? "success" : "secondary"}>
                    {account.status}
                  </Badge>
                )}
                <Badge variant="outline">{presetTitle ?? "Config file"}</Badge>
              </div>
              {scopeSummary && (
                <span className="truncate text-xs text-muted-foreground">{scopeSummary}</span>
              )}
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <Button type="button" variant="outline" size="sm" onClick={() => onReauthorize(account)}>
                Permissions
              </Button>
              {account.source === "config" ? (
                <span className="text-xs text-muted-foreground">Set in config file</span>
              ) : confirming === account.email ? (
                <>
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={busy === account.email}
                    onClick={() => void disconnect(account.email)}
                  >
                    Confirm disconnect
                  </Button>
                  <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(null)}>
                    Cancel
                  </Button>
                </>
              ) : (
                <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(account.email)}>
                  Disconnect
                </Button>
              )}
            </div>
          </div>
        );
      })}
      {error && <p className="text-sm text-status-danger-foreground">{error}</p>}
    </div>
  );
}

function cliCommand(preset: GooglePresetId, scopes: readonly string[], email: string): string {
  const parts = ["comms-hub auth google"];
  if (preset === "custom") parts.push(`--scopes ${scopes.join(",")}`);
  else parts.push(`--preset ${preset}`);
  if (/^[\w.+-]+@[\w.-]+$/.test(email)) parts.push(`--email ${email}`);
  return parts.join(" ");
}

export interface GoogleAuthDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly hub: HubConnection;
  readonly google: GoogleAuthState;
  readonly initialEmail?: string;
  readonly initialPreset?: GooglePresetId | null;
  readonly initialScopes?: readonly string[];
  readonly onConnected?: () => void;
}

export function GoogleAuthDialog({
  open,
  onOpenChange,
  hub,
  google,
  initialEmail = "",
  initialPreset = null,
  initialScopes,
  onConnected,
}: GoogleAuthDialogProps) {
  const [preset, setPreset] = useState<GooglePresetId>(initialPreset ?? "gmail-calendar");
  const [scopes, setScopes] = useState<readonly string[]>(
    initialScopes && initialScopes.length > 0 ? initialScopes : [`${SCOPE}gmail.modify`],
  );
  const [email, setEmail] = useState(initialEmail);
  const [starting, setStarting] = useState(false);
  const [pendingUrl, setPendingUrl] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const popupRef = useRef<Window | null>(null);
  const submittedPresetRef = useRef<GooglePresetId>(preset);
  const { refresh } = google;

  useEffect(() => {
    if (!open) return;
    setEmail(initialEmail);
    setPreset(initialPreset ?? "gmail-calendar");
    if (initialPreset === "custom" && initialScopes && initialScopes.length > 0) {
      setScopes(initialScopes);
    }
    setPendingUrl(null);
    setResult(null);
  }, [open, initialEmail, initialPreset, initialScopes]);

  useEffect(() => {
    if (!pendingUrl) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; ok?: boolean; email?: string; error?: string } | null;
      if (data?.type !== "comms-hub:google-auth") return;
      if (popupRef.current && event.source !== popupRef.current) return;
      setPendingUrl(null);
      const grantedLabel = formatGooglePreset(submittedPresetRef.current);
      setResult(
        data.ok
          ? {
              ok: true,
              message: data.email
                ? `Connected ${data.email}${grantedLabel ? ` (${grantedLabel})` : ""}.`
                : "Google account connected.",
            }
          : { ok: false, message: data.error ?? "Google sign-in did not complete." },
      );
      void refresh();
      if (data.ok) onConnected?.();
    };
    const onFocus = () => void refresh();
    window.addEventListener("message", onMessage);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("focus", onFocus);
    };
  }, [pendingUrl, refresh, onConnected]);

  const status = google.status;
  const cliOnly = status.kind === "unavailable";
  const missingGmail = preset === "custom" && !scopes.some((s) => s.startsWith(`${SCOPE}gmail.`));
  const selectedPreset = PRESETS.find((option) => option.id === preset) ?? PRESETS[0]!;
  const existingAccount =
    status.kind === "ready" && email.trim()
      ? status.accounts.find((a) => a.email.toLowerCase() === email.trim().toLowerCase())
      : undefined;
  const existingPresetLabel = formatGooglePreset(existingAccount?.preset);

  const connect = async () => {
    setStarting(true);
    setResult(null);
    setPendingUrl(null);
    submittedPresetRef.current = preset;
    const popup = window.open("", "comms-hub-google-auth", "popup,width=520,height=680");
    popupRef.current = popup;
    try {
      const normalizedHubBase = hub.baseUrl.replace(/\/+$/, "");
      const redirectUri =
        typeof window !== "undefined" &&
        (!normalizedHubBase || normalizedHubBase === window.location.origin)
          ? `${window.location.origin}/api/auth/google/callback`
          : undefined;
      const res = await hubRequest<{ authUrl?: string }>(hub, "POST", "/auth/google/start", {
        preset,
        ...(preset === "custom" ? { scopes } : {}),
        ...(email.trim() ? { emailHint: email.trim() } : {}),
        ...(redirectUri ? { redirectUri } : {}),
      });
      if (!res?.authUrl?.startsWith("https://")) throw new Error("Hub did not return a sign-in URL");
      if (popup) popup.location.href = res.authUrl;
      setPendingUrl(res.authUrl);
    } catch (err) {
      popup?.close();
      popupRef.current = null;
      setResult({ ok: false, message: errorMessage(err) });
    } finally {
      setStarting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85dvh] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Google permissions</DialogTitle>
          <DialogDescription>
            {existingAccount
              ? `Updating ${existingAccount.email}${existingPresetLabel ? ` (currently ${existingPresetLabel})` : ""}. Pick a permission level, then sign in with Google.`
              : "Choose what to grant, then sign in with Google."}
          </DialogDescription>
        </DialogHeader>

        <div role="radiogroup" aria-label="Permission preset" className="flex flex-col gap-2">
          {PRESETS.map((option) => {
            const selected = preset === option.id;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => setPreset(option.id)}
                className={cn(
                  "flex items-start gap-2.5 rounded-lg border border-border bg-card px-3 py-2.5 text-left outline-none hover:bg-muted focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50",
                  selected && "border-primary bg-accent ring-1 ring-primary/30 hover:bg-accent",
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
                    selected
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-muted-foreground/50 bg-background",
                  )}
                >
                  {selected && <CheckIcon className="size-2.5" strokeWidth={3} />}
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    {option.title}
                    {option.recommended && <Badge variant="success">Recommended</Badge>}
                  </span>
                  <span className="text-xs text-muted-foreground">{option.detail}</span>
                </span>
              </button>
            );
          })}
        </div>

        {preset === "custom" && (
          <div className="flex flex-col gap-2.5">
            {CUSTOM_SCOPES.map(({ scope, label }) => (
              <Label key={scope} className="font-normal">
                <Checkbox
                  checked={scopes.includes(scope)}
                  onCheckedChange={(checked) =>
                    setScopes((current) =>
                      checked ? [...current, scope] : current.filter((s) => s !== scope),
                    )
                  }
                />
                {label}
              </Label>
            ))}
            {missingGmail && (
              <p className="text-xs text-status-danger-foreground">Select at least one Gmail scope.</p>
            )}
          </div>
        )}

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="google-email-hint">Google address (optional)</Label>
          <Input
            id="google-email-hint"
            type="email"
            value={email}
            placeholder="you@example.com"
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>

        {status.kind === "ready" && !status.configuredClient && (
          <Alert variant="warning">
            <KeyRoundIcon />
            <AlertTitle>No OAuth client configured</AlertTitle>
            <AlertDescription>
              Add your Google OAuth client ID and secret to the hub, or run the command below with
              --client-id and --client-secret.
            </AlertDescription>
          </Alert>
        )}

        {result && (
          <Alert variant={result.ok ? "success" : "destructive"}>
            <AlertDescription>{result.message}</AlertDescription>
          </Alert>
        )}

        {pendingUrl && (
          <p className="text-sm text-muted-foreground" aria-live="polite">
            Finish signing in in the Google window.{" "}
            <a
              href={pendingUrl}
              target="_blank"
              rel="opener"
              className="inline-flex items-center gap-1 underline underline-offset-4"
              onClick={() => {
                popupRef.current = null;
              }}
            >
              Open it again <ExternalLinkIcon className="size-3" />
            </a>
          </p>
        )}

        {!cliOnly && (
          <Button
            type="button"
            size="lg"
            disabled={starting || status.kind === "loading" || missingGmail}
            onClick={() => void connect()}
          >
            {starting ? "Starting…" : `Connect · ${selectedPreset.title}`}
          </Button>
        )}

        <div className="flex min-w-0 flex-col gap-2">
          <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <TerminalIcon className="size-3.5" />
            {cliOnly
              ? status.reason === "demo"
                ? "Demo mode: connect from the terminal on your hub"
                : "This hub has no Google sign-in endpoint: connect from the terminal"
              : "Or connect from the terminal"}
          </span>
          {!missingGmail && <CodeSnippet value={cliCommand(preset, scopes, email.trim())} />}
        </div>
      </DialogContent>
    </Dialog>
  );
}
