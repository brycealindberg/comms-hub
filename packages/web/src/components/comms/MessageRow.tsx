import { useEffect, useMemo, useState } from "react";
import type { CommsMessage, AdapterCapabilities, CommsAttachment } from "@comms-hub/contracts";
import { formatMessage, formatMessagePreview } from "@comms-hub/contracts";
import { Copy, Download, Paperclip, Pencil, Plus, Reply, SmilePlus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogTitle,
  DialogClose,
} from "@/components/ui/dialog";
import { Popover, PopoverTrigger, PopoverContent, PopoverTitle } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { formatChannelLabel } from "./channelMeta";
import { EmojiPickerPopover } from "./EmojiPickerPopover";
import {
  FormattedMessageBody,
  collectMentionNames,
  formattedMessageToCopyText,
  hasRichFormatting,
  readMentionNames,
} from "./FormattedMessageBody";

export interface MessageRowProps {
  message: CommsMessage;
  allMessages: readonly CommsMessage[];
  capabilities?: AdapterCapabilities;
  allowSends?: boolean;
  attachmentUrl: (attachmentId: string) => string;
  onReply?: (message: CommsMessage) => void;
  onToggleReaction?: (messageId: string, emoji: string, remove?: boolean) => Promise<void> | void;
  onEditMessage?: (messageId: string, newText: string) => Promise<void> | void;
  onDeleteMessage?: (messageId: string) => Promise<void> | void;
  onJumpToMessage?: (messageId: string) => void;
  highlighted?: boolean;
  mentionNames?: Readonly<Record<string, string>>;
  /** False when an edit is known but its earlier text is not. */
  hasEditHistory?: boolean;
}
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
}
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
export function fileSize(bytes?: number | null) {
  if (bytes == null) return "";
  if (bytes < 1024) return bytes + " B";
  return bytes < 1048576 ? (bytes / 1024).toFixed(1) + " KB" : (bytes / 1048576).toFixed(1) + " MB";
}
function Transcript({ text }: { text: string }) {
  return (
    <div className="rounded-lg bg-muted p-2 text-sm">
      <strong>Transcript</strong>
      <p className="whitespace-pre-wrap">{text}</p>
    </div>
  );
}
function Attachment({ att, url, channel }: { att: CommsAttachment; url: string; channel: string }) {
  const [seconds, setSeconds] = useState(0);
  const name = att.name || "Attachment";
  // The hub cannot fetch this file, so a link would lead nowhere.
  const missing = att.url === null;
  const download = missing ? (
    <span className="text-xs whitespace-nowrap text-muted-foreground">Only on {formatChannelLabel(channel)}</span>
  ) : (
    <Button
      nativeButton={false}
      render={<a href={url} download={name} />}
      size="icon"
      variant="ghost"
      aria-label={"Download " + name}
    >
      <Download />
    </Button>
  );
  if (!missing && att.mime?.startsWith("image/"))
    return (
      <Dialog>
        <DialogTrigger
          render={
            <Button
              className="h-auto min-h-8 max-w-full overflow-hidden p-0"
              variant="outline"
              aria-label={"Open " + name}
            />
          }
        >
          <img
            src={url}
            loading="lazy"
            alt={name}
            className="max-h-64 max-w-full rounded-lg object-cover"
          />
        </DialogTrigger>
        <DialogContent showCloseButton={false} className="sm:max-w-5xl">
          <DialogTitle className="truncate">{name}</DialogTitle>
          <img src={url} alt={name} className="mx-auto max-h-[70dvh] object-contain" />
          <div className="flex justify-end gap-2">
            {download}
            <DialogClose render={<Button variant="outline" />}>Close</DialogClose>
          </div>
        </DialogContent>
      </Dialog>
    );
  if (!missing && att.mime?.startsWith("audio/"))
    return (
      <div className="flex min-w-0 flex-col gap-2">
        <audio
          aria-label={name}
          className="w-full min-w-0"
          controls
          preload="metadata"
          src={url}
          onLoadedMetadata={(e) => setSeconds(Math.round(e.currentTarget.duration))}
        />
        {Number.isFinite(seconds) && seconds > 0 && (
          <Badge variant="outline" className="tabular-nums">
            {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
          </Badge>
        )}
        {att.transcript ? (
          <Transcript text={att.transcript} />
        ) : att.transcriptStatus === "pending" ? (
          "Transcribing…"
        ) : att.transcriptStatus === "unavailable" ? (
          "Transcript unavailable"
        ) : null}
      </div>
    );
  const file = (
    <div className="flex min-w-0 items-center gap-2 rounded-lg border border-border p-2">
      <Paperclip className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate" title={name}>
        {name}
      </span>
      <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">
        {fileSize(att.size)}
      </span>
      {download}
    </div>
  );
  if (!att.transcript) return file;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {file}
      <Transcript text={att.transcript} />
    </div>
  );
}

