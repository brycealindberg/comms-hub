# ADR 0003: Contractors Get the Same App, and the Owner Manages Access in It

## Context
ADR 0002 gave contractors a plain page. Who saw what was a list in the config, so each change needed an edit and a restart. The page also looked nothing like the hub, and contractors could not use their own AI tools with it.

ADR 0002 also left out email, for two reasons: an email quotes older text that a start date cannot hide, and a reply can go to someone other than the person shown.

The other limits of ADR 0002 stay: a second listener with its own route table, exact conversations with a start date, drafts only, and the owner's approval through the unchanged `prepare` -> `send` gate.

## Decision
1. **Access lives in the database, and the owner manages it in the hub.**
   - `contractor_people`, `contractor_grants` and `contractor_changes` replace `contractorAccess.people`. The config list is copied in once, on the first start with an empty table, and is not read again after that.
   - `contractor_emails` keeps every email that a contractor ever had. None of them can sign in to the owner's hub with Cloudflare Access, also after the person got another email. The hub does not start when a contractor's email is in `auth.tailscaleAllowedLogins`.
   - Each request reads the current rows, so a change applies at once, without a restart. A request that waits for its body or for a file is checked again after that.
   - A start date is a time or `now`, which is the hub's clock. A change can carry the start date that the owner saw (`expected`). If it changed since then, the hub answers `409 grant_changed`, so an old window cannot undo a newer change.
   - A person can be turned off without losing their list. A person who is off, or was removed, is refused on both listeners.
   - Access is still by exact conversation. A client's conversations can be added together, but a conversation that appears later is only suggested to the owner. It is never shared by itself.
   - Each change is written to the history in the same transaction.
   - Owner routes: `GET /api/contractors`, `GET /api/contractor-threads`, `POST /api/contractors`, `PATCH` and `DELETE /api/contractors/:id`, `PUT /api/contractors/:id/grants`. There is no MCP tool for any of them.
2. **The contractor's page is built from the hub's own components.** It is a second entry in `packages/web` with its own build folder, `packages/web/dist-contractor`. The listener serves only the files in that folder, from a list made at start. Without a build it answers 503 for the page, and the API still works.
3. **The contractor's API stays separate** and returns the `Contractor*View` types in `packages/contracts/src/contractor.ts`, built field by field:

   | Route | Result |
   | --- | --- |
   | `GET /api/me` | `ContractorMe` |
   | `GET /api/threads` | `ContractorThreadsResponse` |
   | `GET /api/threads/:id/messages?limit&before` | `ContractorMessagesResponse` |
   | `POST /api/threads/:id/read` | `{ ok: true }`, for this person only. The body names the last message that was shown |
   | `POST /api/threads/:id/drafts` | `ContractorDraftViewResponse` |
   | `GET /api/drafts` | `ContractorDraftsResponse`: every draft that waits, and the newest 200 others |
   | `DELETE /api/drafts/:id` | `ContractorDraftViewResponse`. Only a draft that still waits can be withdrawn |
   | `GET /api/search?q&channel&limit` | `ContractorSearchResponse` |
   | `GET /api/attachments/:id` | the file |
   | `POST /mcp` | MCP over Streamable HTTP |

   The page asks for new data every few seconds. There is no event stream, so no event can carry something a contractor may not see.
4. **MCP uses the same login and the same limits.** Cloudflare Access managed OAuth signs the person in and passes the hub the same signed login as the page. The tools are `comms_list_threads`, `comms_read_thread`, `comms_search`, `comms_save_draft`, `comms_list_drafts` and `comms_withdraw_draft`. They call the same functions as the routes above. There is no tool that sends or approves. The owner can turn MCP off for one person.
5. **Email (Gmail) can be shared, with rules of its own.**
   - An email conversation is shared whole, because no date can hide what a later email quotes. The hub refuses a grant with any other `visibleFrom` than 0. A dated email grant that is already stored, from the config list for example, shows nothing.
   - An email with the label `DRAFT`, `TRASH` or `SPAM` is never shown. The labels are checked on every read. The Gmail sync reports when one of them is added or removed, and the hub sets it itself when the owner moves a conversation to the trash.
   - A shared email conversation is visible only while the hub knows that its labels are current. Before one is shared, the hub reads it from Gmail again and takes over what Gmail has: labels, new emails, and which ones are gone. If that fails, nothing is shared. The hub does the same for every shared one after a start, when Gmail no longer has the changes since the last sync, and after a push that failed. Until then those stay hidden.
   - What the hub adds this way is history: nobody is told that those emails were just received. Only an email that is newer than the last sync, or from a few minutes before it, is reported as a new one.
   - A reply goes to one address: the one that the newest visible email from someone else asks to be answered at, with `Reply-To` before `From`. If there is no such email, or it names more than one address, a draft cannot be saved.
   - The owner sees that name and address under **Drafts to approve**, and the approval must name the address. If it is a different one by then, the approval is refused with `draft_recipient_changed`.
   - The address travels with the message as `expectedRecipient`. The Gmail adapter works out the recipient again and sends nothing if it is not exactly that one, or if the answered email is a draft or in the trash or spam by then. The draft then stays open. The do-not-contact list, VIP holds and the rules for developers count for that address too, also when only `Reply-To` names it. A rule for the address never replaces a stricter one for the conversation.
   - The page shows an email as text, like the owner's app. It loads no images from the email, which would tell the sender that it was read.

## Consequences
- Addresses and names that are quoted inside a shared email are shown, because the whole conversation is shared.
- A contractor's email reply is refused when another worker holds the Gmail account, because that worker's queue does not carry the approved address.
- Shared email is missing from the contractor's page for a moment after each start of the hub, and for as long as Gmail does not answer after a start.
- An earlier version of the hub reads the config list again. After a rollback, access is what the config says. It shows a withdrawn draft to the contractor as approved, but it cannot send it.
- Adding a person needs one step outside the hub: their email must also be allowed in the Cloudflare Access policy.
- An owner who adds their own email as a contractor can no longer use their Cloudflare login for the hub, also after removing that person again. Their bearer token and Tailscale login still work.
- Search checks the newest 1,000 matches. An older message with only very common words may not be found.
