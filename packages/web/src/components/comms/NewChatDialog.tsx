import { useEffect, useState } from "react";
import type { AdapterHealth, CommsContact, CommsHubClient, NewChatOption, PrepareNewChatResponse } from "@comms-hub/contracts";
import { ArrowRightIcon, SearchIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { formatChannelLabel } from "./channelMeta";
import { checkChatTarget, newChatRequest } from "./newChat";
import { PolicyGateDialog } from "./PolicyGateDialog";

export interface NewChatDialogProps {
  client: Pick<CommsHubClient, "listContacts" | "listNewChatOptions" | "prepareNewChat" | "sendMessage" | "attachmentUrl">;
  channels: readonly AdapterHealth[];
  onClose: () => void;
  onOpenThread: (id: string) => void;
}

type Review = PrepareNewChatResponse & { text: string; subject?: string | null; clientRequestId: string };

export function NewChatDialog({ client, channels, onClose, onOpenThread }: NewChatDialogProps) {
  const [contacts, setContacts] = useState<readonly CommsContact[]>([]);
  const [query, setQuery] = useState("");
  const [contact, setContact] = useState<CommsContact>();
  const [options, setOptions] = useState<readonly NewChatOption[]>();
  const [choice, setChoice] = useState<NewChatOption>();
  const [text, setText] = useState("");
  const [subject, setSubject] = useState("");
  const [review, setReview] = useState<Review>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [contactError, setContactError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void client.listContacts(controller.signal).then(result => setContacts(result.contacts))
      .catch(() => { if (!controller.signal.aborted) setContactError(true); });
    return () => controller.abort();
  }, [client]);

  const needle = query.trim().toLowerCase();
  const matches = contacts.filter(c => c.displayName.toLowerCase().includes(needle) ||
    c.identities.some(i => i.handle.toLowerCase().includes(needle))).slice(0, 6);
  const needsSubject = !!choice && !choice.threadId &&
    (choice.channel === "gmail" || !!channels.find(c => c.channel === choice.channel)?.capabilities.subject);

  async function lookup(person?: CommsContact) {
    if (busy || (!person && !needle)) return;
    setBusy(true);
    setError("");
    setContact(person);
    try {
      const result = await client.listNewChatOptions(person ? { contactId: person.id } : { address: query.trim() });
      setOptions(result.options);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function prepare() {
    if (!choice || busy) return;
    setBusy(true);
    setError("");
    try {
      const input = newChatRequest(choice, text, subject, needsSubject, contact?.id);
      const draft = await client.prepareNewChat(input);
      checkChatTarget(choice, draft);
      if (draft.verdict.requiredConfirmations.includes("raceOk")) {
        throw new Error("Open the conversation to review the latest messages before replying.");
      }
      setReview({ ...draft, text, subject: input.subject, clientRequestId: crypto.randomUUID() });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  if (review) return (
    <PolicyGateDialog
      prepared={{
        ...review, targetTitle: review.address, targetId: `From ${review.accountId}`,
        firstMessageAddress: review.newChat ? review.address : undefined,
      }}
      error={null}
      sending={false}
      attachmentUrl={id => client.attachmentUrl(id)}
      onCancel={() => setReview(undefined)}
      onConfirmSend={async approvals => {
        const { draftId, clientRequestId, textHash } = review;
        const { outbox } = await client.sendMessage({ draftId, clientRequestId, textHash, ...approvals });
        if (!["sent", "queued", "dispatching"].includes(outbox.state)) {
          throw new Error(outbox.state === "uncertain" ? "Delivery uncertain. Check the outbox before retrying." :
            outbox.error || "Message was not sent.");
        }
        onOpenThread(outbox.threadId);
      }}
    />
  );

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md [&>*]:min-w-0">
        <DialogHeader>
          <DialogTitle>New chat</DialogTitle>
          <DialogDescription>
            {choice ? "Review the recipient and message before sending." : options ?
              "Choose a channel and sending account." : "Find a contact or enter a phone number or email address."}
          </DialogDescription>
        </DialogHeader>
        {!options ? (
          <>
            <form className="flex gap-2" onSubmit={e => { e.preventDefault(); void lookup(); }}>
              <Input aria-label="Contact or address" value={query} placeholder="Name, phone or email"
                autoCapitalize="none" disabled={busy} onChange={e => setQuery(e.target.value)} />
              <Button type="submit" disabled={!needle || busy}><SearchIcon />Look up</Button>
            </form>
            {contactError && <p role="status">Contacts unavailable. Enter an address instead.</p>}
            <div className="flex flex-col gap-1">
              {matches.map(c => (
                <Button key={c.id} variant="ghost" disabled={busy} onClick={() => void lookup(c)}>
                  <span className="min-w-0 flex-1 truncate text-left">{c.displayName}</span>
                  <span className="max-w-1/2 truncate text-xs text-muted-foreground">{c.identities[0]?.handle}</span>
                </Button>
              ))}
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center justify-between gap-2">
              <strong className="truncate">{contact?.displayName || query.trim()}</strong>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => {
                if (choice) setChoice(undefined);
                else setOptions(undefined);
                setError("");
              }}>{choice ? "Change channel" : "Change recipient"}</Button>
            </div>
            {choice ? (
              <div className="flex flex-col gap-3">
                <p className="text-muted-foreground [overflow-wrap:anywhere]">
                  {formatChannelLabel(choice.channel)} · {choice.address}<br />
                  From {choice.accountLabel || choice.accountId}
                </p>
                {choice.threadId && <Button variant="outline" onClick={() => onOpenThread(choice.threadId!)} disabled={busy}>
                  Open existing conversation
                </Button>}
                {needsSubject && <label>Subject<Input required value={subject} disabled={busy} onChange={e => setSubject(e.target.value)} /></label>}
                <label>Message<Textarea required rows={4} value={text} disabled={busy} onChange={e => setText(e.target.value)} /></label>
                <Button disabled={busy || !text.trim() || (needsSubject && !subject.trim())} onClick={prepare}>
                  {busy ? "Preparing…" : "Review message"}<ArrowRightIcon />
                </Button>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {!options.length && <p>No channels enabled. Open Channels &amp; Bridges to get started.</p>}
                {options.map((option, i) => (
                  <div key={i} className="flex items-center justify-between gap-2 border-t py-2">
                    <div className="min-w-0 [overflow-wrap:anywhere]">
                      <strong>{formatChannelLabel(option.channel)}</strong> {option.address}
                      <p className="text-xs text-muted-foreground">{option.reason || option.accountLabel || option.accountId}</p>
                    </div>
                    {option.threadId ? (
                      <Button variant="outline" onClick={() => onOpenThread(option.threadId!)}>Open chat</Button>
                    ) : option.available ? (
                      <Button variant="outline" onClick={() => { setChoice(option); setSubject(""); }}>
                        Choose
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </>
        )}
        {busy && !choice && <p role="status">Checking channels…</p>}
        {error && <p role="alert" className="text-destructive [overflow-wrap:anywhere]">{error}</p>}
      </DialogContent>
    </Dialog>
  );
}
