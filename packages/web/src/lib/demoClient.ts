import {
  CommsHubApiError,
  filterNeedsYou,
  normalizeDecisionAction,
  type AdapterCapabilities,
  type AdapterHealth,
  type ApproveContractorDraftRequest,
  type ApproveContractorDraftResponse,
  type AttachmentUploadResponse,
  type ClientRoute,
  type CommsAttachment,
  type CommsContact,
  type CommsHubClient,
  type CommsHubEvent,
  type CommsMessage,
  type CommsReaction,
  type CommsThread,
  type ContactsResponse,
  type ContractorChange,
  type ContractorDraft,
  type ContractorDraftState,
  type ContractorPerson,
  type ContractorPersonResponse,
  type ContractorThreadOption,
  type CreateContractorRequest,
  type CreateWebhookRequest,
  type CreateWebhookResponse,
  type DecisionFeedbackRequest,
  type DecisionFeedbackResponse,
  type DecisionStatsResponse,
  type ExecuteActionBatchRequest,
  type ExecuteActionBatchResponse,
  type ExecuteActionRequest,
  type ExecuteActionResponse,
  type DeleteMessageResponse,
  type DeleteWebhookResponse,
  type DigestItem,
  type DigestQuery,
  type DigestResponse,
  type EditMessageRequest,
  type EditMessageResponse,
  type GateFinding,
  type GateVerdict,
  type HubHealthResponse,
  type ListContractorDraftsResponse,
  type ListContractorsResponse,
  type ListContractorThreadOptionsQuery,
  type ListContractorThreadOptionsResponse,
  type ListProfilesResponse,
  type ListThreadsQuery,
  type ListThreadsResponse,
  type ListWebhooksResponse,
  type MarkReadResponse,
  type OpenApiDocument,
  type NewChatTarget,
  type NewChatOptionsResponse,
  type PrepareNewChatRequest,
  type PrepareNewChatResponse,
  type OrganizeSettings,
  type OrganizeRequest,
  type OrganizeResponse,
  type OutboundWebhook,
  type OutboxRecord,
  type OutboxTargetHost,
  type PrepareMessageRequest,
  type PrepareMessageResponse,
  type ReactMessageRequest,
  type ReceiptQuery,
  type ReceiptsResponse,
  type ReactMessageResponse,
  type RecomputeDecisionsRequest,
  type RecomputeDecisionsResponse,
  type RejectContractorDraftRequest,
  type RejectContractorDraftResponse,
  type RequiredConfirmation,
  type RewriteMessageRequest,
  type RewriteMessageResponse,
  type SearchQuery,
  type SearchResponse,
  type SignActionsRequest,
  type SignActionsResponse,
  type SendMessageRequest,
  type SendMessageResponse,
  type StyleFinding,
  type SyncNowRequest,
  type SyncNowResponse,
  type TestWebhookResponse,
  type ThreadActionRequest,
  type ThreadActionResponse,
  type ThreadDecision,
  type ThreadMessagesResponse,
  type UpdateThreadStateRequest,
  type UpdateWebhookRequest,
  type UpsertContactRequest,
  type WebhookDeliveriesResponse,
  type WebhookDelivery,
  type WebhookResponse,
  type UpdateContractorGrantsRequest,
  type UpdateContractorRequest,
} from "@comms-hub/contracts";

