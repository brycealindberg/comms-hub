import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { DraftRewriter, lintDraft, loadProfiles } from "../src/index.ts";

test("profile limits, per-bubble exemptions, facts, prose dashes and numeric ranges", () => {
  const profile = { ...loadProfiles()[0]!, maxBubbles: 1, maxWords: 4, maxChars: 20, factLockTerms: ["UTC"] };
  assert.deepEqual(lintDraft("9-5, 8 am - 9 am, 9–12 UTC", { ...profile, maxWords: 10, maxChars: 50 }), []);
  const findings = lintDraft("Paste this into Claude: —\n\nDelve into this — really??\n\nA,B,C,D,E – can we begin?", profile);
  assert.deepEqual(new Set(findings.map(f => f.code)), new Set([
    "bubbles", "characters", "words", "banned_phrase", "em_dash", "en_dash", "commas", "questions", "fact_lock",
  ]));
  assert.equal(findings.find(f => f.code === "questions")?.severity, "note");
  assert.equal(findings.find(f => f.code === "em_dash")?.bubbleIndex, 1);
  assert.deepEqual(lintDraft("—", loadProfiles().find(p => p.id === "off")!), []);
});

test("missing directory keeps OSS presets and invalid profiles fail validation", t => {
  const dir = mkdtempSync(join(tmpdir(), "style-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(loadProfiles(join(dir, "missing")).map(p => p.id), ["concise-chat", "clean-email", "off"]);
  writeFileSync(join(dir, "invalid.json"), JSON.stringify({ id: "custom", name: "Custom", maxWords: -1 }));
  assert.throws(() => loadProfiles(dir), /limit/);
});

test("disabled rewrite still lints and preserves the exact draft", async () => {
  const result = await new DraftRewriter().rewrite(" Hi — ", loadProfiles()[0]!, []);
  assert.equal(result.rewrittenText, " Hi — ");
  assert.equal(result.usedLlm, false);
  assert.equal(result.ok, false);
});

for (const provider of ["anthropic", "openrouter", "openai-compatible"] as const) {
  test(`${provider} uses private samples and thread context, then lints the returned draft`, async t => {
    const dir = mkdtempSync(join(tmpdir(), "style-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "samples.jsonl"), JSON.stringify({ text: "Short sample" }));
    writeFileSync(join(dir, "custom.json"), JSON.stringify({
      id: "custom", name: "Custom", corpusPath: "samples.jsonl", channels: [], factLockTerms: ["Monday"],
    }));
    const profile = loadProfiles(dir).find(p => p.id === "custom")!;
    const rewriter = new DraftRewriter({ provider, apiKeyEnv: "KEY" }, { KEY: "fixture" }, async (url, init) => {
      const body = JSON.parse(String(init?.body));
      const data = JSON.parse(body.messages.at(-1).content);
      assert.deepEqual(data.samples, ["Short sample"]);
      assert.deepEqual(data.context, ["When?"]);
      assert.equal(data.instruction, "Shorter");
      assert.equal(data.rules.corpusPath, undefined);
      if (provider === "anthropic") {
        assert.equal(new Headers(init?.headers).get("x-api-key"), "fixture");
        assert.equal(url, "https://api.anthropic.com/v1/messages");
        return Response.json({ content: [{ text: "Tuesday" }] });
      }
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture");
      assert.equal(url, provider === "openrouter" ? "https://openrouter.ai/api/v1/chat/completions" : "https://api.openai.com/v1/chat/completions");
      return Response.json({ choices: [{ message: { content: "Tuesday" } }] });
    });
    const result = await rewriter.rewrite("On Monday", profile, ["When?"], "Shorter");
    assert.equal(result.usedLlm, true);
    assert.equal(result.ok, false);
    assert.equal(result.styleFindings[0]?.code, "fact_lock");
  });
}
