import type {
  ChannelId,
  ContractorDraftFile,
  ContractorDraftView,
  ContractorMeResponse,
  ContractorMessageView,
  ContractorThreadView,
  ContractorThreadsResponse,
  DecisionAction,
  SaveContractorDraftRequest,
  SendContractorDraftRequest,
  SendContractorDraftResponse,
} from "@comms-hub/contracts";

import { ContractorApiError, type ContractorClient, type ContractorSearchQuery } from "./client.ts";

/* Made-up people and conversations for `?demo=1`. Each state of the page can be reached with them. */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PAGE = 20;
const OWNER = "Sam Rivera";

export const DEMO_IMAGE = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400"><rect width="640" height="400" fill="#e7e5e4"/><rect x="40" y="40" width="560" height="56" rx="8" fill="#0f766e"/><rect x="40" y="120" width="270" height="240" rx="8" fill="#fafaf9"/><rect x="330" y="120" width="270" height="110" rx="8" fill="#fafaf9"/><rect x="330" y="250" width="270" height="110" rx="8" fill="#99f6e4"/></svg>`;

interface DemoMessage {
  readonly from: string;
  readonly ago: number;
  readonly text: string;
  readonly more?: Partial<ContractorMessageView>;
}

interface DemoThread {
  readonly id: string;
  readonly title: string;
  readonly channel: ChannelId;
  readonly client: readonly [id: string, name: string] | null;
  readonly isGroup?: boolean;
  readonly decision?: readonly [DecisionAction, number];
  readonly unread?: number;
  readonly messages: readonly DemoMessage[];
}

const NORTHSTAR = ["northstar", "Northstar Studio"] as const;
const HARBOR = ["harbor", "Harbor Freight Co."] as const;
const ALDER = ["alder", "Alder Systems"] as const;

const THREADS: readonly DemoThread[] = [
  {
    id: "demo-portal",
    title: "Northstar portal team",
    channel: "whatsapp",
    client: NORTHSTAR,
    isGroup: true,
    decision: ["needs_bryce_today", 1],
    unread: 2,
    messages: [
      { from: "Maya Okafor", ago: 26 * HOUR, text: "The new dashboard is on staging. Here is how the first screen looks.", more: {
        attachments: [{ id: "demo-image", name: "dashboard.svg", isImage: true, canOpen: true, size: 48_200, transcript: null }],
      } },
      { from: OWNER, ago: 25 * HOUR, text: "Looks good. Can we make the *totals* a bit bigger?", more: { reactions: [{ emoji: "👍", count: 2 }] } },
      { from: "Maya Okafor", ago: 24.5 * HOUR, text: "Sure, I'll change it.", more: {
        quote: { id: "demo-portal-1", sender: OWNER, text: "Looks good. Can we make the *totals* a bit bigger?" },
      } },
      { from: "Tomas Lind", ago: 3 * HOUR, text: "", more: {
        attachments: [{ id: "demo-voice", name: "voice-note.ogg", isImage: false, canOpen: true, size: 91_000, transcript: "Hey, quick one. The export button does nothing on my phone, can you check it before Thursday?" }],
      } },
      { from: "Maya Okafor", ago: 38 * MINUTE, text: "I can see it on my phone too. When do you think it will be fixed?\n\n- iPhone, Safari\n- the *CSV export* button", more: { edited: true } },
    ],
  },
  {
    id: "demo-intake",
    title: "Jonas Weber",
    channel: "whatsapp",
    client: HARBOR,
    decision: ["needs_bryce_now", 0],
    unread: 1,
    messages: [
      { from: OWNER, ago: 2 * DAY, text: "Hi Jonas, the intake form is live at https://example.com/intake" },
      { from: "Jonas Weber", ago: 50 * HOUR, text: "Thanks!", more: { deleted: true } },
      { from: "Jonas Weber", ago: 12 * MINUTE, text: "The form shows an error when I add a second address. Could someone look at it today?" },
    ],
  },
  {
    id: "demo-reports",
    title: "#weekly-reports",
    channel: "slack",
    client: NORTHSTAR,
    isGroup: true,
    messages: Array.from({ length: 46 }, (_, i): DemoMessage => ({
      from: i % 3 === 0 ? OWNER : "Priya Raman",
      ago: 5 * HOUR + (45 - i) * 7 * HOUR,
      text: i % 3 === 0 ? `Report ${i + 1} is ready for review.` : `Thanks, I read report ${i}. All numbers match.`,
    })),
  },
  {
    id: "demo-api",
    title: "Kenji Sato",
    channel: "upwork",
    client: ALDER,
    decision: ["waiting_on_other", 2],
    messages: [
      { from: "Kenji Sato", ago: 4 * DAY, text: "Here are the notes for the API change.", more: {
        attachments: [{ id: "demo-file", name: "api-notes.pdf", isImage: false, canOpen: true, size: 312_000, transcript: null }],
      } },
      { from: OWNER, ago: 3 * DAY, text: "Got them, we will start on Monday." },
    ],
  },
  {
    id: "demo-email",
    title: "Print run for the spring catalogue",
    channel: "gmail",
    client: NORTHSTAR,
    unread: 1,
    messages: [
      { from: OWNER, ago: 30 * HOUR, text: "Hi Ruth,\n\nCould you send us a price for 2,000 copies, 48 pages?\n\nBest,\nSam" },
      { from: "Ruth Adler", ago: 90 * MINUTE, text: [
        "Hi Sam,", "", "2,000 copies come to $3,150, with delivery on the 21st. The paper sample is at https://example.com/samples/48.",
        "", "Shall I book the press?", "", "-- ", "Ruth Adler", "Adler Print, Mill Lane 4", "",
        "On Tue, Sam Rivera wrote:", "> Hi Ruth,", ">", "> Could you send us a price for 2,000 copies, 48 pages?", ">", "> Best,", "> Sam",
      ].join("\n") },
    ],
  },
  {
    id: "demo-email-start",
    title: "Welcome to the project",
    channel: "gmail",
    client: ALDER,
    messages: [
      { from: OWNER, ago: 6 * DAY, text: "Hi Kenji,\n\nHere is the plan for the first two weeks.\n\nBest,\nSam" },
    ],
  },
  {
    id: "demo-new",
    title: "Lena Fischer",
    channel: "imessage",
    client: null,
    messages: [],
  },
];

