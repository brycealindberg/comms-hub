import type { ClientRoute, ContractorDraft, ContractorPerson, ContractorThreadOption } from "@comms-hub/contracts";
import { AlertTriangleIcon, CheckIcon, ChevronRightIcon, PlusIcon, UsersIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import type { PeopleAccessSnapshot, PeopleAccessStore } from "@/lib/peopleAccessStore";
import { cn } from "@/lib/utils";

import { formatRelativeTime, getInitials } from "./channelMeta";
import { AccessHistory } from "./people/AccessHistory";
import { PersonDialog } from "./people/PersonDialogs";
import { PersonPage } from "./people/PersonPage";
import { UNSORTED, count, errorText, type PeopleNotice } from "./people/peopleMeta";

export interface PeopleViewProps {
  state: PeopleAccessSnapshot;
  store: PeopleAccessStore;
  drafts: readonly ContractorDraft[];
  clients: readonly ClientRoute[];
  channels: readonly string[];
  selectedPersonId: string | null;
  onSelectPerson: (personId: string | null) => void;
  className?: string;
}

function seenText(lastSeenAt: number | null): string {
  if (lastSeenAt === null) return "Not signed in yet";
  const time = formatRelativeTime(lastSeenAt);
  if (time === "now") return "Seen just now";
  return /^\d+[mhd]$/.test(time) ? `Seen ${time} ago` : `Seen ${time}`;
}

function PersonCard({
  person,
  threads,
  waiting,
  focused,
  onSelect,
}: {
  person: ContractorPerson;
  threads: ReadonlyMap<string, ContractorThreadOption>;
  waiting: number;
  focused: boolean;
  onSelect: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focused) ref.current?.focus();
  }, [focused]);
  const shared = person.grants.flatMap(({ threadId }) => threads.get(threadId) ?? []).filter((t) => t.blocked !== "missing");
  const clientCount = new Set(shared.map((t) => t.clientId).filter((id) => id && id !== UNSORTED)).size;
  return (
    <button
      ref={ref}
      type="button"
      onClick={onSelect}
      className="group flex w-full min-w-0 flex-col gap-2.5 rounded-xl bg-card p-3.5 text-left text-card-foreground ring-1 ring-border transition-colors outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <span className="flex min-w-0 items-center gap-3">
        <Avatar className="size-9 shrink-0">
          <AvatarFallback>{getInitials(person.name)}</AvatarFallback>
        </Avatar>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-sm font-semibold">{person.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{seenText(person.lastSeenAt)}</span>
          </span>
          <span className="min-w-0 truncate text-xs text-muted-foreground">{person.email}</span>
        </span>
        <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
      </span>
      <span className="w-full min-w-0 text-xs text-muted-foreground tabular-nums">
        {shared.length === 0
          ? "No conversations yet"
          : `${count(shared.length, "conversation")} · ${count(clientCount, "client")}`}
      </span>
      <span className="flex min-w-0 flex-wrap items-center gap-1.5 pt-0.5">
        <Badge variant={person.enabled ? "success" : "secondary"}>{person.enabled ? "On" : "Off"}</Badge>
        <Badge variant="outline">AI tools {person.aiCanSend ? "can send" : person.mcpEnabled ? "on" : "off"}</Badge>
        {person.canSend && <Badge variant="outline">Sends without approval</Badge>}
        {waiting > 0 && <Badge>{count(waiting, "draft")} waiting</Badge>}
      </span>
    </button>
  );
}

function NoticeBar({ notice, onClose }: { notice: PeopleNotice; onClose: () => void }) {
  const undoRef = useRef<HTMLButtonElement>(null);
  useEffect(() => undoRef.current?.focus(), [notice]);
  return (
    <div className="absolute inset-x-4 bottom-4 z-10 mx-auto max-w-xl rounded-lg shadow-lg">
      <Alert variant={notice.tone} role={notice.tone === "destructive" ? "alert" : "status"}>
        {notice.tone === "success" ? <CheckIcon className="self-center" /> : <AlertTriangleIcon className="self-center" />}
        <AlertDescription>
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 break-words">{notice.text}</span>
            {notice.undo && (
              <Button
                ref={undoRef}
                variant="ghost"
                size="sm"
                onClick={() => {
                  notice.undo?.();
                  onClose();
                }}
              >
                Undo
              </Button>
            )}
            <Button variant="ghost" size="icon-sm" aria-label="Close message" onClick={onClose}>
              <XIcon />
            </Button>
          </span>
        </AlertDescription>
      </Alert>
    </div>
  );
}

