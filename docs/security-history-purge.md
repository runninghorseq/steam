# Runbook: purge leaked secrets from git history

Plaintext secrets were committed to this repo and **pushed** to the remote
(`git@github.com:runninghorseq/steam.git`). Commit `1b82fcb` stopped tracking them
going forward, but they remain in historical commits on the remote. This runbook
removes them from history and — more importantly — rotates them.

> **Read this first.** Rewriting history does **not** un-leak anything. Any secret
> that was ever pushed to GitHub must be treated as **compromised**: it may sit in
> forks, clones, pull-request refs, and GitHub's own cached views that a history
> rewrite does not reach. **Rotation is the real fix; the rewrite only limits
> further spread.** Do the rotation (Step 1) even if you decide not to rewrite.

## What leaked

| Path | Secret | In history |
| --- | --- | --- |
| `steam_accounts.db` | Plaintext Steam account credentials (and email refresh tokens) | 7 commits |
| `bruno/environments/Box.bru` | Dashboard/feed bearer token | 3 commits |

Confirm the current scope before and after:

```bash
git log --oneline --all -- steam_accounts.db 'bruno/environments/Box.bru'
```

## Step 1 — Rotate the secrets (do this regardless)

1. **`Box.bru` bearer token** — whichever Worker secret it held (`DASHBOARD_TOKEN`
   or `FEED_TOKEN`). Rotate it and update every consumer:
   ```bash
   # generate a new value, then (run yourself — deploy/secret writes are hand-run):
   #   wrangler secret put DASHBOARD_TOKEN      # or FEED_TOKEN
   ```
   Update `.dev.vars` locally and the Bruno env (which is now gitignored).
2. **Steam account credentials in `steam_accounts.db`** — these are real account
   passwords. Treat them as exposed and rotate via the existing admin
   password-rotation pipeline (`scripts/steam_change_password.py --drain-requests`
   after enqueuing changes from the dashboard). Prioritise funded / high-value
   accounts. Email refresh tokens stored alongside them should also be re-issued
   where feasible.

Rotation is what actually closes the exposure. Everything below is cleanup.

## Step 2 — Rewrite history

### Preconditions

- **Coordinate first.** A history rewrite changes every commit hash. Branches on
  the remote are `master`, `main`, and `abc`. Everyone with a clone must stop
  pushing, and will need to re-clone (or hard-reset) afterwards. Open PRs built on
  old hashes will need rebasing.
- **Land or save all uncommitted work first.** The post-rewrite re-clone / hard-reset
  **discards uncommitted changes**. Before the force-push, every clone (and every
  session sharing one `.git` — commits and the working tree are shared) must either
  commit + push its work (so filter-repo carries it through with new hashes) or back
  it up outside the repo (`git diff > /tmp/mywork.patch`, or copy the files). Then
  **pause all git operations** until the rewrite lands and everyone has re-cloned.
- **Back up** the current state: `git clone --mirror git@github.com:runninghorseq/steam.git steam-backup.git`
- Install the tool (neither is currently present):
  ```bash
  brew install git-filter-repo      # preferred
  # or: brew install bfg
  ```

### Purge with git-filter-repo (preferred)

Run against a **fresh mirror clone**, not your working checkout:

```bash
git clone --mirror git@github.com:runninghorseq/steam.git steam-purge.git
cd steam-purge.git

git filter-repo --invert-paths \
  --path steam_accounts.db \
  --path 'bruno/environments/Box.bru'

# Verify the paths are gone from ALL refs:
git log --oneline --all -- steam_accounts.db 'bruno/environments/Box.bru'   # -> empty
```

### Force-push the rewritten history

```bash
# From the mirror. This rewrites master, main, abc and tags on the remote.
git push --force --mirror origin
```

> `--mirror` overwrites remote refs with local ones. Make sure the mirror is the
> rewritten one and that the backup from the preconditions exists.

### Alternative: BFG

```bash
bfg --delete-files steam_accounts.db steam-purge.git
bfg --delete-files 'Box.bru'        steam-purge.git
cd steam-purge.git && git reflog expire --expire=now --all && git gc --prune=now --aggressive
git push --force --mirror origin
```

## Step 3 — After the rewrite

1. **Everyone re-clones.** Old local clones still contain the secrets and the old
   hashes; a plain `git pull` will reintroduce them. Delete and re-clone.
2. **GitHub residue.** Cached commit views and PR refs can linger. If the repo was
   ever public or shared beyond the trusted set, ask GitHub Support to purge the
   stale commits, and assume the secrets were scraped (Step 1 already covers that).
3. **Verify locally:**
   ```bash
   git clone git@github.com:runninghorseq/steam.git steam-verify
   cd steam-verify
   git log --oneline --all -- steam_accounts.db 'bruno/environments/Box.bru'   # -> empty
   ```
4. **Confirm the gitignore holds** so this can't recur (already in place as of
   `1b82fcb`): `steam_accounts.db*`, `bruno/environments/Box.bru`, `.DS_Store`.

## Why not skip the rewrite?

If the repo is private and the trusted set is small, you may judge the rewrite's
coordination cost not worth it — **but only after Step 1 (rotation)**. Unrotated
secrets in a private repo are still live credentials to anyone who gains read
access (a leaked token, a mis-shared fork, an ex-collaborator's clone). Rotate
first, decide on the rewrite second.

## Checklist

- [ ] **Rotate** the `Box.bru` bearer token (`wrangler secret put …`) and update `.dev.vars` + the Bruno env
- [ ] **Rotate** exposed Steam credentials via the password-rotation pipeline (funded/high-value first); re-issue email refresh tokens where feasible
- [ ] Announce the freeze; everyone **commits + pushes or backs up** uncommitted work and **pauses** git ops
- [ ] `git clone --mirror … steam-backup.git` (safety backup)
- [ ] `git clone --mirror … steam-purge.git` → `git filter-repo --invert-paths --path steam_accounts.db --path 'bruno/environments/Box.bru'`
- [ ] Verify paths gone from all refs in the mirror (`git log --oneline --all -- …` → empty)
- [ ] `git push --force --mirror origin` (the **user** runs this destructive step)
- [ ] Everyone deletes old clones and **re-clones**; rebase any open PRs
- [ ] Fresh-clone verification: `git log --oneline --all -- steam_accounts.db 'bruno/environments/Box.bru'` → empty
- [ ] Confirm `.gitignore` still covers the paths (as of `1b82fcb`)
- [ ] If the repo was ever public/shared beyond the trusted set: ask GitHub Support to purge stale commit views
