import { lintDraft, type VoiceProfile } from "@comms-hub/style";
import { createHash, timingSafeEqual } from "node:crypto";
import type {
  CommsMessage,
  CommsThread,
  GateApprovals,
  GateFinding,
  GateMode,
  GateVerdict,
  RequiredConfirmation,
} from "@comms-hub/contracts";
import type {
  ChannelConfig,
  CommsHubConfig,
  DeveloperEntryConfig,
  DncEntryConfig,
} from "../config.ts";
import { normalizeHandleForMatch, outgrownMessage, type SqliteStore } from "../store/sqliteStore.ts";
import { computeDupKey, normalizeForMatching } from "./dupKey.ts";

export { computeDupKey, normalizeForMatching };

const DAY_MS = 86_400_000;

const LT = "<";
const GT = ">";
const CLOSE = `${LT}/`;

const TOOL_MARKERS: readonly string[] = [
  `${CLOSE}invoke${GT}`,
  `${CLOSE}parameter${GT}`,
  `${CLOSE}function_calls${GT}`,
  `${LT}function_calls${GT}`,
  `${LT}invoke${GT}`,
  `${LT}invoke name=`,
  `${LT}parameter${GT}`,
  `${LT}parameter name=`,
  "antml:",
];

export const INVISIBLE_UNICODE_RE = /[\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/;

export const MONEY_RE =
  /(?:\$\s*[\d,]|\b\d+\s*(?:usd|dollars|bucks|grand|k)\b|\b(?:invoice|invoiced|retainer|charge|charged|quote|quoted|price|priced|pricing|refund|deposit|fee|discount|owe|owes|owed|free of charge|no charge|paid in full|per month|\/month|payment|payments|upfront|up front|wire|venmo|zelle|paypal|cashapp|subscription)\b)/gi;

const CHANNEL_CHAR_BUDGETS: Readonly<Record<string, number>> = {
  gmail: 20_000,
  instantly: 20_000,
  whatsapp: 4_000,
  imessage: 4_000,
  slack: 4_000,
  upwork: 4_000,
  instagram: 4_000,
  linkedin: 4_000,
  calls: 4_000,
};

export function computeTextHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function unescapeHtmlEntities(input: string): string {
  return input
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    })
    .replace(/&amp;/gi, "&");
}

function foldForWordMatch(text: string): string {
  return normalizeForMatching(text)
    .normalize("NFKD")
    .replace(/\p{Mn}/gu, "")
    .toLowerCase();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function hasWholeWord(term: string, text: string): boolean {
  const cleanTerm = foldForWordMatch(term).trim();
  if (!cleanTerm) return false;
  const re = new RegExp(`(?<!\\w)${escapeRegExp(cleanTerm)}(?!\\w)`, "i");
  return re.test(foldForWordMatch(text));
}

function currentHourInTimezone(nowMs: number, timezone: string): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(new Date(nowMs));
  const hourPart = parts.find((p) => p.type === "hour")?.value;
  if (!hourPart) {
    throw new Error(`Unable to resolve hour for timezone ${timezone}`);
  }
  const hour = Number.parseInt(hourPart, 10);
  return hour === 24 ? 0 : hour;
}

function isWithinQuietHours(hour: number, startHour: number, endHour: number): boolean {
  if (startHour === endHour) return false;
  if (startHour < endHour) {
    return hour >= startHour && hour < endHour;
  }
  return hour >= startHour || hour < endHour;
}

function isTypedYesValid(typedYes: string | undefined, threadTitle: string): boolean {
  const clean = (typedYes ?? "").trim().toLowerCase();
  if (!clean) return false;
  if (clean === "yes" || clean === "confirm" || clean.startsWith("yes ")) return true;
  const titleFold = foldForWordMatch(threadTitle).trim();
  if (titleFold && clean.includes(titleFold)) return true;
  return false;
}

