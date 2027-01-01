import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";

export function verifySignature(body, signature, secret) {
  if (!secret || typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}

export async function post(url, body, headers, send = fetch) {
  if (new URL(url).protocol !== "https:") throw new Error("HTTPS endpoint required");
  const response = await send(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
    headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error("Downstream HTTP " + response.status);
  return response;
}

export function listen(handle) {
  const secret = process.env.COMMS_WEBHOOK_SECRET;
  if (!secret || !process.env.RECEIPT_DB) throw new Error("Set COMMS_WEBHOOK_SECRET and RECEIPT_DB");
  const db = new DatabaseSync(process.env.RECEIPT_DB);
  db.exec("CREATE TABLE IF NOT EXISTS processed (id TEXT PRIMARY KEY)");
  const busy = new Set();
  createServer(async (req, res) => {
    const finish = code => res.writeHead(code).end();
    if (req.method !== "POST" || req.url !== "/events") return finish(404);
    try {
      const parts = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 2_097_152) return finish(413);
        parts.push(part);
      }
      const raw = Buffer.concat(parts);
      if (!verifySignature(raw, req.headers["x-comms-hub-signature-256"], secret)) return finish(401);
      const event = JSON.parse(raw.toString("utf8"));
      const id = event.id;
      if (!id || typeof id !== "string") return finish(400);
      if (db.prepare("SELECT 1 FROM processed WHERE id = ?").get(id)) return finish(204);
      if (busy.has(id)) return finish(503);
      busy.add(id);
      try {
        await handle(event);
        db.prepare("INSERT INTO processed VALUES (?)").run(id);
        return finish(204);
      } finally {
        busy.delete(id);
      }
    } catch {
      return finish(502);
    }
  }).listen(Number(process.env.PORT ?? 8787), "127.0.0.1");
}
