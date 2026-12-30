const { document, window, location } = globalThis;

const POLL_MS = 15_000;
const CHANNELS = { whatsapp: "WhatsApp", slack: "Slack", upwork: "Upwork", imessage: "iMessage" };
const DRAFT_STATES = {
  waiting: "Waiting for approval", approved: "Approved", sent: "Sent", not_approved: "Not approved",
};

const $ = (id) => document.getElementById(id);
const time = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const clock = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

let threads = [];
let drafts = [];
let messages = [];
let hasEarlier = false;
let openId = "";
let savedDraftId = "";
/** Text not saved yet, per conversation. The request id stays with it, so a retry saves it only once. */
const unsaved = new Map();
const rendered = new Map();

/** Adds strings as text nodes, so message text can never become HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value !== null && value !== undefined) node.setAttribute(name, value);
  }
  node.append(...children.filter((child) => child !== null && child !== undefined));
  return node;
}

/** Redraws a list only when its data changed, so polling does not disturb focus or screen readers. */
function draw(target, data, build) {
  const key = JSON.stringify(data);
  if (rendered.get(target) === key) return false;
  rendered.set(target, key);
  target.replaceChildren(...data.map(build));
  return true;
}

async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(path, { redirect: "manual", ...options });
  } catch {
    throw new Error("The connection failed. Check your internet and try again.");
  }
  if (res.type === "opaqueredirect" || res.status === 401) {
    throw new Error("Your sign-in has ended. Copy any unsaved text, then reload this page.");
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message ?? "Something went wrong. Try again.");
  return body;
}

function showProblem(error) {
  $("problem").textContent = error?.message ?? "";
  $("problem").hidden = !error;
}

function when(ms, format = time) {
  return el("time", { datetime: new Date(ms).toISOString(), class: "muted" }, format.format(ms));
}

const isToday = (ms) => new Date(ms).toDateString() === new Date().toDateString();

function threadRow(thread) {
  const waiting = drafts.filter((draft) => draft.threadId === thread.id && draft.state === "waiting").length;
  return el("li", {},
    el("a", { href: `#${thread.id}`, "aria-current": thread.id === openId ? "page" : null },
      el("span", { class: "title" }, thread.title),
      thread.lastMessageAt === null ? null : when(thread.lastMessageAt, isToday(thread.lastMessageAt) ? clock : day),
      el("span", { class: "preview muted" }, thread.preview ?? "No messages to show"),
      waiting ? el("span", { class: "badge" }, `${waiting} waiting`) : null));
}

function attachment(file) {
  const url = `/api/attachments/${file.id}`;
  const name = file.name || (file.isImage ? "Image" : "File");
  return el("div", {},
    file.isImage ? el("img", { src: url, alt: name, loading: "lazy" }) : null,
    el("div", {}, el("a", { class: "file", href: url, download: "" }, `Download ${name}`)),
    file.transcript ? el("p", { class: "text" }, `Transcript: ${file.transcript}`) : null);
}

function messageRow(message) {
  const { quote } = message;
  return el("li", { class: message.fromOwner ? "message owner" : "message" },
    el("div", { class: "meta" }, el("strong", {}, message.sender), when(message.sentAt)),
    quote ? el("p", { class: "quote muted" },
      quote.text === null ? "Replying to an earlier message" : `${quote.sender}: ${quote.text || "File"}`) : null,
    message.deleted ? el("p", { class: "muted" }, "This message was deleted.") : null,
    message.text ? el("p", { class: "text", dir: "auto" }, message.text) : null,
    ...message.attachments.map(attachment),
    message.reactions.length
      ? el("p", { class: "muted" }, message.reactions.map((r) => (r.count > 1 ? `${r.emoji} ${r.count}` : r.emoji)).join("  "))
      : null);
}

function draftRow(draft) {
  return el("li", { class: "draft" },
    el("div", { class: "meta" },
      el("span", { class: `badge ${draft.state}` }, DRAFT_STATES[draft.state]),
      el("span", { class: "muted" }, "Written ", when(draft.createdAt))),
    el("p", { class: "text", dir: "auto" }, draft.text),
    draft.changed ? el("p", { class: "muted" }, "This is your draft. The approved reply has other wording.") : null,
    draft.reason ? el("p", {}, `Reason: ${draft.reason}`) : null);
}

