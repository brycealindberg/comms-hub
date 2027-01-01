import { listen, post } from "./receiver.mjs";

export async function logActivity(event, env = process.env, send = fetch) {
  if (!["message.received", "message.sent"].includes(event.type)) return;
  const { channel, threadId, messageId, message, thread } = event.data;
  if (!env.CRM_TOKEN) throw new Error("Missing CRM token");
  const response = await post(env.CRM_WEBHOOK_URL, {
    receiptId: event.id, occurredAt: event.timestamp,
    direction: event.type === "message.sent" ? "outbound" : "inbound",
    channel: channel ?? message?.channel, threadId: threadId ?? thread?.id, messageId: messageId ?? message?.id,
  }, { authorization: "Bearer " + env.CRM_TOKEN, "idempotency-key": event.id }, send);
  await response.body?.cancel();
}

if (import.meta.main) listen(logActivity);
