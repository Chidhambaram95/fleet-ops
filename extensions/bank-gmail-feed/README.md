# Bank alert Gmail feed

A Google Apps Script that sends a company's bank alert mails (KVB, HDFC,
HPCL DriveTrack) to Fleetops every 15 minutes. It runs inside the Gmail account
that receives the alerts, so no outside service sees the mails, and it is free.

It only reads mail. It never sends OTP or login mails. A mail is sent in full
only when Gmail confirms the bank's own signature (DKIM) on it. A mail that
claims a bank sender but fails that check is sent as sender, subject and time
only; Fleetops lists it under "Bank mails that couldn't be read" for someone to
check in Gmail, and never reads it as a transaction. Fleetops keeps only the
transaction details (amount, last four digits, payee, reference) and throws the
mail text away.

## What you need

- A bank alerts reviewer of the company makes a **feed key** on Fleetops'
  Bank alerts page (Gmail feed card). The key is shown once. Keep it private:
  anyone with it can add bank rows to that company (only that company).
- Someone who can sign in to the Gmail that gets the alerts.

## Install (about 5 minutes)

1. Sign in to that Gmail, open <https://script.google.com> and choose
   **New project**. Name it "Fleetops bank feed".
2. Replace the contents of `Code.gs` with this folder's `Code.gs`.
3. Project Settings (gear): tick **Show "appsscript.json"**. Back in the
   editor, replace `appsscript.json` with this folder's `appsscript.json`.
4. Project Settings > **Script Properties** > add:
   - `FLEETOPS_URL`: the feed address shown on the Gmail feed card
   - `FEED_KEY`: the key from the Gmail feed card
   - `START_DATE`: the first day to read, for example `2026-12-01`
5. In the editor choose `checkKey` and **Run**. Google asks for permission to
   read Gmail and to connect to an outside service; allow it. The log should
   say "The key works."
6. Choose `setup` and **Run**. From now on `runFeed` runs every 15 minutes.
   The first runs read back from `START_DATE` a few days at a time until they
   reach today.

## Stop or change

- Run `stop` to remove the timer, or switch the key off on the Bank alerts
  page (the script then gets "Feed key not recognised").
- A new key: make it on the Bank alerts page (the old one stops working) and
  put it in `FEED_KEY`.
- Google emails the Gmail owner if a run fails. Fleetops skips mails it already
  has, so a failed run is simply repeated.