export function MessageRow({
  message: m,
  allMessages,
  capabilities: c,
  allowSends,
  attachmentUrl,
  onReply,
  onToggleReaction,
  onEditMessage,
  onDeleteMessage,
  onJumpToMessage,
  highlighted,
  mentionNames: threadMentionNames,
  hasEditHistory = true,
}: MessageRowProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const fallbackNames = useMemo(
    () => threadMentionNames ?? collectMentionNames(allMessages),
    [threadMentionNames, allMessages],
  );
  const mentionNames = useMemo(
    () => ({ ...fallbackNames, ...readMentionNames(m.extra) }),
    [fallbackNames, m.extra],
  );
  const hasAttachments = m.attachments.length > 0;
  const formatted = useMemo(
    () =>
      m.formatted ??
      formatMessage({
        text: m.text,
        channel: m.channel,
        extra: m.extra,
        mentionNames,
        hasAttachments,
      }),
    [m.formatted, m.text, m.channel, m.extra, mentionNames, hasAttachments],
  );
  useEffect(() => {
    if (copied) {
      const timer = setTimeout(() => setCopied(false), 1600);
      return () => clearTimeout(timer);
    }
  }, [copied]);
  async function run(action: () => void | Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  const canEdit = m.isFromMe && allowSends && c?.edit && onEditMessage;
  const canReact = allowSends && c?.react && onToggleReaction;
  const save = () => {
    if (canEdit && draft.trim() && draft !== m.text)
      void run(async () => {
        await canEdit(m.id, draft);
        setEditing(false);
      });
  };
  const groups = new Map<string, CommsMessage["reactions"][number][]>();
  for (const reaction of m.reactions) {
    const key = reaction.emoji || reaction.key;
    const group = groups.get(key);
    if (group) group.push(reaction);
    else groups.set(key, [reaction]);
  }
  const mine = (emoji: string) => groups.get(emoji)?.some((r) => r.senderId === "me") ?? false;
  const react = (emoji: string) => {
    if (canReact) void run(() => canReact(m.id, emoji, mine(emoji)));
  };
  const ref = m.replyTo;
  const target = ref?.id
    ? allMessages.find((item) => item.id === ref.id || item.externalId === ref.id)
    : undefined;
  const replyText = ref?.deleted || target?.deleted ? "" : target?.text || ref?.text || "";
  const replyPreview = useMemo(
    () =>
      replyText ? formatMessagePreview(replyText, m.channel, { maxLength: 140, mentionNames }) : "",
    [replyText, m.channel, mentionNames],
  );
  const date = new Date(m.ts);
  const layout = formatted.layout;
  const isEmail = layout === "email";
  const to = isEmail ? stringList(m.extra?.to) : [];
  const cc = isEmail ? stringList(m.extra?.cc) : [];
  const organization = layout === "room" ? nonEmptyString(m.extra?.organizationName) : undefined;
  const onBehalfOf = layout === "room" ? nonEmptyString(m.extra?.onBehalfOf) : undefined;
  const roomBadge = organization ?? onBehalfOf;
  const roomBadgeTitle = [organization, onBehalfOf && "On behalf of " + onBehalfOf]
    .filter(Boolean)
    .join(" · ");
  const sleekEmoji =
    !isEmail &&
    formatted.emojiOnly &&
    !hasAttachments &&
    !m.subject &&
    !ref &&
    m.edits.length === 0 &&
    !editing;
  const canToggleRaw =
    !!m.text.trim() &&
    (isEmail || m.text.trim() !== formatted.plainText.trim() || hasRichFormatting(formatted));
  const viewingRaw = showRaw && canToggleRaw;
  const copyText = viewingRaw ? m.text : formattedMessageToCopyText(formatted) || m.text;
  return (
    <article
      data-message-id={m.id}
      tabIndex={-1}
      className={cn(
        "group flex min-w-0 flex-col gap-1",
        isEmail ? "items-start" : m.isFromMe ? "items-end" : "items-start",
      )}
    >
      <div
        className={cn(
          "flex min-w-0 flex-col gap-2 border border-border text-sm break-words [overflow-wrap:anywhere]",
          isEmail
            ? cn(
                "w-full max-w-3xl rounded-xl bg-card px-4 py-3",
                m.isFromMe && "border-l-2 border-l-primary",
              )
            : cn(
                "w-fit max-w-[94%] rounded-2xl sm:max-w-[80%]",
                sleekEmoji ? "gap-1 px-2.5 py-1.5" : "px-3 py-2",
                editing && "w-full",
                m.isFromMe ? "rounded-br-sm bg-accent/60" : "rounded-bl-sm bg-card",
              ),
          highlighted && "ring-2 ring-primary",
        )}
      >
        <header className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <strong className="min-w-0 truncate text-foreground">
            {m.sender || (m.isFromMe ? "You" : "Unknown sender")}
          </strong>
          <time className="whitespace-nowrap tabular-nums" title={date.toLocaleString()}>
            {date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
          </time>
          {roomBadge && (
            <Badge
              variant="outline"
              className="max-w-[12rem] min-w-0 truncate font-normal text-muted-foreground"
              title={roomBadgeTitle}
            >
              {roomBadge}
            </Badge>
          )}
          {!m.deleted && m.edits.length > 0 && !hasEditHistory && <span>(edited)</span>}
          {!m.deleted && m.edits.length > 0 && hasEditHistory && (
            <Popover>
              <PopoverTrigger render={<Button variant="ghost" className="px-1 text-xs" />}>
                (edited)
              </PopoverTrigger>
              <PopoverContent className="max-h-72 overflow-auto">
                <PopoverTitle>Edit history</PopoverTitle>
                {m.edits.map((edit, i) => (
                  <div key={i} className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {edit.ts != null && (
                      <p className="text-xs text-muted-foreground tabular-nums">
                        {new Date(edit.ts).toLocaleString()}
                      </p>
                    )}
                    {edit.text}
                  </div>
                ))}
              </PopoverContent>
            </Popover>
          )}
        </header>
        {m.deleted ? (
          <i className="text-muted-foreground">Message deleted</i>
        ) : (
          <>
            {ref && (
              <Button
                variant="ghost"
                className="h-auto min-h-8 max-w-full min-w-0 flex-col items-start gap-0 border-l-2 border-primary/40 bg-muted text-xs"
                disabled={!target || !onJumpToMessage}
                onClick={() => target && onJumpToMessage?.(target.id)}
              >
                <strong className="max-w-full truncate">
                  {target?.sender || "Quoted message"}
                </strong>
                <span className="max-w-full truncate">
                  {ref.deleted || target?.deleted
                    ? "Message deleted"
                    : replyPreview || "Original unavailable"}
                </span>
              </Button>
            )}
            {isEmail && (m.subject || to.length > 0 || cc.length > 0) ? (
              <div className="flex min-w-0 flex-col gap-0.5 border-b border-border pb-2">
                {m.subject && (
                  <h3 dir="auto" className="text-sm font-semibold text-foreground">
                    {m.subject}
                  </h3>
                )}
                {to.length > 0 && (
                  <p className="line-clamp-1 text-xs text-muted-foreground" title={to.join(", ")}>
                    <span className="font-medium">To:</span> {to.join(", ")}
                  </p>
                )}
                {cc.length > 0 && (
                  <p className="line-clamp-1 text-xs text-muted-foreground" title={cc.join(", ")}>
                    <span className="font-medium">Cc:</span> {cc.join(", ")}
                  </p>
                )}
              </div>
            ) : (
              m.subject && <strong dir="auto">{m.subject}</strong>
            )}
            {editing && canEdit ? (
              <div className="flex min-w-0 flex-col gap-2">
                <Textarea
                  autoFocus
                  aria-label="Edit message"
                  value={draft}
                  disabled={busy}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setEditing(false);
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      save();
                    }
                  }}
                />
                <div className="flex flex-wrap justify-end gap-1">
                  <Button variant="ghost" disabled={busy} onClick={() => setEditing(false)}>
                    Cancel
                  </Button>
                  <Button disabled={busy || !draft.trim() || draft === m.text} onClick={save}>
                    Save
                  </Button>
                </div>
              </div>
            ) : viewingRaw ? (
              <pre
                aria-label="Raw message text"
                className="font-mono text-xs whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
              >
                {m.text}
              </pre>
            ) : (
              m.text && <FormattedMessageBody formatted={formatted} />
            )}
            {m.attachments.map((att) => (
              <Attachment key={att.id} att={att} url={attachmentUrl(att.id)} channel={m.channel} />
            ))}
          </>
        )}
      </div>
      {!m.deleted && (
        <>
          <div className="flex max-w-full flex-wrap items-center gap-1">
            {Array.from(groups, ([emoji, list]) => onToggleReaction ? (
              <Button
                key={emoji}
                size="sm"
                variant="outline"
                className={cn(
                  "min-h-8 rounded-full px-2.5 tabular-nums",
                  mine(emoji) && "border-primary/40 bg-accent text-accent-foreground",
                )}
                title={list.map((r) => r.sender).join(", ")}
                aria-pressed={mine(emoji)}
                disabled={!canReact || busy}
                onClick={() => react(emoji)}
              >
                {emoji} {list.length}
              </Button>
            ) : (
              <Badge key={emoji} variant="outline" className="tabular-nums">
                {emoji} {list.length}
              </Badge>
            ))}
            {canReact && (
              <EmojiPickerPopover
                onSelect={react}
                title="Add reaction"
                trigger={
                  <Button variant="ghost" size="icon" aria-label="Add reaction" disabled={busy}>
                    <Plus />
                  </Button>
                }
              />
            )}
            <div className="flex max-w-full flex-wrap gap-0.5 opacity-100 sm:[@media(hover:hover)]:opacity-0 sm:[@media(hover:hover)]:group-focus-within:opacity-100 sm:group-hover:opacity-100 [&_button]:min-h-8 [&_button]:min-w-8">
              {canReact && (
                <>
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={busy}
                    aria-label="Toggle thumbs up"
                    onClick={() => react("👍")}
                  >
                    👍
                  </Button>
                  <EmojiPickerPopover
                    onSelect={react}
                    title="React"
                    trigger={
                      <Button variant="ghost" size="icon" disabled={busy} aria-label="React">
                        <SmilePlus />
                      </Button>
                    }
                  />
                </>
              )}
              {onReply && (
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={!c?.reply || !allowSends}
                  aria-label="Reply"
                  title={!c?.reply || !allowSends ? "Replies disabled" : "Reply"}
                  onClick={() => onReply(m)}
                >
                  <Reply />
                </Button>
              )}
              {canToggleRaw && !editing && (
                <Button
                  variant="ghost"
                  className="px-2 text-xs"
                  aria-pressed={viewingRaw}
                  title={viewingRaw ? "Show formatted message" : "Show raw message text"}
                  onClick={() => setShowRaw((raw) => !raw)}
                >
                  {viewingRaw ? "Formatted" : "Raw"}
                </Button>
              )}
              {m.text && (
                <Button
                  variant="ghost"
                  disabled={busy}
                  aria-label={viewingRaw ? "Copy raw text" : "Copy text"}
                  title="Copy"
                  className="px-2"
                  onClick={() =>
                    run(async () => {
                      await navigator.clipboard.writeText(copyText);
                      setCopied(true);
                    })
                  }
                >
                  {copied ? "Copied" : <Copy />}
                </Button>
              )}
              {canEdit && !editing && (
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={busy}
                  aria-label="Edit"
                  title="Edit"
                  onClick={() => {
                    setDraft(m.text);
                    setEditing(true);
                  }}
                >
                  <Pencil />
                </Button>
              )}
              {m.isFromMe && c?.delete && allowSends && onDeleteMessage && (
                <Popover open={confirm} onOpenChange={setConfirm}>
                  <PopoverTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon"
                        disabled={busy}
                        aria-label="Delete"
                        title="Delete"
                      >
                        <Trash2 />
                      </Button>
                    }
                  />
                  <PopoverContent>
                    <PopoverTitle>Delete message?</PopoverTitle>
                    <div className="flex justify-end gap-2">
                      <Button variant="ghost" onClick={() => setConfirm(false)}>
                        Cancel
                      </Button>
                      <Button
                        variant="destructive"
                        disabled={busy}
                        onClick={() =>
                          run(async () => {
                            await onDeleteMessage(m.id);
                            setConfirm(false);
                          })
                        }
                      >
                        Delete
                      </Button>
                    </div>
                  </PopoverContent>
                </Popover>
              )}
            </div>
          </div>
          {error && (
            <p role="alert" className="max-w-full text-xs [overflow-wrap:anywhere]">
              {error}
            </p>
          )}
        </>
      )}
    </article>
  );
}
