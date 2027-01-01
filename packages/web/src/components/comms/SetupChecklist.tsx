import type { AdapterHealth } from "@comms-hub/contracts";
import { CheckCircle2Icon, CircleIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatStatusLabel } from "./channelMeta";
import { CopyButton } from "./GoogleAuthDialog";

export const setupChannels = [
  ["whatsapp", "WhatsApp", "Connect a Matrix bridge or wa-shim."],
  ["slack", "Slack", "Connect the Slack bridge for your workspace."],
  ["gmail", "Gmail", "Add a mailbox under Google Permissions."],
  ["imessage", "iMessage", "Connect the Mac Edge worker or configure imessage-rs."],
  ["instagram", "Instagram", "Connect the Instagram Matrix bridge."],
  ["upwork", "Upwork", "Configure the room bridge or edge worker."],
  ["calls", "Calls", "Connect the read-only transcript source."],
  ["instantly", "Instantly", "Set the API key for your workspace."],
  ["telegram", "Telegram", "Add a bot token. This adapter is experimental."],
  ["gchat", "Google Chat", "Authorize Google Chat access for your spaces."],
  ["chatwoot", "Chatwoot", "Set the server URL, account ID and API token."],
] as const;

export interface SetupChecklistProps {
  channels: readonly AdapterHealth[];
}

function Command({ command }: { command: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted px-3 py-2">
      <code className="select-all">{command}</code>
      <CopyButton value={command} label={`Copy ${command.split(" ")[1]}`} />
    </div>
  );
}

export function SetupChecklist({ channels }: SetupChecklistProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Channel setup</CardTitle>
        <CardDescription>Start read-only. Connect one channel and check its first sync before enabling sends.</CardDescription>
      </CardHeader>
      <CardContent>
        <ol className="flex flex-col gap-4 text-sm">
          <li className="grid gap-2">
            <strong>1. Create a private configuration on the hub host</strong>
            <Command command="comms-hub init" />
            <p className="text-muted-foreground">Skip this step if you already have a configuration.</p>
          </li>
          <li>
            <strong>2. Enable a channel in comms.config.json</strong>
            <p className="mt-1 text-muted-foreground">Keep credentials in .env and allowSends off. Restart the hub after changes.</p>
            <ul className="mt-2 grid gap-x-6 md:grid-cols-2">
              {setupChannels.map(([id, name, hint]) => {
                const channel = channels.find(c => c.channel === id);
                const connected = channel?.status === "connected";
                const edge = channel && (channel.hostAffinity !== "cloud" || channel.transport === "edge");
                const running = connected || channel?.status === "degraded";
                const status = !running ? "Off" : id === "telegram" ? "Experimental" : edge ? "Edge" :
                  connected ? "Live" : "Degraded";
                const Icon = connected ? CheckCircle2Icon : CircleIcon;
                return (
                  <li key={id} className="flex min-w-0 items-start gap-2 border-b py-3">
                    <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <span className="font-medium">{name}</span>
                      <p className="text-xs text-muted-foreground">
                        {channel && !connected && status !== "Degraded" && `${formatStatusLabel(channel.status)} · `}
                        {connected ? channel.allowSends ? "Sending enabled" : "Read-only" : hint}
                      </p>
                    </div>
                    <Badge variant={!running ? "secondary" : !connected || id === "telegram" ? "warning" : "success"}>{status}</Badge>
                  </li>
                );
              })}
            </ul>
          </li>
          <li className="grid gap-2">
            <strong>3. Check connectivity and sync</strong>
            <Command command="comms-hub doctor" />
            <p className="text-muted-foreground">Refresh channels here. Verify incoming messages in All Inbox before turning on sends.</p>
          </li>
        </ol>
      </CardContent>
    </Card>
  );
}
