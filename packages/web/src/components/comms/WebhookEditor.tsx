import {
  WEBHOOK_EVENT_TYPES,
  webhookFilterError,
  type AdapterHealth,
  type CreateWebhookRequest,
  type OutboundWebhook,
  type WebhookEventFilter,
  type WebhookFilters,
} from "@comms-hub/contracts";
import { ChevronDownIcon, WebhookIcon } from "lucide-react";
import { useId, useState, type SyntheticEvent } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";

import { formatChannelLabel } from "./channelMeta";
import { errorMessage } from "./GoogleAuthDialog";

const eventLabels: Record<WebhookEventFilter, string> = {
  "message.received": "Incoming messages",
  "message.sent": "Sent messages",
  "message.updated": "Message changes",
  "thread.updated": "Thread changes",
  "decision.updated": "Decision changes",
  "channel.status": "Channel status",
  "outbox.updated": "Outbox changes",
  "*": "All events",
};

const fields = [
  ["keywords", "Words or phrases"],
  ["accountIds", "Account IDs"],
  ["clientIds", "Client IDs"],
  ["threadIds", "Thread IDs"],
  ["senderIds", "Sender IDs"],
] as const;

export function describeScope(events: readonly WebhookEventFilter[], filters: WebhookFilters, channels: readonly AdapterHealth[]) {
  const sources = filters.channels?.map(id => formatChannelLabel(id, channels.find(ch => ch.channel === id)));
  return [
    events.map(event => eventLabels[event] ?? event).join(", "),
    sources?.join(", ") ?? "All channels",
    filters.isGroup === undefined ? null : filters.isGroup ? "Groups" : "Direct",
    filters.hasAttachments === undefined ? null : filters.hasAttachments ? "With attachments" : "Without attachments",
    ...fields.map(([key, label]) => filters[key]?.length ? `${label} (${filters[key].length})` : null),
  ].filter(Boolean).join(" · ");
}

function FilterChoice({ label, yes, no, value, onChange }: {
  label: string;
  yes: string;
  no: string;
  value?: boolean;
  onChange: (choice?: boolean) => void;
}) {
  const id = useId();
  const items = [{ label: "Any", value: "any" }, { label: yes, value: "yes" }, { label: no, value: "no" }];
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select
        items={items}
        value={value === undefined ? "any" : value ? "yes" : "no"}
        onValueChange={choice => onChange(choice === "any" ? undefined : choice === "yes")}
      >
        <SelectTrigger id={id} className="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          {items.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  );
}

interface WebhookEditorProps {
  webhook?: OutboundWebhook;
  initialRequest?: Partial<CreateWebhookRequest>;
  channels: readonly AdapterHealth[];
  onSave: (request: CreateWebhookRequest) => Promise<void>;
  onCancel?: () => void;
}

