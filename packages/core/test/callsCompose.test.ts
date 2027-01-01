import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { validateConfig } from "../src/config.ts";

const directory = new URL("../../../deploy/calls/", import.meta.url);

test("direct Compose upgrades keep confirmation while fresh installs opt out", () => {
  const fresh = parseEnv(readFileSync(new URL(".env.example", directory), "utf8"));
  const legacy: NodeJS.ProcessEnv = { ...fresh, COMMS_CALLS_CONSENT: "announcement" };
  delete legacy.COMMS_CALLS_REQUIRE_CONFIRMATION;
  for (const [env, mode, confirmation] of [
    [legacy, "announcement", true],
    [fresh, "beep", false],
    [{ ...legacy, COMMS_CALLS_CONSENT: "off" }, "off", false],
    [{ ...fresh, COMMS_CALLS_REQUIRE_CONFIRMATION: "true" }, "beep", true],
  ] as const) {
    const rendered = execFileSync("docker", ["compose", "--env-file", "/dev/null", "-f",
      "docker-compose.calls.yml", "--profile", "calls", "config", "--format", "json"], {
      cwd: directory, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    });
    const environment = JSON.parse(rendered).services["comms-hub"].environment;
    const generated = execFileSync(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      fs.writeFileSync = (_path, content) => process.stdout.write(content);
      syncBuiltinESMExports();
      await import("./server.ts");
    `], {
      cwd: directory, encoding: "utf8",
      env: { ...environment, COMMS_HUB_CONFIG: fileURLToPath(new URL("hub.json", directory)),
        COMMS_HUB_TOKEN: "test", LIVEKIT_API_KEY: "test", LIVEKIT_API_SECRET: "test", RECORDER_API_KEY: "test" },
    });
    const { calls } = JSON.parse(generated);
    assert.equal(calls.requireNoticeConfirmation, "COMMS_CALLS_REQUIRE_CONFIRMATION" in env ? confirmation : undefined);
    const resolved = validateConfig({ calls }, {}).calls!;
    assert.equal(resolved.autoRecordDefault, true);
    assert.deepEqual(resolved.consentPolicy, { mode });
    assert.equal(resolved.requireNoticeConfirmation, confirmation);
  }
});