export interface PolicyEvaluationInput {
  readonly draftId?: string | null;
  readonly thread: CommsThread;
  readonly text: string;
  readonly subject?: string | null;
  readonly attachmentIds?: readonly string[];
  readonly attachmentTexts?: readonly string[];
  readonly sinceMessageId?: string | null;
  readonly sinceHeadSeq?: number | null;
  /** Set when the draft was prepared as the first message to this address. */
  readonly newChatTo?: string;
  /** The one address this message goes to. A `Reply-To` address need not be in the conversation. */
  readonly recipient?: string;
  readonly approvals?: GateApprovals;
  readonly profile?: VoiceProfile;
  readonly overrideStyleReason?: string;
  readonly phase: "prepare" | "send";
  readonly source?: string | null;
  readonly nowMs?: number;
}

/** Empty when the message goes to everyone in the conversation. */
function recipientHandle({ recipient, thread }: PolicyEvaluationInput): string {
  return recipient === undefined ? "" : normalizeHandleForMatch(recipient, thread.channel);
}

export type ExtraPolicyCheck = (
  input: PolicyEvaluationInput,
  findings: GateFinding[],
) => void;

export interface PolicyGateOptions {
  readonly config: CommsHubConfig;
  readonly store: SqliteStore;
  readonly extraChecks?: readonly ExtraPolicyCheck[];
  readonly nowFn?: () => number;
}

export class PolicyGate {
  private readonly config: CommsHubConfig;
  private readonly store: SqliteStore;
  private readonly extraChecks: readonly ExtraPolicyCheck[];
  private readonly nowFn: () => number;

  constructor(opts: PolicyGateOptions) {
    this.config = opts.config;
    this.store = opts.store;
    this.extraChecks = opts.extraChecks ?? [];
    this.nowFn = opts.nowFn ?? (() => Date.now());
  }

  evaluate(input: PolicyEvaluationInput): GateVerdict {
    const nowMs = input.nowMs ?? this.nowFn();
    const mode: GateMode =
      this.config.policy.mode === "report" || this.config.policy.mode === "enforce"
        ? this.config.policy.mode
        : "enforce";
    const approvals: GateApprovals = input.approvals ?? {};
    const findings: GateFinding[] = [];
    const textHash = computeTextHash(input.text);

    const steps: readonly [string, () => void][] = [
      ["markup_and_secrets", () => this.checkMarkupAndSecrets(input, findings)],
      ["kill_switch", () => this.checkKillSwitch(input, findings)],
      ["dnc_and_holds", () => this.checkDncAndHolds(input, approvals, findings, nowMs)],
      ["first_message", () => this.checkFirstMessage(input, approvals, findings, nowMs)],
      ["race_guard", () => this.checkRaceGuard(input, approvals, findings)],
      ["dev_guard", () => this.checkDevGuard(input, approvals, findings)],
      ["draft_style", () => this.checkDraftStyle(input, approvals, findings)],
      ["money_lock", () => this.checkMoneyLock(input, approvals, findings)],
      ["duplicate_send", () => this.checkDuplicateSend(input, approvals, findings, nowMs)],
      ...this.extraChecks.map(
        (fn, idx): [string, () => void] => [`extra_${idx}`, () => fn(input, findings)],
      ),
    ];

    for (const [name, fn] of steps) {
      try {
        fn();
      } catch (err) {
        findings.push({
          stage: "gate_error",
          severity: "error",
          code: "gate_check_error",
          message: `Policy check ${name} failed closed: ${err instanceof Error ? err.message : String(err)}`,
          details: { check: name },
        });
      }
    }

    const buildVerdict = (): GateVerdict => {
      const hasError = findings.some((f) => f.severity === "error");
      const hardBlocked = hasError || findings.some((f) => f.severity === "hard_block");
      const requiredConfirmations: RequiredConfirmation[] = [];
      for (const f of findings) {
        if (
          f.severity === "confirm_required" &&
          f.confirmation &&
          !requiredConfirmations.includes(f.confirmation)
        ) {
          requiredConfirmations.push(f.confirmation);
        }
      }
      const wouldAllow = !hardBlocked && requiredConfirmations.length === 0;
      const unapprovedFirst = findings.some((f) => f.stage === "first_message" && f.severity === "confirm_required");
      const allow = hasError || hardBlocked || unapprovedFirst ? false : mode === "report" ? true : wouldAllow;
      return {
        mode,
        allow,
        wouldAllow,
        hardBlocked,
        requiredConfirmations,
        findings,
      };
    };

    const verdict = buildVerdict();

    try {
      this.store.recordGateAudit({
        draftId: input.draftId ?? null,
        threadId: input.thread.id,
        channel: input.thread.channel,
        phase: input.phase,
        mode: verdict.mode,
        allow: verdict.allow,
        wouldAllow: verdict.wouldAllow,
        hardBlocked: verdict.hardBlocked,
        textHash,
        verdict,
        source: input.source ?? null,
        createdAt: nowMs,
      });
    } catch (err) {
      findings.push({
        stage: "gate_error",
        severity: "error",
        code: "gate_audit_failed",
        message: `Failed to persist gate audit log: ${err instanceof Error ? err.message : String(err)}`,
      });
      return buildVerdict();
    }

    return verdict;
  }

