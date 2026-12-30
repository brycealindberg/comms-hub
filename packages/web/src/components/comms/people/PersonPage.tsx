import type {
  ClientRoute,
  ContractorChange,
  ContractorGrant,
  ContractorPerson,
  ContractorThreadOption,
} from "@comms-hub/contracts";
import { AlertTriangleIcon, ArrowLeftIcon, MessagesSquareIcon, PlusIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { CopyButton } from "@/components/comms/GoogleAuthDialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Switch } from "@/components/ui/switch";
import { useClientSuggestions } from "@/hooks/use-client-suggestions";
import type { PeopleAccessStore } from "@/lib/peopleAccessStore";

import { AccessHistory } from "./AccessHistory";
import { AddConversationsSheet } from "./AddConversationsSheet";
import { PersonDialog, RemovePersonDialog, ShareWholeDialog, StartDateDialog } from "./PersonDialogs";
import { SentReplies } from "./SentReplies";
import { ThreadOptionText } from "./ThreadOptionText";
import { UNSORTED, clientLabel, count, grantFor, grantNote, isSharedWhole, notSaved, type Notify } from "./peopleMeta";

interface SharedThread {
  readonly grant: ContractorGrant;
  readonly option: ContractorThreadOption;
}

interface ClientGroup {
  readonly id: string;
  readonly name: string;
  readonly threads: readonly SharedThread[];
}

const SUGGESTIONS_SHOWN = 5;

function groupByClient(shared: readonly SharedThread[]): readonly ClientGroup[] {
  const groups = new Map<string, SharedThread[]>();
  for (const thread of shared) {
    const id = thread.option.clientId || UNSORTED;
    groups.set(id, [...(groups.get(id) ?? []), thread]);
  }
  return [...groups]
    .map(([id, threads]) => ({
      id,
      name: threads[0] ? clientLabel(threads[0].option) : id,
      threads: threads.sort((a, b) => b.option.lastMessageAt - a.option.lastMessageAt),
    }))
    .sort((a, b) => Number(a.id === UNSORTED) - Number(b.id === UNSORTED) || a.name.localeCompare(b.name));
}

function SwitchRow({
  label,
  hint,
  checked,
  disabled = false,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
}) {
  const labelId = useId();
  const hintId = useId();
  return (
    <div className="flex min-w-0 items-start justify-between gap-4">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span id={labelId} className="text-sm font-medium">
          {label}
        </span>
        <span id={hintId} className="text-sm text-muted-foreground">
          {hint}
        </span>
      </div>
      <Switch
        className="mt-0.5"
        aria-labelledby={labelId}
        aria-describedby={hintId}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
      />
    </div>
  );
}

function SignInLink({ person, pageUrl }: { person: ContractorPerson; pageUrl: string | null }) {
  const link = pageUrl === null ? (
    <span>To get a sign-in link, set contractorAccess.publicUrl in the hub's config.</span>
  ) : (
    <span className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="min-w-0 font-mono text-xs break-all select-all">{pageUrl}</span>
      <CopyButton value={pageUrl} label="Copy sign-in link" />
    </span>
  );
  if (person.lastSeenAt !== null) {
    return (
      <div className="flex min-w-0 flex-col gap-1 text-sm">
        <span className="font-medium">Sign-in link</span>
        <span className="min-w-0 text-muted-foreground">{link}</span>
      </div>
    );
  }
  return (
    <Alert variant="warning" role="note">
      <AlertTriangleIcon />
      <AlertTitle>One step outside the hub</AlertTitle>
      <AlertDescription>
        <div className="flex min-w-0 flex-col gap-2">
          <span className="break-words">
            Allow {person.email} in the Cloudflare Access policy. Then send {person.name} the sign-in link.
          </span>
          {link}
        </div>
      </AlertDescription>
    </Alert>
  );
}

function SharedRow({ children, note, actions }: { children: ReactNode; note: ReactNode; actions: ReactNode }) {
  return (
    <li className="flex min-w-0 flex-col gap-2 border-t border-border py-3 first:border-t-0 first:pt-0 last:pb-0">
      {children}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 text-sm">{note}</span>
        <div className="flex shrink-0 gap-2">{actions}</div>
      </div>
    </li>
  );
}

export interface PersonPageProps {
  person: ContractorPerson;
  pageUrl: string | null;
  threads: ReadonlyMap<string, ContractorThreadOption>;
  changes: readonly ContractorChange[];
  clients: readonly ClientRoute[];
  channels: readonly string[];
  store: PeopleAccessStore;
  notify: Notify;
  onBack: () => void;
}

export function PersonPage({
  person,
  pageUrl,
  threads,
  changes,
  clients,
  channels,
  store,
  notify,
  onBack,
}: PersonPageProps) {
  const [dialog, setDialog] = useState<"add" | "edit" | "remove" | SharedThread | null>(null);
  const [allSuggestions, setAllSuggestions] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => headingRef.current?.focus(), []);

  const available: SharedThread[] = [];
  const gone: ContractorGrant[] = [];
  for (const grant of person.grants) {
    const option = threads.get(grant.threadId);
    if (option && option.blocked !== "missing") available.push({ grant, option });
    else gone.push(grant);
  }
  const groups = groupByClient(available);
  const clientIds = groups.map(({ id }) => id).filter((id) => id !== UNSORTED);
  const { suggestions, failed, refresh, ignore } = useClientSuggestions(person.id, clientIds);
  const shared = new Set(person.grants.map(({ threadId }) => threadId));
  // Taken away from another window while its start date is being changed. A new email conversation is not in the list yet.
  if (dialog !== null && typeof dialog === "object" && !shared.has(dialog.grant.threadId) &&
      !(isSharedWhole(dialog.option) && dialog.grant.visibleFrom === 0)) {
    setDialog(null);
  }
  const fresh = suggestions
    .filter((option) => clientIds.includes(option.clientId) && option.blocked === null && !shared.has(option.id))
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt);

  const aiToolsMaySend = person.mcpEnabled && person.canSend;

  const save = (work: Promise<void>, saved?: Parameters<Notify>[0]) =>
    void work.then(() => saved && notify(saved), (err: unknown) => notify(notSaved(err)));

  const share = (option: ContractorThreadOption, expected: number | null = null) =>
    save(store.updateGrants(person.id, { set: [{ ...grantFor(option, "now"), expected }] }, [option]), {
      tone: "success",
      text: isSharedWhole(option)
        ? `${person.name} can see the whole conversation ${option.title}.`
        : `${person.name} can see ${option.title} from now on.`,
    });

  const takeAway = (taken: readonly SharedThread[], what: string) => {
    const back = taken.filter(({ grant, option }) =>
      option.blocked === null && (grant.visibleFrom === 0 || !isSharedWhole(option)));
    save(store.updateGrants(person.id, { remove: taken.map(({ grant }) => grant.threadId) }), {
      tone: "success",
      text: `${person.name} can no longer see ${what}.`,
      undo: back.length === 0 ? undefined : () =>
        save(store.updateGrants(
          person.id, { set: back.map(({ grant }) => ({ ...grant, expected: null })) }, back.map(({ option }) => option),
        )),
    });
  };

  return (
    <>
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <Button variant="ghost" size="icon" aria-label="Back to People & access" onClick={onBack}>
          <ArrowLeftIcon />
        </Button>
        <h2
          ref={headingRef}
          tabIndex={-1}
          className="min-w-0 truncate text-base font-semibold tracking-tight outline-none"
        >
          {person.name}
        </h2>
        <div className="ml-auto flex gap-2">
          <Button variant="outline" onClick={() => setDialog("edit")}>
            Edit
          </Button>
          <Button variant="outline" onClick={() => setDialog("remove")}>
            Remove
          </Button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-6 p-4 pb-24">
          <Card>
            <CardContent>
              <div className="flex min-w-0 flex-col gap-4">
                <p className="text-sm break-words text-muted-foreground">{person.email}</p>
                <SwitchRow
                  label="Access"
                  hint="When this is off they see nothing. The list below is kept."
                  checked={person.enabled}
                  onChange={(enabled) => save(store.update(person.id, { enabled }))}
                />
                <SwitchRow
                  label="AI tools (MCP)"
                  hint="They can connect their own AI tools, with the same limits: read these conversations and save drafts."
                  checked={person.mcpEnabled}
                  onChange={(mcpEnabled) => save(store.update(person.id, { mcpEnabled }))}
                />
                <SwitchRow
                  label="Send without approval"
                  hint="Their replies go out at once, as you, in every conversation below."
                  checked={person.canSend}
                  onChange={(canSend) => save(store.update(person.id, { canSend }))}
                />
                <SwitchRow
                  label="AI tools can send"
                  hint={
                    aiToolsMaySend
                      ? "Their AI tools can send too, at once, as you. If a check asks something, such as a price or a newer message, the reply waits for them."
                      : "Turn on AI tools and Send without approval first."
                  }
                  checked={person.aiCanSend}
                  disabled={!aiToolsMaySend}
                  onChange={(aiCanSend) => save(store.update(person.id, { aiCanSend }))}
                />
                <SignInLink person={person} pageUrl={pageUrl} />
              </div>
            </CardContent>
          </Card>

          <section className="flex min-w-0 flex-col gap-3" aria-label="What they can see">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold">What they can see</h3>
              <span className="text-xs text-muted-foreground tabular-nums">{available.length}</span>
              <Button className="ml-auto" onClick={() => setDialog("add")}>
                <PlusIcon />
                Add conversations
              </Button>
            </div>
            {person.grants.length === 0 && (
              <div className="rounded-xl border border-dashed border-border">
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <MessagesSquareIcon />
                    </EmptyMedia>
                    <EmptyTitle>Nothing shared yet</EmptyTitle>
                    <EmptyDescription>Add the conversations {person.name} should work on.</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </div>
            )}
            {groups.map((group) => (
              <Card key={group.id} size="sm">
                <CardContent>
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <h4 className="min-w-0 truncate text-sm font-semibold">{group.name}</h4>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Remove all in ${group.name}`}
                      onClick={() => takeAway(group.threads, count(group.threads.length, `${group.name} conversation`))}
                    >
                      Remove all
                    </Button>
                  </div>
                </CardContent>
                <CardContent>
                  <ul className="flex min-w-0 flex-col">
                    {group.threads.map(({ grant, option }) => (
                      <SharedRow
                        key={grant.threadId}
                        note={grantNote(option, grant)}
                        actions={
                          <>
                            {!option.blocked && isSharedWhole(option) && grant.visibleFrom !== 0 && (
                              <Button
                                variant="outline"
                                size="sm"
                                aria-label={`Share whole conversation ${option.title}`}
                                onClick={() => setDialog({ grant, option })}
                              >
                                Share whole
                              </Button>
                            )}
                            {!option.blocked && !isSharedWhole(option) && (
                              <Button
                                variant="outline"
                                size="sm"
                                aria-label={`Change date for ${option.title}`}
                                onClick={() => setDialog({ grant, option })}
                              >
                                Change date
                              </Button>
                            )}
                            <Button
                              variant="outline"
                              size="sm"
                              aria-label={`Remove ${option.title}`}
                              onClick={() => takeAway([{ grant, option }], option.title)}
                            >
                              Remove
                            </Button>
                          </>
                        }
                      >
                        <ThreadOptionText option={option} />
                      </SharedRow>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            ))}
            {gone.length > 0 && (
              <Card size="sm">
                <CardHeader>
                  <h4 className="text-sm font-semibold">No longer available</h4>
                </CardHeader>
                <CardContent>
                  <ul className="flex min-w-0 flex-col">
                    {gone.map(({ threadId }) => {
                      const title = threads.get(threadId)?.title ||
                        changes.find((change) => change.threadId === threadId)?.threadTitle || "A conversation";
                      return (
                        <SharedRow
                          key={threadId}
                          note="It was deleted or joined with another conversation."
                          actions={
                            <Button
                              variant="outline"
                              size="sm"
                              aria-label={`Remove ${title}`}
                              onClick={() => save(store.updateGrants(person.id, { remove: [threadId] }))}
                            >
                              Remove
                            </Button>
                          }
                        >
                          <span className="truncate text-sm font-medium">{title}</span>
                        </SharedRow>
                      );
                    })}
                  </ul>
                </CardContent>
              </Card>
            )}
          </section>

          {(fresh.length > 0 || failed) && (
            <section className="flex min-w-0 flex-col gap-3" aria-label="New in their clients">
              <div className="flex min-w-0 flex-col gap-0.5">
                <h3 className="text-sm font-semibold">New in their clients</h3>
                <p className="text-sm text-muted-foreground">
                  Not shared yet. “Add” shares messages from now on, and email as a whole. “Ignore” only hides it in this browser.
                </p>
              </div>
              {failed && (
                <div className="flex flex-wrap items-center gap-2 text-sm" role="alert">
                  Couldn't check for new conversations.
                  <Button variant="outline" size="sm" onClick={() => void refresh()}>
                    Try again
                  </Button>
                </div>
              )}
              {fresh.length > 0 && (
                <Card size="sm">
                  <CardContent>
                    <ul className="flex min-w-0 flex-col">
                      {(allSuggestions ? fresh : fresh.slice(0, SUGGESTIONS_SHOWN)).map((option) => (
                        <SharedRow
                          key={option.id}
                          note={<span className="text-muted-foreground">{clientLabel(option)}</span>}
                          actions={
                            <>
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-label={`Ignore ${option.title}`}
                                onClick={() => ignore(option.id)}
                              >
                                Ignore
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                aria-label={`Add ${option.title}`}
                                onClick={() => isSharedWhole(option)
                                  ? setDialog({ grant: { threadId: option.id, visibleFrom: 0 }, option })
                                  : share(option)}
                              >
                                Add
                              </Button>
                            </>
                          }
                        >
                          <ThreadOptionText option={option} />
                        </SharedRow>
                      ))}
                    </ul>
                  </CardContent>
                </Card>
              )}
              {fresh.length > SUGGESTIONS_SHOWN && (
                <Button variant="outline" size="sm" className="self-start" onClick={() => setAllSuggestions((old) => !old)}>
                  {allSuggestions ? "Show less" : `Show all ${fresh.length}`}
                </Button>
              )}
            </section>
          )}

          <SentReplies personId={person.id} />
          <AccessHistory changes={changes.filter((change) => change.personId === person.id)} />
        </div>
      </div>

      {dialog === "add" && (
        <AddConversationsSheet
          person={person}
          clients={clients}
          channels={channels}
          onClose={() => setDialog(null)}
          onAdd={async (options, visibleFrom) => {
            await store.updateGrants(
              person.id, { set: options.map((option) => ({ ...grantFor(option, visibleFrom), expected: null })) }, options,
            );
            setDialog(null);
            notify({ tone: "success", text: `${count(options.length, "conversation")} added for ${person.name}.` });
          }}
        />
      )}
      {dialog === "edit" && (
        <PersonDialog
          person={person}
          onClose={() => setDialog(null)}
          onSave={async (req) => {
            await store.update(person.id, req);
            setDialog(null);
          }}
        />
      )}
      {dialog === "remove" && (
        <RemovePersonDialog
          person={person}
          onClose={() => setDialog(null)}
          onRemove={async () => {
            await store.remove(person.id);
            notify({ tone: "success", text: `${person.name} was removed.` });
            onBack();
          }}
        />
      )}
      {dialog !== null && typeof dialog === "object" && isSharedWhole(dialog.option) && (
        <ShareWholeDialog
          title={dialog.option.title}
          personName={person.name}
          onClose={() => setDialog(null)}
          onSave={() => {
            setDialog(null);
            share(dialog.option, dialog.grant.visibleFrom || null);
          }}
        />
      )}
      {dialog !== null && typeof dialog === "object" && !isSharedWhole(dialog.option) && (
        <StartDateDialog
          title={dialog.option.title}
          grant={dialog.grant}
          onClose={() => setDialog(null)}
          onSave={(visibleFrom) => {
            const { grant, option } = dialog;
            setDialog(null);
            save(store.updateGrants(
              person.id, { set: [{ threadId: grant.threadId, visibleFrom, expected: grant.visibleFrom }] }, [option],
            ));
          }}
        />
      )}
    </>
  );
}
