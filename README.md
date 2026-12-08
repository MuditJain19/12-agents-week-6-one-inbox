# Agent 6: One Inbox

**12 Agents in 12 Weeks.** One morning summary across all your email accounts, spam folders included. Built in n8n, with Claude Haiku only where judgement is needed.

You probably have 3 email addresses: the one you made at 13, the college one, and the "professional" one. Recruiters, clients, your bank and your landlord each picked one. Gemini can sort one Gmail inbox. This agent reads all of them.

![One Inbox](images/tue6_one_inbox.png)

## What it does

- Reads every account, **spam folders included**
- Merges duplicates (the same email reaching two inboxes shows up once)
- Sorts each email: **reply · important · FYI · junk · scam**
- Pulls real emails **out of spam**
- Writes a **reply draft** for each "needs reply", saved in the account the person wrote to
- **Same person chasing you on two accounts?** One reply, not two
- Builds **one summary** across all accounts, oldest first
- Labels suspected scams, and moves them to spam **only after you add the `Confirm-Scam` label**

It never sends, deletes or archives anything.

## How it works

| Step | Node | AI? |
|---|---|---|
| 1 | Read the mailboxes + your `Confirm-Scam` labels | no |
| 2 | Merge accounts, drop duplicates, spot people writing to several accounts | no |
| 3 | Free rules: Gmail Promotions/Social tabs, mailing lists from senders you never wrote to, OTPs, threads you already replied to | no |
| 4 | Claude Haiku sorts what the rules couldn't (one batched call) | **yes** |
| 5 | Guard rails: never bins a sender you've written to; no clear AI answer = FYI, never junk | no |
| 6 | Claude Haiku drafts the replies (one batched call) | **yes** |
| 7 | Number check: any number in a draft that isn't in the original email gets the draft held back | no |
| 8 | Plan labels, stars, drafts and (confirmed) spam moves; build the combined summary | no |
| 9 | Scorecard against the answer key (demo only) | no |

Spam-folder emails always get the AI's second look. The AI never sees the answer key.

## What's tested (made-up inboxes)

- 61 emails across 3 accounts (personal, consulting, a small candle shop), merged to 60
- 15 of 60 sorted by the free rules before any AI is called
- 27/27 logic tests pass (`node tests/test_core.js`), including:
  - a known sender is never binned, even when the AI says junk
  - a client chasing on two accounts gets one reply
  - a scam moves to spam only after `Confirm-Scam`
  - a test draft quoting "₹450 per box" (not in the email) is held back

Traps planted in the mock data: a recruiter, a new client and a wedding invite in spam; a real bank email in spam next to a lookalike bank (`N0rthStar`, with a zero) in the inbox; a real billing email next to a lookalike billing scam; a newsletter that says "hit reply"; a cold sales email titled "Quick question"; a real payout request that sounds like a scam.

## Run it yourself (about 10 minutes)

1. **Create 3 data tables in n8n:**
   - `agent6_mock_mailboxes`: import `data/agent6_mock_mailboxes.csv`
   - `agent6_owner_labels`: columns `email_id`, `label` (leave empty)
   - `agent6_mailbox_changes`: columns `run_id`, `account`, `email_id`, `change`, `detail`
2. **Import** `n8n/agent6_one_inbox.json`.
3. **Add your Anthropic API key** to the two Haiku nodes.
4. **Run.** Open *Build the combined summary* for the morning email (HTML) and *Scorecard* to see how the AI did against the answer key.
5. **Try the scam flow:** add a row `email_id = P03`, `label = Confirm-Scam` to `agent6_owner_labels` and run again. P03 moves to "Moved to spam because you confirmed". The other scams stay labelled and untouched.

Change the tone and sign-off per account in the `ACCOUNTS` block of *Merge accounts + free rules*.

## Using real Gmail

Not tested here. The shape of the swap:

- **Read:** replace *Read the 3 mock mailboxes* with one Gmail "Get many messages" node per account (one credential each), for the inbox and for the `SPAM` label. Map the fields to the same names (`account`, `folder`, `from_email`, `subject`, `body`, `received_at`, …).
- **Apply:** replace the stand-in table with Gmail nodes that add labels, star, and create drafts in the right account. Move to spam only for messages carrying your `Confirm-Scam` label.
- **Clock:** set `RUN_TIME` in *Build the combined summary* to the current time.

## Files

```
n8n/agent6_one_inbox.json         importable workflow
data/mock_inboxes.json            61 made-up emails + answer key + account settings
data/agent6_mock_mailboxes.csv    same data, ready for an n8n data table
agent/core.js                     all the logic (merge, rules, guard rails, number check, summary, scorecard)
tests/test_core.js                27 tests, no API calls
images/                           post cards
```

## Data

Everything is made up: Riya Kapoor, her three accounts, every sender and every address. All domains end in `.example`. No real inbox was read to build this.

---

Part of **12 Agents in 12 Weeks** by Mudit Jain. Free to copy.
