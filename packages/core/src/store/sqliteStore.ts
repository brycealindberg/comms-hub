import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AdapterSendResult,
  AdapterCapabilities,
  AdapterHealth,
  AdapterStatus,
  ChannelId,
  ClientRoute,
  OrganizeSettings,
  RoutingRule,
  CommsAttachment,
  CommsContact,
  CommsMessage,
  CommsMessageEdit,
  CommsReaction,
  CommsReplyRef,
  CommsThread,
  ContactIdentity,
  ContactRole,
  ContractorChange,
  ContractorDraftFile,
  ContractorDraftState,
  ContractorGrant,
  ContractorPerson,
  DecisionActionInput,
  DecisionFeedbackRecord,
  DecisionOwnerInput,
  DecisionStatsResponse,
  DecisionTier,
  EdgeContactsSyncRequest,
  EdgeContactsSyncResponse,
  EdgePullItem,
  GateMode,
  GateVerdict,
  HostAffinity,
  InboundEvent,
  ListContractorThreadOptionsQuery,
  ListClaimsQuery,
  ThreadClaim,
  ListThreadsQuery,
  ListThreadsResponse,
  NoiseKind,
  FormattedMessage,
  OrganizeResponse,
  OutboxRecord,
  OutboxState,
  OutboxTargetHost,
  PendingDelivery,
  ReplyMode,
  SearchHit,
  SearchQuery,
  SearchResponse,
  ThreadAlertGroup,
  ThreadDecision,
  ThreadMessagesResponse,
  TranscriptStatus,
  UpdateThreadStateRequest,
  ReceiptQuery,
  ReceiptsResponse,
  WebhookOptions,
  WebhookPayload,
  WebhookDelivery,
  WebhookHealth,
  WebhookEventFilter,
} from "@comms-hub/contracts";
import { normalizeDecisionAction, normalizeDecisionOwner, formatMessage, formatMessagePlainText, formatMessagePreview, stripInvisiblePreheaderNoise, truncatePreview } from "@comms-hub/contracts";
import { normalizeEmail, normalizePhoneE164 } from "@comms-hub/adapter-sdk";
import type { ClassificationConfig, ClientConfig, ContractorPersonConfig } from "../config.ts";
import { HubError } from "../errors.ts";
import {
  AUTOMATED_BILLING_REASON, automatedBiller, BILLING_RULE_VERSION, isPersonContact, URGENT_BILLING_REASON,
} from "../decision/billing.ts";
import { computeDupKey } from "../policy/dupKey.ts";
import { classifyThread } from "./classifier.ts";

/** `id` is what the contractor knows the file by. */
export interface ContractorDraftFileRecord extends ContractorDraftFile {
  readonly attachmentId: string;
}

export interface ContractorDraftRecord {
  readonly id: string;
  readonly personId: string;
  readonly personName: string;
  readonly threadId: string;
  readonly text: string;
  readonly textHash: string;
  readonly files: readonly ContractorDraftFileRecord[];
  /** The newest message the contractor could see when they saved this. */
  readonly sinceMessageId: string | null;
  /** `threadHeadSeq` when this was saved. A message that arrives late can have an older date than the newest one. */
  readonly threadHead: number;
  readonly clientRequestId: string;
  readonly state: ContractorDraftState;
  readonly sentText: string | null;
  readonly outboxDraftId: string | null;
  /** The strongest result any send of this draft ever had. A later report of a failure does not take it back. */
  readonly reported: "sent" | "uncertain" | null;
  readonly reason: string | null;
  readonly createdAt: number;
  readonly decidedAt: number | null;
}

export type ContractorPersonRecord = Omit<ContractorPerson, "grants">;

export interface ContractorGrantRecord extends ContractorGrant {
  readonly createdAt: number;
}

export interface TranscriptionJob {
  attachmentId: string;
  messageId: string;
  attempts: number;
  availableAt: number;
}

export interface StoredAttachmentRecord {
  readonly id: string;
  readonly messageId: string | null;
  readonly externalId: string | null;
  readonly name: string | null;
  readonly mime: string | null;
  readonly size: number | null;
  readonly sha256: string | null;
  readonly storagePath: string | null;
  readonly transcript: string | null;
  readonly transcriptStatus: TranscriptStatus;
  readonly createdAt: number;
}

export interface DraftOptions {
  /** The one address the owner approved for a contractor's email reply. */
  expectedRecipient?: string;
  profileId?: string;
  replyMode?: ReplyMode;
  excludeRecipients?: string[];
  newChatTo?: string;
  sinceHeadSeq?: number;
  audio?: {
    audioAttachmentId: string;
    audioSha256: string;
    audioMimeType: string;
    durationMs: number;
    waveform: number[];
    expressive: boolean;
    threadHeadSeq: number;
  };
}

export interface InternalOutboxRecord extends OutboxRecord {
  readonly options: DraftOptions;
  readonly accountId: string;
  readonly externalThreadId: string;
  readonly isGroup: boolean;
  readonly dupKey: string;
  readonly subject: string | null;
  readonly cc: readonly string[];
  readonly replyToId: string | null;
  readonly replyToExternalId: string | null;
  readonly attachmentIds: readonly string[];
  readonly sinceMessageId: string | null;
  readonly voiceNote: boolean;
  readonly source: string | null;
  readonly verdict: GateVerdict;
  readonly expiresAt: number;
}

export interface ConfirmedSend {
  readonly draft: InternalOutboxRecord;
  readonly outbox: OutboxRecord;
  readonly receipt: PendingDelivery;
}

export interface InsertOutboxInput {
  readonly options?: DraftOptions;
  readonly draftId: string;
  readonly clientRequestId?: string | null;
  readonly threadId: string;
  readonly channel: ChannelId;
  readonly accountId: string;
  readonly externalThreadId: string;
  readonly isGroup: boolean;
  readonly targetHost: OutboxTargetHost;
  readonly state: OutboxState;
  readonly text: string;
  readonly textHash: string;
  readonly dupKey: string;
  readonly subject?: string | null;
  readonly cc?: readonly string[];
  readonly replyToId?: string | null;
  readonly replyToExternalId?: string | null;
  readonly attachmentIds?: readonly string[];
  readonly sinceMessageId?: string | null;
  readonly voiceNote?: boolean;
  readonly source?: string | null;
  /** The contractor's draft that this message sends. */
  readonly contractorDraftId?: string;
  readonly verdict: GateVerdict;
  readonly expiresAt: number;
  readonly now?: number;
}

export interface GateAuditEntry {
  readonly id: string;
  readonly draftId: string | null;
  readonly threadId: string;
  readonly channel: ChannelId;
  readonly phase: "prepare" | "send";
  readonly mode: GateMode;
  readonly allow: boolean;
  readonly wouldAllow: boolean;
  readonly hardBlocked: boolean;
  readonly textHash: string;
  readonly verdict: GateVerdict;
  readonly source: string | null;
  readonly createdAt: number;
}

export interface UpsertContactInput {
  /** When editing from a snapshot, reject stale writes and identity transfers. Null creates only. */
  readonly expectedUpdatedAt?: number | null;
  readonly id?: string;
  readonly displayName: string;
  readonly clientId?: string | null;
  readonly clientIds?: readonly string[];
  readonly role?: ContactRole | null;
  readonly roleTitle?: string | null;
  readonly doNotContact?: boolean;
  readonly vipHold?: boolean;
  readonly identities: readonly ContactIdentity[];
}

export interface ActionLedgerRecord {
  readonly aid: string;
  readonly nonce: string;
  readonly idempotencyKey: string | null;
  readonly payloadSha256: string;
  readonly action: string;
  readonly receiptId: string;
  readonly threadId: string | null;
  readonly cardId: string;
  readonly result: Record<string, unknown>;
  readonly createdAt: number;
}

export interface IngestResult {
  readonly kind: "created" | "updated" | "deleted" | "reaction" | "labels" | "read" | "noop";
  readonly thread: CommsThread | null;
  readonly message?: CommsMessage;
}

