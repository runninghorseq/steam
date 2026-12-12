"""Change the password on Steam accounts (bulk).

Input file: steam_register_v2 RESULT format, one account per line:

    index|email|hotmail_password|steam_user|steam_password|country[|refresh_token|client_id]

Login uses steam_user (field 4) + steam_password (field 5). A NEW strong password
is generated per account, set via Steam's change-password flow, and recorded to
<input>.newpass.txt:

    steam_user|email|old_password|new_password|status|YYYY-MM-DD HH:MM:SS

Email verification codes are read automatically, tried in this order:

  1. the fungamingtool /api/read-code endpoint (scripts/mail_code_client.py).
     Needs MAIL_API_KEY (env, or TWITCH_DIR/.dev.vars) matching that Worker's
     secret. Works without outlook tokens because the server looks the mailbox up
     by email — which is what makes --db mode viable, since D1 stores no tokens.
     ONLY tried for outlook.com / hotmail.com addresses (GRAPH_MAIL_DOMAINS): the
     endpoint reads via Microsoft Graph, so any other provider is skipped rather
     than polled pointlessly.
  2. the mailbox's own WEBMAIL, for the providers Graph cannot read — chiefly
     @qinianstm.com on mail.qisteam.com, which is most of this pool. Signs in with
     the mailbox password and reads the newest messages through
     scripts/open_qisteam_mail.py, whose reader and classifier are reused rather
     than copied. Needs that password: field 4 of a `----` line, or
     steam_accounts.email_password_enc in --db mode.
  3. Microsoft Graph directly, if the account carries refresh_token|client_id.
  4. a manual prompt.

Which code is taken differs by step. A Guard prompt during sign-in wants the
sign-in code; the change-password and change-email wizards want the
credential-change code Steam mails for exactly that purpose — the one
pickLoginCode refuses to serve a RENTER. Here the operator owns the account, so
that code is what is asked for, and the label of whatever is used is printed.

That endpoint returns "the newest email carrying a code" with no timestamp, so
the code present BEFORE the send is snapshotted and poll_new_code waits for a
different one. Steam codes are single-use: submitting a stale one just burns the
attempt and fails confusingly.

Every browser is closed with driver.quit() when its account finishes — both of
them, since a sweep runs two at once (Steam and the mailbox) and each holds a few
hundred MB. They are tracked in a registry with their throwaway profiles, closed in
the account's `finally`, closed again at the top of the next account (so --keep-open
keeps the LAST account's browser rather than all six), and closed by an atexit hook
if the run ends some other way. quit(), never close(): close() disposes of one tab
and leaves the browser and its chromedriver running, which is how they pile up until
Chrome reports "tab crashed" three accounts later.

Reading a non-Microsoft mailbox drives a second browser, so that browser is opened
ONCE per account and reused for every read (the snapshot, then the polling), and the
mailbox is snapshotted BEFORE the Steam form is filled. Doing it between typing and
submitting left the credentials sitting in a form for the half-minute a Chrome launch
takes — which is what "entered credentials" followed by nothing was.

Waiting for a webmail code is a uid comparison, not a text comparison: the snapshot
records the highest message uid, and a poll asks Roundcube to check for mail in place
(`rcmail.command('checkmail')`) and looks at the uids — one JavaScript call, ~1.4s,
no page loads. Only a message above the baseline is opened. The earlier version
reloaded the inbox and re-opened the three newest messages on every poll, ~18s of
work per check measured against a real mailbox, which is why a code took minutes to
be noticed. A uid is also a stricter test than the code text, since a resent
identical code would pass "is it different" while failing "is it newer".

Flow (all on help.steampowered.com): log in -> open the change-password wizard
-> click "Email an account verification code" -> read the emailed code (via the
outlook token, or a manual prompt) and submit it -> set the new password twice on
the reset page and submit. Status OK means the new password is live (and recorded).

A password is rotated only when a customer has actually held it: an account that
was rotated yesterday and has sat in the pool since has been handed to nobody, so
there is nothing to rotate. "Held" means a paid order newer than the rotation
(NOT_HELD_SINCE_SQL / held_since_rotation) — fulfilment is when the credentials
reach the customer, and reading it that way also covers a rental that ended in a
refund. --force overrides it.

A password is never rotated twice within 24 hours (MIN_ROTATION_INTERVAL_HOURS),
and only --force-interval waives that — NOT --force, which merely re-does accounts
the result file already lists. Keeping them separate is the point: --force is the
everyday flag (one OK row retires a login from the done-list for good), so a shared
switch meant the interval was off practically always.
A ROLLING window, not "the same calendar day": a calendar rule would allow 23:50 then
00:10, twenty minutes apart, which is the double rotation this exists to prevent.
Each rotation costs a Steam Guard email and invalidates whatever the previous run
recorded, so the second one is waste at best and a lockout at worst.

The time of every successful change is stored in
steam_accounts.password_changed_at (--db mode) — the database being the only thing
the two copies of this script share, so a rotation done on the server is visible to
the laptop and vice versa. File mode falls back to the OK rows in the result file.
The guard is applied twice: in the selection query, and again immediately before
Steam is touched, because a run takes minutes per account and another machine can
rotate one in between. Skips are recorded as SKIPPED_TOO_RECENT, which load_done()
treats as not-done, so an account is never retired from rotation by being skipped.
--force overrides it; --account alone does not.

Already-done accounts (present in the result file) are skipped; pass --force to redo.
For an unattended/scheduled run use --yes, NOT --force: --yes skips the production
confirmation prompt while leaving the already-done list in place, so the same
account is not rotated over and over.

--db mode: instead of a file, source accounts from the twitch rental DB
(Cloudflare D1 'fungaming_rentals') whose rental is OVER (status 'available' with
an expired order), decrypt each login password, rotate it, and write the new
ENCRYPTED password back to steam_accounts.password_enc. --remote hits production
(default is the local D1); production runs prompt for confirmation. Crypto is done
via _d1crypto.mjs (byte-identical to the worker's AES-GCM).

Immediately before each password change the pool is re-read, and the account is
skipped unless its rental is genuinely over (see rental_restarted): an active order
on it, or any status other than 'available', stops the rotation. This is checked for
every account, including one named with --account, because rotating a live rental
locks out the customer paying for it. --allow-rented is the deliberate override.

On a successful change the account is also set back to status 'available', so the
rotated login re-enters the rental pool. Enforced in SQL, three states survive a
rotation untouched:
  - held by an ACTIVE rental -> reported as OK_STILL_RENTED, so a rotation can
    never hand the same login to a second customer while the first still has it.
    Only reachable with --allow-rented now: without it the rental check above
    refuses the account before Steam is touched at all;
  - 'sold' or 'disabled' -> reported as OK_KEPT_SOLD / OK_KEPT_DISABLED, since
    flipping those to 'available' would put an account that left the rental
    business back up for rent.

--account <login>[,<login>...] forces a password change for those specific
accounts (bypassing the already-done skip, and loading them whatever their status —
but NOT the live-rental check, which still refuses an account someone is renting). In
--db mode they're loaded from the DB by login regardless of status; in file mode
the input is filtered to those logins. Repeatable and comma-separated.

--skip <login>[,<login>...] is the inverse: remove these logins from whatever set
would otherwise run. Use it to sweep the whole rental-over pool EXCEPT a few — ones
that keep erroring, or that are being handled by hand. Repeatable, comma-separated,
case-insensitive, and applied AFTER --account, so `--account a,b,c --skip b` runs a
and c. A --skip login that matches nothing is reported, since it is usually a typo.

--mode email changes the account's contact ADDRESS instead of its password, through
Steam's HelpChangeEmail wizard. Two mailboxes are involved: Steam verifies identity
with a code to the CURRENT address (the same first half as the password wizard, hence
_wizard_identity_code), then confirms ownership with a second code sent to the NEW
one. Both therefore have to be readable — an outlook/hotmail new address is read
automatically, anything else prompts.

One account per run, enforced: a single address cannot serve a batch, and pointing
forty accounts at one mailbox would hand whoever holds it the ability to reset every
one of those passwords.

In --db mode a success also repoints steam_accounts.email. Pass
--new-email-password to store the new mailbox's password too — without it the row
keeps the OLD mailbox's password beside the NEW address, which looks usable and is
not.

CAUTION: an email change is not a password change. Whoever controls the address can
reset the Steam password afterwards, and Steam may restrict the account and end
active sessions — so do not run it on a login a customer is currently renting.
The markup past the identity step is not pinned the way the reset-password page is;
a miss dumps the page (chpw_changeemail_*.html) so the real selector can be added
instead of guessed at again.

Usage:
    python steam_change_password.py [accounts.txt] [--force] [--keep-open]
    #   --force           re-do accounts already listed in the result file, and
    #                     ones no customer has held since their last rotation
    #   --force-interval  also rotate one changed in the last 24h (implies --force)
    #   --allow-rented    also rotate one whose rental is still LIVE (locks the
    #                     renter out — say so on purpose)
    #   --new-password P  set this EXACT password on every selected account instead
    #                     of a fresh random one per account. Value is taken verbatim
    #                     (commas/spaces kept). Ignored in --mode email. Reusing one
    #                     password across accounts is a leak-all-at-once risk — meant
    #                     for a targeted reset (usually with --account), not the pool.
    python steam_change_password.py --db --remote --account <login> --mode email \
        --new-email new@outlook.com [--new-email-password <pw>]
    python steam_change_password.py --db [--remote] [--force] [--yes] [--keep-open]
    #   --skip <login>[,<login>...]  exclude these logins from the run (inverse of
    #                                --account); repeatable, comma-separated
    #   --profile <PATH>  reuse ONE existing Chrome profile for every account (also via
    #                     STEAM_CHPW_PROFILE). DEFAULT when no flag is given and it exists:
    #                     ~/fungaming/fungame/steam/chrome_profiles/shared — the profile
    #                     steam_auto_login.py --same-profile uses. Steam is signed out and
    #                     the sign-out VERIFIED before each account (an account is skipped
    #                     as SKIPPED_SHARED_SESSION if it cannot be), and signed out again
    #                     after. Refuses to start while another Chrome has it open.
    #   --profile-dir <DIR>  a persistent profile PER LOGIN under DIR (DIR/<login>): Steam
    #                     remembers each browser as a trusted device → fewer Guard prompts.
    #                     Also via STEAM_CHPW_PROFILE_DIR. Keep DIR private (created 0700).
    #   --no-profile      throwaway profile per account, deleted afterwards.
    python steam_change_password.py --db --remote --account <login>        # shared profile (default)
    python steam_change_password.py --db --remote --profile-dir ~/.steam_chpw_profiles
    python steam_change_password.py --db --remote --skip egrot16122,ywhods4353
    python steam_change_password.py --db [--remote] --repair-db

--drain-requests processes the rotations the Steam dashboard queued. Its "Change
pass" button cannot change a password itself (Steam has no API — only this selenium
flow does), so it records a request; this drains that queue. Fully dashboard-native:
it pulls the pending logins from the Steam dashboard, reads each account's current
credentials from the dashboard (GET /api/accounts/<id>), rotates to a fresh random
password, writes the new one back (POST /api/accounts/<id>/credentials), and reports
done/failed so the dashboard shows the outcome. The rental D1 is NOT involved, so the
rental-specific skips (too-recent / not-rented / re-rented) and --db/--allow-rented do
not apply here. Needs the dashboard's own secrets, from the environment or
TWITCH_DIR/.dev.vars: STEAM_DASHBOARD_URL, STEAM_DASHBOARD_TOKEN, and
STEAM_DASHBOARD_PASSWORD if it uses one. Steam Guard: the code is read automatically
only when the dashboard has the mailbox credentials (email_password or
email_refresh_token/email_client_id) or a MAIL_API_KEY mailbox covers the address;
otherwise you are prompted for it. After a successful change the saved Steam refresh
token is dead (the password change revoked it), so the script clears it and runs one
scan with the new password to capture a fresh token — answering Steam Guard from the
mailbox when it can, else flagging the account for a manual scan from the dashboard.
    python steam_change_password.py --drain-requests

Environment:
    STEAM_CHPW_HEADLESS=1|0  force headless on or off. Default: headless on Linux
                             with no DISPLAY, windowed everywhere else.
    CHROME_BINARY=/path      the browser to drive. Needed on ARM Linux, where no
                             Google Chrome build exists and Chromium is the option.
    CHROMEDRIVER=/path       the driver to use, skipping the download. On Debian the
                             chromium-driver package matches the chromium package,
                             which is the pairing that actually works on ARM.
    STEAM_CHPW_TIMESTAMPS=0  drop the [HH:MM:SS] prefix from every printed line.
                             On by default; the run's date is in the start banner.
    python steam_change_password.py --db --remote --account egrot16122,ywhods4353
"""
import json
import os
import random
import re
import string
import atexit
import shutil
import socket
import signal
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone

from selenium import webdriver
from selenium.webdriver.chrome.service import Service
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.support.ui import WebDriverWait
from selenium.webdriver.support import expected_conditions as EC
from selenium.common.exceptions import StaleElementReferenceException, TimeoutException
from webdriver_manager.chrome import ChromeDriverManager

# Optional: only needed for automatic Steam Guard / email-code reading.
try:
    import asyncio
    import httpx
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    from hotmail.readmail_graph import Hotmail, ReadMailGraph
except Exception:
    ReadMailGraph = None
    Hotmail = None
    httpx = None


# ======================
# OUTPUT
# ======================
# Every line is stamped with the local time it was printed. A sweep runs for hours,
# and most of that is waiting — on a Steam page, on a Chrome launch, on mail that
# arrives when it arrives. An unstamped log says what happened but never when, which
# is the one thing "the code never came" and "it hung somewhere" are questions about.
# The date is printed once per run in the banner, so each line carries only HH:MM:SS.
#
# Done by shadowing print() rather than by moving to logging: the ~130 call sites keep
# their leading-space layout (which is how the per-account lines are indented under the
# `===== [n/N] user =====` header), and nothing has to be rewritten to gain a stamp.
# Output is flushed per line so that `python ... | tee run.log` and `tail -f` show the
# stamps as they happen instead of a block of them whenever the pipe buffer fills.
# STEAM_CHPW_TIMESTAMPS=0 restores bare output.
_print = print
_TIMESTAMPS = os.environ.get("STEAM_CHPW_TIMESTAMPS", "1").strip().lower() not in (
    "0", "false", "no")


def _stamp():
    return datetime.now().strftime("%H:%M:%S")


def print(*args, **kwargs):
    """print(), with the time in front of every line it emits.

    Blank lines are left blank: several messages open with "\n" to space the log,
    and a lone timestamp there would be noise rather than information.
    """
    sep = kwargs.pop("sep", " ")
    kwargs.setdefault("flush", True)
    text = sep.join(str(a) for a in args)
    if not _TIMESTAMPS:
        _print(text, **kwargs)
        return
    prefix = f"[{_stamp()}] "
    _print("\n".join(prefix + ln if ln.strip() else ln
                     for ln in text.split("\n")), **kwargs)


# ======================
# CONFIG
# ======================
INPUT_FILE = "steam_accounts.txt"
STEAM_LOGIN_URL = "https://store.steampowered.com/login/"
# The same Steam sign-in, served by the help site — which is where every other step
# of this flow already runs. It is a fallback rather than the default because the
# store page is the one this login code was written against, but it matters: the two
# are separate hosts and are blocked independently. A network that resets
# store.steampowered.com (an ISP dropping it by SNI is the usual cause) will still
# serve help.steampowered.com, and the run only ever needed the store for this one
# page. Without it a reachable account was reported as "login error".
STEAM_LOGIN_URLS = [STEAM_LOGIN_URL, "https://help.steampowered.com/en/login/"]
STEAM_ACCOUNT_URL = "https://store.steampowered.com/account/"
# Steam routes password changes through the help wizard.
STEAM_CHANGE_PASSWORD_URL = (
    "https://help.steampowered.com/en/wizard/HelpChangePassword?redir=store/account/"
)
# Same wizard family as the password change, and it verifies identity the same way
# (a code to the CURRENT address). What differs is the second half: after the new
# address is submitted, Steam mails a confirmation code to the NEW mailbox, so a
# change-email run needs to read TWO different mailboxes.
STEAM_CHANGE_EMAIL_URL = (
    "https://help.steampowered.com/en/wizard/HelpChangeEmail?redir=store/account/"
)
# Headless is decided per machine, not hardcoded: this runs on a Mac with a screen
# and on a Linux server with none, and Chrome exits immediately if asked to open a
# window where there is no display. Override either way with
# STEAM_CHPW_HEADLESS=1 / =0.
def _want_headless():
    forced = os.environ.get("STEAM_CHPW_HEADLESS", "").strip().lower()
    if forced in ("1", "true", "yes"):
        return True
    if forced in ("0", "false", "no"):
        return False
    # A Linux box with no X or Wayland display cannot show a window at all.
    if sys.platform.startswith("linux"):
        return not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"))
    return False


# Per machine, not hardcoded (see _want_headless above). It was pinned to True for a
# server run, which then forced headless on the Mac too — and headless Chrome crashes
# on macOS ARM ("chromedriver unexpectedly exited"), so a local run could not start a
# browser at all. _want_headless() already returns True on a display-less Linux box
# and False on the Mac; STEAM_CHPW_HEADLESS=1/0 forces it either way for the odd case.
HEADLESS = _want_headless()
GUARD_CODE_WAIT_SEC = 120
GUARD_POLL_INTERVAL_SEC = 3
# Optional file mapping email -> outlook token, so accounts without inline
# refresh_token|client_id columns can still auto-read the verification code.
# Line format: email|email_password|refresh_token|client_id  (same as steam_auto_login).
REFRESH_TOKENS_FILE = "refresh_tokens.txt"

# --- twitch rental DB (Cloudflare D1) integration, enabled with --db ---------
# Reads accounts whose rental is OVER from the twitch project's D1, rotates their
# Steam password, and writes the new (encrypted) password back. Crypto goes
# through _d1crypto.mjs so it byte-matches the worker's encryptSecret; D1 access
# is via `wrangler d1 execute` run in TWITCH_DIR. --remote hits production D1
# (default is the local miniflare D1).
# TWITCH_DIR = '/home/haleserver/fungame/twitch'
# The repo root, derived from this file so the script works from any checkout.
# It was hardcoded to the author's Mac, which meant that on the server .dev.vars was
# never found: ACCOUNT_ENC_KEY and MAIL_API_KEY silently came back empty unless they
# happened to be exported. TWITCH_DIR still overrides, for an unusual layout.
TWITCH_DIR = os.environ.get("TWITCH_DIR") or os.path.dirname(
    os.path.dirname(os.path.abspath(__file__)))
D1_DB_NAME = "fungaming_rentals"
_ENC_HELPER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_d1crypto.mjs")


def generate_password(length=14):
    """Generate a strong random password unlikely to be flagged as common."""
    alphabet = string.ascii_letters + string.digits + "!@#$%^&*"
    while True:
        pwd = "".join(random.choice(alphabet) for _ in range(length))
        if (any(c.islower() for c in pwd) and any(c.isupper() for c in pwd)
                and any(c.isdigit() for c in pwd) and any(c in "!@#$%^&*" for c in pwd)):
            return pwd


