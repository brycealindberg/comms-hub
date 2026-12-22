import type { AdapterHealth } from "@comms-hub/contracts";
import { InfoIcon, KeyRoundIcon, Trash2Icon, WebhookIcon } from "lucide-react";
import { useCallback, useEffect, useState, type SyntheticEvent } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";

import { formatStatusLabel } from "./channelMeta";
import {
  CodeSnippet,
  errorMessage,
  GoogleAccountList,
  GoogleAuthDialog,
  hubRequest,
  HubRequestError,
  isGooglePresetId,
  useGoogleAuth,
  type GoogleAccount,
  type GooglePresetId,
  type HubConnection,
} from "./GoogleAuthDialog";

export type IntegrationSection = "channels" | "google" | "webhooks" | "mcp";

export interface IntegrationsPanelProps {
  readonly section: IntegrationSection;
  readonly hub: HubConnection;
  readonly channels?: readonly AdapterHealth[];
  readonly onGoogleConnected?: () => void;
}

const TOKEN_PLACEHOLDER = "<YOUR_COMMS_HUB_TOKEN>";

function Notice({ title, children }: { title: string; children: string }) {
  return (
    <Alert>
      <InfoIcon />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

const BUILT_IN_CHANNELS: readonly { id: string; name: string; setup: string }[] = [
  { id: "gmail", name: "Gmail", setup: "Connect an account under Google Permissions, then set channels.gmail.enabled." },
  { id: "whatsapp", name: "WhatsApp / Matrix", setup: "Set channels.whatsapp.enabled with a Matrix bridge or wa-shim." },
  { id: "slack", name: "Slack", setup: "Set channels.slack.enabled and point it at your Slack bridge." },
  { id: "imessage", name: "iMessage", setup: "Run the Mac Edge worker and set channels.imessage.enabled." },
  { id: "upwork", name: "Upwork", setup: "Set channels.upwork.enabled with the Upwork bridge or edge worker." },
];

const CUSTOM_CHANNELS: readonly { transport: string; name: string; setup: string }[] = [
  { transport: "matrix-bridge", name: "Custom Matrix bridge", setup: 'Add any channel id with mode "matrix".' },
  { transport: "http-bridge", name: "Custom HTTP bridge", setup: 'Add any channel id with mode "http-bridge".' },
  { transport: "webhook", name: "Push webhook", setup: 'Add any channel id with mode "webhook".' },
  { transport: "plugin", name: "Plugin", setup: 'Add any channel id with mode "plugin" and a module.' },
];

function imessageNote(channel: AdapterHealth): string {
  if (channel.capabilities.react || channel.capabilities.edit) {
    return "Tapbacks or edits are reported as available by this backend.";
  }
  return channel.allowSends
    ? "SIP active: sends & attachments enabled; tapbacks/edits require macOS SIP off."
    : "SIP active: attachments supported, sends are off (allowSends); tapbacks/edits require macOS SIP off.";
}

function ChannelRow({
  name,
  detail,
  active,
  badge,
}: {
  name: string;
  detail: string;
  active: boolean;
  badge: string;
}) {
  return (
    <li className="flex min-w-0 items-start justify-between gap-3 py-2">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-sm font-medium">{name}</span>
        <span className="text-xs text-muted-foreground">{detail}</span>
      </div>
      <Badge variant={active ? "success" : "secondary"}>{badge}</Badge>
    </li>
  );
}

function ChannelsOverview({ channels }: { channels: readonly AdapterHealth[] }) {
  const builtInIds = new Set(BUILT_IN_CHANNELS.map((c) => c.id));
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>Modular channels</CardTitle>
        <CardDescription>Enable only what you use in comms.config.json.</CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y divide-border">
          {BUILT_IN_CHANNELS.map((entry) => {
            const live = channels.find((c) => c.channel === entry.id);
            const detail = !live ? entry.setup : entry.id === "imessage" ? imessageNote(live) : "Enabled on this hub.";
            return (
              <ChannelRow
                key={entry.id}
                name={entry.name}
                detail={detail}
                active={Boolean(live)}
                badge={live ? formatStatusLabel(live.status) : "Available"}
              />
            );
          })}
          {CUSTOM_CHANNELS.map((entry) => {
            const live = channels.filter((c) => !builtInIds.has(c.channel) && c.transport === entry.transport);
            return (
              <ChannelRow
                key={entry.transport}
                name={entry.name}
                detail={live.length > 0 ? live.map((c) => c.displayName ?? c.channel).join(", ") : entry.setup}
                active={live.length > 0}
                badge={live.length > 0 ? "Active" : "Available"}
              />
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}

function GoogleSection({ hub, onConnected }: { hub: HubConnection; onConnected?: () => void }) {
  const google = useGoogleAuth(hub);
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<{
    email: string;
    preset: GooglePresetId | null;
    scopes?: readonly string[];
  }>({ email: "", preset: null });

  const openForAccount = (account: GoogleAccount) => {
    setTarget({
      email: account.email,
      preset: isGooglePresetId(account.preset) ? account.preset : null,
      scopes: account.scopes,
    });
    setOpen(true);
  };

  const openNew = () => {
    setTarget({ email: "", preset: null });
    setOpen(true);
  };

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>Google Permissions</CardTitle>
        <CardDescription>Connect or change permissions for Gmail and Google Workspace.</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col items-start gap-3">
        <div className="w-full min-w-0">
          <GoogleAccountList google={google} onReauthorize={openForAccount} />
        </div>
        <Button type="button" onClick={openNew}>
          <KeyRoundIcon />
          Connect Google account
        </Button>
      </CardContent>
      <GoogleAuthDialog
        open={open}
        onOpenChange={setOpen}
        hub={hub}
        google={google}
        initialEmail={target.email}
        initialPreset={target.preset}
        initialScopes={target.scopes}
        onConnected={onConnected}
      />
    </Card>
  );
}

const WEBHOOK_EVENTS = ["message.received", "message.sent", "decision.updated", "channel.status", "*"] as const;

interface Webhook {
  readonly id: string;
  readonly url: string;
  readonly events: readonly string[];
  readonly enabled: boolean;
  readonly description?: string | null;
}

interface Delivery {
  readonly id?: string;
  readonly eventType?: string;
  readonly statusCode?: number | null;
  readonly ok?: boolean;
  readonly attempts?: number;
  readonly error?: string | null;
  readonly deliveredAt?: number;
  readonly durationMs?: number;
}

type WebhookList =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly webhooks: readonly Webhook[] };

function deliverySummary(delivery: Delivery): string {
  const outcome = delivery.ok ? "Delivered" : "Failed";
  const code = delivery.statusCode ? ` · HTTP ${delivery.statusCode}` : "";
  const duration = delivery.durationMs !== undefined ? ` · ${delivery.durationMs} ms` : "";
  const error = !delivery.ok && delivery.error ? ` · ${delivery.error}` : "";
  return `${outcome}${code}${duration}${error}`;
}

function WebhookRow({ hub, webhook, onChanged }: { hub: HubConnection; webhook: Webhook; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [deliveries, setDeliveries] = useState<readonly Delivery[] | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const path = `/webhooks/${encodeURIComponent(webhook.id)}`;

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setMessage(null);
    try {
      await task();
    } catch (err) {
      setMessage(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const loadDeliveries = async () => {
    const res = await hubRequest<{ deliveries?: Delivery[] } | Delivery[]>(hub, "GET", `${path}/deliveries`);
    setDeliveries(Array.isArray(res) ? res : (res?.deliveries ?? []));
  };

  const test = () =>
    run(async () => {
      const res = await hubRequest<Delivery & { delivery?: Delivery }>(hub, "POST", `${path}/test`, {});
      setMessage(`Test: ${deliverySummary(res?.delivery ?? res ?? {})}`);
      if (deliveries) await loadDeliveries();
    });

  return (
    <li className="flex min-w-0 flex-col gap-2 rounded-lg border border-border px-3 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-xs">{webhook.url}</span>
        <Label className="text-xs font-normal">
          <Switch
            size="sm"
            checked={webhook.enabled}
            disabled={busy}
            onCheckedChange={(enabled) =>
              void run(async () => {
                await hubRequest(hub, "PATCH", path, { enabled });
                await onChanged();
              })
            }
          />
          {webhook.enabled ? "Enabled" : "Paused"}
        </Label>
      </div>
      {webhook.description && <span className="text-xs text-muted-foreground">{webhook.description}</span>}
      <div className="flex flex-wrap gap-1">
        {webhook.events.map((event) => (
          <Badge key={event} variant="secondary">
            {event}
          </Badge>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void test()}>
          Test
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => (deliveries ? setDeliveries(null) : void run(loadDeliveries))}
        >
          {deliveries ? "Hide deliveries" : "Recent deliveries"}
        </Button>
        {confirmDelete ? (
          <>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await hubRequest(hub, "DELETE", path);
                  await onChanged();
                })
              }
            >
              Confirm delete
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
          </>
        ) : (
          <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmDelete(true)}>
            <Trash2Icon />
            Delete
          </Button>
        )}
      </div>
      {message && (
        <p className="text-xs break-words text-muted-foreground" aria-live="polite">
          {message}
        </p>
      )}
      {deliveries && (
        <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
          {deliveries.length === 0 && <li>No deliveries yet.</li>}
          {deliveries.slice(0, 10).map((delivery, index) => (
            <li key={delivery.id ?? index} className="flex flex-wrap gap-x-2 tabular-nums">
              {delivery.deliveredAt !== undefined && <span>{new Date(delivery.deliveredAt).toLocaleString()}</span>}
              <span className="font-mono">{delivery.eventType}</span>
              <span className={delivery.ok ? undefined : "text-status-danger-foreground"}>
                {deliverySummary(delivery)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function WebhooksSection({ hub }: { hub: HubConnection }) {
  const { baseUrl, token, demo } = hub;
  const [list, setList] = useState<WebhookList>({ kind: "loading" });
  const [url, setUrl] = useState("");
  const [description, setDescription] = useState("");
  const [events, setEvents] = useState<readonly string[]>(["message.received"]);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (demo) return;
    try {
      const res = await hubRequest<{ webhooks?: Webhook[] } | Webhook[]>({ baseUrl, token }, "GET", "/webhooks");
      setList({ kind: "ready", webhooks: Array.isArray(res) ? res : (res?.webhooks ?? []) });
    } catch (err) {
      setList(
        err instanceof HubRequestError && err.status === 404
          ? { kind: "unavailable" }
          : { kind: "error", message: errorMessage(err) },
      );
    }
  }, [baseUrl, token, demo]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (demo) {
    return <Notice title="Demo mode">Webhooks need a running hub. Nothing is sent from the demo.</Notice>;
  }
  if (list.kind === "loading") return <Skeleton className="h-48 rounded-xl" />;
  if (list.kind === "unavailable") {
    return (
      <Notice title="Webhooks are not available on this hub">
        This hub has no /api/webhooks route yet. Update the hub, then reopen this tab.
      </Notice>
    );
  }
  if (list.kind === "error") {
    return (
      <Alert variant="destructive">
        <AlertTitle>Could not load webhooks</AlertTitle>
        <AlertDescription>{list.message}</AlertDescription>
        <Button type="button" variant="outline" size="sm" className="mt-2 w-fit" onClick={() => void refresh()}>
          Retry
        </Button>
      </Alert>
    );
  }

  const create = async (event: SyntheticEvent) => {
    event.preventDefault();
    setSaving(true);
    setFormError(null);
    setSecret(null);
    try {
      const res = await hubRequest<{ secret?: string; webhook?: { secret?: string } }>(hub, "POST", "/webhooks", {
        url: url.trim(),
        events,
        ...(description.trim() ? { description: description.trim() } : {}),
      });
      setSecret(res?.secret ?? res?.webhook?.secret ?? null);
      setUrl("");
      setDescription("");
      await refresh();
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {secret && (
        <Alert variant="warning">
          <KeyRoundIcon />
          <AlertTitle>Copy the signing secret now. It is shown only once.</AlertTitle>
          <AlertDescription className="flex min-w-0 flex-col gap-2">
            <CodeSnippet value={secret} label="Copy secret" />
            <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => setSecret(null)}>
              I saved it
            </Button>
          </AlertDescription>
        </Alert>
      )}

      <Card size="sm">
        <CardHeader>
          <CardTitle>Add webhook</CardTitle>
          <CardDescription>The hub POSTs signed JSON events to your URL.</CardDescription>
        </CardHeader>
        <CardContent>
          <form className="flex flex-col gap-3" onSubmit={(event) => void create(event)}>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="webhook-url">URL</Label>
              <Input
                id="webhook-url"
                type="url"
                required
                value={url}
                placeholder="https://example.com/hooks/comms"
                onChange={(event) => setUrl(event.target.value)}
              />
            </div>
            <fieldset className="flex flex-wrap gap-x-4 gap-y-2.5">
              <legend className="mb-2 text-sm font-medium">Events</legend>
              {WEBHOOK_EVENTS.map((name) => (
                <Label key={name} className="font-mono text-xs font-normal">
                  <Checkbox
                    checked={events.includes(name)}
                    onCheckedChange={(checked) =>
                      setEvents((current) => {
                        if (!checked) return current.filter((e) => e !== name);
                        return name === "*" ? ["*"] : [...current.filter((e) => e !== "*"), name];
                      })
                    }
                  />
                  {name === "*" ? "* (all events)" : name}
                </Label>
              ))}
            </fieldset>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="webhook-description">Description (optional)</Label>
              <Input
                id="webhook-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>
            {formError && <p className="text-sm text-status-danger-foreground">{formError}</p>}
            <Button type="submit" className="w-fit" disabled={saving || events.length === 0}>
              <WebhookIcon />
              {saving ? "Adding…" : "Add webhook"}
            </Button>
          </form>
        </CardContent>
      </Card>

      {list.webhooks.length === 0 ? (
        <p className="text-sm text-muted-foreground">No webhooks yet.</p>
      ) : (
        <ul className="flex min-w-0 flex-col gap-2">
          {list.webhooks.map((webhook) => (
            <WebhookRow key={webhook.id} hub={hub} webhook={webhook} onChanged={refresh} />
          ))}
        </ul>
      )}
    </div>
  );
}

function defaultHubUrl(baseUrl: string): string {
  const origin = baseUrl || (typeof window === "undefined" ? "" : window.location.origin);
  return origin.replace(/:(4741|5173)$/, ":4740");
}

function connectSnippets(hubUrl: string): readonly { id: string; title: string; hint: string; code: string }[] {
  const url = hubUrl.replace(/\/+$/, "");
  const cliPath = "/path/to/comms-hub/packages/cli/src/main.ts";
  const env = { COMMS_HUB_URL: url, COMMS_HUB_TOKEN: TOKEN_PLACEHOLDER };
  const stdio = JSON.stringify(
    { mcpServers: { "comms-hub": { command: "node", args: [cliPath, "mcp"], env } } },
    null,
    2,
  );
  return [
    { id: "claude-desktop", title: "Claude Desktop", hint: "Add to claude_desktop_config.json.", code: stdio },
    {
      id: "claude-code",
      title: "Claude Code",
      hint: "Run once in your terminal.",
      code: `claude mcp add comms-hub --env COMMS_HUB_URL='${url}' --env COMMS_HUB_TOKEN='${TOKEN_PLACEHOLDER}' -- node ${cliPath} mcp`,
    },
    { id: "cursor", title: "Cursor", hint: "Add to ~/.cursor/mcp.json.", code: stdio },
    {
      id: "http",
      title: "Streamable HTTP MCP",
      hint: "For clients that connect by URL.",
      code: JSON.stringify(
        {
          mcpServers: {
            "comms-hub": {
              type: "http",
              url: `${url}/api/mcp`,
              headers: { Authorization: `Bearer ${TOKEN_PLACEHOLDER}` },
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: "openapi",
      title: "OpenAPI 3.1 REST spec",
      hint: "Import into your automation tool or client generator.",
      code: `curl -H 'Authorization: Bearer ${TOKEN_PLACEHOLDER}' '${url}/api/openapi.json'`,
    },
  ];
}

function McpSection({ hub }: { hub: HubConnection }) {
  const { baseUrl, token, demo } = hub;
  const [hubUrl, setHubUrl] = useState(() => defaultHubUrl(baseUrl));
  const [specMissing, setSpecMissing] = useState(false);

  useEffect(() => {
    if (demo) return;
    hubRequest({ baseUrl, token }, "GET", "/openapi.json").catch((err: unknown) => {
      if (err instanceof HubRequestError && err.status === 404) setSpecMissing(true);
    });
  }, [baseUrl, token, demo]);

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {specMissing && (
        <Notice title="HTTP MCP and OpenAPI are not available on this hub">
          The stdio snippets work now. Update the hub to use /api/mcp and /api/openapi.json.
        </Notice>
      )}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="mcp-hub-url">Hub URL</Label>
        <Input id="mcp-hub-url" value={hubUrl} onChange={(event) => setHubUrl(event.target.value)} />
        <p className="text-xs text-muted-foreground">
          Replace {TOKEN_PLACEHOLDER} and the repository path on your own machine. The dashboard never shows your token.
        </p>
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-3 xl:grid-cols-[repeat(2,minmax(0,1fr))]">
        {connectSnippets(hubUrl).map((snippet) => (
          <Card key={snippet.id} size="sm" className="min-w-0">
            <CardHeader>
              <CardTitle>{snippet.title}</CardTitle>
              <CardDescription>{snippet.hint}</CardDescription>
            </CardHeader>
            <CardContent className="min-w-0">
              <CodeSnippet value={snippet.code} />
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}

export function IntegrationsPanel({ section, hub, channels = [], onGoogleConnected }: IntegrationsPanelProps) {
  if (section === "channels") return <ChannelsOverview channels={channels} />;
  if (section === "google") return <GoogleSection hub={hub} onConnected={onGoogleConnected} />;
  if (section === "webhooks") return <WebhooksSection hub={hub} />;
  return <McpSection hub={hub} />;
}