  /** Why nothing may be sent to this chat at all, for telling people before they write a draft. */
  blockedReason(thread: CommsThread, newChat: boolean): string | null {
    const input: PolicyEvaluationInput = { thread, text: "", phase: "prepare" };
    const findings: GateFinding[] = [];
    const nowMs = this.nowFn();
    try {
      this.checkKillSwitch(input, findings);
      this.checkDncAndHolds(input, {}, findings, nowMs);
      if (newChat) this.checkFirstMessageLimit(thread, findings, nowMs);
    } catch {
      return "The policy check failed, so nothing can be sent here";
    }
    return findings.find((f) => f.severity === "hard_block")?.message ?? null;
  }

  private checkFirstMessageLimit(thread: CommsThread, findings: GateFinding[], nowMs: number): void {
    const limit = this.config.policy.firstMessagesPerDay;
    const sent = this.store.countFirstMessages(thread.channel, thread.accountId, nowMs - DAY_MS);
    if (sent < limit) return;
    findings.push({
      stage: "first_message",
      severity: "hard_block",
      code: "first_message_limit",
      message: `This account already started ${sent} new chats in 24 hours (limit ${limit})`,
      details: { sent, limit },
    });
  }

  private checkFirstMessage(
    input: PolicyEvaluationInput,
    approvals: GateApprovals,
    findings: GateFinding[],
    nowMs: number,
  ): void {
    const { thread } = input;
    const openedFor = this.store.outgrownFirstChat(thread.id);
    if (openedFor) {
      findings.push({
        stage: "first_message",
        severity: "hard_block",
        code: "first_chat_outgrown",
        message: outgrownMessage(openedFor),
        details: { address: openedFor, channel: thread.channel, accountId: thread.accountId },
      });
      return;
    }
    const opening = this.store.newChatAddress(thread.id);
    const address = input.newChatTo ?? opening;
    if (!address) return;

    const details = { address, channel: thread.channel, accountId: thread.accountId };
    findings.push(approvals.newChatTo?.trim() === address ? {
      stage: "first_message",
      severity: "advisory",
      code: "first_message_confirmed",
      message: `First message to ${address} confirmed`,
      details,
    } : {
      stage: "first_message",
      severity: "confirm_required",
      code: "first_message",
      confirmation: "newChatTo",
      message: `This is the first message to ${address}; set confirmations.newChatTo to that exact address`,
      details,
    });

    const prior = this.store.findStartedSend(thread.id, input.draftId ?? null);
    if (prior) {
      const priorDetails = { priorDraftId: prior.draftId, priorState: prior.state };
      findings.push(approvals.resendOk ? {
        stage: "first_message",
        severity: "advisory",
        code: "first_message_pending_waived",
        message: `An earlier message to ${address} is ${prior.state} (waived via resendOk)`,
        details: priorDetails,
      } : {
        stage: "first_message",
        severity: "confirm_required",
        code: "first_message_pending",
        confirmation: "resendOk",
        message: `An earlier message to ${address} may have gone out (${prior.state}); set resendOk to send another`,
        details: priorDetails,
      });
    }

    if (!opening) {
      findings.push(approvals.raceOk ? {
        stage: "first_message",
        severity: "advisory",
        code: "chat_started_waived",
        message: "The chat has started since this first message was written (waived via raceOk)",
      } : {
        stage: "first_message",
        severity: "confirm_required",
        code: "chat_started",
        confirmation: "raceOk",
        message: "The chat has started since this first message was written; read it, then set raceOk",
      });
      // The daily limit is on chats this account opens. Here the other person wrote first, or the draft that opened it counted.
      return;
    }

    this.checkFirstMessageLimit(thread, findings, nowMs);
  }

