import type { ClientRoute, ContractorGrantChange, ContractorPerson, ContractorThreadOption } from "@comms-hub/contracts";
import { AlertTriangleIcon, SearchIcon } from "lucide-react";
import { useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { useThreadOptions } from "@/hooks/use-thread-options";
import { cn } from "@/lib/utils";

import { formatChannelLabel } from "../channelMeta";
import {
  UNSORTED, blockReason, clientLabel, count, errorText, isSharedWhole, toVisibleFrom, type StartValue,
} from "./peopleMeta";
import { StartDateField, WholeConversationNotice } from "./StartDateField";
import { ThreadOptionText } from "./ThreadOptionText";

export interface AddConversationsSheetProps {
  person: ContractorPerson;
  clients: readonly ClientRoute[];
  channels: readonly string[];
  /** `visibleFrom` is for the conversations that can have a start date. */
  onAdd: (options: readonly ContractorThreadOption[], visibleFrom: ContractorGrantChange["visibleFrom"]) => Promise<void>;
  onClose: () => void;
}

export function AddConversationsSheet({ person, clients, channels, onAdd, onClose }: AddConversationsSheetProps) {
  const [query, setQuery] = useState("");
  const [clientId, setClientId] = useState<string | null>(null);
  const [channel, setChannel] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlyMap<string, ContractorThreadOption>>(new Map());
  const [start, setStart] = useState<StartValue>({ choice: "now", date: "" });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const q = query.trim();
  const options = useThreadOptions({ q, clientId: clientId ?? undefined, channel: channel ?? undefined });

  const clientItems = [
    { label: "All clients", value: null },
    ...clients.filter(({ id }) => id !== UNSORTED).map(({ id, name }) => ({ label: name, value: id })),
    { label: "Unsorted", value: UNSORTED },
  ];
  const channelItems = [
    { label: "All channels", value: null },
    ...channels.map((id) => ({ label: formatChannelLabel(id), value: id })),
  ];
  const clientName = clientItems.find(({ value }) => value === clientId)?.label;
  const shared = new Set(person.grants.map(({ threadId }) => threadId));
  const canAdd = (option: ContractorThreadOption) => option.blocked === null && !shared.has(option.id);
  // One that was shared from another window in the meantime is not added again.
  const chosen = [...selected.values()].filter(canAdd);

  const emails = chosen.filter(isSharedWhole).length;
  const onlyEmail = emails > 0 && emails === chosen.length;

  const toggle = (option: ContractorThreadOption, on: boolean) =>
    setSelected((old) => {
      const next = new Map(old);
      if (on) next.set(option.id, option);
      else next.delete(option.id);
      return next;
    });

  const selectAll = async () => {
    const all = await options.loadAll();
    if (all) setSelected((old) => new Map([...old, ...all.filter(canAdd).map((o) => [o.id, o] as const)]));
  };

  const add = async () => {
    const visibleFrom = onlyEmail ? 0 : toVisibleFrom(start);
    if (visibleFrom === null || chosen.length === 0 || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      await onAdd(chosen, visibleFrom);
    } catch (err) {
      setSaveError(errorText(err));
      setSaving(false);
    }
  };

  return (
    <Sheet open onOpenChange={(open) => !open && !saving && onClose()}>
      <SheetContent className="data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <SheetHeader className="mr-8">
            <SheetTitle>Add conversations</SheetTitle>
            <SheetDescription>Choose what {person.name} can see.</SheetDescription>
          </SheetHeader>

          <div className="flex min-w-0 flex-col gap-2 border-b border-border px-4 pb-3">
            <div className="relative min-w-0">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search by title, client or person…"
                aria-label="Search conversations"
                className="pl-8"
              />
            </div>
            <div className="grid min-w-0 grid-cols-2 gap-2">
              <Select items={clientItems} value={clientId} onValueChange={setClientId}>
                <SelectTrigger aria-label="Client" className="w-full min-w-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {clientItems.map((item) => (
                    <SelectItem key={item.label} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select items={channelItems} value={channel} onValueChange={setChannel}>
                <SelectTrigger aria-label="Channel" className="w-full min-w-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {channelItems.map((item) => (
                    <SelectItem key={item.label} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {clientId !== null && (
              <Button
                variant="outline"
                size="sm"
                className="max-w-full self-start"
                disabled={options.loading || !options.threads.some(canAdd)}
                onClick={() => void selectAll()}
              >
                <span className="truncate">
                  {q || channel ? `Select all matches in ${clientName}` : `Select all in ${clientName}`}
                </span>
              </Button>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto" aria-busy={options.loading}>
            <ul className="flex min-w-0 flex-col" aria-label="Conversations">
              {options.threads.map((option) => {
                const already = shared.has(option.id);
                const note = already ? "Already shared" : option.blocked && blockReason(option.blocked);
                return (
                  <li key={option.id} className="border-b border-border">
                    <label
                      className={cn(
                        "flex min-w-0 items-start gap-3 px-4 py-3",
                        note ? "cursor-not-allowed" : "cursor-pointer hover:bg-muted",
                      )}
                    >
                      <Checkbox
                        className="mt-0.5"
                        checked={already || selected.has(option.id)}
                        disabled={note !== null || saving}
                        onCheckedChange={(on) => toggle(option, on)}
                      />
                      <ThreadOptionText option={option}>
                        <span className="text-xs text-muted-foreground">
                          {clientLabel(option)}
                          {note && <span className="font-medium text-foreground"> · {note}</span>}
                        </span>
                      </ThreadOptionText>
                    </label>
                  </li>
                );
              })}
            </ul>
            {options.loading && (
              <div className="flex flex-col gap-3 p-4" role="status" aria-label="Loading conversations">
                <Skeleton className="h-14" />
                {options.threads.length === 0 && <Skeleton className="h-14" />}
                {options.threads.length === 0 && <Skeleton className="h-14" />}
              </div>
            )}
            {options.error && (
              <div className="flex flex-col items-start gap-2 p-4">
                <Alert variant="destructive">
                  <AlertTriangleIcon />
                  <AlertDescription>Couldn't load the conversations. {errorText(options.error)}</AlertDescription>
                </Alert>
                <Button variant="outline" size="sm" onClick={() => void options.loadMore()}>
                  Try again
                </Button>
              </div>
            )}
            {!options.loading && !options.error && options.nextCursor !== null && (
              <div className="p-4">
                <Button variant="outline" onClick={() => void options.loadMore()}>
                  Show more
                </Button>
              </div>
            )}
            {!options.loading && !options.error && options.threads.length === 0 && (
              <Empty className="my-6">
                <EmptyHeader>
                  <EmptyTitle>No conversations found</EmptyTitle>
                  <EmptyDescription>Try another word, client or channel.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </div>

          <div className="flex min-w-0 flex-col gap-3 border-t border-border p-4">
            {!onlyEmail && <StartDateField value={start} onChange={setStart} />}
            {emails > 0 && (
              <WholeConversationNotice>
                {onlyEmail
                  ? "Email has no start date."
                  : `The start above does not count for ${count(emails, "email conversation")}.`}
              </WholeConversationNotice>
            )}
            {saveError && (
              <Alert variant="destructive">
                <AlertTriangleIcon />
                <AlertDescription>Not saved. {saveError}</AlertDescription>
              </Alert>
            )}
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="text-sm tabular-nums" role="status">
                {chosen.length} selected
              </span>
              {chosen.length > 0 && (
                <Button variant="ghost" size="sm" disabled={saving} onClick={() => setSelected(new Map())}>
                  Clear
                </Button>
              )}
              <Button
                className="ml-auto"
                disabled={saving || chosen.length === 0 || (!onlyEmail && toVisibleFrom(start) === null)}
                onClick={() => void add()}
              >
                {saving ? "Adding…" : chosen.length === 0 ? "Add" : `Add ${count(chosen.length, "conversation")}`}
              </Button>
            </div>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
