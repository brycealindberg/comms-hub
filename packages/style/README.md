# Writing profiles

The hub ships with `concise-chat`, `clean-email` and `off`. The default is `off`, which keeps the base outbound policy active. Use `profiles` to list profiles and `--profile <id>` on `prepare` or `rewrite` to select one.

Set `style.profilesDir` to a private directory such as `~/.config/comms-hub/profiles` and `style.defaultProfileId` to an available profile. Restart the hub after changing files. Each JSON file defines a profile. Matching IDs replace built-ins except for the reserved `off` profile.

```json
{
  "id": "short",
  "name": "Short updates",
  "channels": ["slack"],
  "instructions": "Lead with the result.",
  "maxBubbles": 2,
  "maxWords": 50,
  "maxChars": 300,
  "maxCommas": 3,
  "maxQuestions": 1,
  "banEmDash": true,
  "banEnDash": true,
  "bannedPhrases": ["circle back"],
  "exemptPrefixes": ["Code sample:"],
  "factLockTerms": ["UTC"]
}
```

Blank lines separate bubbles. Length and punctuation limits apply to each non-exempt bubble. Commas and questions produce notes. Configured fact terms must appear exactly in the draft. A block requires a revision or a recorded style override when sending text. A style override cannot confirm pricing, duplicates or other policy checks.

With `style.rewriter.provider` set to `none`, rewrite returns the original draft with lint results. For an optional model, set the provider to `anthropic`, `openrouter` or `openai-compatible` and configure `apiKeyEnv`, `model` and optionally `baseUrl`. The selected service receives the draft, instructions, profile rules and up to ten recent thread messages. An optional private `corpusPath` relative to the profile directory adds up to five JSONL samples (strings or objects with a text field). Keep samples outside the repository. The hub checks the model output again before returning it. Rewriting never sends a message.
