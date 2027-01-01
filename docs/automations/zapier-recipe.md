# Log verified message activity in Zapier

1. Create a **Webhooks by Zapier → Catch Hook** trigger. Keep the generated URL private. Set it as `CRM_WEBHOOK_URL` on the [CRM receiver](README.md). Use a dedicated random `CRM_TOKEN` for this integration. Zapier may ignore that header.
2. Point a metadata subscription for `message.received` and `message.sent` at `https://automation.example/events`. The Node receiver verifies the original signature. A hub test event is ignored, so use a synthetic message in a test workspace for Zapier field discovery.
3. Map `receiptId` to a unique external activity ID in a CRM upsert. Map `direction`, `occurredAt` (epoch milliseconds), `channel`, `threadId` and `messageId`. Require the upsert to be idempotent.
4. Confirm a repeated receipt creates one activity. Activate the Zap. Monitor task history for failures after the Catch Hook has acknowledged receipt. Retry those tasks within Zapier.
