const { window, document, EventSource } = globalThis;

const CHANNEL_META = {
  whatsapp: { label: "WhatsApp", short: "WA", color: "#25D366", cls: "ch-whatsapp" },
  slack: { label: "Slack", short: "SL", color: "#611F69", cls: "ch-slack" },
  gmail: { label: "Gmail", short: "GM", color: "#EA4335", cls: "ch-gmail" },
  imessage: { label: "iMessage", short: "iM", color: "#007AFF", cls: "ch-imessage" },
  upwork: { label: "Upwork", short: "UW", color: "#14A800", cls: "ch-upwork" },
  instagram: { label: "Instagram", short: "IG", color: "#E1306C", cls: "ch-instagram" },
  linkedin: { label: "LinkedIn", short: "LI", color: "#0A66C2", cls: "ch-linkedin" },
  calls: { label: "Calls", short: "CL", color: "#FF9500", cls: "ch-calls" },
};

const PRIMARY_CHANNELS = ["whatsapp", "slack", "gmail", "imessage", "upwork"];

const STAGE_LABELS = {
  markup_and_secrets: "Markup / Secret Guard",
  dnc_and_holds: "DNC / Hold / Quiet Hours",
  race_guard: "Race Guard",
  dev_guard: "Dev Guard",
  draft_style: "Draft Style",
  money_lock: "Money Lock",
  duplicate_send: "Duplicate Send Guard",
  kill_switch: "Kill Switch",
  gate_error: "Policy Gate Error",
};

const CONFIRMATION_LABELS = {
  moneyOk: "I verified every amount, fee, and pricing commitment in this draft.",
  raceOk: "I saw the newer message in this thread and still want to send this reply.",
  devOk: "I confirmed it is safe to mention this developer/internal reference externally.",
  resendOk: "I intentionally want to resend a similar message to this thread.",
  typedYes: 'Type "YES" to confirm sending through VIP hold / quiet hours',
  overrideReason: "Provide a short reason (at least 4 characters) to override the style budget",
};

const state = {
  view: "needs-you",
  channelFilter: null,
  clientFilter: null,
  threads: [],
  clients: [],
  expandedClients: new Set(),
  health: null,
  activeThreadId: null,
  activeThread: null,
  messages: [],
  pendingOutbox: [],
  truncated: false,
  moreCursor: null,
  replyToMessage: null,
  pendingPrepared: null,
  pendingClientRequestId: null,
  searchHits: [],
  searchSelectedIndex: -1,
  searchTimer: null,
  lastSeq: 0,
  sse: null,
  sseReconnectTimer: null,
  sseRetryMs: 1000,
  busySending: false,
};

const dom = {
  shell: document.getElementById("app-shell"),
  rail: document.getElementById("rail"),
  railToggle: document.getElementById("rail-toggle"),
  railBackdrop: document.getElementById("rail-backdrop"),
  navNeedsYou: document.getElementById("nav-needs-you"),
  navAll: document.getElementById("nav-all"),
  countNeedsYou: document.getElementById("count-needs-you"),
  countAll: document.getElementById("count-all"),
  channelFilters: document.getElementById("channel-filters"),
  clientGroups: document.getElementById("client-groups"),
  clientCount: document.getElementById("client-count"),
  healthPanel: document.getElementById("health-panel"),
  listHeading: document.getElementById("list-heading"),
  listSubtitle: document.getElementById("list-subtitle"),
  clearFiltersBtn: document.getElementById("clear-filters-btn"),
  threadList: document.getElementById("thread-list"),
  emptyThread: document.getElementById("empty-thread"),
  threadView: document.getElementById("thread-view"),
  backToListBtn: document.getElementById("back-to-list-btn"),
  activeChannelBadge: document.getElementById("active-channel-badge"),
  activeThreadTitle: document.getElementById("active-thread-title"),
  activeThreadMeta: document.getElementById("active-thread-meta"),
  markReadBtn: document.getElementById("mark-read-btn"),
  snoozeBtn: document.getElementById("snooze-btn"),
  muteBtn: document.getElementById("mute-btn"),
  threadBody: document.getElementById("thread-body"),
  loadMoreWrap: document.getElementById("load-more-wrap"),
  loadMoreBtn: document.getElementById("load-more-btn"),
  messageList: document.getElementById("message-list"),
  outboxSection: document.getElementById("outbox-section"),
  outboxList: document.getElementById("outbox-list"),
  gatePanel: document.getElementById("gate-panel"),
  gatePill: document.getElementById("gate-pill"),
  gateTitle: document.getElementById("gate-title"),
  gateFindings: document.getElementById("gate-findings"),
  gateHash: document.getElementById("gate-hash"),
  gateDraftText: document.getElementById("gate-draft-text"),
  gateConfirmForm: document.getElementById("gate-confirm-form"),
  gateControls: document.getElementById("gate-controls"),
  gateExpiry: document.getElementById("gate-expiry"),
  gateSubmitBtn: document.getElementById("gate-submit-btn"),
  gateCancelBtn: document.getElementById("gate-cancel-btn"),
  composerForm: document.getElementById("composer-form"),
  replyBanner: document.getElementById("reply-banner"),
  replyBannerText: document.getElementById("reply-banner-text"),
  replyCancelBtn: document.getElementById("reply-cancel-btn"),
  subjectRow: document.getElementById("subject-row"),
  composerSubject: document.getElementById("composer-subject"),
  composerInput: document.getElementById("composer-input"),
  sendBtn: document.getElementById("send-btn"),
  searchInput: document.getElementById("search-input"),
  searchKbd: document.getElementById("search-kbd"),
  searchPopover: document.getElementById("search-popover"),
  sseStatus: document.getElementById("sse-status"),
  refreshBtn: document.getElementById("refresh-btn"),
  themeToggle: document.getElementById("theme-toggle"),
  toastRegion: document.getElementById("toast-region"),
};

