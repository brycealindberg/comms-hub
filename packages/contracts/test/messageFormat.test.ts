import assert from "node:assert/strict";
import test from "node:test";
import {
  blocksToPlainText,
  blocksToPreview,
  decodeCommonHtmlEntities,
  formatCompactUrlLabel,
  formatMessage,
  formatMessagePlainText,
  formatMessagePreview,
  isEmojiOnlyText,
  sanitizeLinkHref,
  stripInvisiblePreheaderNoise,
  trimUrlTrailingPunctuation,
  type BlockNode,
  type FormattedMessage,
  type InlineNode,
  type LinkInline,
} from "../src/index.ts";

const LONG_SLUG = "tracking-segment-".repeat(24);
const TRACKING_URL = `https://click-notification.example.com/f/a/${LONG_SLUG}/view?utm_source=acme&utm_medium=email`;

function walkInline(nodes: readonly InlineNode[], visit: (n: InlineNode) => void): void {
  for (const n of nodes) {
    visit(n);
    if (n.kind === "bold" || n.kind === "italic" || n.kind === "strike") walkInline(n.children, visit);
  }
}

function walkBlocks(blocks: readonly BlockNode[], visit: (n: InlineNode) => void): void {
  for (const b of blocks) {
    if (b.kind === "paragraph" || b.kind === "heading") walkInline(b.children, visit);
    else if (b.kind === "blockquote") walkBlocks(b.children, visit);
    else if (b.kind === "list") for (const item of b.items) walkInline(item, visit);
  }
}

function links(blocks: readonly BlockNode[]): LinkInline[] {
  const out: LinkInline[] = [];
  walkBlocks(blocks, (n) => {
    if (n.kind === "link") out.push(n);
  });
  return out;
}

function inlineOf(msg: FormattedMessage): readonly InlineNode[] {
  const first = msg.blocks[0];
  assert.ok(first && first.kind === "paragraph", `expected paragraph, got ${JSON.stringify(first)}`);
  return first.children;
}

function fmt(text: string, channel: string, extra: Partial<Parameters<typeof formatMessage>[0]> = {}): FormattedMessage {
  return formatMessage({ text, channel, ...extra });
}

