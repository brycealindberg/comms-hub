import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type {
  AdapterHealth,
  CommsThread,
  CommsMessage,
  HubHealthResponse,
  ListProfilesResponse,
  RewriteMessageResponse,
} from "@comms-hub/contracts";
import { useComposer, type PrepareInput } from "@comms-hub/react";
import { ChevronDown, AudioLines, Paperclip, Smile, Sparkles, X } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Popover, PopoverTrigger, PopoverTitle, PopoverContent } from "@/components/ui/popover";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { clearSentDraft, newerMessages, readDraft, saveDraft, subscribeDrafts, type Draft } from "./drafts";
import { tooManyFiles } from "./attachFiles";
import { EmojiPickerPopover } from "./EmojiPickerPopover";
import { FileChips } from "./FileChips";
import { SnippetsPopover } from "./SnippetsPopover";
import { isSnippetShortcut } from "./snippets";
import { PolicyGateDialog } from "./PolicyGateDialog";

export interface ComposerBarProps {
  thread: CommsThread;
  messages: readonly CommsMessage[];
  draftScope?: string;
  onDraftStart?: () => void;
  onRefreshMessages?: () => void;
  channelHealth?: AdapterHealth;
  hubFeatures?: HubHealthResponse["features"];
  profiles?: ListProfilesResponse["profiles"];
  replyTo: CommsMessage | null;
  onClearReply: () => void;
  attachmentUrl: (attachmentId: string) => string;
  onSent?: () => void;
  className?: string;
}
function base64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onabort = () => reject(new Error("Upload cancelled"));
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.readAsDataURL(file);
  });
}
function Choice({
  label,
  value,
  items,
  change,
  disabled,
}: {
  label: string;
  value: string;
  items: { value: string; label: string; disabled?: boolean }[];
  change: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <Select
      items={items}
      value={value}
      onValueChange={(v) => {
        if (v !== null) change(v);
      }}
      disabled={disabled}
    >
      <SelectTrigger aria-label={label} className="min-h-8 max-w-full min-w-0">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {items.map((i) => (
          <SelectItem className="min-h-8" key={i.value} value={i.value} disabled={i.disabled}>
            {i.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
export function ComposerBar(props: ComposerBarProps) {
  return <Editor key={props.thread.id} {...props} />;
}
function Editor({
  thread,
  messages,
  draftScope = "inbox",
  onDraftStart,
  onRefreshMessages,
  channelHealth: health,
  hubFeatures: features,
  profiles = [],
  replyTo,
  onClearReply,
  attachmentUrl,
  onSent,
  className,
}: ComposerBarProps) {
  const composer = useComposer(thread.id);
  const c = health?.capabilities;
  const textarea = useRef<HTMLTextAreaElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const key = `comms:draft:${draftScope}:${thread.id}`;
  const snapshot = () => readDraft(key);
  const draft = useSyncExternalStore(subscribeDrafts, snapshot, snapshot);
  const { text, subject, cc, all, files, sinceMessageId } = draft;
  const [expanded, setExpanded] = useState(!!(subject || cc || all));
  const latest = messages.at(-1)?.id;
  const newer = newerMessages(messages, sinceMessageId);
  function reviewedHead() {
    const pane = textarea.current?.closest("[data-conversation]")?.querySelector("[data-timeline]");
    if (!pane) return latest;
    const bounds = pane.getBoundingClientRect();
    const rows = pane.querySelectorAll<HTMLElement>("[data-message-id]");
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      const rect = row.getBoundingClientRect();
      if (rect.top < bounds.bottom && rect.bottom > bounds.top) return row.dataset.messageId;
    }
    return undefined;
  }
  function change(patch: Partial<Draft>) {
    if (!sinceMessageId) onDraftStart?.();
    saveDraft(key, patch, sinceMessageId || reviewedHead());
  }
  const [uploading, setUploading] = useState<readonly string[]>([]);
  const [failure, setFailure] = useState("");
  const [profile, setProfile] = useState("");
  const [instruction, setInstruction] = useState("");
  const [rewrite, setRewrite] = useState<RewriteMessageResponse | null>(null);
  const [snippetsOpen, setSnippetsOpen] = useState(false);
  const [styleOpen, setStyleOpen] = useState(false);
  const [voice, setVoice] = useState(false);
  const [presetId, setPresetId] = useState("");
  const [expressive, setExpressive] = useState(false);
  const [locked, setLocked] = useState<PrepareInput | null>(null);
  const presets = features?.voicePresets ?? [];
  const preset = presets.find((v) => v.id === presetId) ?? presets[0];
  const canVoice = c?.voiceNotes && features?.ttsEnabled;
  const notice =
    !health || health.channel !== thread.channel
      ? "Waiting for channel permissions."
      : !health.allowSends
        ? "Read only. Sending is disabled for this channel."
        : thread.isGroup && (!health.allowGroupSends || !c?.groupSend)
          ? "Read only. Group sends are disabled."
          : !c?.reply
            ? "This channel does not support replies."
            : "";
  const invalid =
    notice ||
    (replyTo && (replyTo.threadId !== thread.id || replyTo.deleted)
      ? "Clear the unavailable reply target."
      : files.length && !c?.attachments
        ? "Remove files to continue."
        : voice && !canVoice
          ? "Voice notes unavailable. Turn voice off."
          : all && !c?.replyAll
            ? "Reply all is unavailable. Select Reply."
            : !c?.subject && (subject || cc || all)
              ? "Email fields are no longer supported. Clear them to continue."
              : "");
  const busy =
    uploading.length > 0 ||
    composer.preparing ||
    composer.sending ||
    composer.rewriting ||
    !!composer.prepared;
  const disabled = !!notice || busy;
  const ready = !busy && !invalid && (!!text.trim() || !!files.length);
  const prepared = composer.prepared;
  const mismatch =
    prepared &&
    (prepared.channel !== thread.channel ||
      (prepared.kind ?? "text") !== locked?.kind ||
      (locked?.replyToId ?? null) !== (replyTo?.id ?? null));
  const raceHead = prepared?.verdict.findings.find(f => f.confirmation === "raceOk")?.details?.latestMessageId;
  const stale = prepared && (prepared.verdict.requiredConfirmations.includes("raceOk")
    ? !newer.length || raceHead !== latest
    : newer.length > 0);
  const gateError =
    (stale ? "The conversation changed. Cancel to reload messages and review again." : "") ||
    invalid ||
    (composer.lastOutbox?.state === "uncertain"
      ? "Delivery uncertain. Check the outbox before retrying."
      : "") ||
    (mismatch ? "The draft target or type changed. Prepare it again." : "");
  function update(value: string) {
    change({ text: value });
    setRewrite(null);
    setFailure("");
  }
  function insert(symbol: string) {
    const el = textarea.current;
    if (!el || disabled) return;
    const start = el.selectionStart;
    update(text.slice(0, start) + symbol + text.slice(el.selectionEnd));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + symbol.length, start + symbol.length);
    });
  }
  async function upload(selected: File[]) {
    if (disabled || !c?.attachments || voice || selected.length === 0) return;
    const problem = tooManyFiles(files, selected);
    setFailure(problem ?? "");
    if (problem) return;
    const head = sinceMessageId || reviewedHead();
    onDraftStart?.();
    setUploading(selected.map(({ name }) => name));
    try {
      for (const file of selected) {
        const bytesBase64 = await base64(file);
        const { attachment } = await composer.uploadAttachment({
          name: file.name,
          mime: file.type || "application/octet-stream",
          bytesBase64,
        });
        const current = readDraft(key).files;
        if (!current.some(f => f.id === attachment.id))
          saveDraft(key, { files: [...current, attachment] }, head);
        setUploading((names) => names.slice(1));
      }
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading([]);
    }
  }
  async function review() {
    if (!ready) return;
    const request: PrepareInput = {
      text,
      sinceMessageId: sinceMessageId || "no-message-reviewed",
      kind: voice ? "voice" : "text",
      profileId: profile || undefined,
      replyToId: replyTo?.id,
      ...(files.length ? { attachmentIds: files.map((f) => f.id) } : {}),
      ...(voice
        ? { voicePreset: preset?.id, expressive: !!preset?.supportsExpressive && expressive }
        : {}),
      ...(c?.subject
        ? {
            subject: subject || undefined,
            cc: cc
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
            replyMode: all ? "reply_all" : "reply",
          }
        : {}),
    };
    setLocked(request);
    setFailure("");
    try {
      await composer.prepare(request);
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
    }
  }
  async function suggest() {
    setFailure("");
    setRewrite(null);
    try {
      const result = await composer.rewrite({
        text,
        profileId: profile || undefined,
        instruction: instruction.trim() || undefined,
      });
      if (!result.ok) throw new Error("Unable to rewrite this message");
      setRewrite(result);
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
    }
  }
  return (
    <div
      onDragOver={event => {
        if (event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          event.dataTransfer.dropEffect = disabled || voice || !c?.attachments ? "none" : "copy";
        }
      }}
      onDrop={event => {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        void upload(Array.from(event.dataTransfer.files));
      }}
      onPaste={event => {
        if (!event.clipboardData.files.length) return;
        event.preventDefault();
        void upload(Array.from(event.clipboardData.files));
      }}
      className={cn(
        "flex max-h-[60dvh] min-w-0 shrink-0 flex-col gap-2 overflow-y-auto border-t border-border bg-card p-3 [&>*]:shrink-0",
        className,
      )}
    >
      {newer.length > 0 && (
        <Alert variant="warning">
          <AlertDescription>
            <p className="line-clamp-2 [overflow-wrap:anywhere]">
              New since you started drafting · {newer.at(-1)?.sender} · {newer.at(-1)?.deleted
                ? "Message deleted" : newer.at(-1)?.text || "Attachment"}
            </p>
          </AlertDescription>
        </Alert>
      )}
      {(invalid || failure) && (
        <Alert variant={invalid ? "warning" : "destructive"}>
          <AlertDescription className="[overflow-wrap:anywhere]">
            {invalid || failure}
          </AlertDescription>
        </Alert>
      )}
      {replyTo && (
        <div className="flex min-w-0 items-center gap-2 rounded-lg bg-muted pl-2 text-sm">
          <span className="min-w-0 flex-1 truncate">
            Replying to {replyTo.sender}:{" "}
            {replyTo.deleted ? "Message deleted" : replyTo.text || "Attachment"}
          </span>
          <Button
            variant="ghost"
            size="icon"
            disabled={busy}
            aria-label="Clear reply"
            onClick={onClearReply}
          >
            <X />
          </Button>
        </div>
      )}
      {(c?.subject || subject || cc || all) && (
        <>
          <Button
            variant="ghost"
            aria-expanded={expanded}
            className="max-w-full min-w-0 self-start px-1 text-xs"
            onClick={() => setExpanded(!expanded)}
          >
            <ChevronDown className={expanded ? "rotate-180" : ""} />
            <span className="truncate">
              {all ? "Reply all" : "Reply"} · {subject || "Subject and CC"}
            </span>
          </Button>
          {expanded && (
            <div className="flex min-w-0 flex-col gap-2">
              <Input
                aria-label="Subject"
                placeholder="Subject"
                value={subject}
                disabled={disabled}
                onChange={(e) => change({ subject: e.target.value })}
              />
              <Input
                aria-label="CC"
                placeholder="CC, separated by commas"
                value={cc}
                disabled={disabled}
                onChange={(e) => change({ cc: e.target.value })}
              />
              <Choice
                label="Reply mode"
                disabled={disabled}
                value={all ? "reply_all" : "reply"}
                change={(v) => change({ all: v === "reply_all" })}
                items={[
                  { value: "reply", label: "Reply" },
                  ...(c?.replyAll || all
                    ? [{ value: "reply_all", label: "Reply All", disabled: !c?.replyAll }]
                    : []),
                  { value: "new", label: "New · unavailable in a thread", disabled: true },
                ]}
              />
            </div>
          )}
        </>
      )}
      <FileChips
        files={files}
        uploading={uploading}
        disabled={busy}
        onRemove={(id) => change({ files: files.filter(file => file.id !== id) })}
      />
      {voice && (
        <div className="flex min-w-0 flex-wrap items-center gap-3 rounded-lg bg-muted p-2 text-sm">
          {preset ? (
            <Choice
              label="Voice preset"
              value={preset.id}
              items={presets.map((v) => ({ label: v.label, value: v.id }))}
              disabled={disabled}
              change={setPresetId}
            />
          ) : (
            <span>Default voice</span>
          )}
          <label className="flex min-h-8 items-center gap-2">
            <Switch
              disabled={disabled || !preset?.supportsExpressive}
              checked={!!preset?.supportsExpressive && expressive}
              onCheckedChange={setExpressive}
            />
            Expressive
          </label>
        </div>
      )}
      <Textarea
        data-composer
        ref={textarea}
        aria-label="Message"
        value={text}
        placeholder={
          notice ? "Sending unavailable" : voice ? "Type text to generate speech…" : "Write a message…"
        }
        disabled={disabled}
        className="max-h-44 min-h-16 resize-none field-sizing-content"
        onChange={(e) => update(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "/" && !e.nativeEvent.isComposing && !e.metaKey && !e.ctrlKey && !e.altKey &&
              isSnippetShortcut(text, e.currentTarget.selectionStart)) {
            e.preventDefault();
            setSnippetsOpen(true);
            return;
          }
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void review();
          }
        }}
      />
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        <SnippetsPopover open={snippetsOpen} onOpenChange={setSnippetsOpen} scope={draftScope} onInsert={insert} disabled={disabled} />
        <EmojiPickerPopover
          onSelect={insert}
          trigger={
            <Button variant="ghost" size="icon" disabled={disabled} aria-label="Insert emoji">
              <Smile />
            </Button>
          }
        />
        <input
          type="file"
          multiple
          hidden
          ref={input}
          onChange={(e) => {
            const selected = Array.from(e.target.files ?? []);
            e.target.value = "";
            void upload(selected);
          }}
        />
        <span
          title={
            !c?.attachments
              ? "Attachments unsupported"
              : voice
                ? "Voice notes must be sent separately"
                : "Attach files"
          }
        >
          <Button
            size="icon"
            variant="ghost"
            aria-label="Attach files"
            disabled={disabled || !c?.attachments || voice}
            onClick={() => input.current?.click()}
          >
            <Paperclip />
          </Button>
        </span>
        {(!!profiles.length || features?.rewriterEnabled) && (
          <Popover open={styleOpen} onOpenChange={setStyleOpen}>
            <PopoverTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Style and rewrite"
                  title="Style and rewrite"
                  disabled={disabled}
                >
                  <Sparkles />
                </Button>
              }
            />
            <PopoverContent className="max-h-[72dvh] overflow-auto [overflow-wrap:anywhere]">
              <PopoverTitle>Writing style</PopoverTitle>
              {!!profiles.length && (
                <Choice
                  label="Style profile"
                  disabled={disabled}
                  items={[
                    { value: "", label: "Default style" },
                    ...profiles.map((p) => ({ value: p.id, label: p.name })),
                  ]}
                  value={profile}
                  change={(v) => {
                    setProfile(v);
                    setRewrite(null);
                  }}
                />
              )}
              {features?.rewriterEnabled && (
                <>
                  <Input
                    aria-label="Rewrite instruction"
                    placeholder="Optional instruction"
                    value={instruction}
                    disabled={disabled}
                    onChange={(e) => {
                      setInstruction(e.target.value);
                      setRewrite(null);
                    }}
                  />
                  <Button disabled={disabled || !text.trim()} onClick={suggest}>
                    {composer.rewriting ? "Rewriting…" : "Rewrite"}
                  </Button>
                  {failure && <p role="alert">{failure}</p>}
                  {rewrite && (
                    <>
                      <p className="whitespace-pre-wrap">{rewrite.rewrittenText}</p>
                      {rewrite.styleFindings.map((finding, i) => (
                        <p key={i} className="text-xs">
                          {finding.severity} · {finding.message}
                        </p>
                      ))}
                      <Button
                        disabled={disabled || !rewrite.rewrittenText.trim()}
                        onClick={() => {
                          update(rewrite.rewrittenText);
                          setStyleOpen(false);
                        }}
                      >
                        Apply
                      </Button>
                    </>
                  )}
                </>
              )}
            </PopoverContent>
          </Popover>
        )}
        {(canVoice || voice) && (
          <Button
            size="sm"
            className="min-h-8"
            variant={voice ? "secondary" : "ghost"}
            disabled={disabled || !!files.length}
            aria-pressed={voice}
            aria-label="Text to speech"
            title="Generate a voice note from the written message"
            onClick={() => setVoice(!voice)}
          >
            <AudioLines /> Text to speech
          </Button>
        )}
        <Button className="ml-auto" disabled={!ready} onClick={review}>
          {uploading.length > 0 ? "Uploading…" : composer.preparing ? "Preparing…" : "Review & Send"}
        </Button>
      </div>
      <PolicyGateDialog
        prepared={
          prepared && locked
            ? {
                ...prepared,
                ...locked,
                targetTitle: thread.title,
                targetId: thread.externalId,
                participants: thread.participantHandles,
                newerMessages: newer,
                attachmentNames: files.map((f) => f.name || "File"),
              }
            : null
        }
        sending={composer.sending}
        sendDisabled={!!gateError}
        attachmentUrl={attachmentUrl}
        error={gateError ? new Error(gateError) : composer.error}
        onCancel={() => {
          if (stale || composer.error) onRefreshMessages?.();
          composer.discard();
          setLocked(null);
        }}
        onConfirmSend={async (options) => {
          if (!prepared || !locked || gateError) throw new Error(gateError || "Missing draft");
          const { outbox } = await composer.send(options);
          if (
            outbox.state !== "sent" &&
            outbox.state !== "queued" &&
            outbox.state !== "dispatching"
          ) {
            throw new Error(
              outbox.state === "uncertain"
                ? "Delivery uncertain. Check the outbox before retrying."
                : outbox.error || "Message was not sent",
            );
          }
          clearSentDraft(key, draft);
          if (!mounted.current) return;
          composer.reset();
          setLocked(null);
          setRewrite(null);
          setVoice(false);
          setExpanded(false);
          onClearReply();
          onSent?.();
        }}
      />
    </div>
  );
}
