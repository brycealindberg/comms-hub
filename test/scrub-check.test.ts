import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { scanFileLine, scanLine } from "../scripts/scrub-check.ts";

test("scrub detects literal and regex-escaped private names without listing them in source", () => {
  const names = new Set(["private.test", "hub-test-01"].map(name => hash("sha256", name)));
  for (const value of ["desk@PRIVATE.test", "https://sub.private.test/", "private\\.test", "hub-test-01.lan"]) {
    assert.ok(scanLine(value, names).includes("private host or domain"), value);
  }
  assert.deepEqual(scanLine("otherprivate.test", names), []);
});

test("scrub detects key formats, Slack sign-in links and private key headers", () => {
  const payload = "a".repeat(36);
  for (const prefix of ["sk-", "sk-proj-", "AIza", "ghp_", "xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-"]) {
    assert.ok(scanLine(prefix + payload).includes("API key"), prefix);
  }
  for (const kind of ["", "OPENSSH ", "EC ", "RSA ", "ENCRYPTED "]) {
    assert.ok(scanLine("-----BEGIN " + kind + "PRIVATE KEY-----").includes("private key"));
  }
  for (const prefix of ["https://slack.com/ssb/signin_redirect?token=", "https://team.slack.com/x-", "SLACK_LOGIN_TOKEN="]) {
    assert.ok(scanLine(prefix + payload).includes("Slack login token"), prefix);
  }
  assert.deepEqual(scanLine("https://team.slack.com/archives/C0123ABCD/p1700000000000100"), []);
});

test("scrub distinguishes phone and LID formats from synthetic handles and unrelated IDs", () => {
  const phone = ["1", "202", "867", "0123"];
  const lid = "83".repeat(7);
  for (const value of [
    "+" + phone.join(""), phone.join(""), phone.slice(1).join("-"), "+" + phone.join(" "),
    phone.join("") + "@s.whatsapp.net", "+44 " + "79" + "12".repeat(4),
    "lid-" + lid, lid + "@lid", "@whatsapp_lid-" + lid + ":example", lid,
  ]) {
    assert.ok(scanLine(value).includes("phone or LID"), value);
  }
  for (const value of [
    "1 (202) 555-0101", "+15550100099", "100000000000001@lid", "lid-100000000000002",
    "1734567890000", "11111111-2222-4333-8444-555555555555",
  ]) {
    assert.deepEqual(scanLine(value), [], value);
  }
});

test("scrub CLI checks tracked files only and reports locations without exposing secrets", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "scrub-check-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const cli = join(import.meta.dirname, "../scripts/scrub-check.ts");
  const run = () => spawnSync(process.execPath, [cli], { cwd, encoding: "utf8" });
  execFileSync("git", ["init", "-q"], { cwd });
  const secret = "ghp_" + "Z".repeat(36);
  writeFileSync(join(cwd, "local.env"), secret);
  const tracked = join(cwd, "with spaces.txt");
  writeFileSync(tracked, "ok\n");
  execFileSync("git", ["add", "with spaces.txt"], { cwd });
  assert.equal(run().status, 0);
  writeFileSync(tracked, "ok\n" + secret);
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /with spaces\.txt:2.*API key/);
  assert.ok(!(result.stdout + result.stderr).includes(secret));
});

test("only Go module timestamps are exempt, adjacent contact data is still reported", () => {
  const version = "example.org/test v1.2.3-0." + "20260120" + "134243-0914cc74653e";
  for (const path of ["go.mod", "packages/test/go.sum"]) {
    assert.deepEqual(scanFileLine(path, version), []);
    assert.deepEqual(scanFileLine(path, version + " // " + "83".repeat(7)), ["phone or LID"]);
    assert.deepEqual(scanFileLine(path, version.replace("20260120", "20269920")), ["phone or LID"]);
  }
  assert.deepEqual(scanFileLine("other.txt", version), ["phone or LID"]);
});
