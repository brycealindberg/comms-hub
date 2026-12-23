import type { AdapterHealth } from "@comms-hub/contracts";
import { InfoIcon, KeyRoundIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

import { formatStatusLabel } from "./channelMeta";
import {
  CodeSnippet,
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

const WebhooksSection = lazy(async () => ({ default: (await import("./WebhooksSection")).WebhooksSection }));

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
  if (section === "webhooks") {
    return (
      <Suspense fallback={<p role="status">Loading webhooks…</p>}>
        <WebhooksSection hub={hub} channels={channels} />
      </Suspense>
    );
  }
  return <McpSection hub={hub} />;
}
