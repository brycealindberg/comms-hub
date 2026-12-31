# ADR 0006: Files in Messages, for the Owner and for Contractors

## Context
The hub could store uploads and passed them to each channel, but no file had ever gone out. The Slack adapter sent a form that its bridge does not read. Gmail's ordinary address refuses a large email. The page's proxy stopped at 10 MB. Upwork was marked as able to take files, which it is not. Contractors could not attach anything, on their page or from an AI app.

## Decision
1. **The hub refuses a file before there is a draft, not after a part is sent.** `prepare` checks the number and size of the files and asks the channel's adapter with `refuseFiles`. The refusal is `files_refused` with a sentence that the page shows as it is.
2. **A message carries at most 20 files and 25 MB together.** That is what Gmail takes. Slack takes 18 MB for one file, because its bridge reads 25 MB of JSON and base64 makes a file a third larger.
3. **A half-sent message is `uncertain`, never `failed`.** Slack gets one message for each file. If a later one fails, the result names how many went out, so nobody sends the first ones twice.
4. **A file is part of what makes a message a repeat.** The check compares the content, so the same file uploaded twice asks for a confirmation.
5. **A contractor's file stays with one client.** An upload belongs to one person and one conversation (`contractor_files`). A file from a message can be attached only if the person can see that message, and only in the same conversation or in another one of the same client. The hub checks this for the page and for AI tools in the same function. Conversations that are not sorted to a client share nothing with each other. It checks again after the files are loaded, right before the reply goes out, together with the person's access. A reply can wait for days, and loading a file takes time.
6. **A stored file is written whole or not at all.** Files with the same content share one path on the disk. The hub writes to a new name and renames it, and compares the content each time it reads it. A damaged file stops the message.
7. **AI tools name files by id.** On the owner's own computer the stdio server reads a path. The HTTP servers never read a path, because it would be the hub's disk. A contractor's app uses files that the person added on the page.

## Rejected
- **An upload link for AI tools.** It would need a second kind of login next to Cloudflare Access.
- **Files into a Slack reply thread.** The bridge ignores the thread, so the file would show to the whole channel.

## Consequences
- An AI tool also finds a file that the person removed from their page again. Its texts tell it to use only the files that the person named.
- Uploads stay on the hub's disk. One person can add 500 MB in 24 hours, and four files at the same time.
- An earlier version of the hub ignores `contractor_drafts.files_json`. After a rollback, a waiting draft would go out without its files, so check the waiting drafts first.
