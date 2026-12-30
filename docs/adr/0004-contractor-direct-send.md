# ADR 0004: A Contractor Can Send Without Approval, When the Owner Allows It

## Context
ADR 0002 and ADR 0003 let a contractor only save drafts, and nothing went out until the owner approved it. An owner who trusts a person then approves every reply without reading it, and the client waits for that.

## Decision
1. **The owner turns it on for one person, and it is off by default.** The switch is **Send without approval** under **People & access**, stored as `contractor_people.can_send`. Over REST it is `canSend` in `PATCH /api/contractors/:id`. It counts for every conversation that is shared with the person, and each change is in the history. A change applies to the next request, and a request that waits for its body is checked again after that.
2. **A send is an approval by the contractor.** `POST /api/drafts/:id/send` on the contractor listener calls the same function as the owner's approval, so the same `prepare` -> `send` gate runs, a draft goes out at most once, and an approval names the conversation and, for email, the address that was shown. The outbox stores `contractor-direct` as the source, which a contractor's request cannot set. The page names the newest message it showed, so one that arrived in the meantime makes the gate ask.
3. **The contractor can confirm four of the gate's questions:** a newer message, the same text again, a price, and the writing style. Everything else needs the owner: a hard block, do-not-contact, a VIP hold, quiet hours and any check that is added later. Such a reply stays a waiting draft under **Drafts to approve**. This also counts in report mode, where the owner's own sends go out without a question.
4. **The hub asks when the contractor's own name is in the text,** because the reply goes out as the owner.
5. **AI tools still only save drafts.** [ADR 0005](0005-contractor-ai-tools-send.md) adds a separate switch that changes this for one person. A message can carry instructions for an AI app, so there is no MCP tool that sends, also when the switch is on. The person sends such a draft from the page.
6. **A draft that already waits is not sent when the switch is turned on.** The person or the owner sends it.
7. **A person who can send sees the one address that an email reply goes to.** Nobody else checks it. Without the switch they see only the name.
8. **The owner sees what went out:** the list **Sent without approval** on the person's page, and the conversation itself.
9. **An open page loads itself again after an update.** `GET /api/me` has a `pageVersion`, and the page loads again when it changes, but not while the person types or sends. An outdated page showed drafts in a way that no longer matched the hub.

## Consequences
- Everyone in a shared conversation can get a message from the contractor in the owner's name. The gate is the only check before that.
- The name check finds the exact name only, not a nickname or a signature with initials.
- An earlier version of the hub ignores `can_send`, so after a rollback every reply waits for the owner again.
