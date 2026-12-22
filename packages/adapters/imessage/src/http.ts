import type { ImsgChat, ImsgMessage, ImsgRunner, ImsgSendParams, ImsgSendResult, ImsgStatus } from "./runner.ts";

export interface HttpRunnerOptions {
  baseUrl?: string;
  token?: string;
  fetchImpl?: typeof fetch;
}

export class HttpImsgRunner implements ImsgRunner {
  private readonly options: HttpRunnerOptions;

  constructor(options: HttpRunnerOptions) {
    this.options = options;
  }

  private async request<T>(path: string, body?: ImsgSendParams): Promise<T> {
    const { token, baseUrl = "http://127.0.0.1:4745", fetchImpl = fetch } = this.options;
    if (!token) throw new Error("Missing imessage-rs credentials");
    const res = await fetchImpl(baseUrl.replace(/\/+$/, "") + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      redirect: "error", signal: AbortSignal.timeout(15_000),
      body: body && JSON.stringify(body),
    });
    if (!res.ok) throw new Error("imessage-rs HTTP " + res.status);
    try {
      return await res.json() as T;
    } catch {
      throw new Error("Invalid imessage-rs response");
    }
  }

  async status(): Promise<ImsgStatus> {
    const res = await this.request<{ ok?: boolean; status?: string }>("/health");
    return { ok: res.ok ?? ["connected", "ok"].includes(res.status ?? "") };
  }

  async listChats(opts: { limit?: number } = {}) {
    const data = await this.request<ImsgChat[] | { chats: ImsgChat[] }>("/chats?limit=" + (opts.limit ?? 50));
    return Array.isArray(data) ? data : data.chats;
  }

  async getHistory(chatId: string, opts: { limit?: number; since?: string; until?: string } = {}) {
    const query = new URLSearchParams({ limit: String(opts.limit ?? 50), since: String(opts.since ? Date.parse(opts.since) : 0) });
    if (opts.until) query.set("until", String(Date.parse(opts.until)));
    const data = await this.request<ImsgMessage[] | { messages: ImsgMessage[] }>(
      "/chats/" + encodeURIComponent(chatId) + "/messages?" + query);
    return Array.isArray(data) ? data : data.messages;
  }

  async send(params: ImsgSendParams): Promise<ImsgSendResult> {
    const data = await this.request<ImsgSendResult & { ok?: boolean; messageId?: string }>("/send", params);
    if (data.outcome === "sent" || (data.ok === true && !data.outcome)) {
      return { outcome: "sent", externalMessageId: data.externalMessageId ?? data.messageId, ts: data.ts };
    }
    return {
      outcome: data.outcome === "failed_before_send" ? data.outcome : "uncertain",
      error: "imessage-rs did not confirm delivery",
    };
  }
}