function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "className") {
        node.className = v;
      } else if (k === "dataset") {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
        }
      } else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === "checked" || k === "disabled" || k === "value") {
        node[k] = v;
      } else {
        node.setAttribute(k, v === true ? "" : String(v));
      }
    }
  }
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    if (typeof child === "string" || typeof child === "number") {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function getChannelMeta(channel) {
  const known = CHANNEL_META[channel];
  if (known) return known;
  const label = String(channel || "unknown");
  return {
    label,
    short: label.slice(0, 2).toUpperCase() || "CH",
    color: "#64748B",
    cls: "ch-default",
  };
}

function isSnoozed(thread, now = Date.now()) {
  return thread.snoozedUntil !== null && thread.snoozedUntil > now;
}

function filterNeedsYou(threads, now = Date.now()) {
  return threads
    .filter((t) => !t.muted && !isSnoozed(t, now) && (t.needsReply || t.unreadCount > 0))
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt);
}

function groupByClient(threads, clients = [], now = Date.now()) {
  const names = new Map(clients.map((c) => [c.id, c.name]));
  const buckets = new Map();
  for (const thread of threads) {
    const key = thread.clientId || "unsorted";
    const list = buckets.get(key);
    if (list) list.push(thread);
    else buckets.set(key, [thread]);
  }
  const groups = [];
  for (const [clientId, items] of buckets.entries()) {
    const sorted = [...items].sort((a, b) => b.lastMessageAt - a.lastMessageAt);
    let unreadCount = 0;
    let needsReplyCount = 0;
    for (const t of sorted) {
      if (!t.muted && !isSnoozed(t, now)) {
        unreadCount += t.unreadCount;
        if (t.needsReply) needsReplyCount += 1;
      }
    }
    const first = sorted[0];
    groups.push({
      clientId,
      clientName:
        first?.clientName ||
        names.get(clientId) ||
        (clientId === "unsorted" ? "Unsorted" : clientId),
      unreadCount,
      needsReplyCount,
      lastMessageAt: first?.lastMessageAt ?? 0,
      threads: sorted,
    });
  }
  return groups.sort((a, b) => {
    if (a.needsReplyCount !== b.needsReplyCount) return b.needsReplyCount - a.needsReplyCount;
    return b.lastMessageAt - a.lastMessageAt;
  });
}