export function WebhookEditor({ webhook, initialRequest, channels, onSave, onCancel }: WebhookEditorProps) {
  const id = useId();
  const initial = webhook?.filters ?? initialRequest?.filters ?? {};
  const [events, setEvents] = useState<readonly WebhookEventFilter[]>(
    webhook?.events ?? initialRequest?.events ?? ["message.received"],
  );
  // An empty selection and an intentional subscription to every channel are distinct.
  const [selected, setSelected] = useState(initial.channels);
  const [isGroup, setGroup] = useState(initial.isGroup);
  const [hasAttachments, setAttachments] = useState(initial.hasAttachments);
  const [advanced, setAdvanced] = useState(Object.keys(initial).some(key => key !== "channels"));
  const [enabled, setEnabled] = useState(webhook?.enabled ?? initialRequest?.enabled ?? false);
  const [full, setFull] = useState(webhook ? webhook.payloadMode !== "metadata" : initialRequest?.payloadMode === "full");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const channelIds = [...new Set([...channels.map(ch => ch.channel), ...(initial.channels ?? []), ...(selected ?? [])])];

  async function submit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || events.length === 0 || selected?.length === 0) return;
    const data = new FormData(event.currentTarget);
    const filters: WebhookFilters = { channels: selected, isGroup, hasAttachments };
    for (const [key] of fields) {
      const raw = String(data.get(key) ?? "");
      // An existing API filter can contain an embedded newline. Preserve it on unrelated edits.
      const values = raw === initial[key]?.join("\n").replace(/\r\n?/g, "\n")
        ? initial[key] : raw.split(/\r?\n/).map(v => v.trim()).filter(Boolean);
      if (values?.length) filters[key] = [...new Set(values)];
    }
    setError(null);
    setSaving(true);
    try {
      const url = new URL(String(data.get("url")).trim());
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        throw new Error("Use an HTTP or HTTPS URL without embedded credentials.");
      }
      const validationError = webhookFilterError(filters);
      if (validationError) throw new Error(validationError);
      await onSave({
        url: url.href,
        description: String(data.get("description")).trim() || null,
        events,
        enabled,
        filters,
        payloadMode: full ? "full" : "metadata",
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card size="sm">
      <CardHeader><CardTitle>{webhook ? "Edit webhook" : "Add webhook"}</CardTitle></CardHeader>
      <CardContent>
        <form onSubmit={submit} className="flex min-w-0 flex-col gap-4">
          <div className="grid gap-3 md:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor={`${id}-url`}>Destination URL</Label>
              <Input id={`${id}-url`} name="url" type="url" autoComplete="off" maxLength={2048} required
                placeholder="https://example.com/hooks/comms" defaultValue={webhook?.url ?? initialRequest?.url} />
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor={`${id}-name`}>Description (optional)</Label>
              <Input id={`${id}-name`} name="description" maxLength={500}
                defaultValue={webhook?.description ?? initialRequest?.description ?? ""}
                placeholder="Inbox assistant" />
            </div>
          </div>
          <fieldset className="grid min-w-0 gap-x-4 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
            <legend className="mb-2.5 font-medium">Events</legend>
            {[...WEBHOOK_EVENT_TYPES, "*" as const].map(name => (
              <Label key={name} title={name}>
                <Checkbox checked={events.includes(name)} onCheckedChange={checked => setEvents(current => {
                  if (!checked) return current.filter(e => e !== name);
                  return name === "*" ? ["*"] : [...current.filter(e => e !== "*"), name];
                })} />
                {eventLabels[name]}
              </Label>
            ))}
          </fieldset>
          <fieldset className="flex min-w-0 flex-wrap gap-x-5 gap-y-3">
            <legend className="mb-2.5 font-medium">Channels</legend>
            <Label>
              <Checkbox checked={!selected} onCheckedChange={checked => setSelected(checked ? undefined : [])} />
              All channels, including future ones
            </Label>
            {channelIds.map(channel => {
              const health = channels.find(ch => ch.channel === channel);
              return (
                <Label key={channel} className="min-w-0">
                  <Checkbox checked={selected?.includes(channel) ?? false}
                    onCheckedChange={checked => setSelected(current => checked
                      ? [...(current ?? []), channel] : current?.filter(item => item !== channel))} />
                  <span className="break-words">{formatChannelLabel(channel, health)}{!health && " (unavailable)"}</span>
                </Label>
              );
            })}
          </fieldset>
          <div>
            <Button type="button" size="sm" variant="outline" aria-expanded={advanced}
              aria-controls={`${id}-advanced`} onClick={() => setAdvanced(!advanced)}>
              <ChevronDownIcon className={advanced ? "rotate-180" : undefined} /> More filters
            </Button>
            <div id={`${id}-advanced`} hidden={!advanced}>
              <p className="my-3 text-xs leading-relaxed text-muted-foreground">
                Each filter must match. Enter one value per line. Any value in a field can match.
                Words match anywhere in the subject or message, ignoring case. Events missing a filtered field are excluded.
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <FilterChoice label="Conversation" yes="Groups only" no="Direct only" value={isGroup} onChange={setGroup} />
                <FilterChoice label="Attachments" yes="With attachments" no="Without attachments"
                  value={hasAttachments} onChange={setAttachments} />
                {fields.map(([key, label]) => (
                  <div key={key} className="flex min-w-0 flex-col gap-1.5">
                    <Label htmlFor={`${id}-${key}`}>{label}</Label>
                    <Textarea id={`${id}-${key}`} name={key} defaultValue={initial[key]?.join("\n")} rows={2} />
                  </div>
                ))}
              </div>
            </div>
          </div>
          <div className="flex flex-col gap-3 border-t border-border pt-3">
            <div className="flex flex-col gap-1.5">
              <Label><Switch checked={full} onCheckedChange={setFull} /> Include full event data</Label>
              <p className="text-xs text-muted-foreground">
                {full ? "The destination may receive message text, attachments and contact details."
                  : "Metadata only. The destination receives the channel and available thread and message IDs."}
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label><Switch checked={enabled} onCheckedChange={setEnabled} /> Enable delivery</Label>
              <p className="text-xs text-muted-foreground">
                {enabled ? "Matching events will be sent as soon as you save."
                  : "Save paused to test the destination before sending any live events."}
              </p>
            </div>
          </div>
          {webhook?.enabled && (
            <p className="text-xs text-muted-foreground">
              Pausing or changing delivery rules cancels pending deliveries. Requests already sent may still arrive.
            </p>
          )}
          {(!events.length || selected?.length === 0 || error) && (
            <p role="alert" className="break-words text-sm text-status-danger-foreground">
              {!events.length ? "Select at least one event." : selected?.length === 0 ? "Select at least one channel." : error}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={saving || !events.length || selected?.length === 0}>
              <WebhookIcon />
              {saving ? "Saving…" : webhook ? "Save changes" : enabled ? "Add webhook" : "Save paused"}
            </Button>
            {onCancel && <Button type="button" variant="ghost" disabled={saving} onClick={onCancel}>Cancel</Button>}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
