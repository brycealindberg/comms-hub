# Move from CommsKit to Comms Hub

[CommsKit](https://github.com/brycealindberg/comms-kit) runs Python commands for individual channels and keeps an archive. Comms Hub runs one service that stores conversations in SQLite. The dashboard, CLI and AI tools all ask that service to read, search or send. You can try it alongside your old archive without giving it permission to send.

**Use one writer per account. Never let CommsKit and Comms Hub both write to the same WhatsApp, Instagram or Slack account.** This includes scheduled jobs, bots, agent tools and retries. The two systems cannot see each other's pending sends or duplicate checks.

## 1. Keep the original and start with sends off

Back up the CommsKit config, archive and attachment files privately. Record which jobs use each account and check for pending or uncertain deliveries. Keep the original files unchanged.

Follow the [Node quickstart](../README.md#run-locally) in a separate checkout with Node 22.18+ and npm. The generated configuration leaves all channels and sends off. Run `comms-hub doctor` against the running service. Stop the new Hub before importing history. Its CLI talks to the server, so keep the server running for normal use.

## 2. Translate the commands

| In CommsKit | In Comms Hub | What changes |
| --- | --- | --- |
| `comms recent` | `comms-hub recent` | Returns threads with latest previews. Use `--json` for scripts. |
| `comms find "launch date"` | `comms-hub find "launch date"` | Searches messages already imported or synced into SQLite. |
| `comms doctor` | `comms-hub doctor` | Checks local configuration, authentication and Hub health. Review any single-writer warnings yourself. |
| `comms unread` | `comms-hub threads --unread --client <id>` | Choose the client explicitly. A linked working directory no longer selects it. |
| `comms gmail-account add` | `comms-hub auth google --hub` | Set up [Google OAuth](integrations.md#google-permissions) on the Hub first. |
| Per-channel history | `comms-hub read <threadId> --json` | Get a Hub thread ID from `recent --json`. A provider chat ID may differ. |
| Per-channel send preview and `--yes` | `comms-hub prepare` followed by `comms-hub send` | Review the destination, exact text and gate verdict. Send requires the prepared draft ID and hash. [Sending procedure](../README.md#review-before-sending) |

For a morning summary use `comms-hub digest --hours 24`. For automation use [receipts](integrations.md#catch-up-without-a-public-endpoint) or [MCP](integrations.md#mcp). Update scripts that expect Kit exit codes, IDs or JSON fields.

## 3. Import history offline

Skip this step if you only need future messages. The [msgschemaV1 module](../packages/contracts/src/msgschemaV1.ts) converts Kit's `msgschema/1` to Hub's `msgschema/2`. It does not migrate credentials, contact routing, scheduled jobs or pending sends.

Use **one account per JSONL file**. Supply a stable account ID that matches the intended adapter. Each nonblank line can hold a message, a full read with `messages`, a multi-room read with `rooms`, or a row whose `body` contains a JSON-encoded full read. A summary or plain text log is insufficient. Here is a complete fictional line.

```jsonl
{"schema":"msgschema/1","channel":"slack","chat_id":"room-1","id":"msg-1","sender":"Sam","ts":1700000000,"text":"Confirm the launch date"}
```

Save the example or your export outside the checkout. Run this from the Hub root after `npm ci`. Change the first two values. The script creates a fresh private directory and database, registers no adapters and starts no server. It prints counts and the path, without printing messages.

```sh
ARCHIVE="$HOME/kit-history.jsonl"
ACCOUNT_ID="workspace-1"
node --input-type=module - "$ARCHIVE" "$ACCOUNT_ID" <<'JS'
import { mkdtempSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { importKitArchive } from "@comms-hub/contracts"
import { CommsHub, createDefaultConfig } from "@comms-hub/core"

const [, , source, accountId] = process.argv
const lines = readFileSync(source, "utf8").split("\n")
const dir = mkdtempSync(join(homedir(), "hub-import-"))
const dbPath = join(dir, "history.sqlite")
const hub = new CommsHub({ config: createDefaultConfig({ server: { dbPath } }) })
let events = 0
let created = 0
try {
  for (const event of importKitArchive(lines, accountId)) {
    if (hub.ingestInboundEvent(event).created) created++
    events++
  }
  console.log({ events, created, dbPath })
} finally {
  await hub.stop()
}
JS
```

`importKitArchive` yields events. `ingestInboundEvent` saves them. Repeated IDs may update an existing message, so event and creation counts can differ. The example reads the file into memory. For larger archives, pass a synchronous iterable of lines. Conversion errors identify the line and stop iteration. Earlier writes may remain in that staging database. Fix the source copy and repeat in a fresh directory.

Kit uses epoch seconds and Hub uses milliseconds. An explicit `ts: null` becomes zero. Attachment metadata and transcripts can transfer, but the importer does not copy files. Keep the originals. For individual messages use `fromMsgschemaV1` and `toMsgschemaV1`. See the [conversion tests](../packages/contracts/test/msgschemaV1.test.ts) and [replay test](../test/self-host.test.ts).

## 4. Check the result before switching

1. With the new Hub stopped, all channels disabled and the generated environment loaded, start it against the printed path using `COMMS_HUB_DB_PATH="/absolute/path/to/history.sqlite" npm run start`. This selects a separate database. It does not merge an existing inbox.
2. In your CLI terminal, run `comms-hub recent --json`, `comms-hub find "launch date"` and `comms-hub read <threadId> --json`. Compare known messages, senders, dates and replies against the original. Use a phrase from your archive for real data.
3. To keep this database for a fresh local installation, stop the Hub and set `server.dbPath` to the verified absolute path in your private config. Keep a backup. Compose overrides this setting with a container path, so a host path alone will not move the database into its volume.
4. Configure one [channel](channel-matrix.md) at a time. Stop competing pollers before connecting a shared feed. Leave `allowSends` off, restart and verify that new messages join the expected conversations. Kit and the provider may use different IDs. Resolve duplicate threads before enabling writes.
5. Disable all old writers and check their queues. Switch scripts and agents to the Hub. Take a fresh `comms-hub receipts --json` checkpoint if you want to process only new arrivals. Enable sends only for the account you checked and verify one approved message in a conversation you control.

**To roll back**, pause Hub jobs and disable Hub sends first. Check both outboxes and the provider for uncertain deliveries. Restore the old writer only after confirming the Hub has stopped writing. Keep the Hub database for messages that arrived after the switch.