function formatRelativeAge(tsMs, nowMs = Date.now()) {
  if (!tsMs) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 45) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w`;
  return `${Math.floor(days / 30)}mo`;
}

function formatTimestamp(tsMs) {
  if (!tsMs) return "";
  const d = new Date(tsMs);
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function formatBytes(size) {
  if (typeof size !== "number" || !Number.isFinite(size)) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function formatOutboxLabel(outbox) {
  if (outbox.state === "queued" && outbox.targetHost === "mac-edge") {
    return "queued (Mac Edge)";
  }
  if (outbox.state === "queued" && outbox.targetHost === "upwork-edge") {
    return "queued (Upwork Edge)";
  }
  if (outbox.state === "failed_before_send") {
    return "failed";
  }
  if (outbox.state === "uncertain") {
    return "uncertain — check before resending";
  }
  return outbox.state;
}

function toast(message, isError = false) {
  const node = el("div", { className: `toast${isError ? " is-error" : ""}` }, message);
  dom.toastRegion.appendChild(node);
  setTimeout(() => {
    node.remove();
  }, 3800);
}

async function apiJson(method, path, opts = {}) {
  let url = `/api${path}`;
  if (opts.query) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined && v !== null && v !== "") params.set(k, String(v));
    }
    const qs = params.toString();
    if (qs) url += `?${qs}`;
  }
  const headers = { accept: "application/json" };
  let body;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, { method, headers, body });
  const text = await res.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { message: text };
    }
  }
  if (!res.ok) {
    const msg = parsed?.message || parsed?.error || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.code = parsed?.code || `http_${res.status}`;
    throw err;
  }
  return parsed;
}

function initTheme() {
  const saved = localStorage.getItem("comms-hub-theme");
  if (saved === "light" || saved === "dark") {
    document.documentElement.dataset.theme = saved;
  }
  updateThemeButtonLabel();
  const isMac = /mac/i.test(navigator.platform || navigator.userAgent || "");
  dom.searchKbd.textContent = isMac ? "⌘K" : "Ctrl K";
}

function getEffectiveTheme() {
  const explicit = document.documentElement.dataset.theme;
  if (explicit === "light" || explicit === "dark") return explicit;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function updateThemeButtonLabel() {
  const current = getEffectiveTheme();
  dom.themeToggle.textContent = current === "dark" ? "Light" : "Dark";
}

function toggleTheme() {
  const next = getEffectiveTheme() === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("comms-hub-theme", next);
  updateThemeButtonLabel();
}

function setMobileRailOpen(open) {
  dom.rail.classList.toggle("is-open", open);
  dom.railBackdrop.classList.toggle("hidden", !open);
  dom.railToggle.setAttribute("aria-expanded", String(open));
}

function getVisibleThreads() {
  let list = state.view === "needs-you" ? filterNeedsYou(state.threads) : [...state.threads];
  if (state.channelFilter) {
    list = list.filter((t) => t.channel === state.channelFilter);
  }
  if (state.clientFilter) {
    list = list.filter((t) => (t.clientId || "unsorted") === state.clientFilter);
  }
  return list.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
}

function renderRail() {
  const needsYouList = filterNeedsYou(state.threads);
  dom.countNeedsYou.textContent = String(needsYouList.length);
  dom.countNeedsYou.classList.toggle("is-urgent", needsYouList.length > 0);
  dom.countAll.textContent = String(state.threads.length);

  dom.navNeedsYou.classList.toggle(
    "is-active",
    state.view === "needs-you" && !state.clientFilter,
  );
  dom.navAll.classList.toggle("is-active", state.view === "all" && !state.clientFilter);

  const channelSet = new Set(PRIMARY_CHANNELS);
  for (const t of state.threads) channelSet.add(t.channel);
  if (state.health?.channels) {
    for (const c of state.health.channels) channelSet.add(c.channel);
  }

  dom.channelFilters.replaceChildren(
    el(
      "button",
      {
        type: "button",
        className: `channel-chip${state.channelFilter === null ? " is-active" : ""}`,
        onClick: () => {
          state.channelFilter = null;
          renderRail();
          renderThreadList();
        },
      },
      "All",
    ),
    ...[...channelSet].map((ch) => {
      const meta = getChannelMeta(ch);
      const dot = el("span", { className: "channel-dot" });
      dot.style.backgroundColor = meta.color;
      return el(
        "button",
        {
          type: "button",
          className: `channel-chip${state.channelFilter === ch ? " is-active" : ""}`,
          onClick: () => {
            state.channelFilter = state.channelFilter === ch ? null : ch;
            renderRail();
            renderThreadList();
          },
        },
        dot,
        meta.label,
      );
    }),
  );

  const groups = groupByClient(state.threads, state.clients);
  dom.clientCount.textContent = String(groups.length);

  if (groups.length === 0) {
    dom.clientGroups.replaceChildren(el("div", { className: "muted-note" }, "No client threads yet"));
    return;
  }

  dom.clientGroups.replaceChildren(
    ...groups.map((group) => {
      const expanded = state.expandedClients.has(group.clientId);
      const isSelected = state.clientFilter === group.clientId;
      const badgeCount = group.needsReplyCount || group.unreadCount;

      const row = el(
        "div",
        { className: "client-group-row" },
        el(
          "button",
          {
            type: "button",
            className: "client-toggle-btn",
            "aria-label": `${expanded ? "Collapse" : "Expand"} ${group.clientName}`,
            "aria-expanded": String(expanded),
            onClick: () => {
              if (expanded) state.expandedClients.delete(group.clientId);
              else state.expandedClients.add(group.clientId);
              renderRail();
            },
          },
          expanded ? "▾" : "▸",
        ),
        el(
          "button",
          {
            type: "button",
            className: `client-group-btn${isSelected ? " is-active" : ""}`,
            onClick: () => {
              state.clientFilter = isSelected ? null : group.clientId;
              state.view = "all";
              setMobileRailOpen(false);
              renderRail();
              renderThreadList();
            },
          },
          el("span", { className: "client-group-name" }, group.clientName),
          el(
            "span",
            { className: `count-pill${badgeCount > 0 ? " is-urgent" : ""}` },
            String(badgeCount > 0 ? badgeCount : group.threads.length),
          ),
        ),
      );

      const children = expanded
        ? el(
            "div",
            { className: "client-thread-children" },
            ...group.threads.map((t) => {
              const meta = getChannelMeta(t.channel);
              return el(
                "button",
                {
                  type: "button",
                  className: `client-thread-link${state.activeThreadId === t.id ? " is-active" : ""}`,
                  onClick: () => {
                    setMobileRailOpen(false);
                    void openThread(t.id);
                  },
                },
                el("span", { className: `channel-badge ${meta.cls}` }, meta.short),
                el("span", { className: "client-thread-title" }, t.title),
                t.unreadCount > 0
                  ? el("span", { className: "count-pill is-urgent" }, String(t.unreadCount))
                  : null,
              );
            }),
          )
        : null;

      return el("div", { className: "client-group" }, row, children);
    }),
  );
}

function renderHealth() {
  if (!state.health) {
    dom.healthPanel.replaceChildren(el("div", { className: "muted-note" }, "Hub health unavailable"));
    return;
  }
  const rows = [];
  const edgeConnected = Boolean(state.health.macEdgeConnected);
  const edgeDetail = edgeConnected
    ? `online${state.health.macEdgeLastSeenAt ? ` · ${formatRelativeAge(state.health.macEdgeLastSeenAt)}` : ""}`
    : "offline";

  rows.push(
    el(
      "div",
      { className: "health-row" },
      el(
        "span",
        { className: "health-left" },
        el("span", {
          className: `status-dot ${edgeConnected ? "health-dot-connected" : "health-dot-offline"}`,
        }),
        el("span", { className: "health-name" }, "Mac Edge"),
      ),
      el("span", { className: "health-state" }, edgeDetail),
    ),
  );

  for (const ch of state.health.channels || []) {
    const meta = getChannelMeta(ch.channel);
    const parts = [ch.status];
    if (!ch.allowSends) parts.push("RO");
    if (ch.queueDepth > 0) parts.push(`q:${ch.queueDepth}`);
    rows.push(
      el(
        "div",
        { className: "health-row", title: ch.lastError || `${meta.label}: ${ch.status}` },
        el(
          "span",
          { className: "health-left" },
          el("span", { className: `status-dot health-dot-${ch.status}` }),
          el("span", { className: "health-name" }, meta.label),
        ),
        el("span", { className: "health-state" }, parts.join(" · ")),
      ),
    );
  }

  dom.healthPanel.replaceChildren(...rows);
}

function renderThreadList() {
  const visible = getVisibleThreads();
  const hasFilter = Boolean(state.channelFilter || state.clientFilter);
  dom.clearFiltersBtn.classList.toggle("hidden", !hasFilter);

  let heading = state.view === "needs-you" ? "Needs You" : "All Threads";
  if (state.clientFilter) {
    const match = state.clients.find((c) => c.id === state.clientFilter);
    heading = match?.name || (state.clientFilter === "unsorted" ? "Unsorted" : state.clientFilter);
  }
  if (state.channelFilter) {
    heading += ` · ${getChannelMeta(state.channelFilter).label}`;
  }

  dom.listHeading.textContent = heading;
  dom.listSubtitle.textContent = `${visible.length} ${visible.length === 1 ? "thread" : "threads"}`;

  if (visible.length === 0) {
    dom.threadList.replaceChildren(
      el(
        "div",
        { className: "muted-note" },
        state.view === "needs-you"
          ? "All caught up — nothing needs your reply right now."
          : "No conversations match the current filter.",
      ),
    );
    return;
  }

  dom.threadList.replaceChildren(
    ...visible.map((thread) => {
      const meta = getChannelMeta(thread.channel);
      const preview = thread.lastMessagePreview
        ? `${thread.lastMessageFromMe ? "You: " : ""}${thread.lastMessagePreview}`
        : "No messages yet";
      const snoozed = isSnoozed(thread);

      return el(
        "button",
        {
          type: "button",
          role: "listitem",
          className: `thread-row${state.activeThreadId === thread.id ? " is-active" : ""}`,
          onClick: () => void openThread(thread.id),
        },
        el(
          "div",
          { className: "thread-row-top" },
          el(
            "div",
            { className: "thread-row-title-wrap" },
            el("span", { className: `channel-badge ${meta.cls}` }, meta.short),
            el("span", { className: "thread-row-title" }, thread.title),
          ),
          el("span", { className: "thread-row-age" }, formatRelativeAge(thread.lastMessageAt)),
        ),
        el("div", { className: "thread-row-preview" }, preview),
        el(
          "div",
          { className: "thread-row-bottom" },
          el(
            "div",
            { className: "thread-tags" },
            el("span", { className: "meta-pill" }, thread.clientName || thread.clientId || "unsorted"),
            thread.needsReply && !thread.muted && !snoozed
              ? el("span", { className: "meta-pill is-needs-reply" }, "Needs reply")
              : null,
            thread.pendingOutboxCount > 0
              ? el("span", { className: "meta-pill is-outbox" }, `${thread.pendingOutboxCount} queued`)
              : null,
            snoozed ? el("span", { className: "meta-pill is-muted" }, "Snoozed") : null,
            thread.muted ? el("span", { className: "meta-pill is-muted" }, "Muted") : null,
          ),
          thread.unreadCount > 0
            ? el("span", { className: "count-pill is-urgent" }, String(thread.unreadCount))
            : null,
        ),
      );
    }),
  );
}

function renderAttachment(att) {
  const url = att.url || `/api/attachments/${encodeURIComponent(att.id)}`;
  const isImage = typeof att.mime === "string" && att.mime.startsWith("image/");
  const metaParts = [];
  if (att.mime) metaParts.push(att.mime);
  if (att.size) metaParts.push(formatBytes(att.size));

  let transcriptNode = null;
  if (att.transcript && att.transcriptStatus === "ok") {
    transcriptNode = el(
      "div",
      { className: "transcript-box" },
      el("span", { className: "transcript-label" }, "Voice Transcript"),
      att.transcript,
    );
  } else if (att.transcriptStatus === "pending") {
    transcriptNode = el(
      "div",
      { className: "transcript-box" },
      el("span", { className: "transcript-label" }, "Voice Note"),
      "Transcribing voice note…",
    );
  } else if (att.transcriptStatus === "unavailable") {
    transcriptNode = el(
      "div",
      { className: "transcript-box" },
      el("span", { className: "transcript-label" }, "Voice Note"),
      "Transcript unavailable",
    );
  }

  return el(
    "div",
    { className: "attachment-card" },
    el(
      "div",
      { className: "attachment-row" },
      el(
        "a",
        {
          className: "attachment-link",
          href: url,
          target: "_blank",
          rel: "noopener noreferrer",
        },
        att.name || `Attachment ${att.id.slice(0, 8)}`,
      ),
      metaParts.length > 0 ? el("span", { className: "attachment-meta" }, metaParts.join(" · ")) : null,
    ),
    isImage
      ? el("img", {
          className: "attachment-img",
          src: url,
          alt: att.name || "Image attachment",
          loading: "lazy",
        })
      : null,
    transcriptNode,
  );
}

function renderActiveThread(highlightMessageId = null) {
  const thread = state.activeThread;
  if (!thread) {
    dom.emptyThread.classList.remove("hidden");
    dom.threadView.classList.add("hidden");
    dom.shell.classList.remove("mobile-thread-open");
    return;
  }

  dom.emptyThread.classList.add("hidden");
  dom.threadView.classList.remove("hidden");
  dom.shell.classList.add("mobile-thread-open");

  const meta = getChannelMeta(thread.channel);
  dom.activeChannelBadge.className = `channel-badge ${meta.cls}`;
  dom.activeChannelBadge.textContent = meta.short;
  dom.activeThreadTitle.textContent = thread.title;

  const details = [meta.label, thread.clientName || thread.clientId || "unsorted"];
  if (thread.isGroup) {
    details.push(`Group (${thread.participantHandles?.length || 0})`);
  }
  dom.activeThreadMeta.textContent = details.join(" · ");

  const snoozed = isSnoozed(thread);
  dom.snoozeBtn.textContent = snoozed ? "Unsnooze" : "Snooze 2h";
  dom.snoozeBtn.classList.toggle("is-active", snoozed);
  dom.muteBtn.textContent = thread.muted ? "Unmute" : "Mute";
  dom.muteBtn.classList.toggle("is-active", thread.muted);
  dom.markReadBtn.disabled = thread.unreadCount === 0 && !thread.needsReply;

  dom.subjectRow.classList.toggle("hidden", thread.channel !== "gmail");
  dom.loadMoreWrap.classList.toggle("hidden", !(state.truncated && state.moreCursor));

  dom.messageList.replaceChildren(
    ...state.messages.map((msg) => {
      const chMeta = getChannelMeta(msg.channel);
      const isHighlighted = highlightMessageId && msg.id === highlightMessageId;

      let replyNode = null;
      if (msg.replyTo) {
        const quoteText = msg.replyTo.deleted
          ? "[Deleted message]"
          : msg.replyTo.text || (msg.replyTo.incomplete ? "[Quoted message unavailable]" : "Quoted reply");
        replyNode = el("div", { className: "quoted-reply" }, quoteText);
      }

      const attachmentsNode =
        Array.isArray(msg.attachments) && msg.attachments.length > 0
          ? el("div", { className: "attachments-list" }, ...msg.attachments.map(renderAttachment))
          : null;

      const reactionsNode =
        Array.isArray(msg.reactions) && msg.reactions.length > 0
          ? el(
              "div",
              { className: "reactions-row" },
              ...msg.reactions.map((r) =>
                el("span", { className: "reaction-pill", title: r.sender }, `${r.key} ${r.sender}`),
              ),
            )
          : null;

      const timeLabel = `${formatTimestamp(msg.ts)}${msg.edits?.length ? " · edited" : ""}`;

      return el(
        "article",
        {
          className: `message-card${msg.isFromMe ? " is-me" : ""}${isHighlighted ? " is-highlighted" : ""}`,
          dataset: { messageId: msg.id },
        },
        el(
          "div",
          { className: "message-head" },
          el(
            "div",
            { className: "message-sender-wrap" },
            el("span", { className: `channel-badge ${chMeta.cls}` }, chMeta.short),
            el("span", { className: "message-sender" }, msg.isFromMe ? "You" : msg.sender),
            el("span", { className: "message-time" }, timeLabel),
          ),
          el(
            "button",
            {
              type: "button",
              className: "message-reply-btn",
              onClick: () => setReplyTo(msg),
            },
            "Reply",
          ),
        ),
        msg.subject ? el("div", { className: "message-subject" }, `Subject: ${msg.subject}`) : null,
        replyNode,
        msg.deleted
          ? el("p", { className: "message-text message-deleted" }, "[Message deleted]")
          : el("p", { className: "message-text" }, msg.text || ""),
        attachmentsNode,
        reactionsNode,
      );
    }),
  );

  renderOutbox();
  renderReplyBanner();

  if (highlightMessageId) {
    const target = dom.messageList.querySelector(`[data-message-id="${highlightMessageId}"]`);
    if (target) target.scrollIntoView({ behavior: "smooth", block: "center" });
  } else {
    dom.threadBody.scrollTop = dom.threadBody.scrollHeight;
  }
}

function renderOutbox() {
  if (!state.pendingOutbox || state.pendingOutbox.length === 0) {
    dom.outboxSection.classList.add("hidden");
    dom.outboxList.replaceChildren();
    return;
  }
  dom.outboxSection.classList.remove("hidden");
  dom.outboxList.replaceChildren(
    ...state.pendingOutbox.map((item) =>
      el(
        "div",
        { className: "outbox-card" },
        el(
          "div",
          { className: "outbox-card-head" },
          el("span", { className: `outbox-badge outbox-${item.state}` }, formatOutboxLabel(item)),
          el("span", { className: "message-time" }, formatRelativeAge(item.updatedAt || item.createdAt)),
        ),
        el("p", { className: "message-text" }, item.text),
        item.error ? el("div", { className: "outbox-error" }, item.error) : null,
      ),
    ),
  );
}

function setReplyTo(msg) {
  state.replyToMessage = msg;
  renderReplyBanner();
  dom.composerInput.focus();
}

function renderReplyBanner() {
  if (!state.replyToMessage) {
    dom.replyBanner.classList.add("hidden");
    return;
  }
  dom.replyBanner.classList.remove("hidden");
  const who = state.replyToMessage.isFromMe ? "You" : state.replyToMessage.sender;
  const excerpt = (state.replyToMessage.text || "").slice(0, 90);
  dom.replyBannerText.textContent = `Replying to ${who}: "${excerpt}"`;
}

function closeGatePanel() {
  state.pendingPrepared = null;
  state.pendingClientRequestId = null;
  dom.gatePanel.classList.add("hidden");
  dom.gateControls.replaceChildren();
  dom.gateFindings.replaceChildren();
}

function collectGateConfirmations() {
  const prepared = state.pendingPrepared;
  if (!prepared) return { complete: false, confirmations: {} };

  const required = prepared.verdict.requiredConfirmations || [];
  const confirmations = {};
  let complete = !prepared.verdict.hardBlocked;

  for (const reqKey of required) {
    if (reqKey === "typedYes") {
      const input = dom.gateControls.querySelector('[data-confirm="typedYes"]');
      const val = (input?.value || "").trim();
      confirmations.typedYes = val;
      const lower = val.toLowerCase();
      if (!(lower === "yes" || lower === "confirm" || lower.startsWith("yes "))) {
        complete = false;
      }
    } else if (reqKey === "overrideReason") {
      const input = dom.gateControls.querySelector('[data-confirm="overrideReason"]');
      const val = (input?.value || "").trim();
      confirmations.overrideReason = val;
      if (val.length < 4) {
        complete = false;
      }
    } else {
      const box = dom.gateControls.querySelector(`[data-confirm="${reqKey}"]`);
      const checked = Boolean(box?.checked);
      if (checked) confirmations[reqKey] = true;
      else complete = false;
    }
  }

  return { complete, confirmations };
}

function updateGateSubmitEnabled() {
  const { complete } = collectGateConfirmations();
  dom.gateSubmitBtn.disabled = state.busySending || !complete;
}

function openGatePanel(prepared, draftText) {
  state.pendingPrepared = prepared;
  state.pendingClientRequestId = crypto.randomUUID();

  const { verdict } = prepared;
  dom.gatePanel.classList.remove("hidden");
  dom.gatePanel.classList.toggle("is-hard-blocked", Boolean(verdict.hardBlocked));

  dom.gatePill.textContent = verdict.hardBlocked ? "Hard Blocked" : "Gate Confirmation";
  dom.gateTitle.textContent = verdict.hardBlocked
    ? "Outbound Policy Gate blocked this message"
    : "Review findings and confirm before sending";

  dom.gateHash.textContent = prepared.textHash.slice(0, 16) + "…";
  dom.gateDraftText.textContent = draftText;

  const minsLeft = Math.max(1, Math.round((prepared.expiresAt - Date.now()) / 60_000));
  dom.gateExpiry.textContent = verdict.hardBlocked
    ? "Edit your draft to resolve hard blocks."
    : `Draft lock expires in ~${minsLeft}m`;

  dom.gateFindings.replaceChildren(
    ...(verdict.findings || []).map((f) =>
      el(
        "div",
        { className: `gate-finding sev-${f.severity}` },
        el("span", { className: "gate-finding-stage" }, STAGE_LABELS[f.stage] || f.stage),
        f.message,
      ),
    ),
  );

  const required = verdict.requiredConfirmations || [];
  if (verdict.hardBlocked) {
    dom.gateControls.replaceChildren();
    dom.gateSubmitBtn.classList.add("hidden");
  } else {
    dom.gateSubmitBtn.classList.remove("hidden");
    dom.gateControls.replaceChildren(
      ...required.map((reqKey) => {
        const labelText = CONFIRMATION_LABELS[reqKey] || `Confirm ${reqKey}`;
        if (reqKey === "typedYes" || reqKey === "overrideReason") {
          const input = el("input", {
            type: "text",
            autocomplete: "off",
            placeholder: reqKey === "typedYes" ? "YES" : "Reason for overriding style budget",
            dataset: { confirm: reqKey },
            onInput: updateGateSubmitEnabled,
          });
          return el("label", { className: "gate-text-row" }, labelText, input);
        }
        const checkbox = el("input", {
          type: "checkbox",
          dataset: { confirm: reqKey },
          onChange: updateGateSubmitEnabled,
        });
        return el("label", { className: "gate-check-row" }, checkbox, el("span", null, labelText));
      }),
    );
    updateGateSubmitEnabled();
  }
}

async function executePreparedSend(prepared, clientRequestId, confirmations) {
  state.busySending = true;
  dom.sendBtn.disabled = true;
  dom.gateSubmitBtn.disabled = true;
  try {
    const result = await apiJson("POST", "/messages/send", {
      body: {
        draftId: prepared.draftId,
        clientRequestId,
        textHash: prepared.textHash,
        confirmations,
      },
    });
    dom.composerInput.value = "";
    dom.composerSubject.value = "";
    state.replyToMessage = null;
    closeGatePanel();
    upsertOutboxRecord(result.outbox);
    renderActiveThread();
    toast(`Message ${formatOutboxLabel(result.outbox)}`);
  } catch (err) {
    toast(err instanceof Error ? err.message : "Failed to send message", true);
  } finally {
    state.busySending = false;
    dom.sendBtn.disabled = false;
    updateGateSubmitEnabled();
  }
}

async function handleComposerSubmit(ev) {
  ev.preventDefault();
  if (!state.activeThread || state.busySending) return;
  const text = dom.composerInput.value;
  if (!text.trim()) return;

  const latestMsg = state.messages[state.messages.length - 1];
  const payload = {
    threadId: state.activeThread.id,
    text,
    subject:
      state.activeThread.channel === "gmail" && dom.composerSubject.value.trim()
        ? dom.composerSubject.value.trim()
        : undefined,
    replyToId: state.replyToMessage?.id ?? undefined,
    sinceMessageId: latestMsg?.id ?? undefined,
    source: "dashboard",
  };

  state.busySending = true;
  dom.sendBtn.disabled = true;
  try {
    const prepared = await apiJson("POST", "/messages/prepare", { body: payload });
    const needsGate =
      prepared.verdict.hardBlocked ||
      !prepared.verdict.allow ||
      (prepared.verdict.requiredConfirmations && prepared.verdict.requiredConfirmations.length > 0);

    if (needsGate) {
      state.busySending = false;
      dom.sendBtn.disabled = false;
      openGatePanel(prepared, text);
      return;
    }

    await executePreparedSend(prepared, crypto.randomUUID(), undefined);
  } catch (err) {
    toast(err instanceof Error ? err.message : "Prepare failed", true);
    state.busySending = false;
    dom.sendBtn.disabled = false;
  }
}

async function loadBootstrap() {
  try {
    const [threadsRes, healthRes] = await Promise.all([
      apiJson("GET", "/threads", { query: { limit: 200, includeSnoozed: true } }),
      apiJson("GET", "/health").catch(() => null),
    ]);
    state.threads = [...(threadsRes.threads || [])];
    state.clients = [...(threadsRes.clients || [])];
    state.health = healthRes;
    renderRail();
    renderHealth();
    renderThreadList();

    if (state.activeThreadId) {
      const updated = state.threads.find((t) => t.id === state.activeThreadId);
      if (updated) {
        state.activeThread = updated;
        renderActiveThread();
      }
    }
  } catch (err) {
    toast(err instanceof Error ? err.message : "Failed to load inbox", true);
  }
}

async function openThread(threadId, highlightMessageId = null) {
  state.activeThreadId = threadId;
  state.replyToMessage = null;
  closeGatePanel();
  renderRail();
  renderThreadList();

  try {
    const data = await apiJson("GET", `/threads/${encodeURIComponent(threadId)}/messages`, {
      query: { limit: 100 },
    });
    if (state.activeThreadId !== threadId) return;
    state.activeThread = data.thread;
    state.messages = [...(data.messages || [])];
    state.pendingOutbox = [...(data.pendingOutbox || [])];
    state.truncated = Boolean(data.truncated);
    state.moreCursor = data.more || null;
    upsertThreadRecord(data.thread);
    renderRail();
    renderThreadList();
    renderActiveThread(highlightMessageId);
  } catch (err) {
    toast(err instanceof Error ? err.message : "Failed to load thread", true);
  }
}

async function loadOlderMessages() {
  if (!state.activeThreadId || !state.moreCursor) return;
  try {
    const data = await apiJson(
      "GET",
      `/threads/${encodeURIComponent(state.activeThreadId)}/messages`,
      { query: { limit: 100, before: state.moreCursor } },
    );
    const existingIds = new Set(state.messages.map((m) => m.id));
    const prepended = (data.messages || []).filter((m) => !existingIds.has(m.id));
    state.messages = [...prepended, ...state.messages];
    state.truncated = Boolean(data.truncated);
    state.moreCursor = data.more || null;
    renderActiveThread();
  } catch (err) {
    toast(err instanceof Error ? err.message : "Failed to load older messages", true);
  }
}

async function markActiveRead() {
  if (!state.activeThread) return;
  try {
    const { thread } = await apiJson(
      "POST",
      `/threads/${encodeURIComponent(state.activeThread.id)}/read`,
      { body: {} },
    );
    upsertThreadRecord(thread);
    state.activeThread = thread;
    renderRail();
    renderThreadList();
    renderActiveThread();
  } catch (err) {
    toast(err instanceof Error ? err.message : "Failed to mark read", true);
  }
}

async function toggleSnoozeActive() {
  if (!state.activeThread) return;
  const snoozed = isSnoozed(state.activeThread);
  const snoozedUntil = snoozed ? null : Date.now() + 2 * 60 * 60 * 1000;
  try {
    const { thread } = await apiJson(
      "PATCH",
      `/threads/${encodeURIComponent(state.activeThread.id)}`,
      { body: { snoozedUntil } },
    );
    upsertThreadRecord(thread);
    state.activeThread = thread;
    renderRail();
    renderThreadList();
    renderActiveThread();
    toast(snoozed ? "Thread unsnoozed" : "Snoozed for 2 hours");
  } catch (err) {
    toast(err instanceof Error ? err.message : "Failed to update snooze", true);
  }
}

async function toggleMuteActive() {
  if (!state.activeThread) return;
  const nextMuted = !state.activeThread.muted;
  try {
    const { thread } = await apiJson(
      "PATCH",
      `/threads/${encodeURIComponent(state.activeThread.id)}`,
      { body: { muted: nextMuted } },
    );
    upsertThreadRecord(thread);
    state.activeThread = thread;
    renderRail();
    renderThreadList();
    renderActiveThread();
    toast(nextMuted ? "Thread muted" : "Thread unmuted");
  } catch (err) {
    toast(err instanceof Error ? err.message : "Failed to update mute", true);
  }
}

function closeSearchPopover() {
  dom.searchPopover.classList.add("hidden");
  state.searchSelectedIndex = -1;
}

function renderSearchPopover(query) {
  dom.searchPopover.classList.remove("hidden");
  if (state.searchHits.length === 0) {
    dom.searchPopover.replaceChildren(
      el("div", { className: "search-empty" }, `No matches for "${query}"`),
    );
    return;
  }
  dom.searchPopover.replaceChildren(
    ...state.searchHits.map((hit, index) => {
      const meta = getChannelMeta(hit.message.channel);
      return el(
        "button",
        {
          type: "button",
          role: "option",
          className: `search-hit${index === state.searchSelectedIndex ? " is-selected" : ""}`,
          onClick: () => {
            closeSearchPopover();
            void openThread(hit.message.threadId, hit.message.id);
          },
        },
        el(
          "div",
          { className: "search-hit-top" },
          el("span", { className: `channel-badge ${meta.cls}` }, meta.short),
          el("span", { className: "search-hit-title" }, hit.threadTitle),
          el("span", { className: "meta-pill" }, hit.clientId || "unsorted"),
          el("span", { className: "thread-row-age" }, formatRelativeAge(hit.message.ts)),
        ),
        el("div", { className: "search-hit-snippet" }, hit.snippet || hit.message.text || ""),
      );
    }),
  );
}

async function runSearch(rawQuery) {
  const q = rawQuery.trim();
  if (!q) {
    state.searchHits = [];
    closeSearchPopover();
    return;
  }
  try {
    const res = await apiJson("GET", "/search", {
      query: {
        q,
        channel: state.channelFilter || undefined,
        clientId: state.clientFilter || undefined,
        limit: 20,
      },
    });
    if (dom.searchInput.value.trim() !== q) return;
    state.searchHits = [...(res.hits || [])];
    state.searchSelectedIndex = state.searchHits.length > 0 ? 0 : -1;
    renderSearchPopover(q);
  } catch (err) {
    toast(err instanceof Error ? err.message : "Search failed", true);
  }
}

function upsertThreadRecord(thread) {
  if (!thread) return;
  const idx = state.threads.findIndex((t) => t.id === thread.id);
  if (idx >= 0) state.threads[idx] = thread;
  else state.threads.unshift(thread);
  if (state.activeThreadId === thread.id) {
    state.activeThread = thread;
  }
}

function upsertMessageRecord(msg) {
  if (!msg || msg.threadId !== state.activeThreadId) return;
  const idx = state.messages.findIndex((m) => m.id === msg.id);
  if (idx >= 0) {
    state.messages[idx] = msg;
  } else {
    state.messages.push(msg);
    state.messages.sort((a, b) => a.ts - b.ts);
  }
}

function upsertOutboxRecord(outbox) {
  if (!outbox || outbox.threadId !== state.activeThreadId) return;
  const idx = state.pendingOutbox.findIndex((o) => o.draftId === outbox.draftId);
  if (idx >= 0) state.pendingOutbox[idx] = outbox;
  else state.pendingOutbox.push(outbox);
}

function setSseUi(status, label) {
  dom.sseStatus.dataset.state = status;
  const lbl = dom.sseStatus.querySelector(".sse-label");
  if (lbl) lbl.textContent = label;
}

function handleHubEvent(ev) {
  if (!ev || typeof ev !== "object") return;
  if (typeof ev.seq === "number" && ev.seq > state.lastSeq) {
    state.lastSeq = ev.seq;
  }

  switch (ev.kind) {
    case "hello":
      setSseUi("live", "Live");
      state.sseRetryMs = 1000;
      break;
    case "heartbeat":
      setSseUi("live", "Live");
      break;
    case "message.created":
      upsertThreadRecord(ev.thread);
      if (ev.message?.threadId === state.activeThreadId) {
        upsertMessageRecord(ev.message);
        renderActiveThread();
      }
      renderRail();
      renderThreadList();
      break;
    case "message.updated":
      if (ev.threadId === state.activeThreadId) {
        upsertMessageRecord(ev.message);
        renderActiveThread();
      }
      break;
    case "thread.updated":
      upsertThreadRecord(ev.thread);
      renderRail();
      renderThreadList();
      if (ev.thread?.id === state.activeThreadId) {
        renderActiveThread();
      }
      break;
    case "outbox.updated":
      if (ev.outbox?.threadId === state.activeThreadId) {
        upsertOutboxRecord(ev.outbox);
        renderOutbox();
      }
      break;
    case "channel.health":
      if (state.health && ev.health) {
        const list = [...(state.health.channels || [])];
        const idx = list.findIndex((c) => c.channel === ev.health.channel);
        if (idx >= 0) list[idx] = ev.health;
        else list.push(ev.health);
        state.health = { ...state.health, channels: list };
        renderHealth();
      }
      break;
    default:
      break;
  }
}

function connectSse() {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
  if (state.sseReconnectTimer) {
    clearTimeout(state.sseReconnectTimer);
    state.sseReconnectTimer = null;
  }

  const url = state.lastSeq > 0 ? `/api/events?since=${state.lastSeq}` : "/api/events";
  setSseUi("connecting", state.lastSeq > 0 ? "Reconnecting…" : "Connecting");

  const source = new EventSource(url);
  state.sse = source;

  const parseAndDispatch = (rawEvent) => {
    try {
      const parsed = JSON.parse(rawEvent.data);
      handleHubEvent(parsed);
    } catch {
      return;
    }
  };

  source.onopen = () => {
    setSseUi("live", "Live");
    state.sseRetryMs = 1000;
  };

  source.onmessage = parseAndDispatch;
  for (const kind of [
    "hello",
    "heartbeat",
    "message.created",
    "message.updated",
    "thread.updated",
    "outbox.updated",
    "channel.health",
  ]) {
    source.addEventListener(kind, parseAndDispatch);
  }

  source.onerror = () => {
    source.close();
    if (state.sse === source) state.sse = null;
    setSseUi("reconnecting", "Reconnecting…");
    const delay = state.sseRetryMs;
    state.sseRetryMs = Math.min(15_000, Math.round(state.sseRetryMs * 1.8));
    state.sseReconnectTimer = setTimeout(() => {
      connectSse();
    }, delay);
  };
}

function bindEvents() {
  dom.themeToggle.addEventListener("click", toggleTheme);
  dom.refreshBtn.addEventListener("click", () => void loadBootstrap());
  dom.railToggle.addEventListener("click", () => {
    setMobileRailOpen(!dom.rail.classList.contains("is-open"));
  });
  dom.railBackdrop.addEventListener("click", () => setMobileRailOpen(false));
  dom.backToListBtn.addEventListener("click", () => {
    dom.shell.classList.remove("mobile-thread-open");
  });

  dom.navNeedsYou.addEventListener("click", () => {
    state.view = "needs-you";
    state.clientFilter = null;
    setMobileRailOpen(false);
    renderRail();
    renderThreadList();
  });
  dom.navAll.addEventListener("click", () => {
    state.view = "all";
    state.clientFilter = null;
    setMobileRailOpen(false);
    renderRail();
    renderThreadList();
  });
  dom.clearFiltersBtn.addEventListener("click", () => {
    state.channelFilter = null;
    state.clientFilter = null;
    renderRail();
    renderThreadList();
  });

  dom.markReadBtn.addEventListener("click", () => void markActiveRead());
  dom.snoozeBtn.addEventListener("click", () => void toggleSnoozeActive());
  dom.muteBtn.addEventListener("click", () => void toggleMuteActive());
  dom.loadMoreBtn.addEventListener("click", () => void loadOlderMessages());

  dom.replyCancelBtn.addEventListener("click", () => {
    state.replyToMessage = null;
    renderReplyBanner();
  });

  dom.composerForm.addEventListener("submit", (ev) => void handleComposerSubmit(ev));
  dom.composerInput.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
      ev.preventDefault();
      dom.composerForm.requestSubmit();
    }
  });

  dom.gateCancelBtn.addEventListener("click", () => {
    closeGatePanel();
    dom.composerInput.focus();
  });
  dom.gateConfirmForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (!state.pendingPrepared || state.busySending) return;
    const { complete, confirmations } = collectGateConfirmations();
    if (!complete) return;
    void executePreparedSend(
      state.pendingPrepared,
      state.pendingClientRequestId || crypto.randomUUID(),
      confirmations,
    );
  });

  dom.searchInput.addEventListener("input", () => {
    if (state.searchTimer) clearTimeout(state.searchTimer);
    const val = dom.searchInput.value;
    state.searchTimer = setTimeout(() => {
      void runSearch(val);
    }, 180);
  });

  dom.searchInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      closeSearchPopover();
      dom.searchInput.blur();
    } else if (ev.key === "ArrowDown" && state.searchHits.length > 0) {
      ev.preventDefault();
      state.searchSelectedIndex = (state.searchSelectedIndex + 1) % state.searchHits.length;
      renderSearchPopover(dom.searchInput.value.trim());
    } else if (ev.key === "ArrowUp" && state.searchHits.length > 0) {
      ev.preventDefault();
      state.searchSelectedIndex =
        (state.searchSelectedIndex - 1 + state.searchHits.length) % state.searchHits.length;
      renderSearchPopover(dom.searchInput.value.trim());
    } else if (ev.key === "Enter" && state.searchSelectedIndex >= 0) {
      ev.preventDefault();
      const chosen = state.searchHits[state.searchSelectedIndex];
      if (chosen) {
        closeSearchPopover();
        void openThread(chosen.message.threadId, chosen.message.id);
      }
    }
  });

  document.addEventListener("click", (ev) => {
    if (!dom.searchPopover.contains(ev.target) && ev.target !== dom.searchInput) {
      closeSearchPopover();
    }
  });

  document.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      dom.searchInput.focus();
      dom.searchInput.select();
    } else if (ev.key === "Escape" && !dom.gatePanel.classList.contains("hidden")) {
      closeGatePanel();
    }
  });
}

initTheme();
bindEvents();
void loadBootstrap();
connectSse();