const NEEDS_REPLY = new Set(["demo-portal", "demo-intake"]);

function draft(
  threadId: string,
  ago: number,
  state: ContractorDraftView["state"],
  text: string,
  more: Partial<ContractorDraftView> = {},
): Omit<ContractorDraftView, "id"> {
  return {
    threadId, createdAt: Date.now() - ago, state, text, files: [], changed: false, sentByMe: false, failed: false, reason: null, ...more,
  };
}

function demoDrafts(): ContractorDraftView[] {
  return [
    draft("demo-portal", 20 * MINUTE, "waiting", "Hi Maya, I found the cause. The fix goes live tomorrow morning."),
    draft("demo-api", 4 * HOUR, "not_approved", "We can start today if you want.", {
      reason: "We agreed on Monday with Kenji. Please keep that date.",
    }),
    draft("demo-reports", 6 * HOUR, "approved", "The next report comes on Friday."),
    draft("demo-reports", 2 * DAY, "sent", "Report is ready.", { changed: true }),
    draft("demo-intake", 3 * DAY, "withdrawn", "Is the form working for you?"),
  ].map((item, i) => ({ ...item, id: `demo-draft-${i}` }));
}

export class DemoContractorClient implements ContractorClient {
  private readonly startedAt = Date.now();
  private readonly unread = new Map(THREADS.map(({ id, unread }) => [id, unread ?? 0]));
  private readonly saved = new Map<string, ContractorDraftView>();
  private readonly files = new Map<string, ContractorDraftFile>();
  private list = demoDrafts();
  private readonly mcpUrl: string | null;
  private readonly canSend: boolean;
  private readonly aiCanSend: boolean;

  constructor(mcpUrl: string | null = "https://hub.example.com/mcp", canSend = false, aiCanSend = false) {
    this.mcpUrl = mcpUrl;
    this.canSend = canSend;
    this.aiCanSend = aiCanSend;
  }

  private messagesOf(thread: DemoThread): ContractorMessageView[] {
    return thread.messages.map((message, i) => ({
      id: `${thread.id}-${i}`,
      threadId: thread.id,
      sender: message.from,
      fromOwner: message.from === OWNER,
      sentAt: this.startedAt - message.ago,
      text: message.text,
      formatted: null,
      deleted: false,
      edited: false,
      quote: null,
      attachments: [],
      reactions: [],
      ...message.more,
    }));
  }

  /** Only an email reply goes to one person: whoever wrote the newest email that is not the owner's. */
  private replyTo(thread: DemoThread): ContractorThreadView["replyTo"] {
    if (thread.channel !== "gmail") return null;
    const name = thread.messages.findLast(({ from }) => from !== OWNER)?.from ?? null;
    return { name, address: name && this.canSend ? `${name.toLowerCase().replace(" ", ".")}@example.com` : null };
  }

  private find(threadId: string): DemoThread {
    const thread = THREADS.find(({ id }) => id === threadId);
    if (!thread) throw new ContractorApiError("refused", "This is not shared with you any more.", 404);
    return thread;
  }

  async me(): Promise<ContractorMeResponse> {
    return {
      id: "alex", name: "Alex Morgan", ownerName: OWNER, mcpUrl: this.mcpUrl, canSend: this.canSend, aiCanSend: this.aiCanSend,
      pageVersion: "demo",
    };
  }