/** The public surface of `CommsHubClient`, so a demo or a real client can be swapped in. */
export type CommsHubClientLike = {
  [K in Exclude<keyof CommsHubClient, "claimThread" | "releaseThreadClaim" | "listClaims" | "replayWebhookDelivery" | "getContactLatestThread" | "downloadAttachment">]: CommsHubClient[K]
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DRAFT_TTL_MS = 10 * MINUTE;
const DEDUP_WINDOW_MS = 10 * MINUTE;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const MONEY_RE = /(\$\s?\d|\$|\bUSD\b|\bAUD\b|\binvoice\b|\bdeposit\b|\brefund\b|\bhourly rate\b)/i;
const SECRET_RE = /(sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bpassword\s*[:=])/i;
const MARKUP_RE = /<\/?(script|iframe|style)\b/i;

const CLIENTS: readonly ClientRoute[] = [
  { id: "northstar", name: "Northstar Studio", slug: "northstar" },
  { id: "harbor", name: "Harbor Freight Co.", slug: "harbor" },
  { id: "alder", name: "Alder Systems", slug: "alder" },
  { id: "personal", name: "Personal", slug: "personal" },
];

const FULL_CAPS: AdapterCapabilities = {
  reply: true,
  react: true,
  edit: false,
  delete: false,
  markRead: true,
  attachments: true,
  voiceNotes: false,
  subject: false,
  threads: true,
  realtime: true,
  groupSend: true,
};

interface DraftRecord {
  readonly response: PrepareMessageResponse;
  readonly text: string;
  readonly subject: string | null;
  readonly attachments: readonly CommsAttachment[];
}

interface Subscriber {
  push(event: CommsHubEvent): void;
}

function clientName(id: string): string {
  return CLIENTS.find((c) => c.id === id)?.name ?? id;
}

function randomId(prefix: string): string {
  const uuid =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}_${uuid}`;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function hostFor(channel: string): OutboxTargetHost {
  if (channel === "imessage") return "mac-edge";
  if (channel === "upwork") return "upwork-edge";
  return "cloud";
}

interface SeedMessage {
  readonly sender: string;
  readonly fromMe?: boolean;
  readonly ago: number;
  readonly text: string;
  readonly subject?: string;
  readonly replyToIndex?: number;
  readonly reactions?: readonly { readonly emoji: string; readonly sender: string; readonly senderId?: string }[];
  readonly editedFrom?: string;
  readonly voice?: { readonly transcript: string; readonly seconds: number };
}

interface SeedThread {
  readonly id: string;
  readonly channel: string;
  readonly accountId: string;
  readonly clientId: string;
  readonly title: string;
  readonly isGroup: boolean;
  readonly participants: readonly string[];
  readonly unread: number;
  readonly needsReply: boolean;
  readonly labels?: readonly string[];
  readonly noiseKind?: CommsThread["noiseKind"];
  readonly contactRole?: CommsThread["contactRole"];
  readonly messages: readonly SeedMessage[];
}

const SEED: readonly SeedThread[] = [
  {
    id: "thr_northstar_sow",
    channel: "gmail",
    accountId: "studio@example.com",
    clientId: "northstar",
    title: "Q1 brand refresh: revised scope",
    isGroup: false,
    participants: ["maya.okafor@northstar.example.com"],
    unread: 2,
    needsReply: true,
    labels: ["client", "scope"],
    contactRole: "client",
    messages: [
      {
        sender: "Maya Okafor",
        ago: 26 * HOUR,
        subject: "Q1 brand refresh: revised scope",
        text: "Hi! Attaching the revised scope for the brand refresh. We trimmed the motion package and added the partner portal pages.",
      },
      {
        sender: "You",
        fromMe: true,
        ago: 25 * HOUR,
        text: "Thanks Maya, reading it tonight and will come back with questions tomorrow.",
      },
      {
        sender: "Maya Okafor",
        ago: 3 * HOUR,
        text: "Quick nudge: can you confirm the revised total of $18,400 before Friday's steering call?",
      },
      {
        sender: "Maya Okafor",
        ago: 2 * HOUR,
        text: "Also, Jonas asked whether the portal pages can ship in the first sprint.",
      },
    ],
  },
  {
    id: "thr_harbor_ops",
    channel: "whatsapp",
    accountId: "matrix:@ops-bridge:hub.example.com",
    clientId: "harbor",
    title: "Harbor Freight · Ops",
    isGroup: true,
    participants: ["+1 555 0142", "+1 555 0178", "+1 555 0199"],
    unread: 3,
    needsReply: true,
    labels: ["group"],
    contactRole: "client_staff",
    messages: [
      {
        sender: "Luis Ortega",
        ago: 5 * HOUR,
        text: "Morning all. Dock 4 scanner is still dropping pallets from the manifest.",
        reactions: [{ emoji: "👀", sender: "Dana Whitfield", senderId: "dana" }],
      },
      {
        sender: "Dana Whitfield",
        ago: 4 * HOUR,
        text: "",
        reactions: [
          { emoji: "👍", sender: "Luis Ortega", senderId: "luis" },
          { emoji: "👍", sender: "Me", senderId: "me" },
        ],
        voice: {
          seconds: 41,
          transcript:
            "Hey, quick voice note from the yard. The route optimizer picked up the new depot fine, but the Tuesday run is still showing the old cut-off time. Can someone check whether that's a config thing or a sync delay? Thanks.",
        },
      },
      {
        sender: "Luis Ortega",
        ago: 40 * MINUTE,
        replyToIndex: 1,
        text: "Any update on the cut-off fix? Drivers start at 6.",
      },
    ],
  },
  {
    id: "thr_alder_deploy",
    channel: "telegram",
    accountId: "http-bridge:telegram-alder",
    clientId: "alder",
    title: "Alder deploy room",
    isGroup: true,
    participants: ["@kenji_alder", "@ops_alder"],
    unread: 0,
    needsReply: false,
    labels: ["deploy"],
    contactRole: "partner",
    messages: [
      {
        sender: "Kenji Sato",
        ago: 9 * HOUR,
        text: "Staging is green on build 2.14.0. Holding prod until your sign-off.",
        reactions: [{ emoji: "🔥", sender: "Me", senderId: "me" }],
      },
      {
        sender: "You",
        fromMe: true,
        ago: 8 * HOUR,
        replyToIndex: 0,
        editedFrom: "Signed off. Go ahead after 2pm.",
        text: "Signed off. Go ahead after the 2pm freeze lifts.",
        reactions: [{ emoji: "✅", sender: "Kenji Sato", senderId: "kenji" }],
      },
    ],
  },
  {
    id: "thr_alder_linear",
    channel: "linear",
    accountId: "webhook:linear-alder",
    clientId: "alder",
    title: "ALD-142 Webhook retries spike after 2.14.0",
    isGroup: false,
    participants: ["linear-bot"],
    unread: 1,
    needsReply: false,
    labels: ["issue", "p2"],
    messages: [
      {
        sender: "Linear",
        ago: 70 * MINUTE,
        text: "Kenji Sato moved ALD-142 to In Progress and assigned it to you. Retry rate is 3.1% (baseline 0.4%).",
      },
    ],
  },
  {
    id: "thr_northstar_jonas",
    channel: "imessage",
    accountId: "mac-edge:studio-mini",
    clientId: "northstar",
    title: "Jonas Weber (Northstar)",
    isGroup: false,
    participants: ["+1 555 0123"],
    unread: 1,
    needsReply: true,
    contactRole: "client",
    messages: [
      {
        sender: "Jonas Weber",
        ago: 90 * MINUTE,
        text: "Are we still on for the portal walkthrough at 3?",
      },
    ],
  },
  {
    id: "thr_harbor_upwork",
    channel: "upwork",
    accountId: "upwork-edge:remote-01",
    clientId: "harbor",
    title: "Harbor Freight · Route optimizer contract",
    isGroup: false,
    participants: ["harbor-freight-co"],
    unread: 0,
    needsReply: true,
    labels: ["contract"],
    contactRole: "client",
    messages: [
      {
        sender: "Priya Raman",
        ago: 30 * HOUR,
        text: "We'd like to extend the contract by two weeks for the depot rollout. Can you share availability?",
      },
    ],
  },
  {
    id: "thr_noise_newsletter",
    channel: "gmail",
    accountId: "studio@example.com",
    clientId: "personal",
    title: "The Weekly Relay #212",
    isGroup: false,
    participants: ["digest@relay-newsletter.example.com"],
    unread: 1,
    needsReply: false,
    noiseKind: "newsletter",
    messages: [
      {
        sender: "The Weekly Relay",
        ago: 11 * HOUR,
        subject: "The Weekly Relay #212",
        text: "This week: message queues that never lose work, and a field guide to webhook retries.",
      },
    ],
  },
  {
    id: "thr_noise_otp",
    channel: "imessage",
    accountId: "mac-edge:studio-mini",
    clientId: "personal",
    title: "55501",
    isGroup: false,
    participants: ["55501"],
    unread: 1,
    needsReply: false,
    noiseKind: "otp",
    messages: [
      {
        sender: "55501",
        ago: 15 * MINUTE,
        text: "Your Example Bank verification code is 482913. It expires in 10 minutes.",
      },
    ],
  },
];

const CONTACTS: readonly CommsContact[] = [
  {
    id: "ct_maya",
    displayName: "Maya Okafor",
    clientId: "northstar",
    role: "client",
    roleTitle: "Head of Brand",
    doNotContact: false,
    vipHold: false,
    identities: [{ channel: "gmail", handle: "maya.okafor@northstar.example.com" }],
    updatedAt: 0,
  },
  {
    id: "ct_jonas",
    displayName: "Jonas Weber",
    clientId: "northstar",
    role: "client",
    roleTitle: "Product Lead",
    doNotContact: false,
    vipHold: false,
    identities: [{ channel: "imessage", handle: "+1 555 0123" }],
    updatedAt: 0,
  },
  {
    id: "ct_luis",
    displayName: "Luis Ortega",
    clientId: "harbor",
    role: "client_staff",
    roleTitle: "Dock Supervisor",
    doNotContact: false,
    vipHold: false,
    identities: [{ channel: "whatsapp", handle: "+1 555 0142" }],
    updatedAt: 0,
  },
  {
    id: "ct_priya",
    displayName: "Priya Raman",
    clientId: "harbor",
    role: "client",
    roleTitle: "Operations Director",
    doNotContact: false,
    vipHold: true,
    identities: [{ channel: "upwork", handle: "harbor-freight-co" }],
    updatedAt: 0,
  },
  {
    id: "ct_kenji",
    displayName: "Kenji Sato",
    clientId: "alder",
    role: "partner",
    roleTitle: "Platform Engineer",
    doNotContact: false,
    vipHold: false,
    identities: [{ channel: "telegram", handle: "@kenji_alder" }],
    updatedAt: 0,
  },
  {
    id: "ct_relay",
    displayName: "The Weekly Relay",
    clientId: "personal",
    role: "vendor",
    doNotContact: true,
    vipHold: false,
    identities: [{ channel: "gmail", handle: "digest@relay-newsletter.example.com" }],
    updatedAt: 0,
  },
];

const CONTRACTOR_DRAFTS = [
  {
    id: "cdr_harbor_cutoff",
    personId: "robin",
    personName: "Robin Hale",
    threadId: "thr_harbor_ops",
    ago: 12 * MINUTE,
    text: "Hi Luis, the old cut-off time was a depot setting and it's fixed. Tomorrow's run will show 6:00 from tonight.",
  },
  {
    id: "cdr_northstar_walkthrough",
    personId: "ines",
    personName: "Ines Duarte",
    threadId: "thr_northstar_jonas",
    ago: 55 * MINUTE,
    text: "Hi Jonas, yes, 3 still works. I'll start with the new portal pages and leave time for questions.",
  },
  {
    id: "cdr_northstar_scope",
    personId: "robin",
    personName: "Robin Hale",
    threadId: "thr_northstar_sow",
    ago: 70 * MINUTE,
    text: "Hi Maya,\n\nThe portal pages fit in the first sprint. We start on Monday with the partner login.\n\nBest,\nRobin",
  },
];

const DAY = 24 * HOUR;

/** Older conversations that only show when the owner chooses what to share. */
const OLDER_CHATS: readonly (readonly [clientId: string, channel: string, title: string, sender: string, preview: string])[] = [
  ["harbor", "whatsapp", "Harbor · Night shift", "Dana Whitfield", "Gate 2 is closed until Thursday, please use the yard entrance."],
  ["harbor", "slack", "#depot-rollout", "Priya Raman", "The new depot goes live on the 14th. Floor plan is in the channel files."],
  ["harbor", "gmail", "Depot insurance papers", "Priya Raman", "Attached are the signed papers for the new depot."],
  ["harbor", "imessage", "Dana Whitfield", "Dana Whitfield", "Can you call me before the stand-up?"],
  ["northstar", "slack", "#portal-build", "Jonas Weber", "The login page is ready for a first look."],
  ["northstar", "whatsapp", "Northstar · Launch week", "Maya Okafor", "Moving the launch post to Wednesday morning."],
  ["northstar", "gmail", "Photo rights for the portal", "Maya Okafor", "The photographer agreed to web use for two years."],
  ["alder", "slack", "#alder-support", "Kenji Sato", "Two customers still see the old webhook errors."],
  ["alder", "upwork", "Alder Systems · API docs", "Kenji Sato", "The docs contract is approved, you can start on Monday."],
  ["unsorted", "whatsapp", "+1 555 0166", "+1 555 0166", "Hi, I got your number from a friend. Do you have time this month?"],
  ["unsorted", "imessage", "Sam Birch", "Sam Birch", "Great to meet you at the workshop!"],
];
const OLDER_PROJECTS = [
  "Signage", "Spring catalogue", "Stockroom labels", "Trade fair stand", "Help centre", "Holiday hours", "Staff handbook",
  "Loading bay", "Price tags", "Delivery notes", "Newsletter", "Photo day", "Yard map", "Returns desk", "Van stickers",
];

const DEMO_PEOPLE: readonly (Omit<ContractorPerson, "createdAt" | "lastSeenAt" | "grants"> & {
  readonly addedAgo: number;
  readonly seenAgo: number | null;
  /** Conversation id and how long ago it starts. Null shows all messages. */
  readonly shares: readonly (readonly [threadId: string, ago: number | null])[];
})[] = [
  {
    id: "robin", name: "Robin Hale", email: "robin.hale@example.com", enabled: true, mcpEnabled: true, canSend: true, aiCanSend: true,
    addedAgo: 40 * DAY, seenAgo: 8 * MINUTE,
    shares: [
      ["thr_harbor_ops", 14 * DAY], ["thr_harbor_upwork", null], ["thr_northstar_jonas", 3 * DAY], ["thr_harbor_merged", 30 * DAY],
      ["thr_northstar_sow", null], ["thr_older_7", 5 * DAY],
    ],
  },
  {
    id: "ines", name: "Ines Duarte", email: "ines.duarte@example.com", enabled: true, mcpEnabled: false, canSend: false, aiCanSend: false,
    addedAgo: 21 * DAY, seenAgo: 2 * DAY, shares: [["thr_northstar_jonas", 21 * DAY], ["thr_older_5", 21 * DAY]],
  },
  {
    id: "tomas", name: "Tomas Reyes", email: "tomas.reyes@example.com", enabled: false, mcpEnabled: false, canSend: false, aiCanSend: false,
    addedAgo: 90 * DAY, seenAgo: 45 * DAY, shares: [["thr_older_8", 90 * DAY]],
  },
  {
    id: "noor", name: "Noor Haddad", email: "noor.haddad@example.com", enabled: true, mcpEnabled: false, canSend: false, aiCanSend: false,
    addedAgo: 3 * HOUR, seenAgo: null, shares: [],
  },
];

const PEOPLE_DELAY_MS = 250;

const PROFILES: ListProfilesResponse["profiles"] = [
  {
    id: "concise-pro",
    name: "Concise & professional",
    description: "Short sentences, no filler, one clear ask.",
    channels: ["gmail", "upwork", "linear"],
    isDefault: true,
    hasRewriter: true,
  },
  {
    id: "warm-chat",
    name: "Warm chat",
    description: "Friendly, lowercase-tolerant, split into short bubbles.",
    channels: ["whatsapp", "imessage", "telegram"],
    hasRewriter: true,
  },
  {
    id: "client-formal",
    name: "Client formal",
    description: "Full sentences and a sign-off for contracts and money.",
    channels: ["gmail", "upwork"],
    hasRewriter: false,
  },
];

function buildHealth(now: number): AdapterHealth[] {
  return [
    {
      channel: "gmail",
      hostAffinity: "cloud",
      status: "connected",
      allowSends: true,
      allowGroupSends: true,
      lastSyncAt: now - 2 * MINUTE,
      lastError: null,
      queueDepth: 0,
      capabilities: {
        ...FULL_CAPS,
        react: false,
        subject: true,
        archive: true,
        trash: true,
        labels: true,
        nativeDrafts: true,
        replyAll: true,
        forwardToDraft: true,
      },
      displayName: "Gmail",
      transport: "official-api",
    },
    {
      channel: "whatsapp",
      hostAffinity: "cloud",
      status: "connected",
      allowSends: true,
      allowGroupSends: true,
      lastSyncAt: now - 1 * MINUTE,
      lastError: null,
      queueDepth: 0,
      capabilities: { ...FULL_CAPS, voiceNotes: true, edit: true, delete: true },
      displayName: "WhatsApp",
      transport: "matrix-bridge",
    },
    {
      channel: "telegram",
      hostAffinity: "cloud",
      status: "connected",
      allowSends: true,
      allowGroupSends: true,
      lastSyncAt: now - 4 * MINUTE,
      lastError: null,
      queueDepth: 0,
      capabilities: { ...FULL_CAPS, edit: true, delete: true },
      displayName: "Telegram",
      transport: "http-bridge",
    },
    {
      channel: "linear",
      hostAffinity: "cloud",
      status: "connected",
      allowSends: false,
      allowGroupSends: false,
      lastSyncAt: now - 70 * MINUTE,
      lastError: null,
      queueDepth: 0,
      capabilities: { ...FULL_CAPS, reply: false, react: false, realtime: false, groupSend: false },
      displayName: "Linear",
      transport: "webhook",
    },
    {
      channel: "imessage",
      hostAffinity: "mac",
      status: "connected",
      allowSends: true,
      allowGroupSends: false,
      lastSyncAt: now - 30_000,
      lastError: null,
      queueDepth: 1,
      capabilities: { ...FULL_CAPS, groupSend: false },
      displayName: "iMessage",
      transport: "edge",
    },
    {
      channel: "upwork",
      hostAffinity: "cloud",
      status: "degraded",
      allowSends: true,
      allowGroupSends: false,
      lastSyncAt: now - 25 * MINUTE,
      lastError: "Remote edge heartbeat late (25m)",
      queueDepth: 0,
      capabilities: { ...FULL_CAPS, react: false, realtime: false, groupSend: false },
      displayName: "Upwork",
      transport: "edge",
    },
  ];
}

export class DemoCommsHubClient implements CommsHubClientLike {
  private settings: OrganizeSettings = { clients: CLIENTS.map(c => ({ ...c, rules: [] })), mutedHandles: [] };
  private readonly threads = new Map<string, CommsThread>();
  private readonly messages = new Map<string, CommsMessage[]>();
  private readonly contacts = new Map<string, CommsContact>();
  private readonly drafts = new Map<string, DraftRecord>();
  private readonly contractorDrafts = new Map<string, ContractorDraft>();
  private readonly people = new Map<string, ContractorPerson>();
  private readonly peopleThreads = new Map<string, ContractorThreadOption>();
  private peopleChanges: readonly ContractorChange[] = [];
  private readonly outbox = new Map<string, OutboxRecord>();
  private readonly outboxByRequest = new Map<string, string>();
  private readonly subscribers = new Set<Subscriber>();
  private readonly uploadedAttachments = new Map<string, { readonly attachment: CommsAttachment; readonly dataUrl: string }>();
  private readonly lastSyncedOverride = new Map<string, number>();
  private nextWebhookId = 1;
  private readonly webhooks = new Map<string, OutboundWebhook>();
  private readonly webhookDeliveries = new Map<string, WebhookDelivery[]>();
  private readonly bootedAt: number;
  private seq = 0;

  constructor(now: number = Date.now()) {
    this.bootedAt = now;
    for (const seed of SEED) this.seedThread(seed, now);
    for (const contact of CONTACTS) this.contacts.set(contact.id, { ...contact, updatedAt: now });
    this.seedPendingOutbox(now);
    for (const { ago, ...draft } of CONTRACTOR_DRAFTS) {
      const { title, channel } = this.requireThread(draft.threadId);
      const recipient = this.contractorRecipient(draft.threadId);
      this.contractorDrafts.set(draft.id, {
        ...draft, threadTitle: title, channel, recipient, state: "pending", sentText: null, sentByContractor: false,
        sentByAiTool: false, files: [],
        delivery: null, reason: null,
        createdAt: now - ago, decidedAt: null,
      });
    }
    this.seedPeople(now);
  }

  private contractorRecipient(threadId: string): ContractorDraft["recipient"] {
    const thread = this.requireThread(threadId);
    const from = this.messages.get(threadId)?.findLast((message) => !message.isFromMe);
    const address = thread.participantHandles[0];
    return thread.channel === "gmail" && from && address ? { name: from.sender, address } : null;
  }

  private seedPeople(now: number): void {
    const older = [
      ...OLDER_CHATS,
      ...OLDER_PROJECTS.flatMap((project) => [
        ["northstar", "slack", `Northstar · ${project}`, "Maya Okafor", `Notes on ${project.toLowerCase()} are ready.`],
        ["alder", "whatsapp", `Alder · ${project}`, "Kenji Sato", `Thanks, ${project.toLowerCase()} is done.`],
      ] as const),
    ];
    older.forEach(([clientId, channel, title, sender, preview], i) => {
      this.peopleThreads.set(`thr_older_${i + 1}`, {
        id: `thr_older_${i + 1}`, title, channel, clientId,
        clientName: clientId === "unsorted" ? null : clientName(clientId),
        isGroup: title !== sender, lastMessageAt: now - (i + 1) * 31 * HOUR, lastMessagePreview: preview,
        lastMessageSender: sender, blocked: null,
      });
    });
    for (const { addedAgo, seenAgo, shares, ...person } of DEMO_PEOPLE) {
      const next: ContractorPerson = {
        ...person, createdAt: now - addedAgo, lastSeenAt: seenAgo === null ? null : now - seenAgo,
        grants: shares.map(([threadId, ago]) => ({ threadId, visibleFrom: ago === null ? 0 : now - ago })),
      };
      this.people.set(next.id, next);
      this.recordChange(next, "person_added", { at: next.createdAt });
      for (const grant of next.grants) {
        this.recordChange(next, "thread_added", { ...grant, at: Math.max(next.createdAt, grant.visibleFrom) + MINUTE });
      }
      if (!next.enabled) this.recordChange(next, "access_off", { at: now - 44 * DAY });
      if (next.mcpEnabled) this.recordChange(next, "mcp_on", { at: now - 6 * DAY });
      if (next.canSend) this.recordChange(next, "send_on", { at: now - 5 * DAY });
      if (next.aiCanSend) this.recordChange(next, "ai_send_on", { at: now - 4 * DAY });
    }
  }

  private threadOption(id: string): ContractorThreadOption | null {
    const thread = this.threads.get(id);
    if (!thread) return this.peopleThreads.get(id) ?? null;
    return {
      id, title: thread.title, channel: thread.channel, clientId: thread.clientId,
      clientName: thread.clientName ?? null, isGroup: thread.isGroup, lastMessageAt: thread.lastMessageAt,
      lastMessagePreview: thread.lastMessagePreview, lastMessageSender: thread.lastMessageSender,
      blocked: ["whatsapp", "slack", "upwork", "imessage", "gmail"].includes(thread.channel) ? null : "unsupported_channel",
    };
  }

  private recordChange(
    person: ContractorPerson, kind: ContractorChange["kind"],
    detail: { readonly at?: number; readonly threadId?: string; readonly visibleFrom?: number } = {},
  ): void {
    const change: ContractorChange = {
      id: randomId("chg"), at: detail.at ?? Date.now(), personId: person.id, personName: person.name, kind,
      threadId: detail.threadId ?? null,
      threadTitle: detail.threadId ? (this.threadOption(detail.threadId)?.title ?? "Harbor · Weekend crew") : null,
      visibleFrom: detail.visibleFrom ?? null,
    };
    this.peopleChanges = [change, ...this.peopleChanges].sort((a, b) => b.at - a.at).slice(0, 100);
  }

  private async peopleRequest(kind: "load" | "save", signal?: AbortSignal): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, PEOPLE_DELAY_MS));
    checkAbort(signal);
    const failing = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("fail");
    if (failing === kind) throw new CommsHubApiError(503, "demo_failure", "The hub did not answer. Try again.");
  }

  private requirePerson(id: string): ContractorPerson {
    const person = this.people.get(id);
    if (!person) throw new CommsHubApiError(404, "person_not_found", "This person was already removed.");
    return person;
  }

  private checkPerson(req: UpdateContractorRequest, ownId?: string): void {
    const email = req.email?.trim().toLowerCase();
    if (email !== undefined && !/^\S+@\S+$/.test(email)) {
      throw new CommsHubApiError(400, "invalid_email", "Enter a full email address.");
    }
    if ([...this.people.values()].some((other) => other.id !== ownId && other.email === email)) {
      throw new CommsHubApiError(409, "email_in_use", "Someone else on the list has this email.");
    }
  }

  async listContractors(signal?: AbortSignal): Promise<ListContractorsResponse> {
    await this.peopleRequest("load", signal);
    const people = [...this.people.values()];
    const shared = new Set(people.flatMap((person) => person.grants.map((grant) => grant.threadId)));
    return {
      enabled: true, pageUrl: "https://work.hub.example.com", people, changes: this.peopleChanges,
      threads: [...shared].map((id) => this.threadOption(id) ?? {
        id, title: "", channel: "whatsapp", clientId: "", clientName: null, isGroup: false, lastMessageAt: 0,
        lastMessagePreview: "", lastMessageSender: "", blocked: "missing",
      }),
    };
  }

  async listContractorThreadOptions(
    query: ListContractorThreadOptionsQuery = {}, signal?: AbortSignal,
  ): Promise<ListContractorThreadOptionsResponse> {
    await this.peopleRequest("load", signal);
    const q = query.q?.trim().toLowerCase();
    const found = [...this.threads.keys(), ...this.peopleThreads.keys()]
      .flatMap((id) => this.threadOption(id) ?? [])
      .filter((t) => !query.clientId || t.clientId === query.clientId)
      .filter((t) => !query.channel || t.channel === query.channel)
      .filter((t) => !q || `${t.title} ${t.clientName ?? ""} ${t.lastMessageSender}`.toLowerCase().includes(q))
      .sort((a, b) => b.lastMessageAt - a.lastMessageAt);
    const start = Number(query.cursor ?? 0);
    const end = start + (query.limit ?? 50);
    return { threads: found.slice(start, end), nextCursor: end < found.length ? String(end) : null };
  }

  async createContractor(req: CreateContractorRequest, signal?: AbortSignal): Promise<ContractorPersonResponse> {
    await this.peopleRequest("save", signal);
    this.checkPerson(req);
    const person: ContractorPerson = {
      id: randomId("person"), name: req.name.trim(), email: req.email.trim().toLowerCase(), enabled: true,
      mcpEnabled: false, canSend: false, aiCanSend: false, createdAt: Date.now(), lastSeenAt: null, grants: [],
    };
    this.people.set(person.id, person);
    this.recordChange(person, "person_added");
    return { person };
  }

  async updateContractor(
    personId: string, req: UpdateContractorRequest, signal?: AbortSignal,
  ): Promise<ContractorPersonResponse> {
    await this.peopleRequest("save", signal);
    const old = this.requirePerson(personId);
    this.checkPerson(req, personId);
    const next = { ...old, ...req };
    const person = { ...next, aiCanSend: next.aiCanSend && next.mcpEnabled && next.canSend };
    this.people.set(personId, person);
    if (person.name !== old.name || person.email !== old.email) this.recordChange(person, "person_updated");
    if (person.enabled !== old.enabled) this.recordChange(person, person.enabled ? "access_on" : "access_off");
    if (person.mcpEnabled !== old.mcpEnabled) this.recordChange(person, person.mcpEnabled ? "mcp_on" : "mcp_off");
    if (person.canSend !== old.canSend) this.recordChange(person, person.canSend ? "send_on" : "send_off");
    if (person.aiCanSend !== old.aiCanSend) this.recordChange(person, person.aiCanSend ? "ai_send_on" : "ai_send_off");
    return { person };
  }

  async removeContractor(personId: string, signal?: AbortSignal): Promise<{ readonly ok: true }> {
    await this.peopleRequest("save", signal);
    this.recordChange(this.requirePerson(personId), "person_removed");
    this.people.delete(personId);
    return { ok: true };
  }

  async updateContractorGrants(
    personId: string, req: UpdateContractorGrantsRequest, signal?: AbortSignal,
  ): Promise<ContractorPersonResponse> {
    await this.peopleRequest("save", signal);
    const old = this.requirePerson(personId);
    const { remove = [] } = req;
    const at = Date.now();
    const set = (req.set ?? []).map(({ threadId, visibleFrom, expected }) => {
      if (this.threadOption(threadId)?.blocked !== null) {
        throw new CommsHubApiError(400, "thread_not_shareable", "One of these conversations cannot be shared.");
      }
      if (visibleFrom !== 0 && this.threadOption(threadId)?.channel === "gmail") {
        throw new CommsHubApiError(400, "invalid_request", "Email is shared only as a whole, so its visibleFrom must be 0.");
      }
      const stored = old.grants.find((grant) => grant.threadId === threadId)?.visibleFrom ?? null;
      if (expected !== undefined && expected !== stored) {
        throw new CommsHubApiError(409, "grant_changed", "This was changed somewhere else. Check the list and try again.");
      }
      return { threadId, visibleFrom: visibleFrom === "now" ? at : visibleFrom };
    });
    for (const grant of set) {
      const before = old.grants.find(({ threadId }) => threadId === grant.threadId);
      if (before?.visibleFrom === grant.visibleFrom) continue;
      this.recordChange(old, before ? "thread_date_changed" : "thread_added", { ...grant, at });
    }
    for (const threadId of remove) this.recordChange(old, "thread_removed", { threadId, at });
    const grants = new Map(old.grants.map((grant) => [grant.threadId, grant]));
    for (const grant of set) grants.set(grant.threadId, grant);
    for (const threadId of remove) grants.delete(threadId);
    const person = { ...old, grants: [...grants.values()] };
    this.people.set(personId, person);
    return { person };
  }

  private seedThread(seed: SeedThread, now: number): void {
    const msgs: CommsMessage[] = seed.messages.map((m, i) => {
      const replyTarget = m.replyToIndex !== undefined ? seed.messages[m.replyToIndex] : undefined;
      const reactions: CommsReaction[] = (m.reactions ?? []).map((r) => ({
        key: r.emoji,
        emoji: r.emoji,
        sender: r.sender,
        senderId: r.senderId ?? r.sender.toLowerCase().replace(/\s+/g, "_"),
        ts: now - m.ago + 30_000,
      }));
      return {
        id: `${seed.id}_m${i + 1}`,
        externalId: `ext_${seed.id}_${i + 1}`,
        threadId: seed.id,
        channel: seed.channel,
        sender: m.sender,
        senderId: m.fromMe ? "me" : m.sender.toLowerCase().replace(/\s+/g, "_"),
        isFromMe: m.fromMe ?? false,
        ts: now - m.ago,
        text: m.voice ? "" : m.text,
        subject: m.subject ?? null,
        replyTo:
          replyTarget && m.replyToIndex !== undefined
            ? {
                id: `${seed.id}_m${m.replyToIndex + 1}`,
                text: replyTarget.voice ? replyTarget.voice.transcript : replyTarget.text,
              }
            : null,
        edits: m.editedFrom ? [{ ts: now - m.ago + 120_000, text: m.editedFrom }] : [],
        deleted: false,
        reactions,
        attachments: m.voice
          ? [
              {
                id: `${seed.id}_a${i + 1}`,
                name: "voice-note.ogg",
                mime: "audio/ogg",
                size: m.voice.seconds * 4_000,
                transcript: m.voice.transcript,
                transcriptStatus: "ok",
                url: null,
              },
            ]
          : [],
        truncated: false,
        extra: m.voice ? { durationMs: m.voice.seconds * 1000, transcriber: "whisper" } : undefined,
      };
    });
    const last = msgs[msgs.length - 1];
    this.messages.set(seed.id, msgs);
    this.threads.set(seed.id, {
      id: seed.id,
      channel: seed.channel,
      accountId: seed.accountId,
      externalId: `ext_${seed.id}`,
      clientId: seed.clientId,
      clientName: clientName(seed.clientId),
      title: seed.title,
      isGroup: seed.isGroup,
      participantHandles: seed.participants,
      lastMessageAt: last?.ts ?? now,
      lastMessagePreview: last ? previewOf(last) : "",
      lastMessageSender: last?.sender ?? "",
      lastMessageFromMe: last?.isFromMe ?? false,
      needsReply: seed.needsReply,
      unreadCount: seed.unread,
      snoozedUntil: null,
      muted: false,
      pendingOutboxCount: 0,
      labels: seed.labels ?? [],
      noiseKind: seed.noiseKind ?? null,
      contactRole: seed.contactRole ?? null,
    });
  }

  private seedPendingOutbox(now: number): void {
    const threadId = "thr_northstar_jonas";
    const record: OutboxRecord = {
      draftId: "drf_demo_queued",
      clientRequestId: "6f1f7d1e-2b7c-4c1a-9a51-0d6c3f1b8e21",
      threadId,
      channel: "imessage",
      targetHost: "mac-edge",
      state: "queued",
      text: "Yes, 3pm works. I'll send the walkthrough link 10 minutes before.",
      textHash: "demo-queued",
      externalMessageId: null,
      error: null,
      createdAt: now - 5 * MINUTE,
      updatedAt: now - 5 * MINUTE,
    };
    this.outbox.set(record.draftId, record);
    this.patchThread(threadId, { pendingOutboxCount: 1 });
  }

  private patchThread(id: string, patch: Partial<CommsThread>): CommsThread {
    const thread = this.requireThread(id);
    const next: CommsThread = { ...thread, ...patch };
    this.threads.set(id, next);
    return next;
  }

  private requireThread(id: string): CommsThread {
    const thread = this.threads.get(id);
    if (!thread) throw new CommsHubApiError(404, "thread_not_found", `Thread ${id} not found`);
    return thread;
  }

  private emit(event: DistributiveOmit<CommsHubEvent, "seq" | "ts">): void {
    this.seq += 1;
    const full = { ...event, seq: this.seq, ts: Date.now() } as CommsHubEvent;
    for (const sub of this.subscribers) sub.push(full);
  }

  private pendingFor(threadId: string): OutboxRecord[] {
    return [...this.outbox.values()].filter(
      (o) => o.threadId === threadId && (o.state === "queued" || o.state === "dispatching" || o.state === "uncertain"),
    );
  }

  async health(signal?: AbortSignal): Promise<HubHealthResponse> {
    checkAbort(signal);
    const now = Date.now();
    return {
      ok: true,
      version: "demo",
      now,
      dbMode: "sqlite",
      macEdgeConnected: true,
      macEdgeLastSeenAt: now - 30_000,
      channels: buildHealth(now),
      features: {
        ttsEnabled: false,
        sttEnabled: true,
        rewriterEnabled: true,
        voicePresets: [],
      },
    };
  }

  async digest(query: DigestQuery = {}, signal?: AbortSignal): Promise<DigestResponse> {
    checkAbort(signal);
    const now = Date.now();
    const windowHours = query.hours ?? 24;
    const since = query.since ?? now - windowHours * HOUR;
    const allowed = query.channels ? new Set(query.channels.split(",").map((c) => c.trim())) : null;
    const health = buildHealth(now);

    const items: DigestItem[] = [];
    const groups: DigestItem[] = [];
    const alerts: DigestItem[] = [];
    let automated = 0;
    for (const thread of this.threads.values()) {
      if (allowed && !allowed.has(thread.channel)) continue;
      if (thread.lastMessageAt < since) continue;
      if (thread.noiseKind) {
        automated += 1;
        continue;
      }
      if (!query.includeAnswered && !thread.needsReply && thread.channel !== "linear") continue;
      const last = this.messages.get(thread.id)?.at(-1);
      const text = last ? previewOf(last) : thread.lastMessagePreview;
      const dnc = [...this.contacts.values()].some(
        (c) => c.doNotContact && c.identities.some((i) => thread.participantHandles.includes(i.handle)),
      );
      const item: DigestItem = {
        hubThreadId: thread.id,
        channel: thread.channel,
        subchannel: thread.channel === "gmail" ? "email" : thread.isGroup ? "group" : "dm",
        workspace: null,
        account: thread.accountId,
        target: thread.externalId,
        label: thread.title,
        sender: thread.lastMessageSender,
        clientId: thread.clientId,
        project: thread.clientName ?? null,
        ts: thread.lastMessageAt,
        text,
        unreadCount: thread.unreadCount,
        isGroup: thread.isGroup,
        isMention: false,
        category: thread.channel === "linear" ? "alert" : thread.isGroup ? "group" : "direct",
        needsReply: thread.needsReply,
        money: MONEY_RE.test(text),
        dnc,
      };
      if (item.category === "alert") alerts.push(item);
      else if (item.isGroup) {
        if (query.includeGroups !== false) groups.push(item);
      } else items.push(item);
    }
    const byTs = (a: DigestItem, b: DigestItem) => b.ts - a.ts;
    const limit = query.limit ?? 50;
    return {
      generatedAt: now,
      windowHours,
      channels: Object.fromEntries(
        health.map((h) => [
          h.channel,
          {
            status: h.status === "connected" ? "connected" : h.status === "degraded" ? "degraded" : "disconnected",
            lastSyncAt: h.lastSyncAt,
            checked: [...this.threads.values()].filter((t) => t.channel === h.channel).length,
            stale: h.status !== "connected",
            error: h.lastError,
            accounts: [...new Set([...this.threads.values()].filter((t) => t.channel === h.channel).map((t) => t.accountId))],
          },
        ]),
      ),
      items: items.sort(byTs).slice(0, limit),
      alerts: alerts.sort(byTs),
      groups: groups.sort(byTs),
      groupCount: groups.length,
      skipped: { automated, quiet_rooms: 0 },
    };
  }

  async listThreads(query: ListThreadsQuery = {}, signal?: AbortSignal): Promise<ListThreadsResponse> {
    checkAbort(signal);
    const now = Date.now();
    const all = [...this.threads.values()].filter(t => this.messages.get(t.id)?.length || t.pendingOutboxCount);
    const actionable = filterNeedsYou(all, now).filter(t =>
      !t.noiseKind && t.needsReply && (!t.decision || t.decision.action.startsWith("needs_owner")));
    const filtered = (query.needsYou ? actionable : all)
      .filter((t) => !query.decisionAction || t.decision?.action === normalizeDecisionAction(query.decisionAction))
      .filter((t) => !query.channel || t.channel === query.channel)
      .filter((t) => !query.clientId || t.clientId === query.clientId)
      .filter((t) => !query.needsReply || t.needsReply)
      .filter((t) => !query.unreadOnly || t.unreadCount > 0)
      .filter((t) => query.includeSnoozed || t.snoozedUntil === null || t.snoozedUntil <= now)
      .filter((t) => !query.excludeNoise || !t.noiseKind)
      .sort((a, b) => b.lastMessageAt - a.lastMessageAt);
    const start = query.cursor ? Number(query.cursor) || 0 : 0;
    const limit = query.limit ?? 50;
    const page = filtered.slice(start, start + limit);
    const nextCursor = start + limit < filtered.length ? String(start + limit) : null;
    return {
      threads: page,
      nextCursor,
      clients: this.settings.clients,
      totalUnread: all.reduce((n, t) => n + (t.noiseKind ? 0 : t.unreadCount), 0),
      totalNeedsYou: actionable.length,
      totalNeedsReply: all.filter((t) => t.needsReply).length,
      noiseCount: all.filter((t) => t.noiseKind).length,
    };
  }

  async getThreadMessages(
    threadId: string,
    opts?: { limit?: number; before?: string },
    signal?: AbortSignal,
  ): Promise<ThreadMessagesResponse> {
    checkAbort(signal);
    const thread = this.requireThread(threadId);
    let msgs = this.messages.get(threadId) ?? [];
    if (opts?.before) {
      const idx = msgs.findIndex((m) => m.id === opts.before);
      if (idx >= 0) msgs = msgs.slice(0, idx);
    }
    const limit = opts?.limit ?? 100;
    const truncated = msgs.length > limit;
    const page = truncated ? msgs.slice(msgs.length - limit) : msgs;
    return {
      thread,
      messages: page,
      pendingOutbox: this.pendingFor(threadId),
      complete: !truncated,
      truncated,
      more: truncated ? (page[0]?.id ?? null) : null,
    };
  }

  async updateThread(
    threadId: string,
    patch: UpdateThreadStateRequest,
    signal?: AbortSignal,
  ): Promise<{ thread: CommsThread }> {
    checkAbort(signal);
    const { clearManualOverride: _ignored, ...rest } = patch;
    const next = this.patchThread(threadId, {
      ...rest,
      ...(rest.clientId ? { clientName: clientName(rest.clientId) } : {}),
    });
    this.emit({ kind: "thread.updated", thread: next });
    return { thread: next };
  }

  async markRead(threadId: string, signal?: AbortSignal): Promise<{ thread: CommsThread }> {
    return this.updateThread(threadId, { unreadCount: 0 }, signal);
  }

  async markSeen(threadId: string, _seenMessageId: string, signal?: AbortSignal): Promise<MarkReadResponse> {
    return { ...(await this.markRead(threadId, signal)), readReceiptSent: false };
  }

  async listProfiles(signal?: AbortSignal): Promise<ListProfilesResponse> {
    checkAbort(signal);
    return { profiles: PROFILES.map((p) => ({ ...p, channels: [...p.channels] })) };
  }

  async rewriteMessage(req: RewriteMessageRequest, signal?: AbortSignal): Promise<RewriteMessageResponse> {
    checkAbort(signal);
    this.requireThread(req.threadId);
    const profileId = req.profileId ?? "concise-pro";
    const collapsed = req.text.replace(/\s+/g, " ").replace(/\s*—\s*/g, ", ").trim();
    const rewrittenText = collapsed ? collapsed[0]!.toUpperCase() + collapsed.slice(1) : collapsed;
    return {
      ok: true,
      profileId,
      rewrittenText,
      usedLlm: false,
      styleFindings: styleFindingsFor(rewrittenText),
    };
  }

  async signActions(_req: SignActionsRequest, signal?: AbortSignal): Promise<SignActionsResponse> {
    checkAbort(signal);
    throw new CommsHubApiError(501, "demo_actions_unavailable", "Signed card actions are unavailable in demo mode");
  }

  async executeAction(_req: ExecuteActionRequest, signal?: AbortSignal): Promise<ExecuteActionResponse> {
    checkAbort(signal);
    throw new CommsHubApiError(501, "demo_actions_unavailable", "Signed card actions are unavailable in demo mode");
  }

  async executeActionBatch(
    _req: ExecuteActionBatchRequest,
    signal?: AbortSignal,
  ): Promise<ExecuteActionBatchResponse> {
    checkAbort(signal);
    throw new CommsHubApiError(501, "demo_actions_unavailable", "Signed card actions are unavailable in demo mode");
  }

  async performThreadAction(
    threadId: string,
    req: ThreadActionRequest,
    signal?: AbortSignal,
  ): Promise<ThreadActionResponse> {
    checkAbort(signal);
    const thread = this.requireThread(threadId);
    const labels = new Set(thread.labels ?? []);
    switch (req.action) {
      case "archive":
      case "trash":
        this.patchThread(threadId, { needsReply: false, unreadCount: 0, labels: [...labels, req.action] });
        break;
      case "mark_unread":
        this.patchThread(threadId, { unreadCount: Math.max(1, thread.unreadCount) });
        break;
      case "add_label":
        if (req.label) labels.add(req.label);
        this.patchThread(threadId, { labels: [...labels] });
        break;
      case "remove_label":
        if (req.label) labels.delete(req.label);
        this.patchThread(threadId, { labels: [...labels] });
        break;
      case "save_native_draft":
      case "forward_draft":
        return { ok: true, action: req.action, threadId, externalDraftId: randomId("native_draft") };
    }
    this.emit({ kind: "thread.updated", thread: this.requireThread(threadId) });
    return { ok: true, action: req.action, threadId };
  }

  /**
   * Simulated Outbound Policy Engine. Ordered checks mirror the real gate:
   * markup/secrets -> DNC/holds -> race guard -> dev guard -> draft style ->
   * money lock -> dedup. Any check that throws yields a `gate_error` finding
   * and a refusal (fail-closed).
   */
  async listNewChatOptions(target: NewChatTarget, signal?: AbortSignal): Promise<NewChatOptionsResponse> {
    checkAbort(signal);
    const person = target.contactId ? this.contacts.get(target.contactId) : undefined;
    const options = ["gmail", "whatsapp"].map(channel => {
      const accountId = SEED.find(t => t.channel === channel)!.accountId;
      const address = target.address || person?.identities.find(i => i.channel === channel)?.handle || "";
      const valid = channel === "gmail" ? /^[^@\s]+@[^@\s]+\.\S+$/.test(address) : /^\+[\d ().-]+$/.test(address);
      const thread = [...this.threads.values()].find(t => t.channel === channel && !t.isGroup &&
        t.participantHandles.includes(address) && this.messages.get(t.id)?.length);
      return { channel, accountId, address, threadId: thread?.id, available: valid,
        reason: valid ? null : channel === "gmail" ? "Enter an email address." : "Use a number with a country code." };
    });
    return { options };
  }

  async prepareNewChat(req: PrepareNewChatRequest, signal?: AbortSignal): Promise<PrepareNewChatResponse> {
    const { options } = await this.listNewChatOptions({ address: req.address ?? "" }, signal);
    const option = options.find(o => o.available && o.channel === req.channel && o.accountId === req.accountId);
    if (!option?.address || !option.accountId) throw new Error("Choose an available demo account.");
    const { accountId, channel, address } = option;
    const threadId = option.threadId ?? randomId("thr");
    if (!option.threadId) {
      this.seedThread({ id: threadId, channel, accountId, title: address, isGroup: false, clientId: "unsorted",
        participants: [address], unread: 0, needsReply: false, messages: [] }, Date.now());
    }
    const prepared = await this.prepareMessage({ threadId, text: req.text, subject: req.subject }, signal);
    return { ...prepared, accountId, address, newChat: !option.threadId };
  }

  async prepareMessage(req: PrepareMessageRequest, signal?: AbortSignal): Promise<PrepareMessageResponse> {
    checkAbort(signal);
    const thread = this.requireThread(req.threadId);
    const textHash = await sha256Hex(req.text);
    const findings: GateFinding[] = [];
    let styleFindings: StyleFinding[] = [];
    try {
      findings.push(...this.runGate(thread, req, textHash));
      styleFindings = styleFindingsFor(req.text);
    } catch (err) {
      findings.push({
        stage: "gate_error",
        severity: "error",
        code: "gate_check_failed",
        message: `A policy check failed, so this send is refused: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (this.messages.get(thread.id)?.length === 0 && thread.participantHandles.length === 1) {
      findings.push({ stage: "first_message", severity: "confirm_required", code: "first_message",
        confirmation: "newChatTo", message: "Verify the recipient of this first message.",
        details: { address: thread.participantHandles[0] } });
    }
    const verdict = verdictFrom(findings);
    const response: PrepareMessageResponse = {
      draftId: randomId("drf"),
      threadId: thread.id,
      channel: thread.channel,
      textHash,
      expiresAt: Date.now() + DRAFT_TTL_MS,
      verdict,
      profileId: req.profileId ?? "concise-pro",
      styleFindings,
      threadHeadSeq: this.messages.get(thread.id)?.length ?? 0,
      kind: req.kind ?? "text",
    };
    const attachments = (req.attachmentIds ?? []).flatMap((id) => this.uploadedAttachments.get(id)?.attachment ?? []);
    this.drafts.set(response.draftId, { response, text: req.text, subject: req.subject ?? null, attachments });
    return response;
  }

  private runGate(thread: CommsThread, req: PrepareMessageRequest, textHash: string): GateFinding[] {
    const out: GateFinding[] = [];
    const text = req.text;

    if (!text.trim() && !req.attachmentIds?.length) {
      out.push({ stage: "markup_and_secrets", severity: "hard_block", code: "empty_text", message: "Message is empty." });
    }
    if (SECRET_RE.test(text)) {
      out.push({
        stage: "markup_and_secrets",
        severity: "hard_block",
        code: "secret_detected",
        message: "Looks like a credential or private key. Remove it before sending.",
      });
    }
    if (MARKUP_RE.test(text)) {
      out.push({
        stage: "markup_and_secrets",
        severity: "hard_block",
        code: "markup_detected",
        message: "Script or style markup is not allowed in outbound messages.",
      });
    }

    const people = [...this.contacts.values()].filter((c) =>
      c.identities.some((i) => thread.participantHandles.includes(i.handle)),
    );
    if (people.some((c) => c.doNotContact)) {
      out.push({
        stage: "dnc_and_holds",
        severity: "hard_block",
        code: "do_not_contact",
        message: "A recipient is marked do-not-contact.",
      });
    }
    if (people.some((c) => c.vipHold)) {
      out.push({
        stage: "dnc_and_holds",
        severity: "confirm_required",
        code: "vip_hold",
        message: "This contact has a VIP hold. Type yes to confirm you reviewed it.",
        confirmation: "typedYes",
      });
    }

    const latest = this.messages.get(thread.id)?.at(-1);
    if (req.sinceMessageId && latest && req.sinceMessageId !== latest.id && !latest.isFromMe) {
      out.push({
        stage: "race_guard",
        severity: "confirm_required",
        code: "new_inbound_since_draft",
        message: `${latest.sender} wrote again after you started this draft.`,
        confirmation: "raceOk",
        details: { latestMessageId: latest.id },
      });
    }

    if (thread.isGroup && !buildHealth(Date.now()).find((h) => h.channel === thread.channel)?.allowGroupSends) {
      out.push({
        stage: "dev_guard",
        severity: "confirm_required",
        code: "group_send_locked",
        message: "Group sends are locked for this channel. Confirm to send anyway.",
        confirmation: "devOk",
      });
    }

    if (/—/.test(text)) {
      out.push({
        stage: "draft_style",
        severity: "advisory",
        code: "em_dash",
        message: "Draft uses an em dash; the active style profile prefers commas.",
      });
    }

    if (MONEY_RE.test(text)) {
      out.push({
        stage: "money_lock",
        severity: "confirm_required",
        code: "money_terms",
        message: "Mentions money ($, invoice, rate). Confirm the amount before it goes out.",
        confirmation: "moneyOk",
      });
    }

    const cutoff = Date.now() - DEDUP_WINDOW_MS;
    const dup = [...this.outbox.values()].find(
      (o) => o.threadId === thread.id && o.textHash === textHash && o.createdAt >= cutoff,
    );
    if (dup) {
      out.push({
        stage: "duplicate_send",
        severity: "confirm_required",
        code: "duplicate_text",
        message: "The same text went to this thread in the last 10 minutes.",
        confirmation: "resendOk",
        details: { draftId: dup.draftId },
      });
    }
    return out;
  }

  async sendMessage(req: SendMessageRequest, signal?: AbortSignal): Promise<SendMessageResponse> {
    checkAbort(signal);
    if (!UUID_RE.test(req.clientRequestId)) {
      throw new CommsHubApiError(400, "invalid_client_request_id", "clientRequestId must be a UUID.");
    }
    const existing = this.outboxByRequest.get(req.clientRequestId);
    if (existing) {
      const record = this.outbox.get(existing);
      if (record) return { outbox: record, deduplicated: true };
    }
    const draft = this.drafts.get(req.draftId);
    if (!draft) throw new CommsHubApiError(404, "draft_not_found", "Draft not found. Prepare it again.");
    if (Date.now() > draft.response.expiresAt) {
      throw new CommsHubApiError(410, "draft_expired", "Draft expired. Prepare it again.");
    }
    if (req.textHash !== draft.response.textHash || (await sha256Hex(draft.text)) !== req.textHash) {
      throw new CommsHubApiError(409, "text_hash_mismatch", "Text changed after prepare. Prepare it again.");
    }
    const { verdict } = draft.response;
    if (verdict.hardBlocked || verdict.findings.some((f) => f.severity === "error")) {
      throw new CommsHubApiError(403, "gate_denied", "The policy gate refused this message.");
    }
    const missing = verdict.requiredConfirmations.filter(c => c === "newChatTo"
      ? !req.confirmations?.newChatTo || req.confirmations.newChatTo !== this.requireThread(draft.response.threadId).participantHandles[0]
      : !confirmed(c, req));
    if (missing.length > 0) {
      throw new CommsHubApiError(
        412,
        "confirmation_required",
        `Confirm before sending: ${missing.join(", ")}.`,
      );
    }

    const thread = this.requireThread(draft.response.threadId);
    const now = Date.now();
    const targetHost = hostFor(thread.channel);
    const queued = targetHost !== "cloud";
    const record: OutboxRecord = {
      draftId: req.draftId,
      clientRequestId: req.clientRequestId,
      threadId: thread.id,
      channel: thread.channel,
      targetHost,
      state: queued ? "queued" : "sent",
      text: draft.text,
      textHash: req.textHash,
      externalMessageId: queued ? null : randomId("ext"),
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.outbox.set(record.draftId, record);
    this.outboxByRequest.set(req.clientRequestId, record.draftId);
    this.drafts.delete(req.draftId);

    if (queued) {
      this.patchThread(thread.id, { pendingOutboxCount: this.pendingFor(thread.id).length });
    } else {
      const message: CommsMessage = {
        id: randomId("msg"),
        externalId: record.externalMessageId ?? randomId("ext"),
        threadId: thread.id,
        channel: thread.channel,
        sender: "You",
        isFromMe: true,
        ts: now,
        text: draft.text,
        subject: draft.subject,
        edits: [],
        deleted: false,
        reactions: [],
        attachments: draft.attachments,
        truncated: false,
      };
      this.messages.set(thread.id, [...(this.messages.get(thread.id) ?? []), message]);
      const next = this.patchThread(thread.id, {
        lastMessageAt: now,
        lastMessagePreview: previewOf(message),
        lastMessageSender: "You",
        lastMessageFromMe: true,
        needsReply: false,
        unreadCount: 0,
      });
      this.emit({ kind: "message.created", thread: next, message });
    }
    this.emit({ kind: "outbox.updated", outbox: record });
    return { outbox: record, deduplicated: false };
  }

  async listContractorDrafts(
    query: { readonly state?: ContractorDraftState } = {}, signal?: AbortSignal,
  ): Promise<ListContractorDraftsResponse> {
    checkAbort(signal);
    const drafts = [...this.contractorDrafts.values()].filter((d) => !query.state || d.state === query.state);
    return { enabled: true, drafts };
  }

  private requirePendingContractorDraft(id: string): ContractorDraft {
    const draft = this.contractorDrafts.get(id);
    if (!draft) throw new CommsHubApiError(404, "draft_not_found", "Contractor draft not found");
    if (draft.state !== "pending") {
      throw new CommsHubApiError(409, "draft_already_decided", `This draft was already ${draft.state}`);
    }
    return draft;
  }

  async approveContractorDraft(
    draftId: string, req: ApproveContractorDraftRequest, signal?: AbortSignal,
  ): Promise<ApproveContractorDraftResponse> {
    const draft = this.requirePendingContractorDraft(draftId);
    if (draft.threadId !== req.threadId) {
      throw new CommsHubApiError(409, "draft_thread_changed", "This draft now belongs to another conversation. Check it again");
    }
    if (req.recipient !== draft.recipient?.address) {
      throw new CommsHubApiError(409, "draft_recipient_changed", "The reply now goes to someone else. Check it again");
    }
    const prepared = await this.prepareMessage({ threadId: draft.threadId, text: req.text }, signal);
    const { hardBlocked, requiredConfirmations } = prepared.verdict;
    if (hardBlocked || requiredConfirmations.some((kind) => !confirmed(kind, req))) return { draft, prepared };
    const { outbox } = await this.sendMessage(
      { ...req, draftId: prepared.draftId, textHash: prepared.textHash }, signal,
    );
    const approved: ContractorDraft = {
      ...draft, recipient: null, state: "approved", sentText: req.text, delivery: { state: outbox.state, error: outbox.error },
      decidedAt: Date.now(),
    };
    this.contractorDrafts.set(draftId, approved);
    return { draft: approved, prepared: null };
  }

  async rejectContractorDraft(
    draftId: string, req: RejectContractorDraftRequest = {}, signal?: AbortSignal,
  ): Promise<RejectContractorDraftResponse> {
    checkAbort(signal);
    const rejected: ContractorDraft = {
      ...this.requirePendingContractorDraft(draftId), recipient: null, state: "rejected", reason: req.reason ?? null,
      decidedAt: Date.now(),
    };
    this.contractorDrafts.set(draftId, rejected);
    return { draft: rejected };
  }

  async search(query: SearchQuery, signal?: AbortSignal): Promise<SearchResponse> {
    checkAbort(signal);
    const needle = query.q.trim().toLowerCase();
    if (!needle) return { query: query.q, hits: [] };
    const hits: SearchResponse["hits"][number][] = [];
    for (const [threadId, msgs] of this.messages) {
      const thread = this.threads.get(threadId);
      if (!thread) continue;
      if (query.channel && thread.channel !== query.channel) continue;
      if (query.clientId && thread.clientId !== query.clientId) continue;
      for (const message of msgs) {
        const haystack = `${message.text} ${message.attachments.map((a) => a.transcript ?? "").join(" ")}`;
        const idx = haystack.toLowerCase().indexOf(needle);
        if (idx < 0) continue;
        const start = Math.max(0, idx - 40);
        hits.push({
          message,
          threadTitle: thread.title,
          clientId: thread.clientId,
          snippet: `${start > 0 ? "…" : ""}${haystack.slice(start, idx + needle.length + 60).trim()}`,
        });
      }
    }
    hits.sort((a, b) => b.message.ts - a.message.ts);
    return { query: query.q, hits: hits.slice(0, query.limit ?? 25) };
  }

  async listContacts(signal?: AbortSignal): Promise<ContactsResponse> {
    checkAbort(signal);
    return { contacts: [...this.contacts.values()] };
  }

  async upsertContact(contact: UpsertContactRequest, signal?: AbortSignal): Promise<{ ok: true }> {
    checkAbort(signal);
    const id = contact.id ?? randomId("ct");
    const prior = this.contacts.get(id);
    this.contacts.set(id, {
      id,
      displayName: contact.displayName,
      clientId: contact.clientId ?? prior?.clientId ?? null,
      clientIds: contact.clientIds ?? prior?.clientIds,
      role: contact.role ?? prior?.role ?? null,
      roleTitle: contact.roleTitle ?? prior?.roleTitle ?? null,
      doNotContact: contact.doNotContact ?? prior?.doNotContact ?? false,
      vipHold: contact.vipHold ?? prior?.vipHold ?? false,
      identities: [...(prior?.identities ?? []), ...contact.identities],
      updatedAt: Date.now(),
    });
    return { ok: true };
  }

  async getOrganizeSettings(signal?: AbortSignal): Promise<OrganizeSettings> {
    checkAbort(signal);
    return this.settings;
  }

  async organize(
    req?: OrganizeRequest,
    signal?: AbortSignal,
  ): Promise<OrganizeResponse> {
    checkAbort(signal);
    const clients = new Map(this.settings.clients.map(c => [c.id, c]));
    for (const client of req?.clients ?? []) clients.set(client.id, client);
    this.settings = { clients: [...clients.values()], mutedHandles: req?.mutedHandles ?? this.settings.mutedHandles };
    for (const contact of req?.contacts ?? []) await this.upsertContact(contact, signal);
    const threads = [...this.threads.values()];
    const byClient: Record<string, number> = {};
    const byNoiseKind: Record<string, number> = {};
    for (const t of threads) {
      byClient[t.clientId] = (byClient[t.clientId] ?? 0) + 1;
      if (t.noiseKind) byNoiseKind[t.noiseKind] = (byNoiseKind[t.noiseKind] ?? 0) + 1;
    }
    return {
      ok: true,
      threadsProcessed: threads.length,
      clientsUpdated: 0,
      titlesUpdated: 0,
      noiseMarked: 0,
      noiseCleared: 0,
      labelsUpdated: 0,
      byClient,
      byNoiseKind,
    };
  }

  private findMessage(messageId: string): { threadId: string; index: number; message: CommsMessage } {
    for (const [threadId, list] of this.messages.entries()) {
      const index = list.findIndex((m) => m.id === messageId);
      if (index !== -1) return { threadId, index, message: list[index]! };
    }
    throw new CommsHubApiError(404, "message_not_found", `Message ${messageId} not found`);
  }

  async reactMessage(
    messageId: string,
    req: ReactMessageRequest,
    signal?: AbortSignal,
  ): Promise<ReactMessageResponse> {
    checkAbort(signal);
    const emoji = req.emoji.trim();
    if (!emoji) throw new CommsHubApiError(400, "invalid_request", "emoji is required");
    const found = this.findMessage(messageId);
    const list = this.messages.get(found.threadId)!;
    const prev = found.message;
    const reactions = prev.reactions.filter(
      (r) => !((r.emoji ?? r.key) === emoji && (r.senderId === "me" || r.sender === "Me")),
    );
    if (!req.remove) {
      reactions.push({ key: emoji, emoji, sender: "Me", senderId: "me", ts: Date.now() });
    }
    const updated: CommsMessage = { ...prev, reactions };
    list[found.index] = updated;
    this.emit({ kind: "message.updated", threadId: found.threadId, message: updated });
    return { ok: true, message: updated };
  }

  async editMessage(
    messageId: string,
    req: EditMessageRequest,
    signal?: AbortSignal,
  ): Promise<EditMessageResponse> {
    checkAbort(signal);
    const text = req.text.trim();
    if (!text) throw new CommsHubApiError(400, "invalid_request", "text is required");
    const found = this.findMessage(messageId);
    if (!found.message.isFromMe) {
      throw new CommsHubApiError(403, "not_message_author", "Cannot edit someone else's message");
    }
    const list = this.messages.get(found.threadId)!;
    const prev = found.message;
    const updated: CommsMessage = {
      ...prev,
      text,
      edits: [...prev.edits, { ts: Date.now(), text: prev.text }],
    };
    list[found.index] = updated;
    this.emit({ kind: "message.updated", threadId: found.threadId, message: updated });
    return { ok: true, message: updated };
  }

  async deleteMessage(messageId: string, signal?: AbortSignal): Promise<DeleteMessageResponse> {
    checkAbort(signal);
    const found = this.findMessage(messageId);
    if (!found.message.isFromMe) {
      throw new CommsHubApiError(403, "not_message_author", "Cannot delete someone else's message");
    }
    const list = this.messages.get(found.threadId)!;
    const updated: CommsMessage = { ...found.message, deleted: true };
    list[found.index] = updated;
    this.emit({ kind: "message.updated", threadId: found.threadId, message: updated });
    return { ok: true, message: updated };
  }

  async uploadAttachment(
    req: { readonly name: string; readonly mime: string; readonly bytesBase64: string; readonly messageId?: string },
    signal?: AbortSignal,
  ): Promise<AttachmentUploadResponse> {
    checkAbort(signal);
    const id = randomId("att");
    const approxBytes = Math.floor((req.bytesBase64.length * 3) / 4);
    const dataUrl = `data:${req.mime || "application/octet-stream"};base64,${req.bytesBase64}`;
    const attachment: CommsAttachment = {
      id,
      name: req.name,
      mime: req.mime,
      size: approxBytes,
      transcriptStatus: "none",
      url: null,
    };
    this.uploadedAttachments.set(id, { attachment, dataUrl });
    return { attachment };
  }

  async syncNow(req?: SyncNowRequest, signal?: AbortSignal): Promise<SyncNowResponse> {
    checkAbort(signal);
    const now = Date.now();
    const channels = buildHealth(now).filter((c) => !req?.channel || c.channel === req.channel);
    const ingested: Record<string, number> = {};
    for (const ch of channels) {
      this.lastSyncedOverride.set(ch.channel, now);
      ingested[ch.channel] = 0;
      this.emit({ kind: "channel.health", health: { ...ch, lastSyncAt: now } });
    }
    return { ok: true, ingested };
  }

  attachmentUrl(attachmentId: string): string {
    return (
      this.uploadedAttachments.get(attachmentId)?.dataUrl ??
      `data:text/plain;charset=utf-8,${encodeURIComponent(`Demo attachment ${attachmentId}`)}`
    );
  }

  async *subscribeEvents(opts?: { since?: number; signal?: AbortSignal }): AsyncIterable<CommsHubEvent> {
    const signal = opts?.signal;
    checkAbort(signal);
    const queue: CommsHubEvent[] = [];
    let wake: (() => void) | null = null;
    const sub: Subscriber = {
      push(event) {
        queue.push(event);
        wake?.();
      },
    };
    const onAbort = () => wake?.();
    signal?.addEventListener("abort", onAbort);
    const heartbeat = setInterval(() => {
      this.seq += 1;
      sub.push({ seq: this.seq, ts: Date.now(), kind: "heartbeat" });
    }, 15_000);
    this.subscribers.add(sub);
    try {
      yield { seq: this.seq, ts: Date.now(), kind: "hello", version: "demo" };
      while (!signal?.aborted) {
        const next = queue.shift();
        if (next) {
          if (opts?.since === undefined || next.seq > opts.since) yield next;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = null;
      }
    } finally {
      clearInterval(heartbeat);
      signal?.removeEventListener("abort", onAbort);
      this.subscribers.delete(sub);
    }
  }

  /** Milliseconds since the demo data was seeded (handy for relative timestamps in tests). */
  get uptimeMs(): number {
    return Date.now() - this.bootedAt;
  }

  async submitDecisionFeedback(
    threadId: string,
    req: DecisionFeedbackRequest,
    signal?: AbortSignal,
  ): Promise<DecisionFeedbackResponse> {
    checkAbort(signal);
    const thread = this.threads.get(threadId);
    if (!thread) {
      throw new CommsHubApiError(404, "thread_not_found", `Thread "${threadId}" not found`);
    }
    const now = Date.now();
    const actualAction = normalizeDecisionAction(req.actualAction);
    const priorityMap: Record<ThreadDecision["action"], 0 | 1 | 2 | 3> = {
      needs_owner_now: 0,
      needs_owner_today: 1,
      delegate_or_agent: 2,
      waiting_on_other: 3,
      defer_snooze: 3,
      fyi_keep: 3,
      archive_noise: 3,
    };
    const decision: ThreadDecision = {
      threadId,
      evaluatedMessageId: `demo:${now}`,
      policyVersion: "v1",
      tier: "deterministic",
      action: actualAction,
      priority: priorityMap[actualAction],
      confidence: 1,
      owner:
        actualAction === "delegate_or_agent"
          ? "agent"
          : actualAction === "waiting_on_other"
            ? "other"
            : actualAction === "fyi_keep" || actualAction === "archive_noise"
              ? "none"
              : "owner",
      reason: req.note?.trim() || "Updated by user feedback",
      signals: ["user_override"],
      suggestedReplyIntent: null,
      followUpAt: null,
      modelId: null,
      latencyMs: 0,
      createdAt: now,
      updatedAt: now,
    };
    const updated: CommsThread = {
      ...thread,
      needsReply:
        actualAction === "needs_owner_now" ||
        actualAction === "needs_owner_today" ||
        actualAction === "delegate_or_agent",
      decision,
    };
    this.threads.set(threadId, updated);
    this.emit({ kind: "decision.updated", threadId, decision });
    this.emit({ kind: "thread.updated", thread: updated });
    return {
      ok: true,
      thread: updated,
      decision,
      feedback: {
        id: randomId("fb"),
        threadId,
        messageId: decision.evaluatedMessageId,
        predictedAction: thread.decision?.action ?? null,
        actualAction,
        note: req.note ?? null,
        source: req.source ?? "user_override",
        createdAt: now,
      },
    };
  }

  async recomputeDecisions(
    _req: RecomputeDecisionsRequest = {},
    signal?: AbortSignal,
  ): Promise<RecomputeDecisionsResponse> {
    checkAbort(signal);
    const byAction: Record<string, number> = {};
    for (const thread of this.threads.values()) {
      if (thread.decision) {
        byAction[thread.decision.action] = (byAction[thread.decision.action] ?? 0) + 1;
      }
    }
    return {
      ok: true,
      evaluated: this.threads.size,
      modelScored: 0,
      deterministicOnly: this.threads.size,
      errors: 0,
      byAction,
    };
  }

  async getDecisionStats(signal?: AbortSignal): Promise<DecisionStatsResponse> {
    checkAbort(signal);
    const byAction: Record<string, number> = {};
    const byTier: Record<string, number> = {};
    let totalDecisions = 0;
    for (const thread of this.threads.values()) {
      if (!thread.decision) continue;
      totalDecisions += 1;
      byAction[thread.decision.action] = (byAction[thread.decision.action] ?? 0) + 1;
      byTier[thread.decision.tier] = (byTier[thread.decision.tier] ?? 0) + 1;
    }
    return {
      ok: true,
      totalDecisions,
      byAction,
      byTier,
      feedbackCount: 0,
      feedbackOverrides: 0,
      agreementRate: null,
    };
  }

  async listReceipts(_query: ReceiptQuery = {}, signal?: AbortSignal): Promise<ReceiptsResponse> {
    checkAbort(signal);
    // Demo messages are seeded history. No live deliveries arrive here.
    return { cursor: 0, hasMore: false, receipts: [] };
  }

  async listWebhooks(signal?: AbortSignal): Promise<ListWebhooksResponse> {
    checkAbort(signal);
    return { supportsFilters: true, webhooks: [...this.webhooks.values()] };
  }

  async createWebhook(req: CreateWebhookRequest, signal?: AbortSignal): Promise<CreateWebhookResponse> {
    checkAbort(signal);
    const now = Date.now();
    const id = `wh_demo_${this.nextWebhookId++}`;
    const webhook: OutboundWebhook = {
      id,
      url: req.url,
      events: req.events && req.events.length > 0 ? [...req.events] : ["*"],
      filters: req.filters ?? {},
      payloadMode: req.payloadMode ?? "full",
      enabled: req.enabled ?? true,
      description: req.description ?? null,
      hasSecret: true,
      createdAt: now,
      updatedAt: now,
    };
    this.webhooks.set(id, webhook);
    return { webhook, secret: req.secret ?? `whsec_demo_${id}` };
  }

  async updateWebhook(
    webhookId: string,
    patch: UpdateWebhookRequest,
    signal?: AbortSignal,
  ): Promise<WebhookResponse> {
    checkAbort(signal);
    const existing = this.webhooks.get(webhookId);
    if (!existing) throw new CommsHubApiError(404, "not_found", `Webhook ${webhookId} not found`);
    const next: OutboundWebhook = {
      ...existing,
      url: patch.url ?? existing.url,
      events: patch.events ? [...patch.events] : existing.events,
      filters: patch.filters ?? existing.filters,
      payloadMode: patch.payloadMode ?? existing.payloadMode,
      enabled: patch.enabled ?? existing.enabled,
      description: patch.description !== undefined ? patch.description : existing.description,
      updatedAt: Date.now(),
    };
    this.webhooks.set(webhookId, next);
    return { webhook: next };
  }

  async deleteWebhook(webhookId: string, signal?: AbortSignal): Promise<DeleteWebhookResponse> {
    checkAbort(signal);
    if (!this.webhooks.delete(webhookId)) {
      throw new CommsHubApiError(404, "not_found", `Webhook ${webhookId} not found`);
    }
    this.webhookDeliveries.delete(webhookId);
    return { ok: true, id: webhookId };
  }

  async testWebhook(webhookId: string, signal?: AbortSignal): Promise<TestWebhookResponse> {
    checkAbort(signal);
    if (!this.webhooks.has(webhookId)) {
      throw new CommsHubApiError(404, "not_found", `Webhook ${webhookId} not found`);
    }
    const delivery: WebhookDelivery = {
      id: `del_demo_${Date.now()}`,
      webhookId,
      eventType: "webhook.test",
      statusCode: 200,
      ok: true,
      attempts: 1,
      error: null,
      deliveredAt: Date.now(),
      durationMs: 12,
    };
    const existing = this.webhookDeliveries.get(webhookId) ?? [];
    this.webhookDeliveries.set(webhookId, [delivery, ...existing].slice(0, 50));
    return { ok: true, delivery };
  }

  async listWebhookDeliveries(
    webhookId: string,
    opts?: { limit?: number },
    signal?: AbortSignal,
  ): Promise<WebhookDeliveriesResponse> {
    checkAbort(signal);
    if (!this.webhooks.has(webhookId)) {
      throw new CommsHubApiError(404, "not_found", `Webhook ${webhookId} not found`);
    }
    const all = this.webhookDeliveries.get(webhookId) ?? [];
    return { deliveries: all.slice(0, opts?.limit ?? 50) };
  }

  async getOpenApi(signal?: AbortSignal): Promise<OpenApiDocument> {
    checkAbort(signal);
    return {
      openapi: "3.1.0",
      info: { title: "comms-hub API (demo)", version: "0.1.0" },
      paths: {},
      components: {},
    };
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

function previewOf(message: CommsMessage): string {
  if (message.text) return message.text.slice(0, 140);
  const voice = message.attachments.find((a) => a.mime?.startsWith("audio/"));
  if (voice) return `Voice note${voice.transcript ? `: ${voice.transcript.slice(0, 120)}` : ""}`;
  return message.attachments.length > 0 ? "Attachment" : "";
}

function styleFindingsFor(text: string): StyleFinding[] {
  const out: StyleFinding[] = [];
  if (/—/.test(text)) out.push({ code: "em_dash", severity: "note", message: "Prefer a comma over an em dash." });
  if (/!{2,}/.test(text)) out.push({ code: "exclamation_run", severity: "note", message: "Repeated exclamation marks." });
  if (text.length > 600) out.push({ code: "long_message", severity: "note", message: "Long for chat; consider splitting." });
  return out;
}

function verdictFrom(findings: readonly GateFinding[]): GateVerdict {
  const hardBlocked = findings.some((f) => f.severity === "hard_block");
  const errored = findings.some((f) => f.severity === "error");
  const requiredConfirmations = [
    ...new Set(
      findings
        .filter((f) => f.severity === "confirm_required" && f.confirmation)
        .map((f) => f.confirmation as RequiredConfirmation),
    ),
  ];
  const wouldAllow = !hardBlocked && !errored;
  return {
    mode: "enforce",
    allow: wouldAllow && requiredConfirmations.length === 0,
    wouldAllow,
    hardBlocked: hardBlocked || errored,
    requiredConfirmations,
    findings,
  };
}

function confirmed(kind: RequiredConfirmation, req: Pick<SendMessageRequest, "confirmations">): boolean {
  const c = req.confirmations ?? {};
  switch (kind) {
    case "moneyOk":
      return c.moneyOk === true;
    case "devOk":
      return c.devOk === true;
    case "resendOk":
      return c.resendOk === true;
    case "raceOk":
      return c.raceOk === true;
    case "overrideReason":
      return typeof c.overrideReason === "string" && c.overrideReason.trim().length > 0;
    case "typedYes":
      return c.typedYes?.trim().toLowerCase() === "yes";
    case "newChatTo":
      return false;
  }
}

/** True when the page was opened with `?demo=1` (or `?demo=true`). */
export function isDemoMode(search: string = typeof window === "undefined" ? "" : window.location.search): boolean {
  const value = new URLSearchParams(search).get("demo");
  return value === "1" || value === "true";
}
