# Feature: Gift Sender Eligibility & Sent-Gift Recipient Linking

**Status:** Draft (reverse-engineered as-built from in-progress, uncommitted work)
**Author:** BA write-up, 2026-11-23
**Area:** Gift candidate selection + sent-gift attribution (`cf/worker.js`, `gift_api.js`, `store.js`, `db.js`, `single.js`)

---

## 1. Summary

The gifting system picks friends of a **managed sender account** as candidates to receive
a game gift, records the gift, and shows sent/received gifts in the dashboard. This
feature changes **who is allowed to gift** (eligibility now depends on the *sender's*
region and wallet, not just the recipient's) and makes **sent gifts that were recorded
with only a name** attach to the correct managed account so the "received" views work.

It bundles five related behaviours:

1. **Sender-region eligibility** — gift candidates are gated on the *sender account's*
   country, with a Vietnam (VN) exception based on wallet currency.
2. **Recipient-region eligibility** — the *recipient friend* must still not be VN.
3. **Recipient linking** — a sent gift stored with only a `recipient_name` is linked to
   the managed account that owns that name (persona / login / email local-part).
4. **Country mirroring** — an account's country is copied onto the `friends` rows that
   represent that same account, including by name, so the recipient-region gate works
   even when a friend row was never fully scanned.
5. **Country hygiene** — country values are normalised (trim + uppercase) and preserved
   across re-syncs.

---

## 2. Background & problem

- Gifts are sent **account → friend**. Much of the fleet gifts *to itself*: a friend of
  account A is often another managed account B.
- **Vietnam pricing block:** a VN-registered Steam account whose **wallet is in VND** is
  subject to a regional price block and cannot gift cross-region. The same account with a
  **non-VND wallet** *can* gift. Previously eligibility looked only at the recipient's
  country, so VN *senders* were never correctly screened and the VND nuance did not exist.
- **Lost attribution:** when a gift is recorded with only the recipient's display name
  (no SteamID64), the `sent_gifts` row cannot join to the recipient account, so the gift
  never appears as "received" for the managed account that actually got it.
- **Incomplete country data:** friends uploaded without a SteamID (`pending:<login>`
  stubs) or never fully scanned have no country, so a recipient-region gate on the friend
  row silently lets them through or wrongly excludes them.

## 3. Goals / Non-goals

**Goals**
- Only let an account gift when its own region/wallet permits it.
- Keep VN accounts with non-VND wallets usable as senders.
- Attribute name-only sent gifts to the right managed recipient account.
- Make the recipient-region gate reliable by propagating country to friend rows.

**Non-goals**
- Changing how gifts are actually sent on Steam (Selenium / store flow).
- Verifying that a matched display name truly belongs to the external recipient
  (see Risks).
- Resolving recipients who are **not** managed accounts to a real SteamID.

## 4. Glossary

| Term | Meaning |
|---|---|
| **Sender account** | A managed account in `accounts` that sends a gift (`a.` in the SQL). |
| **Recipient / friend** | A row in `friends` for the sender; may itself be a managed account. |
| **Candidate** | A friend eligible to receive a given game, returned by `/api/gift/candidates`. |
| **VND block** | Steam regional price block affecting VN accounts holding a VND wallet. |
| **Name-only gift** | A `sent_gifts` row with `recipient_name` but no `recipient_steam_id`. |
| **Managed account** | An account the fleet controls (present in `accounts`, non-`pending:`). |

## 5. Functional requirements

### FR-1 — Sender-region eligibility (default)
When no explicit country is requested, a candidate query MUST only return friends of
sender accounts where **the sender** is eligible:
- sender country is unknown (`NULL`), **or**
- sender country is not `VN`, **or**
- sender country is `VN` **but** the sender's wallet currency is set and **not** `VND`.

### FR-2 — Sender-region eligibility (explicit pin)
When a specific country is requested, candidates MUST be restricted to senders whose
country equals that value (case-insensitive). The explicit pin now targets the **sender
account**, a change from the previous behaviour where it targeted the friend.

### FR-3 — Recipient-region eligibility
Independently of the sender gate, a candidate friend MUST NOT be a VN recipient: friend
country must be `NULL` or not `VN`.

### FR-4 — Recipient SteamID resolution on record
When a gift is recorded with only a `friend_name`, the system MUST attempt to resolve the
recipient SteamID from the **gifter's own friend list** (exact name within that gifter's
friends). If unresolved, the row is stored name-only and handed to FR-5.

