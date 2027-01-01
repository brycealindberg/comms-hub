import { useEffect, useState } from "react";
import type {
  CommsMessage,
  GateApprovals,
  PrepareMessageResponse,
  PrepareMessageRequest,
} from "@comms-hub/contracts";
import { matchesRecipient } from "./newChat";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";

// The wire response identifies the draft by hash. Keep the submitted fields alongside it.
type Preview = PrepareMessageResponse &
  Partial<
    Pick<
      PrepareMessageRequest,
      "text" | "subject" | "cc" | "replyMode" | "attachmentIds" | "replyToId"
    >
  > & {
    audioUrl?: string;
    attachmentNames?: string[];
    firstMessageAddress?: string;
    targetTitle?: string;
    targetId?: string;
    participants?: readonly string[];
    newerMessages?: readonly CommsMessage[];
  };
interface Props {
  prepared: Preview | null;
  sending: boolean;
  sendDisabled?: boolean;
  error: Error | null;
  attachmentUrl: (attachmentId: string) => string;
  onCancel: () => void;
  onConfirmSend: (opts: {
    confirmations: GateApprovals;
    overrideStyleReason?: string;
  }) => Promise<void>;
}
const checks = {
  moneyOk: "I verified the money/commitment figures",
  raceOk: "I saw the newer message(s) in this thread",
  devOk: "I confirmed sending to this dev/internal target",
  resendOk: "I intend to resend this duplicate message",
};
const prompts = {
  vipYes: "VIP contact",
  quietHoursYes: "Quiet hours",
  typedYes: "Policy approval",
};
type Key = keyof typeof checks | keyof typeof prompts | "overrideReason" | "newChatTo";