function render() {
  const thread = threads.find(({ id }) => id === openId);
  // The rows also show the open conversation and the drafts, so both are part of what decides a redraw.
  const waiting = drafts.filter((draft) => draft.state === "waiting").map((draft) => draft.threadId);
  const focused = document.activeElement?.getAttribute("href");
  if (draw($("threads"), threads.map((t) => ({ ...t, open: t.id === openId, waiting: waiting.filter((id) => id === t.id).length })), threadRow) &&
      focused && focused !== "#") {
    $("threads").querySelector(`[href="${focused}"]`)?.focus();
  }
  $("threads-empty").hidden = threads.length > 0;
  document.body.classList.toggle("reading", Boolean(thread));
  $("thread").hidden = !thread;
  $("placeholder").hidden = Boolean(thread) || !threads.length;
  if (!thread) return;

  $("title").textContent = thread.title;
  $("channel").textContent = CHANNELS[thread.channel] ?? thread.channel;
  $("earlier").hidden = !hasEarlier;
  $("messages-empty").hidden = messages.length > 0;
  draw($("messages"), messages, messageRow);
  const own = drafts.filter((draft) => draft.threadId === openId).reverse();
  draw($("drafts"), own, draftRow);
  $("drafts-section").hidden = !own.length;
  if (savedDraftId && !own.some((draft) => draft.id === savedDraftId && draft.state === "waiting")) {
    savedDraftId = "";
    $("status").textContent = "";
  }
}

function scrollToEnd() {
  $("scroll").scrollTop = $("scroll").scrollHeight;
}

/** Puts the newest page after the messages that were already loaded before it. */
async function loadLatest(id) {
  const page = await api(`/api/threads/${id}/messages`);
  if (id !== openId) return;
  const first = page.messages[0];
  const at = first ? messages.findIndex((message) => message.id === first.id) : -1;
  hasEarlier = at > 0 ? hasEarlier : page.more;
  messages = [...messages.slice(0, Math.max(at, 0)), ...page.messages];
}

async function refresh() {
  try {
    [{ threads }, { drafts }] = await Promise.all([api("/api/threads"), api("/api/drafts")]);
    const box = $("scroll");
    const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    if (threads.some(({ id }) => id === openId)) await loadLatest(openId);
    showProblem(null);
    render();
    if (atEnd) scrollToEnd();
  } catch (error) {
    showProblem(error);
  }
}

async function open() {
  if (openId) keepUnsaved();
  openId = location.hash.slice(1);
  messages = [];
  hasEarlier = false;
  savedDraftId = "";
  $("status").textContent = "";
  $("text").value = unsaved.get(openId)?.text ?? "";
  render();
  (openId ? $("title") : $("list-title")).focus();
  await refresh();
  scrollToEnd();
}

function keepUnsaved() {
  const text = $("text").value;
  if (unsaved.get(openId)?.text !== text) unsaved.set(openId, { text, requestId: crypto.randomUUID() });
  return unsaved.get(openId);
}

$("earlier").addEventListener("click", async () => {
  const id = openId;
  const before = messages[0]?.id;
  if (!before) return;
  $("earlier").disabled = true;
  try {
    const page = await api(`/api/threads/${id}/messages?before=${encodeURIComponent(before)}`);
    if (id !== openId) return;
    const box = $("scroll");
    const fromEnd = box.scrollHeight - box.scrollTop;
    messages = [...page.messages, ...messages];
    hasEarlier = page.more;
    render();
    box.scrollTop = box.scrollHeight - fromEnd;
    if (!hasEarlier) box.focus({ preventScroll: true });
  } catch (error) {
    showProblem(error);
  } finally {
    $("earlier").disabled = false;
  }
});

$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const id = openId;
  const { text, requestId } = keepUnsaved();
  if (!text.trim()) return;
  $("save").disabled = true;
  $("status").textContent = "Saving…";
  try {
    const { draft } = await api(`/api/threads/${id}/drafts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, clientRequestId: requestId }),
    });
    // Someone who went on typing and opened another chat meanwhile has newer text here.
    if (unsaved.get(id)?.requestId === requestId) unsaved.delete(id);
    if (id === openId) {
      if ($("text").value === text) $("text").value = "";
      $("status").textContent = "Saved. It is waiting for approval and has not been sent.";
    }
    await refresh();
    if (id === openId) savedDraftId = draft.id;
    scrollToEnd();
  } catch (error) {
    if (id === openId) $("status").textContent = `Not saved. ${error.message}`;
  } finally {
    $("save").disabled = false;
  }
});

window.addEventListener("hashchange", open);
window.addEventListener("beforeunload", (event) => {
  const isElsewhere = [...unsaved].some(([id, { text }]) => id !== openId && text.trim());
  if (isElsewhere || $("text").value.trim()) event.preventDefault();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
});
setInterval(() => {
  if (!document.hidden) refresh();
}, POLL_MS);

api("/api/me").then(({ name }) => {
  $("person").textContent = `Signed in as ${name}`;
}, showProblem);
open();
