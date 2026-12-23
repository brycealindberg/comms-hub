import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createMemoryHub, validateConfig } from "../src/index.ts";

test("only the configured private webhook URL is reachable", async t => {
  const calls: string[] = [];
  const target = createServer((req, res) => {
    calls.push(req.url!);
    req.resume();
    res.writeHead(204).end();
  });
  await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
  t.after(() => target.close());
  const base = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
  const url = base + "/inbound";
  const hub = createMemoryHub({ config: { webhooks: { allowedPrivateUrls: [url] } } });
  t.after(() => hub.stop());
  const { webhook } = hub.webhooks.create({ url, enabled: false });
  for (const other of [base + "/other", url + "?extra=1", url + "/", "http://127.0.0.1/inbound",
    url.replace("127.0.0.1", "localhost"), url.replace("http:", "https:"), "http://10.1.1.1/inbound"]) {
    assert.throws(() => hub.webhooks.create({ url: other }), { code: "private_webhook_url" });
    assert.throws(() => hub.webhooks.update(webhook.id, { url: other }), { code: "private_webhook_url" });
  }
  assert.equal((await hub.webhooks.test(webhook.id)).delivery.statusCode, 204);
  assert.deepEqual(calls, ["/inbound"]);
});

test("private destinations require explicit IP URLs and no credentials", () => {
  for (const url of ["*", "https://example.com/", "http://localhost", "http://user@10.0.0.1/", "http://[::1]/#part", "file:///tmp"]) {
    assert.throws(() => validateConfig({ webhooks: { allowedPrivateUrls: [url] } }, {}), /allowedPrivateUrls/);
  }
  assert.deepEqual(validateConfig({ webhooks: { allowedPrivateUrls: ["https://[::1]:443"] } }, {})
    .webhooks.allowedPrivateUrls, ["https://[::1]/"]);
});
