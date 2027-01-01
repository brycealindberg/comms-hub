import assert from "node:assert/strict";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";

const root = realpathSync(join(import.meta.dirname, ".."));
const matrix = "docs/channel-matrix.md";
const guides = ["README.md", matrix, "docs/migrating-from-comms-kit.md"];

test("the channel matrix has a capability row for every adapter", () => {
  const adapters = readdirSync(join(root, "packages/adapters"), { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name);
  const rows = readFileSync(join(root, matrix), "utf8").split("\n");
  const documented = new Set(rows.filter(row => row.startsWith("|") && row.split("|").length >= 12)
    .map(row => row.split("|")[1]!.trim().replaceAll("`", "")));
  assert.ok(adapters.length > 0);
  assert.deepEqual(adapters.filter(id => !documented.has(id)), [], "Missing adapter IDs in the capability table");
});

for (const guide of guides) {
  test(`${guide} links to existing files inside the repository`, () => {
    const file = join(root, guide);
    const markdown = readFileSync(file, "utf8").replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, "");
    const destinations = /(?:\]\(\s*|^ {0,3}\[[^\]\n]+\]:\s*)(?:<([^>]+)>|([^\s)]+))/gm;
    let checked = 0;
    for (const match of markdown.matchAll(destinations)) {
      const target = match[1] ?? match[2]!;
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(target)) continue;
      const path = decodeURIComponent(target.split(/[?#]/, 1)[0]!);
      const full = resolve(dirname(file), path);
      assert.ok(statSync(full, { throwIfNoEntry: false })?.isFile(), `${guide} has a broken link to ${target}`);
      const local = relative(root, realpathSync(full));
      assert.ok(!local.startsWith(".." + sep), `${guide} links outside the repository to ${target}`);
      checked++;
    }
    assert.ok(checked > 0, `No local links checked in ${guide}`);
  });
}