async function verify(text: string, hash: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return (
    Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("") === hash
  );
}
export function PolicyGateDialog(props: Props) {
  const p = props.prepared;
  return p ? (
    <Review
      key={JSON.stringify([p.draftId, p.textHash, p.text, p.expiresAt, p.firstMessageAddress])}
      {...props}
      prepared={p}
    />
  ) : null;
}
function Review({
  prepared: p,
  sending,
  sendDisabled,
  error,
  attachmentUrl,
  onCancel,
  onConfirmSend,
}: Props & { prepared: Preview }) {
  const [now, setNow] = useState(Date.now);
  const [verified, setVerified] = useState<boolean | null>(null);
  const [answers, setAnswers] = useState<Partial<Record<Key, boolean | string>>>({});
  const [failure, setFailure] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const busy = sending || submitting;
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    let active = true;
    if (typeof p.text !== "string") {
      setVerified(false);
      return;
    }
    void verify(p.text, p.textHash)
      .catch(() => false)
      .then((ok) => {
        if (active) setVerified(ok);
      });
    return () => {
      active = false;
    };
  }, [p.text, p.textHash]);
  const { findings, requiredConfirmations } = p.verdict;
  const required = new Set(requiredConfirmations);
  if (p.firstMessageAddress) required.add("newChatTo");
  // Current servers share one typedYes field. Require a separate acknowledgement for each hold.
  const holds: Key[] = [];
  if (findings.some((f) => f.code === "vip_hold")) holds.push("vipYes");
  if (findings.some((f) => f.code === "quiet_hours")) holds.push("quietHoursYes");
  const fields = [
    ...new Set<Key>(
      [...required].flatMap((key) => (key === "typedYes" && holds.length ? holds : [key])),
    ),
  ];
  const audio =
    p.audioUrl ?? (p.audioAttachmentId ? attachmentUrl(p.audioAttachmentId) : undefined);
  const unknown = fields.some(
    (key) => key === "newChatTo" ? !p.firstMessageAddress :
      !Object.hasOwn(checks, key) && !Object.hasOwn(prompts, key) && key !== "overrideReason",
  );
  const blocked =
    sendDisabled ||
    p.verdict.hardBlocked !== false ||
    (!p.verdict.allow && !requiredConfirmations.length) ||
    unknown ||
    verified === false ||
    findings.some((f) => f.severity === "hard_block" || f.severity === "error") ||
    (p.kind === "voice" && (!audio || !p.audioSha256));
  const seconds = Math.ceil((p.expiresAt - now) / 1000);
  const expired = !Number.isFinite(seconds) || seconds <= 0;
  const complete = fields.every((key) =>
    key === "newChatTo" ? matchesRecipient(p.firstMessageAddress, answers[key]) :
    key === "overrideReason"
      ? String(answers[key] ?? "").trim().length > 0
      : Object.hasOwn(prompts, key)
        ? answers[key] === "YES"
        : answers[key] === true,
  );
  const disabled = busy || blocked || !verified || expired || !complete;
  async function send() {
    if (disabled || !(p.expiresAt > Date.now())) return;
    setSubmitting(true);
    setFailure("");
    const confirmations: GateApprovals = Object.fromEntries(
      [...required].map((key) => [key, key === "typedYes" ? "YES" : answers[key]]),
    );
    try {
      await onConfirmSend({
        confirmations,
        ...(confirmations.overrideReason
          ? { overrideStyleReason: confirmations.overrideReason }
          : {}),
      });
    } catch (e) {
      setFailure(String(e));
    } finally {
      setSubmitting(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="max-h-[90dvh] gap-3 overflow-y-auto [overflow-wrap:anywhere] [&>*]:min-w-0"
      >
        <DialogTitle>Review message</DialogTitle>
        <DialogDescription>
          To <strong className="text-foreground">{p.targetTitle || p.threadId}</strong> via {p.channel}
          {p.targetId && p.targetId !== p.targetTitle && <span className="block">{p.targetId}</span>}
          {!!p.participants?.length && <span className="block">Participants · {p.participants.join(", ")}</span>}
        </DialogDescription>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Badge
            variant={
              blocked || expired ? "danger" : fields.length || !verified ? "warning" : "success"
            }
          >
            {blocked
              ? "Hard blocked"
              : expired
                ? "Expired"
                : !verified
                  ? "Verifying…"
                  : fields.length
                    ? "Confirmation required"
                    : "Ready to send"}
          </Badge>
          <span className="text-sm tabular-nums">
            {expired
              ? "Expired"
              : Math.floor(seconds / 60) +
                ":" +
                String(seconds % 60).padStart(2, "0") +
                " remaining"}
          </span>
        </div>
        <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted p-3 text-sm">
          {p.subject && <strong>Subject · {p.subject}</strong>}
          {!!p.cc?.length && <p>CC · {p.cc.join(", ")}</p>}
          {p.replyMode && (
            <p>
              {p.replyMode === "reply_all"
                ? "Reply all"
                : p.replyMode === "forward_draft"
                  ? "Forward draft"
                  : "Reply"}
            </p>
          )}
          {p.replyToId && <p>Replying to message {p.replyToId}</p>}
          <p dir="auto" className="whitespace-pre-wrap">
            {p.text}
          </p>
          {!!p.attachmentIds?.length && (
            <span className="tabular-nums">
              Attachments · {p.attachmentIds.length} {p.attachmentNames?.join(", ")}
            </span>
          )}
          {p.kind === "voice" && <audio controls className="w-full min-w-0" src={audio} />}
        </div>
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer py-2">Technical details</summary>
          <div className="flex flex-col gap-1 font-mono">
            <code>Draft · {p.draftId}</code>
            <code>SHA-256 · {p.textHash}</code>
            {p.audioSha256 && <code>Audio SHA-256 · {p.audioSha256}</code>}
          </div>
        </details>
        {!!p.newerMessages?.length && (
          <Alert variant="warning">
            <AlertTitle>New since you started drafting</AlertTitle>
            <AlertDescription>
              {p.newerMessages.map(m => (
                <p key={m.id} className="whitespace-pre-wrap">
                  <strong>{m.sender}</strong> · {m.deleted ? "Message deleted" : m.text || "Attachment"}
                </p>
              ))}
            </AlertDescription>
          </Alert>
        )}
        {blocked && (
          <Alert variant="destructive">
            <AlertDescription>
              {verified === false
                ? "The preview could not be verified against the draft hash."
                : "Policy or draft verification prevents sending."}{" "}
              Close this review and prepare a new draft.
            </AlertDescription>
          </Alert>
        )}
        {findings.map((f, i) => (
          <Alert
            key={i}
            variant={
              f.severity === "advisory"
                ? "default"
                : f.severity === "confirm_required"
                  ? "warning"
                  : "destructive"
            }
          >
            <AlertTitle>{f.stage.replaceAll("_", " ")}</AlertTitle>
            <AlertDescription>{f.message}</AlertDescription>
          </Alert>
        ))}
        {fields.map((key) => {
          const answer = (value: boolean | string) =>
            setAnswers((old) => ({ ...old, [key]: value }));
          if (Object.hasOwn(checks, key))
            return (
              <label key={key} className="flex min-h-8 items-center gap-2 text-sm">
                <Checkbox
                  checked={answers[key] === true}
                  disabled={busy || blocked || expired}
                  onCheckedChange={answer}
                />
                {checks[key as keyof typeof checks]}
              </label>
            );
          if (key === "newChatTo" && p.firstMessageAddress) return (
            <label key={key} className="flex flex-col gap-1 text-sm">
              Confirm the first message by entering <strong dir="ltr">{p.firstMessageAddress}</strong>
              <Input disabled={busy || blocked || expired} dir="ltr" spellCheck={false} autoCapitalize="none"
                autoComplete="off" value={String(answers[key] ?? "")} onChange={e => answer(e.target.value)} />
            </label>
          );
          if (key !== "overrideReason" && !Object.hasOwn(prompts, key)) return null;
          return (
            <label key={key} className="flex flex-col gap-1 text-sm">
              {key === "overrideReason"
                ? "Reason for overriding the style check"
                : prompts[key as keyof typeof prompts] + " · Type YES to confirm"}
              <Input
                disabled={busy || blocked || expired}
                autoComplete="off"
                value={String(answers[key] ?? "")}
                onChange={(e) => answer(e.target.value)}
              />
            </label>
          );
        })}
        {(error || failure) && (
          <Alert variant="destructive">
            <AlertDescription>{error?.message || failure}</AlertDescription>
          </Alert>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button disabled={disabled} onClick={send}>
            {busy ? "Sending…" : "Send"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
