# ADR 0005: A Contractor's AI Tools Can Send, When the Owner Allows It

## Context
[ADR 0004](0004-contractor-direct-send.md) lets a trusted person send from their page. Its point 5 kept AI tools at saving drafts, because a message can carry instructions for the AI app that reads it. A person who writes with an AI app then opens the page for every reply. An owner can decide that this costs more than the risk.

## Decision
1. **It is a switch of its own, for one person, and off by default.** The switch is **AI tools can send** under **People & access**, stored as `contractor_people.ai_can_send`. Over REST it is `aiCanSend` in `PATCH /api/contractors/:id`. This replaces point 5 of ADR 0004 for that person only.
2. **It needs AI tools and Send without approval.** Turning either of them off turns this off too, and it does not come back by itself. Each change is in the history.
3. **There is one more tool, `comms_send_draft`.** A person without the switch does not get it. It sends a draft that was saved before, through the same function and the same gate as the page, so a draft goes out at most once. The hub reads the switches again for each call, also inside a request that holds many calls.
4. **The tool can confirm nothing.** On the page the person can answer a question of the gate. A tool cannot, so a price, a repeated text, an unusual style, the person's own name or a newer message keeps the draft waiting for the person. What only the owner can approve waits for the owner, and the tool does not learn why.
5. **The tool must name the newest message in the conversation.** If it is another one, nothing is sent. A message that arrived after the draft was saved also stops it, so the tool has to write a new draft. For email it must name the address of the reply.
6. **The owner sees which replies a tool sent.** The outbox stores `contractor-ai` as the source, and **Sent without approval** marks them.

## Consequences
- A message that tricks the AI app can make it send a reply in the owner's name, in any conversation that is shared with the person. The tool's texts forbid that and most AI apps ask before they use a tool, but the hub cannot check either. The gate finds a price or a repeated text, not a wrong promise or something from another conversation.
- The hub cannot see whether the person told the tool to send.
- AI apps read the list of tools when they connect, so the person connects again after the switch changes.
- An earlier version of the hub ignores `ai_can_send` and has no such tool, so after a rollback AI tools only save drafts.