function timeIt(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

test("stripInvisiblePreheaderNoise removes spacer runs and keeps real text and ZWJ emoji", () => {
  const preheader = `Your Acme Bank statement is ready ${"\u034f \u00ad ".repeat(40)}\nBody line`;
  assert.equal(stripInvisiblePreheaderNoise(preheader), "Your Acme Bank statement is ready\nBody line");
  assert.equal(stripInvisiblePreheaderNoise("Ac\u00adme Ba\u200bnk"), "Acme Bank");
  assert.equal(stripInvisiblePreheaderNoise("Hi &#847; &zwnj; &shy; there"), "Hi there");
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
  const rainbowFlag = "\u{1F3F3}\uFE0F\u200D\u{1F308}";
  assert.equal(stripInvisiblePreheaderNoise(`Family ${family} and ${rainbowFlag}`), `Family ${family} and ${rainbowFlag}`);
  assert.equal(stripInvisiblePreheaderNoise("    indented code"), "    indented code");
  assert.equal(stripInvisiblePreheaderNoise("trailing   \nnext"), "trailing\nnext");
  assert.equal(stripInvisiblePreheaderNoise("\ufeffBOM start"), "BOM start");
});

test("decodeCommonHtmlEntities decodes once and leaves unknown or invalid entities", () => {
  assert.equal(decodeCommonHtmlEntities("Tom &amp; Jerry &lt;3 &quot;hi&quot; &#39;x&apos;"), "Tom & Jerry <3 \"hi\" 'x'");
  assert.equal(decodeCommonHtmlEntities("&amp;lt;b&amp;gt;"), "&lt;b&gt;");
  assert.equal(decodeCommonHtmlEntities("a&nbsp;b &mdash; c &ndash; d&hellip;"), "a b \u2014 c \u2013 d\u2026");
  assert.equal(decodeCommonHtmlEntities("&lsquo;&rsquo;&ldquo;&rdquo;&copy;&reg;&trade;&bull;"), "\u2018\u2019\u201c\u201d\u00a9\u00ae\u2122\u2022");
  assert.equal(decodeCommonHtmlEntities("&#x1F44D; &#128077;"), "\u{1F44D} \u{1F44D}");
  assert.equal(decodeCommonHtmlEntities("&#0; &#xD800; &#99999999; &bogus; AT&T"), "&#0; &#xD800; &#99999999; &bogus; AT&T");
});

test("formatCompactUrlLabel keeps the exact host and shortens long paths", () => {
  assert.equal(formatCompactUrlLabel(TRACKING_URL), "click-notification.example.com/\u2026");
  assert.equal(formatCompactUrlLabel("https://example.com/"), "example.com");
  assert.equal(formatCompactUrlLabel("https://example.com/docs/a?b=1"), "example.com/docs/a?b=1");
  assert.equal(
    formatCompactUrlLabel("https://docs.example.com/guide?utm_source=newsletter&utm_medium=email&utm_campaign=winter"),
    "docs.example.com/guide/\u2026",
  );
  assert.equal(formatCompactUrlLabel("https://trusted.example.com@evil.example.net/login"), "evil.example.net/login");
  assert.equal(formatCompactUrlLabel("mailto:alice@example.com?subject=Hi"), "alice@example.com");
});

test("sanitizeLinkHref only allows http, https and mailto", () => {
  assert.equal(sanitizeLinkHref("https://example.com/a"), "https://example.com/a");
  assert.equal(sanitizeLinkHref("HTTPS://Example.com/A"), "https://Example.com/A");
  assert.equal(sanitizeLinkHref("www.example.com/path"), "https://www.example.com/path");
  assert.equal(sanitizeLinkHref("alice@example.com"), "mailto:alice@example.com");
  assert.equal(sanitizeLinkHref("mailto:alice@example.com"), "mailto:alice@example.com");
  for (const bad of ["javascript:alert(1)", "JavaScript:alert(1)", "data:text/html;base64,AAAA", "file:///etc/passwd", "vbscript:x", "https://", "https://exa mple.com", "www.", "ftp://example.com"]) {
    assert.equal(sanitizeLinkHref(bad), null, bad);
  }
});

test("trimUrlTrailingPunctuation trims punctuation and unmatched brackets only", () => {
  assert.equal(trimUrlTrailingPunctuation("https://example.com/a."), "https://example.com/a");
  assert.equal(trimUrlTrailingPunctuation("https://example.com/a?!\"'"), "https://example.com/a");
  assert.equal(trimUrlTrailingPunctuation("https://example.com/a)"), "https://example.com/a");
  assert.equal(trimUrlTrailingPunctuation("https://en.example.org/wiki/Thing_(disambiguation)"), "https://en.example.org/wiki/Thing_(disambiguation)");
  assert.equal(trimUrlTrailingPunctuation("https://en.example.org/wiki/Thing_(x))."), "https://en.example.org/wiki/Thing_(x)");
  assert.equal(trimUrlTrailingPunctuation("https://example.com/a]"), "https://example.com/a");
  assert.equal(trimUrlTrailingPunctuation("https://example.com/a[1]"), "https://example.com/a[1]");
});

test("isEmojiOnlyText detects 1-3 standalone emoji", () => {
  assert.equal(isEmojiOnlyText("\u{1F44D}"), true);
  assert.equal(isEmojiOnlyText(" \u{1F389} \u{1F680} "), true);
  assert.equal(isEmojiOnlyText("\u2764\uFE0F"), true);
  assert.equal(isEmojiOnlyText("\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"), true);
  assert.equal(isEmojiOnlyText("\u{1F44D}\u{1F3FD}"), true);
  assert.equal(isEmojiOnlyText("\u{1F1FA}\u{1F1F8}\u{1F1EC}\u{1F1E7}"), true);
  assert.equal(isEmojiOnlyText("1\uFE0F\u20E3"), true);
  assert.equal(isEmojiOnlyText("\u{1F44D}\u{1F44D}\u{1F44D}\u{1F44D}"), false);
  assert.equal(isEmojiOnlyText("ok \u{1F44D}"), false);
  assert.equal(isEmojiOnlyText("1"), false);
  assert.equal(isEmojiOnlyText("\u00a9"), false);
  assert.equal(isEmojiOnlyText(""), false);
});

test("email: preheader noise, CRLF and entities are cleaned", () => {
  const msg = fmt(`Your statement is ready ${"\u034f \u00ad ".repeat(30)}\r\n\r\nHi Alice,\r\nAcme Bank &amp; Trust sent you &quot;news&quot;.`, "gmail");
  assert.equal(msg.layout, "email");
  assert.equal(msg.emojiOnly, false);
  assert.equal(msg.plainText, "Your statement is ready\n\nHi Alice,\nAcme Bank & Trust sent you \"news\".");
  assert.equal(msg.previewText, "Your statement is ready Hi Alice, Acme Bank & Trust sent you \"news\".");
  assert.ok(!/[\u034f\u00ad\r]/.test(msg.plainText));
});

test("email: markdown links with hard-wrapped URLs are rejoined, compacted and deduped", () => {
  const wrapped = `${TRACKING_URL.slice(0, 70)}\n${TRACKING_URL.slice(70, 150)}\n  ${TRACKING_URL.slice(150)}`;
  const text = `Get started today.\n\n[Download the App](${wrapped})\n[Download the App.](${TRACKING_URL})\n\nThanks,\nAcme`;
  const msg = fmt(text, "gmail");
  const found = links(msg.blocks);
  assert.equal(found.length, 1);
  assert.equal(found[0]?.href, TRACKING_URL);
  assert.equal(found[0]?.label, "Download the App");
  assert.equal(found[0]?.displayHost, "click-notification.example.com");
  assert.equal(msg.plainText, "Get started today.\n\nDownload the App\n\nThanks,\nAcme");
  assert.ok(!msg.plainText.includes("https://"));
});

test("email: labels wrapped across lines are rejoined", () => {
  const msg = fmt("See [the full\nstatement](https://bank.example.com/s/1) now.", "gmail");
  const [link] = links(msg.blocks);
  assert.equal(link?.label, "the full statement");
  assert.equal(link?.href, "https://bank.example.com/s/1");
});

test("email: angle, bracket, bare URLs and addresses become safe links", () => {
  const text = [
    `Open the app <${TRACKING_URL}>`,
    "Docs [https://docs.example.com/start] and www.example.com/help.",
    "Write to support@example.com or <mailto:help@example.com>.",
    "Never javascript:alert(1) or [click](javascript:alert(1)).",
  ].join("\n");
  const msg = fmt(text, "gmail");
  const hrefs = links(msg.blocks).map((l) => l.href);
  assert.deepEqual(hrefs, [
    TRACKING_URL,
    "https://docs.example.com/start",
    "https://www.example.com/help",
    "mailto:support@example.com",
    "mailto:help@example.com",
  ]);
  const tracking = links(msg.blocks)[0];
  assert.equal(tracking?.label, "click-notification.example.com/\u2026");
  assert.equal(tracking?.truncatedUrl, true);
  assert.ok(msg.plainText.includes("[click](javascript:alert(1))"), "unsafe link is kept as literal text");
  assert.ok(msg.plainText.includes("javascript:alert(1)"));
});

test("email: 'On ... wrote:' history is split into quoted without losing text", () => {
  const text = [
    "Thanks Alice, Friday works.",
    "",
    "Bob",
    "",
    "On Mon, Jan 5, 2026 at 9:00 AM Alice Example <alice@example.com> wrote:",
    "> Can we meet Friday?",
    "> Agenda: [Plan](https://example.com/plan)",
    ">",
    ">> On Sun, Jan 4, 2026 Bob wrote:",
    ">> Earlier note",
  ].join("\n");
  const msg = fmt(text, "gmail");
  assert.equal(msg.plainText.startsWith("Thanks Alice, Friday works.\n\nBob\n\nOn Mon"), true);
  assert.ok(msg.quoted);
  assert.equal(msg.quoted.attribution, "On Mon, Jan 5, 2026 at 9:00 AM Alice Example <alice@example.com> wrote:");
  assert.equal(msg.quoted.rawText, text.split("\n").slice(4).join("\n"));
  assert.equal(blocksToPlainText(msg.blocks), "Thanks Alice, Friday works.\n\nBob");
  assert.equal(msg.previewText, "Thanks Alice, Friday works. Bob");
  const quotedText = blocksToPlainText(msg.quoted.blocks);
  assert.ok(quotedText.includes("Can we meet Friday?"));
  assert.ok(quotedText.includes("Earlier note"));
  assert.equal(links(msg.quoted.blocks)[0]?.href, "https://example.com/plan");
  assert.equal(msg.quoted.blocks.some((b) => b.kind === "blockquote"), true);
});

test("email: attribution wrapped over two lines", () => {
  const msg = fmt("Sounds good.\n\nOn Tue, Feb 3, 2026 at 10:15 AM Alice Example <\nalice@example.com> wrote:\n> Ping", "gmail");
  assert.equal(msg.quoted?.attribution, "On Tue, Feb 3, 2026 at 10:15 AM Alice Example < alice@example.com> wrote:");
  assert.equal(blocksToPlainText(msg.quoted?.blocks ?? []), "Ping");
});

test("email: Outlook separators and header blocks split history", () => {
  const original = fmt("Approved.\n\n-----Original Message-----\nFrom: Alice <alice@example.com>\nSent: Monday\nTo: Bob\nSubject: Budget\n\nPlease approve.", "gmail");
  assert.equal(blocksToPlainText(original.blocks), "Approved.");
  assert.equal(original.quoted?.attribution, "From: Alice <alice@example.com>");
  assert.ok(original.quoted?.rawText.startsWith("-----Original Message-----"));
  assert.ok(blocksToPlainText(original.quoted?.blocks ?? []).includes("Please approve."));

  const underscores = fmt(`Done.\n\n${"_".repeat(32)}\nFrom: Acme Bank <alerts@example.com>\nSent: Tuesday\nSubject: Alert\n\nBody`, "outlook");
  assert.equal(blocksToPlainText(underscores.blocks), "Done.");
  assert.equal(underscores.quoted?.attribution, "From: Acme Bank <alerts@example.com>");

  const headerOnly = fmt("See below.\n\nFrom: Alice <alice@example.com>\nDate: Monday\nSubject: Hi\n\nOld text", "gmail");
  assert.equal(blocksToPlainText(headerOnly.blocks), "See below.");
  assert.ok(headerOnly.quoted?.rawText.includes("Old text"));
});

test("email: a forward under a note collapses into quoted with nothing lost", () => {
  const msg = fmt("FYI\n\n---------- Forwarded message ---------\nFrom: Alice <alice@example.com>\nDate: Mon\nSubject: Report\nTo: Bob\n\nReport body", "gmail");
  assert.equal(blocksToPlainText(msg.blocks), "FYI");
  assert.equal(msg.quoted?.attribution, "Forwarded message");
  assert.ok(blocksToPlainText(msg.quoted?.blocks ?? []).startsWith("From: Alice <alice@example.com>"));
  assert.ok(msg.plainText.includes("Report body"));
});

test("email: trailing > block is quoted, inline > quotes stay in the body", () => {
  const msg = fmt("Re your point:\n> inline quote\nI agree.\n\n> trailing one\n> trailing two", "gmail");
  assert.equal(msg.blocks.some((b) => b.kind === "blockquote"), true);
  assert.equal(blocksToPlainText(msg.blocks), "Re your point:\n\n> inline quote\n\nI agree.");
  assert.equal(blocksToPlainText(msg.quoted?.blocks ?? []), "trailing one\ntrailing two");
  assert.equal(msg.quoted?.rawText, "> trailing one\n> trailing two");
});

test("email: a message that is only a quote is not split away", () => {
  const msg = fmt("> only quoted text\n> more", "gmail");
  assert.equal(msg.quoted, null);
  assert.equal(msg.blocks[0]?.kind, "blockquote");
});

test("email: lists, dividers and fenced code", () => {
  const msg = fmt("Steps:\n\n1. Open app\n2. Tap Pay\n\n- fast\n- safe\n\n---\n\n```js\nconst a = 1;\n```\n\n3. Not a list start", "gmail");
  const kinds = msg.blocks.map((b) => b.kind);
  assert.deepEqual(kinds, ["paragraph", "list", "list", "divider", "code_block", "paragraph"]);
  const ordered = msg.blocks[1];
  assert.ok(ordered?.kind === "list" && ordered.ordered && ordered.items.length === 2);
  const code = msg.blocks[4];
  assert.ok(code?.kind === "code_block");
  assert.equal(code.code, "const a = 1;");
  assert.equal(code.language, "js");
  assert.ok(msg.plainText.includes("3. Not a list start"));
});

test("email: 30KB body with 400+ char URLs stays fast and lossless", () => {
  const para = `Acme Bank update for Alice. [View statement](${TRACKING_URL}) and visit ${TRACKING_URL} today.\n`;
  let text = "";
  while (text.length < 32_000) text += para + (text.length % 3 === 0 ? "\n" : "");
  const ms = timeIt(() => fmt(text, "gmail"));
  const msg = fmt(text, "gmail");
  assert.ok(ms < 500, `took ${ms}ms`);
  assert.ok(links(msg.blocks).every((l) => l.href === TRACKING_URL));
  assert.ok(msg.previewText.length <= 180);
});

test("slack: angle tokens become links, mentions and broadcast mentions", () => {
  const text = "Hi <@U01ALICE|alice> and <@U02BOB>, see <https://example.com/a?x=1&amp;y=2|the doc> in <#C01GEN|general> <!here> <!subteam^S01ENG|@eng> <https://example.com/b> <mailto:help@example.com|Help> <!date^1700000000^{date}|Nov 14>";
  const msg = fmt(text, "slack", { mentionNames: { U02BOB: "Bob" } });
  assert.equal(msg.layout, "chat");
  const nodes = inlineOf(msg);
  const mentions = nodes.filter((n) => n.kind === "mention");
  assert.deepEqual(
    mentions.map((m) => (m.kind === "mention" ? [m.label, m.mentionKind, m.raw] : [])),
    [
      ["@alice", "user", "<@U01ALICE|alice>"],
      ["@Bob", "user", "<@U02BOB>"],
      ["#general", "channel", "<#C01GEN|general>"],
      ["@here", "broadcast", "<!here>"],
      ["@eng", "broadcast", "<!subteam^S01ENG|@eng>"],
    ],
  );
  const l = links(msg.blocks);
  assert.deepEqual(l.map((x) => [x.href, x.label]), [
    ["https://example.com/a?x=1&y=2", "the doc"],
    ["https://example.com/b", "https://example.com/b"],
    ["mailto:help@example.com", "Help"],
  ]);
  assert.ok(msg.plainText.endsWith("Nov 14"));
});

test("slack: mention fallback uses extra.mentionNames, then the raw id", () => {
  const viaExtra = fmt("<@U01ALICE> <#C9>", "slack", { extra: { mentionNames: { U01ALICE: "Alice" } } });
  assert.equal(viaExtra.plainText, "@Alice #C9");
  const raw = fmt("<@U01ALICE>", "slack");
  assert.equal(raw.plainText, "@U01ALICE");
});

test("slack: text is unescaped after tokens and emphasis is word-bounded", () => {
  const msg = fmt("*Deploy* &amp; _verify_ ~old~ `a &lt; b` snake_case_var 2 * 3 * 4 <https://example.com/a_b_c|link_here>", "slack");
  const nodes = inlineOf(msg);
  assert.deepEqual(nodes.slice(0, 6), [
    { kind: "bold", children: [{ kind: "text", text: "Deploy" }] },
    { kind: "text", text: " & " },
    { kind: "italic", children: [{ kind: "text", text: "verify" }] },
    { kind: "text", text: " " },
    { kind: "strike", children: [{ kind: "text", text: "old" }] },
    { kind: "text", text: " " },
  ]);
  assert.deepEqual(nodes[6], { kind: "code", text: "a < b" });
  assert.deepEqual(nodes[7], { kind: "text", text: " snake_case_var 2 * 3 * 4 " });
  assert.equal(msg.plainText, "Deploy & verify old a < b snake_case_var 2 * 3 * 4 link_here");
});

test("slack: emoji shortcodes map to unicode, unknown ones stay literal", () => {
  const msg = fmt(":thumbsup: :white_check_mark: :custom_party_parrot: :rocket::tada: 10:30:45", "slack");
  assert.equal(msg.plainText, "\u{1F44D} \u2705 :custom_party_parrot: \u{1F680}\u{1F389} 10:30:45");
  const emoji = inlineOf(msg).filter((n) => n.kind === "emoji");
  assert.deepEqual(emoji.map((e) => (e.kind === "emoji" ? e.shortcode : "")), ["thumbsup", "white_check_mark", "rocket", "tada"]);
  assert.equal(fmt(":tada: :rocket:", "slack").emojiOnly, true);
  assert.equal(fmt(":custom_party_parrot:", "slack").emojiOnly, false);
});

test("slack: quotes (&gt;, >>>), fenced code and lists", () => {
  const msg = fmt("&gt; quoted line\nnormal\n```const x = a &amp;&amp; b; <https://example.com|ex>```\n• one\n• two\n&gt;&gt;&gt; rest\nof message", "slack");
  assert.deepEqual(msg.blocks.map((b) => b.kind), ["blockquote", "paragraph", "code_block", "list", "blockquote"]);
  const code = msg.blocks[2];
  assert.ok(code?.kind === "code_block");
  assert.equal(code.code, "const x = a && b; ex");
  const last = msg.blocks[4];
  assert.ok(last?.kind === "blockquote");
  assert.equal(blocksToPlainText(last.children), "rest\nof message");
});

test("slack: multi-line fences keep inner content", () => {
  const msg = fmt("```\nline 1\n  line 2\n```", "slack");
  assert.deepEqual(msg.blocks, [{ kind: "code_block", code: "line 1\n  line 2" }]);
});

test("whatsapp: official markup with strict boundaries", () => {
  const msg = fmt("*Hello* _there_ ~gone~ ```mono``` `code` snake_case a * b * c https://example.com/a_b~c_ end", "whatsapp");
  const nodes = inlineOf(msg);
  assert.deepEqual(nodes.slice(0, 9), [
    { kind: "bold", children: [{ kind: "text", text: "Hello" }] },
    { kind: "text", text: " " },
    { kind: "italic", children: [{ kind: "text", text: "there" }] },
    { kind: "text", text: " " },
    { kind: "strike", children: [{ kind: "text", text: "gone" }] },
    { kind: "text", text: " " },
    { kind: "code", text: "mono" },
    { kind: "text", text: " " },
    { kind: "code", text: "code" },
  ]);
  assert.deepEqual(nodes[9], { kind: "text", text: " snake_case a * b * c " });
  const [link] = links(msg.blocks);
  assert.equal(link?.href, "https://example.com/a_b~c_");
  assert.equal(msg.plainText, "Hello there gone mono code snake_case a * b * c https://example.com/a_b~c_ end");
});

test("whatsapp: nested emphasis and emphasis around links", () => {
  const msg = fmt("*bold _and italic_* _https://example.com/x_", "whatsapp");
  const nodes = inlineOf(msg);
  assert.deepEqual(nodes[0], {
    kind: "bold",
    children: [{ kind: "text", text: "bold " }, { kind: "italic", children: [{ kind: "text", text: "and italic" }] }],
  });
  const italicLink = nodes[2];
  assert.ok(italicLink?.kind === "italic");
  assert.equal(italicLink.children[0]?.kind, "link");
});

test("whatsapp: Markdown double stars are bold, and loose stars stay as typed", () => {
  assert.deepEqual(inlineOf(fmt("Table **8** at *7*", "whatsapp")), [
    { kind: "text", text: "Table " },
    { kind: "bold", children: [{ kind: "text", text: "8" }] },
    { kind: "text", text: " at " },
    { kind: "bold", children: [{ kind: "text", text: "7" }] },
  ]);
  for (const text of ["2 ** 3 ** 4", "a**b**c", "** open"]) {
    assert.deepEqual(inlineOf(fmt(text, "whatsapp")), [{ kind: "text", text }]);
  }
});

test("whatsapp: quotes, lists, emails, handle mentions and emojiOnly", () => {
  const msg = fmt("> quoted\n- one\n* two\n1. first\n2. second\nMail alice@example.com, ping @15550001111", "whatsapp", {
    mentionNames: { "15550001111": "Alice" },
  });
  assert.deepEqual(msg.blocks.map((b) => b.kind), ["blockquote", "list", "list", "paragraph"]);
  assert.equal(msg.plainText.endsWith("Mail alice@example.com, ping @Alice"), true);
  assert.equal(links(msg.blocks)[0]?.href, "mailto:alice@example.com");
  assert.equal(fmt("\u{1F602}\u{1F602}", "whatsapp").emojiOnly, true);
  assert.equal(fmt("\u{1F602}", "whatsapp", { hasAttachments: true }).emojiOnly, false);
  assert.equal(fmt(">not a quote", "whatsapp").blocks[0]?.kind, "paragraph");
});

test("upwork: links, entities, emphasis, lists and code", () => {
  const text = "Hi Alice &amp; team,\n**Milestone 1** is *done* and _approved_. See <https://example.com/m1|the brief>, [spec](https://example.com/spec), <https://example.com/raw> or https://example.com/bare.\n- item one\n- item two\n```ts\nconst ok = true;\n```\nCall `npm test` or email bob@example.com";
  const msg = fmt(text, "upwork");
  assert.equal(msg.layout, "room");
  assert.deepEqual(msg.blocks.map((b) => b.kind), ["paragraph", "list", "code_block", "paragraph"]);
  assert.deepEqual(
    links(msg.blocks).map((l) => [l.href, l.label]),
    [
      ["https://example.com/m1", "the brief"],
      ["https://example.com/spec", "spec"],
      ["https://example.com/raw", "https://example.com/raw"],
      ["https://example.com/bare", "https://example.com/bare"],
      ["mailto:bob@example.com", "bob@example.com"],
    ],
  );
  const first = msg.blocks[0];
  assert.ok(first?.kind === "paragraph");
  assert.deepEqual(first.children.slice(0, 5), [
    { kind: "text", text: "Hi Alice & team," },
    { kind: "linebreak" },
    { kind: "bold", children: [{ kind: "text", text: "Milestone 1" }] },
    { kind: "text", text: " is " },
    { kind: "bold", children: [{ kind: "text", text: "done" }] },
  ]);
  const code = msg.blocks[2];
  assert.ok(code?.kind === "code_block" && code.language === "ts" && code.code === "const ok = true;");
});

test("imessage: plain text fidelity, U+FFFC stripped, links auto-detected", () => {
  const msg = fmt("\uFFFC\n*not bold* _not italic_ ~no~ # no heading `no code`\nSee www.example.com/a, (https://example.com/b) or alice@example.com!", "imessage");
  assert.equal(msg.plainText, "*not bold* _not italic_ ~no~ # no heading `no code`\nSee www.example.com/a, (https://example.com/b) or alice@example.com!");
  assert.deepEqual(links(msg.blocks).map((l) => l.href), ["https://www.example.com/a", "https://example.com/b", "mailto:alice@example.com"]);
  walkBlocks(msg.blocks, (n) => assert.ok(n.kind === "text" || n.kind === "link" || n.kind === "linebreak", n.kind));
  assert.equal(fmt("\u2764\uFE0F", "imessage").emojiOnly, true);
  assert.equal(fmt("\uFFFC", "imessage", { hasAttachments: true }).previewText, "Attachment");
});

test("imessage: very long URLs get a compact label but keep the full href", () => {
  const msg = fmt(`Look ${TRACKING_URL}.`, "imessage");
  const [link] = links(msg.blocks);
  assert.equal(link?.href, TRACKING_URL);
  assert.equal(link?.label, "click-notification.example.com/\u2026");
  assert.equal(msg.plainText, "Look click-notification.example.com/\u2026.");
});

test("web addresses without https:// or www. become links, and look-alikes stay text", () => {
  const found = (text: string, channel: string) => links(fmt(text, channel).blocks).map((l) => [l.label, l.href]);
  for (const channel of ["imessage", "whatsapp", "slack", "gmail", "upwork", "instagram"]) {
    const text = "Add to wallet: w.example.com/?p=5YH\nReply STOP. Or (example.org), shop.example.co.uk:8080/a and youtu.be/abc.";
    assert.deepEqual(found(text, channel), [
      ["w.example.com/?p=5YH", "https://w.example.com/?p=5YH"],
      ["example.org", "https://example.org"],
      ["shop.example.co.uk:8080/a", "https://shop.example.co.uk:8080/a"],
      ["youtu.be/abc", "https://youtu.be/abc"],
    ], channel);
    assert.equal(fmt(text, channel).plainText, text);
    for (const plain of ["Safari.app", "call.us now", "sounds good.me too", "main.py", "v1.2", "10.0.0.1/x", "foo.co_bar", "a..com"]) {
      assert.deepEqual(found(plain, channel), [], `${channel}: ${plain}`);
    }
    assert.deepEqual(found("john.smith.co@example.com", channel).filter(([, href]) => !href?.startsWith("mailto:")), [], channel);
  }
});

test("generic channels: plain text, entity and noise cleanup, linkification", () => {
  for (const channel of ["instagram", "linkedin", "calls", "custom-crm"]) {
    const msg = fmt("Hi&nbsp;Alice\u200b &amp; *team* https://example.com/x", channel);
    assert.equal(msg.layout, "chat");
    assert.equal(msg.plainText, "Hi Alice & *team* https://example.com/x");
    assert.equal(links(msg.blocks).length, 1);
  }
});

test("formatMessagePreview is single-line and respects maxLength", () => {
  const long = `Hello Alice,\n\n${"word ".repeat(100)}`;
  const preview = formatMessagePreview(long, "gmail");
  assert.ok(preview.length <= 180);
  assert.ok(!preview.includes("\n"));
  assert.ok(preview.endsWith("\u2026"));
  const short = formatMessagePreview(long, "gmail", { maxLength: 20 });
  assert.ok(short.length <= 20, short);
  assert.equal(formatMessagePreview("<@U01ALICE> hi", "slack", { mentionNames: { U01ALICE: "Alice" } }), "@Alice hi");
  assert.equal(formatMessagePreview(":tada:", "slack"), "\u{1F389}");
});

test("formatMessagePlainText includes quoted history as > lines", () => {
  const text = "Yes.\n\nOn Mon, Jan 5, 2026 Alice wrote:\n> Can you?";
  assert.equal(formatMessagePlainText({ text, channel: "gmail" }), "Yes.\n\nOn Mon, Jan 5, 2026 Alice wrote:\n> Can you?");
});

test("blocksToPreview flattens blocks and skips dividers", () => {
  const blocks: BlockNode[] = [
    { kind: "heading", level: 1, children: [{ kind: "text", text: "Title" }] },
    { kind: "divider" },
    { kind: "list", ordered: false, items: [[{ kind: "text", text: "a" }], [{ kind: "text", text: "b" }]] },
  ];
  assert.equal(blocksToPreview(blocks), "Title a b");
});

test("no factual words are lost across channels", () => {
  const samples: [string, string][] = [
    ["gmail", "Invoice 4821 from Acme Bank is due Friday.\n- Pay via portal\n> note from Alice\n\nOn Mon Alice wrote:\n> earlier ask"],
    ["slack", "*Release* 2.4 ships _today_ for <@U01ALICE|alice> &amp; team ~maybe~ `flag_x` :rocket:"],
    ["whatsapp", "Meet at *Cafe Uno* _7pm_ ~or 8~ bring snake_case notes 3 * 4 = 12"],
    ["upwork", "**Scope** covers [design](https://example.com/d) plus _testing_ and `deploy` steps"],
    ["imessage", "Parking spot 42B, gate code 9911 #blessed *wow*"],
    ["linkedin", "Congrats on the new role at Acme Corp &amp; welcome aboard"],
  ];
  for (const [channel, text] of samples) {
    const msg = fmt(text, channel);
    const words = decodeCommonHtmlEntities(text)
      .replace(/<[@#!][^>]*\|([^>]*)>/g, "$1")
      .replace(/\]\([^)]*\)/g, "]")
      .replace(/:rocket:/g, "")
      .match(/[A-Za-z0-9]{2,}/g) ?? [];
    for (const w of words) assert.ok(msg.plainText.includes(w), `${channel}: lost "${w}" in ${JSON.stringify(msg.plainText)}`);
  }
});

test("pathological inputs stay linear-time (ReDoS guard)", () => {
  const n = 40_000;
  const cases: [string, string][] = [
    ["*".repeat(n), "whatsapp"],
    ["_a".repeat(n / 2), "whatsapp"],
    ["*_~".repeat(n / 3), "slack"],
    ["*_".repeat(n / 4) + "x" + "_*".repeat(n / 4), "whatsapp"],
    ["[".repeat(n), "gmail"],
    ["[a](".repeat(n / 4), "gmail"],
    ["[a](https://x".repeat(n / 13), "gmail"],
    [`[a](https://x.example.com/${"a\n".repeat(n / 2)}`, "gmail"],
    ["<".repeat(n), "slack"],
    ["<https://".repeat(n / 9), "gmail"],
    ["a@".repeat(n / 2), "imessage"],
    ["a.".repeat(n / 2) + "@", "whatsapp"],
    ["`".repeat(n), "whatsapp"],
    ["`a".repeat(n / 2), "slack"],
    ["```\n".repeat(n / 4), "slack"],
    [">".repeat(n), "gmail"],
    ["> ".repeat(n / 2), "whatsapp"],
    [Array.from({ length: 2000 }, (_, k) => ">".repeat(k % 50) + " line").join("\n"), "gmail"],
    [":a".repeat(n / 2), "slack"],
    ["https://".repeat(n / 8), "imessage"],
    [`https://example.com/${"(".repeat(n)}`, "whatsapp"],
    [`https://example.com/${")".repeat(n)}`, "imessage"],
    ["On x wrote:\n".repeat(n / 12), "gmail"],
    ["- a\n".repeat(n / 4), "upwork"],
    ["1. a\n".repeat(n / 5), "upwork"],
    ["\u034f \u00ad ".repeat(n / 4), "gmail"],
    ["&amp;".repeat(n / 5), "upwork"],
    ["@1234567 ".repeat(n / 9), "whatsapp"],
  ];
  for (const [text, channel] of cases) {
    const ms = timeIt(() => fmt(text, channel));
    assert.ok(ms < 1500, `${channel} ${JSON.stringify(text.slice(0, 20))}… took ${ms.toFixed(0)}ms`);
  }
});

test("formatting is deterministic", () => {
  const text = `*Hi* <@U01ALICE> see ${TRACKING_URL} :tada:`;
  assert.deepEqual(fmt(text, "slack"), fmt(text, "slack"));
  assert.equal(JSON.stringify(fmt(text, "gmail")), JSON.stringify(fmt(text, "gmail")));
});

test("email: wrapped angle URLs are rejoined and repeated link paragraphs deduped", () => {
  const msg = fmt(`Download the App <${TRACKING_URL.slice(0, 90)}\n${TRACKING_URL.slice(90)}>\n\n[Open](https://example.com/o)\n\n[Open.](https://example.com/o)`, "gmail");
  assert.deepEqual(links(msg.blocks).map((l) => l.href), [TRACKING_URL, "https://example.com/o"]);
  assert.equal(msg.blocks.length, 2);
});

test("links expose the real host even when the label looks like another URL", () => {
  const msg = fmt("[https://bank.example.com](https://phish.example.net/login)", "upwork");
  const [link] = links(msg.blocks);
  assert.equal(link?.href, "https://phish.example.net/login");
  assert.equal(link?.displayHost, "phish.example.net");
});

test("slack: unsafe or non-web schemes never become links but keep their label", () => {
  const msg = fmt("<javascript:alert(1)|click> <tel:+15550001111|Call Alice>", "slack");
  assert.equal(links(msg.blocks).length, 0);
  assert.equal(msg.plainText, "click Call Alice");
});

test("url detection survives emphasis delimiters and email-like runs", () => {
  const msg = fmt("x_https://example.com/a and _www.example.com/b_", "whatsapp");
  assert.deepEqual(links(msg.blocks).map((l) => l.href), ["https://example.com/a", "https://www.example.com/b"]);
  assert.equal(fmt("foohttps://example.com/a", "whatsapp").plainText, "foohttps://example.com/a");
  assert.equal(links(fmt("foohttps://example.com/a", "whatsapp").blocks).length, 0);
  assert.ok(msg.plainText.includes("x_https://example.com/a"));
});

test("email: prose 'On ... wrote:' without attribution metadata or > quotes stays in body", () => {
  const text = "Hi team,\nOn the ticket I wrote:\nPlease hold deployment until Friday.";
  const msg = fmt(text, "gmail");
  assert.equal(msg.quoted, null);
  assert.equal(msg.plainText, text);
  assert.ok(msg.previewText.includes("Please hold deployment until Friday."));
});

test("email: unprefixed 'On ... wrote:' with date or email metadata still splits quoted history", () => {
  const text = "Sounds good.\n\nOn Mon, Jan 5, 2026 Alice <alice@example.com> wrote:\nCan you review the doc?";
  const msg = fmt(text, "gmail");
  assert.ok(msg.quoted);
  assert.equal(blocksToPlainText(msg.blocks), "Sounds good.");
  assert.equal(blocksToPlainText(msg.quoted.blocks), "Can you review the doc?");
});

test("email and slack: comparison operators like >= 30% are not treated as quotes", () => {
  const emailMsg = fmt("Required margin:\n>= 30%", "gmail");
  assert.equal(emailMsg.quoted, null);
  assert.equal(emailMsg.blocks.some((b) => b.kind === "blockquote"), false);
  assert.equal(emailMsg.plainText, "Required margin:\n>= 30%");

  const numericGt = fmt("Target:\n>30% growth\n>$100k ARR", "gmail");
  assert.equal(numericGt.quoted, null);
  assert.equal(numericGt.blocks.some((b) => b.kind === "blockquote"), false);
  assert.equal(numericGt.plainText, "Target:\n>30% growth\n>$100k ARR");

  const slackMsg = fmt("&gt;= 30%", "slack");
  assert.equal(slackMsg.blocks.some((b) => b.kind === "blockquote"), false);
  assert.equal(slackMsg.plainText, ">= 30%");
});

test("bare URLs keep trailing _, ~, * unless an emphasis delimiter is open before them", () => {
  const bare = fmt("See https://example.com/doc_ and https://example.com/a~ and https://example.com/b*", "slack");
  assert.deepEqual(
    links(bare.blocks).map((l) => l.href),
    ["https://example.com/doc_", "https://example.com/a~", "https://example.com/b*"],
  );

  const snakeBefore = fmt("check foo_bar https://example.com/doc_", "whatsapp");
  assert.equal(links(snakeBefore.blocks)[0]?.href, "https://example.com/doc_");

  const closedBefore = fmt("_done_ https://example.com/doc_", "whatsapp");
  assert.equal(links(closedBefore.blocks)[0]?.href, "https://example.com/doc_");

  const wrapped = fmt("See _https://example.com/doc_ and *https://example.com/a_*", "slack");
  assert.deepEqual(
    links(wrapped.blocks).map((l) => l.href),
    ["https://example.com/doc", "https://example.com/a_"],
  );
  const nodes = inlineOf(wrapped);
  assert.equal(nodes[1]?.kind, "italic");
  assert.equal(nodes[3]?.kind, "bold");
});

test("inline backtick code spans protect Slack tokens and markdown links from linkification", () => {
  const slack = fmt("Use `<https://example.com|docs>` or `<@U01ALICE>` here", "slack");
  assert.equal(links(slack.blocks).length, 0);
  const nodes = inlineOf(slack);
  assert.deepEqual(nodes, [
    { kind: "text", text: "Use " },
    { kind: "code", text: "<https://example.com|docs>" },
    { kind: "text", text: " or " },
    { kind: "code", text: "<@U01ALICE>" },
    { kind: "text", text: " here" },
  ]);

  const upwork = fmt("Write `[spec](https://example.com/spec)` in markdown", "upwork");
  assert.equal(links(upwork.blocks).length, 0);
  assert.deepEqual(inlineOf(upwork)[1], { kind: "code", text: "[spec](https://example.com/spec)" });
});

test("email and upwork: escaped brackets inside markdown link labels parse and unescape", () => {
  const single = fmt("Open [View \\[PDF\\]](https://example.com/file.pdf) now", "gmail");
  assert.deepEqual(links(single.blocks).map((l) => [l.label, l.href]), [
    ["View [PDF]", "https://example.com/file.pdf"],
  ]);

  const wrapped = fmt("Open [Quarterly \\[Q1\\]\nReport](https://example.com/q1\n/report) now", "gmail");
  assert.deepEqual(links(wrapped.blocks).map((l) => [l.label, l.href]), [
    ["Quarterly [Q1] Report", "https://example.com/q1/report"],
  ]);
});

test("email: nested multiline CTA links collapse into one clean link", () => {
  const text = [
    "Statement ready.",
    "",
    "[",
    "[Sign in to your account]",
    "[Sign in to your account]",
    "",
    `](${TRACKING_URL.slice(0, 80)}\n${TRACKING_URL.slice(80)})`,
    "",
    "Thanks",
  ].join("\n");
  const msg = fmt(text, "gmail");
  const found = links(msg.blocks);
  assert.equal(found.length, 1);
  assert.equal(found[0]?.label, "Sign in to your account");
  assert.equal(found[0]?.href, TRACKING_URL);
  assert.equal(msg.plainText, "Statement ready.\n\nSign in to your account\n\nThanks");
});

function body(msg: FormattedMessage): string {
  return blocksToPlainText(msg.blocks);
}

function signatureText(msg: FormattedMessage): string {
  return blocksToPlainText(msg.signature?.blocks ?? []);
}

test("email: '-- ' signatures and mobile footers move to signature", () => {
  const sig = fmt("Hi Bob,\n\nFriday works.\n\nThanks,\nAlice\n\n-- \nAlice Example\nAcme Corp | +1 555 000 1111", "gmail");
  assert.equal(body(sig), "Hi Bob,\n\nFriday works.\n\nThanks,\nAlice");
  assert.equal(signatureText(sig), "Alice Example\nAcme Corp | +1 555 000 1111");
  assert.ok(sig.signature?.rawText.startsWith("--\n"));
  assert.ok(!sig.previewText.includes("Acme Corp"));
  assert.ok(sig.plainText.includes("Acme Corp"), "plainText stays lossless");

  for (const footer of [
    "Sent from my iPhone",
    "Sent from my iPad",
    "Sent from my Verizon, Samsung Galaxy smartphone",
    "Get Outlook for iOS",
    "Get [Outlook for Android](https://aka.ms/AAb9ysg)",
    "Get Outlook for iOS<https://aka.ms/o0ukef>",
    "Sent from Mail for Windows",
  ]) {
    const msg = fmt(`On my way.\n\n${footer}`, "gmail");
    assert.equal(body(msg), "On my way.", footer);
    assert.ok(msg.signature, footer);
  }
});

test("email: unsubscribe footers and legal notices move to signature", () => {
  const news = fmt(
    "Big launch today.\n\nRead the [announcement](https://example.com/a).\n\n---\n\nYou are receiving this email because you signed up at example.com.\n[Unsubscribe](https://example.com/u) | [Manage preferences](https://example.com/p)\n\nAcme Inc, 1 Main St, Springfield\n\u00a9 2026 Acme. All rights reserved.",
    "gmail",
  );
  assert.equal(body(news), "Big launch today.\n\nRead the announcement.");
  assert.ok(signatureText(news).startsWith("You are receiving this email"));
  assert.ok(signatureText(news).includes("1 Main St"));
  assert.deepEqual(links(news.signature?.blocks ?? []).map((l) => l.href),
    ["https://example.com", "https://example.com/u", "https://example.com/p"]);

  for (const legal of [
    "CONFIDENTIALITY NOTICE: This message is for the named recipient.",
    "This email and any attachments are confidential and may be\nlegally privileged. If you are not the intended recipient,\nplease delete it.",
    "If you have received this email in error, please notify the sender.",
    "Please consider the environment before printing this email.",
  ]) {
    const msg = fmt(`The contract is attached.\n\nBob\n\n${legal}`, "gmail");
    assert.equal(body(msg), "The contract is attached.\n\nBob", legal);
    assert.ok(msg.signature, legal);
  }

  const stacked = fmt("Yes.\n\nSent from my iPhone\n\n--\nBob\n\nCONFIDENTIALITY NOTICE: private.", "gmail");
  assert.equal(body(stacked), "Yes.");
});

test("email: human text that mentions footer words stays in the body", () => {
  for (const text of [
    "Hi,\n\nPlease unsubscribe me from this list.\n\nThanks,\nBob",
    "Hi Ann,\n\nTo unsubscribe, click the link in the footer.\nLet me know if that works.\nBob",
    "Heads up:\n\nThis email was sent to the wrong person.",
    "Question:\n\nHow do I manage preferences?",
    "Note\n\nDisclaimer: I have not tested this yet.",
    "Hi\n\nThis message is important, call me.",
    "Hi\n\nThis message has files and they are confidential, call me",
    "Sent from my iPhone",
    "Unsubscribe",
  ]) {
    const msg = fmt(text, "gmail");
    assert.equal(msg.signature, null, text);
    assert.equal(msg.plainText, text);
  }
});

test("email: a '--' section break and content below an unsubscribe link stay in the body", () => {
  const sections = fmt("Part 1 is about cost.\n--\nPart 2 is about time.\nCan you confirm?", "gmail");
  assert.equal(sections.signature, null);
  assert.ok(body(sections).includes("Can you confirm?"));
  const digest = fmt("News\n[Unsubscribe](https://example.com/u)\nStory one\nStory two\nStory three\nStory four", "gmail");
  assert.equal(digest.signature, null);
  assert.ok(body(digest).includes("Story four"));
});

test("email: image placeholders and ASCII walls are removed outside code", () => {
  const msg = fmt(
    "[image: Acme Logo]\n==========\nHello [cid:image001.png@01DA] there\n******* SALE *******\n~~~~~~~~\n[[image: Shop now]](https://example.com/s)\nCard ******1234\nPassword: ********\n\n```\n[image: kept]\n======\n```",
    "gmail",
  );
  assert.equal(
    msg.plainText,
    "Hello there\nSALE\n\nShop now\nCard ******1234\nPassword: ********\n\n[image: kept]\n======",
  );
  assert.equal(links(msg.blocks)[0]?.href, "https://example.com/s");
  assert.equal(fmt("[image: photo.png]", "gmail").plainText, "[image: photo.png]");
});

test("links: tracking URLs get a short label and keep the exact href", () => {
  const cases: [string, string][] = [
    ["https://example.com/deals?utm_source=x&id=7", "example.com/deals/\u2026"],
    ["https://u1.ct.sendgrid.net/ls/click?upn=abc", "u1.ct.sendgrid.net/ls/click/\u2026"],
    ["https://mandrillapp.com/track/click/1/x?p=ey", "mandrillapp.com/track/click/1/x/\u2026"],
    [`https://links.iterable.com/u/click?_t=${"a".repeat(80)}`, "links.iterable.com/u/click/\u2026"],
    [`https://example.com/${"a".repeat(60)}`, "example.com/\u2026"],
  ];
  for (const [url, label] of cases) {
    for (const channel of ["gmail", "slack", "whatsapp", "imessage", "upwork"]) {
      const [link] = links(fmt(`See ${url} now`, channel).blocks);
      assert.deepEqual([link?.href, link?.label, link?.truncatedUrl], [url, label, true], `${channel} ${url}`);
    }
  }
  const [plain] = links(fmt("https://example.com/a?id=7", "gmail").blocks);
  assert.equal(plain?.label, "https://example.com/a?id=7");
  assert.equal(plain?.truncatedUrl, undefined);
});

test("email: Apple Mail forwards, three-line attributions and one-line headers collapse", () => {
  const apple = fmt("Please see below.\n\nBegin forwarded message:\n\n> From: Alice <alice@example.com>\n> Subject: Hi\n>\n> Original body", "gmail");
  assert.equal(body(apple), "Please see below.");
  assert.equal(apple.quoted?.attribution, "Begin forwarded message");
  assert.ok(blocksToPlainText(apple.quoted?.blocks ?? []).includes("Original body"));

  const wrapped = fmt("Ok.\n\nOn Jan 5, 2026, at 9:00 AM,\nAlice Example\n<alice@example.com> wrote:\n\n> Ping", "gmail");
  assert.equal(body(wrapped), "Ok.");
  assert.equal(blocksToPlainText(wrapped.quoted?.blocks ?? []), "Ping");

  const inline = fmt("Approved.\n\nFrom: Alice Sent: Monday To: Bob Subject: Budget\n\nPlease approve.", "gmail");
  assert.equal(body(inline), "Approved.");
  assert.equal(blocksToPlainText(inline.quoted?.blocks ?? []), "Please approve.");
});

test("email: a forward with no note of its own stays visible", () => {
  const forwarded = "---------- Forwarded message ---------\nFrom: Alice <alice@example.com>\nDate: Mon\nSubject: Report\nTo: Bob\n\nReport body";
  for (const text of [
    forwarded,
    `Sent from my iPhone\n\n${forwarded}`,
    "Begin forwarded message:\n\n> From: Alice\n> Report body",
  ]) {
    const msg = fmt(text, "gmail");
    assert.equal(msg.quoted, null, text);
    assert.ok(body(msg).includes("Report body"), text);
  }
  const prose = fmt("Hi\n\nI forwarded message three to Bob.\nHe agreed.", "gmail");
  assert.equal(prose.quoted, null);
});

test("email: signature is split on both sides of quoted history", () => {
  const above = fmt("Yes.\n\nSent from my iPhone\n\nOn Mon, Jan 5, 2026 Alice wrote:\n> Lunch?", "gmail");
  assert.deepEqual([body(above), signatureText(above), blocksToPlainText(above.quoted?.blocks ?? [])], ["Yes.", "Sent from my iPhone", "Lunch?"]);

  const below = fmt("Yes.\n\nOn Mon, Jan 5, 2026 Alice wrote:\n> Lunch?\n\n-- \nBob Example", "gmail");
  assert.deepEqual([body(below), signatureText(below), blocksToPlainText(below.quoted?.blocks ?? [])], ["Yes.", "Bob Example", "Lunch?"]);
});

test("formatMessagePlainText renders only the human message from a FormattedMessage", () => {
  const input = { text: "Yes.\n\n--\nBob\n\nOn Mon, Jan 5, 2026 Alice wrote:\n> Lunch?", channel: "gmail" };
  const msg = formatMessage(input);
  const quoted = "On Mon, Jan 5, 2026 Alice wrote:\n> Lunch?";
  assert.equal(formatMessagePlainText(msg), "Yes.");
  assert.equal(formatMessagePlainText(msg, { includeSignature: true }), "Yes.\n\nBob");
  assert.equal(formatMessagePlainText(msg, { includeQuoted: true }), `Yes.\n\n${quoted}`);
  assert.equal(formatMessagePlainText(msg, { includeQuoted: true, includeSignature: true }), msg.plainText);
  assert.equal(formatMessagePlainText(input), msg.plainText);
  assert.equal(formatMessagePlainText(input, { includeQuoted: false, includeSignature: false }), "Yes.");
  assert.equal(formatMessagePlainText(fmt("*Hi* <@U1|ann>", "slack")), "Hi @ann");
});

test("slack: skin tones join the emoji and empty labels fall back", () => {
  const msg = fmt(":wave::skin-tone-3: <https://example.com/a|> <#C1|> <!here>", "slack", { mentionNames: { C1: "general" } });
  assert.equal(msg.plainText, "\u{1F44B}\u{1F3FC} https://example.com/a #general @here");
  assert.equal(fmt(":wave::skin-tone-3:", "slack").emojiOnly, true);
});

test("whatsapp: invisible LRM prefixes do not hide quote markers", () => {
  const msg = fmt("\u200e> quoted\n\u200e*bold*\n```mono```", "whatsapp");
  assert.deepEqual(msg.blocks.map((b) => b.kind), ["blockquote", "paragraph", "code_block"]);
});

test("imessage: tapbacks render in italics with the same words", () => {
  for (const text of ["Liked \u201cSee you at 5\u201d", 'Loved "ok"', "Laughed at \u201ca\nb\u201d", "Reacted \u{1F525} to \u201cdone\u201d", "Removed a like from \u201cok\u201d", "Loved an image"]) {
    const msg = fmt(text, "imessage");
    assert.equal(inlineOf(msg)[0]?.kind, "italic", text);
    assert.equal(msg.plainText, text);
  }
  for (const text of ["Liked the plan", 'Loved "Dune" a lot', "Loved an image you sent"]) {
    assert.equal(inlineOf(fmt(text, "imessage"))[0]?.kind, "text", text);
  }
});

test("upwork: contract notices render in italics, chat does not; mailto labels are clean", () => {
  assert.equal(inlineOf(fmt('Milestone "Design" has been funded.', "upwork"))[0]?.kind, "italic");
  assert.equal(inlineOf(fmt("Contract was ended", "upwork"))[0]?.kind, "italic");
  assert.equal(inlineOf(fmt("Was the milestone funded?", "upwork"))[0]?.kind, "text");
  assert.equal(fmt("<mailto:bob@example.com>", "upwork").plainText, "bob@example.com");
});

test("email footer and noise cleanup stays linear-time (ReDoS guard)", () => {
  const n = 40_000;
  for (const text of [
    "=".repeat(n) + "a",
    "=*".repeat(n / 2) + "a",
    "[image:".repeat(n / 7),
    "[".repeat(n) + "\n".repeat(n),
    "hi\n" + "--\n".repeat(n / 3),
    "hi\n" + "Unsubscribe\n".repeat(n / 12),
    "hi\n" + "This email confidential\n".repeat(n / 24),
    "hi\nSent from my " + "phone ".repeat(n / 6),
    "hi\nprivileged " + "attachments ".repeat(n / 12),
    "hi\n" + "[a](".repeat(n / 4),
    "hi\n---------- Forwarded message ---------\n".repeat(n / 40),
    "From: a " + "Sent: ".repeat(n / 6),
  ]) {
    const ms = timeIt(() => fmt(text, "gmail"));
    assert.ok(ms < 1500, `${JSON.stringify(text.slice(0, 24))}… took ${ms.toFixed(0)}ms`);
  }
});
