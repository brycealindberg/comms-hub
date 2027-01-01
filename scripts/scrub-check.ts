import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";

// SHA-256 of lowercase DNS names, so the public check need not publish the denylist.
const privateNames = new Set([
  "0f8ed84ad1875f2dc296c87991476f4972b0e7def9d09313b2ab0cd72282e5d4",
  "15e760c6b66fa867940f274bde2c672393dd5733a72d001344899e93e7e31864",
  "1f1917a75d16d1bb70cdd39a538ca24c063ced35cd347f840d134b702ef7123d",
  "20c271e0a4e64c2a5c049d87e34ac9025334d9dfa4aa569cca18cf648f90416d",
  "23460b38a45e153f4ff003a86ab3cf1145ffe61f9cb82a258d7575f762f78450",
  "2cf625c4c591998b4434666da04a8180582ee8122eee4e3b1c61b821cad6d316",
  "37b37203a0469b4b9acfdb5da64c440b47de2e18a1cfef00fe766e4ccbd210f3",
  "66a425fd4be312433414f96af0d890570e874e15d29cc8a79321754441278eb9",
  "73be81e8c91c91dbec008558f48e3bcec9da250fd0b9b3682ce79056054d6d27",
  "74f3756a26be9352326e920fc9f472865d1fd61f49163d7291eb5e49b91fc52f",
  "867e1f0abfb291060fa73be4f667d11826bf5a43034ff4d2f8c8d71f987303ea",
  "9286a238ad926d290a4dbe8976344a91a87595a8c398f4a499a9ff7454bb41d9",
  "abc07b6ba6e5417725571bba931da1d86e457f6b912ae483aa11d217fe6504b3",
  "c119f6a470e6161d6b2a30e385bd0106a2b9788f286371a4ba467c04e223732f",
  "ca3e268a4b28203d11c5442d91356987695e53abb1c28a61b824ae1e1f95b156",
  "d0ff6700d34f23aee494b9c7250374a866685b3f55b92b415ab44ac3989f6df3",
  "e7be5e4ede08c17d09cd56d03799f8bf939bb2d82fba58db61f4ec1f6e261a92",
  "f633f8abc3fd72ca691f0c4ad54cdfd3cf79e5f46eebdc10f9549a43ec2aef8b",
]);

const keys = /\b(?:sk-|AIza|ghp_|xox[baprsdc]-|xoxe-)[a-zA-Z0-9_-]{12,}/;
const privateKey = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/;
const slackLogin = /(?:\bslack\.com\/[^\s"'<>]*?(?:[?&](?:[\w-]*token|code)=|x-|confirm\/)|\bslack:\/\/[^\s"'<>]*token=|\bslack[_-](?:one[_-]?time[_-])?(?:login[_-])?token["']?\s*[:=]\s*["']?)[\w.-]{8,}/i;

function hasPrivateName(line: string, names: ReadonlySet<string>): boolean {
  const clean = line.toLowerCase().replaceAll("\\.", ".");
  for (const [host] of clean.matchAll(/\b[a-z0-9-]+-[a-z]+-\d{2}\b/g)) {
    if (names.has(hash("sha256", host))) return true;
  }
  for (const [domain] of clean.matchAll(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/g)) {
    const labels = domain.split(".");
    for (const size of [2, 3]) {
      if (labels.length >= size && names.has(hash("sha256", labels.slice(-size).join(".")))) return true;
    }
  }
  return false;
}

const synthetic = /^(?:1?555\d{6,7}|1?(?:[2-9]\d{2})?55501\d{2}|10{12}\d{2}|88888888|99999999|445551010101|(?:10|0|61)?491570006)$/;
const contact = /(?:lid[-_: ]+|whatsapp_)(\d{7,18})|(\d{7,18})(?::\d+)?@(?:lid|s\.whatsapp\.net|c\.us)\b|\+\d(?:[ ().-]{0,3}\d){7,14}\b|\b(?:1[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b|\b04\d{2} \d{3} \d{3}\b/gi;
const uuid = /(?<![\da-f])[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi;

function hasContact(line: string): boolean {
  for (const [value, lid, jid] of line.matchAll(contact)) {
    if (!synthetic.test(lid ?? jid ?? value.replace(/\D/g, ""))) return true;
  }
  for (const [value] of line.replace(uuid, "").matchAll(/(?<![\w/])\d{10,15}\b/g)) {
    if (synthetic.test(value) || /^1[6-9]\d{8}(?:\d{3})?$/.test(value)) continue;
    return true;
  }
  return false;
}

export function scanLine(line: string, names: ReadonlySet<string> = privateNames): string[] {
  const findings = [];
  if (keys.test(line)) findings.push("API key");
  if (privateKey.test(line)) findings.push("private key");
  if (slackLogin.test(line)) findings.push("Slack login token");
  if (hasContact(line)) findings.push("phone or LID");
  if (hasPrivateName(line, names)) findings.push("private host or domain");
  return findings;
}

const goVersionTime = /^(\s*\S+\/\S+\s+v\d+\.\d+\.\d+-(?:[\w.-]+\.)?)20\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:[01]\d|2[0-3])[0-5]\d[0-5]\d(?=-[a-f0-9]{12}\b)/;

export function scanFileLine(path: string, line: string): string[] {
  return scanLine(/(?:^|\/)go\.(?:mod|sum)$/.test(path) ? line.replace(goVersionTime, "$1timestamp") : line);
}

if (import.meta.main) {
  const paths = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
  if (!paths.length) throw new Error("No tracked files to check");
  let failures = 0;
  for (const path of paths) {
    const unsafePath = scanLine(path).length > 0;
    if (unsafePath) {
      console.error("Sensitive filename (redacted)");
      failures++;
    }
    const text = lstatSync(path).isSymbolicLink() ? readlinkSync(path) : readFileSync(path, "utf8");
    for (const [index, line] of text.split("\n").entries()) {
      for (const kind of scanFileLine(path, line)) {
        console.error("%s:%d: %s", unsafePath ? "[redacted]" : path, index + 1, kind);
        failures++;
      }
    }
  }
  console.log("Checked %d tracked files, %d findings", paths.length, failures);
  if (failures) process.exitCode = 1;
}