  private checkMarkupAndSecrets(input: PolicyEvaluationInput, findings: GateFinding[]): void {
    const corpus: string[] = [input.text];
    if (input.subject) corpus.push(input.subject);
    if (input.attachmentTexts) corpus.push(...input.attachmentTexts);

    for (const raw of corpus) {
      if (INVISIBLE_UNICODE_RE.test(raw)) {
        findings.push({
          stage: "markup_and_secrets",
          severity: "hard_block",
          code: "invisible_unicode",
          message: "Outgoing text contains invisible or bidirectional control Unicode characters",
        });
        break;
      }
    }

    for (const raw of corpus) {
      const candidates = [raw, unescapeHtmlEntities(raw)];
      let foundMarkup = false;
      for (const text of candidates) {
        const lower = text.toLowerCase();
        for (const marker of TOOL_MARKERS) {
          if (lower.includes(marker.toLowerCase())) {
            findings.push({
              stage: "markup_and_secrets",
              severity: "hard_block",
              code: "tool_markup",
              message: "Tool-call markup detected in outgoing text",
              details: { marker },
            });
            foundMarkup = true;
            break;
          }
        }
        if (foundMarkup) break;
      }
      if (foundMarkup) break;
    }

    for (const raw of corpus) {
      if (raw.includes("-----BEGIN") && raw.includes("PRIVATE KEY-----")) {
        findings.push({
          stage: "markup_and_secrets",
          severity: "hard_block",
          code: "private_key_block",
          message: "Private key material detected in outgoing text",
        });
        break;
      }
    }
  }

  private checkKillSwitch(input: PolicyEvaluationInput, findings: GateFinding[]): void {
    const chCfg: ChannelConfig | undefined = this.config.channels[input.thread.channel];
    if (!chCfg || !chCfg.allowSends) {
      findings.push({
        stage: "kill_switch",
        severity: "hard_block",
        code: "channel_sends_disabled",
        message: `Outbound sends are disabled for channel "${input.thread.channel}"`,
        details: { channel: input.thread.channel },
      });
      return;
    }
    if (input.thread.isGroup && !chCfg.allowGroupSends) {
      findings.push({
        stage: "kill_switch",
        severity: "hard_block",
        code: "group_sends_disabled",
        message: `Group sends are disabled for channel "${input.thread.channel}"`,
        details: { channel: input.thread.channel },
      });
    }
  }

  /** The first do-not-contact rule that matches this conversation. */
  private findDoNotContact(
    thread: Pick<CommsThread, "channel" | "externalId" | "participantHandles" | "title" | "isGroup">,
  ): GateFinding | null {
    const contact = this.store.findContactsForThread(thread).find((c) => c.doNotContact);
    if (contact) {
      return {
        stage: "dnc_and_holds",
        severity: thread.isGroup ? "advisory" : "hard_block",
        code: thread.isGroup ? "dnc_group_logged" : "dnc_blocked",
        message: `${contact.displayName} is on the do-not-contact list${thread.isGroup ? " (group send logged only)" : ""}`,
        details: { contactId: contact.id },
      };
    }
    const threadHandles = new Set<string>(
      [thread.externalId, ...thread.participantHandles]
        .map((h) => normalizeHandleForMatch(h, thread.channel))
        .filter(Boolean),
    );
    for (const rawEntry of this.config.policy.doNotContact) {
      const entry: DncEntryConfig =
        typeof rawEntry === "string"
          ? { name: rawEntry, handles: [rawEntry], mode: "block" }
          : rawEntry;
      const terms = [entry.name, ...(entry.aliases ?? [])].filter(Boolean);
      const nameMatch = terms.some((term) => hasWholeWord(term, thread.title));
      const handleMatch = (entry.handles ?? []).some((h) => {
        const norm = normalizeHandleForMatch(h, thread.channel);
        return Boolean(norm && threadHandles.has(norm));
      });
      if (!nameMatch && !handleMatch) continue;

      const isLogged = thread.isGroup || entry.mode === "log";
      return {
        stage: "dnc_and_holds",
        severity: isLogged ? "advisory" : "hard_block",
        code: isLogged ? "dnc_logged" : "dnc_blocked",
        message: `${entry.name} is on the do-not-contact list${entry.reason ? ` (${entry.reason})` : ""}`,
      };
    }
    return null;
  }