### FR-5 — Managed-account recipient linking
Any `sent_gifts` row with a `recipient_name` but no `recipient_steam_id` MUST be linked to
the managed account whose **persona, login, or email local-part** equals that name —
**only when exactly one** managed account matches **and that account is a friend of the
gifting account** (a `friends` row for `sent_gifts.account_steam_id`). `pending:` stubs are
excluded. Linking runs after any write that can create an unlinked gift or a newly-matchable
account, and on demand via `POST /api/gifts/sent/link`.

> **Decision (2026-11-23):** the gifter-friend anchor was added to this rule so a gift is
> never attributed to an unrelated managed account that merely shares a display name
> (risk R-1). **Implementation pending — see D-3.**

### FR-6 — Country mirroring onto friends
When an account's country is saved, the system MUST copy that country onto `friends` rows
that represent the **same** account — matched by `friend_steam_id`, **or** by name
(`friend_name` equal to the account's login, persona, or email local-part). Rows already
at that country are skipped (no churn).

### FR-7 — Country normalisation
Country values on `saveAccount` / `addAccountStub` MUST be trimmed and upper-cased; an
empty result becomes `NULL`.

### FR-8 — Recipient preservation on re-sync
A sent-gift re-sync MUST NOT clear a `recipient_steam_id` that is already set: the upsert
keeps the existing value when the incoming row has none (`COALESCE`).

### FR-9 — Country update on re-upload of an existing account
When an account that **already exists** is re-uploaded (add-only or a normal, non-forced
scan upload), the system MUST still apply the upload line's **country** to that account and
mirror it onto the account's friend rows (FR-6), **without touching any other stored field
and without rescanning**. The response MUST list the accounts whose country was updated
(`country_updated`), and a job upload MUST log that count.

> This is the deliberate **operator workflow** for setting/correcting an account's country
> (which drives giftability). It is distinct from defect **D-2**: here the operator
> explicitly supplies a country for a named account; D-2 is an *unintended* overwrite of a
> verified country by an **id-only scan**. Keep the two paths separate when fixing D-2 —
> the re-upload override must remain.

## 6. Business rules — sender eligibility matrix

| Sender country | Sender wallet | Eligible to gift? |
|---|---|---|
| `NULL` (unknown) | any | ✅ |
| not `VN` | any | ✅ |
| `VN` | `VND` | ❌ (VND price block) |
| `VN` | non-VND (e.g. `USD`) | ✅ |
| `VN` | unknown (`NULL`) | ❌ (treated as blocked) |

Recipient rule (always applied on top): recipient friend country must be `NULL` or not `VN`.

## 7. Acceptance criteria

- **AC-1** A VN sender with a VND wallet returns **no** candidates (default mode).
- **AC-2** A VN sender with a USD wallet returns candidates (its non-VN friends).
- **AC-3** A VN *friend* is never returned as a candidate, regardless of sender.
- **AC-4** An explicit country pin filters by **sender** country, case-insensitively.
- **AC-5** Recording a gift by name, where the gifter has that friend with a SteamID,
  stores the gift with `recipient_steam_id` populated.
- **AC-6** A name-only gift whose name matches exactly one managed account becomes linked
  to that account and shows under its received gifts; a name matching **zero or ≥2**
  accounts stays unlinked.
- **AC-7** Saving an account's country propagates it to that account's friend rows,
  including rows matched only by name / `pending:` stubs.
- **AC-8** A re-sync of sent gifts does not blank an already-linked recipient.
- **AC-9** `GET` candidate selection in **production** (the Worker) and the local dev path
  (`gift_api.js`) return the **same** eligibility results for identical data.
- **AC-10** Re-uploading an existing account's line that carries a country updates that
  account's country and its friends' country, leaves every other field intact, lists the
  account in `country_updated`, and does **not** enqueue a rescan; a line with no country
  is a country no-op.

## 8. Edge cases, risks & known defects

> Surfaced by code review of the in-progress implementation. Items D-1/D-2 are defects to
> fix before this ships; R-1/R-2 are accepted-risk decisions the product owner should sign off.

- **D-1 (blocker) — production parity gap.** The VND exception (FR-1) is implemented in
  `gift_api.js` only; `cf/worker.js` (the production candidate selector — the stateless
  box's local DB is empty) still gates on `a.country != 'VN'` with **no** VND clause. As
  built, **AC-1/AC-2/AC-9 fail in production** — VN/non-VND senders are wrongly excluded.
  The two queries are documented to stay in parity.
- **D-2 — verified country can be clobbered.** An id-only re-scan now persists the upload
  line's **unverified** country; the account upsert's `COALESCE(excluded.country, …)` lets
  that overwrite a previously **verified** (Steam-registered) country, which then changes
  giftability (`single.js`). Original code deliberately did *not* persist country on an
  id-only scan.
- **R-1 — recipient linking by name is collision-prone (FR-5).** ✅ **Decided
  (2026-11-23):** mitigated by adding the gifter-friend anchor to FR-5 — a name-only gift
  links only to a managed account the gifter actually has as a friend. Residual collision
  (two of the gifter's own friends share a name) is accepted. **Implementation pending — D-3.**
- **R-2 — country mirror bleeds across name collisions (FR-6).** A common persona / login
  (e.g. `alex`) mirrors one account's country onto **every** friend row with that name,
  across all accounts — which then feeds the recipient-region gate. **Open** — not covered
  by the FR-5 anchor (country mirror has no gifter to anchor to); product owner to accept or
  request a steam_id-only mirror.
- **D-3 — FR-5 anchor not yet implemented.** `linkSentGiftRecipients` /
  `RECIPIENT_MATCH` (`cf/worker.js`) currently match on name alone with no join to the
  gifter's `friends`. The FR-5 decision requires adding that anchor; until then R-1 stands.
- **Minor — case-sensitive resolve.** `resolveRecipientSteamId` matches `friend_name`
  case-sensitively while the rest of the matching uses `lower()`, so casing drift skips the
  precise resolution and falls back to R-1's path.

## 9. Decisions (product owner, 2026-11-23)

1. **VN + unknown wallet → BLOCK.** ✅ A VN account is eligible only when its wallet is
   known and not VND; unknown wallet stays ineligible until scanned. Matches current
   behaviour — no code change (FR-1, matrix).
2. **Name-only linking → ANCHOR to the gifter's friends.** ✅ Link only to a managed
   account that is also a friend of the gifting account (FR-5 updated). Mitigates R-1.
   **Requires implementation — D-3.**
3. **Country pin → SENDER (`a.country`).** ✅ Confirmed; the old recipient (`f.country`)
   pin was the bug. The dashboard's country box already filters sender accounts, and the
   bot selects senders, so no caller relied on recipient-pin (FR-2). No change needed.

### Resulting dev backlog
- **D-1** (blocker): add the VND exception to `cf/worker.js` candidate queries (prod parity).
- **D-2**: stop the id-only scan from clobbering a verified country (`single.js`).
- **D-3**: implement the FR-5 gifter-friend anchor in `linkSentGiftRecipients`.
- **R-2** (still open): decide whether the country mirror should drop its name match.

## 10. Out of scope

- Resolving non-managed (external) recipients to real SteamIDs.
- The Steam-side send mechanism and pricing lookups.
- Backfilling/repairing historical mis-attributed gifts (a one-off data task if needed).

## 11. Traceability

| Requirement | Implementation |
|---|---|
| FR-1, FR-2, FR-3 | `gift_api.js` `getOldestFriendNames`/`getGame2Friends`; `cf/worker.js:435,470` (⚠ D-1) |
| FR-4 | `cf/worker.js` `resolveRecipientSteamId`, `recordGame2Gift` |
| FR-5 | `cf/worker.js` `linkSentGiftRecipients`, `RECIPIENT_MATCH`; `POST /api/gifts/sent/link` |
| FR-6 | `FRIEND_COUNTRY_SQL` (identical in `cf/worker.js`, `store.js`, `db.js`) |
| FR-7 | `cf/worker.js` `saveAccount`/`addAccountStub` country normalise |
| FR-8 | `SENT_GIFT_UPSERT` `COALESCE(excluded.recipient_steam_id, …)` |
| FR-9 | `server.js` `/api/scan` existing-account country update (`country_updated`) |
| AC-9 / D-1 | parity between `gift_api.js` and `cf/worker.js` |

---

### Appendix — unrelated changes in the same working tree (NOT part of this feature)

The same uncommitted diff also carries three items that are **out of scope** here and
should be reviewed/committed separately:

- **`multi_friend.js` — new `MODE = 'none'`**: log each account in to claim free licenses
  and count friends, performing no invite-link redeem/create. A small CLI convenience.
- **`scripts/steam_change_password.py` — proxy bypass for loopback**: routes requests to
  `localhost`/`127.0.0.1` dashboards around the OS system proxy (which otherwise answered
  `502` for a local `wrangler dev`). A bug fix.
- **`steam_accounts.js` — +10 account entries** (steamID + quick-invite link): data only.
