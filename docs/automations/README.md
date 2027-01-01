# Signed webhook automations

Create a paused subscription in **Channels & Bridges → Webhooks**. Restrict its accounts, senders and events before enabling delivery. Use one HTTPS destination and signing secret per receiver. Send a test, confirm verification and enable the subscription. A test has type `webhook.test` and creates no issue, activity or draft.

| Receiver | Events | Payload | Configuration |
| --- | --- | --- | --- |
| [n8n triage](n8n-triage-workflow.json) | `message.received` | Full | Import into self-hosted n8n. Allow the Code node to use the Node crypto module and read `COMMS_WEBHOOK_SECRET`. Set `REVIEW_WEBHOOK_URL` to a trusted HTTPS reviewer endpoint. Activate and use the production POST URL ending in `/webhook/comms-triage`. |
| [Linear](linear-issue-sync.mjs) | `message.received` | Full | Set `LINEAR_GRAPHQL_URL` to your Linear GraphQL endpoint, `LINEAR_API_KEY` and `LINEAR_TEAM_ID`. Only a standalone `#linear` tag creates an issue. |
| [CRM](crm-activity-logger.mjs) | `message.received`, `message.sent` | Metadata | Set `CRM_WEBHOOK_URL` and `CRM_TOKEN`. The receiver forwards IDs, time and direction. |
| [Zapier](zapier-recipe.md) | Same as CRM | Metadata | Use the verified CRM receiver in front of a Catch Hook. |

## Run a Node receiver

1. Keep [receiver.mjs](receiver.mjs) beside the chosen script. Use Node 22.18 or newer. Inject `COMMS_WEBHOOK_SECRET`, a persistent `RECEIPT_DB` path unique to this receiver, and the variables above from your secret manager.
2. Run `node docs/automations/linear-issue-sync.mjs` or `node docs/automations/crm-activity-logger.mjs`. Proxy `https://automation.example/events` to loopback port `8787` or the configured `PORT`. Preserve the exact request bytes and signature header.
3. Keep the receipt database across restarts. The receiver verifies HMAC-SHA256 on raw bytes, accepts bodies up to 2 MiB and records completed IDs. Run one instance per database. Require downstream deduplication by receipt ID too. If the destination accepts a request and the process crashes before recording success, it can receive a duplicate. Check Linear for the receipt before replaying an ambiguous failure.

Treat every message as untrusted. Limit access to workflow execution data. The n8n workflow sends a suggested draft to a reviewer who deduplicates by receipt ID. Any later reply needs separate review and the hub's prepare and send checks.

## Recover a failed delivery

Read `health` on each subscription in `GET /api/webhooks`. Failure counts reflect completed deliveries, including tests. Inspect `GET /api/webhooks/{id}/deliveries` for `replayable: true`. Fix the receiver, enable the subscription and use `POST /api/webhooks/{id}/deliveries/{deliveryId}/replay` with hub authentication or `client.replayWebhookDelivery(id, deliveryId)`. HTTP 202 acknowledges queueing. Check the same delivery ID for the final outcome.

Replays preserve the original body, timestamp and ID. SQLite retains failed bodies within the last 200 results per subscription, including full message text when selected. Protect backups accordingly. Success removes the failed body. Changing the URL, secret, events, filters or payload mode invalidates retained bodies. Pausing cancels queued deliveries. Queue overflow reports have no replayable payload.