  private checkDncAndHolds(
    input: PolicyEvaluationInput,
    approvals: GateApprovals,
    findings: GateFinding[],
    nowMs: number,
  ): void {
    const { thread } = input;
    const recipient = recipientHandle(input);
    // A message to one person is not a group message for them, whatever the conversation is.
    const person = recipient === "" ? null
      : { channel: thread.channel, externalId: recipient, participantHandles: [], title: "", isGroup: false };
    const recipientHit = person && this.findDoNotContact(person);
    if (recipientHit) findings.push(recipientHit);
    // WARNING: Only a block makes the other check unnecessary. A note must never stand in for a block.
    const threadHit = recipientHit?.severity === "hard_block" ? null : this.findDoNotContact(thread);
    // The same person can have a note for one address and a block for another, with the same words.
    const isSameHit = threadHit?.severity === recipientHit?.severity && threadHit?.message === recipientHit?.message;
    if (threadHit && !isSameHit) findings.push(threadHit);

    const contacts = [...person ? this.store.findContactsForThread(person) : [], ...this.store.findContactsForThread(thread)];
    const vipContact = contacts.find((c) => c.vipHold);
    if (vipContact) {
      if (isTypedYesValid(approvals.typedYes, input.thread.title)) {
        findings.push({
          stage: "dnc_and_holds",
          severity: "advisory",
          code: "vip_hold_waived",
          message: `VIP hold confirmed for ${vipContact.displayName}`,
        });
      } else {
        findings.push({
          stage: "dnc_and_holds",
          severity: "confirm_required",
          code: "vip_hold",
          confirmation: "typedYes",
          message: `${vipContact.displayName} has a VIP hold; set confirmations.typedYes to "YES" to confirm`,
          details: { contactId: vipContact.id },
        });
      }
    }

    const qh = this.config.policy.quietHours;
    if (qh.enabled) {
      const hour = currentHourInTimezone(nowMs, qh.timezone);
      if (isWithinQuietHours(hour, qh.startHour, qh.endHour)) {
        if (isTypedYesValid(approvals.typedYes, input.thread.title)) {
          findings.push({
            stage: "dnc_and_holds",
            severity: "advisory",
            code: "quiet_hours_waived",
            message: `Quiet hours (${qh.startHour}:00-${qh.endHour}:00 ${qh.timezone}) confirmed`,
          });
        } else {
          findings.push({
            stage: "dnc_and_holds",
            severity: "confirm_required",
            code: "quiet_hours",
            confirmation: "typedYes",
            message: `Quiet hours active (${qh.startHour}:00-${qh.endHour}:00 ${qh.timezone}); set confirmations.typedYes to confirm`,
            details: { hour, timezone: qh.timezone },
          });
        }
      }
    }
  }

  private checkRaceGuard(
    input: PolicyEvaluationInput,
    approvals: GateApprovals,
    findings: GateFinding[],
  ): void {
    if (!input.sinceMessageId) return;
    const arrivedAfter =
      input.sinceHeadSeq !== undefined && input.sinceHeadSeq !== null
        ? this.store.getLatestMessageAfterSeq(input.thread.id, input.sinceHeadSeq)
        : null;
    const latest: CommsMessage | null = arrivedAfter ?? this.store.getLatestMessage(input.thread.id);
    if (!latest) return;
    if (!arrivedAfter && (latest.id === input.sinceMessageId || latest.externalId === input.sinceMessageId)) {
      return;
    }
    if (approvals.raceOk) {
      findings.push({
        stage: "race_guard",
        severity: "advisory",
        code: "race_guard_waived",
        message: `Newer message ${latest.id} arrived since ${input.sinceMessageId} (waived via raceOk)`,
        details: { sinceMessageId: input.sinceMessageId, latestMessageId: latest.id },
      });
    } else {
      findings.push({
        stage: "race_guard",
        severity: "confirm_required",
        code: "thread_head_advanced",
        confirmation: "raceOk",
        message: `Thread head advanced to ${latest.id} since read marker ${input.sinceMessageId}`,
        details: {
          sinceMessageId: input.sinceMessageId,
          latestMessageId: latest.id,
          latestSender: latest.sender,
        },
      });
    }
  }