def load_accounts(path):
    """Parse accounts into dicts (steam_user, steam_pass, email, refresh_token,
    client_id). Two line formats are accepted:

      - PIPE (steam_register_v2 result):
          index|email|hotmail_pass|steam_user|steam_pass|country[|refresh_token|client_id]
        -> steam_user=field 4, steam_pass=field 5, email=field 2.
      - DASH (steam-credentials only):
          steam_user----steam_pass[----email]
        -> steam_user=field 1, steam_pass=field 2, email=field 3 if present.

    Blank/#-comment lines are skipped; deduped by steam_user."""
    accounts, seen = [], set()
    if not os.path.exists(path):
        return accounts
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            if "|" in line:
                p = [x.strip() for x in line.split("|")]
                if len(p) < 5:
                    continue
                acc = {
                    "email": p[1],
                    # Field 3 is the mailbox password. Carried now because a
                    # non-Microsoft mailbox is read by signing into its webmail,
                    # which needs it.
                    "email_pass": p[2] if len(p) > 2 else "",
                    "steam_user": p[3],
                    "steam_pass": p[4],
                    "refresh_token": p[6] if len(p) > 6 else "",
                    "client_id": p[7] if len(p) > 7 else "",
                }
            elif "----" in line:
                p = [x.strip() for x in line.split("----")]
                if len(p) < 2:
                    continue
                acc = {
                    "email": p[2] if len(p) > 2 else "",
                    # Field 4 is the MAILBOX password (field 2 is Steam's). Notes
                    # are glued onto it in that file, hence the trim.
                    "email_pass": _clean_mail_pass(p[3]) if len(p) > 3 else "",
                    "steam_user": p[0],
                    "steam_pass": p[1],
                    "refresh_token": "",
                    "client_id": "",
                }
            else:
                continue
            if not acc["steam_user"] or not acc["steam_pass"]:
                continue
            if acc["steam_user"] in seen:
                continue
            seen.add(acc["steam_user"])
            accounts.append(acc)
    return accounts


def _find_tokens_file(file_path):
    """Where the tokens file actually is, or "".

    REFRESH_TOKENS_FILE is a bare name, so it used to resolve against the current
    directory alone: a file sitting in scripts/ was invisible to the usual run from
    the repo root, and the only symptom was every outlook mailbox falling back to
    the manual prompt. Same fix as .dev.vars — look beside the script and in the
    repo as well as in the directory the run happens to start from.
    """
    if os.path.isabs(file_path):
        return file_path if os.path.exists(file_path) else ""
    here = os.path.dirname(os.path.abspath(__file__))
    for folder in (os.getcwd(), here, TWITCH_DIR, os.path.join(TWITCH_DIR, "scripts")):
        candidate = os.path.join(folder, file_path)
        if os.path.exists(candidate):
            return candidate
    return ""


