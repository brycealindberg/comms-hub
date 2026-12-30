# ADR 0002: Contractors Get Their Own Listener, and Can Only Save Drafts

## Context
A contractor sometimes needs to read a few conversations and prepare replies. The owner's API gives full access to every channel, and its Cloudflare Access check accepts any valid login for its audience. New owner routes are added often.

## Decision
1. **A second listener with its own route table** (`packages/core/src/server/contractorHttp.ts`), off by default:
   - The owner's routes are not filtered for contractors. They do not exist on this listener, so a new owner route cannot leak through it.
   - It accepts only a Cloudflare Access login from its own audience, with an email that is listed in the config. The hub refuses to start if both listeners share an audience, or if `server.insecureTestMode` is on.
   - A login that names both audiences is refused on both listeners. The owner's listener also refuses the Cloudflare login of a listed contractor.
2. **Access is a fixed list in the config**: threads by id, each with a required `visibleFrom`.
   - The check uses the thread the store returns, because a merged thread also answers to its old id.
   - A message before `visibleFrom` is treated as if it does not exist. A thread or file that is not allowed gives the same 404 as one that does not exist.
   - Every response is built field by field. An email's title is the subject of the newest message the contractor can see.
   - Email text is cut at the first line that looks like older or forwarded mail. The owner's view keeps text when it is not sure, and this one hides it.
3. **Contractors save drafts and never send**. Drafts live in `contractor_drafts`, not in the outbox.
   - The owner approves through the unchanged `prepare` -> `send` gate. The draft is claimed in one conditional update first, so it is sent at most once. Once a send was reported as sent or uncertain, the draft is never sent again, even if a later report says it failed.
   - An approval names the conversation the owner saw. If the draft was merged into another one since, nothing is sent.
   - A restart returns a draft to waiting only if its message had not started to send.
   - There is no MCP tool for approving.
4. **The page is plain HTML, CSS and JavaScript** next to the listener, because the Docker image has no build step.

## Consequences
- Changing who sees what needs a config change and a restart.
- The owner's agents use the owner's login, so the hub cannot tell their approval from the owner's.
- Phone numbers, emails and other details that people type in a visible message are shown as they are. The cut for older email is a best effort, so choose threads and dates as if it could miss some.
- An earlier version runs on the same database and ignores the new table. If it merges two threads, the drafts of the removed thread are deleted.