  async threads(): Promise<ContractorThreadsResponse> {
    const threads = THREADS.map((thread): ContractorThreadView => {
      const last = this.messagesOf(thread).at(-1);
      return {
        id: thread.id,
        title: thread.title,
        channel: thread.channel,
        clientId: thread.client?.[0] ?? null,
        clientName: thread.client?.[1] ?? null,
        isGroup: thread.isGroup ?? false,
        lastMessageAt: last?.sentAt ?? null,
        lastMessagePreview: last?.text ?? null,
        lastMessageSender: last?.sender ?? null,
        lastMessageFromOwner: last?.fromOwner ?? false,
        needsReply: NEEDS_REPLY.has(thread.id),
        decision: thread.decision ? { action: thread.decision[0], priority: thread.decision[1] } : null,
        unreadCount: this.unread.get(thread.id) ?? 0,
        waitingDraftCount: this.list.filter((d) => d.threadId === thread.id && d.state === "waiting").length,
        replyTo: this.replyTo(thread),
        filesRefused: thread.channel === "upwork" ? "Upwork takes files only on its own website" : null,
      };
    }).sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0));
    return {
      threads,
      channels: [
        { channel: "whatsapp", status: "connected" },
        { channel: "slack", status: "connected" },
        { channel: "upwork", status: "degraded" },
        { channel: "imessage", status: "connected" },
        { channel: "gmail", status: "connected" },
      ],
    };
  }

  async messages(threadId: string, before?: string) {
    const all = this.messagesOf(this.find(threadId));
    const end = before ? Number(before) : all.length;
    const start = Math.max(0, end - PAGE);
    return { messages: all.slice(start, end), more: start > 0 ? String(start) : null, visibleFrom: 0, revision: "" };
  }

  async markRead(threadId: string) {
    this.unread.set(this.find(threadId).id, 0);
  }

  async drafts() {
    return { drafts: this.list };
  }

  async uploadFile(threadId: string, { name, size }: File): Promise<ContractorDraftFile> {
    this.find(threadId);
    await new Promise((resolve) => setTimeout(resolve, 600));
    const file = { id: `demo-file-${crypto.randomUUID()}`, name, size };
    this.files.set(file.id, file);
    return file;
  }

  async saveDraft(threadId: string, { text, fileIds = [], clientRequestId }: SaveContractorDraftRequest) {
    const known = this.saved.get(clientRequestId);
    if (known) return known;
    const thread = this.find(threadId);
    if (this.replyTo(thread)?.name === null) {
      throw new ContractorApiError("refused", "This email conversation has no email that a reply could go to.", 409);
    }
    const saved: ContractorDraftView = {
      ...draft(thread.id, 0, "waiting", text),
      id: `demo-draft-${clientRequestId}`,
      files: fileIds.flatMap((id) => this.files.get(id) ?? []),
    };
    this.saved.set(clientRequestId, saved);
    this.list = [saved, ...this.list];
    return saved;
  }

  async withdrawDraft(draftId: string) {
    const current = this.list.find(({ id }) => id === draftId);
    if (current?.state !== "waiting") {
      throw new ContractorApiError("refused", "This draft was already decided.", 409);
    }
    const next: ContractorDraftView = { ...current, state: "withdrawn" };
    this.list = this.list.map((item) => (item === current ? next : item));
    return next;
  }

  /** A "$" in the text asks first, and the word "contract" needs the owner. */
  async sendDraft(
    draftId: string, { recipient, confirmed = [] }: SendContractorDraftRequest,
  ): Promise<SendContractorDraftResponse> {
    const current = this.list.find(({ id }) => id === draftId);
    if (!current) throw new ContractorApiError("refused", "This is not shared with you any more.", 404);
    if (current.state !== "waiting") return { draft: current, confirm: [], needsOwner: false };
    if (recipient !== (this.replyTo(this.find(current.threadId))?.address ?? undefined)) {
      throw new ContractorApiError("refused", "This reply would now go to someone else. Check who it goes to.", 409);
    }
    if (/contract/i.test(current.text)) return { draft: current, confirm: [], needsOwner: true };
    if (current.text.includes("$") && !confirmed.includes("moneyOk")) {
      return { draft: current, confirm: ["moneyOk"], needsOwner: false };
    }
    const next: ContractorDraftView = { ...current, state: "approved", sentByMe: true };
    this.list = this.list.map((item) => (item === current ? next : item));
    return { draft: next, confirm: [], needsOwner: false };
  }

  async search({ q, channel, limit = 40 }: ContractorSearchQuery) {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = THREADS.filter((thread) => !channel || thread.channel === channel).flatMap((thread) =>
      this.messagesOf(thread)
        .filter((m) => !m.deleted && words.every((word) => m.text.toLowerCase().includes(word)))
        .map((m) => ({
          threadId: thread.id,
          threadTitle: thread.title,
          channel: thread.channel,
          messageId: m.id,
          sender: m.sender,
          sentAt: m.sentAt,
          snippet: m.text.slice(0, 160),
        })),
    );
    return { hits: hits.sort((a, b) => b.sentAt - a.sentAt).slice(0, limit) };
  }

  attachmentUrl(attachmentId: string) {
    return attachmentId === "demo-image" ? `data:image/svg+xml,${encodeURIComponent(DEMO_IMAGE)}` : "data:,Demo";
  }
}
