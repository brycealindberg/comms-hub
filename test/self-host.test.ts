import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createHubServer, createMemoryHub, loadConfig, validateConfig } from "@comms-hub/core";

test("only GET /healthz exposes liveness without a bearer token", async t => {
  const hub = createMemoryHub({ config: { auth: { bearerToken: "private" } } });
  const server = createHubServer(hub);
  const { baseUrl } = await server.listen(0);
  t.after(async () => { await server.close(); await hub.stop(); });
  const result = await fetch(baseUrl + "/healthz");
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { ok: true });
  assert.equal((await fetch(baseUrl + "/healthz", { method: "POST" })).status, 401);
  assert.equal((await fetch(baseUrl + "/api/health")).status, 401);
  const spec = await (await fetch(baseUrl + "/api/openapi.json", {
    headers: { authorization: "Bearer private" },
  })).json();
  assert.deepEqual(spec.paths["/healthz"].get.security, []);
  assert.equal(spec.paths["/healthz"].get.responses["401"], undefined);
  for (const route of ["/api/actions/sign", "/api/actions", "/api/actions/batch"]) {
    const op = spec.paths[route].post;
    assert.equal(op.security, undefined);
    assert.ok(op.requestBody.required);
    assert.ok(op.responses["401"]);
    assert.ok(op.responses["200"]);
  }
  assert.equal(spec.components.schemas.ExecuteActionBatchRequest.properties.items.maxItems, 50);
});

test("container config overrides file defaults, keeps local startup on loopback and rejects invalid ports", () => {
  const example = "comms.config.example.json";
  assert.equal(loadConfig(example, {}).server.host, "127.0.0.1");
  const config = loadConfig(example, {
    COMMS_HUB_HOST: "0.0.0.0", COMMS_HUB_DB_PATH: "/data/test.sqlite",
    COMMS_HUB_MEDIA_DIR: "/data/uploads", COMMS_HUB_PORT: "4800",
  });
  assert.deepEqual(config.server, {
    host: "0.0.0.0", port: 4800, dbPath: "/data/test.sqlite", mediaDir: "/data/uploads", insecureTestMode: false,
  });
  assert.throws(() => validateConfig({}, { COMMS_HUB_PORT: "4740bad" }), /server.port/);
});

test("Compose keeps credentials out of probes and serves both built apps with installed workspaces", () => {
  const docker = readFileSync("Dockerfile", "utf8");
  const compose = readFileSync("docker-compose.yml", "utf8");
  assert.match(docker, /COPY package.json package-lock.json[^\n]*\nCOPY packages .+\nRUN npm ci --omit=dev/);
  assert.match(docker, /RUN npm run web:build/);
  for (const dir of ["dist", "dist-contractor"]) assert.ok(docker.includes(`COPY --from=web /app/packages/web/${dir} `));
  for (const value of ["0.0.0.0", "/data/comms-hub.sqlite", "/data/media", "/app/comms.config.json"]) {
    assert.ok(docker.includes(value) && compose.includes(value));
  }
  const health = compose.split("healthcheck:")[1]!.split("  dashboard:")[0]!;
  assert.match(health, /\/healthz/);
  assert.doesNotMatch(health, /token|authorization|bearer/i);
  assert.match(compose, /- hub-data:\/data\n/);
  assert.match(compose, /\nvolumes:\n {2}hub-data:/);
  assert.match(compose, /dashboard:[\s\S]*service_healthy[\s\S]*packages\/dashboard\/src\/main.ts.*packages\/web\/dist.*--spa/);
  assert.match(compose, /COMMS_HUB_URL: http:\/\/hub:/);
  assert.match(compose, /127.0.0.1:4741:4741/);
});

test("CommsKit events import into an offline Hub without duplicating a replay", async t => {
  const { importKitArchive } = await import("@comms-hub/contracts");
  const hub = createMemoryHub();
  t.after(() => hub.stop());
  const line = JSON.stringify({ channel: "slack", chat_id: "room", id: "m", ts: 123, text: "archive", sender: "Jane" });
  for (const event of importKitArchive([line, line], "account")) hub.ingestInboundEvent(event);
  const [thread] = hub.listThreads().threads;
  assert.equal(thread?.externalId, "room");
  assert.equal(hub.getThreadMessages(thread!.id).messages.length, 1);
});