  private checkDevGuard(
    input: PolicyEvaluationInput,
    approvals: GateApprovals,
    findings: GateFinding[],
  ): void {
    const corpus = [input.text, input.subject ?? "", ...(input.attachmentTexts ?? [])].join("\n");
    const threadHandles = new Set<string>(
      [input.thread.externalId, ...input.thread.participantHandles, recipientHandle(input)]
        .map((h) => normalizeHandleForMatch(h, input.thread.channel))
        .filter(Boolean),
    );
    const hits = new Set<string>();

    for (const term of this.config.policy.neverTellTerms) {
      if (hasWholeWord(term, corpus)) {
        hits.add(term);
      }
    }

    for (const rawDev of this.config.policy.developers) {
      const dev: DeveloperEntryConfig =
        typeof rawDev === "string" ? { name: rawDev } : rawDev;
      const devHandles = (dev.handles ?? [])
        .map((h) => normalizeHandleForMatch(h, input.thread.channel))
        .filter(Boolean);
      const isRecipient = devHandles.some((h) => threadHandles.has(h));

      if (!isRecipient) {
        for (const name of [dev.name, ...(dev.aliases ?? [])]) {
          if (hasWholeWord(name, corpus)) {
            hits.add(name);
          }
        }
      } else {
        for (const term of dev.neverTellTerms ?? []) {
          if (hasWholeWord(term, corpus)) {
            hits.add(term);
          }
        }
      }
    }

    if (hits.size === 0) return;
    const matched = [...hits].sort();
    if (approvals.devOk) {
      findings.push({
        stage: "dev_guard",
        severity: "advisory",
        code: "dev_guard_waived",
        message: `Developer/never-tell guard waived (${matched.join(", ")})`,
        details: { matched },
      });
    } else {
      findings.push({
        stage: "dev_guard",
        severity: "confirm_required",
        code: "dev_guard_hit",
        confirmation: "devOk",
        message: `Outgoing text references restricted developer or never-tell term(s): ${matched.join(", ")}`,
        details: { matched },
      });
    }
  }

  private checkDraftStyle(
    input: PolicyEvaluationInput,
    approvals: GateApprovals,
    findings: GateFinding[],
  ): void {
    const trimmed = input.text.trim();
    const hasAttachments = (input.attachmentIds?.length ?? 0) > 0;
    if (!trimmed && !hasAttachments) {
      findings.push({
        stage: "draft_style",
        severity: "hard_block",
        code: "empty_message",
        message: "Outgoing message text cannot be empty without attachments",
      });
      return;
    }

    const reason = input.overrideStyleReason?.trim();
    if (input.profile) {
      for (const style of lintDraft(input.text, input.profile)) {
        const needsOverride = style.severity === "block" && !reason;
        findings.push({
          stage: "draft_style",
          severity: needsOverride ? "confirm_required" : "advisory",
          code: style.code,
          message: style.message,
          confirmation: needsOverride ? "overrideReason" : undefined,
          details: { profileId: input.profile.id, style },
        });
      }
    }
    if (reason) {
      findings.push({
        stage: "draft_style", severity: "advisory", code: "style_override",
        message: "Style override supplied", details: { overrideStyleReason: reason },
      });
    }

    const words = trimmed ? trimmed.split(/\s+/).filter(Boolean).length : 0;
    const maxWords = this.config.policy.maxWords;
    const maxChars =
      this.config.policy.maxChars ?? CHANNEL_CHAR_BUDGETS[input.thread.channel] ?? 4_000;

    const issues: string[] = [];
    if (words > maxWords) {
      issues.push(`${words} words exceeds limit of ${maxWords}`);
    }
    if (input.text.length > maxChars) {
      issues.push(`${input.text.length} characters exceeds limit of ${maxChars}`);
    }
    if (issues.length === 0) return;

    const overrideOk = (reason ?? approvals.overrideReason ?? "").trim().length >= 4;
    if (overrideOk) {
      findings.push({
        stage: "draft_style",
        severity: "advisory",
        code: "draft_style_overridden",
        message: `Style budget overridden (${reason ?? approvals.overrideReason?.trim()}): ${issues.join("; ")}`,
        details: { words, maxWords, chars: input.text.length, maxChars },
      });
    } else {
      findings.push({
        stage: "draft_style",
        severity: "confirm_required",
        code: "draft_budget_exceeded",
        confirmation: "overrideReason",
        message: `Draft exceeds style budget: ${issues.join("; ")}`,
        details: { words, maxWords, chars: input.text.length, maxChars },
      });
    }
  }

