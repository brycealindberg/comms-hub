import { createHmac } from "node:crypto";
import type { Call, CallNotifier } from "../contracts.ts";

export interface WebhookOptions {
  url: string;
  secret: string;
  kind?: "webhook" | "ntfy";
  fetch?: typeof fetch;
}
export class WebhookCallNotifier implements CallNotifier {
  readonly kind: "webhook" | "ntfy";
  private readonly options: WebhookOptions;

  constructor(options: WebhookOptions) {
    if (!options.secret) throw new Error("Webhook secret required");
    this.options = options;
    this.kind = options.kind ?? "webhook";
  }

  private async send(call: Call, event: "incoming" | "ended") {
    const { url, secret, fetch: send = fetch } = this.options;
    const ntfy = this.kind === "ntfy";
    const name = call.contactName ?? call.contact;
    const body = ntfy ? (event === "incoming" ? "Incoming call" : "Call ended") + " · " + name
      : JSON.stringify({ event, callId: call.id, contact: name, state: call.state });
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    const result = await send(url, {
      method: "POST", body, redirect: "error", signal: AbortSignal.timeout(10000),
      headers: {
        "Content-Type": ntfy ? "text/plain; charset=utf-8" : "application/json",
        "X-Call-Signature": "sha256=" + signature,
      },
    });
    if (!result.ok) throw new Error("Call notification failed: " + result.status);
  }

  notifyIncomingCall(call: Call) { return this.send(call, "incoming"); }
  notifyCallEnded(call: Call) { return this.send(call, "ended"); }
}