def load_refresh_tokens(file_path=REFRESH_TOKENS_FILE):
    """Load outlook tokens keyed by lowercased email from a
    'email|email_pass|refresh_token|client_id' file. Returns {email: (rt, ci)}."""
    tokens = {}
    file_path = _find_tokens_file(file_path)
    if not file_path:
        return tokens
    with open(file_path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            p = line.split("|")
            if len(p) < 4:
                continue
            email, rt, ci = p[0].strip().lower(), p[2].strip(), p[3].strip()
            if email and rt and ci:
                tokens[email] = (rt, ci)
    return tokens


def _load_enc_key():
    """ACCOUNT_ENC_KEY from the environment, else from TWITCH_DIR/.dev.vars."""
    if os.environ.get("ACCOUNT_ENC_KEY"):
        return os.environ["ACCOUNT_ENC_KEY"]
    path = os.path.join(TWITCH_DIR, ".dev.vars")
    if os.path.exists(path):
        for line in open(path, "r", encoding="utf-8"):
            m = re.match(r"\s*(?:export\s+)?ACCOUNT_ENC_KEY\s*=\s*(.+)", line)
            if m:
                return m.group(1).strip().strip('"').strip("'")
    return ""


# /api/read-code reads mailboxes over Microsoft Graph, so it can only ever help
# for Microsoft-hosted addresses. Most of the pool is on other providers, where a
# call would just burn time and rate limit before failing. Extend this tuple if
# more Microsoft domains show up (live.com, msn.com...).
GRAPH_MAIL_DOMAINS = ("outlook.com", "hotmail.com")

# How many of the newest Outlook messages to look through for a code.
#
# This NARROWS the window rather than widening it. /api/read-code's 'code' mode
# defaults to numEmails = 5 and answers with `emails.find(e => e.code)` — the newest
# of FIVE messages carrying a code — so a Steam mail from a request several minutes
# old could be handed back as though it were the fresh one. Steam codes are
# single-use, so submitting a stale one burns the attempt.
#
# Two: deep enough for the one interloper that actually happens (a newsletter or a
# receipt landing on top of the verification mail), shallow enough that a code from
# an earlier request is out of reach. Matches WEBMAIL_SCAN_DEPTH's intent on the
# other mailbox path.
#
# The endpoint caps this at READ_CODE_MAX_SCAN = 10 on its side, so raising it here
# past that silently does nothing.
MAIL_API_SCAN_DEPTH = 2


def _is_graph_mailbox(email):
    """True if this address is one the mail API can actually read."""
    domain = str(email or "").rsplit("@", 1)[-1].strip().lower()
    return domain in GRAPH_MAIL_DOMAINS


def _can_use_mail_api(acc):
    """Whether it is worth calling /api/read-code for this account at all."""
    if _mail_auth_is_broken() or _mail_is_unknown(acc.get("email")):
        return False
    return bool(_load_mail_api_key()) and _is_graph_mailbox(acc.get("email"))


def _load_mail_api_key():
    """MAIL_API_KEY from the environment, else from TWITCH_DIR/.dev.vars.

    Same lookup as _load_enc_key so the key lives in one gitignored place rather
    than being pasted into this file."""
    if os.environ.get("MAIL_API_KEY"):
        return os.environ["MAIL_API_KEY"]
    path = os.path.join(TWITCH_DIR, ".dev.vars")
    if os.path.exists(path):
        for line in open(path, "r", encoding="utf-8"):
            m = re.match(r"\s*(?:export\s+)?MAIL_API_KEY\s*=\s*(.+)", line)
            if m:
                return m.group(1).strip().strip('"').strip("'")
    return ""


# An auth failure from the mail API is not transient, and it is identical for every
# account in the run. Recorded once so nothing waits 120 seconds for a key that will
# keep being refused, three accounts in a row.
# One refused call used to disable mail reading for the WHOLE run, for every
# remaining account, and the per-account log then blamed the mailbox. That is right
# for a key that is genuinely wrong — no amount of waiting fixes it — and wrong for
# the thing that actually happens: a single 403 from Cloudflare's bot protection, or
# a blip on one request, poisoning another fifty accounts whose mailboxes are fine.
#
# So it takes three strikes, and any successful read clears them. A wrong key still
# latches almost immediately (three accounts in, seconds apart); a blip no longer
# takes the run down with it.
MAIL_AUTH_STRIKES = 3
_MAIL_AUTH_FAILED = {"hit": False, "strikes": 0}


def _mail_auth_is_broken():
    return _MAIL_AUTH_FAILED["hit"]


def _note_mail_auth_ok():
    """A read went through, so whatever refused the last one was not the key."""
    if _MAIL_AUTH_FAILED["strikes"]:
        _MAIL_AUTH_FAILED["strikes"] = 0


def _note_mail_auth_failure(detail):
    if _MAIL_AUTH_FAILED["hit"]:
        return
    _MAIL_AUTH_FAILED["strikes"] += 1
    strikes = _MAIL_AUTH_FAILED["strikes"]
    if strikes < MAIL_AUTH_STRIKES:
        print(f"  !  mail code API refused that call ({detail}). Strike "
              f"{strikes}/{MAIL_AUTH_STRIKES} — still trying, a single refusal is "
              f"usually a blip rather than a bad key.")
        return
    _MAIL_AUTH_FAILED["hit"] = True
    url = os.environ.get("MAIL_API_URL", "https://poe-mail.fungamingvn.workers.dev/api/read-code")
    print(f"  x  mail code API refused the key ({detail}). Not retrying: this is not "
          f"a timing problem.")
    print(f"     Two causes look the same from here —")
    print(f"       1. MAIL_API_KEY does not match that worker's secret;")
    print(f"       2. /api/read-code is not deployed, and an unknown route on that")
    print(f"          worker answers 401 as well.")
    print(f"     Tell them apart with a request for a route that must exist:")
    print(f"       curl -s -o /dev/null -w '%{{http_code}}\\n' {url}")
    print(f"     Until it is fixed, codes have to be typed in by hand.")


# A 404 from the endpoint means that mailbox is not one the worker can open: it has
# no saved credentials for the address and the account carries no refreshToken. Like
# the 401 above this is a standing fact, not a timing problem — but it is per MAILBOX
# rather than per run, since the next account's mailbox may well be saved. Without
# this, poll_new_code asked the same question every 3 seconds for the full two
# minutes, printed the same 404 forty times, and only then fell through to the manual
# prompt. Now the first 404 ends the wait and says what would fix it.
_MAIL_UNKNOWN = set()


def _mail_is_unknown(email):
    return (email or "").strip().lower() in _MAIL_UNKNOWN


def _note_mail_unknown(email, detail):
    addr = (email or "").strip().lower()
    if addr in _MAIL_UNKNOWN:
        return
    _MAIL_UNKNOWN.add(addr)
    print(f"  x  the mail API does not have {email} ({detail}).")
    print(f"     Not retrying it: no amount of waiting saves a mailbox the worker")
    print(f"     cannot open. Give it one of these and it reads automatically —")
    print(f"       1. save the mailbox on the mail worker (its /mail admin UI), or")
    print(f"       2. put refresh_token|client_id for it in {REFRESH_TOKENS_FILE}")
    print(f"          (line: email|email_password|refresh_token|client_id).")


def _newest_code_of(emails):
    """The code from the newest message that carries one, or "".

    Newest-first is the order the endpoint returns: it slices Microsoft Graph's
    message list, which is newest-first, and each entry carries its own extracted
    `code`. There is no timestamp in the payload to re-sort by, so this trusts that
    order — the same order 'code' mode itself walks to pick its single answer.
    """
    for msg in emails or []:
        code = str(msg.get("code") or "").strip()
        if code:
            return code
    return ""


def _read_code_api(acc):
    """One call to the fungamingtool /api/read-code endpoint.

    Reads the newest MAIL_API_SCAN_DEPTH messages and returns the first code among
    them, or "" if there is none / the call fails. Credentials are optional: with
    refresh_token+client_id it reads statelessly, otherwise the server looks the
    account up by email — which is what makes this work in --db mode, where D1
    stores no outlook tokens.
    """
    # Guard here too, not just at the call sites, so no future caller can leak a
    # non-Microsoft mailbox into a pointless Graph lookup.
    if not _is_graph_mailbox(acc.get("email")):
        return ""
    key = _load_mail_api_key()
    if not key:
        return ""
    os.environ["MAIL_API_KEY"] = key
    try:
        from mail_code_client import read_full
    except Exception as e:
        print(f"  mail_code_client unavailable: {e}")
        return ""
    try:
        emails = read_full(acc.get("email", ""),
                           acc.get("refresh_token") or None,
                           acc.get("client_id") or None,
                           num_emails=MAIL_API_SCAN_DEPTH) or []
        # The call went through, whatever it found — so a refusal on an earlier
        # account was not the key, and its strikes should not count towards the latch.
        _note_mail_auth_ok()
        # Deliberately no fall back to 'code' mode when the window holds nothing:
        # that mode scans five messages, so falling back would quietly restore the
        # very reach this is here to cut. Nothing in the two newest means the code
        # has not arrived yet, which is what poll_new_code() is for.
        return _newest_code_of(emails)
    except Exception as e:
        text = str(e)
        if "401" in text or "403" in text or "unauthor" in text.lower():
            _note_mail_auth_failure(text)
        elif "404" in text or "not found" in text.lower():
            _note_mail_unknown(acc.get("email"), text)
        else:
            print(f"  [{acc.get('steam_user')}] read-code API: {e}")
        return ""


# --- Roundcube webmail (qinianstm.com and the other non-Microsoft hosts) ------
# Most of this pool's mailboxes are NOT Microsoft. @qinianstm.com is served by
# Roundcube at mail.qisteam.com, which Graph cannot read — so every rotation on
# those accounts fell through to the manual prompt, which is also the reason an
# unattended run could not touch them.
#
# scripts/open_qisteam_mail.py already signs into that webmail, reads the newest
# messages and labels each one using src/lib/steamcode.js's classifier, so it is
# imported rather than reimplemented here.
WEBMAIL_TIMEOUT_SEC = 40
WEBMAIL_SCAN_DEPTH = 3
# An idle check is now one in-page JavaScript call, so it can run at roughly the
# pace of the Graph endpoint. It was 8s when every check cost a page load plus three
# message opens — and with that ~20s of work on top, a code took minutes to notice.
WEBMAIL_POLL_INTERVAL_SEC = 4

_QMAIL = None


def _qmail():
    """The open_qisteam_mail module, imported on first use, or None.

    Imported lazily and by path because this file exists in two places (repo root
    and scripts/) with different working directories, and because a missing
    selenium/webdriver install should only matter to a run that actually needs a
    webmail mailbox.
    """
    global _QMAIL
    if _QMAIL is not None:
        return _QMAIL or None
    here = os.path.dirname(os.path.abspath(__file__))
    for folder in (here, os.path.join(here, "scripts"), os.path.join(TWITCH_DIR, "scripts")):
        if not os.path.exists(os.path.join(folder, "open_qisteam_mail.py")):
            continue
        try:
            if folder not in sys.path:
                sys.path.insert(0, folder)
            import importlib
            _QMAIL = importlib.import_module("open_qisteam_mail")
            return _QMAIL
        except Exception as err:
            print(f"  webmail reader unavailable ({err})")
            break
    _QMAIL = False
    return None


def _clean_mail_pass(value):
    """Mailbox password with any note glued to its tail removed.

    steam_accounts.txt really does hold "131641-> day 2 1 tuan"; the note is not
    part of the password. Delegated to open_qisteam_mail so both parse that file
    the same way.
    """
    module = _qmail()
    if module:
        return module.clean_secret(value)
    return re.split(r"(\s|->|\u2192|\uff08|\(|,|;)", str(value or ""), 1)[0].strip()


def _webmail_url(email):
    """The webmail that serves this address, or "".

    The domain map lives in open_qisteam_mail.DOMAIN_HOSTS so the two cannot
    disagree about which host serves which domain.
    """
    module = _qmail()
    if not module:
        return ""
    domain = str(email or "").rsplit("@", 1)[-1].strip().lower()
    host = module.DOMAIN_HOSTS.get(domain, "")
    return f"http://{host}/" if host else ""


def _can_use_webmail(acc):
    """Whether this account's mailbox can be read over its webmail."""
    return bool(_webmail_url(acc.get("email")) and acc.get("email_pass"))


def _pick_code(purposes, want, label=""):
    """The code this step needs, out of the classifier's per-mail verdicts.

    `want` is 'credential_change' for the wizards — Steam's own mail says "the code
    you need to change your Steam login credentials" — and 'login' for a Guard
    prompt during sign-in.

    Falling back to ANY extracted code is deliberate, and is the one place this
    script parts company with the renter-facing endpoint. pickLoginCode refuses a
    credential-change code because handing one to a RENTER is an account transfer;
    here the operator owns the account and that code is precisely what the wizard is
    asking for. What the mail was labelled is printed either way, so a surprise is
    visible rather than silent.
    """
    for entry in purposes:
        if entry.get("code") and entry.get("purpose") == want:
            return entry["code"]
    for entry in purposes:
        if entry.get("code"):
            if label:
                print(f"  [{label}] using a code labelled '{entry.get('purpose')}' "
                      f"(wanted '{want}')")
            return entry["code"]
    return ""


class _WebmailSession:
    """A signed-in Roundcube session that can be re-read for new codes.

    Held open across a poll on purpose: signing in costs a browser launch, and
    relaunching Chrome every few seconds would take longer than a Steam code stays
    valid.
    """

    def __init__(self, acc):
        self.acc = acc
        self.label = acc.get("steam_user") or acc.get("email") or "?"
        self.url = _webmail_url(acc.get("email"))
        self.driver = None
        # Highest uid seen. Everything above it is mail that arrived since.
        self.baseline_uid = 0

    def open(self):
        module = _qmail()
        if not (module and self.url and self.acc.get("email_pass")):
            return False
        try:
            # Registered here because open_qisteam_mail builds this one: without it
            # the per-account browser that is NOT the Steam one would be invisible to
            # close_all_drivers().
            self.driver = _register_driver(module.create_driver(True, WEBMAIL_TIMEOUT_SEC))
            ok, detail = module.open_mailbox(
                self.driver,
                self.url,
                {"email": self.acc["email"], "password": self.acc["email_pass"]},
                WEBMAIL_TIMEOUT_SEC,
            )
        except Exception as err:
            print(f"  [{self.label}] webmail session failed: {err}")
            self.close()
            return False
        if not ok:
            print(f"  [{self.label}] webmail sign-in failed: {detail}")
            self.close()
            return False
        print(f"  [{self.label}] signed into {self.url} as {self.acc['email']}")
        return True

    def _uids(self):
        """Message uids on the listing, refreshing in place when possible."""
        module = _qmail()
        if not module.on_message_list(self.driver):
            # Only when the browser is somewhere else — reading a message leaves it
            # on that message — because this is a full page load.
            module.goto_inbox(self.driver, self.url)
            try:
                WebDriverWait(self.driver, WEBMAIL_TIMEOUT_SEC).until(
                    lambda d: module.on_message_list(d))
            except Exception:
                return []
        else:
            # Roundcube's own "check mail", so the list updates without navigating.
            module.check_new_mail(self.driver)
            time.sleep(1.2)
        return module.row_uids(self.driver)

    def mark_baseline(self):
        """Remember the newest message, so later reads know what "new" means.

        Cheaper and stricter than snapshotting the code text: comparing codes cannot
        tell a resent identical code from a stale one, whereas a uid only ever goes
        up. It also means the snapshot costs one inbox load instead of opening the
        three newest messages.
        """
        uids = self._uids()
        self.baseline_uid = max(uids) if uids else 0
        return self.baseline_uid

    def read_new(self, want):
        """The code from a message that arrived AFTER the baseline, or "".

        The idle case — nothing new yet — is the one that runs over and over while
        waiting for Steam, so it costs exactly one JavaScript call: refresh the list,
        compare the highest uid, return. No page loads, no message opens, no
        classifier subprocess. Only a genuinely new message is opened, and only the
        new ones, newest first.

        This is what took five minutes before: every poll reloaded the inbox AND
        re-opened the three newest messages (a page load each) and spawned node to
        classify mail it had already classified, so one "has it arrived?" check cost
        the better part of half a minute.
        """
        module = _qmail()
        if not (module and self.driver):
            return ""
        try:
            uids = self._uids()
            fresh = sorted((u for u in uids if u > self.baseline_uid), reverse=True)
            if not fresh:
                return ""

            mails = []
            for uid in fresh[:WEBMAIL_SCAN_DEPTH]:
                mails.append(module.read_email(self.driver, self.url, uid, 1500))
            # Raised only after the new mail has actually been read, so a crash
            # mid-read does not silently skip the message carrying the code.
            self.baseline_uid = max(fresh[0], self.baseline_uid)
            verdict = module.classify_codes(mails, len(mails))
        except Exception as err:
            print(f"  [{self.label}] webmail read failed: {err}")
            return ""
        return _pick_code(verdict.get("purposes", []), want, self.label)

    def close(self):
        if self.driver is not None:
            close_driver(self.driver)
            self.driver = None


def _mail_session(acc):
    """The account's webmail browser, opened on first use and then reused.

    Cached on the account dict because a single rotation reads the mailbox at least
    twice — a snapshot before the code is sent, then polling until it arrives — and
    each sign-in costs a Chrome launch of twenty to thirty seconds. Opening one per
    read is what made the run appear to hang after "entered credentials".

    Returns None when this account has no readable webmail, or the sign-in failed.
    A failed open is remembered so every later read does not retry it.
    """
    if "_mail" in acc:
        return acc["_mail"]
    session = _WebmailSession(acc)
    acc["_mail"] = session if session.open() else None
    return acc["_mail"]


def close_mail_session(acc):
    """Shuts the webmail browser for this account. Safe to call more than once."""
    session = acc.pop("_mail", None)
    if session is not None:
        session.close()


def _read_code_webmail(acc, want):
    """The pre-send snapshot for a webmail mailbox.

    Records where the mailbox is up to and returns "" rather than a code: every
    caller uses this value only to recognise a LATER arrival, and for webmail that
    comparison is done on uid instead. Which also makes the snapshot one page load
    rather than four.
    """
    session = _mail_session(acc)
    if not session:
        return ""
    newest = session.mark_baseline()
    print(f"  [{session.label}] watching {acc['email']} for mail newer than #{newest}")
    return ""


def _can_read_code(acc):
    """Whether this account's code can be read without a human."""
    return _can_use_mail_api(acc) or _can_use_webmail(acc)


def _read_code(acc, want="credential_change"):
    """The newest usable code for this account, from whichever mailbox it has."""
    if _can_use_mail_api(acc):
        return _read_code_api(acc)
    if _can_use_webmail(acc):
        return _read_code_webmail(acc, want)
    return ""


def _no_mailbox_reason(acc):
    """Why this account's code cannot be read automatically, for the log."""
    email = acc.get("email") or "(no address)"
    # These two are about the RUN, not the mailbox, and they used to fall through to
    # the catch-all below — which sent the operator looking at a mailbox that was
    # perfectly readable. Named first, because they also explain every other account
    # in the run reporting the same thing.
    if _mail_auth_is_broken():
        return (f"the mail code API refused this run's key {MAIL_AUTH_STRIKES}× — not "
                f"{email}'s fault, and every account after this one will say the same. "
                f"Check MAIL_API_KEY against the mail worker's secret")
    if _is_graph_mailbox(email) and not _load_mail_api_key():
        return (f"no MAIL_API_KEY found (looked in the environment and "
                f"{os.path.join(TWITCH_DIR, '.dev.vars')}), so {email} cannot be read")
    if _mail_is_unknown(email):
        return (f"the mail API has no credentials for {email} — save that mailbox on "
                f"the mail worker, or give it refresh_token|client_id")
    if _webmail_url(email) and not acc.get("email_pass"):
        return f"{email} has no mailbox password on record — cannot read its webmail"
    if not _webmail_url(email) and not _is_graph_mailbox(email):
        return f"{email} is neither outlook/hotmail nor a known webmail host"
    return f"{email} cannot be read automatically"


def poll_new_code(acc, before_code, max_wait=GUARD_CODE_WAIT_SEC,
                  poll_interval=GUARD_POLL_INTERVAL_SEC, want="credential_change"):
    """Wait for a code that is NOT the one already sitting in the mailbox.

    /api/read-code returns "the newest email carrying a code" with no timestamp,
    so a plain call can hand back the code from a PREVIOUS request. Steam codes
    are single-use, so submitting a stale one just burns the attempt and fails
    confusingly. Snapshotting before the send and waiting for a change is what
    makes this reliable."""
    if _can_use_mail_api(acc):
        deadline = time.time() + max_wait
        while time.time() < deadline:
            code = _read_code_api(acc)
            if code and code != before_code:
                return code
            # A refused key will still be refused in three seconds, and a mailbox
            # the worker does not have will still be missing.
            if _mail_auth_is_broken() or _mail_is_unknown(acc.get("email")):
                return ""
            time.sleep(poll_interval)
        return ""

    # Webmail: the session the snapshot already opened, re-read until something new
    # shows up. Left open afterwards — the wizard reads it again for the next step,
    # and main() closes it when the account is done.
    if _can_use_webmail(acc):
        session = _mail_session(acc)
        if not session:
            return ""
        deadline = time.time() + max_wait
        while time.time() < deadline:
            # before_code is unused on this path: "newer than the baseline uid" is a
            # stronger test than "different text", since a resent identical code
            # would pass the second and fail the first for the right reason.
            code = session.read_new(want)
            if code:
                return code
            time.sleep(max(poll_interval, WEBMAIL_POLL_INTERVAL_SEC))
    return ""


# ── browser lifetime ──────────────────────────────────────────────────────────
# Every driver this script opens is registered here with the throwaway profile it
# was given, so no path can leave one running.
#
# A sweep opens TWO browsers per account — Steam and the mailbox — and each holds a
# few hundred MB. A crashed tab, an exception before the `finally`, or the second
# mailbox a change-email run opens used to leave one alive; six accounts later that
# is a dozen Chromes and the next tab dies with "tab crashed", which is the symptom
# rather than the cause.
_LIVE_DRIVERS = {}


def _register_driver(driver, profile_dir=None):
    """Record a driver so close_all_drivers() can reach it."""
    if driver is not None:
        _LIVE_DRIVERS[id(driver)] = (driver, profile_dir)
    return driver


def _children_of(pid):
    """Direct child PIDs of `pid` (pgrep -P works on macOS and Linux)."""
    try:
        out = subprocess.run(["pgrep", "-P", str(pid)], capture_output=True, text=True).stdout
    except Exception:
        return []
    return [int(p) for p in out.split() if p.strip().isdigit()]


def _alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _kill_chrome_of(driver_pid):
    """Kill the Chrome(s) a chromedriver started, then the chromedriver. Never raises.

    Only children of OUR chromedriver are touched — never a Chrome found by name — so
    the user's own browser and other tools' windows are safe. SIGTERM first so Chrome
    can flush the profile, SIGKILL for anything still there after a few seconds.
    """
    try:
        # The PID may already have been reused by an unrelated process once this
        # chromedriver exited — only act on it while it is still a chromedriver.
        try:
            comm = subprocess.run(["ps", "-o", "comm=", "-p", str(driver_pid)],
                                  capture_output=True, text=True).stdout.strip()
        except Exception:
            comm = ""
        if "chromedriver" not in comm.lower():
            return
        targets = _children_of(driver_pid)
        for sig in (signal.SIGTERM, signal.SIGKILL):
            for pid in targets + [driver_pid]:
                try:
                    os.kill(pid, sig)
                except (ProcessLookupError, PermissionError):
                    pass
            deadline = time.time() + 4
            while time.time() < deadline and any(_alive(p) for p in targets):
                time.sleep(0.25)
            if not any(_alive(p) for p in targets):
                break
    except Exception:
        pass


def close_driver(driver):
    """Quit a driver and delete its profile. Never raises.

    quit(), never close(): close() disposes of one tab and leaves the browser and
    its chromedriver running, which is precisely how they accumulate.
    """
    if driver is None:
        return
    _, profile_dir = _LIVE_DRIVERS.pop(id(driver), (None, None))
    try:
        driver_pid = driver.service.process.pid
    except Exception:
        driver_pid = None
    try:
        driver.quit()
    except Exception as err:
        # A crashed tab often takes quit() down with it. Worth saying — a browser
        # that would not close is worth knowing about — but never worth stopping for.
        print(f"  (browser did not close cleanly: {str(err).splitlines()[0][:80]})")
    # quit() can fail on a hung session and leave Chrome running. On the shared profile
    # that one leftover blocked every later account ("profile in use"), so make sure
    # nothing launched by this chromedriver survives.
    if driver_pid:
        _kill_chrome_of(driver_pid)
    if profile_dir:
        # A fresh temp profile per driver, and nothing removed them: a long sweep
        # left one directory per browser behind.
        shutil.rmtree(profile_dir, ignore_errors=True)


def close_all_drivers():
    """Close every browser this process still has open."""
    for driver, _ in list(_LIVE_DRIVERS.values()):
        close_driver(driver)


# The backstop: whatever ends the run — an unhandled exception, Ctrl+C, a sys.exit
# deep inside a wizard — the browsers go with the process instead of outliving it.
atexit.register(close_all_drivers)


# ── "not twice within a day" ──────────────────────────────────────────────────
# Rotating a password costs a Steam Guard email and invalidates whatever the last
# run recorded, so an account rotated in the last 24 hours is left alone.
#
# A ROLLING 24 hours, not "the same calendar day": a calendar rule would let an
# account rotated at 23:50 be rotated again at 00:10, twenty minutes later, which is
# exactly the double rotation this exists to prevent. It also means no timezone
# arithmetic — an interval is the same length everywhere, whereas "today" is not.
MIN_ROTATION_INTERVAL_HOURS = 24
MIN_ROTATION_INTERVAL_SEC = MIN_ROTATION_INTERVAL_HOURS * 3600

# Applied to steam_accounts in the selection query.
TOO_RECENT_SQL = (
    f" AND (sa.password_changed_at IS NULL"
    f" OR sa.password_changed_at <= strftime('%s', 'now') - {MIN_ROTATION_INTERVAL_SEC})"
)

# A rotation is only worth doing if somebody has actually been given the password
# since it was last set. An account that was rotated yesterday and has sat in the
# pool ever since has been handed to nobody: its password is as private as it was
# the moment it was written, and changing it again buys nothing while costing a
# Steam Guard email, a browser session and a fresh chance for the DB write to fail.
#
# "Has been given" is `paid_at`, not `expires_at`: fulfilment is when the customer
# receives the credentials, so any paid order newer than the rotation means someone
# holds that password. Reading it that way also catches a rental that ended in a
# refund or a cancellation, where expires_at says nothing useful — the customer had
# the login all the same.
NOT_HELD_SINCE_SQL = (
    " AND (sa.password_changed_at IS NULL"
    " OR EXISTS (SELECT 1 FROM orders x WHERE x.account_id = sa.id"
    "            AND x.paid_at IS NOT NULL AND x.paid_at > sa.password_changed_at))"
)


def hours_until_rotatable(epoch):
    """Hours left before this account may be rotated again, or 0 if it may now."""
    if not epoch:
        return 0.0
    try:
        age = time.time() - int(epoch)
    except (TypeError, ValueError):
        return 0.0
    return max(0.0, (MIN_ROTATION_INTERVAL_SEC - age) / 3600.0)


def format_wait(hours):
    """A wait a human can act on. Sub-hour waits in minutes, because "0.0h" reads
    as "now" — which is the opposite of what it means."""
    if hours >= 1:
        return f"{hours:.1f}h"
    return f"{max(1, round(hours * 60))} min"


def rotated_recently(epoch):
    """True if this timestamp is inside the last MIN_ROTATION_INTERVAL_HOURS."""
    return hours_until_rotatable(epoch) > 0


def rotated_recently_in_db(db_id, remote):
    """Re-read from the database, for the check made just before touching Steam.

    Selection happens up front but a run takes minutes per account, so another
    machine — the server copy of this script — can rotate one in the meantime. The
    database is the only thing both copies share, which is why the timestamp lives
    there rather than in a result file.

    Returns hours remaining (0 when it may be rotated).
    """
    rows = _d1(f"SELECT password_changed_at FROM steam_accounts WHERE id = {int(db_id)}", remote)
    return hours_until_rotatable(rows[0].get("password_changed_at")) if rows else 0.0


def rotated_recently_in_file(path, steam_user):
    """File mode has no database, so the result file's own timestamps decide.

    Only OK rows count: a SKIPPED or failed attempt did not change anything, so it
    must not block a retry. Timestamps are written by record() as local time, which
    is what they are parsed back as — no conversion, and none needed.

    Returns hours remaining (0 when it may be rotated).
    """
    if not os.path.exists(path):
        return 0.0
    newest = 0
    for line in open(path, "r", encoding="utf-8"):
        parts = line.strip().split("|")
        if len(parts) < 6 or parts[0] != steam_user or not parts[4].startswith("OK"):
            continue
        try:
            when = datetime.strptime(parts[5], "%Y-%m-%d %H:%M:%S")
        except ValueError:
            continue
        newest = max(newest, int(when.timestamp()))
    return hours_until_rotatable(newest)


def _crypto(mode, value, key):
    """enc/dec a value via the Node WebCrypto helper (matches the worker)."""
    r = subprocess.run(
        ["node", _ENC_HELPER, mode, value], cwd=TWITCH_DIR,
        capture_output=True, text=True, env={**os.environ, "ACCOUNT_ENC_KEY": key})
    if r.returncode != 0:
        raise RuntimeError(f"crypto {mode} failed: {(r.stderr or '').strip()}")
    return r.stdout


def _d1(sql, remote):
    """Run one SQL statement against the D1 DB via wrangler (in TWITCH_DIR).
    Returns the result rows (list of dicts) for SELECTs."""
    cmd = ["npx", "wrangler", "d1", "execute", D1_DB_NAME,
           "--remote" if remote else "--local", "--json", "--command", sql]
    r = subprocess.run(cmd, cwd=TWITCH_DIR, capture_output=True, text=True)
    if r.returncode != 0:
        detail = (r.stderr or "").strip()
        # With --json, wrangler writes the *actionable* error (e.g. "set
        # CLOUDFLARE_API_TOKEN ...") to stdout as JSON, while stderr only carries
        # the terse status line. Surface the stdout text too, so the caller sees
        # what to actually do instead of a bare "400 Bad Request".
        try:
            j = json.loads(r.stdout)
            node = j[0] if isinstance(j, list) and j else j
            txt = (node.get("error") or {}).get("text") if isinstance(node, dict) else None
            if txt:
                detail = f"{detail} | {txt}".strip(" |")
        except Exception:
            pass
        raise RuntimeError(f"wrangler d1 failed: {detail[:500]}")
    try:
        data = json.loads(r.stdout)
    except Exception:
        return []
    block = data[0] if isinstance(data, list) else data
    return block.get("results", []) if isinstance(block, dict) else []


def _decrypt_mail_pass(row, key):
    """The row's mailbox password, or "" — never fatal.

    Needed to read a non-Microsoft mailbox over its webmail. A row without one, or
    one that will not decrypt, simply falls back to the manual prompt: losing the
    automatic code read is a nuisance, whereas skipping the account would leave a
    stale password in the rental pool.
    """
    enc = row.get("email_password_enc") or ""
    if not enc:
        return ""
    try:
        return _crypto("dec", enc, key)
    except Exception as err:
        print(f"  [{row.get('login')}] mailbox password decrypt failed: {err}")
        return ""


def load_accounts_from_db(remote, key, force=False, force_all=False):
    """Accounts whose rental is OVER — status 'available' with an expired order —
    decrypted for login. Returns account dicts with db_id + last_expired.

    Two kinds of account are left out. One rotated within the last
    MIN_ROTATION_INTERVAL_HOURS (unless --force-interval): each rotation costs a Steam
    Guard email and invalidates the password the previous run recorded, so doing it
    twice inside a day is waste at best and a lockout at worst. And one nobody has
    been given since its last rotation (unless --force): see NOT_HELD_SINCE_SQL —
    a password no customer has ever seen does not need replacing."""
    sql = ("SELECT sa.id AS id, sa.login AS login, sa.password_enc AS password_enc, "
           "sa.email AS email, sa.email_password_enc AS email_password_enc, "
           "sa.password_changed_at AS password_changed_at, "
           "MAX(o.expires_at) AS last_expired "
           "FROM steam_accounts sa "
           "JOIN orders o ON o.account_id = sa.id AND o.status = 'expired' "
           # Steam only. This drives Steam's own change-password wizard and reads a
           # Steam Guard code out of the mailbox; an Xbox account
           # (migrations/0023_account_type.sql) has neither, so including one would
           # fail its login and burn a run slot for nothing.
           "WHERE sa.account_type = 'steam' "
           f"AND sa.status = 'available'{'' if force else TOO_RECENT_SQL}"
           f"{'' if force_all else NOT_HELD_SINCE_SQL} "
           "GROUP BY sa.id "
           # Most recently released rental first. The password of an account whose
           # renter left an hour ago is the one still fresh in somebody's hands, so
           # it is the one worth changing first — and if a sweep is cut short (a
           # browser dies, the machine sleeps, someone Ctrl-Cs it), what got done is
           # the recent leavers rather than an arbitrary slice by account id.
           # NULLs sort last under DESC in SQLite, which is where an unknown release
           # time belongs.
           "ORDER BY last_expired DESC")
    accounts = []
    for r in _d1(sql, remote):
        enc = r.get("password_enc") or ""
        try:
            pw = _crypto("dec", enc, key) if enc else ""
        except Exception as e:
            print(f"  [{r.get('login')}] decrypt failed: {e}")
            continue
        if not pw:
            continue
        accounts.append({
            "db_id": r.get("id"),
            "steam_user": r.get("login"),
            "steam_pass": pw,
            "email": r.get("email") or "",
            "email_pass": _decrypt_mail_pass(r, key),
            "refresh_token": "",
            "client_id": "",
            "last_expired": r.get("last_expired"),
            "rotated_at": r.get("password_changed_at"),
        })
    return accounts


def update_db_password(db_id, new_pass, remote, key):
    """Store the rotated password and return the account to the rental pool.

    The status flip is guarded in SQL: an account still held by an ACTIVE rental
    keeps whatever status it has, so rotating a password can never hand the same
    login out to a second customer while the first one still holds it. (That
    matters for --account, which loads accounts regardless of status.)

    The b64url ciphertext is quote-safe so it's inlined into the SQL.
    Returns the account's resulting status."""
    enc = _crypto("enc", new_pass, key)
    ts = int(time.time())
    # Return to the pool ONLY from a state that belongs to the pool. Two states
    # must survive a rotation untouched:
    #   'rented'          - a customer still holds it (would double-book)
    #   'sold'/'disabled' - deliberately out of the rental business; flipping
    #                       these to 'available' would silently put a sold or
    #                       retired account back up for rent.
    rows = _d1(
        "UPDATE steam_accounts SET "
        f"password_enc = '{enc}', "
        # When this rotation happened. Written in the same statement as the
        # password so the two can never disagree: a recorded time with an
        # unchanged password would make the same-day guard skip an account that
        # still has the old one.
        f"password_changed_at = {ts}, "
        "status = CASE "
        "  WHEN status IN ('sold', 'disabled') THEN status "
        "  WHEN EXISTS (SELECT 1 FROM orders WHERE account_id = steam_accounts.id "
        "               AND status = 'active') THEN status "
        "  ELSE 'available' END "
        f"WHERE id = {int(db_id)} "
        "RETURNING status",
        remote)
    return (rows[0].get("status") if rows else "") or ""


def repair_failed_db_writes(result_file, remote, enc_key, where):
    """Writes passwords that Steam already has but the database missed.

    An OK_DB_UPDATE_FAILED row means the rotation succeeded and only the DB write
    failed, so the correct new password is sitting in the result file. Re-running
    the rotation would change the Steam password AGAIN and burn another Guard code
    to recover something already recorded — this replays the write instead.

    Reads the LAST line per login, so an account repaired earlier is not repaired
    twice and one that later rotated cleanly is left alone.
    """
    if not os.path.exists(result_file):
        print(f"[repair] no result file at {result_file}")
        return

    latest = {}
    with open(result_file, "r", encoding="utf-8") as f:
        for line in f:
            parts = line.rstrip("\n").split("|")
            if len(parts) < 5 or not parts[0]:
                continue
            latest[parts[0]] = {"new_pass": parts[3], "status": parts[4]}

    broken = {u: r for u, r in latest.items()
              if r["status"] == "OK_DB_UPDATE_FAILED" and r["new_pass"]}
    # A row with no recorded password cannot be repaired from here: the password is
    # only written to the file on success, so there is nothing to replay.
    unfixable = [u for u, r in latest.items()
                 if r["status"] == "OK_DB_UPDATE_FAILED" and not r["new_pass"]]

    print(f"[repair] {where}: {len(broken)} account(s) with a password Steam has "
          f"and the database does not.")
    if unfixable:
        print(f"[repair] {len(unfixable)} more cannot be repaired from the file "
              f"(no password recorded): {', '.join(unfixable)}")
    if not broken:
        return

    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    for user, row in broken.items():
        accounts = load_db_accounts_by_login([user], remote, enc_key)
        if not accounts:
            print(f"  ⚠️  [{user}] not in the database — skipped")
            continue
        db_id = accounts[0]["db_id"]
        try:
            new_status = _db_write_with_retry(
                user, lambda: update_db_password(db_id, row["new_pass"], remote, enc_key))
            print(f"  ✅ [{user}] password written, status={new_status or '?'} (id={db_id})")
            with open(result_file, "a", encoding="utf-8") as f:
                # steam_user|email|old_pass|new_pass|status|timestamp — email and
                # old_pass are blank here because this replays a write, not a change.
                f.write(f"{user}|||{row['new_pass']}|OK_DB_REPAIRED|{ts}\n")
        except Exception as e:  # noqa: BLE001
            print(f"  ⚠️  [{user}] still failing: {e}")


def _db_write_with_retry(label, action, attempts=4, base_delay=3):
    """Runs a DB write, retrying a transient failure.

    By the time this is called the Steam password has ALREADY been changed, so
    giving up leaves the row holding a dead credential while the account sits in
    the rental pool — the next customer gets a login that cannot work. D1 fails
    transiently often enough to matter (D1_RESET_DO, a wrangler auth blip), so one
    attempt was never enough.

    Backs off linearly rather than hammering: 3s, 6s, 9s.
    """
    last = None
    for attempt in range(1, attempts + 1):
        try:
            return action()
        except Exception as e:  # noqa: BLE001 - any failure is worth another try
            last = e
            if attempt < attempts:
                wait = base_delay * attempt
                print(f"  ↻ [{label}] DB write failed ({e}); "
                      f"retry {attempt}/{attempts - 1} in {wait}s")
                time.sleep(wait)
    raise last


def _cli_values(argv, name):
    """Collect values for --name <v> / --name=v (repeatable, comma-separated)."""
    out, i = [], 0
    while i < len(argv):
        a = argv[i]
        if a == f"--{name}" and i + 1 < len(argv):
            out += [x.strip() for x in argv[i + 1].split(",") if x.strip()]
            i += 2
            continue
        if a.startswith(f"--{name}="):
            out += [x.strip() for x in a.split("=", 1)[1].split(",") if x.strip()]
        i += 1
    return out


def _cli_raw(argv, name):
    """The RAW value of --name <v> / --name=v, or "" — no splitting, no strip.

    Unlike _cli_values this keeps the value byte-for-byte: a password is allowed to
    contain commas, spaces or an '=' and must not be chopped on any of them. Last
    occurrence wins, matching how the other single-value flags read."""
    value, i = "", 0
    while i < len(argv):
        a = argv[i]
        if a == f"--{name}" and i + 1 < len(argv):
            value = argv[i + 1]
            i += 2
            continue
        if a.startswith(f"--{name}="):
            value = a.split("=", 1)[1]
        i += 1
    return value


def held_since_rotation(db_id, remote):
    """Why this account does not need rotating, or None if it does.

    The mirror of rental_restarted: that one asks "is it free yet", this one asks
    "has it been used since". Both are re-read here rather than trusted from the
    selection, because a run takes minutes per account and the other copy of this
    script may have rotated one in the meantime.

    An account that has not been rented since its last rotation is holding a
    password no customer has ever received. Rotating it again is pure cost — an
    email, a browser, and another chance for the DB write to fail — so it is skipped
    rather than done "just in case".
    """
    sql = ("SELECT sa.password_changed_at AS changed, "
           "(SELECT MAX(o.paid_at) FROM orders o "
           "  WHERE o.account_id = sa.id AND o.paid_at IS NOT NULL) AS last_paid "
           f"FROM steam_accounts sa WHERE sa.id = {int(db_id)}")
    rows = _d1(sql, remote)
    if not rows:
        return None                      # gone; rental_restarted reports that
    changed = rows[0].get("changed")
    if not changed:
        return None                      # never rotated — always worth doing
    last_paid = rows[0].get("last_paid")
    if last_paid and int(last_paid) > int(changed):
        return None
    when = datetime.fromtimestamp(int(changed)).strftime("%Y-%m-%d %H:%M")
    return (f"password last changed {when} and nobody has been given it since "
            f"(no paid rental after that)")


def _sql_text(value, limit=400):
    """A TEXT literal for a value that came from Steam, an exception or a mailbox.

    Everything here is inlined into SQL because D1 is reached through
    `wrangler d1 execute --command`, which takes a statement and no bind list. So the
    quoting is done properly rather than hopefully: single quotes doubled (SQL's own
    escape), and the control characters a traceback brings with it stripped, since a
    newline inside the command would split it into two statements.
    """
    text = "" if value is None else str(value)
    text = " ".join(text.split())[:limit]
    return "'" + text.replace("'", "''") + "'"


def log_rotation(db_id, login, mode, status, detail, remote):
    """Append one outcome to password_rotations (migrations/0018).

    Deliberately NOT the passwords: this table is read by the admin panel, and the
    live password already lives encrypted in steam_accounts. What is logged is what
    happened and why — including the skips, which are the answer to "why has this
    account not been rotated" and are invisible if only successes are kept.
    """
    host = _sql_text(socket.gethostname(), 60)
    account = int(db_id) if db_id is not None else "NULL"
    _d1(
        "INSERT INTO password_rotations "
        "(account_id, login, mode, status, detail, host, created_at) VALUES ("
        f"{account}, {_sql_text(login, 80)}, {_sql_text(mode, 20)}, "
        f"{_sql_text(status, 40)}, {_sql_text(detail)}, {host}, {int(time.time())})",
        remote,
    )


def rental_restarted(db_id, remote):
    """Why this account must NOT be rotated right now, or None if it is safe.

    Accounts are selected up front, but rotating one takes minutes — a browser
    session plus waiting on an email verification code. A customer who pays
    inside that window is handed this very login straight from the pool, so the
    "rental is over" fact that selected it can be stale by the time we get here.
    Changing the password then locks a paying renter out of a live rental.

    So the pool is re-read immediately before Steam is touched. An active order
    is the authority: status alone would miss the moment between a payment
    claiming the account and the order row landing.
    """
    sql = ("SELECT sa.status AS status, "
           "(SELECT COUNT(*) FROM orders o "
           "  WHERE o.account_id = sa.id AND o.status = 'active') AS active_orders "
           f"FROM steam_accounts sa WHERE sa.id = {int(db_id)}")
    rows = _d1(sql, remote)
    if not rows:
        return "the account row is gone from the database"
    row = rows[0]
    if int(row.get("active_orders") or 0) > 0:
        return "it is rented right now (active order) — that renter is using this password"
    status = (row.get("status") or "").strip()
    if status != "available":
        return f"its status is '{status}', not 'available' — it is not in the rental pool"
    return None


def load_db_accounts_by_login(logins, remote, key):
    """Load specific accounts from the DB by login (ANY status — bypasses the
    rental-over filter), decrypted for login. For the --account force option."""
    if not logins:
        return []
    quoted = ",".join("'" + s.replace("'", "''") + "'" for s in logins)
    sql = (f"SELECT id, login, password_enc, email, email_password_enc, "
           f"password_changed_at, account_type FROM steam_accounts WHERE login IN ({quoted})")
    accounts = []
    for r in _d1(sql, remote):
        # Named explicitly, so this says so out loud rather than skipping quietly —
        # but it still refuses: an Xbox account has no Steam change-password wizard
        # and no Steam Guard mail, so the run would fail at the login screen with an
        # error that looks like a bad password.
        if (r.get("account_type") or "steam") != "steam":
            print(f"  [{r.get('login')}] skipped: account_type="
                  f"{r.get('account_type')} — this script only rotates Steam logins")
            continue
        enc = r.get("password_enc") or ""
        try:
            pw = _crypto("dec", enc, key) if enc else ""
        except Exception as e:
            print(f"  [{r.get('login')}] decrypt failed: {e}")
            continue
        if not pw:
            continue
        accounts.append({
            "db_id": r.get("id"),
            "steam_user": r.get("login"),
            "steam_pass": pw,
            "email": r.get("email") or "",
            "email_pass": _decrypt_mail_pass(r, key),
            "refresh_token": "",
            "client_id": "",
            "last_expired": None,
            "rotated_at": r.get("password_changed_at"),
        })
    return accounts


def load_done(path, max_age_sec=None):
    """Steam usernames already recorded in the result file.

    A SKIPPED_* row does not count as done. Being re-rented is temporary, and
    treating it as finished would retire the account from rotation for good —
    handing the next customer the password the previous renter still knows.

    `max_age_sec` scopes "done" to RECENT entries, and a database-sourced run must
    pass it. Without it this set only ever grows, and because it is keyed on the
    login with no notion of WHEN, one successful rotation retired an account from
    every future sweep: As1Pd7Hb6Rl7 was rotated on 2026-09-02, rented twice more,
    and was still being skipped on the 6th as "already done". Shop-wide the symptom
    was rotations decaying 59/day to 3/day while 14-31 rentals kept ending daily —
    the eligible pool refilling and the skip list eating it.

    The database already answers "does this need rotating" correctly and keeps
    answering it as new rentals land (TOO_RECENT_SQL and NOT_HELD_SINCE_SQL), so for
    a --db run this file is not the authority on eligibility. What it is still good
    for is the last 24 hours: resuming a sweep that died half-way, and not sending a
    second Steam Guard email to an account whose rotation succeeded on Steam but
    whose database write failed (see --repair-db). Both of those are same-day
    concerns, which is exactly what the cap expresses.

    File mode passes nothing and keeps the permanent behaviour: there is no database
    to consult there, so the file is all the memory that exists.
    """
    done = set()
    if not os.path.exists(path):
        return done
    cutoff = None if max_age_sec is None else datetime.now().timestamp() - max_age_sec
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            parts = line.strip().split("|")
            u = parts[0] if parts else ""
            status = parts[4] if len(parts) > 4 else ""
            if not u or status.startswith("SKIPPED"):
                continue
            if cutoff is not None:
                try:
                    when = datetime.strptime(parts[5], "%Y-%m-%d %H:%M:%S").timestamp()
                except (IndexError, ValueError):
                    # Undated row from an older format. Blocking is the safe read:
                    # it might have been written moments ago.
                    done.add(u)
                    continue
                if when < cutoff:
                    continue
            done.add(u)
    return done


def read_email_code(acc):
    """Fetch the latest email verification code for this account via the
    fungamingtool mail-code API, which reads the mailbox over Graph and extracts
    the Steam/PoE/numeric code server-side. Needs refresh_token (+ client_id).
    Returns the code string, or "" if not available."""
    if not acc.get("refresh_token"):
        return ""
    try:
        from mail_code_client import read_code
        code = read_code(acc["email"], acc["refresh_token"], acc.get("client_id") or None)
        if code:
            print(f"  [{acc['steam_user']}] email code: {code}")
        return code
    except Exception as e:
        print(f"  [{acc['steam_user']}] email code read failed: {e}")
        return ""


def _browser_version(binary):
    """The version of the browser at `binary`, or "" — e.g. "151.0.7922.169"."""
    try:
        out = subprocess.run([binary, "--version"], capture_output=True, text=True,
                             timeout=20).stdout
    except Exception:
        return ""
    m = re.search(r"(\d+\.\d+\.\d+\.\d+)", out or "")
    return m.group(1) if m else ""


def _get_chrome_path():
    """The chromedriver to drive the browser with.

    Three ways, most explicit first:

      1. CHROMEDRIVER=/usr/bin/chromedriver — use exactly that. On Debian/Ubuntu the
         chromium-driver package is version-matched to the chromium package, which is
         the only reliable pairing on ARM: webdriver-manager publishes builds per
         Google Chrome release and Google ships no ARM Linux Chrome at all.
      2. CHROME_BINARY set — ask for a driver matching THAT browser's version. Without
         this, webdriver-manager fetches the newest driver and refuses to drive an
         older browser: "only supports Chrome version 152 / current browser version
         is 151".
      3. Neither — newest driver, which is right when the browser is an
         auto-updating Google Chrome.
    """
    explicit = os.environ.get("CHROMEDRIVER", "").strip()
    if explicit:
        if not os.path.exists(explicit):
            raise RuntimeError(f"CHROMEDRIVER does not exist: {explicit}")
        return explicit

    binary = os.environ.get("CHROME_BINARY", "").strip()
    if binary:
        version = _browser_version(binary)
        if version:
            try:
                return ChromeDriverManager(driver_version=version).install()
            except Exception as e:
                # An exact build may not be published for a Chromium point release;
                # the major line usually is.
                major = version.split(".")[0]
                print(f"  no chromedriver {version} ({e}); trying {major}")
                try:
                    return ChromeDriverManager(driver_version=major).install()
                except Exception as e2:
                    raise RuntimeError(
                        f"No chromedriver for browser {version}: {e2}\n"
                        "  On Debian/Ubuntu install the matched pair instead:\n"
                        "    sudo apt install -y chromium chromium-driver\n"
                        "    CHROMEDRIVER=/usr/bin/chromedriver CHROME_BINARY=/usr/bin/chromium ..."
                    ) from e2
    return ChromeDriverManager().install()


# --profile <PATH>:    ONE existing Chrome profile reused for EVERY account — the shared
#                      one steam_auto_login.py --same-profile cycles accounts through.
#                      Steam is signed out before and after each account (_steam_signout).
# --profile-dir <DIR>: a PERSISTENT Chrome profile per Steam login (DIR/<login>).
# --no-profile:        throwaway profile per account (the original behaviour).
# Set from main().
PROFILE_BASE = None
SHARED_PROFILE = None

# The default when no flag is given: the shared profile on the Mac where it lives. Used
# ONLY if the folder exists, so the Linux server copy of this script — which has no such
# path — keeps the throwaway profile instead of failing.
DEFAULT_SHARED_PROFILE = "/Users/lequangha/fungaming/fungame/steam/chrome_profiles/shared"

PAGE_LOAD_TIMEOUT_SEC = 45
# chromedriver PIDs started by this run. A Chrome whose parent is one of them is ours.
_OUR_DRIVER_PIDS = set()

# Chrome's "this profile is in use" markers. A run that crashed or was Ctrl-C'd leaves
# them behind, and the next launch on that profile then dies with "user data directory
# is already in use" even though no Chrome is running.
_PROFILE_LOCKS = ("SingletonLock", "SingletonSocket", "SingletonCookie")


def _profile_lock_owner(path):
    """PID of a LIVE Chrome holding this profile, or None.

    Chrome's SingletonLock is a symlink to "<hostname>-<pid>". A dead pid (crashed run)
    means the lock is stale and safe to clear; a live one means another Chrome — maybe
    steam_auto_login.py on this same shared profile — is using it right now, and two
    Chromes on one profile corrupt it.
    """
    lock = os.path.join(path, "SingletonLock")
    try:
        target = os.readlink(lock)
    except OSError:
        return None
    host, _, pid = target.rpartition("-")
    if host and host != socket.gethostname():
        return None  # lock written on another machine (synced folder) — not ours to judge
    try:
        pid = int(pid)
        os.kill(pid, 0)  # signal 0: existence check only
        return pid
    except (ValueError, ProcessLookupError):
        return None
    except PermissionError:
        return pid  # exists, owned by someone else


def _parent_of(pid):
    try:
        out = subprocess.run(["ps", "-o", "ppid=", "-p", str(pid)], capture_output=True, text=True).stdout
        return int(out.strip())
    except Exception:
        return None


def _clear_stale_locks(path):
    for name in _PROFILE_LOCKS:
        lock = os.path.join(path, name)
        if os.path.lexists(lock):  # lexists: SingletonLock is a (dangling) symlink
            try:
                os.remove(lock)
            except OSError:
                pass


def _profile_for(login):
    """The Chrome profile folder to use for this Steam login, or None (throwaway).

    --profile <PATH>: the one shared profile, for every login. Refused while another
    live Chrome holds it; stale locks from a crashed run are cleared.
    --profile-dir <DIR>: DIR/<login>, described below.

    ONE folder PER LOGIN, never one shared by all: a profile holds whichever Steam
    session last signed in, so sharing it would open account B's run already signed in
    as account A — and `_is_logged_in` would happily say "already logged in" and change
    the wrong account's password. Per login, a stored session can only ever be its own.

    What persisting buys: Steam remembers the browser as a trusted device, so later runs
    on the same login get fewer Steam Guard prompts — and when the session is still
    valid, the login form is skipped altogether ("already logged in"). A successful
    password change ends Steam sessions, so the next run simply signs in again.
    """
    if SHARED_PROFILE:
        owner = _profile_lock_owner(SHARED_PROFILE)
        if owner and _parent_of(owner) in _OUR_DRIVER_PIDS:
            # Our OWN leftover Chrome from an earlier account in this run (its quit hung).
            # Not someone else's window — clear it rather than failing every account after.
            print(f"  [profile] clearing this run's leftover Chrome (PID {owner}) from the shared profile")
            _kill_chrome_of(_parent_of(owner))
            if _alive(owner):
                try:
                    os.kill(owner, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
            time.sleep(1)
            owner = _profile_lock_owner(SHARED_PROFILE)
        if owner:
            raise RuntimeError(
                f"Chrome profile {SHARED_PROFILE} is in use by a running Chrome (PID {owner}). "
                f"Close that window (or the tool that opened it) and re-run.")
        _clear_stale_locks(SHARED_PROFILE)
        return SHARED_PROFILE
    if not PROFILE_BASE:
        return None
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", str(login)) or "_"
    path = os.path.join(PROFILE_BASE, safe)
    os.makedirs(path, mode=0o700, exist_ok=True)
    _clear_stale_locks(path)
    return path


def _steam_signout(driver, label=""):
    """Sign Steam out of the SHARED profile and prove it. True once signed out.

    A shared profile keeps whichever account signed in last. Logging the next account
    in on top of that is the dangerous case: steam_login() sees a signed-in page, says
    "already logged in", and the wizard then changes the PREVIOUS account's password.
    So every account starts by clearing the session and checking the login page really
    shows signed-out — and the run skips the account if it cannot prove that.

    Same method as steam_auto_login.py's _steam_logout: Steam's session spans store /
    community / login domains, delete_all_cookies() only clears the current one, so it
    goes through CDP, which clears every domain. (That wipes the profile's other cookies
    too — the same trade-off that tool already makes.)
    """
    for _ in range(2):
        try:
            driver.execute_cdp_cmd("Network.clearBrowserCookies", {})
        except Exception as err:
            print(f"  [{label}] sign-out: CDP clearBrowserCookies failed: {err}")
        try:
            driver.delete_all_cookies()
        except Exception:
            pass
        for origin in ("https://store.steampowered.com", "https://help.steampowered.com",
                       "https://steamcommunity.com", "https://login.steampowered.com"):
            try:
                driver.execute_cdp_cmd("Storage.clearDataForOrigin",
                                       {"origin": origin, "storageTypes": "all"})
            except Exception:
                pass
        try:
            driver.get(STEAM_LOGIN_URL)
            WebDriverWait(driver, 15).until(EC.presence_of_element_located((By.TAG_NAME, "body")))
        except Exception:
            pass
        if not _is_logged_in(driver):
            return True
        print(f"  [{label}] still signed in after clearing — retrying sign-out...")
        time.sleep(1)
    return False


def create_driver(chrome_path, profile_dir=None):
    """A Chrome for one account.

    Without `profile_dir`: a fresh, temporary profile (clean login each time), deleted
    when the browser closes. With it (--profile): that persistent folder, kept on disk
    so Steam's trusted-device cookie and session survive to the next run.
    """
    import tempfile
    persistent = bool(profile_dir)
    if not persistent:
        profile_dir = tempfile.mkdtemp(prefix="steam_chpw_")
    opts = Options()
    # Selenium looks for Google Chrome by name. There is no Google Chrome build for
    # ARM Linux, so on an ARM server the browser has to be Chromium and its path
    # given explicitly — CHROME_BINARY=/usr/bin/chromium — rather than editing this.
    binary = os.environ.get("CHROME_BINARY", "").strip()
    if binary:
        if not os.path.exists(binary):
            raise RuntimeError(f"CHROME_BINARY does not exist: {binary}")
        opts.binary_location = binary
    opts.add_argument(f"--user-data-dir={profile_dir}")
    if HEADLESS:
        opts.add_argument("--headless=new")
        opts.add_argument("--window-size=1440,900")
        # Was `options.add_argument` here — an undefined name, harmless only because
        # the branch never ran while HEADLESS was hardcoded False. It would have
        # fired the moment headless was switched on, which is exactly what a server
        # needs.
        opts.add_argument("--disable-gpu")
    # Outside the headless branch on purpose. A server usually runs this as root or
    # in a container, where Chrome's sandbox cannot initialise and /dev/shm is
    # 64MB — either one kills the process with the same unhelpful "Chrome instance
    # exited", headless or not.
    if sys.platform.startswith("linux"):
        opts.add_argument("--no-sandbox")
        opts.add_argument("--disable-dev-shm-usage")
    opts.add_argument("--disable-popup-blocking")
    # Every megabyte counts on a sweep: two browsers live at once and this script's
    # crash mode is Chrome running out of room ("tab crashed"). None of this is
    # needed for the automation, so none of it is worth the RAM.
    #
    # EXCEPT on a saved profile (--profile / --profile-dir): there the profile's own
    # extensions are part of why it is used at all. The shared profile carries a VPN
    # extension (Hola) — the thing that gets past the ISP block on Steam — and with
    # --disable-extensions every login on it failed (LOGIN_FAILED x4, 2026-10-05) while
    # steam_auto_login.py, which does not disable them, worked on the same profile.
    # Background networking stays on there too: an extension like that fetches its
    # own configuration in the background.
    if not persistent:
        opts.add_argument("--disable-extensions")
        opts.add_argument("--disable-background-networking")
    opts.add_argument("--disable-sync")
    opts.add_experimental_option("prefs", {
        "credentials_enable_service": False,
        "profile.password_manager_enabled": False,
    })
    opts.add_argument("--disable-blink-features=AutomationControlled")
    opts.add_experimental_option("excludeSwitches", ["enable-automation"])
    opts.add_experimental_option("useAutomationExtension", False)
    # 'eager': driver.get() returns once the DOM is ready instead of waiting for EVERY
    # resource. Every Steam step here waits for its own elements anyway, and behind a
    # VPN extension one slow third-party resource held the full 'load' event past
    # chromedriver's 120 s client timeout — the session broke mid-account, its Chrome
    # was orphaned holding the shared profile, and every account after it failed with
    # "profile in use" (2026-10-05 06:30).
    opts.page_load_strategy = "eager"
    try:
        driver = webdriver.Chrome(service=Service(chrome_path), options=opts)
    except Exception as e:
        # A failed launch never reaches _register_driver, so nothing else would delete
        # its throwaway profile — 61 of them had piled up in $TMPDIR. A saved profile is
        # never deleted.
        if not persistent:
            shutil.rmtree(profile_dir, ignore_errors=True)
        # "session not created: Chrome instance exited" says nothing about why, and
        # the verbose log it points at is not being written. These are the causes
        # that actually happen, in the order they happen.
        raise RuntimeError(
            f"Chrome would not start (headless={HEADLESS}, platform={sys.platform}): {e}\n"
            "  · No display? On a server this needs headless — it is now automatic when\n"
            "    DISPLAY is unset, or force it with STEAM_CHPW_HEADLESS=1.\n"
            "  · Chrome itself installed? webdriver-manager fetches the DRIVER, never the\n"
            "    browser. Check with: google-chrome --version\n"
            "  · On ARM Linux there is no Google Chrome build — install Chromium and\n"
            "    point at it: CHROME_BINARY=/usr/bin/chromium\n"
            "  · Driver/browser version mismatch? Use the distro's matched pair:\n"
            "    sudo apt install -y chromium chromium-driver, then\n"
            "    CHROMEDRIVER=/usr/bin/chromedriver\n"
            "  · Version mismatch between Chrome and chromedriver? Clear the cache:\n"
            "    rm -rf ~/.wdm\n"
            "  · Running as root or in a container adds --no-sandbox and\n"
            "    --disable-dev-shm-usage automatically on Linux."
        ) from e
    driver.set_window_size(1200, 900)
    # Fail a stuck navigation at 45 s with a catchable TimeoutException (open_url treats
    # it as "loaded enough"), well before chromedriver's own 120 s HTTP timeout, which
    # instead kills the whole session.
    driver.set_page_load_timeout(PAGE_LOAD_TIMEOUT_SEC)
    # Every navigation in this script (login, wizard, sign-out check) gets the same
    # tolerance: a load that runs past the timeout is stopped and treated as done, and
    # the step then waits for its own elements as it always did. Patched once here
    # rather than at each of the dozen driver.get() call sites.
    _raw_get = driver.get

    def _tolerant_get(url):
        try:
            _raw_get(url)
        except TimeoutException:
            try:
                driver.execute_script("window.stop();")
            except Exception:
                pass
            print(f"  (page still loading after {PAGE_LOAD_TIMEOUT_SEC}s — stopped it and continuing: {url[:60]})")

    driver.get = _tolerant_get
    # Remember this run's chromedriver, so a Chrome WE orphaned (quit hung) can be
    # recognised and killed later instead of blocking the shared profile.
    try:
        _OUR_DRIVER_PIDS.add(driver.service.process.pid)
    except Exception:
        pass
    # A persistent profile is registered WITHOUT its folder: close_driver() deletes the
    # folder it is given, and deleting this one would throw away the very session and
    # trusted-device cookie --profile exists to keep.
    return _register_driver(driver, None if persistent else profile_dir)


def _is_logged_in(driver):
    """True if the current page indicates a signed-in session (ported from
    steam_auto_login.py). Steam redirects /login/ to the store home when signed
    in; the logged-out page sets body class 'login' / logged_in:false."""
    try:
        if "/login" not in (driver.current_url or "").lower():
            return True
    except Exception:
        pass
    try:
        config = driver.find_element(By.ID, "application_config")
        userinfo = config.get_attribute("data-userinfo") or ""
        if '"logged_in":true' in userinfo:
            return True
        if '"logged_in":false' in userinfo:
            return False
    except Exception:
        pass
    try:
        body_class = (driver.find_element(By.TAG_NAME, "body").get_attribute("class") or "").lower()
        if "login" in body_class.split():
            return False
    except Exception:
        pass
    return bool(driver.find_elements(
        By.CSS_SELECTOR, "a[href*='logout'], .playerAvatar, #account_pulldown"))


def _find_login_inputs(driver, wait):
    """Find username + password inputs on Steam's React login form. Anchors on the
    (unique) visible password field and scopes the username to the same form,
    avoiding the store search box. Ported from steam_auto_login.py."""
    def find_in_context():
        try:
            WebDriverWait(driver, 20).until(
                lambda d: any(el.is_displayed() for el in
                              d.find_elements(By.CSS_SELECTOR, 'input[type="password"]')))
        except Exception:
            return None, None
        password = next(
            (el for el in driver.find_elements(By.CSS_SELECTOR, 'input[type="password"]')
             if el.is_displayed()), None)
        if not password:
            return None, None
        username = driver.execute_script(
            """
            const pwd = arguments[0];
            const form = pwd.closest('form') || pwd.parentElement;
            let node = form;
            for (let i = 0; i < 5 && node; i++) {
                const candidates = node.querySelectorAll('input[type="text"], input:not([type])');
                for (const el of candidates) {
                    if (el === pwd || el.offsetParent === null) continue;
                    const name = (el.getAttribute('name') || '').toLowerCase();
                    const ph = (el.getAttribute('placeholder') || '').toLowerCase();
                    if (ph.includes('search') || name.includes('search') || name === 'term') continue;
                    return el;
                }
                node = node.parentElement;
            }
            return null;
            """,
            password,
        )
        return username, password

    wait.until(EC.presence_of_element_located((By.TAG_NAME, "body")))
    u, p = find_in_context()
    if u and p:
        return u, p
    for frame in driver.find_elements(By.TAG_NAME, "iframe"):
        try:
            driver.switch_to.frame(frame)
            u, p = find_in_context()
            if u and p:
                return u, p
        except Exception:
            pass
        finally:
            driver.switch_to.default_content()
    return None, None


def _is_steam_guard_prompt(driver):
    """True if the Steam Guard code prompt is showing (email or mobile)."""
    try:
        return bool(driver.execute_script(
            "const t = (document.body && document.body.innerText) || '';"
            "return t.includes('Enter the code from your email address')"
            "    || t.includes('Steam Guard Mobile Authenticator');"))
    except Exception:
        return False


async def _fetch_steam_guard_code(email, refresh_token, client_id, since_iso,
                                  max_wait=GUARD_CODE_WAIT_SEC,
                                  poll_interval=GUARD_POLL_INTERVAL_SEC):
    """Poll Hotmail (Graph) for a Steam Guard code that arrived after since_iso."""
    if not (Hotmail and httpx):
        return None
    h = Hotmail(f"{email}|password|{refresh_token}|{client_id}")
    if await h.update_access_token_graph() != 0 or not h.access_token:
        return None
    headers = {"Authorization": f"Bearer {h.access_token}"}
    params = {"$select": "subject,from,receivedDateTime,bodyPreview",
              "$top": "5", "$orderby": "receivedDateTime desc"}
    deadline = time.time() + max_wait
    code_re = re.compile(r"\b([A-Z0-9]{5})\b")
    async with httpx.AsyncClient(timeout=10.0) as client:
        while time.time() < deadline:
            try:
                resp = await client.get("https://graph.microsoft.com/v1.0/me/messages",
                                        headers=headers, params=params)
            except Exception:
                resp = None
            if resp is not None and resp.status_code == 200:
                for msg in resp.json().get("value", []):
                    if (msg.get("receivedDateTime") or "") < since_iso:
                        continue
                    subject = msg.get("subject") or ""
                    preview = msg.get("bodyPreview") or ""
                    sender = ((msg.get("from") or {}).get("emailAddress") or {}).get("address") or ""
                    if "steam" not in (sender + subject).lower():
                        continue
                    m = code_re.search(subject) or code_re.search(preview)
                    if m:
                        return m.group(1)
            await asyncio.sleep(poll_interval)
    return None


def _enter_steam_guard_code(driver, code):
    """Type `code` into Steam's per-digit Guard inputs."""
    boxes = driver.execute_script(
        "return Array.from(document.querySelectorAll('input'))"
        ".filter(el => el.offsetParent !== null && el.maxLength === 1);")
    if boxes and len(boxes) >= len(code):
        for el, ch in zip(boxes, code):
            try:
                el.clear()
            except Exception:
                pass
            el.send_keys(ch)
        return True
    return False


def _submit_login_form(driver, pass_input):
    """Send the form holding this password field. Returns how it was sent, or "".

    Scoped to that form rather than "any submit button on the page": Steam's login
    page carries other forms (the store search among them), and clicking the wrong
    one navigates away with the credentials unsent.

    Order matters. The button is what a customer would click, so a React handler
    bound to it definitely runs. requestSubmit() is the fallback because it fires the
    form's submit event exactly as a button would — unlike submit(), which bypasses
    every handler, and unlike Enter, which does nothing at all in a form with several
    fields and no submit button. That last one is why this reports WHICH route was
    taken instead of a bare True: a fallback that silently sends nothing is the bug
    it was written to prevent.
    """
    try:
        return str(driver.execute_script(
            """
            const pwd = arguments[0];
            const form = pwd.closest('form');
            const scope = form || pwd.parentElement;
            const btn = scope && (scope.querySelector('button[type="submit"]')
              || scope.querySelector('input[type="submit"]')
              || Array.from(scope.querySelectorAll('button')).find(b => b.offsetParent !== null));
            if (btn) { btn.click(); return 'button'; }
            if (form && form.requestSubmit) { form.requestSubmit(); return 'requestSubmit'; }
            return '';
            """,
            pass_input,
        ) or '')
    except Exception:
        return ''


def _login_form_idle(driver, pass_input, wait_sec=6):
    """True if, `wait_sec` after submitting, the login form shows NO sign of having sent
    anything — so the fallback submit is safe and not a double-send.

    "Something happened" = we left the login page, a Steam Guard prompt or an error
    message appeared, the password field went away / was disabled (Steam disables it
    while the request is in flight), or the field was cleared (Steam clears it on a
    wrong password).
    """
    deadline = time.time() + wait_sec
    while time.time() < deadline:
        try:
            if _is_logged_in(driver) or _is_steam_guard_prompt(driver):
                return False
            if _login_error_text(driver):
                return False
            if not pass_input.is_displayed() or not pass_input.is_enabled():
                return False
            if not (pass_input.get_attribute("value") or ""):
                return False
        except StaleElementReferenceException:
            return False  # the form re-rendered: it is doing something
        except Exception:
            return False
        time.sleep(0.5)
    return True


def _login_error_text(driver):
    """The error Steam shows under the login form ("Please check your password…"), or ""."""
    try:
        return str(driver.execute_script(
            """
            const pwd = document.querySelector('input[type="password"]');
            const form = pwd && (pwd.closest('form') || pwd.parentElement);
            if (!form) return '';
            for (const el of form.querySelectorAll('div,span')) {
              if (el.children.length) continue;
              const t = (el.textContent || '').trim();
              const c = getComputedStyle(el).color.match(/\\d+/g) || [];
              const reddish = c.length >= 3 && +c[0] > 150 && +c[1] < 120 && +c[2] < 120;
              if (t.length > 8 && t.length < 200 && el.offsetParent !== null && reddish) return t;
            }
            return '';
            """
        ) or "")
    except Exception:
        return ""


def _fill_and_submit_login(driver, wait, acc, label):
    """Type the credentials and actually send them.

    Two failure modes this exists for, both seen in real runs:

      · Steam's login form is React and re-renders on its own schedule, so the
        elements found a moment ago can be stale by the time they are typed into.
        The exception surfaced as a bare "login error" with the credentials filled
        in and nothing submitted — hence the single retry with fresh elements.
      · Enter in the password field only submits while the form still has focus. The
        button is what the customer would click, so click it, and keep Enter as the
        fallback for a layout that has none.

    Returns True once the credentials are on their way.
    """
    for attempt in (1, 2):
        try:
            user_input, pass_input = _find_login_inputs(driver, wait)
            if not user_input or not pass_input:
                if _is_steam_guard_prompt(driver):
                    print(f"  [{label}] Steam Guard prompt before login — manual entry needed.")
                else:
                    print(f"  [{label}] could not find login form (username/password).")
                return False

            user_input.clear()
            user_input.send_keys(acc["steam_user"])
            pass_input.clear()
            pass_input.send_keys(acc["steam_pass"])
            print(f"  [{label}] entered credentials")

            # Enter in the password field FIRST — exactly what steam_auto_login.py does,
            # and the route proven to log in on the shared profile. The form's own
            # button is only a fallback: clicking it as well would send the same
            # credentials twice, which Steam counts toward its rate limit.
            pass_input.send_keys(Keys.ENTER)
            print(f"  [{label}] submitted with Enter")
            if _login_form_idle(driver, pass_input, wait_sec=6):
                how = _submit_login_form(driver, pass_input)
                if how == 'button':
                    print(f"  [{label}] Enter sent nothing — clicked the login button")
                elif how:
                    print(f"  [{label}] Enter sent nothing — submitted the form directly")
                else:
                    print(f"  [{label}] Enter sent nothing and no submit control found")
            return True
        except StaleElementReferenceException:
            if attempt == 2:
                print(f"  [{label}] login form kept re-rendering — gave up submitting.")
                return False
            print(f"  [{label}] login form re-rendered; retrying with fresh fields")
            time.sleep(1.0)
    return False


# Chrome reports an unreachable host by raising with a net:: code in the message.
# Worth telling apart from "the page loaded and said something unexpected": nothing
# about the account, its password or Steam is at fault, and the remedy is a different
# host or a different network, not a retry with the same credentials.
_NET_ERRORS = (
    "net::err_connection_reset", "net::err_connection_closed", "net::err_connection_refused",
    "net::err_connection_timed_out", "net::err_empty_response", "net::err_name_not_resolved",
    "net::err_timed_out", "net::err_ssl_protocol_error", "net::err_address_unreachable",
    "net::err_internet_disconnected", "net::err_socket_not_connected",
)


def _net_error(err):
    """The net:: code inside a Selenium error, or "" if it is not a connectivity one."""
    text = str(err).lower()
    return next((code for code in _NET_ERRORS if code in text), "")


def _host(url):
    return url.split("//", 1)[-1].split("/", 1)[0]


def open_url(driver, urls, label, attempts=2, pause=3.0):
    """Load the first of `urls` that answers. Returns the one that loaded, or "".

    A connection reset is retried once — resets are often transient — and only then
    is the next host tried. A non-network error is raised, because "the page loaded
    and was not what we expected" is a different problem and must not be silently
    turned into a host switch.
    """
    if isinstance(urls, str):
        urls = [urls]
    for index, url in enumerate(urls):
        for attempt in range(1, attempts + 1):
            try:
                driver.get(url)
            except Exception as err:
                code = _net_error(err)
                if not code:
                    raise
                more = attempt < attempts or index + 1 < len(urls)
                print(f"  [{label}] {_host(url)} unreachable ({code})"
                      f"{' — retrying' if attempt < attempts else ''}"
                      f"{'' if more else ' — no host left to try'}.")
                if attempt < attempts:
                    time.sleep(pause)
                continue
            # Chrome does not always raise: a blocked host can also come back as its
            # own error page, which has no Steam markup and would fail later with a
            # confusing "could not find login form".
            if driver.find_elements(By.ID, "main-frame-error"):
                print(f"  [{label}] {_host(url)} returned a browser error page.")
                break
            if index:
                print(f"  [{label}] using {_host(url)} instead.")
            return url
    return ""


def steam_login(driver, acc):
    """Log into Steam using acc['steam_user'] + acc['steam_pass']. Handles the
    email Steam Guard prompt automatically if acc has refresh_token/client_id.
    Returns True once signed in. (Login logic ported from steam_auto_login.py.)"""
    username, password = acc["steam_user"], acc["steam_pass"]
    label = username
    try:
        if not open_url(driver, STEAM_LOGIN_URLS, label):
            print(f"  [{label}] cannot reach Steam's sign-in page from this machine.")
            return False
        wait = WebDriverWait(driver, 25)
        wait.until(EC.presence_of_element_located((By.TAG_NAME, "body")))
        if _is_logged_in(driver):
            print(f"  [{label}] already logged in.")
            return True

        # Snapshot the mailbox BEFORE touching the form. Steam Guard may email a
        # code and we must not resubmit one left over from an earlier attempt — but
        # for a webmail account this read drives a second browser, which takes long
        # enough that doing it between typing and Enter left the filled-in Steam
        # form idle for half a minute. That is what "entered credentials" then
        # nothing looked like. Same information, taken before anything is typed.
        guard_before = _read_code(acc, "login") if _can_read_code(acc) else ""

        submit_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        if not _fill_and_submit_login(driver, wait, acc, label):
            return False

        try:
            WebDriverWait(driver, 25).until(
                lambda d: _is_logged_in(d) or _is_steam_guard_prompt(d))
        except Exception:
            print(f"  [{label}] login did not complete within timeout.")
            return False

        if _is_steam_guard_prompt(driver):
            code = None
            if _can_read_code(acc):
                where = "/api/read-code" if _can_use_mail_api(acc) else _webmail_url(acc["email"])
                print(f"  [{label}] Steam Guard prompt — reading {acc['email']} via {where}...")
                # `guard_before` was snapshotted before the login was submitted.
                # A sign-in wants the sign-in code, not a credential-change one.
                code = poll_new_code(acc, guard_before, want="login") or None
            if not code and acc.get("refresh_token") and acc.get("client_id"):
                print(f"  [{label}] Steam Guard prompt — polling Graph for code...")
                try:
                    code = asyncio.run(_fetch_steam_guard_code(
                        acc["email"], acc["refresh_token"], acc["client_id"], submit_iso))
                except Exception as err:
                    print(f"  [{label}] Guard code fetch failed: {err}")
            if not code:
                try:
                    code = input(f"  [{label}] enter the Steam Guard code sent to {acc['email']}: ").strip() or None
                except EOFError:
                    code = None
            if not code:
                print(f"  [{label}] Steam Guard code unavailable.")
                return False
            print(f"  [{label}] entering Steam Guard code {code}...")
            if not _enter_steam_guard_code(driver, code):
                print(f"  [{label}] Guard input fields not found.")
                return False
            try:
                WebDriverWait(driver, 25).until(_is_logged_in)
            except Exception:
                pass

        if not _is_logged_in(driver):
            print(f"  [{label}] login FAILED (still on login page).")
            return False
        print(f"  [{label}] logged in.")
        return True
    except Exception as e:
        print(f"  [{label}] login error: {e}")
        return False


def _login_failure_detail(driver):
    """One line on where a failed login ended up, for the rotation log. Never raises."""
    parts = []
    try:
        parts.append(f"url={driver.current_url[:80]}")
    except Exception:
        parts.append("url=?")
    try:
        if driver.find_elements(By.ID, "main-frame-error"):
            parts.append("browser error page (network/VPN?)")
        elif _is_steam_guard_prompt(driver):
            parts.append("stuck at Steam Guard prompt")
        elif driver.find_elements(By.CSS_SELECTOR, 'input[type="password"]'):
            err = _login_error_text(driver)
            parts.append(f"steam said: {err[:120]}" if err else "still on login form, no error shown")
        else:
            parts.append(f"title={driver.title[:60]!r}")
    except Exception:
        pass
    return " · ".join(parts)


def _dump_page(driver, label, tag):
    """Save the current page so the change-password markup can be inspected."""
    try:
        path = f"chpw_{tag}_{label}.html"
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(driver.page_source)
        print(f"  [{label}] page dumped -> {path} (url={driver.current_url})")
    except Exception as e:
        print(f"  [{label}] page dump failed: {e}")


def change_password(driver, acc, old_pass, new_pass):
    """Open Steam's change-password wizard and set the new password.

    Steam's change-password flow lives on help.steampowered.com and its exact
    markup isn't wired yet, so this navigates there and DUMPS the page. Once we
    have the real HTML, fill: current-password field, new-password + confirm
    fields, the email verification code (read_email_code), and the submit button
    (FILL_SELECTORS below). Returns a status string."""
    label = acc["steam_user"]
    try:
        print(f"  [{label}] opening change-password: {STEAM_CHANGE_PASSWORD_URL}")
        if not open_url(driver, STEAM_CHANGE_PASSWORD_URL, label):
            return "NO_WIZARD"
        # The wizard redirects to HelpWithLoginInfoSendCode with the "email me a
        # code" button. Wait for that button.
        try:
            WebDriverWait(driver, 30).until(
                lambda d: d.find_elements(By.CSS_SELECTOR, "a.help_wizard_button"))
        except Exception:
            pass
        time.sleep(random.uniform(1.0, 2.0))

        # Snapshot whatever code is already in the mailbox BEFORE asking Steam to
        # send a new one, so poll_new_code can tell the new mail from the old.
        before_code = _read_code(acc)
        if before_code:
            print(f"  [{label}] mailbox already holds code {before_code} — will wait for a different one")

        # Step 1: click "Email an account verification code to <email>" — an <a>
        # linking to the EnterCode page; navigating there makes Steam email the code.
        submit_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        clicked = driver.execute_script(
            "for (const a of document.querySelectorAll('a.help_wizard_button')) {"
            "  const href = a.getAttribute('href') || '';"
            "  if (href.includes('HelpWithLoginInfoEnterCode')) { a.click(); return href; }"
            "}"
            "return '';"
        )
        if not clicked:
            _dump_page(driver, label, "sendcode")
            print(f"  [{label}] 'email code' button not found — dumped page.")
            return "NO_SENDCODE_BUTTON"
        print(f"  [{label}] requested email verification code (sent to account email)")

        # Step 2: EnterCode page — code input #forgot_login_code + "Continue".
        try:
            WebDriverWait(driver, 30).until(
                lambda d: d.find_elements(By.ID, "forgot_login_code"))
        except Exception:
            print(f"  [{label}] EnterCode page did not render (url={driver.current_url}).")
            _dump_page(driver, label, "entercode")
            return "NO_ENTERCODE"

        # Preferred: the fungamingtool /api/read-code endpoint. It reuses the same
        # per-provider code extraction as the /mail UI, and works without outlook
        # tokens because the server can look the mailbox up by email.
        code = ""
        if _can_read_code(acc):
            where = "/api/read-code" if _can_use_mail_api(acc) else _webmail_url(acc["email"])
            print(f"  [{label}] waiting on {where} for {acc['email']}...")
            # The wizard's mail is the credential-change one ("the code you need to
            # change your Steam login credentials"), so that is what is asked for.
            code = poll_new_code(acc, before_code, want="credential_change")
            if code:
                print(f"  [{label}] got code {code} from {where}")
        elif acc.get("email"):
            print(f"  [{label}] {_no_mailbox_reason(acc)}")

        # Fallback: read Graph directly, if this account carries inline tokens.
        if not code and acc.get("refresh_token") and acc.get("client_id"):
            print(f"  [{label}] mail API had nothing; polling Graph directly...")
            try:
                code = asyncio.run(_fetch_steam_guard_code(
                    acc["email"], acc["refresh_token"], acc["client_id"], submit_iso)) or ""
            except Exception as err:
                print(f"  [{label}] code fetch failed: {err}")

        if not code:
            # Last resort: a human reads the mailbox.
            try:
                code = input(f"  [{label}] enter the code emailed to {acc['email']}: ").strip()
            except EOFError:
                code = ""
        if not code:
            print(f"  [{label}] no verification code — aborting.")
            return "NO_CODE"

        code_input = driver.find_element(By.ID, "forgot_login_code")
        code_input.clear()
        code_input.send_keys(code)
        print(f"  [{label}] entered code {code}")
        try:
            driver.find_element(
                By.CSS_SELECTOR,
                "input[type='submit'][value='Continue'], input[type='submit']").click()
        except Exception:
            code_input.send_keys(Keys.ENTER)
        print(f"  [{label}] submitted verification code")
        time.sleep(random.uniform(2.0, 4.0))

        # Rejected code => still on the EnterCode form.
        if driver.find_elements(By.ID, "forgot_login_code"):
            print(f"  [{label}] code not accepted (still on EnterCode).")
            _dump_page(driver, label, "entercode_after")
            return "CODE_REJECTED"

        # Step 3: reset-password page — set the new password twice and submit.
        try:
            WebDriverWait(driver, 30).until(
                lambda d: d.find_elements(By.ID, "password_reset"))
        except Exception:
            print(f"  [{label}] reset-password page did not render (url={driver.current_url}).")
            _dump_page(driver, label, "resetpw")
            return "NO_RESETPW"

        pw = driver.find_element(By.ID, "password_reset")
        pw.clear()
        pw.send_keys(new_pass)
        confirm = driver.find_element(By.ID, "password_reset_confirm")
        confirm.clear()
        confirm.send_keys(new_pass)
        # Fire the events Steam's strength/confirm check listens on, so the submit
        # is accepted.
        driver.execute_script(
            "for (const id of ['password_reset', 'password_reset_confirm']) {"
            "  const el = document.getElementById(id);"
            "  if (el) {"
            "    el.dispatchEvent(new Event('input', {bubbles: true}));"
            "    el.dispatchEvent(new KeyboardEvent('keyup', {bubbles: true}));"
            "    el.dispatchEvent(new Event('change', {bubbles: true}));"
            "  }"
            "}")
        print(f"  [{label}] entered new password")
        time.sleep(random.uniform(1.0, 2.0))
        try:
            driver.find_element(
                By.CSS_SELECTOR,
                "input[type='submit'][value='Change Password'], input[type='submit']").click()
        except Exception:
            confirm.send_keys(Keys.ENTER)
        print(f"  [{label}] submitted new password")

        # Success shows a confirmation ("...password has been changed"); a rejected
        # password keeps the reset form on screen.
        end = time.time() + 30
        while time.time() < end:
            body = ""
            try:
                body = (driver.find_element(By.TAG_NAME, "body").text or "").lower()
            except Exception:
                pass
            if ("has been changed" in body or "password has been reset" in body
                    or "success" in (driver.current_url or "").lower()):
                print(f"  [{label}] ✅ password changed.")
                return "OK"
            if not driver.find_elements(By.ID, "password_reset"):
                # Left the reset form with no error still shown — treat as success.
                print(f"  [{label}] ✅ password changed (reset form gone).")
                return "OK"
            time.sleep(1.0)

        _dump_page(driver, label, "resetpw_after")
        print(f"  [{label}] password change NOT confirmed (still on reset form) — "
              f"dumped page. The new password may have been rejected.")
        return "CHANGE_UNCONFIRMED"
    except Exception as e:
        print(f"  [{label}] change-password error: {e}")
        return "ERROR"


# Steam's change-email page markup is not pinned the way the reset-password page is
# (#password_reset / #password_reset_confirm were learned from a real run). These are
# the plausible shapes, tried in order; a miss dumps the page so the real selector
# can be added rather than guessed at again.
NEW_EMAIL_INPUT_SELECTORS = (
    "input#email",
    "input#new_email",
    "input[name='email']",
    "input[name='new_email']",
    "input[type='email']",
)
CONFIRM_EMAIL_INPUT_SELECTORS = (
    "input#email_confirm",
    "input#new_email_confirm",
    "input[name='email_confirm']",
    "input[name='reenter_email']",
)


def _first_displayed(driver, selectors):
    """First visible element matching any of `selectors`, or None."""
    for sel in selectors:
        for el in driver.find_elements(By.CSS_SELECTOR, sel):
            try:
                if el.is_displayed():
                    return el
            except Exception:
                continue
    return None


def _submit_wizard_form(driver, fallback_el):
    """Click the wizard's submit button, falling back to Enter in the field."""
    for sel in ("input[type='submit']", "button[type='submit']", "button.btn_medium"):
        for el in driver.find_elements(By.CSS_SELECTOR, sel):
            try:
                if el.is_displayed():
                    el.click()
                    return True
            except Exception:
                continue
    try:
        fallback_el.send_keys(Keys.ENTER)
        return True
    except Exception:
        return False


def _wizard_identity_code(driver, acc, label):
    """Shared first half of both wizards: ask Steam to email a verification code to
    the account's CURRENT address, then read and submit it.

    Returns None on success, or a status string on failure."""
    try:
        WebDriverWait(driver, 30).until(
            lambda d: d.find_elements(By.CSS_SELECTOR, "a.help_wizard_button"))
    except Exception:
        pass
    time.sleep(random.uniform(1.0, 2.0))

    # Snapshot first: the endpoint returns "newest code in the mailbox" with no
    # timestamp, so without this a stale code gets submitted and burns the attempt.
    before_code = _read_code(acc)
    if before_code:
        print(f"  [{label}] mailbox already holds code {before_code} — will wait for a different one")

    submit_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    clicked = driver.execute_script(
        "for (const a of document.querySelectorAll('a.help_wizard_button')) {"
        "  const href = a.getAttribute('href') || '';"
        "  if (href.includes('HelpWithLoginInfoEnterCode')) { a.click(); return href; }"
        "}"
        "return '';"
    )
    if not clicked:
        _dump_page(driver, label, "sendcode")
        print(f"  [{label}] 'email code' button not found — dumped page.")
        return "NO_SENDCODE_BUTTON"
    print(f"  [{label}] requested email verification code (sent to the CURRENT address)")

    try:
        WebDriverWait(driver, 30).until(lambda d: d.find_elements(By.ID, "forgot_login_code"))
    except Exception:
        print(f"  [{label}] EnterCode page did not render (url={driver.current_url}).")
        _dump_page(driver, label, "entercode")
        return "NO_ENTERCODE"

    code = ""
    if _can_read_code(acc):
        where = "/api/read-code" if _can_use_mail_api(acc) else _webmail_url(acc["email"])
        print(f"  [{label}] waiting on {where} for {acc['email']}...")
        code = poll_new_code(acc, before_code, want="credential_change")
        if code:
            print(f"  [{label}] got code {code} from {where}")
    elif acc.get("email"):
        print(f"  [{label}] {_no_mailbox_reason(acc)}")

    if not code and acc.get("refresh_token") and acc.get("client_id"):
        print(f"  [{label}] mail API had nothing; polling Graph directly...")
        try:
            code = asyncio.run(_fetch_steam_guard_code(
                acc["email"], acc["refresh_token"], acc["client_id"], submit_iso)) or ""
        except Exception as err:
            print(f"  [{label}] code fetch failed: {err}")

    if not code:
        try:
            code = input(f"  [{label}] enter the code emailed to {acc['email']}: ").strip()
        except EOFError:
            code = ""
    if not code:
        print(f"  [{label}] no verification code — aborting.")
        return "NO_CODE"

    code_input = driver.find_element(By.ID, "forgot_login_code")
    code_input.clear()
    code_input.send_keys(code)
    print(f"  [{label}] entered code {code}")
    if not _submit_wizard_form(driver, code_input):
        return "NO_SUBMIT"
    print(f"  [{label}] submitted verification code")
    time.sleep(random.uniform(2.0, 4.0))

    if driver.find_elements(By.ID, "forgot_login_code"):
        print(f"  [{label}] code not accepted (still on EnterCode).")
        _dump_page(driver, label, "entercode_after")
        return "CODE_REJECTED"
    return None


def change_email(driver, acc, new_email, new_mail_acc):
    """Move the account's contact address to `new_email`.

    Two mailboxes are involved and both must be readable: Steam verifies identity
    with a code to the CURRENT address, then confirms ownership with a second code
    sent to the NEW one. `new_mail_acc` is an account-shaped dict for that second
    mailbox so the existing code readers can be reused unchanged.

    Returns a status string; "OK" means the address is live on the account.
    """
    label = acc["steam_user"]
    try:
        print(f"  [{label}] opening change-email: {STEAM_CHANGE_EMAIL_URL}")
        if not open_url(driver, STEAM_CHANGE_EMAIL_URL, label):
            return "NO_WIZARD"

        failed = _wizard_identity_code(driver, acc, label)
        if failed:
            return failed

        # Step 2: the new-address form.
        try:
            WebDriverWait(driver, 30).until(
                lambda d: _first_displayed(d, NEW_EMAIL_INPUT_SELECTORS) is not None)
        except Exception:
            print(f"  [{label}] new-email form did not render (url={driver.current_url}).")
            _dump_page(driver, label, "changeemail_form")
            return "NO_EMAIL_FORM"

        field = _first_displayed(driver, NEW_EMAIL_INPUT_SELECTORS)
        field.clear()
        field.send_keys(new_email)
        confirm = _first_displayed(driver, CONFIRM_EMAIL_INPUT_SELECTORS)
        if confirm is not None:
            confirm.clear()
            confirm.send_keys(new_email)
        # Steam's forms validate on input events, not just on value assignment.
        driver.execute_script(
            "for (const el of arguments) {"
            "  if (!el) continue;"
            "  el.dispatchEvent(new Event('input', {bubbles: true}));"
            "  el.dispatchEvent(new Event('change', {bubbles: true}));"
            "}", field, confirm)
        print(f"  [{label}] entered new address {new_email}")

        # Snapshot the NEW mailbox before Steam is asked to mail it, for the same
        # stale-code reason as above.
        before_new = _read_code(new_mail_acc)
        if not _submit_wizard_form(driver, field):
            return "NO_SUBMIT"
        print(f"  [{label}] submitted new address; Steam should now mail {new_email}")
        time.sleep(random.uniform(2.0, 4.0))

        # Step 3: confirm with the code sent to the NEW address.
        code = ""
        if _can_read_code(new_mail_acc):
            where = ("/api/read-code" if _can_use_mail_api(new_mail_acc)
                     else _webmail_url(new_email))
            print(f"  [{label}] waiting on {where} for the NEW mailbox {new_email}...")
            code = poll_new_code(new_mail_acc, before_new, want="credential_change")
        else:
            print(f"  [{label}] {_no_mailbox_reason(new_mail_acc)} — the confirmation "
                  f"code cannot be read automatically")
        if not code:
            try:
                code = input(f"  [{label}] enter the code emailed to the NEW address {new_email}: ").strip()
            except EOFError:
                code = ""
        if not code:
            print(f"  [{label}] no confirmation code for the new address — aborting.")
            # Steam has not switched the address yet at this point, so the account
            # is unchanged rather than half-migrated.
            return "NO_NEW_CODE"

        code_field = (driver.find_elements(By.ID, "forgot_login_code")
                      or driver.find_elements(By.CSS_SELECTOR, "input[name*='code'], input#code"))
        if not code_field:
            _dump_page(driver, label, "changeemail_confirm")
            print(f"  [{label}] confirmation-code field not found — dumped page.")
            return "NO_CONFIRM_FIELD"
        code_field[0].clear()
        code_field[0].send_keys(code)
        if not _submit_wizard_form(driver, code_field[0]):
            return "NO_SUBMIT"
        print(f"  [{label}] submitted confirmation code {code}")

        end = time.time() + 30
        while time.time() < end:
            body = ""
            try:
                body = (driver.find_element(By.TAG_NAME, "body").text or "").lower()
            except Exception:
                pass
            if ("email address has been changed" in body or "has been updated" in body
                    or "successfully" in body):
                print(f"  [{label}] ✅ email changed to {new_email}.")
                return "OK"
            time.sleep(1.0)

        _dump_page(driver, label, "changeemail_after")
        print(f"  [{label}] email change NOT confirmed — dumped page. Verify by hand "
              f"at https://store.steampowered.com/account/ before trusting it.")
        return "CHANGE_UNCONFIRMED"
    except Exception as e:
        print(f"  [{label}] change-email error: {e}")
        return "ERROR"


def update_db_email(db_id, new_email, new_mail_password, remote, key):
    """Point the DB row at the new mailbox after a successful change.

    The stored mail password is only overwritten when a new one is supplied: a row
    left holding the OLD mailbox's password alongside the NEW address would be worse
    than one holding nothing, because it looks usable."""
    sets = [f"email = '{new_email.replace(chr(39), chr(39) * 2)}'"]
    if new_mail_password:
        sets.append(f"email_password_enc = '{_crypto('enc', new_mail_password, key)}'")
    _d1(f"UPDATE steam_accounts SET {', '.join(sets)} WHERE id = {int(db_id)}", remote)


# --- Dashboard password-rotation queue (--drain-requests) --------------------
# The Steam dashboard (fungaming/steam Worker) can't change a password itself —
# Steam has no API for it, only this selenium flow does. So "Change pass" in the
# dashboard just queues a request; this script drains that queue: pull the pending
# logins, rotate each (exactly as --account would), and report the outcome back so
# the dashboard can show done/failed. Auth is the dashboard's own token (+ password
# if set), sent as x-dashboard-* headers — the same secrets the box uses.
import urllib.request  # noqa: E402  (kept local to this feature)
import urllib.error    # noqa: E402
import urllib.parse    # noqa: E402


def _dashboard_cfg():
    """(base_url, token, password) for the Steam dashboard, or ("", "", "").

    From the environment first, then TWITCH_DIR/.dev.vars (same one-gitignored-place
    pattern as ACCOUNT_ENC_KEY / MAIL_API_KEY), so the secrets never live in this file.
    Keys: STEAM_DASHBOARD_URL, STEAM_DASHBOARD_TOKEN, STEAM_DASHBOARD_PASSWORD.
    """
    cfg = {"STEAM_DASHBOARD_URL": "", "STEAM_DASHBOARD_TOKEN": "", "STEAM_DASHBOARD_PASSWORD": ""}
    for k in cfg:
        if os.environ.get(k):
            cfg[k] = os.environ[k].strip()
    path = os.path.join(TWITCH_DIR, ".dev.vars")
    if os.path.exists(path):
        for line in open(path, "r", encoding="utf-8"):
            for k in cfg:
                if cfg[k]:
                    continue
                m = re.match(rf"\s*(?:export\s+)?{k}\s*=\s*(.+)", line)
                if m:
                    cfg[k] = m.group(1).strip().strip('"').strip("'")
    return cfg["STEAM_DASHBOARD_URL"].rstrip("/"), cfg["STEAM_DASHBOARD_TOKEN"], cfg["STEAM_DASHBOARD_PASSWORD"]


def _dashboard_req(method, path, base, token, password, payload=None, timeout=30):
    """One request to the dashboard API. Returns parsed JSON (or {}); raises on HTTP error."""
    url = base + path
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("x-dashboard-token", token)
    if password:
        req.add_header("x-dashboard-password", password)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    with _opener_for(url).open(req, timeout=timeout) as r:
        raw = r.read().decode("utf-8", "replace")
    return json.loads(raw) if raw.strip() else {}


# A local `wrangler dev` dashboard must never go through the OS proxy: urllib picks up
# the macOS system proxy (e.g. 127.0.0.1:8080) even for localhost, and the proxy then
# answers 502 Bad Gateway instead of reaching the Worker.
_DIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1", "0.0.0.0"}


def _opener_for(url):
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    if host in _LOOPBACK_HOSTS or host.endswith(".localhost"):
        return _DIRECT_OPENER
    return urllib.request.build_opener()


def fetch_rotation_requests(base, token, password, limit=100):
    """Pending rotation requests, oldest first: list of {id, account_name, steam_id}."""
    out = _dashboard_req("GET", f"/api/change-password/requests?status=pending&limit={int(limit)}",
                         base, token, password)
    return out.get("requests", []) or []


def report_rotation_request(request_id, status, result, base, token, password):
    """Mark a queued request done/failed/processing. Best-effort; never raises."""
    try:
        _dashboard_req("POST", f"/api/change-password/requests/{int(request_id)}",
                       base, token, password,
                       payload={"status": status, "result": (result or "")[:400]})
        return True
    except Exception as e:
        detail = str(e)
        if isinstance(e, urllib.error.HTTPError):
            try:
                detail = f"HTTP {e.code}: {e.read().decode('utf-8', 'replace')[:160]}"
            except Exception:
                detail = f"HTTP {e.code}"
        print(f"  !  could not update dashboard request #{request_id} -> {status}: {detail}")
        return False


def fetch_dashboard_account(steam_id, base, token, password):
    """One account's login credentials from the dashboard, as a rotation dict.

    GET /api/accounts/<steam_id> returns the managed credentials in plaintext
    (the Steam Worker stores steam_password / email_password unencrypted), so no
    key is needed here — unlike the rental-D1 path, which decrypts password_enc.
    Returns a dict shaped like load_db_accounts_by_login's, plus steam_id for the
    write-back, or None if the account or its Steam password is missing."""
    out = _dashboard_req("GET", f"/api/accounts/{steam_id}", base, token, password)
    acc = (out or {}).get("account") or {}
    login = acc.get("account_name") or ""
    pw = acc.get("steam_password") or ""
    if not login or not pw:
        return None
    return {
        "db_id": None,          # no rental-D1 row — disables every D1-only skip/write
        "steam_id": acc.get("steam_id") or steam_id,
        "steam_user": login,
        "steam_pass": pw,
        "email": acc.get("email") or "",
        "email_pass": acc.get("email_password") or "",
        "refresh_token": acc.get("email_refresh_token") or "",
        "client_id": acc.get("email_client_id") or "",
        "last_expired": None,
        "rotated_at": None,
    }


def update_dashboard_password(steam_id, new_pass, base, token, password):
    """Write the rotated Steam password back to the dashboard (Turso).

    POST /api/accounts/<steam_id>/credentials sets steam_password directly. Raises
    on HTTP error so the caller can flag OK_DB_UPDATE_FAILED, matching how the
    rental-D1 path treats a failed write-back."""
    _dashboard_req("POST", f"/api/accounts/{steam_id}/credentials",
                   base, token, password, payload={"steam_password": new_pass})
    return True


def load_dashboard_accounts_by_login(logins, base, token, password):
    """Load specific accounts from the dashboard by login (the --account path).

    Each login is resolved to its steam_id via the accounts search, then its
    credentials are fetched the same way as the drain path. A login that matches no
    account, or matches but has no Steam password, is reported and skipped."""
    out = []
    for login in logins:
        try:
            res = _dashboard_req(
                "GET", f"/api/accounts?q={urllib.parse.quote(login)}",
                base, token, password)
        except Exception as e:
            print(f"  [{login}] dashboard lookup failed: {e}")
            continue
        # /api/accounts returns a bare array (no ?page) or {rows:[...]} (paged).
        rows = res if isinstance(res, list) else ((res or {}).get("rows") or [])
        match = next((r for r in rows
                      if str(r.get("account_name") or "").lower() == login.lower()), None)
        if not match or not match.get("steam_id"):
            print(f"  [{login}] not found on the dashboard — skipped.")
            continue
        acc = fetch_dashboard_account(match["steam_id"], base, token, password)
        if acc is None:
            print(f"  [{login}] found but has no stored Steam password — skipped.")
            continue
        out.append(acc)
    return out


def rescan_for_token(acc, new_pass, base, token, password):
    """Refresh the saved Steam refresh token after a password change.

    Changing the password revokes every existing Steam session, so the refresh token
    the box has cached for this account is now dead. Clear it and run ONE scan with
    the NEW password: the box logs in fresh and, on success, stores a new token. A
    Steam Guard prompt is answered from the mailbox when it is readable; otherwise the
    account is flagged for a manual scan.

    Best-effort and side-channel — the password change has already succeeded, so this
    never changes the rotation's status; it only returns a short note for the log and
    the queue result."""
    steam_id = acc.get("steam_id")
    user = acc.get("steam_user")
    if not steam_id or not user:
        return "token not refreshed (no steam_id/login)"
    # 1) Drop the revoked token so the scan logs in with the password — scanAccount
    #    prefers a cached token whenever one is present, and the cached one is dead.
    try:
        _dashboard_req("POST", f"/api/accounts/{steam_id}/credentials",
                       base, token, password, payload={"refresh_token": ""})
    except Exception as e:
        return f"token not refreshed (could not clear the old token: {e} — re-scan {user})"
    # The newest code already in the mailbox (likely the change-password one) — so the
    # Guard step can wait for a code NEWER than this rather than reuse it.
    before_code = ""
    if _can_read_code(acc):
        try:
            before_code = _read_code(acc, want="login") or ""
        except Exception:
            before_code = ""
    # 2) One scan with the new credentials. 200 => token already saved; 202 => Steam
    #    Guard needs a code first.
    try:
        res = _dashboard_req("POST", "/api/scan", base, token, password,
                             payload={"text": f"{user}:{new_pass}", "rescan": True},
                             timeout=200)
    except Exception as e:
        return f"token not refreshed (scan request failed: {e} — re-scan {user} from the dashboard)"
    if not (isinstance(res, dict) and res.get("need_guard") and res.get("session_id")):
        if isinstance(res, dict) and res.get("ok"):
            return "token refreshed (scan ok)"
        reason = (res.get("reason") if isinstance(res, dict) else None) or str(res)[:120]
        return f"token not refreshed (scan: {reason} — re-scan {user})"
    sid = res["session_id"]
    if not _can_read_code(acc):
        return (f"scan needs a Steam Guard code and {user}'s mailbox can't be read "
                f"({_no_mailbox_reason(acc)}) — finish the scan from the dashboard")
    code = poll_new_code(acc, before_code, want="login")
    if not code:
        return f"scan needs a Steam Guard code and none arrived — finish the scan for {user} manually"
    try:
        _dashboard_req("POST", f"/api/accounts/login/{sid}/guard",
                       base, token, password, payload={"code": code})
    except Exception as e:
        return f"token not refreshed (guard submit failed: {e} — re-scan {user})"
    # Poll the login session until it finishes (bounded; the box's own TTL is longer).
    for _ in range(90):
        time.sleep(2)
        try:
            st = _dashboard_req("GET", f"/api/accounts/login/{sid}", base, token, password)
        except Exception:
            continue
        status = st.get("status") if isinstance(st, dict) else None
        if status == "done":
            return "token refreshed (scan ok)"
        if status == "error":
            return f"token not refreshed (scan error: {st.get('reason') or ''} — re-scan {user})"
    return f"token refresh still running — check the dashboard for {user}"


def main():
    args = sys.argv[1:]
    # --force means "re-do accounts the result file already lists". It does NOT
    # waive the 24-hour interval: that was one flag doing two unrelated jobs, and
    # the everyday job (the result file retires a login for good after one OK row,
    # so a re-rented account is never rotated again without --force) meant --force
    # was on every invocation — which silently switched off the safety it was
    # sharing a flag with. An account rotated at 20:35 was rotated again at 21:49.
    #
    # Waiving the interval is now its own deliberate flag. It implies --force,
    # because an account rotated an hour ago is by definition in the result file,
    # and being stopped by the done-list while asking to override the interval
    # would just be confusing.
    force_interval = "--force-interval" in args
    force = force_interval or "--force" in args
    # Rotate a login whose rental is still LIVE. Its own flag, and off by default:
    # a rotation mid-rental locks a paying customer out of what they are holding, so
    # it must be asked for in as many words. --force and --account are not that ask —
    # they are the everyday "do this one again" flags, and --account used to waive
    # this check silently, which is precisely how a live renter's password got
    # replaced under them (the OK_STILL_RENTED rows).
    allow_rented = "--allow-rented" in args
    assume_yes = "--yes" in args
    keep_open = "--keep-open" in args
    use_db = "--db" in args
    remote = "--remote" in args
    # --account <login>[,<login>...] : force a password change for these specific
    # accounts (bypasses the rental-over selection and the already-done skip).
    account_logins = _cli_values(args, "account")
    # --drain-requests : pull the logins the dashboard queued ("Change pass") and
    # rotate them, reporting each outcome back. Implies --db (accounts come from D1
    # by login, exactly like --account). Needs STEAM_DASHBOARD_URL/_TOKEN(/_PASSWORD).
    drain_requests = "--drain-requests" in args
    # --skip <login>[,<login>...] : the inverse of --account. Remove these logins from
    # whatever set would otherwise run — a batch --db sweep minus the few that keep
    # erroring or are being handled by hand. Repeatable, comma-separated, case-
    # insensitive. Applied AFTER --account, so `--account a,b,c --skip b` runs a and c.
    skip_logins = _cli_values(args, "skip")
    # --repair-db writes passwords that were already changed on Steam but never made
    # it into the database. Touches no browser and no Steam account.
    repair_db = "--repair-db" in args
    # --mode email changes the account's contact ADDRESS instead of its password.
    mode = (_cli_values(args, "mode") or ["password"])[0].lower()
    if mode not in ("password", "email"):
        print("--mode must be 'password' or 'email'.")
        sys.exit(1)
    new_email = (_cli_values(args, "new-email") or [""])[0]
    new_mail_password = (_cli_values(args, "new-email-password") or [""])[0]
    # --new-password <pw> : set this EXACT password on every account instead of a
    # freshly generated one per account. Read raw (commas/spaces kept) — see _cli_raw.
    # Empty means "generate as usual", so the default path is untouched.
    fixed_new_password = _cli_raw(args, "new-password")
    # Which Chrome profile — see the PROFILE_BASE / SHARED_PROFILE block. Raw values: a
    # path may contain spaces or commas.
    global PROFILE_BASE, SHARED_PROFILE
    shared_arg = (_cli_raw(args, "profile") or os.environ.get("STEAM_CHPW_PROFILE", "")).strip()
    dir_arg = (_cli_raw(args, "profile-dir") or os.environ.get("STEAM_CHPW_PROFILE_DIR", "")).strip()
    if shared_arg and dir_arg:
        print("--profile (one shared profile) and --profile-dir (one per login) are exclusive — pick one.")
        sys.exit(1)
    if "--no-profile" in args:
        pass  # throwaway profile per account
    elif dir_arg:
        PROFILE_BASE = os.path.abspath(os.path.expanduser(dir_arg))
        os.makedirs(PROFILE_BASE, mode=0o700, exist_ok=True)
        print(f"[profile] persistent Chrome profiles under {PROFILE_BASE} (one per login)")
    elif shared_arg or os.path.isdir(DEFAULT_SHARED_PROFILE):
        SHARED_PROFILE = os.path.abspath(os.path.expanduser(shared_arg or DEFAULT_SHARED_PROFILE))
        if not os.path.isdir(SHARED_PROFILE):
            print(f"--profile: {SHARED_PROFILE} does not exist.")
            sys.exit(1)
        # Checked once up front too, so a profile held by another Chrome stops the run
        # with one clear message rather than failing every account in turn.
        owner = _profile_lock_owner(SHARED_PROFILE)
        if owner:
            print(f"Chrome profile {SHARED_PROFILE} is in use by a running Chrome (PID {owner}).\n"
                  f"Close that window (steam_auto_login / steam_open_profiles?) and re-run, "
                  f"or pass --no-profile.")
            sys.exit(1)
        print(f"[profile] shared Chrome profile {SHARED_PROFILE} — Steam is signed out before "
              f"and after each account (--no-profile to use a throwaway one)")
    # Positional = not a flag AND not the value of a flag that takes one. "Anything not
    # starting with --" used to count the VALUE too, so `--profile ~/p accounts.txt`
    # (or `--account x file.txt`) made the flag's value the input file.
    VALUE_FLAGS = {"--account", "--skip", "--mode", "--new-email", "--new-email-password",
                   "--new-password", "--profile", "--profile-dir"}
    positional, skip_next = [], False
    for a in args:
        if skip_next:
            skip_next = False
            continue
        if a in VALUE_FLAGS:
            skip_next = True
            continue
        if not a.startswith("--"):
            positional.append(a)
    input_file = positional[0] if positional else INPUT_FILE

    # --drain-requests: ask the dashboard what it queued, then rotate exactly those
    # logins (as if they had been named with --account) and report each result back.
    # Done here so the rest of main() sees a normal --db + --account run.
    drain_map = {}        # login (lower) -> request id, for reporting the outcome
    dashboard_mode = False   # accounts sourced from the Steam dashboard, not rental D1
    dashboard_accounts = []  # the rotation dicts built from the queued requests
    dash_base = dash_token = dash_password = ""
    # Source accounts from this repo's Steam dashboard (Turso) — the queue AND the
    # credentials AND the write-back all live there, the rental D1 is not involved —
    # when draining the queue, when --dashboard is given, or for a plain --account run
    # (this repo has no accounts file). --db forces the legacy rental-D1 path instead.
    # dashboard_mode keeps use_db off, which disables every rental-D1 skip/write and
    # makes record() report only to the queue (no log_rotation).
    dashboard_flag = "--dashboard" in args
    if drain_requests or dashboard_flag or (account_logins and not use_db):
        dash_base, dash_token, dash_password = _dashboard_cfg()
        if dash_base and dash_token:
            dashboard_mode = True
        elif drain_requests or dashboard_flag:
            print("This needs the dashboard URL + token. Set STEAM_DASHBOARD_URL and "
                  "STEAM_DASHBOARD_TOKEN (and STEAM_DASHBOARD_PASSWORD if the dashboard "
                  f"uses one) in the environment or {os.path.join(TWITCH_DIR, '.dev.vars')}.")
            sys.exit(1)
        # else: a bare --account with no dashboard configured falls through to file mode.

    if dashboard_mode and drain_requests:
        try:
            pending = fetch_rotation_requests(dash_base, dash_token, dash_password)
        except Exception as e:
            detail = str(e)
            if isinstance(e, urllib.error.HTTPError):
                detail = (f"HTTP {e.code} — check STEAM_DASHBOARD_TOKEN/PASSWORD"
                          if e.code == 401 else f"HTTP {e.code}")
            print(f"--drain-requests: could not read the queue from {dash_base}: {detail}")
            sys.exit(1)
        if not pending:
            print(f"[drain] no pending password-change requests at {dash_base}. Nothing to do.")
            return
        # Optional filter: `--drain-requests --account millahoeve[,...]` drains only
        # those queued logins and leaves the rest of the queue pending. With no
        # --account, the whole pending queue is drained.
        wanted = {s.lower() for s in account_logins}
        if wanted:
            print(f"[drain] restricting to --account filter: {', '.join(sorted(wanted))}")
        account_logins = []   # rebuilt from what is actually picked up
        # Order preserved (oldest first); dedupe in case the same login was queued twice.
        seen = set()
        for r in pending:
            login = str(r.get("account_name") or "").strip()
            steam_id = str(r.get("steam_id") or "").strip()
            rid = r.get("id")
            if not login or login.lower() in seen:
                continue
            if wanted and login.lower() not in wanted:
                continue
            seen.add(login.lower())
            # Pull this account's credentials from the dashboard (Turso). A request
            # with no steam_id, or one the dashboard can't resolve to a usable login +
            # password, is closed as failed rather than left pending forever.
            acc = None
            if steam_id:
                try:
                    acc = fetch_dashboard_account(steam_id, dash_base, dash_token, dash_password)
                except Exception as e:
                    print(f"  [{login}] could not load credentials from dashboard: {e}")
            if acc is None:
                report_rotation_request(
                    rid, "failed", "account not found on dashboard or missing steam_password",
                    dash_base, dash_token, dash_password)
                continue
            drain_map[login.lower()] = rid
            dashboard_accounts.append(acc)
            account_logins.append(login)
        if not dashboard_accounts:
            print(f"[drain] nothing rotatable at {dash_base} — every pending request was unusable.")
            return
        print(f"[drain] {len(dashboard_accounts)} account(s) queued for rotation at {dash_base}: "
              f"{', '.join(account_logins)}")
        # Flip them to 'processing' so a second drainer (or an impatient re-run) does
        # not pick the same ones up. Best-effort — the real outcome is reported later.
        for login, rid in drain_map.items():
            report_rotation_request(rid, "processing", "picked up by drainer",
                                    dash_base, dash_token, dash_password)
    elif dashboard_mode:
        # --account / --dashboard: rotate specific named logins, sourced from the
        # dashboard rather than the queue. (A bare --dashboard with no --account has
        # no selection to make — the queue path is --drain-requests.)
        if not account_logins:
            print("--dashboard needs --account <login> — or use --drain-requests to take "
                  "the whole queue.")
            sys.exit(1)
        print(f"[dashboard] source: {dash_base} — rotating {len(account_logins)} named "
              f"account(s): {', '.join(account_logins)}")
        dashboard_accounts = load_dashboard_accounts_by_login(
            account_logins, dash_base, dash_token, dash_password)
        if not dashboard_accounts:
            print("[dashboard] none of the named accounts could be loaded.")
            sys.exit(1)
        account_logins = [a["steam_user"] for a in dashboard_accounts]
        # If any named account also has a pending queue request, adopt it so a
        # successful rotation closes the request too (keeps the dashboard consistent).
        try:
            present = {a["steam_user"].lower() for a in dashboard_accounts}
            for r in fetch_rotation_requests(dash_base, dash_token, dash_password):
                ln = str(r.get("account_name") or "").lower()
                if ln in present and ln not in drain_map:
                    drain_map[ln] = r.get("id")
                    report_rotation_request(r.get("id"), "processing", "picked up by --account",
                                            dash_base, dash_token, dash_password)
        except Exception:
            pass

    enc_key = ""
    if dashboard_mode:
        # Accounts already loaded from the dashboard above. Passwords land in a local
        # result file (same format as the other modes) for recovery if a write-back
        # fails; the authoritative store is the dashboard credentials endpoint.
        result_file = os.path.join(
            os.path.dirname(os.path.abspath(__file__)), "dashboard_rotate_results.txt")
        accounts = dashboard_accounts
    elif use_db:
        # Source accounts from the twitch rental D1 instead of a file.
        enc_key = _load_enc_key()
        if not enc_key:
            checked = os.path.join(TWITCH_DIR, ".dev.vars")
            print(
                "ACCOUNT_ENC_KEY not found. Set it in the environment "
                "(ACCOUNT_ENC_KEY=... python3 ...), or add a line "
                f"'ACCOUNT_ENC_KEY=...' to {checked}.\n"
                "If that path is the wrong repo, point TWITCH_DIR at the twitch "
                "project that holds the key (TWITCH_DIR=/path/to/twitch python3 ...). "
                "It must match the key the Worker used to encrypt the stored credentials."
            )
            sys.exit(1)
        result_file = os.path.join(
            os.path.dirname(os.path.abspath(__file__)), "rental_rotate_results.txt")
        where = "REMOTE (production)" if remote else "local"

        if repair_db:
            repair_failed_db_writes(result_file, remote, enc_key, where)
            return
        try:
            if account_logins:
                what = "email change" if mode == "email" else "password change"
                print(f"[db] source: twitch D1 '{D1_DB_NAME}' ({where}) — FORCING "
                      f"{what} for {len(account_logins)} specified account(s): "
                      f"{', '.join(account_logins)}")
                accounts = load_db_accounts_by_login(account_logins, remote, enc_key)
            else:
                print(f"[db] source: twitch D1 '{D1_DB_NAME}' ({where}) — rotating "
                      f"passwords for accounts whose rental is over.")
                accounts = load_accounts_from_db(
                    remote, enc_key, force=force_interval, force_all=force)
        except Exception as e:
            print(f"[db] failed to load accounts from D1: {e}")
            sys.exit(1)
    else:
        if not os.path.exists(input_file):
            print(f"Input file not found: {input_file}")
            sys.exit(1)
        result_file = input_file + ".newpass.txt"
        accounts = load_accounts(input_file)
        if account_logins:
            wanted = {s.lower() for s in account_logins}
            accounts = [a for a in accounts if a["steam_user"].lower() in wanted]
            print(f"[account] limiting to {len(accounts)} specified account(s).")

    # --skip removes named logins from whatever was loaded, in every mode. Done here,
    # after both the --db and file branches, so one filter covers them all — and after
    # --account, so it narrows an explicit list too.
    if skip_logins:
        skip = {s.lower() for s in skip_logins}
        before = len(accounts)
        accounts = [a for a in accounts if a["steam_user"].lower() not in skip]
        removed = before - len(accounts)
        print(f"[skip] excluding {removed} named account(s); {len(accounts)} remain.")
        # None matched usually means a typo, and silently doing nothing would hide it.
        if removed == 0:
            print("[skip] note: none of the --skip logins matched the loaded set — "
                  "nothing was excluded (check for typos).")

    if not accounts:
        print("No accounts to process.")
        return

    # A fixed --new-password is a deliberate override of the per-account random one,
    # and the way it can go wrong is silent, so it is called out once up front rather
    # than left to be noticed in the result file. It is ignored in email mode (which
    # never touches the password), and it warns — but does not block — when the value
    # is weak or shared across many accounts, because both are legitimate for a
    # one-off manual reset and the operator has asked for this value on purpose.
    if fixed_new_password:
        if mode == "email":
            print("  ⚠️  --new-password is ignored in --mode email (the password is "
                  "not changed in this mode).")
        else:
            print(f"  ⚠️  --new-password set: every one of the {len(accounts)} account(s) "
                  f"will be given the SAME password.")
            weak = (len(fixed_new_password) < 8
                    or not any(c.islower() for c in fixed_new_password)
                    or not any(c.isupper() for c in fixed_new_password)
                    or not any(c.isdigit() for c in fixed_new_password))
            if weak:
                print("      Note: it is shorter/simpler than the passwords this script "
                      "normally generates — Steam may reject it (needs 8+ chars). If a "
                      "change fails on the reset page, that is the likely reason.")
            if len(accounts) > 1:
                print("      Note: reusing one password across accounts means one leak "
                      "exposes them all. Fine for a one-off reset; not for the pool.")

    if mode == "email":
        if not new_email:
            print("--mode email needs --new-email <address>.")
            sys.exit(1)
        if "@" not in new_email or new_email.strip() != new_email:
            print(f"--new-email does not look like an address: {new_email!r}")
            sys.exit(1)
        # One address cannot serve several accounts, and a bulk run would silently
        # point the whole batch at one mailbox — whoever holds it could then reset
        # every one of those passwords.
        if len(accounts) != 1:
            print(f"--mode email changes ONE account at a time; {len(accounts)} selected.")
            print("Pick one with --account <login>.")
            sys.exit(1)
        if not _is_graph_mailbox(new_email) and not _webmail_url(new_email):
            print(f"note: {new_email} is neither outlook/hotmail nor a known webmail "
                  f"host, so Steam's confirmation code cannot be read automatically "
                  f"— you will be prompted for it.")
        elif _webmail_url(new_email) and not new_mail_password:
            print(f"note: {new_email} is read over its webmail, which needs its "
                  f"password — pass --new-email-password to read the confirmation "
                  f"code automatically.")

    # DB runs cap it at the rotation interval; file runs have no other memory, so
    # they keep the permanent list. See load_done().
    done = (
        set()
        if (force or account_logins)
        else load_done(result_file, max_age_sec=MIN_ROTATION_INTERVAL_SEC if use_db else None)
    )
    todo = [a for a in accounts if a["steam_user"] not in done]
    # Drain mode: a queued login that didn't survive loading/filtering (not in the
    # rental DB, or removed by --skip) will never reach record(), so close its request
    # here instead of leaving it stuck on 'processing'.
    if drain_map:
        present = {a["steam_user"].lower() for a in todo}
        for login, rid in drain_map.items():
            if login not in present:
                print(f"  !  [{login}] queued but not loaded (filtered by --skip, or "
                      f"already rotated within the interval) — marking its request failed.")
                report_rotation_request(rid, "failed", "not loaded (filtered or too recent)",
                                        dash_base, dash_token, dash_password)
    source = (f"dashboard {dash_base}" if dashboard_mode
              else (f"D1 {'remote' if remote else 'local'}" if use_db else input_file))
    print(f"===== run started {datetime.now().strftime('%Y-%m-%d %H:%M:%S')} "
          f"(mode={mode}, source={source}) =====")
    print(f"Loaded {len(accounts)} account(s); {len(todo)} to process "
          f"({len(accounts) - len(todo)} already done)"
          f"{' [FORCE]' if force else ''}{' [ACCOUNT]' if account_logins else ''}.")
    if not todo:
        print("Nothing to do.")
        return

    # Fill in refresh_token/client_id from the tokens file for accounts that
    # don't carry them inline, so the email code can be read automatically.
    refresh_tokens = load_refresh_tokens()
    if refresh_tokens:
        print(f"Loaded {len(refresh_tokens)} token(s) from "
              f"{_find_tokens_file(REFRESH_TOKENS_FILE)}.")
    for a in todo:
        if not a.get("refresh_token") and a.get("email"):
            tok = refresh_tokens.get(a["email"].lower())
            if tok:
                a["refresh_token"], a["client_id"] = tok

    # Production is irreversible (real password changes + live DB writes): confirm.
    # --force also skips this, but it additionally re-does accounts already
    # rotated, which is wrong for a scheduled run: nothing here removes an account
    # from the selection after a success, so a forced hourly job would change the
    # same passwords again every hour. --yes skips only the prompt.
    if use_db and remote and not force and not assume_yes:
        what = (f"move {todo[0]['steam_user']}'s contact email to {new_email}"
                if mode == "email"
                else f"change Steam passwords for {len(todo)} account(s)")
        try:
            ans = input(f"[db] About to {what} on PRODUCTION and update the live DB. "
                        f"Type 'yes' to proceed: ").strip().lower()
        except EOFError:
            ans = ""
        if ans not in ("yes", "y"):
            print("Aborted.")
            return

    chrome_path = _get_chrome_path()

    def record(steam_user, email, old_pass, new_pass, status, db_id=None, detail=""):
        """One outcome, written to the result file AND (in --db mode) to the database.

        Two destinations because they answer different questions. The file keeps the
        passwords, which is what a half-failed rotation has to be recovered from, and
        it stays local. The database keeps what happened — no passwords — so the
        other copy of this script and the admin panel can both see it.

        The DB write is best-effort on purpose: losing a log line must never turn a
        completed rotation into a failure, and the file line has already landed.
        """
        ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        with open(result_file, "a", encoding="utf-8") as f:
            f.write(f"{steam_user}|{email}|{old_pass}|{new_pass}|{status}|{ts}\n")
        # Report the outcome back to the dashboard queue, if this account came from
        # it. OK* clears the request (done); anything else — a failure or a SKIPPED_*
        # that means "can't rotate now" (too recent, re-rented) — marks it failed with
        # the reason, so the queue drains and the dashboard shows what happened rather
        # than re-queuing the same login forever.
        rid = drain_map.get(str(steam_user).lower())
        if rid is not None:
            report_rotation_request(
                rid, "done" if status.startswith("OK") else "failed",
                f"{status}{': ' + detail if detail else ''}",
                dash_base, dash_token, dash_password)
        if not use_db:
            return
        try:
            log_rotation(db_id, steam_user, mode, status, detail, remote)
        except Exception as e:
            print(f"  [{steam_user}] rotation log not written: {str(e).splitlines()[0][:120]}")

    for n, acc in enumerate(todo, start=1):
        user = acc["steam_user"]
        # The release time is in the header because it is what the queue is ordered
        # by: without it, "why this account now" is unanswerable from the log.
        freed = acc.get("last_expired")
        when = (f" — rental ended {datetime.fromtimestamp(int(freed)).strftime('%Y-%m-%d %H:%M')}"
                if freed else "")
        print(f"\n===== [{n}/{len(todo)}] {user}{when} =====")

        # Already rotated today, by this run's own earlier pass or by the other copy
        # of this script on another machine. Checked here as well as in the selection
        # query because a run takes minutes per account, and re-read from the database
        # rather than trusted from memory for exactly that reason.
        #
        # --force-interval is the deliberate override. Neither --force nor --account
        # is: both are everyday flags for "do this one again", and a retry of
        # something that just happened is precisely what must not re-rotate. A
        # failed attempt writes no timestamp, so an ordinary retry is unaffected.
        #
        # Only in password mode. `--mode email` moves the contact ADDRESS and leaves
        # the password alone, so a rotation earlier today is no reason to refuse it —
        # and refusing would be worse than a no-op, since the run would record a
        # SKIPPED_TOO_RECENT row for an email change nobody had asked to rate-limit.
        if mode != "password":
            pass
        elif not force_interval and acc.get("db_id") is not None and use_db:
            try:
                left = rotated_recently_in_db(acc["db_id"], remote)
                if left:
                    print(f"  ⏭️  [{user}] SKIPPED — password changed less than "
                          f"{MIN_ROTATION_INTERVAL_HOURS}h ago; rotatable again in "
                          f"{format_wait(left)} (pass --force-interval to override).")
                    record(user, acc["email"], acc["steam_pass"], "", "SKIPPED_TOO_RECENT",
                           acc.get("db_id"),
                           f"rotatable again in {format_wait(left)}")
                    continue
            except Exception as e:
                # Cannot prove it was not just rotated, so do not gamble a second
                # Guard email and a password nobody has recorded.
                print(f"  ⏭️  [{user}] SKIPPED — rotation-interval re-check failed ({e}).")
                record(user, acc["email"], acc["steam_pass"], "", "SKIPPED_TOO_RECENT",
                       acc.get("db_id"), f"interval re-check failed ({e})")
                continue
        elif not force_interval and not use_db:
            left = rotated_recently_in_file(result_file, user)
            if left:
                print(f"  ⏭️  [{user}] SKIPPED — password changed less than "
                      f"{MIN_ROTATION_INTERVAL_HOURS}h ago; rotatable again in "
                      f"{format_wait(left)} (pass --force-interval to override).")
                record(user, acc["email"], acc["steam_pass"], "", "SKIPPED_TOO_RECENT",
                       acc.get("db_id"), f"rotatable again in {format_wait(left)}")
                continue

        # Nothing has happened to this account since it was last rotated, so the
        # password it holds has never left the shop. --force is the override, and
        # the right one: "re-do it even though the records say it is done" is exactly
        # what this is. --account alone is not, since naming a login is usually a
        # retry, and a retry of a rotation that already succeeded is this same waste.
        if mode == "password" and use_db and acc.get("db_id") is not None and not force:
            try:
                idle = held_since_rotation(acc["db_id"], remote)
            except Exception as e:
                # Unlike the live-rental check, being unsure here is harmless: the
                # worst case is one rotation that was not strictly needed.
                idle = None
                print(f"  [{user}] rental-since-rotation check failed ({e}); rotating anyway.")
            if idle:
                print(f"  ⏭️  [{user}] SKIPPED — {idle}. Nothing to rotate "
                      f"(pass --force to rotate anyway).")
                record(user, acc["email"], acc["steam_pass"], "", "SKIPPED_NOT_RENTED",
                       acc.get("db_id"), idle)
                continue

        # Re-check the pool before touching Steam — for EVERY account, --account
        # included. The rule is "rotate only after the rental is over", and an
        # account named on the command line is no more free than one the sweep
        # picked: --account skips the SELECTION (it loads a login whatever its
        # status), which is not the same as permission to take a live rental away
        # from the person paying for it. Waiving this needs --allow-rented.
        if use_db and acc.get("db_id") is not None and not allow_rented:
            try:
                blocked = rental_restarted(acc["db_id"], remote)
            except Exception as e:
                # Cannot prove the account is free, so do not gamble a live rental.
                blocked = f"re-check failed ({e})"
            if blocked:
                print(f"  ⏭️  [{user}] SKIPPED — {blocked}. The password stays as it "
                      f"is (pass --allow-rented to rotate anyway).")
                record(user, acc["email"], acc["steam_pass"], "", "SKIPPED_RERENTED",
                       acc.get("db_id"), blocked)
                continue

        # Anything still alive belongs to the PREVIOUS account: only --keep-open
        # leaves a browser behind, and keeping every one of them is what turns a
        # six-account sweep into twelve Chromes. Keeping the LAST account's is what
        # --keep-open is for.
        close_all_drivers()

        driver = None
        # Hoisted so the finally can close the second mailbox a change-email run
        # opens: that session is cached on this dict rather than on `acc`, so
        # close_mail_session(acc) never reached it and it outlived the run.
        new_mail_acc = None
        # A fixed --new-password is set verbatim on every account; otherwise each
        # account gets its own fresh random one.
        new_pass = fixed_new_password or generate_password()
        token_note = ""   # dashboard mode: result of the post-rotation token refresh
        try:
            profile = _profile_for(user)
            if profile:
                print(f"  [{user}] Chrome profile: {profile}")
            driver = create_driver(chrome_path, profile)
            # Shared profile: whatever account signed in last is still signed in. Clear
            # it and PROVE it is gone before this account logs in — otherwise
            # steam_login() reports "already logged in" and the wizard changes the
            # previous account's password. Cannot prove it → skip, never guess.
            if SHARED_PROFILE and not _steam_signout(driver, user):
                print(f"  ⏭️  [{user}] SKIPPED — could not sign the shared profile out of the "
                      f"previous Steam session; refusing to change a password on an unknown account.")
                record(user, acc["email"], acc["steam_pass"], "", "SKIPPED_SHARED_SESSION",
                       acc.get("db_id"), "shared profile still signed in after clearing")
                continue
            if not steam_login(driver, acc):
                # Keep the evidence: a bare LOGIN_FAILED (four of them on 2026-10-05)
                # cannot be told apart — wrong password, Steam Guard, rate limit, the
                # page never loading. Page + screenshot on disk, and where it ended up
                # plus any error Steam showed in the rotation log (no credentials).
                why = _login_failure_detail(driver)
                _dump_page(driver, user, "login")
                try:
                    driver.save_screenshot(f"chpw_login_{user}.png")
                except Exception:
                    pass
                record(user, acc["email"], acc["steam_pass"], "", "LOGIN_FAILED",
                       acc.get("db_id"), why)
                print(f"  ❌ [{user}] LOGIN_FAILED — {why}")
                continue
            if mode == "email":
                # An account-shaped dict for the NEW mailbox, so the existing code
                # readers work on it unchanged.
                new_mail_acc = {
                    "steam_user": user,
                    "email": new_email,
                    # --new-email-password doubles as the webmail credential, so a
                    # qinianstm.com destination can be confirmed without a prompt.
                    "email_pass": new_mail_password,
                    "refresh_token": "",
                    "client_id": "",
                }
                status = change_email(driver, acc, new_email, new_mail_acc)
                if status == "OK" and use_db and acc.get("db_id") is not None:
                    try:
                        _db_write_with_retry(
                            user,
                            lambda: update_db_email(acc["db_id"], new_email,
                                                    new_mail_password, remote, enc_key))
                        print(f"  [{user}] DB email updated -> {new_email}"
                              + ("" if new_mail_password
                                 else "  (mail password NOT updated — pass "
                                      "--new-email-password so the row is usable)"))
                    except Exception as e:
                        print(f"  [{user}] DB email update FAILED: {e}")
                        status = "OK_DB_UPDATE_FAILED"
                # The password is untouched in this mode, so record the existing one
                # rather than a generated one that was never set.
                record(user, new_email, acc["steam_pass"], "", status,
                       acc.get("db_id"), f"new address {new_email}")
                icon = "✅" if status.startswith("OK") else "⚠️"
                print(f"  {icon} [{user}] {status}")
                continue
            status = change_password(driver, acc, acc["steam_pass"], new_pass)
            # On success in --db mode, write the new (encrypted) password back to
            # the rental DB so the freed account carries the rotated credential.
            if status == "OK" and use_db:
                try:
                    new_status = _db_write_with_retry(
                        user, lambda: update_db_password(acc["db_id"], new_pass, remote, enc_key))
                    print(f"  [{user}] DB password_enc updated, status={new_status or '?'} "
                          f"(id={acc['db_id']}).")
                    if new_status in ("sold", "disabled"):
                        # Only reachable via --account. Left alone on purpose: it
                        # is not part of the rental pool any more.
                        print(f"  ℹ️  [{user}] password rotated but status kept as "
                              f"'{new_status}' — not returned to the rental pool.")
                        status = f"OK_KEPT_{new_status.upper()}"
                    elif new_status and new_status != "available":
                        # Only reachable via --account: the account is still out on
                        # a live rental, so it was deliberately NOT returned to the
                        # pool. The renter is now holding a dead password.
                        print(f"  ⚠️  [{user}] still on an ACTIVE rental — left as "
                              f"'{new_status}' instead of 'available'. That renter's "
                              f"password is now stale: send them the new one, or end "
                              f"the rental before rotating.")
                        status = "OK_STILL_RENTED"
                except Exception as e:
                    print(f"  [{user}] DB update FAILED after retries: {e}")
                    print(f"  ⚠️  [{user}] Steam now has the NEW password but the "
                          f"database still has the old one, and the account is still "
                          f"rentable — the next customer would get a dead login. "
                          f"The new password is in the result file; write it to the DB "
                          f"with:\n"
                          f"        python scripts/steam_change_password.py --db"
                          f"{' --remote' if remote else ''} --repair-db")
                    status = "OK_DB_UPDATE_FAILED"
            # Dashboard-sourced run: write the new password back to the Steam
            # dashboard (Turso) via the credentials endpoint. A failed write-back is
            # flagged exactly like the rental-D1 one — Steam already has the new
            # password, so the account now carries a credential the store cannot see.
            elif status == "OK" and dashboard_mode:
                try:
                    update_dashboard_password(acc["steam_id"], new_pass,
                                              dash_base, dash_token, dash_password)
                    print(f"  [{user}] dashboard password updated (steam_id={acc['steam_id']}).")
                except Exception as e:
                    print(f"  [{user}] dashboard password update FAILED: {e}")
                    print(f"  ⚠️  [{user}] Steam now has the NEW password but the dashboard "
                          f"still has the old one. The new password is in {result_file}.")
                    status = "OK_DB_UPDATE_FAILED"
                # The password change revoked the saved refresh token. Scan with the new
                # password to capture a fresh one, so the box can still log in.
                if status.startswith("OK"):
                    token_note = rescan_for_token(acc, new_pass,
                                                  dash_base, dash_token, dash_password)
                    icon = "✅" if "refreshed" in token_note else "⚠️"
                    print(f"  {icon} [{user}] {token_note}")
            recorded_new = new_pass if status.startswith("OK") else ""
            record(user, acc["email"], acc["steam_pass"], recorded_new, status,
                   acc.get("db_id"), token_note)
            icon = "✅" if status.startswith("OK") else "⚠️"
            print(f"  {icon} [{user}] {status}")
        except Exception as e:
            print(f"  [{user}] error: {e}")
            record(user, acc["email"], acc["steam_pass"], "", "ERROR",
                   acc.get("db_id"), str(e).splitlines()[0][:200])
        finally:
            if not keep_open:
                # Shared profile: sign out before closing, so the profile is not left
                # logged into a shop account for the next tool (steam_auto_login…) or
                # the next run. Best effort — the next account signs out first anyway.
                if SHARED_PROFILE and driver is not None:
                    try:
                        _steam_signout(driver, user)
                    except Exception:
                        pass
                # Both browsers, unconditionally: Steam's and the mailbox's.
                close_driver(driver)
                close_mail_session(acc)
                if new_mail_acc is not None:
                    close_mail_session(new_mail_acc)
            time.sleep(random.uniform(1.5, 3.0))

    if keep_open:
        print("⏸  --keep-open — browser window(s) stay open. Press Ctrl+C to exit.")
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
