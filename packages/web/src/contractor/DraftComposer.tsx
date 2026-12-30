import type { ContractorDraftView, ContractorThreadView } from "@comms-hub/contracts";
import { Smile } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { EmojiPickerPopover } from "@/components/comms/EmojiPickerPopover";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

import { ContractorApiError, toError } from "./client";
import { draftStateLabel, GoesOnlyTo } from "./draftState";
import { beginSave, endSave, failSave, getUnsent, setUnsent, subscribeUnsent } from "./unsent";

/** Give it the conversation's id as `key`. */
export function DraftComposer({
  threadId,
  textKey,
  ownerName,
  replyTo,
  focus,
  onFocused,
  onSave,
  onSaved,
  onSend,
}: {
  threadId: string;
  /** Where the text is kept, from `unsentKey`. */
  textKey: string;
  ownerName: string;
  replyTo: ContractorThreadView["replyTo"];
  /** Puts the cursor at the end of the text, once. */
  focus: boolean;
  onFocused: () => void;
  onSave: (threadId: string, request: { text: string; clientRequestId: string }) => Promise<ContractorDraftView>;
  onSaved: (draft: ContractorDraftView) => void;
  /** Sends the saved draft and returns it as it is then, or null without an answer. Null for someone whose drafts wait for
   * the owner. */
  onSend: ((draft: ContractorDraftView) => Promise<ContractorDraftView | null>) | null;
}) {
  const { text, saving = false, error } = useSyncExternalStore(
    subscribeUnsent,
    useCallback(() => getUnsent(textKey), [textKey]),
  );
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [savedNote, setSavedNote] = useState("");

  useEffect(() => {
    const el = textarea.current;
    if (!focus || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    onFocused();
  }, [focus, onFocused]);

  const update = (value: string) => {
    setUnsent(textKey, { text: value, attempt: getUnsent(textKey).attempt });
    setSavedNote("");
  };

  const insert = (symbol: string) => {
    const el = textarea.current;
    if (!el || saving) return;
    const start = el.selectionStart;
    update(text.slice(0, start) + symbol + text.slice(el.selectionEnd));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + symbol.length, start + symbol.length);
    });
  };

  const nobodyToAnswer = replyTo !== null && replyTo.name === null;

  const save = async () => {
    if (nobodyToAnswer) return;
    const request = beginSave(textKey);
    if (!request) return;
    try {
      const draft = await onSave(threadId, request);
      if (onSend) {
        const after = await onSend(draft);
        setSavedNote(after ? `${draftStateLabel(after, true)}.` : "");
      } else {
        setSavedNote(`Saved. ${ownerName} reviews it before it goes out.`);
        onSaved(draft);
      }
      endSave(textKey, request.text);
    } catch (err) {
      // After a conflict the id belongs to another draft, so the next try needs a new one.
      const conflict = err instanceof ContractorApiError && err.status === 409;
      failSave(textKey, toError(err).message, !conflict);
    }
  };

  return (
    <div className="flex max-h-[60dvh] min-w-0 shrink-0 flex-col gap-2 overflow-y-auto border-t border-border bg-card p-3 [&>*]:shrink-0">
      {error && (
        <Alert variant="destructive">
          <AlertDescription className="[overflow-wrap:anywhere]">{error}</AlertDescription>
        </Alert>
      )}
      <Textarea
        ref={textarea}
        aria-label="Message"
        dir="auto"
        value={text}
        placeholder="Write a message…"
        readOnly={saving}
        className="max-h-44 min-h-16 resize-none field-sizing-content"
        onChange={(event) => update(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void save();
          }
        }}
      />
      <div className="flex min-w-0 items-center gap-2">
        <EmojiPickerPopover
          onSelect={insert}
          trigger={
            <Button variant="ghost" size="icon" disabled={saving} aria-label="Insert emoji">
              <Smile />
            </Button>
          }
        />
        <p className="min-w-0 flex-1 text-xs break-words text-muted-foreground">
          {nobodyToAnswer ? "There is no email from one other person here that a reply could go to." : (
            <>
              {replyTo && <><GoesOnlyTo replyTo={replyTo} /> </>}
              {onSend ? `Goes out as ${ownerName}.` : `${ownerName} reviews it before it goes out.`}
            </>
          )}
        </p>
        <Button disabled={saving || nobodyToAnswer || !text.trim()} onClick={() => void save()}>
          {onSend ? (saving ? "Sending…" : "Send") : saving ? "Saving…" : "Send for approval"}
        </Button>
      </div>
      <p role="status" className="sr-only">{savedNote}</p>
    </div>
  );
}