  private checkMoneyLock(
    input: PolicyEvaluationInput,
    approvals: GateApprovals,
    findings: GateFinding[],
  ): void {
    const corpus = [input.text, input.subject ?? "", ...(input.attachmentTexts ?? [])];
    const hits: string[] = [];
    for (const piece of corpus) {
      const norm = normalizeForMatching(piece);
      MONEY_RE.lastIndex = 0;
      let match: RegExpExecArray | null = MONEY_RE.exec(norm);
      while (match !== null) {
        const val = match[0].trim();
        if (val) hits.push(val);
        match = MONEY_RE.exec(norm);
      }
    }
    if (hits.length === 0) return;

    const uniqueHits = Array.from(new Set(hits));
    if (approvals.moneyOk) {
      findings.push({
        stage: "money_lock",
        severity: "advisory",
        code: "money_lock_waived",
        message: `Money lock confirmed (${uniqueHits.join(", ")})`,
        details: { hits: uniqueHits },
      });
    } else {
      findings.push({
        stage: "money_lock",
        severity: "confirm_required",
        code: "money_lock",
        confirmation: "moneyOk",
        message: `Commercial/pricing terms detected (${uniqueHits.join(", ")}); verify exact text and confirm with moneyOk`,
        details: { hits: uniqueHits },
      });
    }
  }

  private checkDuplicateSend(
    input: PolicyEvaluationInput,
    approvals: GateApprovals,
    findings: GateFinding[],
    nowMs: number,
  ): void {
    const dupKey = computeDupKey({
      channel: input.thread.channel,
      accountId: input.thread.accountId,
      externalThreadId: input.thread.externalId,
      text: input.text,
      files: this.store.fileKeys(input.attachmentIds ?? []),
    });
    const normLen = normalizeForMatching(input.text).replace(/\s+/g, " ").trim().length;
    const isShort =
      normLen < this.config.policy.duplicateShortMaxChars &&
      (input.attachmentIds?.length ?? 0) === 0;
    const windowSeconds = isShort
      ? this.config.policy.duplicateShortWindowSeconds
      : this.config.policy.duplicateWindowSeconds;
    const sinceTs = nowMs - windowSeconds * 1000;

    const prior = this.store.findDuplicateOutbox(dupKey, sinceTs, input.draftId ?? undefined);
    if (!prior) return;

    const ageMin = Math.max(0, Math.floor((nowMs - prior.updatedAt) / 60_000));
    const kindLabel = prior.state === "uncertain" ? "An UNCERTAIN send" : "The same message";
    if (approvals.resendOk) {
      findings.push({
        stage: "duplicate_send",
        severity: "advisory",
        code: "duplicate_send_waived",
        message: `${kindLabel} was sent ${ageMin}m ago (waived via resendOk)`,
        details: { priorDraftId: prior.draftId, priorState: prior.state, ageMin },
      });
    } else {
      findings.push({
        stage: "duplicate_send",
        severity: "confirm_required",
        code: "duplicate_send",
        confirmation: "resendOk",
        message: `${kindLabel} was already sent to this thread ${ageMin}m ago; set resendOk to resend`,
        details: { priorDraftId: prior.draftId, priorState: prior.state, ageMin },
      });
    }
  }
}