export function PeopleView({
  state,
  store,
  drafts,
  clients,
  channels,
  selectedPersonId,
  onSelectPerson,
  className,
}: PeopleViewProps) {
  const { enabled, people, threads, changes, pageUrl, loading, error } = state;
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<PeopleNotice | null>(null);
  const [lastOpened, setLastOpened] = useState<string | null>(null);
  const person = people.find(({ id }) => id === selectedPersonId);
  const closeNotice = useCallback(() => setNotice(null), []);

  const open = (personId: string) => {
    setLastOpened(personId);
    setNotice(null);
    onSelectPerson(personId);
  };

  return (
    <section className={cn("relative flex h-full min-h-0 w-full min-w-0 flex-col bg-background", className)}>
      {person ? (
        <PersonPage
          key={person.id}
          person={person}
          pageUrl={pageUrl}
          threads={threads}
          changes={changes}
          clients={clients}
          channels={channels}
          store={store}
          notify={setNotice}
          onBack={() => onSelectPerson(null)}
        />
      ) : (
        <>
          <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
            <h2 className="min-w-0 truncate text-base font-semibold tracking-tight">People & access</h2>
            {people.length > 0 && (
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{people.length}</span>
            )}
            {enabled && (
              <Button className="ml-auto" onClick={() => setAdding(true)}>
                <PlusIcon />
                Add person
              </Button>
            )}
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="flex min-w-0 flex-col gap-6 p-4 pb-24">
              {error && (
                <Alert variant="destructive">
                  <AlertTriangleIcon />
                  <AlertTitle>Couldn't load the people</AlertTitle>
                  <AlertDescription>
                    <div className="flex flex-col items-start gap-2">
                      {errorText(error)}
                      <Button variant="outline" size="sm" onClick={() => void store.refresh()}>
                        Try again
                      </Button>
                    </div>
                  </AlertDescription>
                </Alert>
              )}
              {loading && (
                <div
                  className="grid grid-cols-[minmax(0,1fr)] gap-3 lg:grid-cols-[repeat(2,minmax(0,1fr))]"
                  role="status"
                  aria-label="Loading people"
                >
                  <Skeleton className="h-32" />
                  <Skeleton className="h-32" />
                </div>
              )}
              {people.length > 0 && (
                <ul className="grid grid-cols-[minmax(0,1fr)] gap-3 lg:grid-cols-[repeat(2,minmax(0,1fr))]">
                  {people.map((entry) => (
                    <li key={entry.id} className="min-w-0">
                      <PersonCard
                        person={entry}
                        threads={threads}
                        waiting={drafts.filter(({ personId }) => personId === entry.id).length}
                        focused={entry.id === lastOpened}
                        onSelect={() => open(entry.id)}
                      />
                    </li>
                  ))}
                </ul>
              )}
              {!loading && !error && people.length === 0 && (
                <Empty className="my-6">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <UsersIcon />
                    </EmptyMedia>
                    <EmptyTitle>{enabled ? "No people yet" : "People & access is off"}</EmptyTitle>
                    <EmptyDescription>
                      {enabled
                        ? "Add someone, then choose the conversations they can read. You approve each reply they write, until you let them send."
                        : "Set up contractorAccess in the hub's config to share conversations with other people."}
                    </EmptyDescription>
                  </EmptyHeader>
                  {enabled && (
                    <EmptyContent>
                      <Button onClick={() => setAdding(true)}>Add person</Button>
                    </EmptyContent>
                  )}
                </Empty>
              )}
              {changes.length > 0 && <AccessHistory changes={changes} />}
            </div>
          </div>
        </>
      )}
      {adding && (
        <PersonDialog
          onClose={() => setAdding(false)}
          onSave={async (req) => {
            const added = await store.create(req);
            setAdding(false);
            open(added.id);
          }}
        />
      )}
      {notice && <NoticeBar notice={notice} onClose={closeNotice} />}
    </section>
  );
}
