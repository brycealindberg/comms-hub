# ADR 0002: Contractors Get Their Own Listener, and Can Only Save Drafts

[ADR 0003](0003-contractor-workspace.md) replaces the list in the config (points 1 and 2) and the plain page (point 4). All other limits here still hold.

## Context
A contractor sometimes needs to read a few conversations and prepare replies. The owner's API gives full access to every channel, and its Cloudflare Access check accepts any valid login for its audience. New owner routes are added often.

## Decision
1. **A second listener with its own route table** (`packages/core/src/server/contractorHttp.ts`), off by default:
   - The owner's routes are not filtered for contractors. They do not exist on this listener, so a new owner route cannot leak through it.
   - It accepts only a Cloudflare Access login from its own audience, with an email that is listed in the config. The hub refuses to start if both listeners share an audience, or if `server.insecureTestMode` is on.
   - A login that names both audiences is refused on both listeners. The owner's listener also refuses the Cloudflare login of a listed contractor.
2. **Access is a fixed list in the config**: threads by id, each with a required `visibleFrom`.
   - The check uses the thread the store returns, because a merged thread also answers to its old id.
   - Only a message dated after `visibleFrom` exists for a contractor. Stored dates can be rounded up, so one dated exactly at it is left out. An iMessage without a date is stored with the time of its import, so an iMessage counts only when it is marked as dated. The hub's own record of a sent message never replaces the channel's copy, so an exact date stays. A message the hub sent can have the time its report was written as its date, so it counts only when it was also prepared after `visibleFrom`. So one prepared before and sent after can stay hidden too. A thread or file that is not allowed gives the same 404 as one that does not exist.
   - Every response is built field by field. Names, titles, mentions and file names that are only a phone number, an email address or a channel id are replaced with a general word. On Slack that includes a name in capitals that looks like a Slack id, because the two cannot be told apart.
   - Only WhatsApp, Slack, Upwork and iMessage threads can be opened. Email is left out for two reasons. An email repeats older text in forms that cannot all be recognised, so `visibleFrom` would not hold. The Gmail adapter also answers the newest mail in a thread, which can be an unsent draft or a forward to someone else. [ADR 0003](0003-contractor-workspace.md) has the rules that allow it now.
3. **Contractors save drafts and never send**. Drafts live in `contractor_drafts`, not in the outbox.
   - The owner approves through the unchanged `prepare` -> `send` gate. The draft is claimed in one conditional update first, so two approvals cannot both send it.
   - `contractor_sends` links every attempt to its draft, stored together with the prepared message. Once any attempt is reported as sent or uncertain, the draft is never sent again, whatever a later report says, and an attempt that has not started is stopped. The report and this mark are stored together or not at all.
   - An approval names the conversation the owner saw. If the draft was merged into another one since, nothing is sent.
   - Approving asks for confirmation when any message arrived after the draft was saved, also one with an older date and also in report mode. The confirmation covers messages that arrive while the question is open, as it does for the owner's own replies.
   - A restart returns a draft to waiting only if its message had not started to send.
   - There is no MCP tool for approving.
   - The contractor's list keeps their own words, and says so when the approved reply has other wording.
4. **The page is plain HTML, CSS and JavaScript** next to the listener, because the Docker image has no build step.

## Consequences
- Who sees what is no longer set in the config. The owner changes it in the hub, and it applies at once, as [ADR 0003](0003-contractor-workspace.md) says.
- The owner's agents use the owner's login, so the hub cannot tell their approval from the owner's.
- Phone numbers, emails and other details that people type in a visible message are shown as they are.
- If an attempt is wrongly reported as failed and the owner approves again, both can go out when the second one has already started before the correction arrives.
- The Mac and Upwork workers run separately. An older Mac worker does not mark messages as dated, so they stay hidden, and an older Upwork worker can take new work before an earlier report is saved. Both are updated before access is turned on.
- An earlier version runs on the same database and ignores the new tables. If it merges two threads, the drafts of the removed thread are deleted.