export interface StoredWebhook extends WebhookOptions {
  readonly id: string;
  readonly url: string;
  readonly events: readonly WebhookEventFilter[];
  readonly secret: string;
  readonly enabled: boolean;
  readonly description: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

const WEBHOOK_DELIVERY_LOG_LIMIT = 200;

interface SqlRow {
  [key: string]: string | number | bigint | Uint8Array | null | undefined;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT,
  repo_path TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS routing_rules (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  channel TEXT,
  account_id TEXT,
  handle TEXT,
  handle_pattern TEXT,
  domain TEXT,
  title_pattern TEXT,
  external_thread_id TEXT,
  priority INTEGER NOT NULL DEFAULT 100,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  client_id TEXT REFERENCES clients(id) ON DELETE SET NULL,
  do_not_contact INTEGER NOT NULL DEFAULT 0,
  vip_hold INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS contact_identities (
  id TEXT PRIMARY KEY,
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  handle TEXT NOT NULL,
  normalized_handle TEXT NOT NULL,
  account_id TEXT,
  display_name TEXT,
  UNIQUE(channel, normalized_handle)
);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  account_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  client_id TEXT NOT NULL REFERENCES clients(id),
  title TEXT NOT NULL,
  source_title TEXT,
  is_group INTEGER NOT NULL DEFAULT 0,
  participant_handles_json TEXT NOT NULL DEFAULT '[]',
  last_message_at INTEGER NOT NULL DEFAULT 0,
  last_message_preview TEXT NOT NULL DEFAULT '',
  last_message_sender TEXT NOT NULL DEFAULT '',
  source_last_message_sender TEXT,
  last_message_from_me INTEGER NOT NULL DEFAULT 0,
  needs_reply INTEGER NOT NULL DEFAULT 0,
  unread_count INTEGER NOT NULL DEFAULT 0,
  snoozed_until INTEGER,
  muted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(channel, account_id, external_id)
);

CREATE TABLE IF NOT EXISTS thread_aliases (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_threads_sort ON threads(last_message_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_threads_client ON threads(client_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_channel ON threads(channel, last_message_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  account_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  sender TEXT NOT NULL,
  sender_id TEXT,
  is_from_me INTEGER NOT NULL DEFAULT 0,
  ts INTEGER NOT NULL,
  text TEXT NOT NULL,
  subject TEXT,
  reply_to_json TEXT,
  edits_json TEXT NOT NULL DEFAULT '[]',
  deleted INTEGER NOT NULL DEFAULT 0,
  reactions_json TEXT NOT NULL DEFAULT '[]',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  truncated INTEGER NOT NULL DEFAULT 0,
  more TEXT,
  extra_json TEXT,
  sent_external_id TEXT,
  UNIQUE(channel, account_id, external_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_thread_ts ON messages(thread_id, ts ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_slack_owner ON messages(account_id, ts DESC, sender_id)
  WHERE channel = 'slack' AND is_from_me = 1;

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  message_id UNINDEXED,
  thread_id UNINDEXED,
  channel UNINDEXED,
  sender,
  subject,
  text,
  transcripts
);

CREATE TABLE IF NOT EXISTS messages_fts_map (
  message_id TEXT PRIMARY KEY,
  fts_rowid INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  message_id TEXT,
  external_id TEXT,
  name TEXT,
  mime TEXT,
  size INTEGER,
  sha256 TEXT,
  storage_path TEXT,
  transcript TEXT,
  transcript_status TEXT NOT NULL DEFAULT 'none',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);

CREATE TABLE IF NOT EXISTS transcription_jobs (
  attachment_id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_transcription_jobs_due ON transcription_jobs(available_at);

CREATE TABLE IF NOT EXISTS outbox (
  draft_id TEXT PRIMARY KEY,
  client_request_id TEXT UNIQUE,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  account_id TEXT NOT NULL,
  external_thread_id TEXT NOT NULL,
  is_group INTEGER NOT NULL DEFAULT 0,
  target_host TEXT NOT NULL,
  state TEXT NOT NULL,
  text TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  dup_key TEXT NOT NULL,
  subject TEXT,
  cc_json TEXT NOT NULL DEFAULT '[]',
  reply_to_id TEXT,
  reply_to_external_id TEXT,
  attachment_ids_json TEXT NOT NULL DEFAULT '[]',
  since_message_id TEXT,
  voice_note INTEGER NOT NULL DEFAULT 0,
  source TEXT,
  verdict_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  external_message_id TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outbox_thread_state ON outbox(thread_id, state);
CREATE INDEX IF NOT EXISTS idx_outbox_dup ON outbox(dup_key, state, updated_at);
CREATE INDEX IF NOT EXISTS idx_outbox_edge ON outbox(target_host, state, created_at);

CREATE TABLE IF NOT EXISTS gate_audit (
  id TEXT PRIMARY KEY,
  draft_id TEXT,
  thread_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  phase TEXT NOT NULL,
  mode TEXT NOT NULL,
  allow INTEGER NOT NULL,
  would_allow INTEGER NOT NULL,
  hard_blocked INTEGER NOT NULL,
  text_hash TEXT NOT NULL,
  verdict_json TEXT NOT NULL,
  source TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gate_audit_created ON gate_audit(created_at DESC);

CREATE TABLE IF NOT EXISTS channel_health (
  channel TEXT PRIMARY KEY,
  host_affinity TEXT NOT NULL,
  status TEXT NOT NULL,
  allow_sends INTEGER NOT NULL,
  allow_group_sends INTEGER NOT NULL,
  last_sync_at INTEGER,
  last_error TEXT,
  queue_depth INTEGER NOT NULL DEFAULT 0,
  capabilities_json TEXT NOT NULL,
  details_json TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cursors (
  channel TEXT NOT NULL,
  account_id TEXT NOT NULL,
  cursor TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (channel, account_id)
);

CREATE TABLE IF NOT EXISTS thread_claims (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
  assignee TEXT NOT NULL,
  assignee_type TEXT NOT NULL CHECK (assignee_type IN ('agent','human','contractor')),
  claimed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  note TEXT,
  issue_ref TEXT
);
CREATE INDEX IF NOT EXISTS idx_thread_claims_expires ON thread_claims(expires_at);

CREATE TABLE IF NOT EXISTS thread_decisions (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
  evaluated_message_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  tier TEXT NOT NULL,
  action TEXT NOT NULL,
  priority INTEGER NOT NULL,
  confidence REAL NOT NULL,
  owner TEXT NOT NULL,
  reason TEXT NOT NULL,
  signals_json TEXT NOT NULL DEFAULT '[]',
  suggested_reply_intent TEXT,
  follow_up_at INTEGER,
  model_id TEXT,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_thread_decisions_action ON thread_decisions(action, priority, updated_at DESC);

CREATE TABLE IF NOT EXISTS decision_feedback (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  message_id TEXT,
  predicted_action TEXT,
  actual_action TEXT NOT NULL,
  source TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_decision_feedback_thread ON decision_feedback(thread_id, created_at DESC);

CREATE TABLE IF NOT EXISTS inbound_receipts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_receipts_channel ON inbound_receipts(channel, seq);

CREATE TABLE IF NOT EXISTS outbound_webhooks (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  events_json TEXT NOT NULL,
  secret TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  description TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_pending (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES outbound_webhooks(id) ON DELETE CASCADE,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_pending_hook ON webhook_pending(webhook_id);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES outbound_webhooks(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  status_code INTEGER,
  ok INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  error TEXT,
  delivered_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook ON webhook_deliveries(webhook_id, delivered_at DESC);

CREATE TABLE IF NOT EXISTS webhook_dead_letters (
  delivery_id TEXT PRIMARY KEY REFERENCES webhook_deliveries(id) ON DELETE CASCADE,
  webhook_id TEXT NOT NULL REFERENCES outbound_webhooks(id) ON DELETE CASCADE,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_dead_letters_hook ON webhook_dead_letters(webhook_id);

CREATE TABLE IF NOT EXISTS webhook_health (
  webhook_id TEXT PRIMARY KEY REFERENCES outbound_webhooks(id) ON DELETE CASCADE,
  consecutive_failures INTEGER NOT NULL,
  last_success_at INTEGER,
  last_failure_at INTEGER
);

CREATE TABLE IF NOT EXISTS action_ledger (
  aid TEXT PRIMARY KEY,
  nonce TEXT NOT NULL UNIQUE,
  idempotency_key TEXT UNIQUE,
  payload_sha256 TEXT NOT NULL,
  action TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  thread_id TEXT,
  card_id TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS muted_senders (
  handle TEXT PRIMARY KEY,
  thread_id TEXT,
  action_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS contractor_drafts (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  person_name TEXT NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  since_message_id TEXT,
  thread_head INTEGER NOT NULL,
  client_request_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  sent_text TEXT,
  outbox_draft_id TEXT,
  reported TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  files_json TEXT NOT NULL DEFAULT '[]',
  UNIQUE (person_id, client_request_id)
);
CREATE INDEX IF NOT EXISTS idx_contractor_drafts_state ON contractor_drafts(state, created_at);
CREATE INDEX IF NOT EXISTS idx_contractor_drafts_thread ON contractor_drafts(thread_id);

CREATE TABLE IF NOT EXISTS contractor_sends (
  outbox_draft_id TEXT PRIMARY KEY REFERENCES outbox(draft_id) ON DELETE CASCADE,
  contractor_draft_id TEXT NOT NULL REFERENCES contractor_drafts(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_contractor_sends_draft ON contractor_sends(contractor_draft_id);

CREATE TABLE IF NOT EXISTS contractor_files (
  attachment_id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
  person_id TEXT NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contractor_files_person ON contractor_files(person_id, created_at);
CREATE INDEX IF NOT EXISTS idx_contractor_files_thread ON contractor_files(thread_id);

CREATE TABLE IF NOT EXISTS contractor_people (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  mcp_enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  removed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_contractor_people_email ON contractor_people(email) WHERE removed_at IS NULL;

CREATE TABLE IF NOT EXISTS contractor_emails (
  email TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS contractor_grants (
  person_id TEXT NOT NULL REFERENCES contractor_people(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  visible_from INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (person_id, thread_id)
);

CREATE TABLE IF NOT EXISTS contractor_reads (
  person_id TEXT NOT NULL REFERENCES contractor_people(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  read_ts INTEGER NOT NULL,
  PRIMARY KEY (person_id, thread_id)
);

CREATE TABLE IF NOT EXISTS contractor_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  person_id TEXT NOT NULL,
  person_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  thread_id TEXT,
  thread_title TEXT,
  visible_from INTEGER
);
`;

/**
 * WARNING: Email has rules of its own. An email repeats older text that no date limit can hide, so it is shared only as a
 * whole (`GRANTED_SQL`). Drafts, trash and spam stay hidden (`HIDDEN_MAIL_SQL`). A reply goes only to the one address the
 * owner approved (`contractor/recipient.ts`).
 */
export const CONTRACTOR_CHANNELS: readonly ChannelId[] = ["whatsapp", "slack", "upwork", "imessage", "gmail"];

export const CONTRACTOR_DRAFT_NOT_SENT = "Not sent. The contractor's draft is still waiting for approval";

const DATED_SQL = "(m.channel <> 'imessage' OR json_extract(m.extra_json, '$.dated') = 1)";

const mailLabelSql = (labels: string, message = "m") => `(${message}.channel = 'gmail' AND EXISTS (
  SELECT 1 FROM json_each(${message}.extra_json, '$.labelIds') label WHERE UPPER(label.value) IN (${labels})))`;
const DRAFT_MAIL_SQL = mailLabelSql("'DRAFT'");
const PRIVATE_NOTE_SQL = `(m.extra_json IS NOT NULL AND json_valid(m.extra_json) AND COALESCE(json_extract(m.extra_json, '$.private'), 0) = 1)`;
const NON_DELIVERED_SUMMARY_SQL = `(${DRAFT_MAIL_SQL} OR ${PRIVATE_NOTE_SQL})`;
const LATEST_DELIVERED_SQL = `SELECT m.id FROM messages m
  WHERE m.thread_id = t.id AND NOT ${NON_DELIVERED_SUMMARY_SQL} ORDER BY m.ts DESC, m.rowid DESC LIMIT 1`;
const HIDDEN_MAIL_SQL = mailLabelSql("'DRAFT', 'TRASH', 'SPAM'");

/**
 * The email conversations whose labels are known to be current. The table is gone after a restart, because an older version
 * or the time in between can have missed a change. The hub then reads each shared conversation again.
 */
const CURRENT_MAIL_SQL = "CREATE TEMP TABLE current_mail (thread_id TEXT PRIMARY KEY)";

/** Emails that became a draft after the hub got them. A page can still hold one, unlike an email that always was a draft. */
const UNSENT_MAIL_SQL = `
  CREATE TEMP TABLE unsent_mail (message_id TEXT PRIMARY KEY);
  CREATE TEMP TRIGGER note_unsent_mail AFTER UPDATE OF extra_json ON main.messages
  WHEN ${mailLabelSql("'DRAFT'", "NEW")} AND NOT ${mailLabelSql("'DRAFT'", "OLD")}
  BEGIN INSERT OR IGNORE INTO unsent_mail (message_id) VALUES (NEW.id); END`;

/** Every id that a message prepared at or before `visibleFrom` can be stored under. */
const EARLIER_SENT_IDS_SQL = `(
  SELECT sent.value FROM outbox o,
    json_each(json_array(o.external_message_id, 'local_' || o.client_request_id, 'local_' || o.draft_id)) sent
  WHERE o.thread_id = :threadId AND o.created_at <= :visibleFrom AND sent.value IS NOT NULL)`;

/**
 * WARNING: A stored date can be later than the real one. It can be rounded up to the next millisecond, so a message dated
 * exactly at `visibleFrom` does not count. An iMessage without a date has the time of its import, so only one marked as
 * dated counts. A sent message can have the time its report was written, so its draft must be newer than `visibleFrom` too.
 * The Mac can report a sent message by either of its two ids.
 * The labels of an email are checked on every read, so one that is moved to the trash is gone at once.
 */
const visibleMessageSql = (after = ":visibleFrom") => `
  m.thread_id = :threadId AND m.ts > ${after} AND ${DATED_SQL} AND NOT ${HIDDEN_MAIL_SQL}
  AND m.external_id NOT IN ${EARLIER_SENT_IDS_SQL}
  AND (m.sent_external_id IS NULL OR m.sent_external_id NOT IN ${EARLIER_SENT_IDS_SQL})`;
const VISIBLE_MESSAGE_SQL = visibleMessageSql();

/**
 * The config file and an older version can hold an email grant with a date. It gives nothing. The config file can also hold
 * one that no one read from Gmail before it was shared, so it gives nothing until that is done.
 */
const GRANTED_SQL = `contractor_grants g
  JOIN contractor_people p ON p.id = g.person_id AND p.enabled = 1 AND p.removed_at IS NULL
  JOIN threads shared ON shared.id = g.thread_id AND (shared.channel <> 'gmail'
    OR (g.visible_from = 0 AND shared.id IN (SELECT thread_id FROM temp.current_mail)))`;

const MAX_DRAFT_HISTORY = 200;

/** What the contractor sees as waiting. A send that failed before it left puts the draft back. */
const WAITING_DRAFT_SQL = `(d.state = 'pending' OR (d.state = 'approved' AND d.reported IS NULL
  AND d.outbox_draft_id IN (SELECT draft_id FROM outbox WHERE state = 'failed_before_send')))`;

/** A prepared first message has a thread before the chat exists. It stays out of lists until the message is sent. */
const LISTED_SQL = "(t.new_chat_address IS NULL OR t.last_message_at > 0)";

const UNSCORED_NEEDS_YOU_MS = 14 * 86_400_000;

/**
 * Waiting on the owner, by triage. A chat comes back once its snooze has passed (callers leave out running snoozes),
 * but a snooze that ended before triage deferred the chat says nothing about it.
 * Imported history was never triaged, so an untriaged chat only counts while recent.
 * Only a biller's newest alert counts, whatever became of it, so handling that one does not bring back an older repeat.
 */
const NEEDS_YOU_SQL = `t.needs_reply = 1 AND t.muted = 0 AND t.noise_kind IS NULL AND (
  t.alert_key IS NULL OR NOT EXISTS (
    SELECT 1 FROM threads n WHERE n.alert_key = t.alert_key
      AND (n.last_message_at > t.last_message_at OR (n.last_message_at = t.last_message_at AND n.id > t.id)))
) AND COALESCE(
  (SELECT d.action IN ('needs_owner_now', 'needs_owner_today')
     OR (d.action = 'defer_snooze' AND COALESCE(t.snoozed_until, 0) > d.updated_at)
   FROM thread_decisions d WHERE d.thread_id = t.id),
  t.last_message_at > ?)`;

export function normalizeHandleForMatch(handle: string, channel?: ChannelId): string {
  const trimmed = handle.trim();
  if (!trimmed) return "";
  if (trimmed.includes("@") && !trimmed.startsWith("!")) {
    return normalizeEmail(trimmed);
  }
  if (channel === "whatsapp" || channel === "imessage" || /^[+\d][\d\s().-]{6,}$/.test(trimmed)) {
    const phone = normalizePhoneE164(trimmed);
    if (phone) return phone.toLowerCase();
  }
  return trimmed.toLowerCase();
}

const PHONE = /^\+?[\d\s().-]+$/;
const WHATSAPP_JID = /^(\d+)(?::\d+)?@(?:s\.whatsapp\.net|lid)$/i;

export function phoneLookupKeys(rawHandle: string): readonly string[] {
  const raw = rawHandle.trim();
  const number = WHATSAPP_JID.exec(raw)?.[1] ?? raw;
  if (!PHONE.test(number)) return [];
  const digits = number.replace(/\D/g, "");
  if (digits.length < 7) return [];
  const keys = new Set([digits]);
  if (digits.length >= 10) keys.add(digits.slice(-10));
  // The legacy adapter may have prefixed a local Australian number with +1.
  const local = digits.replace(/^1(?=0\d{9}$)/, "");
  if (/^(?:61|0)?[23478]\d{8}$/.test(local)) {
    const national = local.slice(-9);
    keys.add(`0${national}`);
    keys.add(`61${national}`);
    keys.add(national);
  }
  return [...keys];
}

const SLACK_ID = /^[DU][A-Z0-9]{8,}$/;

/** A phone number, an email address or a WhatsApp id. */
export function isRawAddress(value: string): boolean {
  return WHATSAPP_JID.test(value) || /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(value) || phoneLookupKeys(value).length > 0;
}

export function isRawHandleTitle(title: string, externalId?: string): boolean {
  const value = title.trim();
  return Boolean(value && (value === externalId?.trim() || SLACK_ID.test(value) || isRawAddress(value)));
}

function splitMultiHandleGroupTitle(title: string): string[] | null {
  if (!title.includes(",")) return null;
  const parts = title.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const allHandles = parts.every(
    (part) => phoneLookupKeys(part).length > 0 || /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(part),
  );
  return allHandles ? parts : null;
}

function lookupKeys(handle: string): readonly string[] {
  const phones = phoneLookupKeys(handle);
  if (phones.length) return phones;
  if (handle.includes("@")) return [normalizeEmail(handle)];
  const trimmed = handle.trim();
  if (SLACK_ID.test(trimmed)) return [trimmed.toLowerCase()];
  return [];
}

/** Every spelling of the same full address. Unlike `phoneLookupKeys`, never matches by a number's last digits. */
function addressKeys(handle: string): readonly string[] {
  const raw = handle.trim();
  if (/@lid$/i.test(raw)) return [raw.toLowerCase()];
  const phones = phoneLookupKeys(raw);
  const digits = phones[0];
  if (!digits) return lookupKeys(raw);
  const international = raw.startsWith("+") || WHATSAPP_JID.test(raw);
  if (international && !/^(?:61|10)/.test(digits)) return [digits];
  return digits.length > 10 ? phones.filter((key) => key !== digits.slice(-10)) : phones;
}

export function isSameAddress(a: string, b: string): boolean {
  const keys = addressKeys(a);
  return addressKeys(b).some((key) => keys.includes(key));
}

/** A phone number or an email. A hidden id does not say who a chat belongs to. */
function isConcreteAddress(handle: string): boolean {
  const raw = handle.trim();
  return isRawHandleTitle(raw) && !SLACK_ID.test(raw) && !/@lid$/i.test(raw);
}

/** Hidden ids must be equal. Only phone numbers and emails have more than one spelling. */
function isSameId(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase() || (isConcreteAddress(a) && isSameAddress(a, b));
}

interface ChatPeople {
  readonly isGroup: boolean;
  readonly members: readonly string[];
  /** Titles and sender names, which are sometimes an address. */
  readonly names: readonly string[];
}

/** A chat id counts as a member only when it is an address. Gmail and iMessage chat ids can be plain digits. */
function chatMembers(externalId: string, handles: readonly string[]): string[] {
  return [...(/^\+|@/.test(externalId) ? [externalId] : []), ...handles.filter((handle) => handle !== externalId)];
}

export function outgrownMessage(address: string): string {
  return `This chat was opened for ${address}. It now also holds someone else, or someone the hub cannot identify, so nothing was sent`;
}

/** Every id of the person a first chat was opened for. The first one is the address the user chose. */
function firstChatIds(thread: SqlRow): readonly string[] {
  return safeJsonParse<string[]>(thread.first_chat_ids_json, []);
}

interface ContactMatch {
  id: string;
  channel: string;
  name: string;
  primaryKey: string;
}

function emojiKey(reaction: CommsReaction): string {
  return (reaction.emoji ?? reaction.key).replaceAll("\uFE0F", "");
}

function reactor(reaction: CommsReaction): string {
  return reaction.senderId ?? (reaction.sender === "Me" ? "me" : reaction.sender);
}

/** The same reaction by its channel id, or the same emoji from the same person. */
export function isSameReaction(a: CommsReaction, b: CommsReaction): boolean {
  if (a.externalId && a.externalId === b.externalId) return true;
  return reactor(a) === reactor(b) && emojiKey(a) === emojiKey(b);
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const PREVIEW_MAX = 180;

function makePreview(text: string, channel?: ChannelId, extra?: Readonly<Record<string, unknown>>): string {
  if (channel) {
    const formatted = formatMessagePreview(text, channel, { maxLength: PREVIEW_MAX, ...(extra ? { extra } : {}) });
    if (formatted.length > 0) return formatted;
  }
  return truncatePreview(stripInvisiblePreheaderNoise(text).replace(/\s+/g, " ").trim(), PREVIEW_MAX);
}

function cleanFtsSnippet(snippet: string): string {
  return stripInvisiblePreheaderNoise(snippet).replace(/\s+/g, " ").trim();
}

function buildFtsQuery(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/"/g, "").trim())
    .filter(Boolean);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"`).join(" AND ");
}

function encodeThreadCursor(lastMessageAt: number, id: string): string {
  return Buffer.from(JSON.stringify({ ts: lastMessageAt, id }), "utf8").toString("base64url");
}

function decodeThreadCursor(cursor: string): { ts: number; id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      ts?: unknown;
      id?: unknown;
    };
    if (typeof parsed.ts === "number" && typeof parsed.id === "string") {
      return { ts: parsed.ts, id: parsed.id };
    }
    return null;
  } catch {
    return null;
  }
}

export class SqliteStore {
  private readonly db: DatabaseSync;
  private readonly isMemory: boolean;
  private readonly mailReports = new Map<string, number>();
  private mailHistoryLosses = 0;
  private closed = false;
  private txOpen = false;
  private contactIndex: Map<string, ContactMatch[]> | null = null;
  private explicitSelfHandles = new Set<string>();
  private ownAddresses: readonly string[] = [];
  private classification?: ClassificationConfig;
  private mutedHandles = new Set<string>();
  private readonly reportedMismatches = new Set<string>();
  private configMutedHandles: string[] = [];

  constructor(dbPath: string) {
    this.isMemory = dbPath === ":memory:";
    if (!this.isMemory) {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (!this.isMemory) this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.db.exec("PRAGMA cache_size = -32000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA_SQL);
    this.migrateDecisionValues();
    this.db.exec(CURRENT_MAIL_SQL);
    this.db.exec(UNSENT_MAIL_SQL);
    this.db.exec("INSERT OR IGNORE INTO contractor_emails (email) SELECT email FROM contractor_people");
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('outbound_webhooks') WHERE name = 'options_json'").get()) {
      this.db.exec("ALTER TABLE outbound_webhooks ADD COLUMN options_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('outbox') WHERE name = 'options_json'").get()) {
      this.db.exec("ALTER TABLE outbox ADD COLUMN options_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('outbox') WHERE name = 'pending_delivery_json'").get()) {
      this.db.exec("ALTER TABLE outbox ADD COLUMN pending_delivery_json TEXT");
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_outbox_unconfirmed ON outbox(channel) WHERE pending_delivery_json IS NOT NULL",
    );
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('contractor_people') WHERE name = 'can_send'").get()) {
      this.db.exec("ALTER TABLE contractor_people ADD COLUMN can_send INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('contractor_people') WHERE name = 'ai_can_send'").get()) {
      this.db.exec("ALTER TABLE contractor_people ADD COLUMN ai_can_send INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('contractor_drafts') WHERE name = 'files_json'").get()) {
      this.db.exec("ALTER TABLE contractor_drafts ADD COLUMN files_json TEXT NOT NULL DEFAULT '[]'");
    }
    // An earlier version can turn off the two switches this one needs, and does not know this one.
    this.db.exec("UPDATE contractor_people SET ai_can_send = 0 WHERE ai_can_send = 1 AND (can_send = 0 OR mcp_enabled = 0)");
    // Retain adapter values when materializing names so renames can be resolved again.
    for (const column of ["source_title", "source_last_message_sender"]) {
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('threads') WHERE name = ?").get(column)) {
        this.db.exec(`ALTER TABLE threads ADD COLUMN ${column} TEXT`);
      }
    }
    const threadColumns: readonly [string, string][] = [
      ["labels_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["noise_kind", "TEXT"],
      ["contact_role", "TEXT"],
      ["contact_role_title", "TEXT"],
      ["manual_override", "INTEGER NOT NULL DEFAULT 0"],
      ["alert_key", "TEXT"],
      ["alert_name", "TEXT"],
      ["alert_sender", "TEXT"],
      ["alert_checked_id", "TEXT"],
      ["new_chat_address", "TEXT"],
      ["first_chat_ids_json", "TEXT"],
    ];
    for (const [column, ddl] of threadColumns) {
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('threads') WHERE name = ?").get(column)) {
        this.db.exec(`ALTER TABLE threads ADD COLUMN ${column} ${ddl}`);
      }
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_threads_alert ON threads(alert_key, last_message_at, id) WHERE alert_key IS NOT NULL",
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_threads_alert_sender ON threads(alert_sender) WHERE alert_key IS NOT NULL");
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_threads_new_chat ON threads(channel, account_id) WHERE new_chat_address IS NOT NULL",
    );
    const contactColumns: readonly [string, string][] = [
      ["role", "TEXT"],
      ["role_title", "TEXT"],
      ["extra_client_ids_json", "TEXT NOT NULL DEFAULT '[]'"],
    ];
    for (const [column, ddl] of contactColumns) {
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('contacts') WHERE name = ?").get(column)) {
        this.db.exec(`ALTER TABLE contacts ADD COLUMN ${column} ${ddl}`);
      }
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'sent_external_id'").get()) {
      this.db.exec("ALTER TABLE messages ADD COLUMN sent_external_id TEXT");
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_messages_sent_id ON messages(channel, account_id, sent_external_id) WHERE sent_external_id IS NOT NULL",
    );
    this.ensureUnsortedClient();
    if (
      !this.db.prepare("SELECT 1 FROM messages_fts_map LIMIT 1").get() &&
      this.db.prepare("SELECT 1 FROM messages_fts LIMIT 1").get()
    ) {
      this.db.exec(
        "INSERT OR IGNORE INTO messages_fts_map (message_id, fts_rowid) SELECT message_id, rowid FROM messages_fts",
      );
    }

    // Older builds kept the source's unread count after the owner's own reply.
    if (Number((this.db.prepare("PRAGMA user_version").get() as SqlRow).user_version) < 1) {
      this.db.exec("UPDATE threads SET unread_count = 0 WHERE last_message_from_me = 1 AND unread_count > 0");
      this.db.exec("PRAGMA user_version = 1");
    }
    this.withTransaction(() => this.adoptBillingRule());

    this.rebuildMutedHandles();
  }

  /**
   * Brings threads this build has not judged under the billing rule. Runs on every open, because an older build may
   * have used the database since, or judged them by an earlier rule. The owner's own marks stay.
   */
  private adoptBillingRule(): void {
    // Older builds mark billing by triage or by label. Parsing every email again would hold up the start.
    const rows = this.db.prepare(
      `SELECT t.id FROM threads t LEFT JOIN thread_decisions d ON d.thread_id = t.id
       WHERE t.channel IN ('gmail', 'email')
         AND (t.alert_key IS NOT NULL OR d.signals_json LIKE '%"billing_alert"%' OR t.labels_json LIKE '%"Billing Alert"%')
         AND t.alert_checked_id IS NOT (
           SELECT ? || m.id FROM messages m WHERE m.thread_id = t.id AND m.is_from_me = 0 AND m.deleted = 0 AND NOT ${DRAFT_MAIL_SQL}
           ORDER BY m.ts DESC, m.id DESC LIMIT 1)`,
    ).all(`${BILLING_RULE_VERSION}:`) as SqlRow[];
    for (const row of rows) this.refreshAlertGroup(String(row.id));
    this.releaseContactAlerts();
    this.db.prepare(
      `UPDATE thread_decisions SET action = 'needs_owner_today', priority = 2, reason = ?
       WHERE thread_id IN (SELECT id FROM threads WHERE alert_key IS NOT NULL) AND action = 'needs_owner_now'
         AND signals_json LIKE '%"billing_alert"%' AND signals_json NOT LIKE '%"user_override"%'`,
    ).run(AUTOMATED_BILLING_REASON);
  }

  /** Files a thread under its biller while its newest inbound message is an automated billing alert. */
  refreshAlertGroup(threadId: string): boolean {
    const row = this.db.prepare("SELECT * FROM threads WHERE id = ?").get(threadId) as SqlRow | undefined;
    if (!row || (row.channel !== "gmail" && row.channel !== "email")) return false;
    const latest = this.db
      .prepare(
        `SELECT * FROM messages m WHERE thread_id = ? AND is_from_me = 0 AND deleted = 0 AND NOT ${DRAFT_MAIL_SQL}
         ORDER BY ts DESC, id DESC LIMIT 1`,
      )
      .get(threadId) as SqlRow | undefined;
    let biller: ReturnType<typeof automatedBiller> = null;
    if (latest) {
      const thread = this.mapThreadRow(row);
      const message = this.mapMessageRow(latest);
      const text = formatMessagePlainText({ text: message.text, channel: thread.channel, extra: message.extra });
      biller = automatedBiller(`${thread.title}\n${text}`, message, this.findContactsForThread(thread));
    }
    const checked = latest ? `${BILLING_RULE_VERSION}:${String(latest.id)}` : null;
    const next = [biller?.key ?? null, biller?.name ?? null, biller?.sender ?? null, checked];
    const current = [row.alert_key, row.alert_name, row.alert_sender, row.alert_checked_id];
    if (next.some((value, i) => value !== (current[i] ?? null))) {
      this.db.prepare(
        "UPDATE threads SET alert_key = ?, alert_name = ?, alert_sender = ?, alert_checked_id = ? WHERE id = ?",
      ).run(...next, threadId);
    }
    return biller !== null;
  }

  /** Gives grouped alerts back their urgency once their sender is a contact who counts as a person. */
  private releaseContactAlerts(contact?: CommsContact): void {
    const rows = (contact
      ? isPersonContact(contact)
        ? contact.identities.flatMap((i) => this.db
          .prepare("SELECT id FROM threads WHERE alert_key IS NOT NULL AND alert_sender = ?")
          .all(normalizeEmail(i.handle)))
        : []
      : this.db.prepare(
          `SELECT DISTINCT t.id FROM threads t
           JOIN contact_identities i ON i.normalized_handle = t.alert_sender
           JOIN contacts c ON c.id = i.contact_id
           WHERE t.alert_key IS NOT NULL
             AND (c.vip_hold = 1 OR c.role IS NOT NULL OR c.client_id IS NOT NULL OR c.extra_client_ids_json != '[]')`,
        ).all()) as SqlRow[];
    const restore = this.db.prepare(
      `UPDATE thread_decisions SET action = 'needs_owner_now', priority = 0, reason = ?
       WHERE thread_id = ? AND action = 'needs_owner_today' AND priority = 2
         AND signals_json LIKE '%"billing_alert"%' AND signals_json NOT LIKE '%"user_override"%'`,
    );
    for (const id of new Set(rows.map((row) => String(row.id)))) {
      if (!this.refreshAlertGroup(id)) restore.run(URGENT_BILLING_REASON, id);
    }
  }

  private alertGroup(row: SqlRow): ThreadAlertGroup | null {
    if (!row.alert_key) return null;
    const ts = Number(row.last_message_at);
    const { count } = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM threads
         WHERE alert_key = ? AND (last_message_at < ? OR (last_message_at = ? AND id <= ?))`,
      )
      .get(String(row.alert_key), ts, ts, String(row.id)) as SqlRow;
    return { kind: "billing", key: String(row.alert_key), name: String(row.alert_name), count: Number(count) };
  }

  setClassification(rules: ClassificationConfig | undefined): void {
    this.classification = rules;
  }

  setSelfHandles(handles: readonly string[]): void {
    const next = new Set<string>();
    for (const raw of handles) {
      const norm = normalizeHandleForMatch(raw);
      if (norm) next.add(norm);
      for (const key of phoneLookupKeys(raw)) next.add(key);
    }
    this.explicitSelfHandles = next;
    this.ownAddresses = [...handles];
  }

  setMutedHandles(handles: readonly string[]): void {
    this.configMutedHandles = [...handles];
    this.rebuildMutedHandles();
  }

  private rebuildMutedHandles(): void {
    const next = new Set<string>();
    const persisted = this.db.prepare("SELECT handle FROM muted_senders").all() as SqlRow[];
    for (const raw of [...this.configMutedHandles, ...persisted.map((row) => String(row.handle ?? ""))]) {
      const clean = raw.trim().toLowerCase();
      if (clean) next.add(clean);
      const norm = normalizeHandleForMatch(raw);
      if (norm) next.add(norm);
    }
    this.mutedHandles = next;
  }

  /** Persist a sender mute applied by a signed action; survives restarts and config reloads. */
  addMutedSender(handle: string, opts: { threadId?: string | null; actionId?: string | null } = {}): void {
    const clean = handle.trim().toLowerCase();
    if (!clean) return;
    this.db
      .prepare(
        `INSERT INTO muted_senders (handle, thread_id, action_id, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(handle) DO UPDATE SET thread_id = excluded.thread_id, action_id = excluded.action_id`,
      )
      .run(clean, opts.threadId ?? null, opts.actionId ?? null, Date.now());
    this.rebuildMutedHandles();
  }

  /** Remove a sender mute by handle and any mute recorded against threadId. */
  removeMutedSender(handle: string | null, threadId?: string | null): boolean {
    const clean = handle?.trim().toLowerCase() ?? "";
    const res = this.db
      .prepare("DELETE FROM muted_senders WHERE handle = ? OR (? IS NOT NULL AND thread_id = ?)")
      .run(clean, threadId ?? null, threadId ?? null);
    this.rebuildMutedHandles();
    return Number(res.changes) > 0;
  }

  /** Handle of the most recent inbound sender on a thread (sender_id, else sender name). */
  latestInboundSenderHandle(threadId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT sender_id, sender FROM messages
         WHERE thread_id = ? AND is_from_me = 0 AND deleted = 0
         ORDER BY ts DESC, id DESC LIMIT 1`,
      )
      .get(threadId) as SqlRow | undefined;
    const handle = String(row?.sender_id ?? "").trim() || String(row?.sender ?? "").trim();
    return handle || null;
  }

  listMutedSenders(): string[] {
    return (this.db.prepare("SELECT handle FROM muted_senders ORDER BY handle").all() as SqlRow[])
      .map((row) => String(row.handle));
  }

  isHandleMuted(handle: string): boolean {
    return this.mutedHandles.has(handle.trim().toLowerCase());
  }

  /** Clear the reply/unread obligation without touching labels or classification. */
  markThreadHandled(threadId: string): CommsThread | null {
    const res = this.db
      .prepare("UPDATE threads SET unread_count = 0, needs_reply = 0, updated_at = ? WHERE id = ?")
      .run(Date.now(), threadId);
    return Number(res.changes) > 0 ? this.getThread(threadId) : null;
  }

  /** Unmute a thread and drop a muted_rule classification that the mute caused, with the reply it had waived. */
  unmuteThread(threadId: string): CommsThread | null {
    const res = this.db
      .prepare(
        `UPDATE threads SET muted = 0,
           needs_reply = CASE WHEN noise_kind = 'muted_rule' AND last_message_from_me = 0 THEN 1 ELSE needs_reply END,
           noise_kind = CASE WHEN noise_kind = 'muted_rule' THEN NULL ELSE noise_kind END,
           updated_at = ?
         WHERE id = ?`,
      )
      .run(Date.now(), threadId);
    return Number(res.changes) > 0 ? this.getThread(threadId) : null;
  }

  getActionRecord(by: { aid?: string; nonce?: string; idempotencyKey?: string }): ActionLedgerRecord | null {
    const [column, value] = by.aid !== undefined
      ? ["aid", by.aid]
      : by.nonce !== undefined
        ? ["nonce", by.nonce]
        : ["idempotency_key", by.idempotencyKey];
    if (value === undefined) return null;
    const row = this.db.prepare(`SELECT * FROM action_ledger WHERE ${column} = ?`).get(value) as SqlRow | undefined;
    if (!row) return null;
    return {
      aid: String(row.aid),
      nonce: String(row.nonce),
      idempotencyKey: row.idempotency_key === null || row.idempotency_key === undefined ? null : String(row.idempotency_key),
      payloadSha256: String(row.payload_sha256),
      action: String(row.action),
      receiptId: String(row.receipt_id),
      threadId: row.thread_id === null || row.thread_id === undefined ? null : String(row.thread_id),
      cardId: String(row.card_id),
      result: safeJsonParse<Record<string, unknown>>(row.result_json, {}),
      createdAt: Number(row.created_at),
    };
  }

  insertActionRecord(record: Omit<ActionLedgerRecord, "createdAt">): void {
    this.db
      .prepare(
        `INSERT INTO action_ledger
           (aid, nonce, idempotency_key, payload_sha256, action, receipt_id, thread_id, card_id, result_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.aid, record.nonce, record.idempotencyKey, record.payloadSha256, record.action,
        record.receiptId, record.threadId, record.cardId, JSON.stringify(record.result), Date.now(),
      );
  }

  private collectSelfHandleKeys(): Set<string> {
    const keys = new Set<string>(this.explicitSelfHandles);
    const rows = this.db
      .prepare("SELECT handle FROM routing_rules WHERE client_id = 'self_notes' AND handle IS NOT NULL")
      .all() as SqlRow[];
    for (const row of rows) {
      const h = String(row.handle ?? "").trim();
      if (!h) continue;
      keys.add(h.toLowerCase());
      for (const pk of phoneLookupKeys(h)) keys.add(pk);
    }
    return keys;
  }

  private isSelfHandle(handle: string, selfKeys: ReadonlySet<string>, channel?: ChannelId): boolean {
    const norm = normalizeHandleForMatch(handle, channel);
    if (norm && selfKeys.has(norm)) return true;
    for (const pk of phoneLookupKeys(handle)) {
      if (selfKeys.has(pk)) return true;
    }
    return false;
  }

  private ensureUnsortedClient(): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO clients (id, name, slug, repo_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("unsorted", "Unsorted", "unsorted", null, now, now);
  }

  private migrateDecisionValues(): void {
    this.withTransaction(() => {
      for (const legacy of ["needs_bryce_now", "needs_bryce_today"] as const) {
        const action = normalizeDecisionAction(legacy);
        this.db.prepare("UPDATE thread_decisions SET action = ? WHERE action = ?").run(action, legacy);
        this.db.prepare("UPDATE decision_feedback SET predicted_action = ? WHERE predicted_action = ?").run(action, legacy);
        this.db.prepare("UPDATE decision_feedback SET actual_action = ? WHERE actual_action = ?").run(action, legacy);
      }
      this.db.exec("UPDATE thread_decisions SET owner = 'owner' WHERE owner = 'bryce'");
    });
  }

  inTransaction<T>(fn: () => T): T {
    return this.withTransaction(fn);
  }

  private withTransaction<T>(fn: () => T): T {
    if (this.txOpen) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.txOpen = true;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.contactIndex = null;
      // SQLite ends the transaction itself after some errors, such as a full disk. A ROLLBACK would then hide that error.
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    } finally {
      this.txOpen = false;
    }
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  syncClientsFromConfig(clients: readonly ClientConfig[]): void {
    this.withTransaction(() => {
      for (const c of clients) {
        this.upsertClientInternal(c);
      }
      this.ensureUnsortedClient();
    });
  }

  upsertClient(client: ClientConfig): ClientRoute {
    return this.withTransaction(() => this.upsertClientInternal(client));
  }

  private upsertClientInternal(client: ClientConfig): ClientRoute {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO clients (id, name, slug, repo_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           slug = excluded.slug,
           repo_path = excluded.repo_path,
           updated_at = excluded.updated_at`,
      )
      .run(client.id, client.name, client.slug ?? null, client.repoPath ?? null, now, now);

    this.db.prepare("DELETE FROM routing_rules WHERE client_id = ?").run(client.id);
    const insertRule = this.db.prepare(
      `INSERT INTO routing_rules
         (id, client_id, channel, account_id, handle, handle_pattern, domain, title_pattern, external_thread_id, priority, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const rule of client.rules ?? []) {
      insertRule.run(
        `rr_${randomUUID()}`,
        client.id,
        rule.channel ?? null,
        rule.accountId ?? null,
        rule.handle ? normalizeHandleForMatch(rule.handle, rule.channel) : null,
        rule.handlePattern ?? null,
        rule.domain ? rule.domain.trim().toLowerCase() : null,
        rule.titlePattern ?? null,
        rule.externalThreadId ?? null,
        rule.priority ?? 100,
        now,
      );
    }

    return {
      id: client.id,
      name: client.name,
      slug: client.slug ?? null,
      repoPath: client.repoPath ?? null,
    };
  }

  getOrganizeSettings(): OrganizeSettings {
    const rules = new Map<string, RoutingRule[]>();
    const rows = this.db.prepare(`
      SELECT client_id, channel, account_id AS accountId, handle, handle_pattern AS handlePattern,
             domain, title_pattern AS titlePattern, external_thread_id AS externalThreadId, priority
      FROM routing_rules ORDER BY priority, created_at
    `).all();
    for (const { client_id, ...row } of rows) {
      const id = String(client_id);
      const group = rules.get(id) ?? [];
      group.push(Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)));
      rules.set(id, group);
    }
    return {
      clients: this.listClients().map(client => ({ ...client, rules: rules.get(client.id) ?? [] })),
      mutedHandles: [...this.configMutedHandles],
    };
  }

  listClients(): ClientRoute[] {
    const rows = this.db
      .prepare("SELECT id, name, slug, repo_path FROM clients ORDER BY CASE WHEN id = 'unsorted' THEN 1 ELSE 0 END, name ASC")
      .all() as SqlRow[];
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      slug: r.slug ? String(r.slug) : null,
      repoPath: r.repo_path ? String(r.repo_path) : null,
    }));
  }

  resolveClientId(input: {
    channel: ChannelId;
    accountId: string;
    externalThreadId: string;
    title: string;
    participantHandles: readonly string[];
  }): string {
    return this.resolveClientRoute(input).clientId;
  }

  private resolveClientRoute(input: {
    channel: ChannelId;
    accountId: string;
    externalThreadId: string;
    title: string;
    participantHandles: readonly string[];
  }): { clientId: string; multiClientAmbiguous: boolean } {
    const selfKeys = this.collectSelfHandleKeys();
    const rawParticipants = input.participantHandles.map((h) => h.trim()).filter(Boolean);
    const nonSelfRawParticipants = rawParticipants.filter(
      (h) => !this.isSelfHandle(h, selfKeys, input.channel),
    );
    const hasSelfParticipant = rawParticipants.length > nonSelfRawParticipants.length;

    const normalizedNonSelf = nonSelfRawParticipants
      .map((h) => normalizeHandleForMatch(h, input.channel))
      .filter(Boolean);
    const normalizedExternal = normalizeHandleForMatch(input.externalThreadId, input.channel);
    const externalIsSelf = this.isSelfHandle(input.externalThreadId, selfKeys, input.channel);

    const nonSelfHandles = new Set<string>(normalizedNonSelf);
    if (normalizedExternal && !externalIsSelf) {
      nonSelfHandles.add(normalizedExternal);
    }
    const nonSelfPhoneKeys = new Set<string>();
    for (const h of nonSelfRawParticipants) {
      for (const k of phoneLookupKeys(h)) nonSelfPhoneKeys.add(k);
    }
    if (!externalIsSelf) {
      for (const k of phoneLookupKeys(input.externalThreadId)) nonSelfPhoneKeys.add(k);
    }

    const rules = this.db
      .prepare("SELECT * FROM routing_rules ORDER BY priority ASC, created_at ASC")
      .all() as SqlRow[];

    const nonSelfRules = rules.filter((r) => String(r.client_id) !== "self_notes");
    const selfNoteRules = rules.filter((r) => String(r.client_id) === "self_notes");

    const matchesRule = (r: SqlRow, handles: ReadonlySet<string>, rawHandles: readonly string[], phoneKeys: ReadonlySet<string>): boolean => {
      if (r.channel && String(r.channel) !== input.channel) return false;
      if (r.account_id && String(r.account_id) !== input.accountId) return false;

      const hasMatcher = Boolean(
        r.external_thread_id || r.handle || r.domain || r.handle_pattern || r.title_pattern,
      );
      if (!hasMatcher) {
        return Boolean(r.account_id);
      }

      if (r.external_thread_id) {
        const expected = String(r.external_thread_id);
        if (
          expected === input.externalThreadId ||
          (input.channel === "slack" && input.externalThreadId.startsWith(`${expected}:`))
        ) {
          return true;
        }
      }
      if (r.handle) {
        const ruleHandle = String(r.handle);
        if (handles.has(ruleHandle)) return true;
        for (const pk of phoneLookupKeys(ruleHandle)) {
          if (phoneKeys.has(pk)) return true;
        }
      }
      if (r.domain) {
        const domain = String(r.domain).toLowerCase();
        for (const h of handles) {
          if (h.endsWith(`@${domain}`)) return true;
        }
      }
      if (r.handle_pattern) {
        try {
          const re = new RegExp(String(r.handle_pattern), "i");
          for (const h of rawHandles) {
            if (re.test(h)) return true;
          }
          if (!externalIsSelf && re.test(input.externalThreadId)) return true;
        } catch {
          return false;
        }
      }
      if (r.title_pattern) {
        try {
          const re = new RegExp(String(r.title_pattern), "i");
          if (re.test(input.title)) return true;
        } catch {
          return false;
        }
      }
      return false;
    };

    // 1. Evaluate non-self_notes rules first so the owner's email/phone never steals another thread.
    for (const r of nonSelfRules) {
      if (matchesRule(r, nonSelfHandles, nonSelfRawParticipants, nonSelfPhoneKeys)) {
        return { clientId: String(r.client_id), multiClientAmbiguous: false };
      }
    }

    // 2. Contact-level client resolution (cross-channel, aware of multi-client people).
    const matchedContacts = this.findContactsForHandles(
      input.channel,
      externalIsSelf ? nonSelfRawParticipants : [input.externalThreadId, ...nonSelfRawParticipants],
      selfKeys,
    );
    const contactClientIds = new Set<string>();
    for (const c of matchedContacts) {
      if (c.clientId && c.clientId !== "unsorted" && c.clientId !== "self_notes") {
        contactClientIds.add(c.clientId);
      }
      for (const extraCid of c.clientIds ?? []) {
        if (extraCid && extraCid !== "unsorted" && extraCid !== "self_notes") {
          contactClientIds.add(extraCid);
        }
      }
    }
    if (contactClientIds.size === 1) {
      return { clientId: [...contactClientIds][0]!, multiClientAmbiguous: false };
    }
    if (contactClientIds.size > 1) {
      const titleLower = input.title.toLowerCase();
      const clients = this.listClients().filter((c) => contactClientIds.has(c.id));
      const titleMatches = clients.filter((c) => {
        const name = c.name.toLowerCase();
        const slug = (c.slug ?? c.id).toLowerCase().replace(/_/g, " ");
        return (name.length >= 3 && titleLower.includes(name)) || (slug.length >= 3 && titleLower.includes(slug));
      });
      if (titleMatches.length === 1) {
        return { clientId: titleMatches[0]!.id, multiClientAmbiguous: false };
      }
      return { clientId: "unsorted", multiClientAmbiguous: true };
    }

    // 3. Only route to self_notes if explicitly matched by external_thread_id OR there are no other participants.
    for (const r of selfNoteRules) {
      if (r.channel && String(r.channel) !== input.channel) continue;
      if (r.account_id && String(r.account_id) !== input.accountId) continue;
      if (r.external_thread_id && String(r.external_thread_id) === input.externalThreadId) {
        return { clientId: "self_notes", multiClientAmbiguous: false };
      }
    }
    if (nonSelfRawParticipants.length === 0 && (hasSelfParticipant || externalIsSelf)) {
      const selfExists = this.db.prepare("SELECT 1 FROM clients WHERE id = 'self_notes'").get();
      if (selfExists) {
        return { clientId: "self_notes", multiClientAmbiguous: false };
      }
    }

    return { clientId: "unsorted", multiClientAmbiguous: false };
  }

  private findContactsForHandles(
    channel: ChannelId,
    rawHandles: readonly string[],
    selfKeys?: ReadonlySet<string>,
  ): CommsContact[] {
    const contactIds = new Set<string>();
    const byNorm = this.db.prepare(
      "SELECT contact_id FROM contact_identities WHERE normalized_handle = ?",
    );
    const idx = this.indexedContacts();
    for (const raw of rawHandles) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (selfKeys && this.isSelfHandle(trimmed, selfKeys, channel)) continue;
      const norm = normalizeHandleForMatch(trimmed, channel);
      if (norm) {
        for (const r of byNorm.all(norm) as SqlRow[]) {
          contactIds.add(String(r.contact_id));
        }
      }
      for (const key of lookupKeys(trimmed)) {
        for (const match of idx.get(key) ?? []) {
          contactIds.add(match.id);
        }
      }
    }
    const out: CommsContact[] = [];
    for (const cid of contactIds) {
      const c = this.getContactById(cid);
      if (c) out.push(c);
    }
    return out;
  }

  private findContactByNameOrHandle(
    channel: ChannelId,
    senderName: string,
    senderId?: string | null,
    clientId?: string | null,
  ): CommsContact | null {
    const handles = [senderId ?? "", senderName].filter((s) => s.trim().length > 0);
    const byHandle = this.findContactsForHandles(channel, handles);
    if (byHandle.length > 0) {
      return byHandle.find((c) => c.role) ?? byHandle[0]!;
    }
    const cleanName = senderName.trim();
    if (!cleanName || cleanName.toLowerCase() === "me" || cleanName.toLowerCase() === "unknown") {
      return null;
    }
    const rows = this.db
      .prepare("SELECT id, client_id, role FROM contacts WHERE lower(display_name) = lower(?)")
      .all(cleanName) as SqlRow[];
    if (rows.length === 0) return null;
    const preferred =
      (clientId ? rows.find((r) => String(r.client_id ?? "") === clientId) : undefined) ??
      rows.find((r) => Boolean(r.role)) ??
      rows[0];
    return preferred ? this.getContactById(String(preferred.id)) : null;
  }

  upsertContact(input: UpsertContactInput): CommsContact {
    const now = Date.now();
    const contactId = input.id ?? `ct_${randomUUID()}`;
    const extraClientIds = Array.from(
      new Set((input.clientIds ?? []).filter((cid) => Boolean(cid) && cid !== input.clientId)),
    );
    return this.withTransaction(() => {
      if (input.expectedUpdatedAt !== undefined) {
        const current = this.getContactById(contactId);
        if ((current?.updatedAt ?? null) !== input.expectedUpdatedAt) {
          throw new HubError(409, "contact_changed", "This contact changed. Reload the contact before saving.");
        }
        const owner = this.db.prepare("SELECT contact_id FROM contact_identities WHERE channel = ? AND normalized_handle = ?");
        for (const identity of input.identities) {
          const handle = normalizeHandleForMatch(identity.handle, identity.channel);
          const row = owner.get(identity.channel, handle);
          if (row && row.contact_id !== contactId) {
            throw new HubError(409, "handle_in_use", "That handle already belongs to another contact.");
          }
        }
      }
      this.db
        .prepare(
          `INSERT INTO contacts (id, display_name, client_id, role, role_title, extra_client_ids_json, do_not_contact, vip_hold, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             display_name = excluded.display_name,
             client_id = excluded.client_id,
             role = COALESCE(excluded.role, contacts.role),
             role_title = COALESCE(excluded.role_title, contacts.role_title),
             extra_client_ids_json = CASE
               WHEN excluded.extra_client_ids_json != '[]' THEN excluded.extra_client_ids_json
               ELSE contacts.extra_client_ids_json
             END,
             do_not_contact = excluded.do_not_contact,
             vip_hold = excluded.vip_hold,
             updated_at = excluded.updated_at`,
        )
        .run(
          contactId,
          input.displayName,
          input.clientId ?? null,
          input.role ?? null,
          input.roleTitle ?? null,
          JSON.stringify(extraClientIds),
          input.doNotContact ? 1 : 0,
          input.vipHold ? 1 : 0,
          now,
        );

      const upsertIdent = this.db.prepare(
        `INSERT INTO contact_identities (id, contact_id, channel, handle, normalized_handle, account_id, display_name)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel, normalized_handle) DO UPDATE SET
           contact_id = excluded.contact_id,
           handle = excluded.handle,
           account_id = excluded.account_id,
           display_name = excluded.display_name`,
      );
      for (const ident of input.identities) {
        const norm = normalizeHandleForMatch(ident.handle, ident.channel);
        if (!norm) continue;
        upsertIdent.run(
          `ci_${randomUUID()}`,
          contactId,
          ident.channel,
          ident.handle,
          norm,
          ident.accountId ?? null,
          ident.displayName ?? null,
        );
      }
      this.contactIndex = null;
      const contact = this.getContactById(contactId)!;
      this.releaseContactAlerts(contact);
      return contact;
    });
  }

  syncEdgeContacts(req: EdgeContactsSyncRequest): EdgeContactsSyncResponse {
    return this.withTransaction(() => {
      const now = Date.now();
      const upsertContact = this.db.prepare(`
        INSERT INTO contacts (id, display_name, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          display_name = excluded.display_name, updated_at = excluded.updated_at
      `);
      const upsertIdentity = this.db.prepare(`
        INSERT INTO contact_identities (id, contact_id, channel, handle, normalized_handle, display_name)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(channel, normalized_handle) DO UPDATE SET
          contact_id = excluded.contact_id, handle = excluded.handle, display_name = excluded.display_name
        WHERE contact_identities.contact_id = excluded.contact_id OR NOT EXISTS (
          SELECT 1 FROM contacts c WHERE c.id = contact_identities.contact_id
          AND (c.client_id IS NOT NULL OR c.role IS NOT NULL OR c.do_not_contact = 1 OR c.vip_hold = 1)
        )
      `);
      let identities = 0;
      for (const contact of req.contacts) {
        const hash = createHash("sha256").update(`${req.edgeId}:${contact.externalId}`).digest("hex");
        const id = `ct_edge_${hash.slice(0, 20)}`;
        const name = contact.displayName.trim();
        upsertContact.run(id, name, now);
        const seen = new Set<string>();
        const add = (handle: string, channels: string[]) => {
          for (const channel of channels) {
            const norm = normalizeHandleForMatch(handle, channel);
            const key = `${channel}:${norm}`;
            if (!norm || seen.has(key)) continue;
            seen.add(key);
            identities += Number(upsertIdentity.run(
              `ci_${randomUUID()}`, id, channel, handle.trim(), norm, name,
            ).changes);
          }
        };
        for (const phone of contact.phones) add(phone, ["imessage", "whatsapp", "calls"]);
        for (const email of contact.emails) add(email, ["gmail", "imessage"]);
      }
      this.contactIndex = null;
      const threadsUpdated = this.backfillContactNames(now);
      this.releaseContactAlerts();
      return { ok: true, synced: req.contacts.length, identities, threadsUpdated };
    });
  }

  private indexedContacts(): Map<string, ContactMatch[]> {
    if (this.contactIndex) return this.contactIndex;
    const index = new Map<string, ContactMatch[]>();
    const rows = this.db.prepare(`
      SELECT ci.handle, ci.channel, c.id, c.display_name
      FROM contact_identities ci JOIN contacts c ON c.id = ci.contact_id
    `).iterate();
    for (const row of rows) {
      const keys = lookupKeys(String(row.handle));
      if (!keys.length) continue;
      const match = {
        id: String(row.id), channel: String(row.channel),
        name: String(row.display_name), primaryKey: keys[0]!,
      };
      for (const key of keys) {
        const entries = index.get(key) ?? [];
        entries.push(match);
        index.set(key, entries);
      }
    }
    this.contactIndex = index;
    return index;
  }

  contactName(channel: string, handles: readonly string[]): string | null {
    return this.contactMatch(channel, handles)?.name ?? null;
  }

  private contactMatch(channel: string, handles: readonly string[]): ContactMatch | null {
    for (const handle of handles) {
      for (const key of lookupKeys(handle)) {
        const matches = this.indexedContacts().get(key)?.filter((m) => m.channel === channel);
        if (!matches?.length) continue;
        // Prefer an exact number. Never guess between people sharing a suffix.
        const exact = matches.filter((m) => m.primaryKey === key);
        const candidates = exact.length ? exact : matches;
        const first = candidates[0]!;
        if (candidates.every((m) => m.id === first.id)) return first;
        break;
      }
    }
    return null;
  }

  /**
   * The newest one-to-one chat the hub's contact naming rule gives to this contact. A person's name never counts, and a
   * chat that also holds someone else's address is not theirs.
   */
  latestThreadForContact(contactId: string, channel?: ChannelId): CommsThread | null {
    const rows = this.db.prepare(`
      SELECT t.*, COALESCE(t.source_title, t.title) AS shown_title,
             (SELECT sender_id FROM messages WHERE thread_id = t.id AND is_from_me = 0
              ORDER BY ts DESC, id DESC LIMIT 1) AS sender_id
      FROM threads t WHERE t.is_group = 0 AND ${LISTED_SQL} AND t.channel = COALESCE(?, t.channel)
      ORDER BY t.last_message_at DESC, t.id DESC
    `).all(channel ?? null) as SqlRow[];
    for (const row of rows) {
      const title = String(row.shown_title);
      const externalId = String(row.external_id);
      const isTheirs = (handle: string) => this.contactMatch(String(row.channel), [handle])?.id === contactId;
      const handles = [
        ...(isRawHandleTitle(title, externalId) ? [title] : []), String(row.sender_id ?? ""), externalId,
        ...safeJsonParse<string[]>(row.participant_handles_json, []),
      ].filter((handle) => !this.isOwnAddress(handle, String(row.account_id)));
      if (this.contactMatch(String(row.channel), handles)?.id === contactId && !this.alsoHolds(row, isTheirs)) {
        return this.getThread(String(row.id));
      }
    }
    return null;
  }

  isOwnAddress(handle: string, accountId?: string): boolean {
    return [...this.ownAddresses, accountId ?? ""].some((own) => isSameAddress(handle, own));
  }

  /**
   * True when a chat holds a phone number or email that is neither this person's nor the user's own. A hidden id does not
   * count: a normal chat can list the person's own one.
   */
  private alsoHolds(thread: SqlRow, isTheirs: (handle: string) => boolean): boolean {
    return this.savedPeople(thread).members.some((handle) => isConcreteAddress(handle) && !isTheirs(handle) &&
      !this.isOwnAddress(handle, String(thread.account_id)));
  }

  /** The newest one-to-one chat with an address, for each account that has one with messages in it. */
  findDirectThreads(channel: ChannelId, address: string): CommsThread[] {
    const rows = this.db.prepare(`
      SELECT * FROM threads t
      WHERE t.channel = ? AND t.is_group = 0
        AND (t.new_chat_address IS NULL OR EXISTS (SELECT 1 FROM messages WHERE thread_id = t.id))
      ORDER BY t.last_message_at DESC, t.id DESC
    `).all(channel) as SqlRow[];
    const byAccount = new Map<string, string>();
    for (const row of rows) {
      const accountId = String(row.account_id);
      if (byAccount.has(accountId)) continue;
      const peers = [String(row.external_id), ...safeJsonParse<string[]>(row.participant_handles_json, [])]
        .filter((handle) => addressKeys(handle).length > 0 && !this.isOwnAddress(handle, accountId));
      if (!peers.some((handle) => isSameAddress(handle, address))) continue;
      // WARNING: A chat that also holds someone else is not a chat with this person, whatever the channel calls it.
      if (this.alsoHolds(row, (h) => isSameAddress(h, address) || this.isSameContact(channel, h, address))) continue;
      // WARNING: An email thread can lose and gain people, and a reply would reach whoever wrote last.
      if (channel === "gmail" && peers.some((h) => h.includes("@") && !isSameAddress(h, address))) continue;
      byAccount.set(accountId, String(row.id));
    }
    return [...byAccount.values()].flatMap((id) => this.getThread(id) ?? []);
  }

  /** The chat that already uses this id, unless it is a new chat in which nobody has written yet. */
  chatInTheWay(channel: ChannelId, accountId: string, externalId: string): CommsThread | null {
    const thread = this.getThreadByExternal(channel, accountId, externalId);
    return thread && this.newChatAddress(thread.id) === null ? thread : null;
  }

  /**
   * The thread a first message is prepared in, before the channel knows the chat.
   * Null when another chat already uses the id, because a first message must never go into it.
   */
  openNewChat(input: {
    readonly channel: ChannelId; readonly accountId: string; readonly externalId: string; readonly address: string;
    readonly now: number;
  }): CommsThread | null {
    return this.withTransaction(() => {
      const { channel, accountId, externalId, address, now } = input;
      if (this.chatInTheWay(channel, accountId, externalId)) return null;
      const clientId = this.resolveClientId({
        channel, accountId, externalThreadId: externalId, title: address, participantHandles: [address],
      });
      this.db.prepare(`
        INSERT INTO threads (id, channel, account_id, external_id, client_id, title, participant_handles_json,
                             last_message_from_me, new_chat_address, first_chat_ids_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
        ON CONFLICT(channel, account_id, external_id) DO NOTHING
      `).run(`th_${randomUUID()}`, channel, accountId, externalId, clientId, address, JSON.stringify([address]),
        address, JSON.stringify([address]), now, now);
      return this.getThreadByExternal(channel, accountId, externalId)!;
    });
  }

  /** The address a thread was opened for, while nobody has written in it. Null for every other thread. */
  newChatAddress(threadId: string): string | null {
    const row = this.db.prepare(`
      SELECT new_chat_address FROM threads t
      WHERE id = ? AND NOT EXISTS (SELECT 1 FROM messages WHERE thread_id = t.id)
    `).get(threadId) as SqlRow | undefined;
    return row?.new_chat_address ? String(row.new_chat_address) : null;
  }

  /** Lists a new chat from the moment its first message is sent, so a send that hangs stays visible. */
  listNewChat(threadId: string, now: number): void {
    this.db.prepare(`
      UPDATE threads SET last_message_at = ? WHERE id = ? AND new_chat_address IS NOT NULL AND last_message_at = 0
    `).run(now, threadId);
  }

  /** A queued message counts however old it is: it still leaves when its worker comes back. */
  countFirstMessages(channel: ChannelId, accountId: string, sinceTs: number): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM outbox
      WHERE channel = ? AND account_id = ?
        AND (state = 'queued' OR (updated_at >= ? AND state IN ('dispatching', 'sent', 'uncertain')))
        AND json_extract(options_json, '$.newChatTo') IS NOT NULL
    `).get(channel, accountId, sinceTs) as SqlRow;
    return Number(row.count);
  }

  findStartedSend(threadId: string, excludeDraftId: string | null): { draftId: string; state: string } | null {
    const row = this.db.prepare(`
      SELECT draft_id, state FROM outbox
      WHERE thread_id = ? AND draft_id IS NOT ? AND state IN ('queued', 'dispatching', 'sent', 'uncertain')
      ORDER BY updated_at DESC LIMIT 1
    `).get(threadId, excludeDraftId) as SqlRow | undefined;
    return row ? { draftId: String(row.draft_id), state: String(row.state) } : null;
  }

  /** Gives a new chat the id its channel uses for it, and keeps the hidden ids the channel confirmed for the person. */
  adoptNewChat(threadId: string, result: Pick<AdapterSendResult, "externalThreadId" | "recipientIds">): void {
    this.withTransaction(() => {
      const row = this.db.prepare("SELECT * FROM threads WHERE id = ? AND first_chat_ids_json IS NOT NULL")
        .get(this.getThread(threadId)?.id ?? threadId) as SqlRow | undefined;
      if (!row) return;
      const recipients = result.recipientIds ?? [];
      // A channel may vouch for its own hidden ids, never for another phone number or email.
      const confirmed = recipients.filter((id) => id.trim() && !isConcreteAddress(id));
      row.first_chat_ids_json = JSON.stringify([...new Set([...firstChatIds(row), ...confirmed])]);
      this.db.prepare("UPDATE threads SET first_chat_ids_json = ? WHERE id = ?").run(row.first_chat_ids_json, String(row.id));
      const externalId = result.externalThreadId;
      if (externalId && row.new_chat_address && row.external_id !== externalId &&
          this.mayJoinNewChat(row, externalId, { isGroup: false, members: recipients, names: [] })) {
        this.joinNewChat(row, externalId);
      }
    });
  }

  /**
   * Joins a chat the channel reports to the thread its first message was prepared in.
   * Returns the address of that first message when the reported chat is not its own, so the two must stay apart.
   */
  private joinReportedChat(ev: Extract<InboundEvent, { kind: "message.upserted" }>): string | null {
    const opened = this.db.prepare(
      "SELECT * FROM threads WHERE channel = ? AND account_id = ? AND new_chat_address IS NOT NULL",
    ).all(ev.channel, ev.accountId) as SqlRow[];
    const externalId = ev.thread.externalId;
    if (!opened.length || opened.some((row) => row.external_id === externalId)) return null;

    const message = this.db.prepare(
      "SELECT thread_id FROM messages WHERE channel = ? AND account_id = ? AND external_id IN (?, ?)",
    ).get(ev.channel, ev.accountId, ev.message.externalId, ev.sentExternalId ?? null) as SqlRow | undefined;
    const names = ev.message.isFromMe ? [] : [ev.message.sender];
    const members = chatMembers(externalId, [
      ...(ev.thread.participantHandles ?? []), ...(!ev.message.isFromMe && ev.message.senderId ? [ev.message.senderId] : []),
    ]);
    const match = opened.find((row) => row.id === message?.thread_id) ?? opened.find((row) =>
      !ev.thread.isGroup && [...members, ...names].some((handle) => firstChatIds(row).some((id) => isSameId(handle, id))) &&
      (ev.channel !== "gmail" || this.isFirstEmail(ev, String(row.id))));
    if (!match) return null;
    if (!this.mayJoinNewChat(match, externalId, { isGroup: ev.thread.isGroup, members, names })) {
      return String(match.new_chat_address);
    }
    this.joinNewChat(match, externalId);
    return null;
  }

  /**
   * THE JOIN RULE: a new chat may join an existing one only if every concrete address in it belongs to the person it was
   * opened for or to the user's own accounts, and at least one is that person's. An unknown or unreadable participant
   * means no join.
   *
   * WARNING: Every way to tie a first chat to a channel's chat, and every later send in it, must ask this function.
   * Otherwise a message for one person also reaches someone else.
   */
  private holdsOnlyPerson(opened: SqlRow, chats: readonly ChatPeople[]): boolean {
    const channel = String(opened.channel);
    const ids = firstChatIds(opened);
    const isTheirs = (handle: string) =>
      ids.some((id) => isSameId(handle, id)) || this.isSameContact(channel, handle, ids[0]!);
    const isAllowed = (handle: string) => isTheirs(handle) || this.isOwnAddress(handle, String(opened.account_id));
    const members = chats.flatMap((chat) => chat.members);
    // A name can only speak against the join, because a hidden id or a real name in it proves nothing.
    const named = chats.flatMap((chat) => chat.names).filter(isConcreteAddress);
    return !chats.some((chat) => chat.isGroup) && members.some(isTheirs) && [...members, ...named].every(isAllowed);
  }

  private savedPeople(thread: SqlRow): ChatPeople {
    const senders = this.db.prepare("SELECT DISTINCT sender, sender_id FROM messages WHERE thread_id = ? AND is_from_me = 0")
      .all(String(thread.id)) as SqlRow[];
    return {
      isGroup: Boolean(thread.is_group),
      members: chatMembers(String(thread.external_id), [
        ...safeJsonParse<string[]>(thread.participant_handles_json, []),
        ...senders.flatMap((row) => row.sender_id ? [String(row.sender_id)] : []),
      ]),
      // An email's title is its subject, not a person.
      names: [...(thread.channel === "gmail" ? [] : [String(thread.source_title ?? thread.title)]),
        ...senders.map((row) => String(row.sender))],
    };
  }

  private mayJoinNewChat(opened: SqlRow, externalId: string, reported: ChatPeople): boolean {
    const known = this.db.prepare("SELECT * FROM threads WHERE channel = ? AND account_id = ? AND external_id = ?")
      .get(String(opened.channel), String(opened.account_id), externalId) as SqlRow | undefined;
    const joins = this.holdsOnlyPerson(opened, [...(known ? [this.savedPeople(known)] : []), reported]);
    const threadId = String(opened.id);
    if (!joins && !this.reportedMismatches.has(threadId)) {
      this.reportedMismatches.add(threadId);
      console.error(`comms-hub: ${String(opened.channel)} reported a new chat as a group, as someone else's chat or with someone the hub cannot identify, so new chat ${threadId} stays separate`);
    }
    return joins;
  }

  /** The address a chat was opened for, when that person is no longer the only one in it. Null for every other chat. */
  outgrownFirstChat(threadId: string): string | null {
    const row = this.db.prepare("SELECT * FROM threads WHERE id = ? AND first_chat_ids_json IS NOT NULL")
      .get(threadId) as SqlRow | undefined;
    return row && !this.holdsOnlyPerson(row, [this.savedPeople(row)]) ? firstChatIds(row)[0]! : null;
  }

  /** Both full addresses are saved on one contact. A match on a number's last digits is not enough here. */
  private isSameContact(channel: string, a: string, b: string): boolean {
    const id = this.contactMatch(channel, [a])?.id;
    if (!id || this.contactMatch(channel, [b])?.id !== id) return false;
    const saved = this.getContactById(id)?.identities ?? [];
    return [a, b].every((address) => saved.some((identity) => isSameAddress(identity.handle, address)));
  }

  /** One person can have many email threads, so an address alone does not say which one the first message opened. */
  private isFirstEmail(ev: Extract<InboundEvent, { kind: "message.upserted" }>, threadId: string): boolean {
    return this.newChatAddress(threadId) !== null &&
      !this.getThreadByExternal(ev.channel, ev.accountId, ev.thread.externalId) &&
      (ev.message.isFromMe || !this.findStartedSend(threadId, null));
  }

  private joinNewChat(opened: SqlRow, externalId: string): void {
    const from = String(opened.id);
    const channel = String(opened.channel);
    const accountId = String(opened.account_id);
    const reported = this.db.prepare(`
      SELECT id, participant_handles_json, first_chat_ids_json FROM threads
      WHERE channel = ? AND account_id = ? AND external_id = ?
    `)
      .get(channel, accountId, externalId) as SqlRow | undefined;
    const drafts = this.db.prepare("SELECT draft_id, text, attachment_ids_json FROM outbox WHERE thread_id = ?")
      .all(from) as SqlRow[];
    // WARNING: The duplicate check compares keys built from the chat id, so earlier sends must carry the new one.
    for (const draft of drafts) {
      this.db.prepare(`
        UPDATE outbox SET dup_key = ?,
          external_thread_id = CASE WHEN state IN ('prepared', 'queued') THEN ? ELSE external_thread_id END
        WHERE draft_id = ?
      `).run(computeDupKey({
        channel, accountId, externalThreadId: externalId, text: String(draft.text),
        files: this.fileKeys(safeJsonParse<string[]>(draft.attachment_ids_json, [])),
      }), externalId, String(draft.draft_id));
    }
    if (!reported) {
      this.db.prepare("UPDATE threads SET external_id = ?, new_chat_address = NULL WHERE id = ?").run(externalId, from);
      return;
    }
    const to = String(reported.id);
    // WARNING: The channel may know this chat by a hidden id only. Without the address, the next draft would open it again.
    const handles = new Set([
      ...safeJsonParse<string[]>(reported.participant_handles_json, []), String(opened.new_chat_address),
    ]);
    const ids = new Set([...firstChatIds(opened), ...firstChatIds(reported)]);
    this.db.prepare("UPDATE threads SET participant_handles_json = ?, first_chat_ids_json = ? WHERE id = ?")
      .run(JSON.stringify([...handles]), JSON.stringify([...ids]), to);
    this.db.prepare(`
      UPDATE messages_fts SET thread_id = ? WHERE rowid IN (
        SELECT f.fts_rowid FROM messages_fts_map f JOIN messages m ON m.id = f.message_id WHERE m.thread_id = ?)
    `).run(to, from);
    for (const table of ["messages", "outbox", "gate_audit", "decision_feedback", "thread_aliases", "contractor_drafts", "contractor_files"]) {
      this.db.prepare(`UPDATE ${table} SET thread_id = ? WHERE thread_id = ?`).run(to, from);
    }
    const now = Date.now();
    const fromClaim = this.db.prepare("SELECT expires_at FROM thread_claims WHERE thread_id = ?").get(from) as SqlRow | undefined;
    const toClaim = this.db.prepare("SELECT expires_at FROM thread_claims WHERE thread_id = ?").get(to) as SqlRow | undefined;
    if (fromClaim) {
      const fromExp = Number(fromClaim.expires_at ?? 0);
      const toExp = toClaim ? Number(toClaim.expires_at ?? 0) : 0;
      const fromActive = fromExp > now;
      const toActive = toExp > now;
      if (!toClaim || (fromActive && (!toActive || fromExp > toExp))) {
        if (toClaim) this.db.prepare("DELETE FROM thread_claims WHERE thread_id = ?").run(to);
        this.db.prepare("UPDATE thread_claims SET thread_id = ? WHERE thread_id = ?").run(to, from);
      }
    }
    this.db.prepare("DELETE FROM threads WHERE id = ?").run(from);
    this.db.prepare("INSERT INTO thread_aliases (id, thread_id) VALUES (?, ?)").run(from, to);
  }

  getContactById(contactId: string): CommsContact | null {
    const row = this.db
      .prepare("SELECT * FROM contacts WHERE id = ?")
      .get(contactId) as SqlRow | undefined;
    if (!row) return null;
    const idents = this.db
      .prepare("SELECT * FROM contact_identities WHERE contact_id = ? ORDER BY channel, handle")
      .all(contactId) as SqlRow[];
    const extraClientIds = safeJsonParse<string[]>(row.extra_client_ids_json, []);
    const primaryClientId = row.client_id ? String(row.client_id) : null;
    const clientIds = Array.from(
      new Set([...(primaryClientId ? [primaryClientId] : []), ...extraClientIds]),
    );
    return {
      id: String(row.id),
      displayName: String(row.display_name),
      clientId: primaryClientId,
      ...(clientIds.length > 0 ? { clientIds } : {}),
      role: row.role ? (String(row.role) as ContactRole) : null,
      roleTitle: row.role_title ? String(row.role_title) : null,
      doNotContact: Number(row.do_not_contact) === 1,
      vipHold: Number(row.vip_hold) === 1,
      identities: idents.map((i) => ({
        channel: String(i.channel),
        handle: String(i.handle),
        accountId: i.account_id ? String(i.account_id) : null,
        displayName: i.display_name ? String(i.display_name) : null,
      })),
      updatedAt: Number(row.updated_at),
    };
  }

  listContacts(): CommsContact[] {
    const rows = this.db
      .prepare("SELECT * FROM contacts ORDER BY display_name ASC")
      .all() as SqlRow[];
    const identRows = this.db
      .prepare("SELECT * FROM contact_identities ORDER BY channel, handle")
      .all() as SqlRow[];
    const byContact = new Map<string, ContactIdentity[]>();
    for (const i of identRows) {
      const cid = String(i.contact_id);
      const list = byContact.get(cid) ?? [];
      list.push({
        channel: String(i.channel),
        handle: String(i.handle),
        accountId: i.account_id ? String(i.account_id) : null,
        displayName: i.display_name ? String(i.display_name) : null,
      });
      byContact.set(cid, list);
    }
    return rows.map((r) => {
      const extraClientIds = safeJsonParse<string[]>(r.extra_client_ids_json, []);
      const primaryClientId = r.client_id ? String(r.client_id) : null;
      const clientIds = Array.from(
        new Set([...(primaryClientId ? [primaryClientId] : []), ...extraClientIds]),
      );
      return {
        id: String(r.id),
        displayName: String(r.display_name),
        clientId: primaryClientId,
        ...(clientIds.length > 0 ? { clientIds } : {}),
        role: r.role ? (String(r.role) as ContactRole) : null,
        roleTitle: r.role_title ? String(r.role_title) : null,
        doNotContact: Number(r.do_not_contact) === 1,
        vipHold: Number(r.vip_hold) === 1,
        identities: byContact.get(String(r.id)) ?? [],
        updatedAt: Number(r.updated_at),
      };
    });
  }

  findContactsForThread(thread: Pick<CommsThread, "channel" | "externalId" | "participantHandles">): CommsContact[] {
    const handles = new Set<string>();
    const extNorm = normalizeHandleForMatch(thread.externalId, thread.channel);
    if (extNorm) handles.add(extNorm);
    for (const h of thread.participantHandles) {
      const n = normalizeHandleForMatch(h, thread.channel);
      if (n) handles.add(n);
    }
    if (handles.size === 0) return [];

    const contactIds = new Set<string>();
    // Include all aliases when checking holds, even if a display match is ambiguous.
    for (const handle of [thread.externalId, ...thread.participantHandles]) {
      for (const key of phoneLookupKeys(handle)) {
        for (const match of this.indexedContacts().get(key) ?? []) contactIds.add(match.id);
      }
    }
    const stmt = this.db.prepare(
      "SELECT contact_id FROM contact_identities WHERE normalized_handle = ?",
    );
    for (const h of handles) {
      const rows = stmt.all(h) as SqlRow[];
      for (const r of rows) {
        contactIds.add(String(r.contact_id));
      }
    }
    const contacts: CommsContact[] = [];
    for (const cid of contactIds) {
      const c = this.getContactById(cid);
      if (c) contacts.push(c);
    }
    return contacts;
  }

  /** Null when the message already has exactly these labels. */
  private changeMessageLabels(id: string, added: readonly string[] = [], removed: readonly string[] = []): CommsMessage | null {
    const { extra } = this.getMessageById(id)!;
    const before = Array.isArray(extra?.labelIds) ? extra.labelIds.map(String) : [];
    const after = [...new Set([...before.filter((label) => !removed.includes(label)), ...added])];
    if (after.length === before.length && after.every((label) => before.includes(label))) return null;
    this.db.prepare("UPDATE messages SET extra_json = ? WHERE id = ?").run(JSON.stringify({ ...extra, labelIds: after }), id);
    return this.getMessageById(id);
  }

  /** Differs after anything the hub hears about this email conversation, so an answer from before that can be told apart. */
  mailRevision({ accountId, externalId }: Pick<CommsThread, "accountId" | "externalId">): string {
    return `${this.mailHistoryLosses}:${this.mailReports.get(JSON.stringify([accountId, externalId])) ?? 0}`;
  }

  private noteMailReport(accountId: string, externalThreadId: string): void {
    const key = JSON.stringify([accountId, externalThreadId]);
    this.mailReports.set(key, (this.mailReports.get(key) ?? 0) + 1);
  }

  /** WARNING: Contractors can see the conversation from here on. Call it only after its labels were read from Gmail. */
  setMailCurrent(threadId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO temp.current_mail (thread_id) VALUES (?)").run(threadId);
  }

  /** Contractors cannot see this conversation, or any email conversation, until it is read from Gmail again. */
  forgetCurrentMail(thread?: CommsThread): void {
    if (thread) this.noteMailReport(thread.accountId, thread.externalId);
    else this.mailHistoryLosses += 1;
    this.db.prepare("DELETE FROM temp.current_mail WHERE thread_id = COALESCE(?, thread_id)").run(thread?.id ?? null);
  }

  /** The shared email conversations that stay hidden until they are read from Gmail. */
  listSharedMailToRead(): CommsThread[] {
    const rows = this.db.prepare(`
      SELECT DISTINCT t.id FROM contractor_grants g
      JOIN contractor_people p ON p.id = g.person_id AND p.removed_at IS NULL
      JOIN threads t ON t.id = g.thread_id AND t.channel = 'gmail' AND g.visible_from = 0
      WHERE t.id NOT IN (SELECT thread_id FROM temp.current_mail)
    `).all() as SqlRow[];
    return rows.flatMap(({ id }) => this.getThread(String(id)) ?? []);
  }

  listExternalMessages(threadId: string): { readonly externalId: string; readonly deleted: boolean }[] {
    return (this.db.prepare("SELECT external_id, deleted FROM messages WHERE thread_id = ?").all(threadId) as SqlRow[])
      .map((row) => ({ externalId: String(row.external_id), deleted: Number(row.deleted) === 1 }));
  }

  /** Takes over what the channel says now about the messages the hub holds. */
  refreshMessageExtras(thread: CommsThread, messages: readonly CommsMessage[]): void {
    this.noteMailReport(thread.accountId, thread.externalId);
    this.withTransaction(() => {
      let draftChanged = false;
      for (const { externalId, extra } of messages) {
        const row = this.findExternalMessage(thread.channel, thread.accountId, externalId);
        if (!row || !extra) continue;
        const previous = this.getMessageById(String(row.id))!.extra;
        if (Array.isArray(extra.labelIds) && extra.labelIds.includes("DRAFT") !==
            (Array.isArray(previous?.labelIds) && previous.labelIds.includes("DRAFT"))) draftChanged = true;
        this.db.prepare("UPDATE messages SET extra_json = ? WHERE id = ?")
          .run(JSON.stringify({ ...previous, ...extra }), String(row.id));
      }
      if (draftChanged) this.refreshMailSummary(thread.id);
    });
  }

  /** Every message of the conversation that the hub holds gets the label. */
  labelThread({ id: threadId, accountId, externalId }: CommsThread, label: string): CommsMessage[] {
    this.noteMailReport(accountId, externalId);
    return this.withTransaction(() => (this.db.prepare("SELECT id FROM messages WHERE thread_id = ?").all(threadId) as SqlRow[])
      .flatMap(({ id }) => this.changeMessageLabels(String(id), [label]) ?? []));
  }

  ingestEvent(ev: InboundEvent, options?: { live: boolean }): IngestResult {
    return this.withTransaction(() => {
      if (ev.cursor) {
        this.setCursorInternal(ev.channel, ev.accountId, ev.cursor);
      }

      if (ev.kind === "history.lost") {
        this.mailHistoryLosses += 1;
        this.db.prepare(`DELETE FROM temp.current_mail
          WHERE thread_id IN (SELECT id FROM threads WHERE channel = ? AND account_id = ?)`).run(ev.channel, ev.accountId);
        return { kind: "noop", thread: null };
      }
      if (ev.channel === "gmail") {
        this.noteMailReport(ev.accountId, ev.kind === "message.upserted" ? ev.thread.externalId : ev.externalThreadId);
      }

      if (ev.kind === "message.upserted") {
        const labels = ev.message.extra?.labelIds;
        const draft = ev.channel === "gmail" && Array.isArray(labels) && labels.includes("DRAFT");
        const privateNote = ev.message.extra?.private === true;
        const keptApart = this.joinReportedChat(ev);
        if (keptApart) {
          const participantHandles = ev.thread.participantHandles?.filter((handle) => !isSameAddress(handle, keptApart));
          ev = { ...ev, thread: { ...ev.thread, participantHandles } };
        }
        const now = Date.now();
        const alreadyListed = this.db
          .prepare("SELECT thread_id FROM messages WHERE channel = ? AND account_id = ? AND sent_external_id = ?")
          .get(ev.channel, ev.accountId, ev.message.externalId) as SqlRow | undefined;
        if (alreadyListed) return { kind: "noop", thread: this.getThread(String(alreadyListed.thread_id)) };
        const existingMsg = this.findMessageOrItsSentCopy(ev);
        const namedThread = this.db
          .prepare(
            "SELECT * FROM threads WHERE channel = ? AND account_id = ? AND external_id = ?",
          )
          .get(ev.channel, ev.accountId, ev.thread.externalId) as SqlRow | undefined;
        // Slack files a reply written in a channel under its own thread. It stays where it was written.
        const homeThread = existingMsg && existingMsg.thread_id !== namedThread?.id
          ? (this.db.prepare("SELECT * FROM threads WHERE id = ?").get(String(existingMsg.thread_id)) as SqlRow | undefined)
          : undefined;
        const existingThread = homeThread ?? namedThread;

        let threadId: string;
        if (!existingThread) {
          threadId = `th_${randomUUID()}`;
          const clientId = this.resolveClientId({
            channel: ev.channel,
            accountId: ev.accountId,
            externalThreadId: ev.thread.externalId,
            title: ev.thread.title,
            participantHandles: ev.thread.participantHandles,
          });
          this.db
            .prepare(
              `INSERT INTO threads (
                 id, channel, account_id, external_id, client_id, title, is_group,
                 participant_handles_json, last_message_at, last_message_preview,
                 last_message_sender, last_message_from_me, needs_reply, unread_count,
                 snoozed_until, muted, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              threadId,
              ev.channel,
              ev.accountId,
              ev.thread.externalId,
              clientId,
              ev.thread.title || ev.thread.externalId,
              ev.thread.isGroup ? 1 : 0,
              JSON.stringify(ev.thread.participantHandles ?? []),
              ev.thread.lastMessageAt ?? ev.message.ts,
              makePreview(ev.message.text, ev.channel, ev.message.extra),
              ev.message.sender,
              ev.message.isFromMe ? 1 : 0,
              ev.message.isFromMe ? 0 : 1,
              ev.thread.unreadCount ?? (ev.message.isFromMe ? 0 : 1),
              null,
              0,
              now,
              now,
            );
        } else {
          threadId = String(existingThread.id);
        }
        if (existingThread && !homeThread && !draft) {
          const mergedParticipants = Array.from(
            new Set([
              ...safeJsonParse<string[]>(existingThread.participant_handles_json, []),
              ...(ev.thread.participantHandles ?? []),
            ]),
          );
          const previousTitle = String(existingThread.source_title ?? existingThread.title);
          const keepName = !isRawHandleTitle(previousTitle, ev.thread.externalId) &&
            isRawHandleTitle(ev.thread.title, ev.thread.externalId);
          // A locally recorded send echoes the resolved title. Keep its original handle.
          const echoedTitle = ev.message.isFromMe && ev.thread.title === existingThread.title;
          const nextTitle = keepName || echoedTitle ? previousTitle : ev.thread.title || previousTitle;
          this.db
            .prepare(
              `UPDATE threads SET
                 title = ?, source_title = NULL,
                 is_group = ?,
                 participant_handles_json = ?,
                 updated_at = ?
               WHERE id = ?`,
            )
            .run(
              nextTitle,
              ev.thread.isGroup ? 1 : 0,
              JSON.stringify(mergedParticipants),
              now,
              threadId,
            );
        }

        const msgId = existingMsg ? String(existingMsg.id) : `msg_${randomUUID()}`;
        const created = !existingMsg;

        if (created) {
          this.db
            .prepare(
              `INSERT INTO messages (
                 id, channel, account_id, external_id, thread_id, sender, sender_id,
                 is_from_me, ts, text, subject, reply_to_json, edits_json, deleted,
                 reactions_json, attachments_json, truncated, more, extra_json
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              msgId,
              ev.channel,
              ev.accountId,
              ev.message.externalId,
              threadId,
              ev.message.sender,
              ev.message.senderId ?? null,
              ev.message.isFromMe ? 1 : 0,
              ev.message.ts,
              ev.message.text,
              ev.message.subject ?? null,
              ev.message.replyTo ? JSON.stringify(ev.message.replyTo) : null,
              JSON.stringify(ev.message.edits ?? []),
              ev.message.deleted ? 1 : 0,
              JSON.stringify(ev.message.reactions ?? []),
              JSON.stringify(ev.message.attachments ?? []),
              ev.message.truncated ? 1 : 0,
              ev.message.more ?? null,
              ev.message.extra ? JSON.stringify(ev.message.extra) : null,
            );
        } else {
          if (ev.partial) {
            const edits = safeJsonParse<CommsMessage["edits"]>(existingMsg.edits_json, []);
            ev = { ...ev, message: {
              ...ev.message, edits,
              text: edits.length ? String(existingMsg.text ?? "") : ev.message.text,
              deleted: Number(existingMsg.deleted) === 1,
              reactions: safeJsonParse<CommsMessage["reactions"]>(existingMsg.reactions_json, []),
            } };
          }
          this.db
            .prepare(
              `UPDATE messages SET
                 sender = ?,
                 sender_id = ?,
                 is_from_me = ?,
                 ts = ?,
                 text = ?,
                 subject = ?,
                 reply_to_json = ?,
                 edits_json = ?,
                 deleted = ?,
                 reactions_json = ?,
                 attachments_json = ?,
                 truncated = ?,
                 more = ?,
                 extra_json = ?
               WHERE id = ?`,
            )
            .run(
              ev.message.sender,
              ev.message.senderId ?? null,
              ev.message.isFromMe ? 1 : 0,
              ev.message.ts,
              ev.message.text,
              ev.message.subject ?? null,
              ev.message.replyTo ? JSON.stringify(ev.message.replyTo) : null,
              JSON.stringify(ev.message.edits ?? []),
              ev.message.deleted ? 1 : 0,
              JSON.stringify(ev.message.reactions ?? []),
              JSON.stringify(ev.message.attachments ?? []),
              ev.message.truncated ? 1 : 0,
              ev.message.more ?? null,
              ev.message.extra ? JSON.stringify(ev.message.extra) : null,
              msgId,
            );
        }
        if (ev.sentExternalId && ev.sentExternalId !== ev.message.externalId) {
          this.db.prepare("UPDATE messages SET external_id = ?, sent_external_id = ? WHERE id = ?")
            .run(ev.message.externalId, ev.sentExternalId, msgId);
        }

        // History imports use the same upsert but must never wake proactive consumers.
        if (options?.live && created && !ev.message.isFromMe && !ev.message.deleted) {
          this.db.prepare("INSERT INTO inbound_receipts(message_id, channel, received_at) VALUES (?, ?, ?)")
            .run(msgId, ev.channel, now);
        }

        const nextTranscripts = (ev.message.attachments ?? [])
          .map((a) => a.transcript ?? "")
          .filter(Boolean)
          .join("\n");
        const nextFtsText = ev.message.deleted ? "" : ev.message.text;
        const ftsChanged =
          created ||
          String(existingMsg.sender ?? "") !== ev.message.sender ||
          String(existingMsg.subject ?? "") !== (ev.message.subject ?? "") ||
          (Number(existingMsg.deleted ?? 0) === 1 ? "" : String(existingMsg.text ?? "")) !== nextFtsText ||
          safeJsonParse<CommsAttachment[]>(existingMsg.attachments_json, [])
            .map((a) => a.transcript ?? "")
            .filter(Boolean)
            .join("\n") !== nextTranscripts;

        if (ftsChanged) {
          this.upsertMessageFts(
            msgId,
            threadId,
            ev.channel,
            ev.message.sender,
            ev.message.subject ?? "",
            nextFtsText,
            nextTranscripts,
            { isNew: created },
          );
        }

        for (const att of ev.message.attachments ?? []) {
          this.db
            .prepare(
              `INSERT INTO attachments (
                 id, message_id, external_id, name, mime, size, sha256, storage_path,
                 transcript, transcript_status, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 message_id = excluded.message_id,
                 external_id = excluded.external_id,
                 name = CASE WHEN attachments.storage_path IS NULL THEN excluded.name ELSE attachments.name END,
                 mime = CASE WHEN attachments.storage_path IS NULL THEN excluded.mime ELSE attachments.mime END,
                 size = CASE WHEN attachments.storage_path IS NULL THEN excluded.size ELSE attachments.size END,
                 transcript = COALESCE(excluded.transcript, attachments.transcript),
                 transcript_status = excluded.transcript_status`,
            )
            .run(
              att.id,
              msgId,
              att.externalId ?? null,
              att.name ?? null,
              att.mime ?? null,
              att.size ?? null,
              null,
              null,
              att.transcript ?? null,
              att.transcriptStatus ?? "none",
              now,
            );
        }

        this.refreshThreadSummary(threadId, {
          incrementUnread: Boolean(existingThread && created && !draft && !privateNote && !ev.message.isFromMe),
          explicitUnreadCount: homeThread || draft || privateNote ? undefined : ev.thread.unreadCount,
        });

        const thread = this.getThread(threadId);
        const message = this.getMessageById(msgId, thread) ?? undefined;
        return { kind: created ? "created" : "updated", thread, message };
      }

      if (ev.kind === "message.reactions") {
        const row = this.findExternalMessage(ev.channel, ev.accountId, ev.externalMessageId);
        const message = row && this.setMessageReactions(String(row.id), ev.reactions);
        return message ? { kind: "reaction", thread: this.getThread(message.threadId), message } : { kind: "noop", thread: null };
      }

      if (ev.kind === "message.labels") {
        const row = this.findExternalMessage(ev.channel, ev.accountId, ev.externalMessageId);
        const message = row && this.changeMessageLabels(String(row.id), ev.added, ev.removed);
        if (message && ev.channel === "gmail" && (ev.added?.includes("DRAFT") || ev.removed?.includes("DRAFT"))) {
          this.refreshMailSummary(message.threadId);
          return { kind: "updated", thread: this.getThread(message.threadId), message };
        }
        return message ? { kind: "labels", thread: this.getThread(message.threadId), message } : { kind: "noop", thread: null };
      }

      if (ev.kind === "message.reaction" || ev.kind === "message.edited") {
        const row = this.findExternalMessage(ev.channel, ev.accountId, ev.externalMessageId);
        if (!row) return { kind: "noop", thread: null };
        const before = this.getMessageById(String(row.id));
        const message = ev.kind === "message.edited"
          // A re-sync replays old edits, and a backfill sends the newest first.
          ? before && Math.max(0, ...before.edits.map((e) => e.ts ?? 0)) >= ev.ts ? before : this.applyMessageEdit(String(row.id), ev.text, ev.ts)
          : this.updateMessageReaction(String(row.id), ev.reaction, Boolean(ev.removed));
        if (!message || !before || JSON.stringify(message) === JSON.stringify(before)) return { kind: "noop", thread: null };
        return {
          kind: ev.kind === "message.edited" ? "updated" : "reaction",
          thread: this.getThread(message.threadId),
          message,
        };
      }

      if (ev.kind === "message.deleted") {
        const msgRow = this.findExternalMessage(ev.channel, ev.accountId, ev.externalMessageId);
        if (!msgRow) return this.removeReactionByExternalId(ev);
        const msgId = String(msgRow.id);
        const threadId = String(msgRow.thread_id);
        this.db.prepare("UPDATE messages SET deleted = 1 WHERE id = ?").run(msgId);
        this.deleteMessageFts(msgId);
        this.refreshThreadSummary(threadId, {});
        const thread = this.getThread(threadId);
        return {
          kind: "deleted",
          thread,
          message: this.getMessageById(msgId, thread) ?? undefined,
        };
      }

      if (ev.kind === "thread.read") {
        const row = this.db
          .prepare(
            "SELECT id FROM threads WHERE channel = ? AND account_id = ? AND external_id = ?",
          )
          .get(ev.channel, ev.accountId, ev.externalThreadId) as SqlRow | undefined;
        if (!row) return { kind: "noop", thread: null };
        const threadId = String(row.id);
        this.db
          .prepare("UPDATE threads SET unread_count = CASE WHEN last_message_from_me = 1 THEN 0 ELSE ? END, updated_at = ? WHERE id = ?")
          .run(Math.max(0, ev.unreadCount), Date.now(), threadId);
        return { kind: "read", thread: this.getThread(threadId) };
      }

      return { kind: "noop", thread: null };
    });
  }

  private findMessageOrItsSentCopy(ev: InboundEvent & { kind: "message.upserted" }): SqlRow | undefined {
    const find = this.db.prepare("SELECT * FROM messages WHERE channel = ? AND account_id = ? AND external_id = ?");
    const listed = find.get(ev.channel, ev.accountId, ev.message.externalId) as SqlRow | undefined;
    if (!ev.sentExternalId || ev.sentExternalId === ev.message.externalId) return listed;
    const sent = find.get(ev.channel, ev.accountId, ev.sentExternalId) as SqlRow | undefined;
    if (!listed || !sent) return listed ?? sent;
    this.db.prepare("UPDATE attachments SET message_id = ? WHERE message_id = ?").run(String(listed.id), String(sent.id));
    this.deleteMessageFts(String(sent.id));
    this.db.prepare("DELETE FROM messages WHERE id = ?").run(String(sent.id));
    return listed;
  }

  findExternalMessage(channel: ChannelId, accountId: string, externalId: string): SqlRow | undefined {
    return this.db
      .prepare("SELECT id, thread_id FROM messages WHERE channel = ? AND account_id = ? AND external_id = ?")
      .get(channel, accountId, externalId) as SqlRow | undefined;
  }

  /** Also by the id that a send reported, when the channel lists the message under another one. */
  holdsSentMessage(channel: ChannelId, accountId: string, externalId: string): boolean {
    return this.db.prepare(`
      SELECT 1 FROM messages WHERE channel = ? AND account_id = ? AND (external_id = ? OR sent_external_id = ?)
    `).get(channel, accountId, externalId, externalId) !== undefined;
  }

  private removeReactionByExternalId(ev: InboundEvent & { kind: "message.deleted" }): IngestResult {
    const row = this.db
      .prepare(
        `SELECT m.id FROM messages m JOIN threads t ON t.id = m.thread_id
         WHERE t.channel = ? AND t.account_id = ? AND t.external_id = ? AND instr(m.reactions_json, ?) > 0`,
      )
      .get(ev.channel, ev.accountId, ev.externalThreadId, JSON.stringify(ev.externalMessageId)) as SqlRow | undefined;
    const before = row && this.getMessageById(String(row.id));
    const reaction = before?.reactions.find((r) => r.externalId === ev.externalMessageId);
    if (!before || !reaction) return { kind: "noop", thread: null };
    const message = this.updateMessageReaction(before.id, reaction, true);
    if (!message) return { kind: "noop", thread: null };
    return { kind: "reaction", thread: this.getThread(before.threadId), message };
  }

  private deleteMessageFts(messageId: string): void {
    const mapped = this.db
      .prepare("SELECT fts_rowid FROM messages_fts_map WHERE message_id = ?")
      .get(messageId) as { fts_rowid?: number | bigint } | undefined;
    if (mapped?.fts_rowid !== undefined) {
      this.db.prepare("DELETE FROM messages_fts WHERE rowid = ?").run(mapped.fts_rowid);
      this.db.prepare("DELETE FROM messages_fts_map WHERE message_id = ?").run(messageId);
      return;
    }
    this.db.prepare("DELETE FROM messages_fts WHERE message_id = ?").run(messageId);
  }

  private upsertMessageFts(
    messageId: string,
    threadId: string,
    channel: ChannelId,
    sender: string,
    subject: string,
    text: string,
    transcripts: string,
    opts?: { readonly isNew?: boolean },
  ): void {
    if (!opts?.isNew) {
      this.deleteMessageFts(messageId);
    }
    const info = this.db
      .prepare(
        `INSERT INTO messages_fts (message_id, thread_id, channel, sender, subject, text, transcripts)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(messageId, threadId, channel, sender, subject, text, transcripts);
    this.db
      .prepare(
        `INSERT INTO messages_fts_map (message_id, fts_rowid) VALUES (?, ?)
         ON CONFLICT(message_id) DO UPDATE SET fts_rowid = excluded.fts_rowid`,
      )
      .run(messageId, info.lastInsertRowid);
  }

  private refreshMailSummary(threadId: string): void {
    const unread = this.db.prepare(`SELECT count(*) AS n FROM messages m
      WHERE m.thread_id = ? AND m.deleted = 0 AND NOT ${DRAFT_MAIL_SQL} AND ${mailLabelSql("'UNREAD'")}`).get(threadId);
    this.refreshThreadSummary(threadId, { explicitUnreadCount: Number(unread?.n) });
  }

  /** Rebuild summaries left pointing to an unsent reply by earlier versions. */
  repairDraftSummaries(): Set<string> {
    const stale = this.db.prepare(`SELECT t.id FROM threads t
      JOIN messages m ON m.id = (SELECT id FROM messages WHERE thread_id = t.id ORDER BY ts DESC, id DESC LIMIT 1)
      WHERE t.channel = 'gmail' AND t.last_message_at = m.ts AND ${DRAFT_MAIL_SQL}`).all();
    const ids = new Set(stale.map(row => String(row.id)));
    if (ids.size) this.withTransaction(() => {
      for (const id of ids) this.refreshMailSummary(id);
    });
    return ids;
  }

  private refreshThreadSummary(
    threadId: string,
    opts: { incrementUnread?: boolean; explicitUnreadCount?: number },
  ): void {
    const latest = this.db
      .prepare(
        `SELECT ts, text, sender, sender_id, subject, extra_json, is_from_me, deleted
         FROM messages m
         WHERE thread_id = ? AND NOT ${NON_DELIVERED_SUMMARY_SQL}
         ORDER BY ts DESC, rowid DESC
         LIMIT 1`,
      )
      .get(threadId) as SqlRow | undefined;
    if (!latest) {
      this.db.prepare(`UPDATE threads SET last_message_at = 0, last_message_preview = '', last_message_sender = '',
        last_message_from_me = 0, needs_reply = 0, unread_count = 0 WHERE id = ?`).run(threadId);
      return;
    }

    const current = this.db
      .prepare(`SELECT id, unread_count, channel, account_id, client_id, title, source_title, is_group, external_id,
                       participant_handles_json, labels_json, noise_kind, contact_role, contact_role_title,
                       manual_override FROM threads WHERE id = ?`)
      .get(threadId) as SqlRow | undefined;
    if (!current) return;

    const prevUnread = Number(current.unread_count ?? 0);
    let nextUnread = prevUnread;
    if (Number(latest.is_from_me) === 1) {
      nextUnread = 0;
    } else if (opts.explicitUnreadCount !== undefined) {
      nextUnread = Math.max(0, opts.explicitUnreadCount);
    } else if (opts.incrementUnread) {
      nextUnread = prevUnread + 1;
    }

    const preview =
      Number(latest.deleted) === 1
        ? "[deleted]"
        : makePreview(
            String(latest.text ?? ""),
            String(current.channel),
            safeJsonParse<Record<string, unknown> | undefined>(latest.extra_json, undefined),
          );
    const fromMe = Number(latest.is_from_me) === 1;
    const labels = this.threadLabels({
      ...current,
      last_message_sender: latest.sender,
      last_message_from_me: latest.is_from_me,
      sender_id: latest.sender_id,
    });

    const manualOverride = Number(current.manual_override ?? 0) === 1;
    let nextClientId = String(current.client_id ?? "unsorted");
    let nextNoiseKind: NoiseKind | null = current.noise_kind
      ? (String(current.noise_kind) as NoiseKind)
      : null;
    let nextLabels: readonly string[] = safeJsonParse<string[]>(current.labels_json, []);
    let nextContactRole: ContactRole | null = current.contact_role
      ? (String(current.contact_role) as ContactRole)
      : null;
    let nextContactRoleTitle: string | null = current.contact_role_title
      ? String(current.contact_role_title)
      : null;

    if (!manualOverride) {
      const route = this.resolveClientRoute({
        channel: String(current.channel),
        accountId: String(current.account_id),
        externalThreadId: String(current.external_id),
        title: labels.title,
        participantHandles: labels.participantHandles,
      });
      nextClientId = route.clientId;
      const classification = this.classifyThreadRow({
        threadId,
        channel: String(current.channel),
        accountId: String(current.account_id),
        externalId: String(current.external_id),
        clientId: nextClientId,
        title: labels.title,
        isGroup: Number(current.is_group) === 1,
        participantHandles: labels.participantHandles,
        lastMessageSender: labels.sender,
        lastMessagePreview: preview,
        lastMessageFromMe: fromMe,
        latestSenderId: latest.sender_id ? String(latest.sender_id) : null,
        latestSubject: latest.subject ? String(latest.subject) : null,
        latestExtra: safeJsonParse<Record<string, unknown> | null>(latest.extra_json, null),
        multiClientAmbiguous: route.multiClientAmbiguous,
      });
      nextNoiseKind = classification.noiseKind;
      nextLabels = classification.labels;
      nextContactRole = classification.contactRole;
      nextContactRoleTitle = classification.contactRoleTitle;
    }

    const nextNeedsReply = fromMe || nextNoiseKind !== null ? 0 : 1;

    this.db
      .prepare(
        `UPDATE threads SET
           client_id = ?,
           last_message_at = ?,
           last_message_preview = ?,
           title = ?, source_title = ?,
           last_message_sender = ?, source_last_message_sender = ?,
           last_message_from_me = ?,
           needs_reply = ?,
           unread_count = ?,
           labels_json = ?,
           noise_kind = ?,
           contact_role = ?,
           contact_role_title = ?,
           updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextClientId,
        Number(latest.ts),
        preview,
        labels.title,
        labels.sourceTitle,
        labels.sender,
        labels.sourceSender,
        fromMe ? 1 : 0,
        nextNeedsReply,
        nextUnread,
        JSON.stringify(nextLabels),
        nextNoiseKind,
        nextContactRole,
        nextContactRoleTitle,
        Date.now(),
        threadId,
      );
    this.refreshAlertGroup(threadId);
  }

  private classifyThreadRow(input: {
    threadId: string;
    channel: ChannelId;
    accountId: string;
    externalId: string;
    clientId: string;
    title: string;
    isGroup: boolean;
    participantHandles: readonly string[];
    lastMessageSender: string;
    lastMessagePreview: string;
    lastMessageFromMe: boolean;
    latestSenderId: string | null;
    latestSubject: string | null;
    latestExtra: Record<string, unknown> | null;
    multiClientAmbiguous: boolean;
  }) {
    const selfKeys = this.collectSelfHandleKeys();
    const contacts = this.findContactsForHandles(
      input.channel,
      [input.externalId, ...input.participantHandles],
      selfKeys,
    );
    let senderContact = !input.lastMessageFromMe
      ? this.findContactByNameOrHandle(
          input.channel,
          input.lastMessageSender,
          input.latestSenderId,
          input.clientId,
        )
      : null;

    // For Slack/group channels where the latest message was from the owner or an unmatched person,
    // also match recent inbound senders so client-staff roles surface on team channels.
    if (input.isGroup) {
      const recentSenders = this.db
        .prepare(
          `SELECT DISTINCT sender, sender_id FROM messages
           WHERE thread_id = ? AND is_from_me = 0
           ORDER BY ts DESC LIMIT 12`,
        )
        .all(input.threadId) as SqlRow[];
      const seenIds = new Set(contacts.map((c) => c.id));
      for (const s of recentSenders) {
        const matched = this.findContactByNameOrHandle(
          input.channel,
          String(s.sender ?? ""),
          s.sender_id ? String(s.sender_id) : null,
          input.clientId,
        );
        if (matched && !seenIds.has(matched.id)) {
          contacts.push(matched);
          seenIds.add(matched.id);
        }
        if (!senderContact && matched) {
          senderContact = matched;
        }
      }
    }

    return classifyThread({
      channel: input.channel,
      accountId: input.accountId,
      externalId: input.externalId,
      title: input.title,
      isGroup: input.isGroup,
      clientId: input.clientId,
      participantHandles: input.participantHandles,
      lastMessageSender: input.lastMessageSender,
      lastMessagePreview: input.lastMessagePreview,
      lastMessageFromMe: input.lastMessageFromMe,
      latestExtra: input.latestExtra,
      latestSubject: input.latestSubject,
      contacts,
      senderContact,
      multiClientAmbiguous: input.multiClientAmbiguous,
      classification: this.classification,
      latestSenderId: input.latestSenderId,
      mutedHandles: this.mutedHandles,
    });
  }

  private resolveInboundSlackDmName(threadId: string | undefined): string | null {
    if (!threadId) return null;
    const hit = this.db
      .prepare(
        `SELECT sender FROM messages
         WHERE thread_id = ? AND is_from_me = 0 AND sender IS NOT NULL AND trim(sender) != ''
         ORDER BY ts DESC, id DESC LIMIT 1`,
      )
      .get(threadId) as SqlRow | undefined;
    const candidate = hit?.sender ? String(hit.sender).trim() : "";
    if (!candidate || candidate.toLowerCase() === "unknown" || isRawHandleTitle(candidate)) {
      return null;
    }
    return candidate;
  }

  private resolveMultiHandleGroupTitle(
    channel: string,
    rawTitle: string,
    fallbackSender: string,
  ): string | null {
    const parts = splitMultiHandleGroupTitle(rawTitle);
    if (!parts) return null;
    const resolvedNames: string[] = [];
    let resolvedCount = 0;
    for (const part of parts) {
      const name = this.contactName(channel, [part]);
      if (name) {
        resolvedCount++;
        if (!resolvedNames.includes(name)) resolvedNames.push(name);
      }
    }
    if (parts.length <= 3) {
      if (resolvedCount === 0) return null;
      return parts.map((p) => this.contactName(channel, [p]) ?? p).join(", ");
    }
    if (resolvedNames.length > 0) {
      const shown = resolvedNames.slice(0, 3);
      const remaining = parts.length - shown.length;
      return remaining > 0 ? `${shown.join(", ")} +${remaining}` : shown.join(", ");
    }
    const cleanSender = fallbackSender.trim();
    if (cleanSender && cleanSender.toLowerCase() !== "me" && !isRawHandleTitle(cleanSender)) {
      return `${cleanSender} +${parts.length - 1}`;
    }
    return null;
  }

  private threadLabels(row: SqlRow) {
    const channel = String(row.channel);
    const externalId = String(row.external_id);
    const title = String(row.source_title ?? row.title);
    const sender = String(row.source_last_message_sender ?? row.last_message_sender ?? "");
    const direct = Number(row.is_group) === 0;
    const inbound = Number(row.last_message_from_me) === 0;
    const participantHandles = safeJsonParse<string[]>(row.participant_handles_json, []);
    const senderHandles = inbound ? [sender, String(row.sender_id ?? "")] : [];
    const peers = direct ? [externalId, ...participantHandles] : [];
    const resolvedSender = inbound && isRawHandleTitle(sender, externalId)
      ? this.contactName(channel, [...senderHandles, ...peers])
      : null;
    const effectiveSender = resolvedSender ?? String(row.last_message_sender ?? "");

    let resolvedTitle: string | null = null;
    if (direct && isRawHandleTitle(title, externalId)) {
      resolvedTitle = this.contactName(channel, [title, ...senderHandles, ...peers]);
      if (!resolvedTitle && channel === "slack" && SLACK_ID.test(title.trim())) {
        resolvedTitle = this.resolveInboundSlackDmName(row.id ? String(row.id) : undefined);
      }
    } else if (!direct) {
      resolvedTitle = this.resolveMultiHandleGroupTitle(channel, title, effectiveSender);
    }

    return {
      title: resolvedTitle ?? String(row.title),
      sourceTitle: resolvedTitle ? title : null,
      sender: effectiveSender,
      sourceSender: resolvedSender ? sender : null,
      participantHandles,
    };
  }

  private backfillContactNames(now: number): number {
    const update = this.db.prepare(`
      UPDATE threads SET title = ?, source_title = ?, last_message_sender = ?,
                         source_last_message_sender = ?, updated_at = ? WHERE id = ?
    `);
    const threads = this.db.prepare(`
      SELECT t.id, channel, external_id, title, source_title, is_group, participant_handles_json,
             last_message_sender, source_last_message_sender, last_message_from_me,
             (SELECT sender_id FROM messages WHERE id = (${LATEST_DELIVERED_SQL})) AS sender_id
      FROM threads t WHERE is_group = 0 OR title LIKE '%,%'
    `).all();
    let changed = 0;
    for (const row of threads) {
      const labels = this.threadLabels(row);
      if (labels.title === row.title && labels.sender === row.last_message_sender) continue;
      update.run(labels.title, labels.sourceTitle, labels.sender, labels.sourceSender, now, row.id!);
      changed++;
    }
    return changed;
  }

  reorganizeThreads(opts?: { force?: boolean }): OrganizeResponse {
    const force = Boolean(opts?.force);
    const now = Date.now();
    return this.withTransaction(() => {
      const rows = this.db
        .prepare(
          `SELECT t.*,
                  m.sender_id AS latest_sender_id, m.subject AS latest_subject, m.extra_json AS latest_extra_json
           FROM threads t LEFT JOIN messages m ON m.id = (${LATEST_DELIVERED_SQL})`,
        )
        .all() as SqlRow[];

      const updateStmt = this.db.prepare(
        `UPDATE threads SET
           client_id = ?,
           title = ?,
           source_title = ?,
           last_message_sender = ?,
           source_last_message_sender = ?,
           needs_reply = ?,
           labels_json = ?,
           noise_kind = ?,
           contact_role = ?,
           contact_role_title = ?,
           manual_override = CASE WHEN ? = 1 THEN 0 ELSE manual_override END,
           updated_at = ?
         WHERE id = ?`,
      );

      let clientsUpdated = 0;
      let titlesUpdated = 0;
      let noiseMarked = 0;
      let noiseCleared = 0;
      let labelsUpdated = 0;
      const byClient: Record<string, number> = {};
      const byNoiseKind: Record<string, number> = {};

      for (const row of rows) {
        const threadId = String(row.id);
        const manual = Number(row.manual_override ?? 0) === 1;
        const resolved = this.threadLabels({ ...row, sender_id: row.latest_sender_id });
        const fromMe = Number(row.last_message_from_me) === 1;

        let nextClientId = String(row.client_id ?? "unsorted");
        let nextNoiseKind: NoiseKind | null = row.noise_kind
          ? (String(row.noise_kind) as NoiseKind)
          : null;
        let nextLabels = safeJsonParse<string[]>(row.labels_json, []);
        let nextContactRole: ContactRole | null = row.contact_role
          ? (String(row.contact_role) as ContactRole)
          : null;
        let nextContactRoleTitle: string | null = row.contact_role_title
          ? String(row.contact_role_title)
          : null;

        if (!manual || force) {
          const route = this.resolveClientRoute({
            channel: String(row.channel),
            accountId: String(row.account_id),
            externalThreadId: String(row.external_id),
            title: resolved.title,
            participantHandles: resolved.participantHandles,
          });
          nextClientId = route.clientId;
          const classification = this.classifyThreadRow({
            threadId,
            channel: String(row.channel),
            accountId: String(row.account_id),
            externalId: String(row.external_id),
            clientId: nextClientId,
            title: resolved.title,
            isGroup: Number(row.is_group) === 1,
            participantHandles: resolved.participantHandles,
            lastMessageSender: resolved.sender,
            lastMessagePreview: String(row.last_message_preview ?? ""),
            lastMessageFromMe: fromMe,
            latestSenderId: row.latest_sender_id ? String(row.latest_sender_id) : null,
            latestSubject: row.latest_subject ? String(row.latest_subject) : null,
            latestExtra: safeJsonParse<Record<string, unknown> | null>(row.latest_extra_json, null),
            multiClientAmbiguous: route.multiClientAmbiguous,
          });
          nextNoiseKind = classification.noiseKind;
          nextLabels = [...classification.labels];
          nextContactRole = classification.contactRole;
          nextContactRoleTitle = classification.contactRoleTitle;
        }

        const prevClientId = String(row.client_id ?? "unsorted");
        const prevNoiseKind = row.noise_kind ? String(row.noise_kind) : null;
        const prevLabelsJson = String(row.labels_json ?? "[]");
        const nextLabelsJson = JSON.stringify(nextLabels);
        const nextNeedsReply = fromMe || nextNoiseKind !== null || (row.channel === "gmail" && !row.last_message_at) ? 0 : 1;

        if (nextClientId !== prevClientId) clientsUpdated++;
        if (resolved.title !== String(row.title)) titlesUpdated++;
        if (!prevNoiseKind && nextNoiseKind) noiseMarked++;
        if (prevNoiseKind && !nextNoiseKind) noiseCleared++;
        if (nextLabelsJson !== prevLabelsJson) labelsUpdated++;

        byClient[nextClientId] = (byClient[nextClientId] ?? 0) + 1;
        if (nextNoiseKind) {
          byNoiseKind[nextNoiseKind] = (byNoiseKind[nextNoiseKind] ?? 0) + 1;
        }

        updateStmt.run(
          nextClientId,
          resolved.title,
          resolved.sourceTitle,
          resolved.sender,
          resolved.sourceSender,
          nextNeedsReply,
          nextLabelsJson,
          nextNoiseKind,
          nextContactRole,
          nextContactRoleTitle,
          force ? 1 : 0,
          now,
          threadId,
        );
      }

      return {
        ok: true,
        threadsProcessed: rows.length,
        clientsUpdated,
        titlesUpdated,
        noiseMarked,
        noiseCleared,
        labelsUpdated,
        byClient,
        byNoiseKind,
      };
    });
  }

  private mapThreadRow(row: SqlRow): CommsThread {
    const labels = this.threadLabels(row);
    const threadLabels = safeJsonParse<string[]>(row.labels_json, []);
    const noiseKind = row.noise_kind ? (String(row.noise_kind) as NoiseKind) : null;
    const contactRole = row.contact_role ? (String(row.contact_role) as ContactRole) : null;
    const contactRoleTitle = row.contact_role_title ? String(row.contact_role_title) : null;
    const alertGroup = this.alertGroup(row);
    return {
      id: String(row.id),
      channel: String(row.channel),
      accountId: String(row.account_id),
      externalId: String(row.external_id),
      clientId: String(row.client_id),
      clientName: row.client_name ? String(row.client_name) : null,
      title: labels.title,
      isGroup: Number(row.is_group) === 1,
      participantHandles: labels.participantHandles,
      lastMessageAt: Number(row.last_message_at),
      lastMessagePreview: String(row.last_message_preview ?? ""),
      lastMessageSender: labels.sender,
      lastMessageFromMe: Number(row.last_message_from_me) === 1,
      needsReply: Number(row.needs_reply) === 1,
      unreadCount: Number(row.unread_count),
      snoozedUntil: row.snoozed_until !== null && row.snoozed_until !== undefined
        ? Number(row.snoozed_until)
        : null,
      muted: Number(row.muted) === 1,
      pendingOutboxCount: Number(row.pending_outbox_count ?? 0),
      ...(threadLabels.length > 0 ? { labels: threadLabels } : {}),
      ...(noiseKind ? { noiseKind } : {}),
      ...(contactRole ? { contactRole } : {}),
      ...(contactRoleTitle ? { contactRoleTitle } : {}),
      ...(alertGroup ? { alertGroup } : {}),
    };
  }

  private readMentionNames(extra: Readonly<Record<string, unknown>> | undefined): Record<string, string> | undefined {
    const raw = extra?.mentionNames;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const out: Record<string, string> = {};
    let count = 0;
    for (const [id, name] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof name === "string" && name.trim()) {
        out[id] = name.trim();
        count += 1;
      }
    }
    return count > 0 ? out : undefined;
  }

  private buildFormattedMessage(
    msg: Pick<CommsMessage, "channel" | "text" | "deleted" | "attachments" | "extra">,
    fallbackMentionNames?: Readonly<Record<string, string>>,
  ): FormattedMessage | null {
    if (msg.deleted) return null;
    const extraMentions = this.readMentionNames(msg.extra);
    const mentionNames =
      fallbackMentionNames || extraMentions
        ? { ...fallbackMentionNames, ...extraMentions }
        : undefined;
    return formatMessage({
      text: msg.text,
      channel: msg.channel,
      ...(msg.extra ? { extra: msg.extra } : {}),
      ...(mentionNames ? { mentionNames } : {}),
      hasAttachments: msg.attachments.length > 0,
    });
  }

  private mapMessageRow(
    row: SqlRow,
    thread?: CommsThread | null,
    fallbackMentionNames?: Readonly<Record<string, string>>,
  ): CommsMessage {
    const sender = String(row.sender);
    const senderId = row.sender_id ? String(row.sender_id) : null;
    const peers = thread && !thread.isGroup ? [thread.externalId, ...thread.participantHandles] : [];
    const name = !Number(row.is_from_me) && isRawHandleTitle(sender, thread?.externalId)
      ? this.contactName(String(row.channel), [sender, senderId ?? "", ...peers]) : null;
    const base = {
      id: String(row.id),
      externalId: String(row.external_id),
      threadId: String(row.thread_id),
      channel: String(row.channel),
      sender: name ?? sender,
      senderId,
      isFromMe: Number(row.is_from_me) === 1,
      ts: Number(row.ts),
      text: String(row.text),
      subject: row.subject ? String(row.subject) : null,
      replyTo: safeJsonParse<CommsReplyRef | null>(row.reply_to_json, null),
      edits: safeJsonParse<CommsMessageEdit[]>(row.edits_json, []),
      deleted: Number(row.deleted) === 1,
      reactions: safeJsonParse<CommsReaction[]>(row.reactions_json, []),
      // A channel lists a file without a link. The hub fetches it by its external id when somebody opens this one.
      attachments: safeJsonParse<CommsAttachment[]>(row.attachments_json, []).map((file) =>
        ({ ...file, url: file.url ?? (file.externalId ? `/api/attachments/${encodeURIComponent(file.id)}` : null) })),
      truncated: Number(row.truncated) === 1,
      more: row.more ? String(row.more) : null,
      extra: safeJsonParse<Record<string, unknown> | undefined>(row.extra_json, undefined),
    };
    return {
      ...base,
      formatted: this.buildFormattedMessage(base, fallbackMentionNames),
    };
  }

  getThread(threadId: string): CommsThread | null {
    const row = this.db
      .prepare(
        `SELECT t.*, c.name AS client_name,
                (SELECT COUNT(*) FROM outbox o
                 WHERE o.thread_id = t.id AND o.state IN ('queued', 'dispatching', 'uncertain')) AS pending_outbox_count
         FROM threads t
         LEFT JOIN clients c ON c.id = t.client_id
         WHERE t.id = ?`,
      )
      .get(threadId) as SqlRow | undefined;
    if (!row) {
      const alias = this.db.prepare("SELECT thread_id FROM thread_aliases WHERE id = ?").get(threadId);
      return alias ? this.getThread(String(alias.thread_id)) : null;
    }
    const base = this.mapThreadRow(row);
    const decision = this.getThreadDecision(base.id);
    return decision ? { ...base, decision } : base;
  }

  getThreadByExternal(
    channel: ChannelId,
    accountId: string,
    externalId: string,
  ): CommsThread | null {
    const row = this.db
      .prepare(
        `SELECT t.*, c.name AS client_name,
                (SELECT COUNT(*) FROM outbox o
                 WHERE o.thread_id = t.id AND o.state IN ('queued', 'dispatching', 'uncertain')) AS pending_outbox_count
         FROM threads t
         LEFT JOIN clients c ON c.id = t.client_id
         WHERE t.channel = ? AND t.account_id = ? AND t.external_id = ?`,
      )
      .get(channel, accountId, externalId) as SqlRow | undefined;
    return row ? this.mapThreadRow(row) : null;
  }

  listThreads(query: ListThreadsQuery = {}, nowMs: number = Date.now()): ListThreadsResponse {
    const conditions: string[] = [LISTED_SQL];
    const params: (string | number)[] = [];

    if (query.channel) {
      conditions.push("t.channel = ?");
      params.push(query.channel);
    }
    if (query.clientId) {
      conditions.push("t.client_id = ?");
      params.push(query.clientId);
    }
    if (query.decisionAction !== undefined) {
      const action = normalizeDecisionAction(query.decisionAction);
      if (!action) throw new HubError(400, "invalid_request", "Invalid decisionAction");
      conditions.push("t.id IN (SELECT thread_id FROM thread_decisions WHERE action = ?)");
      params.push(action);
    }
    if (query.needsReply) {
      conditions.push("t.needs_reply = 1 AND t.muted = 0 AND t.noise_kind IS NULL");
    }
    if (query.needsYou) {
      conditions.push(NEEDS_YOU_SQL);
      params.push(nowMs - UNSCORED_NEEDS_YOU_MS);
    }
    if (query.excludeNoise) {
      conditions.push("t.noise_kind IS NULL");
    }
    if (query.unreadOnly) {
      conditions.push("t.unread_count > 0");
    }
    if (!query.includeSnoozed) {
      conditions.push("(t.snoozed_until IS NULL OR t.snoozed_until <= ?)");
      params.push(nowMs);
    }
    if (query.cursor) {
      const parsed = decodeThreadCursor(query.cursor);
      if (parsed) {
        conditions.push("(t.last_message_at < ? OR (t.last_message_at = ? AND t.id < ?))");
        params.push(parsed.ts, parsed.ts, parsed.id);
      }
    }

    const limit = Math.min(200, Math.max(1, query.limit ?? 50));
    const whereClause = `WHERE ${conditions.join(" AND ")}`;
    const rows = this.db
      .prepare(
        `SELECT t.*, c.name AS client_name,
                (SELECT COUNT(*) FROM outbox o
                 WHERE o.thread_id = t.id AND o.state IN ('queued', 'dispatching', 'uncertain')) AS pending_outbox_count
         FROM threads t
         LEFT JOIN clients c ON c.id = t.client_id
         ${whereClause}
         ORDER BY t.last_message_at DESC, t.id DESC
         LIMIT ?`,
      )
      .all(...params, limit + 1) as SqlRow[];

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const rawThreads = slice.map((r) => this.mapThreadRow(r));
    const decisions = this.getThreadDecisionsByIds(rawThreads.map((t) => t.id));
    const threads = rawThreads.map((t) => {
      const decision = decisions.get(t.id);
      return decision ? { ...t, decision } : t;
    });
    const last = threads[threads.length - 1];
    const nextCursor = hasMore && last ? encodeThreadCursor(last.lastMessageAt, last.id) : null;

    const totals = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN muted = 0 AND noise_kind IS NULL AND (snoozed_until IS NULL OR snoozed_until <= ?) THEN unread_count ELSE 0 END), 0) AS total_unread,
           COALESCE(SUM(CASE WHEN muted = 0 AND noise_kind IS NULL AND (snoozed_until IS NULL OR snoozed_until <= ?) AND needs_reply = 1 THEN 1 ELSE 0 END), 0) AS total_needs_reply,
           COALESCE(SUM(CASE WHEN (snoozed_until IS NULL OR snoozed_until <= ?) AND ${NEEDS_YOU_SQL} THEN 1 ELSE 0 END), 0) AS total_needs_you,
           COALESCE(SUM(CASE WHEN noise_kind IS NOT NULL AND (snoozed_until IS NULL OR snoozed_until <= ?) THEN 1 ELSE 0 END), 0) AS noise_count
         FROM threads t`,
      )
      .get(nowMs, nowMs, nowMs, nowMs - UNSCORED_NEEDS_YOU_MS, nowMs) as SqlRow;

    return {
      threads,
      nextCursor,
      clients: this.listClients(),
      totalUnread: Number(totals?.total_unread ?? 0),
      totalNeedsReply: Number(totals?.total_needs_reply ?? 0),
      totalNeedsYou: Number(totals?.total_needs_you ?? 0),
      noiseCount: Number(totals?.noise_count ?? 0),
    };
  }

  getThreadMessages(
    threadId: string,
    opts?: { limit?: number; before?: string },
  ): ThreadMessagesResponse | null {
    const thread = this.getThread(threadId);
    if (!thread) return null;
    threadId = thread.id;

    const limit = Math.min(500, Math.max(1, opts?.limit ?? 100));
    let rows: SqlRow[];
    if (opts?.before) {
      const beforeMsg = this.db
        .prepare("SELECT ts, id FROM messages WHERE id = ? AND thread_id = ?")
        .get(opts.before, threadId) as SqlRow | undefined;
      if (beforeMsg) {
        rows = this.db
          .prepare(
            `SELECT * FROM messages
             WHERE thread_id = ? AND (ts < ? OR (ts = ? AND id < ?))
             ORDER BY ts DESC, id DESC
             LIMIT ?`,
          )
          .all(threadId, Number(beforeMsg.ts), Number(beforeMsg.ts), String(beforeMsg.id), limit + 1) as SqlRow[];
      } else {
        rows = [];
      }
    } else {
      rows = this.db
        .prepare(
          `SELECT * FROM messages
           WHERE thread_id = ?
           ORDER BY ts DESC, id DESC
           LIMIT ?`,
        )
        .all(threadId, limit + 1) as SqlRow[];
    }

    const truncated = rows.length > limit;
    const pageDesc = truncated ? rows.slice(0, limit) : rows;
    const rawMessages = pageDesc.reverse().map((r) => this.mapMessageRow(r, thread));
    const threadMentionNames: Record<string, string> = {};
    let hasThreadMentions = false;
    for (const msg of rawMessages) {
      const id = msg.senderId?.trim();
      const sender = msg.sender?.trim();
      if (id && sender && sender !== id) {
        threadMentionNames[id] = sender;
        hasThreadMentions = true;
      }
    }
    const messages = hasThreadMentions
      ? rawMessages.map((msg) => ({
          ...msg,
          formatted: this.buildFormattedMessage(msg, threadMentionNames),
        }))
      : rawMessages;
    const oldest = messages[0];
    const more = truncated && oldest ? oldest.id : null;

    const outboxRows = this.db
      .prepare(
        `SELECT * FROM outbox
         WHERE thread_id = ? AND state IN ('prepared', 'queued', 'dispatching', 'uncertain')
         ORDER BY created_at ASC`,
      )
      .all(threadId) as SqlRow[];
    const pendingOutbox = outboxRows.map((r) => this.mapPublicOutbox(r));
    const failed = this.db.prepare(`
      SELECT * FROM outbox WHERE thread_id = ? AND client_request_id IS NOT NULL
        AND state IN ('failed_before_send', 'denied')
      ORDER BY updated_at DESC LIMIT 5
    `).all(threadId) as SqlRow[];

    return {
      thread,
      messages,
      pendingOutbox,
      deliveryFailures: failed.map(row => this.mapPublicOutbox(row)),
      complete: !truncated,
      truncated,
      more,
    };
  }

  /** Messages after `visibleFrom`. A `before` that is not one of them gives an empty page. */
  listVisibleMessages(
    thread: CommsThread, visibleFrom: number, opts: { readonly limit: number; readonly before?: string },
  ): { readonly messages: readonly CommsMessage[]; readonly more: boolean } {
    const scope = { threadId: thread.id, visibleFrom };
    const before = opts.before === undefined ? null
      : this.db.prepare(`SELECT ts, id FROM messages m WHERE id = ? AND ${VISIBLE_MESSAGE_SQL}`)
        .get(scope, opts.before) as SqlRow | undefined;
    if (before === undefined) return { messages: [], more: false };
    const rows = this.db.prepare(`
      SELECT * FROM messages m WHERE ${VISIBLE_MESSAGE_SQL} ${before ? "AND (ts, id) < (?, ?)" : ""}
      ORDER BY ts DESC, id DESC LIMIT ?
    `).all(scope, ...(before ? [Number(before.ts), String(before.id)] : []), opts.limit + 1) as SqlRow[];
    const page = rows.slice(0, opts.limit).reverse();
    return { messages: page.map((row) => this.mapMessageRow(row, thread)), more: rows.length > opts.limit };
  }

  /** Changes when a message that this person could see is deleted, hidden or comes back. A new draft was never shown. */
  visibleRevision(thread: CommsThread, visibleFrom: number): string {
    const rows = this.db.prepare(`
      SELECT m.id FROM messages m WHERE m.thread_id = ? AND m.ts > ? AND CASE WHEN ${mailLabelSql("'DRAFT'")}
        THEN m.id IN (SELECT message_id FROM temp.unsent_mail)
        ELSE m.deleted = 1 OR ${mailLabelSql("'TRASH', 'SPAM'")} END ORDER BY m.id
    `).all(thread.id, visibleFrom) as SqlRow[];
    return rows.length === 0 ? "" : createHash("sha256").update(rows.map(({ id }) => String(id)).join("\n")).digest("hex").slice(0, 16);
  }

  getVisibleMessage(thread: CommsThread, visibleFrom: number, idOrExternalId: string): CommsMessage | null {
    const row = this.db.prepare(`SELECT * FROM messages m WHERE (id = ? OR external_id = ?) AND ${VISIBLE_MESSAGE_SQL}`)
      .get({ threadId: thread.id, visibleFrom }, idOrExternalId, idOrExternalId) as SqlRow | undefined;
    return row ? this.mapMessageRow(row, thread) : null;
  }

  /** The newest message from someone else that a contractor who sees this conversation whole can see. */
  newestVisibleFromOthers(thread: CommsThread): CommsMessage | null {
    const row = this.db.prepare(`
      SELECT * FROM messages m WHERE ${VISIBLE_MESSAGE_SQL} AND m.is_from_me = 0 AND m.deleted = 0 ORDER BY ts DESC, id DESC LIMIT 1
    `).get({ threadId: thread.id, visibleFrom: 0 }) as SqlRow | undefined;
    return row ? this.mapMessageRow(row, thread) : null;
  }

  /** The stored title can be the subject of a hidden email. Then the oldest visible subject takes its place. */
  visibleMailTitle(thread: CommsThread): string {
    const hidden = this.db.prepare(`SELECT 1 FROM messages m WHERE m.thread_id = ? AND ${HIDDEN_MAIL_SQL} LIMIT 1`).get(thread.id);
    if (!hidden) return thread.title;
    const row = this.db.prepare(`
      SELECT m.subject FROM messages m WHERE ${VISIBLE_MESSAGE_SQL} AND m.subject <> '' ORDER BY m.ts, m.id LIMIT 1
    `).get({ threadId: thread.id, visibleFrom: 0 }) as SqlRow | undefined;
    return row ? String(row.subject) : "";
  }

  /**
   * The person's visible messages among the newest `limit` whose stored text holds every word, newest first.
   * WARNING: The stored text still holds ids and older quotes. The caller must check each match against the text it shows.
   */
  *searchVisibleMessages(
    personId: string, words: string, channel: ChannelId | null, limit: number,
  ): Generator<{ readonly thread: CommsThread; readonly message: CommsMessage }> {
    const threads = new Map<string, CommsThread>();
    // A common word matches very many messages, so the full check runs only for those that are read.
    const rows = this.db.prepare(`
      SELECT m.id, m.thread_id, g.visible_from FROM messages_fts
      JOIN messages m ON m.id = messages_fts.message_id
      JOIN ${GRANTED_SQL}
      WHERE messages_fts MATCH :match AND g.person_id = :personId AND g.thread_id = m.thread_id AND m.ts > g.visible_from
        AND ${DATED_SQL} AND NOT ${HIDDEN_MAIL_SQL} AND m.deleted = 0 AND m.channel = COALESCE(:channel, m.channel)
        AND m.channel IN (SELECT value FROM json_each(:channels))
      ORDER BY m.ts DESC, m.id DESC LIMIT :limit
    `).all({
      personId, match: `{text transcripts} : (${buildFtsQuery(words)})`, channel, channels: JSON.stringify(CONTRACTOR_CHANNELS), limit,
    }) as SqlRow[];
    for (const row of rows) {
      const id = String(row.thread_id);
      const thread = threads.get(id) ?? this.getThread(id)!;
      threads.set(id, thread);
      const message = this.getVisibleMessage(thread, Number(row.visible_from), String(row.id));
      if (message) yield { thread, message };
    }
  }

  /** Visible messages from other people that came after this person last opened the chat, or after it was shared. */
  countUnreadForContractor(personId: string, { threadId, visibleFrom, createdAt }: ContractorGrantRecord): number {
    const read = this.db.prepare("SELECT read_ts FROM contractor_reads WHERE person_id = ? AND thread_id = ?")
      .get(personId, threadId) as SqlRow | undefined;
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count FROM messages m
      WHERE ${visibleMessageSql("MAX(:visibleFrom, :readTs)")} AND m.is_from_me = 0
    `).get({ threadId, visibleFrom, readTs: read ? Number(read.read_ts) : createdAt }) as SqlRow;
    return Number(row.count);
  }

  markReadByContractor(personId: string, threadId: string, readTs: number): void {
    this.db.prepare(`
      INSERT INTO contractor_reads (person_id, thread_id, read_ts) VALUES (?, ?, ?)
      ON CONFLICT (person_id, thread_id) DO UPDATE SET read_ts = MAX(read_ts, excluded.read_ts)
    `).run(personId, threadId, readTs);
  }

  private mapContractorDraft(row: SqlRow): ContractorDraftRecord {
    const text = (value: SqlRow[string]) => (value === null || value === undefined ? null : String(value));
    return {
      id: String(row.id),
      personId: String(row.person_id),
      personName: String(row.person_name),
      threadId: String(row.thread_id),
      text: String(row.text),
      textHash: String(row.text_hash),
      files: safeJsonParse<ContractorDraftFileRecord[]>(row.files_json, []),
      sinceMessageId: text(row.since_message_id),
      threadHead: Number(row.thread_head),
      clientRequestId: String(row.client_request_id),
      state: String(row.state) as ContractorDraftState,
      sentText: text(row.sent_text),
      outboxDraftId: text(row.outbox_draft_id),
      reported: text(row.reported) as ContractorDraftRecord["reported"],
      reason: text(row.reason),
      createdAt: Number(row.created_at),
      decidedAt: row.decided_at === null ? null : Number(row.decided_at),
    };
  }

  /**
   * Saves a draft once per person and request id. A repeat returns the draft saved first. Null means the person already has
   * `maxWaiting` drafts that wait.
   */
  addContractorDraft(input: Pick<ContractorDraftRecord,
    "personId" | "personName" | "threadId" | "text" | "textHash" | "files" | "sinceMessageId" | "threadHead" |
    "clientRequestId" | "createdAt">, maxWaiting: number,
  ): { readonly draft: ContractorDraftRecord; readonly created: boolean } | null {
    return this.withTransaction(() => {
      const saved = () => this.db.prepare("SELECT * FROM contractor_drafts WHERE person_id = ? AND client_request_id = ?")
        .get(input.personId, input.clientRequestId) as SqlRow | undefined;
      const first = saved();
      if (first) return { draft: this.mapContractorDraft(first), created: false };
      const waiting = this.db.prepare(`SELECT COUNT(*) AS count FROM contractor_drafts d WHERE d.person_id = ? AND ${WAITING_DRAFT_SQL}`)
        .get(input.personId) as SqlRow;
      if (Number(waiting.count) >= maxWaiting) return null;
      this.db.prepare(`
        INSERT INTO contractor_drafts
          (id, person_id, person_name, thread_id, text, text_hash, files_json, since_message_id, thread_head, client_request_id,
           created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(`cd_${randomUUID()}`, input.personId, input.personName, input.threadId, input.text, input.textHash,
        JSON.stringify(input.files), input.sinceMessageId, input.threadHead, input.clientRequestId, input.createdAt);
      return { draft: this.mapContractorDraft(saved()!), created: true };
    });
  }

  addContractorFile(file: { readonly attachmentId: string; readonly personId: string; readonly threadId: string; readonly createdAt: number }): void {
    this.db.prepare("INSERT INTO contractor_files (attachment_id, person_id, thread_id, created_at) VALUES (?, ?, ?, ?)")
      .run(file.attachmentId, file.personId, file.threadId, file.createdAt);
  }

  /** The files this person uploaded for this conversation. `unused` leaves out the ones in a reply that waits or went out. */
  listContractorFiles(personId: string, threadId: string, { unused }: { readonly unused: boolean }): ContractorDraftFileRecord[] {
    const rows = this.db.prepare(`
      SELECT a.id, a.name, a.size FROM contractor_files f JOIN attachments a ON a.id = f.attachment_id
      WHERE f.person_id = ? AND f.thread_id = ? ${unused ? `AND NOT EXISTS (
        SELECT 1 FROM contractor_drafts d, json_each(d.files_json) used
        WHERE d.person_id = f.person_id AND d.state IN ('pending', 'approved') AND used.value ->> 'attachmentId' = a.id)` : ""}
      ORDER BY f.created_at, f.rowid
    `).all(personId, threadId) as SqlRow[];
    return rows.map(({ id, name, size }) =>
      ({ id: String(id), attachmentId: String(id), name: String(name), size: Number(size) }));
  }

  contractorBytesUploadedSince(personId: string, since: number): number {
    const row = this.db.prepare(`
      SELECT COALESCE(SUM(a.size), 0) AS total FROM contractor_files f JOIN attachments a ON a.id = f.attachment_id
      WHERE f.person_id = ? AND f.created_at > ?
    `).get(personId, since) as SqlRow;
    return Number(row.total);
  }

  hasContractorDraft(personId: string, clientRequestId: string): boolean {
    return this.db.prepare("SELECT 1 FROM contractor_drafts WHERE person_id = ? AND client_request_id = ?")
      .get(personId, clientRequestId) !== undefined;
  }

  /** How many of the person's drafts wait, by conversation. */
  countWaitingContractorDrafts(personId: string): ReadonlyMap<string, number> {
    const rows = this.db.prepare(`
      SELECT d.thread_id, COUNT(*) AS count FROM contractor_drafts d
      JOIN contractor_grants g ON g.person_id = d.person_id AND g.thread_id = d.thread_id AND d.created_at >= g.visible_from
      WHERE d.person_id = ? AND ${WAITING_DRAFT_SQL} GROUP BY d.thread_id
    `).all(personId) as SqlRow[];
    return new Map(rows.map((row) => [String(row.thread_id), Number(row.count)]));
  }

  getContractorDraft(id: string): ContractorDraftRecord | null {
    const row = this.db.prepare("SELECT * FROM contractor_drafts WHERE id = ?").get(id) as SqlRow | undefined;
    return row ? this.mapContractorDraft(row) : null;
  }

  listContractorDrafts(filter: { readonly state?: ContractorDraftState; readonly personId?: string } = {}): ContractorDraftRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM contractor_drafts WHERE state = COALESCE(?, state) AND person_id = COALESCE(?, person_id)
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(filter.state ?? null, filter.personId ?? null, filter.state === "pending" ? -1 : MAX_DRAFT_HISTORY) as SqlRow[];
    return rows.map((row) => this.mapContractorDraft(row));
  }

  /** The person's drafts in conversations they can open: each one that waits, and the newest others. */
  listVisibleContractorDrafts(personId: string): ContractorDraftRecord[] {
    const rows = this.db.prepare(`
      WITH visible AS (
        SELECT d.*, ${WAITING_DRAFT_SQL} AS waiting FROM contractor_drafts d JOIN ${GRANTED_SQL}
        WHERE d.person_id = ? AND g.person_id = d.person_id AND g.thread_id = d.thread_id AND d.created_at >= g.visible_from)
      SELECT * FROM visible WHERE waiting
        OR id IN (SELECT id FROM visible WHERE NOT waiting ORDER BY created_at DESC, id DESC LIMIT ${MAX_DRAFT_HISTORY})
      ORDER BY created_at DESC, id DESC
    `).all(personId) as SqlRow[];
    return rows.map((row) => this.mapContractorDraft(row));
  }

  /**
   * WARNING: This one conditional update is what stops two approvals from sending the same draft twice.
   * The thread is part of it, so a draft whose conversation was merged meanwhile is not sent either.
   */
  claimContractorDraft(id: string, threadId: string, sentText: string, outboxDraftId: string, now: number): boolean {
    return Number(this.db.prepare(`
      UPDATE contractor_drafts SET state = 'approved', sent_text = ?, outbox_draft_id = ?, decided_at = ?
      WHERE id = ? AND thread_id = ? AND state = 'pending'
    `).run(sentText, outboxDraftId, now, id, threadId).changes) > 0;
  }

  /**
   * WARNING: Reports can arrive late and disagree, also about an earlier attempt than the newest one. Once any attempt may
   * have gone out, the draft is never sent again, and an attempt that has not started is stopped.
   */
  private markContractorDraftSent(attempt: InternalOutboxRecord, reported: "sent" | "uncertain", now: number): void {
    const link = this.db.prepare("SELECT contractor_draft_id AS id FROM contractor_sends WHERE outbox_draft_id = ?")
      .get(attempt.draftId) as SqlRow | undefined;
    const draft = link && this.getContractorDraft(String(link.id));
    if (!draft) return;
    this.db.prepare(`
      UPDATE outbox SET state = 'denied', error = ?, updated_at = ? WHERE state IN ('prepared', 'queued')
        AND draft_id IN (SELECT outbox_draft_id FROM contractor_sends WHERE contractor_draft_id = ?)
    `).run("Not sent. An earlier attempt may already have gone out", now, draft.id);
    if (draft.reported === "sent" || draft.reported === reported) return;
    this.db.prepare(`
      UPDATE contractor_drafts SET reported = ?, state = 'approved', reason = NULL, outbox_draft_id = ?, sent_text = ?,
        decided_at = COALESCE(decided_at, ?) WHERE id = ?
    `).run(reported, attempt.draftId, attempt.text, now, draft.id);
  }

  /** The other attempts at the same contractor draft that `markContractorDraftSent` stopped when `outbox` was stored. */
  listAttemptsStoppedBy(outbox: OutboxRecord): OutboxRecord[] {
    if (outbox.state !== "sent" && outbox.state !== "uncertain") return [];
    const rows = this.db.prepare(`
      SELECT * FROM outbox WHERE state = 'denied' AND updated_at = ? AND draft_id IN (
        SELECT other.outbox_draft_id FROM contractor_sends AS other
        JOIN contractor_sends AS this ON this.contractor_draft_id = other.contractor_draft_id
        WHERE this.outbox_draft_id = ?)
    `).all(outbox.updatedAt, outbox.draftId) as SqlRow[];
    return rows.map((row) => this.mapPublicOutbox(row));
  }

  /**
   * A queued send can fail after its approval was answered. Those drafts go back to pending too, unless that send
   * was ever reported as sent or uncertain: a later report of a failure is not proof that nobody received it.
   */
  releaseFailedContractorDrafts(): void {
    this.db.prepare(`
      UPDATE contractor_drafts SET state = 'pending', sent_text = NULL, decided_at = NULL
      WHERE state = 'approved' AND reported IS NULL
        AND outbox_draft_id IN (SELECT draft_id FROM outbox WHERE state = 'failed_before_send')
    `).run();
  }

  /**
   * A restart can interrupt an approval before its message left the hub. Nothing was sent, so the draft waits again.
   * Call it only while no approval is running.
   */
  recoverInterruptedContractorDrafts(now: number): void {
    this.withTransaction(() => {
      this.db.prepare(`
        UPDATE outbox SET state = 'denied', error = ?, updated_at = ?
        WHERE state = 'prepared' AND draft_id IN (SELECT outbox_draft_id FROM contractor_sends)
      `).run(CONTRACTOR_DRAFT_NOT_SENT, now);
      this.db.prepare(`
        UPDATE contractor_drafts SET state = 'pending', sent_text = NULL, decided_at = NULL
        WHERE state = 'approved' AND reported IS NULL
          AND outbox_draft_id IN (SELECT draft_id FROM outbox WHERE state = 'denied')
      `).run();
    });
  }

  /** Puts a claimed draft back when that send attempt reached nobody. */
  releaseContractorDraft(id: string, outboxDraftId: string): void {
    this.db.prepare(`
      UPDATE contractor_drafts SET state = 'pending', sent_text = NULL, decided_at = NULL
      WHERE id = ? AND state = 'approved' AND outbox_draft_id = ? AND reported IS NULL
    `).run(id, outboxDraftId);
  }

  rejectContractorDraft(id: string, reason: string | null, now: number): boolean {
    return Number(this.db.prepare(`
      UPDATE contractor_drafts SET state = 'rejected', reason = ?, decided_at = ? WHERE id = ? AND state = 'pending'
    `).run(reason, now, id).changes) > 0;
  }

  /**
   * WARNING: Like the claim of an approval, this is one conditional update, so a draft is either sent or withdrawn.
   * An attempt that may still go out also stops it.
   */
  withdrawContractorDraft(id: string, personId: string, now: number): boolean {
    this.releaseFailedContractorDrafts();
    return Number(this.db.prepare(`
      UPDATE contractor_drafts SET state = 'withdrawn', decided_at = ?
      WHERE id = ? AND person_id = ? AND state = 'pending' AND reported IS NULL AND NOT EXISTS (
        SELECT 1 FROM contractor_sends s JOIN outbox o ON o.draft_id = s.outbox_draft_id
        WHERE s.contractor_draft_id = contractor_drafts.id AND o.state IN ('queued', 'dispatching', 'uncertain', 'sent'))
    `).run(now, id, personId).changes) > 0;
  }

  private mapContractorPerson(row: SqlRow): ContractorPersonRecord {
    return {
      id: String(row.id),
      name: String(row.name),
      email: String(row.email),
      enabled: Number(row.enabled) === 1,
      mcpEnabled: Number(row.mcp_enabled) === 1,
      canSend: Number(row.can_send) === 1,
      aiCanSend: Number(row.ai_can_send) === 1,
      createdAt: Number(row.created_at),
      lastSeenAt: row.last_seen_at === null ? null : Number(row.last_seen_at),
    };
  }

  /** Copies the config's list once. A removed person still counts, so nobody comes back after a restart. */
  seedContractorPeople(people: readonly ContractorPersonConfig[], now: number): void {
    this.withTransaction(() => {
      if (this.db.prepare("SELECT 1 FROM contractor_people LIMIT 1").get()) return;
      for (const { threads, ...person } of people) {
        this.addContractorPerson(person, now);
        this.updateContractorGrants(person.id, threads.map(({ id, visibleFrom }) =>
          ({ threadId: id, visibleFrom: Date.parse(visibleFrom) })), [], now);
      }
    });
  }

  /** People who were not removed, by name. */
  listContractorPeople(): ContractorPersonRecord[] {
    const rows = this.db.prepare("SELECT * FROM contractor_people WHERE removed_at IS NULL ORDER BY name COLLATE NOCASE, id").all();
    return rows.map((row) => this.mapContractorPerson(row as SqlRow));
  }

  getContractorPerson(id: string): ContractorPersonRecord | null {
    const row = this.db.prepare("SELECT * FROM contractor_people WHERE id = ? AND removed_at IS NULL").get(id);
    return row ? this.mapContractorPerson(row as SqlRow) : null;
  }

  findContractorByEmail(email: string): ContractorPersonRecord | null {
    const row = this.db.prepare("SELECT * FROM contractor_people WHERE email = ? AND removed_at IS NULL").get(email);
    return row ? this.mapContractorPerson(row as SqlRow) : null;
  }

  /** Also true for someone who is off or was removed, and for an address they had before. */
  wasEverContractor(email: string): boolean {
    return this.db.prepare("SELECT 1 FROM contractor_emails WHERE email = ?").get(email) !== undefined;
  }

  private rememberContractorEmail(email: string): void {
    this.db.prepare("INSERT OR IGNORE INTO contractor_emails (email) VALUES (?)").run(email);
  }

  addContractorPerson(person: Pick<ContractorPerson, "id" | "name" | "email">, now: number): void {
    this.withTransaction(() => {
      this.db.prepare("INSERT INTO contractor_people (id, name, email, created_at) VALUES (?, ?, ?, ?)")
        .run(person.id, person.name, person.email, now);
      this.rememberContractorEmail(person.email);
      this.addContractorChange(person, "person_added", now);
    });
  }

  updateContractorPerson(before: ContractorPersonRecord, after: ContractorPersonRecord, now: number): void {
    this.withTransaction(() => {
      this.db.prepare(`
        UPDATE contractor_people SET name = ?, email = ?, enabled = ?, mcp_enabled = ?, can_send = ?, ai_can_send = ? WHERE id = ?
      `).run(
        after.name, after.email, Number(after.enabled), Number(after.mcpEnabled), Number(after.canSend), Number(after.aiCanSend), after.id,
      );
      this.rememberContractorEmail(after.email);
      if (after.name !== before.name || after.email !== before.email) this.addContractorChange(after, "person_updated", now);
      if (after.enabled !== before.enabled) this.addContractorChange(after, after.enabled ? "access_on" : "access_off", now);
      if (after.mcpEnabled !== before.mcpEnabled) this.addContractorChange(after, after.mcpEnabled ? "mcp_on" : "mcp_off", now);
      if (after.canSend !== before.canSend) this.addContractorChange(after, after.canSend ? "send_on" : "send_off", now);
      if (after.aiCanSend !== before.aiCanSend) this.addContractorChange(after, after.aiCanSend ? "ai_send_on" : "ai_send_off", now);
    });
  }

  removeContractorPerson(person: ContractorPersonRecord, now: number): void {
    this.withTransaction(() => {
      this.db.prepare("UPDATE contractor_people SET removed_at = ? WHERE id = ?").run(now, person.id);
      this.db.prepare("DELETE FROM contractor_grants WHERE person_id = ?").run(person.id);
      this.db.prepare("DELETE FROM contractor_reads WHERE person_id = ?").run(person.id);
      this.addContractorChange(person, "person_removed", now);
    });
  }

  setContractorSeen(id: string, now: number): void {
    this.db.prepare("UPDATE contractor_people SET last_seen_at = ? WHERE id = ?").run(now, id);
  }

  listContractorGrants(personId: string): ContractorGrantRecord[] {
    const rows = this.db.prepare("SELECT * FROM contractor_grants WHERE person_id = ? ORDER BY created_at, thread_id")
      .all(personId) as SqlRow[];
    return rows.map((row) => ({
      threadId: String(row.thread_id), visibleFrom: Number(row.visible_from), createdAt: Number(row.created_at),
    }));
  }

  /** WARNING: This is the access check of a request that can have waited for its body, so it reads the person again too. */
  contractorVisibleFrom(personId: string, threadId: string): number | null {
    const row = this.db.prepare(`
      SELECT g.visible_from FROM ${GRANTED_SQL} WHERE g.person_id = ? AND g.thread_id = ?
    `).get(personId, threadId) as SqlRow | undefined;
    return row ? Number(row.visible_from) : null;
  }

  updateContractorGrants(
    personId: string, set: readonly ContractorGrant[], remove: readonly string[], now: number,
  ): void {
    this.withTransaction(() => {
      const person = this.getContractorPerson(personId)!;
      const before = new Map(this.listContractorGrants(personId).map(({ threadId, visibleFrom }) => [threadId, visibleFrom]));
      for (const { threadId, visibleFrom } of set) {
        const earlier = before.get(threadId);
        if (earlier === visibleFrom) continue;
        this.db.prepare(`
          INSERT INTO contractor_grants (person_id, thread_id, visible_from, created_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (person_id, thread_id) DO UPDATE SET visible_from = excluded.visible_from
        `).run(personId, threadId, visibleFrom, now);
        this.addContractorChange(person, earlier === undefined ? "thread_added" : "thread_date_changed", now, threadId, visibleFrom);
      }
      for (const threadId of remove) {
        if (!before.has(threadId)) continue;
        this.db.prepare("DELETE FROM contractor_grants WHERE person_id = ? AND thread_id = ?").run(personId, threadId);
        this.db.prepare("DELETE FROM contractor_reads WHERE person_id = ? AND thread_id = ?").run(personId, threadId);
        this.addContractorChange(person, "thread_removed", now, threadId);
      }
    });
  }

  private addContractorChange(
    person: Pick<ContractorPerson, "id" | "name">, kind: ContractorChange["kind"], now: number,
    threadId: string | null = null, visibleFrom: number | null = null,
  ): void {
    this.db.prepare(`
      INSERT INTO contractor_changes (at, person_id, person_name, kind, thread_id, thread_title, visible_from)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(now, person.id, person.name, kind, threadId,
      threadId && (this.getThread(threadId)?.title ?? this.lastSharedTitle(threadId)), visibleFrom);
  }

  listContractorChanges(limit: number): ContractorChange[] {
    const rows = this.db.prepare("SELECT * FROM contractor_changes ORDER BY id DESC LIMIT ?").all(limit) as SqlRow[];
    return rows.map((row) => ({
      id: String(row.id),
      at: Number(row.at),
      personId: String(row.person_id),
      personName: String(row.person_name),
      kind: String(row.kind) as ContractorChange["kind"],
      threadId: row.thread_id === null ? null : String(row.thread_id),
      threadTitle: row.thread_title === null ? null : String(row.thread_title),
      visibleFrom: row.visible_from === null ? null : Number(row.visible_from),
    }));
  }

  /** What a conversation was called when it was last shared, for one that is gone. */
  lastSharedTitle(threadId: string): string | null {
    const row = this.db.prepare(`
      SELECT thread_title FROM contractor_changes WHERE thread_id = ? AND thread_title IS NOT NULL ORDER BY id DESC LIMIT 1
    `).get(threadId) as SqlRow | undefined;
    return row ? String(row.thread_title) : null;
  }

  /** Conversations for the owner to share, newest first. `q` also finds the people in them by saved contact name. */
  findThreadsToShare(
    query: ListContractorThreadOptionsQuery, limit: number,
  ): { readonly threads: readonly CommsThread[]; readonly nextCursor: string | null } {
    const cursor = query.cursor ? decodeThreadCursor(query.cursor) : null;
    const q = query.q?.trim().toLowerCase();
    const rows = this.db.prepare(`
      SELECT t.*, c.name AS client_name FROM threads t LEFT JOIN clients c ON c.id = t.client_id
      WHERE ${LISTED_SQL} AND t.channel = COALESCE(:channel, t.channel) AND t.client_id = COALESCE(:clientId, t.client_id)
        AND (:ts IS NULL OR (t.last_message_at, t.id) < (:ts, :id))
      ORDER BY t.last_message_at DESC, t.id DESC
    `).iterate({
      channel: query.channel ?? null, clientId: query.clientId ?? null, ts: cursor?.ts ?? null, id: cursor?.id ?? null,
    }) as Iterable<SqlRow>;
    const threads: CommsThread[] = [];
    for (const row of rows) {
      if (q && !this.isShareMatch(row, q)) continue;
      threads.push(this.mapThreadRow(row));
      if (threads.length > limit) break;
    }
    const page = threads.slice(0, limit);
    const last = threads.length > limit ? page.at(-1) : undefined;
    return { threads: page, nextCursor: last ? encodeThreadCursor(last.lastMessageAt, last.id) : null };
  }

  private isShareMatch(row: SqlRow, q: string): boolean {
    const has = (value: unknown) => typeof value === "string" && value.toLowerCase().includes(q);
    const handles = [String(row.external_id), ...safeJsonParse<string[]>(row.participant_handles_json, [])];
    return has(row.title) || has(row.client_name) || has(row.last_message_sender) || handles.some(has) ||
      handles.some((handle) => has(this.contactName(String(row.channel), [handle])));
  }

  /** The changed message, or null when it already had exactly these reactions. */
  private setMessageReactions(messageId: string, reactions: readonly CommsReaction[]): CommsMessage | null {
    const msg = this.getMessageById(messageId);
    if (!msg || msg.deleted) return null;
    const same = msg.reactions.length === reactions.length &&
      reactions.every(r => msg.reactions.some(known => isSameReaction(known, r)));
    if (same) return null;
    this.db.prepare("UPDATE messages SET reactions_json = ? WHERE id = ?").run(JSON.stringify(reactions), messageId);
    return { ...msg, reactions };
  }

  updateMessageReaction(
    messageId: string, reaction: CommsReaction, remove: boolean, replacesOwn = false,
  ): CommsMessage | null {
    return this.withTransaction(() => {
      const msg = this.getMessageById(messageId);
      if (!msg || msg.deleted) return null;
      const known = msg.reactions.find(r => isSameReaction(r, reaction));
      const learnsId = known && reaction.externalId && known.externalId !== reaction.externalId;
      const kept = replacesOwn && !remove
        ? msg.reactions.filter(r => r === known || reactor(r) !== reactor(reaction)) : msg.reactions;
      if (remove ? !known : known && !learnsId && kept.length === msg.reactions.length) return msg;
      const reactions = remove ? kept.filter(r => r !== known)
        : known ? kept.map(r => r === known && learnsId ? { ...r, externalId: reaction.externalId } : r)
        : [...kept, reaction];
      this.db.prepare("UPDATE messages SET reactions_json = ? WHERE id = ?").run(JSON.stringify(reactions), messageId);
      return { ...msg, reactions };
    });
  }

  applyMessageEdit(messageId: string, newText: string, ts: number): CommsMessage | null {
    return this.withTransaction(() => {
      const msg = this.getMessageById(messageId);
      if (!msg || msg.deleted) return null;
      if (msg.text === newText) return msg;
      const edits = [...msg.edits, { ts, text: msg.text }];
      this.db.prepare("UPDATE messages SET text = ?, edits_json = ? WHERE id = ?")
        .run(newText, JSON.stringify(edits), messageId);
      this.upsertMessageFts(messageId, msg.threadId, msg.channel, msg.sender, msg.subject ?? "",
        newText, msg.attachments.map(a => a.transcript).filter(Boolean).join("\n"));
      this.refreshThreadSummary(msg.threadId, {});
      const updated = { ...msg, text: newText, edits };
      return { ...updated, formatted: this.buildFormattedMessage(updated) };
    });
  }

  markMessageDeletedById(messageId: string): CommsMessage | null {
    return this.withTransaction(() => {
      const msg = this.getMessageById(messageId);
      if (!msg) return null;
      this.db.prepare("UPDATE messages SET deleted = 1 WHERE id = ?").run(messageId);
      this.deleteMessageFts(messageId);
      this.refreshThreadSummary(msg.threadId, {});
      return { ...msg, deleted: true, formatted: null };
    });
  }

  getMessageById(messageId: string, thread?: CommsThread | null): CommsMessage | null {
    const row = this.db
      .prepare("SELECT * FROM messages WHERE id = ?")
      .get(messageId) as SqlRow | undefined;
    return row ? this.mapMessageRow(row, thread) : null;
  }

  getLatestMessage(threadId: string): CommsMessage | null {
    const row = this.db
      .prepare(
        "SELECT * FROM messages WHERE thread_id = ? ORDER BY ts DESC, id DESC LIMIT 1",
      )
      .get(threadId) as SqlRow | undefined;
    return row ? this.mapMessageRow(row) : null;
  }

  getLatestMessageByArrival(threadId: string): CommsMessage | null {
    const row = this.db
      .prepare(
        "SELECT * FROM messages WHERE thread_id = ? ORDER BY ts DESC, rowid DESC LIMIT 1",
      )
      .get(threadId) as SqlRow | undefined;
    return row ? this.mapMessageRow(row) : null;
  }

  getLatestMessageAfterSeq(threadId: string, seq: number): CommsMessage | null {
    const row = this.db
      .prepare(
        "SELECT * FROM messages WHERE thread_id = ? AND rowid > ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(threadId, seq) as SqlRow | undefined;
    return row ? this.mapMessageRow(row) : null;
  }

  updateThreadState(threadId: string, patch: UpdateThreadStateRequest): CommsThread | null {
    const existing = this.getThread(threadId);
    if (!existing) return null;
    threadId = existing.id;

    if (patch.clientId !== undefined) {
      const clientExists = this.db
        .prepare("SELECT id FROM clients WHERE id = ?")
        .get(patch.clientId);
      if (!clientExists) {
        const now = Date.now();
        this.db
          .prepare(
            "INSERT INTO clients (id, name, slug, repo_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(patch.clientId, patch.clientId, patch.clientId, null, now, now);
      }
    }

    const rawRow = this.db
      .prepare("SELECT manual_override, last_message_from_me, noise_kind, labels_json, needs_reply FROM threads WHERE id = ?")
      .get(threadId) as SqlRow | undefined;

    const nextUnread =
      patch.unreadCount !== undefined ? Math.max(0, patch.unreadCount) : existing.unreadCount;
    const nextSnoozed =
      patch.snoozedUntil !== undefined ? patch.snoozedUntil : existing.snoozedUntil;
    const nextClientId = patch.clientId ?? existing.clientId;
    const nextMuted = patch.muted !== undefined ? patch.muted : existing.muted;
    const nextLabels =
      patch.labels !== undefined
        ? patch.labels.map((l) => l.trim()).filter(Boolean)
        : (existing.labels ?? []);
    const nextNoiseKind =
      patch.noiseKind !== undefined
        ? patch.noiseKind
        : (rawRow?.noise_kind ? (String(rawRow.noise_kind) as NoiseKind) : null);
    const hasManualEdit =
      patch.clientId !== undefined || patch.labels !== undefined || patch.noiseKind !== undefined;
    const nextManualOverride = patch.clearManualOverride
      ? 0
      : hasManualEdit
        ? 1
        : Number(rawRow?.manual_override ?? 0);
    const fromMe = Number(rawRow?.last_message_from_me ?? 0) === 1;
    const nextNeedsReply =
      patch.noiseKind !== undefined
        ? fromMe || nextNoiseKind !== null
          ? 0
          : 1
        : Number(rawRow?.needs_reply ?? 0);

    this.db
      .prepare(
        `UPDATE threads SET
           unread_count = ?,
           snoozed_until = ?,
           client_id = ?,
           muted = ?,
           labels_json = ?,
           noise_kind = ?,
           needs_reply = ?,
           manual_override = ?,
           updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextUnread,
        nextSnoozed,
        nextClientId,
        nextMuted ? 1 : 0,
        JSON.stringify(nextLabels),
        nextNoiseKind,
        nextNeedsReply,
        nextManualOverride,
        Date.now(),
        threadId,
      );

    return this.getThread(threadId);
  }

  markThreadRead(threadId: string): CommsThread | null {
    return this.updateThreadState(threadId, { unreadCount: 0 });
  }

  search(query: SearchQuery): SearchResponse {
    const ftsQuery = buildFtsQuery(query.q);
    if (!ftsQuery) {
      return { query: query.q, hits: [] };
    }
    const limit = Math.min(200, Math.max(1, query.limit ?? 50));
    const conditions: string[] = ["messages_fts MATCH ?"];
    const params: (string | number)[] = [ftsQuery];

    if (query.channel) {
      conditions.push("m.channel = ?");
      params.push(query.channel);
    }
    if (query.clientId) {
      conditions.push("t.client_id = ?");
      params.push(query.clientId);
    }
    conditions.push("m.deleted = 0");

    const rows = this.db
      .prepare(
        `SELECT m.*,
                t.title AS thread_title,
                t.client_id AS thread_client_id,
                snippet(messages_fts, -1, '[', ']', '…', 16) AS fts_snippet
         FROM messages_fts
         JOIN messages m ON m.id = messages_fts.message_id
         JOIN threads t ON t.id = m.thread_id
         WHERE ${conditions.join(" AND ")}
         ORDER BY bm25(messages_fts), m.ts DESC
         LIMIT ?`,
      )
      .all(...params, limit) as SqlRow[];

    const hits: SearchHit[] = rows.map((r) => {
      const ftsSnippet = r.fts_snippet == null ? "" : cleanFtsSnippet(String(r.fts_snippet));
      return {
        message: this.mapMessageRow(r),
        threadTitle: String(r.thread_title ?? ""),
        clientId: String(r.thread_client_id ?? "unsorted"),
        snippet: ftsSnippet || makePreview(String(r.text ?? ""), String(r.channel ?? "") || undefined),
      };
    });
    return { query: query.q, hits };
  }

  saveAttachment(record: StoredAttachmentRecord): CommsAttachment {
    this.db
      .prepare(
        `INSERT INTO attachments (
           id, message_id, external_id, name, mime, size, sha256, storage_path,
           transcript, transcript_status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           message_id = excluded.message_id,
           external_id = excluded.external_id,
           name = excluded.name,
           mime = excluded.mime,
           size = excluded.size,
           sha256 = excluded.sha256,
           storage_path = excluded.storage_path,
           transcript = excluded.transcript,
           transcript_status = excluded.transcript_status`,
      )
      .run(
        record.id,
        record.messageId,
        record.externalId,
        record.name,
        record.mime,
        record.size,
        record.sha256,
        record.storagePath,
        record.transcript,
        record.transcriptStatus,
        record.createdAt,
      );
    return {
      id: record.id,
      externalId: record.externalId,
      name: record.name,
      mime: record.mime,
      size: record.size,
      transcript: record.transcript,
      transcriptStatus: record.transcriptStatus,
      url: `/api/attachments/${encodeURIComponent(record.id)}`,
    };
  }

  setAttachmentFile(
    id: string,
    file: { name: string; mime: string; size: number; sha256: string; storagePath: string },
  ): void {
    this.db
      .prepare("UPDATE attachments SET name = ?, mime = ?, size = ?, sha256 = ?, storage_path = ? WHERE id = ?")
      .run(file.name, file.mime, file.size, file.sha256, file.storagePath, id);
  }

  /** Whether the file belongs to a message the Mac worker is sending right now. */
  isMacSendAttachment(id: string): boolean {
    return this.db
      .prepare(
        `SELECT attachment_ids_json FROM outbox
         WHERE target_host = 'mac-edge' AND state = 'dispatching' AND instr(attachment_ids_json, ?) > 0`,
      )
      .all(JSON.stringify(id)).length > 0;
  }

  /** What each file holds, for telling the same message apart from a new one. */
  fileKeys(attachmentIds: readonly string[]): string[] {
    return attachmentIds.map((id) => this.getAttachment(id)?.sha256 ?? id);
  }

  findCallMix(externalId: string, path: string) {
    const row = this.db.prepare("SELECT id FROM attachments WHERE external_id = ? AND storage_path = ?")
      .get(externalId, path);
    return row && this.getAttachment(String(row.id));
  }

  getAttachment(id: string): StoredAttachmentRecord | null {
    const row = this.db
      .prepare("SELECT * FROM attachments WHERE id = ?")
      .get(id) as SqlRow | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      messageId: row.message_id ? String(row.message_id) : null,
      externalId: row.external_id ? String(row.external_id) : null,
      name: row.name ? String(row.name) : null,
      mime: row.mime ? String(row.mime) : null,
      size: row.size !== null && row.size !== undefined ? Number(row.size) : null,
      sha256: row.sha256 ? String(row.sha256) : null,
      storagePath: row.storage_path ? String(row.storage_path) : null,
      transcript: row.transcript ? String(row.transcript) : null,
      transcriptStatus: String(row.transcript_status ?? "none") as TranscriptStatus,
      createdAt: Number(row.created_at),
    };
  }

  enqueueTranscription(messageId: string, attachmentId: string): void {
    this.db.prepare(`INSERT INTO transcription_jobs(attachment_id, message_id, available_at) VALUES (?, ?, ?)
      ON CONFLICT(attachment_id) DO NOTHING`).run(attachmentId, messageId, Date.now());
  }

  transcriptionJobs(limit: number): TranscriptionJob[] {
    return this.db.prepare(`SELECT attachment_id AS attachmentId, message_id AS messageId,
      attempts, available_at AS availableAt FROM transcription_jobs ORDER BY available_at, rowid LIMIT ?`)
      .all(limit).map(row => ({
        attachmentId: String(row.attachmentId), messageId: String(row.messageId),
        attempts: Number(row.attempts), availableAt: Number(row.availableAt),
      }));
  }

  retryTranscription(job: TranscriptionJob, availableAt: number): void {
    this.db.prepare(`UPDATE transcription_jobs SET attempts = attempts + 1, available_at = ?
      WHERE attachment_id = ? AND message_id = ?`).run(availableAt, job.attachmentId, job.messageId);
  }

  removeTranscription(job: TranscriptionJob): void {
    this.db.prepare("DELETE FROM transcription_jobs WHERE attachment_id = ? AND message_id = ?")
      .run(job.attachmentId, job.messageId);
  }

  setMessageTranscript(messageId: string, id: string, text: string | null): CommsMessage | null {
    return this.withTransaction(() => {
      const msg = this.getMessageById(messageId);
      if (!msg || msg.deleted || this.getAttachment(id)?.messageId !== messageId) return null;
      const updated = this.updateAttachmentTranscript(id, text, text ? "ok" : "unavailable");
      if (!updated) return null;
      const attachments = msg.attachments.map(a => a.id === id
        ? { ...a, transcript: updated.transcript, transcriptStatus: updated.transcriptStatus } : a);
      this.db.prepare("UPDATE messages SET attachments_json = ? WHERE id = ?").run(JSON.stringify(attachments), messageId);
      this.upsertMessageFts(messageId, msg.threadId, msg.channel, msg.sender, msg.subject ?? "",
        msg.text, attachments.map(a => a.transcript).filter(Boolean).join("\n"));
      return { ...msg, attachments };
    });
  }

  updateAttachmentTranscript(
    id: string,
    transcript: string | null,
    status: TranscriptStatus,
  ): CommsAttachment | null {
    const existing = this.getAttachment(id);
    if (!existing) return null;
    this.db
      .prepare("UPDATE attachments SET transcript = ?, transcript_status = ? WHERE id = ?")
      .run(transcript, status, id);
    return {
      id: existing.id,
      externalId: existing.externalId,
      name: existing.name,
      mime: existing.mime,
      size: existing.size,
      transcript,
      transcriptStatus: status,
      url: `/api/attachments/${encodeURIComponent(existing.id)}`,
    };
  }

  private mapPublicOutbox(row: SqlRow) {
    const { replyMode, newChatTo } = safeJsonParse<DraftOptions>(row.options_json, {});
    return {
      draftId: String(row.draft_id),
      clientRequestId: row.client_request_id ? String(row.client_request_id) : null,
      threadId: String(row.thread_id),
      channel: String(row.channel),
      targetHost: String(row.target_host) as OutboxTargetHost,
      state: String(row.state) as OutboxState,
      text: String(row.text),
      textHash: String(row.text_hash),
      externalMessageId: row.external_message_id ? String(row.external_message_id) : null,
      error: row.error ? String(row.error) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      kind: Number(row.voice_note) === 1 ? "voice" : "text",
      subject: row.subject ? String(row.subject) : null,
      cc: safeJsonParse<string[]>(row.cc_json, []),
      attachmentIds: safeJsonParse<string[]>(row.attachment_ids_json, []),
      ...(replyMode && { replyMode }),
      source: row.source ? String(row.source) : null,
      verdict: safeJsonParse<GateVerdict>(row.verdict_json, {
        mode: "enforce",
        allow: false,
        wouldAllow: false,
        hardBlocked: true,
        requiredConfirmations: [],
        findings: [],
      }),
      expiresAt: Number(row.expires_at),
      ...(newChatTo && { newChatTo }),
    } satisfies OutboxRecord;
  }

  // WARNING: This arrival sequence assumes in-place upserts and soft deletion, including late arrivals.
  threadHeadSeq(threadId: string): number {
    const row = this.db.prepare("SELECT MAX(rowid) AS head FROM messages WHERE thread_id = ?").get(threadId);
    return Number(row?.head ?? 0);
  }

  private mapInternalOutbox(row: SqlRow): InternalOutboxRecord {
    return {
      ...this.mapPublicOutbox(row),
      options: JSON.parse(String(row.options_json)) as DraftOptions,
      accountId: String(row.account_id),
      externalThreadId: String(row.external_thread_id),
      isGroup: Number(row.is_group) === 1,
      dupKey: String(row.dup_key),
      replyToId: row.reply_to_id ? String(row.reply_to_id) : null,
      replyToExternalId: row.reply_to_external_id ? String(row.reply_to_external_id) : null,
      sinceMessageId: row.since_message_id ? String(row.since_message_id) : null,
      voiceNote: Number(row.voice_note) === 1,
    };
  }

  insertOutbox(input: InsertOutboxInput): InternalOutboxRecord {
    return this.withTransaction(() => {
      const stored = this.insertOutboxRow(input);
      // WARNING: Stored together. A message without its draft could be sent on its own, and the draft again after it.
      if (input.contractorDraftId) {
        this.db.prepare("INSERT INTO contractor_sends (outbox_draft_id, contractor_draft_id) VALUES (?, ?)")
          .run(input.draftId, input.contractorDraftId);
      }
      return stored;
    });
  }

  private insertOutboxRow(input: InsertOutboxInput): InternalOutboxRecord {
    const now = input.now ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO outbox (
           draft_id, client_request_id, thread_id, channel, account_id, external_thread_id,
           is_group, target_host, state, text, text_hash, dup_key, subject, cc_json,
           reply_to_id, reply_to_external_id, attachment_ids_json, since_message_id,
           voice_note, source, verdict_json, expires_at, external_message_id, error,
           created_at, updated_at, options_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.draftId,
        input.clientRequestId ?? null,
        input.threadId,
        input.channel,
        input.accountId,
        input.externalThreadId,
        input.isGroup ? 1 : 0,
        input.targetHost,
        input.state,
        input.text,
        input.textHash,
        input.dupKey,
        input.subject ?? null,
        JSON.stringify(input.cc ?? []),
        input.replyToId ?? null,
        input.replyToExternalId ?? null,
        JSON.stringify(input.attachmentIds ?? []),
        input.sinceMessageId ?? null,
        input.voiceNote ? 1 : 0,
        input.source ?? null,
        JSON.stringify(input.verdict),
        input.expiresAt,
        null,
        null,
        now,
        now,
        JSON.stringify(input.options ?? {}),
      );
    return this.getOutboxByDraftId(input.draftId)!;
  }

  getOutboxByDraftId(draftId: string): InternalOutboxRecord | null {
    const row = this.db
      .prepare("SELECT * FROM outbox WHERE draft_id = ?")
      .get(draftId) as SqlRow | undefined;
    return row ? this.mapInternalOutbox(row) : null;
  }

  getOutboxByClientRequestId(clientRequestId: string): InternalOutboxRecord | null {
    const row = this.db
      .prepare("SELECT * FROM outbox WHERE client_request_id = ?")
      .get(clientRequestId) as SqlRow | undefined;
    return row ? this.mapInternalOutbox(row) : null;
  }

  findDuplicateOutbox(
    dupKey: string,
    sinceTs: number,
    excludeDraftId?: string,
  ): InternalOutboxRecord | null {
    const row = excludeDraftId
      ? (this.db
          .prepare(
            `SELECT * FROM outbox
             WHERE dup_key = ?
               AND state IN ('queued', 'dispatching', 'sent', 'uncertain')
               AND updated_at >= ?
               AND draft_id != ?
             ORDER BY updated_at DESC
             LIMIT 1`,
          )
          .get(dupKey, sinceTs, excludeDraftId) as SqlRow | undefined)
      : (this.db
          .prepare(
            `SELECT * FROM outbox
             WHERE dup_key = ?
               AND state IN ('queued', 'dispatching', 'sent', 'uncertain')
               AND updated_at >= ?
             ORDER BY updated_at DESC
             LIMIT 1`,
          )
          .get(dupKey, sinceTs) as SqlRow | undefined);
    return row ? this.mapInternalOutbox(row) : null;
  }

  updateOutbox(
    draftId: string,
    patch: {
      readonly state?: OutboxState;
      readonly clientRequestId?: string | null;
      readonly externalMessageId?: string | null;
      readonly error?: string | null;
      readonly verdict?: GateVerdict;
      readonly targetHost?: OutboxTargetHost;
      /** Never part of an outbox record. Any later update forgets it. */
      readonly pendingDelivery?: PendingDelivery;
      readonly now?: number;
    },
  ): OutboxRecord | null {
    const existing = this.getOutboxByDraftId(draftId);
    if (!existing) return null;

    const now = patch.now ?? Date.now();
    this.withTransaction(() => {
      this.db
        .prepare(
          `UPDATE outbox SET
             state = ?,
             client_request_id = ?,
             external_message_id = ?,
             error = ?,
             verdict_json = ?,
             target_host = ?,
             pending_delivery_json = ?,
             updated_at = ?
           WHERE draft_id = ?`,
        )
        .run(
          patch.state ?? existing.state,
          patch.clientRequestId !== undefined ? patch.clientRequestId : existing.clientRequestId,
          patch.externalMessageId !== undefined ? patch.externalMessageId : existing.externalMessageId,
          patch.error !== undefined ? patch.error : existing.error,
          patch.verdict ? JSON.stringify(patch.verdict) : JSON.stringify(existing.verdict),
          patch.targetHost ?? existing.targetHost,
          patch.pendingDelivery ? JSON.stringify(patch.pendingDelivery) : null,
          now,
          draftId,
        );
      if (patch.state === "sent" || patch.state === "uncertain") this.markContractorDraftSent(existing, patch.state, now);
    });
    const updated = this.db
      .prepare("SELECT * FROM outbox WHERE draft_id = ?")
      .get(draftId) as SqlRow | undefined;
    return updated ? this.mapPublicOutbox(updated) : null;
  }

  /** Notes that one message was delivered. Returns the uncertain send that this completes, now stored as sent, if any. */
  confirmDelivery(
    channel: ChannelId, accountId: string, externalThreadId: string, externalMessageId: string, now: number,
  ): ConfirmedSend | null {
    return this.withTransaction(() => {
      const rows = this.db.prepare(`
        SELECT draft_id, external_thread_id, pending_delivery_json FROM outbox
        WHERE channel = ? AND account_id = ? AND state = 'uncertain' AND pending_delivery_json IS NOT NULL
      `).all(channel, accountId) as SqlRow[];
      for (const row of rows) {
        const draftId = String(row.draft_id);
        const receipt = JSON.parse(String(row.pending_delivery_json)) as PendingDelivery;
        // A new-chat send names the room its first message actually opened; others reuse the draft's room.
        const expectedRoom = receipt.externalThreadId ?? String(row.external_thread_id);
        if (expectedRoom !== externalThreadId) continue;
        if (!receipt.unconfirmedIds.includes(externalMessageId)) continue;
        const unconfirmedIds = receipt.unconfirmedIds.filter((id) => id !== externalMessageId);
        if (unconfirmedIds.length > 0) {
          this.db.prepare("UPDATE outbox SET pending_delivery_json = ? WHERE draft_id = ?")
            .run(JSON.stringify({ ...receipt, unconfirmedIds }), draftId);
          return null;
        }
        const outbox = this.updateOutbox(draftId, {
          state: "sent", externalMessageId: receipt.externalMessageId, error: null, now,
        })!;
        return { draft: this.getOutboxByDraftId(draftId)!, outbox, receipt };
      }
      return null;
    });
  }

  claimEdgeOutbox(
    channels?: readonly ChannelId[],
    limit: number = 25,
    targetHost: OutboxTargetHost = "mac-edge",
  ): { items: EdgePullItem[]; records: OutboxRecord[] } {
    const maxItems = Math.min(100, Math.max(1, limit));
    return this.withTransaction(() => {
      let rows: SqlRow[];
      if (channels && channels.length > 0) {
        const placeholders = channels.map(() => "?").join(", ");
        rows = this.db
          .prepare(
            `SELECT * FROM outbox
             WHERE target_host = ?
               AND state = 'queued'
               AND channel IN (${placeholders})
             ORDER BY created_at ASC
             LIMIT ?`,
          )
          .all(targetHost, ...channels, maxItems) as SqlRow[];
      } else {
        rows = this.db
          .prepare(
            `SELECT * FROM outbox
             WHERE target_host = ?
               AND state = 'queued'
             ORDER BY created_at ASC
             LIMIT ?`,
          )
          .all(targetHost, maxItems) as SqlRow[];
      }

      const now = Date.now();
      const updateStmt = this.db.prepare(
        "UPDATE outbox SET state = 'dispatching', updated_at = ? WHERE draft_id = ?",
      );
      const items: EdgePullItem[] = [];
      const records: OutboxRecord[] = [];
      for (const row of rows) {
        const draftId = String(row.draft_id);
        const openedFor = this.outgrownFirstChat(String(row.thread_id));
        if (openedFor) {
          const stopped = this.updateOutbox(draftId, { state: "failed_before_send", error: outgrownMessage(openedFor), now });
          if (stopped) records.push(stopped);
          continue;
        }
        updateStmt.run(now, draftId);
        const mapped = this.mapInternalOutbox({ ...row, state: "dispatching", updated_at: now });
        items.push({
          draftId: mapped.draftId,
          clientRequestId: mapped.clientRequestId ?? mapped.draftId,
          channel: mapped.channel,
          accountId: mapped.accountId,
          externalThreadId: mapped.externalThreadId,
          text: mapped.text,
          subject: mapped.subject,
          replyToExternalId: mapped.replyToExternalId,
          isGroup: mapped.isGroup,
          voiceNote: mapped.voiceNote,
          ...(mapped.attachmentIds.length > 0 && {
            attachments: mapped.attachmentIds.map((id) => {
              const file = this.getAttachment(id);
              return { id, name: file?.name ?? "attachment", mime: file?.mime ?? "application/octet-stream" };
            }),
          }),
        });
        records.push(this.mapPublicOutbox({ ...row, state: "dispatching", updated_at: now }));
      }
      return { items, records };
    });
  }

  countQueuedOutbox(channel: ChannelId): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM outbox WHERE channel = ? AND state IN ('queued', 'dispatching')",
      )
      .get(channel) as SqlRow | undefined;
    return Number(row?.cnt ?? 0);
  }

  recordGateAudit(entry: Omit<GateAuditEntry, "id" | "createdAt"> & { id?: string; createdAt?: number }): GateAuditEntry {
    const full: GateAuditEntry = {
      id: entry.id ?? `ga_${randomUUID()}`,
      draftId: entry.draftId,
      threadId: entry.threadId,
      channel: entry.channel,
      phase: entry.phase,
      mode: entry.mode,
      allow: entry.allow,
      wouldAllow: entry.wouldAllow,
      hardBlocked: entry.hardBlocked,
      textHash: entry.textHash,
      verdict: entry.verdict,
      source: entry.source,
      createdAt: entry.createdAt ?? Date.now(),
    };
    this.db
      .prepare(
        `INSERT INTO gate_audit (
           id, draft_id, thread_id, channel, phase, mode, allow, would_allow,
           hard_blocked, text_hash, verdict_json, source, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        full.id,
        full.draftId,
        full.threadId,
        full.channel,
        full.phase,
        full.mode,
        full.allow ? 1 : 0,
        full.wouldAllow ? 1 : 0,
        full.hardBlocked ? 1 : 0,
        full.textHash,
        JSON.stringify(full.verdict),
        full.source,
        full.createdAt,
      );
    return full;
  }

  listGateAudit(limit: number = 100): GateAuditEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM gate_audit ORDER BY created_at DESC LIMIT ?")
      .all(Math.max(1, limit)) as SqlRow[];
    return rows.map((r) => ({
      id: String(r.id),
      draftId: r.draft_id ? String(r.draft_id) : null,
      threadId: String(r.thread_id),
      channel: String(r.channel),
      phase: String(r.phase) as "prepare" | "send",
      mode: String(r.mode) as GateMode,
      allow: Number(r.allow) === 1,
      wouldAllow: Number(r.would_allow) === 1,
      hardBlocked: Number(r.hard_blocked) === 1,
      textHash: String(r.text_hash),
      verdict: safeJsonParse<GateVerdict>(r.verdict_json, {
        mode: "enforce",
        allow: false,
        wouldAllow: false,
        hardBlocked: true,
        requiredConfirmations: [],
        findings: [],
      }),
      source: r.source ? String(r.source) : null,
      createdAt: Number(r.created_at),
    }));
  }

  upsertChannelHealth(health: AdapterHealth): void {
    this.db
      .prepare(
        `INSERT INTO channel_health (
           channel, host_affinity, status, allow_sends, allow_group_sends,
           last_sync_at, last_error, queue_depth, capabilities_json, details_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel) DO UPDATE SET
           host_affinity = excluded.host_affinity,
           status = excluded.status,
           allow_sends = excluded.allow_sends,
           allow_group_sends = excluded.allow_group_sends,
           last_sync_at = excluded.last_sync_at,
           last_error = excluded.last_error,
           queue_depth = excluded.queue_depth,
           capabilities_json = excluded.capabilities_json,
           details_json = excluded.details_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        health.channel,
        health.hostAffinity,
        health.status,
        health.allowSends ? 1 : 0,
        health.allowGroupSends ? 1 : 0,
        health.lastSyncAt,
        health.lastError,
        health.queueDepth,
        JSON.stringify(health.capabilities),
        health.details ? JSON.stringify(health.details) : null,
        Date.now(),
      );
  }

  private digestWindow?: { key: string; after: number; rows: SqlRow[] };
  private ownerCache?: { revision: string; owners: Map<string, string> };

  private digestRevision(): string {
    const row = this.db.prepare("SELECT total_changes() AS local, data_version AS external FROM pragma_data_version").get()!;
    return `${row.local}:${row.external}`;
  }

  digestRows(channels: string[], after: number) {
    if (!channels.length) return [];
    const key = this.digestRevision() + JSON.stringify(channels);
    const cached = this.digestWindow;
    if (!this.txOpen && cached?.key === key && cached.after <= after) {
      return cached.after === after ? cached.rows : cached.rows.filter(row => Number(row.last_message_at) > after);
    }
    const rows = this.db.prepare(`
      SELECT t.id, t.channel, t.account_id, t.external_id, t.title, t.is_group, t.client_id,
             t.last_message_at, t.last_message_sender, t.last_message_from_me, t.needs_reply,
             t.noise_kind, t.unread_count,
             t.participant_handles_json, t.snoozed_until, t.muted, c.slug,
             m.sender_id, m.deleted, substr(m.text, 1, 1500) AS body,
             json_extract(m.extra_json, '$.isMention') AS mention,
             json_extract(m.extra_json, '$.isAlert') AS alert,
             json_extract(m.extra_json, '$.threadTs') AS thread_ts,
             json_extract(m.extra_json, '$.snippet') AS snippet,
             json_extract(m.extra_json, '$.mentionNames') AS mention_names
        FROM threads t
        JOIN clients c ON c.id = t.client_id
        JOIN messages m ON m.id = (${LATEST_DELIVERED_SQL})
        LEFT JOIN thread_decisions d ON d.thread_id = t.id
       WHERE t.last_message_at > ? AND t.channel IN (${channels.map(() => "?").join(",")})
       ORDER BY COALESCE(d.priority, 2), t.last_message_at DESC, t.id DESC
    `).all(after, ...channels) as SqlRow[];
    this.digestWindow = !this.txOpen && rows.length <= 10000 ? { key, after, rows } : undefined;
    return rows;
  }

  dncHandles(): string[] {
    return this.db.prepare(`
      SELECT i.handle FROM contacts c JOIN contact_identities i ON i.contact_id = c.id
      WHERE c.do_not_contact = 1
    `).all().map(row => String(row.handle));
  }

  slackOwners(): Map<string, string> {
    const revision = this.digestRevision();
    if (!this.txOpen && this.ownerCache?.revision === revision) return new Map(this.ownerCache.owners);
    const rows = this.db.prepare(`
      SELECT account_id, sender_id, max(ts)
      FROM messages
      WHERE channel = 'slack' AND is_from_me = 1 AND sender_id LIKE 'U%'
      GROUP BY account_id
    `).all();
    const owners = new Map(rows.map(row => [String(row.account_id), String(row.sender_id)]));
    if (!this.txOpen) this.ownerCache = { revision, owners };
    return new Map(owners);
  }

  listChannelHealth(): AdapterHealth[] {
    const rows = this.db
      .prepare("SELECT * FROM channel_health ORDER BY channel ASC")
      .all() as SqlRow[];
    return rows.map((r) => ({
      channel: String(r.channel),
      hostAffinity: String(r.host_affinity) as HostAffinity,
      status: String(r.status) as AdapterStatus,
      allowSends: Number(r.allow_sends) === 1,
      allowGroupSends: Number(r.allow_group_sends) === 1,
      lastSyncAt: r.last_sync_at !== null && r.last_sync_at !== undefined
        ? Number(r.last_sync_at)
        : null,
      lastError: r.last_error ? String(r.last_error) : null,
      queueDepth: Number(r.queue_depth ?? 0),
      capabilities: safeJsonParse<AdapterCapabilities>(r.capabilities_json, {
        reply: false,
        react: false,
        edit: false,
        delete: false,
        markRead: false,
        attachments: false,
        voiceNotes: false,
        subject: false,
        threads: false,
        realtime: false,
        groupSend: false,
      }),
      details: safeJsonParse<Record<string, unknown> | undefined>(r.details_json, undefined),
    }));
  }

  getCursor(channel: ChannelId, accountId: string): string | null {
    const row = this.db
      .prepare("SELECT cursor FROM cursors WHERE channel = ? AND account_id = ?")
      .get(channel, accountId) as SqlRow | undefined;
    return row?.cursor ? String(row.cursor) : null;
  }

  setCursor(channel: ChannelId, accountId: string, cursor: string): void {
    this.setCursorInternal(channel, accountId, cursor);
  }

  private setCursorInternal(channel: ChannelId, accountId: string, cursor: string): void {
    this.db
      .prepare(
        `INSERT INTO cursors (channel, account_id, cursor, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(channel, account_id) DO UPDATE SET
           cursor = excluded.cursor,
           updated_at = excluded.updated_at`,
      )
      .run(channel, accountId, cursor, Date.now());
  }

  private mapDecisionRow(row: SqlRow): ThreadDecision {
    const rawPriority = Number(row.priority);
    const priority = (rawPriority === 0 || rawPriority === 1 || rawPriority === 2 || rawPriority === 3
      ? rawPriority
      : 3) as 0 | 1 | 2 | 3;
    return {
      threadId: String(row.thread_id),
      evaluatedMessageId: String(row.evaluated_message_id),
      policyVersion: String(row.policy_version),
      tier: String(row.tier) as DecisionTier,
      action: normalizeDecisionAction(row.action) ?? String(row.action) as ThreadDecision["action"],
      priority,
      confidence: Number(row.confidence),
      owner: normalizeDecisionOwner(row.owner) ?? String(row.owner) as ThreadDecision["owner"],
      reason: String(row.reason),
      signals: safeJsonParse<string[]>(row.signals_json, []),
      suggestedReplyIntent: row.suggested_reply_intent ? String(row.suggested_reply_intent) : null,
      followUpAt:
        row.follow_up_at !== null && row.follow_up_at !== undefined ? Number(row.follow_up_at) : null,
      modelId: row.model_id ? String(row.model_id) : null,
      latencyMs: Number(row.latency_ms ?? 0),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  getRecentMessages(threadId: string, limit = 5): CommsMessage[] {
    const bounded = Math.max(1, Math.min(50, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM messages m
         WHERE thread_id = ? AND deleted = 0 AND NOT ${NON_DELIVERED_SUMMARY_SQL}
         ORDER BY ts DESC, rowid DESC
         LIMIT ?`,
      )
      .all(threadId, bounded) as SqlRow[];
    return rows.reverse().map((r) => this.mapMessageRow(r));
  }

  getLatestMessageIdForThread(threadId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT id FROM messages m
         WHERE thread_id = ? AND deleted = 0 AND NOT ${NON_DELIVERED_SUMMARY_SQL}
         ORDER BY ts DESC, rowid DESC
         LIMIT 1`,
      )
      .get(threadId) as SqlRow | undefined;
    return row?.id ? String(row.id) : null;
  }

  setThreadNeedsReply(threadId: string, needsReply: boolean): void {
    this.db
      .prepare("UPDATE threads SET needs_reply = ?, manual_override = 1, updated_at = ? WHERE id = ?")
      .run(needsReply ? 1 : 0, Date.now(), threadId);
  }

  listThreadClaims(query: ListClaimsQuery, now: number): ThreadClaim[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (query.activeOnly !== false) {
      where.push("expires_at > ?");
      params.push(now);
    }
    if (query.threadId !== undefined) {
      where.push("thread_id = ?");
      params.push(query.threadId);
    }
    if (query.assignee !== undefined) {
      where.push("assignee = ?");
      params.push(query.assignee);
    }
    const rows = this.db.prepare(`
      SELECT * FROM thread_claims ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY expires_at, thread_id
    `).all(...params);
    return rows.map(row => ({
      threadId: String(row.thread_id), assignee: String(row.assignee), assigneeType: row.assignee_type as ThreadClaim["assigneeType"],
      claimedAt: Number(row.claimed_at), expiresAt: Number(row.expires_at),
      note: row.note === null ? null : String(row.note), issueRef: row.issue_ref === null ? null : String(row.issue_ref),
    }));
  }

  saveThreadClaim(claim: ThreadClaim): void {
    this.db.prepare(`
      INSERT INTO thread_claims(thread_id, assignee, assignee_type, claimed_at, expires_at, note, issue_ref)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET assignee = excluded.assignee, assignee_type = excluded.assignee_type,
        claimed_at = excluded.claimed_at, expires_at = excluded.expires_at, note = excluded.note, issue_ref = excluded.issue_ref
    `).run(claim.threadId, claim.assignee, claim.assigneeType, claim.claimedAt, claim.expiresAt, claim.note, claim.issueRef);
  }

  deleteThreadClaim(threadId: string): boolean {
    return Number(this.db.prepare("DELETE FROM thread_claims WHERE thread_id = ?").run(threadId).changes) > 0;
  }

  hasNewerInbound(threadId: string, createdAt: number, contractorView: boolean): boolean {
    const scope = contractorView ? VISIBLE_MESSAGE_SQL
      : `m.thread_id = :threadId AND m.ts > :visibleFrom AND NOT ${NON_DELIVERED_SUMMARY_SQL}`;
    return !!this.db.prepare(`
      SELECT 1 FROM messages m WHERE ${scope} AND m.is_from_me = 0 AND m.deleted = 0 LIMIT 1
    `).get({ threadId, visibleFrom: createdAt });
  }

  getThreadDecision(threadId: string): ThreadDecision | null {
    const row = this.db
      .prepare("SELECT * FROM thread_decisions WHERE thread_id = ?")
      .get(threadId) as SqlRow | undefined;
    return row ? this.mapDecisionRow(row) : null;
  }

  getThreadDecisionsByIds(threadIds: readonly string[]): Map<string, ThreadDecision> {
    const out = new Map<string, ThreadDecision>();
    if (threadIds.length === 0) return out;
    const placeholders = threadIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT * FROM thread_decisions WHERE thread_id IN (${placeholders})`)
      .all(...threadIds) as SqlRow[];
    for (const row of rows) {
      const d = this.mapDecisionRow(row);
      out.set(d.threadId, d);
    }
    return out;
  }

  upsertThreadDecision(input: Omit<ThreadDecision, "action" | "owner"> & {
    readonly action: DecisionActionInput;
    readonly owner: DecisionOwnerInput;
  }): ThreadDecision {
    const action = normalizeDecisionAction(input.action);
    const owner = normalizeDecisionOwner(input.owner);
    if (!action || !owner) throw new HubError(400, "invalid_request", "Invalid decision action or owner");
    const decision = { ...input, action, owner };
    const updatedAt = decision.updatedAt ?? decision.createdAt;
    this.db
      .prepare(
        `INSERT INTO thread_decisions (
           thread_id, evaluated_message_id, policy_version, tier, action, priority,
           confidence, owner, reason, signals_json, suggested_reply_intent,
           follow_up_at, model_id, latency_ms, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           evaluated_message_id = excluded.evaluated_message_id,
           policy_version = excluded.policy_version,
           tier = excluded.tier,
           action = excluded.action,
           priority = excluded.priority,
           confidence = excluded.confidence,
           owner = excluded.owner,
           reason = excluded.reason,
           signals_json = excluded.signals_json,
           suggested_reply_intent = excluded.suggested_reply_intent,
           follow_up_at = excluded.follow_up_at,
           model_id = excluded.model_id,
           latency_ms = excluded.latency_ms,
           updated_at = excluded.updated_at`,
      )
      .run(
        decision.threadId,
        decision.evaluatedMessageId,
        decision.policyVersion,
        decision.tier,
        decision.action,
        decision.priority,
        decision.confidence,
        decision.owner,
        decision.reason,
        JSON.stringify(decision.signals),
        decision.suggestedReplyIntent ?? null,
        decision.followUpAt ?? null,
        decision.modelId ?? null,
        decision.latencyMs,
        decision.createdAt,
        updatedAt,
      );
    return { ...decision, updatedAt };
  }

  insertDecisionFeedback(input: {
    readonly threadId: string;
    readonly messageId?: string | null;
    readonly predictedAction?: DecisionActionInput | null;
    readonly actualAction: DecisionActionInput;
    readonly source: string;
    readonly note?: string | null;
    readonly now?: number;
  }): DecisionFeedbackRecord {
    const actualAction = normalizeDecisionAction(input.actualAction);
    const predictedAction = normalizeDecisionAction(input.predictedAction) ?? null;
    if (!actualAction || (input.predictedAction != null && !predictedAction)) {
      throw new HubError(400, "invalid_request", "Invalid decision action");
    }
    const id = `dfb_${randomUUID()}`;
    const createdAt = input.now ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO decision_feedback (
           id, thread_id, message_id, predicted_action, actual_action, source, note, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.threadId,
        input.messageId ?? null,
        predictedAction,
        actualAction,
        input.source,
        input.note ?? null,
        createdAt,
      );
    return {
      id,
      threadId: input.threadId,
      messageId: input.messageId ?? null,
      predictedAction,
      actualAction,
      source: input.source,
      note: input.note ?? null,
      createdAt,
    };
  }

  getDecisionStats(): DecisionStatsResponse {
    const actionRows = this.db
      .prepare("SELECT action, COUNT(*) AS cnt FROM thread_decisions GROUP BY action")
      .all() as SqlRow[];
    const tierRows = this.db
      .prepare("SELECT tier, COUNT(*) AS cnt FROM thread_decisions GROUP BY tier")
      .all() as SqlRow[];
    const fbRow = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN predicted_action IS NOT NULL AND predicted_action != actual_action THEN 1 ELSE 0 END) AS overrides,
           SUM(CASE WHEN predicted_action IS NOT NULL AND predicted_action = actual_action THEN 1 ELSE 0 END) AS agreements
         FROM decision_feedback`,
      )
      .get() as SqlRow | undefined;

    const byAction: Record<string, number> = {};
    let totalDecisions = 0;
    for (const r of actionRows) {
      const cnt = Number(r.cnt ?? 0);
      byAction[String(r.action)] = cnt;
      totalDecisions += cnt;
    }

    const byTier: Record<string, number> = {};
    for (const r of tierRows) {
      byTier[String(r.tier)] = Number(r.cnt ?? 0);
    }

    const feedbackCount = Number(fbRow?.total ?? 0);
    const feedbackOverrides = Number(fbRow?.overrides ?? 0);
    const agreements = Number(fbRow?.agreements ?? 0);
    const comparable = agreements + feedbackOverrides;
    const agreementRate = comparable > 0 ? Math.round((agreements / comparable) * 1000) / 1000 : null;

    return {
      ok: true,
      totalDecisions,
      byAction,
      byTier,
      feedbackCount,
      feedbackOverrides,
      agreementRate,
    };
  }

  listReceipts({ after, channel, limit = 50 }: ReceiptQuery = {}): ReceiptsResponse {
    if ((after !== undefined && (!Number.isSafeInteger(after) || after < 0)) ||
        !Number.isInteger(limit) || limit < 1 || limit > 200 ||
        (channel !== undefined && (typeof channel !== "string" || !channel.trim()))) {
      throw new HubError(400, "invalid_request", "Expected a nonnegative cursor, limit 1–200 and optional channel");
    }
    const head = Number(this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS head FROM inbound_receipts").get()!.head);
    if (after === undefined) return { cursor: head, hasMore: false, receipts: [] };
    if (after > head) throw new HubError(409, "cursor_ahead", "Receipt cursor is ahead of this hub");
    const rows = this.db.prepare(
      `SELECT r.seq, r.channel, r.message_id, r.received_at, m.thread_id
       FROM inbound_receipts r JOIN messages m ON m.id = r.message_id
       WHERE r.seq > ? AND r.seq <= ? ${channel === undefined ? "" : "AND r.channel = ?"}
       ORDER BY r.seq LIMIT ?`,
    ).all(after, head, ...(channel === undefined ? [] : [channel]), limit + 1);
    const receipts = rows.slice(0, limit).map(row => ({
      seq: Number(row.seq), channel: String(row.channel), messageId: String(row.message_id),
      threadId: String(row.thread_id), receivedAt: Number(row.received_at),
    }));
    const hasMore = rows.length > limit;
    return { cursor: hasMore ? receipts.at(-1)!.seq : head, hasMore, receipts };
  }

  enqueueWebhook(webhookId: string, payload: WebhookPayload, capacity: number): boolean {
    const result = this.db.prepare(
      `INSERT INTO webhook_pending(id, webhook_id, payload_json)
       SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM webhook_pending WHERE webhook_id = ?) < ?`,
    ).run(payload.id, webhookId, JSON.stringify(payload), webhookId, capacity);
    return Number(result.changes) === 1;
  }

  pendingWebhooks(id: string, limit: number): WebhookPayload[] {
    const rows = this.db.prepare(
      "SELECT payload_json FROM webhook_pending WHERE webhook_id = ? ORDER BY rowid LIMIT ?",
    ).all(id, limit);
    return rows.map(row => JSON.parse(String(row.payload_json)) as WebhookPayload);
  }

  clearPendingWebhooks(id: string): void {
    this.db.prepare("DELETE FROM webhook_pending WHERE webhook_id = ?").run(id);
  }

  clearWebhookDeadLetters(id: string): void {
    this.db.prepare("DELETE FROM webhook_dead_letters WHERE webhook_id = ?").run(id);
  }

  webhookHealth(id: string): WebhookHealth {
    const row = this.db.prepare("SELECT * FROM webhook_health WHERE webhook_id = ?").get(id);
    const dead = this.db.prepare("SELECT COUNT(*) AS n FROM webhook_dead_letters WHERE webhook_id = ?").get(id);
    return {
      consecutiveFailures: Number(row?.consecutive_failures ?? 0),
      lastSuccessAt: row?.last_success_at == null ? null : Number(row.last_success_at),
      lastFailureAt: row?.last_failure_at == null ? null : Number(row.last_failure_at),
      deadLetterCount: Number(dead?.n ?? 0),
    };
  }

  requeueWebhook(id: string, deliveryId: string, capacity: number): void {
    this.withTransaction(() => {
      const row = this.db.prepare(
        `SELECT l.payload_json FROM webhook_deliveries d
         LEFT JOIN webhook_dead_letters l ON l.delivery_id = d.id AND l.webhook_id = d.webhook_id
         WHERE d.webhook_id = ? AND d.id = ?`,
      ).get(id, deliveryId);
      if (!row) throw new HubError(404, "delivery_not_found", "Webhook delivery not found");
      if (!row.payload_json) throw new HubError(409, "delivery_unavailable", "No failed payload available for replay");
      if (!this.enqueueWebhook(id, JSON.parse(String(row.payload_json)) as WebhookPayload, capacity)) {
        throw new HubError(409, "queue_full", "Webhook delivery queue is full");
      }
      this.db.prepare("DELETE FROM webhook_dead_letters WHERE delivery_id = ?").run(deliveryId);
    });
  }

  listWebhooks(): StoredWebhook[] {
    const rows = this.db.prepare("SELECT * FROM outbound_webhooks ORDER BY created_at, rowid").all() as SqlRow[];
    return rows.map((r) => ({
      id: String(r.id),
      url: String(r.url),
      events: safeJsonParse<WebhookEventFilter[]>(r.events_json, []),
      ...JSON.parse(String(r.options_json)) as WebhookOptions,
      secret: String(r.secret),
      enabled: Number(r.enabled) === 1,
      description: r.description == null ? null : String(r.description),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  saveWebhook(hook: StoredWebhook): void {
    this.db
      .prepare(
        `INSERT INTO outbound_webhooks (id, url, events_json, secret, enabled, description, created_at, updated_at, options_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           url = excluded.url,
           events_json = excluded.events_json,
           options_json = excluded.options_json,
           secret = excluded.secret,
           enabled = excluded.enabled,
           description = excluded.description,
           updated_at = excluded.updated_at`,
      )
      .run(
        hook.id, hook.url, JSON.stringify(hook.events), hook.secret, hook.enabled ? 1 : 0,
        hook.description, hook.createdAt, hook.updatedAt, JSON.stringify({ filters: hook.filters, payloadMode: hook.payloadMode }),
      );
  }

  deleteWebhook(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM outbound_webhooks WHERE id = ?").run(id).changes) > 0;
  }

  insertWebhookDelivery(d: WebhookDelivery, failedPayload?: WebhookPayload): void {
    this.withTransaction(() => {
      const inserted = this.db
        .prepare(
          `INSERT OR REPLACE INTO webhook_deliveries
             (id, webhook_id, event_type, status_code, ok, attempts, error, delivered_at, duration_ms)
           SELECT ?, id, ?, ?, ?, ?, ?, ?, ? FROM outbound_webhooks WHERE id = ?`,
        )
        .run(
          d.id, d.eventType, d.statusCode, d.ok ? 1 : 0, d.attempts, d.error, d.deliveredAt, d.durationMs,
          d.webhookId,
        );
      if (Number(inserted.changes) === 0) return;
      if (!d.ok && failedPayload) {
        this.db.prepare("INSERT INTO webhook_dead_letters(delivery_id, webhook_id, payload_json) VALUES (?, ?, ?)")
          .run(d.id, d.webhookId, JSON.stringify(failedPayload));
      }
      if (d.attempts > 0) {
        this.db.prepare(
          `INSERT INTO webhook_health(webhook_id, consecutive_failures, last_success_at, last_failure_at)
           VALUES (?, ?, ?, ?) ON CONFLICT(webhook_id) DO UPDATE SET
             consecutive_failures = CASE WHEN excluded.consecutive_failures = 0 THEN 0 ELSE consecutive_failures + 1 END,
             last_success_at = COALESCE(excluded.last_success_at, last_success_at),
             last_failure_at = COALESCE(excluded.last_failure_at, last_failure_at)`,
        ).run(d.webhookId, d.ok ? 0 : 1, d.ok ? d.deliveredAt : null, d.ok ? null : d.deliveredAt);
      }
      this.db.prepare("DELETE FROM webhook_pending WHERE id = ? AND webhook_id = ?").run(d.id, d.webhookId);
      this.db
        .prepare(
          `DELETE FROM webhook_deliveries WHERE webhook_id = ? AND rowid NOT IN (
             SELECT rowid FROM webhook_deliveries WHERE webhook_id = ? ORDER BY delivered_at DESC, rowid DESC LIMIT ?
           )`,
        )
        .run(d.webhookId, d.webhookId, WEBHOOK_DELIVERY_LOG_LIMIT);
    });
  }

  listWebhookDeliveries(webhookId: string, limit = 50): WebhookDelivery[] {
    const rows = this.db
      .prepare(
        `SELECT d.*, l.delivery_id AS replayable FROM webhook_deliveries d
         LEFT JOIN webhook_dead_letters l ON l.delivery_id = d.id
         WHERE d.webhook_id = ? ORDER BY d.delivered_at DESC, d.rowid DESC LIMIT ?`,
      )
      .all(webhookId, Math.min(Math.max(1, Math.floor(limit)), WEBHOOK_DELIVERY_LOG_LIMIT)) as SqlRow[];
    return rows.map((r) => ({
      id: String(r.id),
      webhookId: String(r.webhook_id),
      eventType: String(r.event_type) as WebhookDelivery["eventType"],
      ...(!!r.replayable && { replayable: true }),
      statusCode: r.status_code == null ? null : Number(r.status_code),
      ok: Number(r.ok) === 1,
      attempts: Number(r.attempts),
      error: r.error == null ? null : String(r.error),
      deliveredAt: Number(r.delivered_at),
      durationMs: Number(r.duration_ms),
    }));
  }
}
