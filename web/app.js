'use strict';

const state = {
    view: 'accounts',
    q: '',
    filter: '',
    wallet: { currency: 'USD', min: '', max: '' },
    sort: 'wallet',
    dir: 'desc',
    rows: [],
    summary: null,
    page: 1,
    perPage: 50,
    total: 0,
    // Show a record count on each accounts filter chip. Persisted, off by default.
    showCounts: (() => { try { return localStorage.getItem('showCounts') === '1'; } catch { return false; } })(),
    filterCounts: {}
};
const ACCOUNTS_DEFAULT = { sort: 'wallet', dir: 'desc' };
// Business status values (must match the server's STATUSES).
const STATUSES = ['available', 'renting', 'sold', 'reserved', 'disabled'];

const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, ...kids) => {
    const n = Object.assign(document.createElement(tag), props);
    kids.flat().forEach((k) => n.append(k?.nodeType ? k : document.createTextNode(String(k ?? ''))));
    return n;
};

async function api(path, opts) {
    const res = await fetch(path, {
        ...opts,
        headers: opts?.body ? { 'Content-Type': 'application/json' } : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
}

function toast(msg, isErr) {
    const t = el('div', { className: 'toast' + (isErr ? ' err' : '') }, msg);
    document.body.append(t);
    setTimeout(() => t.remove(), 3200);
}

// A small button that copies `text` to the clipboard (with a graceful fallback
// for non-secure contexts). `label` names the thing in the toast.
function copyBtn(text, label = 'value') {
    const b = el('button', { className: 'act', style: 'padding:0 6px; font-size:12px; line-height:1.6', title: `Copy ${label}` }, '⧉');
    b.onclick = async (ev) => {
        ev.preventDefault(); ev.stopPropagation();
        try {
            if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
            else { const ta = el('textarea', { value: text, style: 'position:fixed;opacity:0' }); document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove(); }
            toast(`Copied ${label}`);
        } catch { toast('Copy failed', true); }
    };
    return b;
}

// --- formatting -------------------------------------------------------------

const money = (cents, cur) => cents == null ? '—' : `${(cents / 100).toFixed(2)} ${cur || ''}`.trim();
const date = (ts) => ts ? new Date(ts * 1000).toLocaleDateString() : '—';
const dateTime = (ts) => ts ? new Date(ts * 1000).toLocaleString() : '—';

function ago(ts) {
    if (!ts) return '—';
    const s = Math.floor(Date.now() / 1000) - ts;
    const d = Math.floor(Math.abs(s) / 86400);
    const h = Math.floor((Math.abs(s) % 86400) / 3600);
    const text = d ? `${d}d ${h}h` : `${h}h`;
    return s < 0 ? `in ${text}` : `${text} ago`;
}

// --- rendering helpers ------------------------------------------------------

function table(cols, rows, renderRow, onRowClick) {
    if (!rows.length) return el('div', { className: 'empty' }, 'Nothing here.');
    const thead = el('tr');
    cols.forEach((c) => {
        const active = state.sort === c.key;
        const th = el('th', { className: (c.num ? 'num ' : '') + (c.key ? '' : 'no-sort') },
            c.label, active ? el('span', { className: 'arrow' }, state.dir === 'asc' ? ' ▲' : ' ▼') : '');
        if (c.key) th.onclick = () => {
            if (state.sort === c.key) state.dir = state.dir === 'asc' ? 'desc' : 'asc';
            else { state.sort = c.key; state.dir = c.num ? 'desc' : 'asc'; }
            state.page = 1;
            load();
        };
        thead.append(th);
    });
    const tbody = el('tbody');
    rows.forEach((r) => {
        const tr = renderRow(r);
        if (onRowClick) {
            tr.className = 'clickable';
            tr.onclick = (ev) => { if (!ev.target.closest('button')) onRowClick(r); };
        }
        tbody.append(tr);
    });
    return el('div', { className: 'table-wrap' }, el('table', {}, el('thead', {}, thead), tbody));
}

function statCards(s) {
    const cards = [
        ['Accounts', s.accounts], ['With token', s.with_token], ['Tracked wallets', s.accounts - s.skip_wallet],
        ['skip_wallet', s.skip_wallet], ['Friends', s.friends], ['Sent gifts', s.sent_gifts]
    ].map(([label, value]) => el('div', { className: 'stat' }, el('b', {}, value), el('span', {}, label)));
    s.wallets.forEach((w) => cards.push(
        el('div', { className: 'stat' }, el('b', {}, (w.cents / 100).toFixed(2)), el('span', {}, `${w.currency} · ${w.accounts} acc`))
    ));
    return cards;
}

// --- views ------------------------------------------------------------------

function toolbar({ filters = [], placeholder = 'Search…', counts = null } = {}) {
    const search = el('input', { type: 'search', placeholder, value: state.q });
    let timer;
    search.oninput = () => { clearTimeout(timer); timer = setTimeout(() => { state.q = search.value.trim(); state.page = 1; load(); }, 220); };
    const bar = el('div', { className: 'toolbar' }, search);
    filters.forEach(([key, label]) => {
        // When counts is provided, append the matching record count per filter.
        const n = counts ? counts[key] : null;
        const b = el('button', { className: 'chip' + (state.filter === key ? ' on' : '') }, n != null ? `${label} (${n})` : label);
        b.onclick = () => { state.filter = state.filter === key ? '' : key; state.page = 1; load(); };
        bar.append(b);
    });
    bar.append(el('span', { className: 'count' }, `${state.rows.length} row(s)`));
    return bar;
}

// Bulk skip-wallet by filter — the dashboard port of wallet_skip.js. Builds the
// same WHERE and calls /api/accounts/skip-wallet-bulk (preview = commit:false).
function bulkSkipWalletPanel() {
    const wrap = el('div', { style: 'margin:10px 0' });
    const toggle = el('button', { className: 'chip' }, '⚙ Bulk skip-wallet by filter ▾');
    const body = el('div', { style: 'border:1px solid var(--border); border-radius:8px; padding:12px; margin-top:6px; background:var(--panel)' });
    body.hidden = true;
    toggle.onclick = () => { body.hidden = !body.hidden; toggle.textContent = `⚙ Bulk skip-wallet by filter ${body.hidden ? '▾' : '▴'}`; };

    const cbLabel = (text) => { const c = el('input', { type: 'checkbox' }); return { c, l: el('label', { style: 'display:inline-flex; gap:5px; align-items:center; font-size:12px; color:var(--muted); cursor:pointer; margin-right:14px' }, c, text) }; };
    const level0 = cbLabel('level 0'), zero = cbLabel('wallet = 0'), noToken = cbLabel('no cached token');
    const maxWallet = el('input', { type: 'number', step: '0.01', placeholder: 'max wallet', style: 'width:100px' });
    const currency = el('input', { type: 'text', placeholder: 'currency (e.g. RUB)', style: 'width:140px; margin-left:8px' });
    const namesIn = el('input', { type: 'text', placeholder: 'account names, comma-separated', style: 'width:100%; margin-top:8px' });
    const whereIn = el('input', { type: 'text', placeholder: 'advanced: raw SQL WHERE (optional)', style: 'width:100%; margin-top:8px; font-family:var(--mono); font-size:12px' });
    const results = el('div', { style: 'margin-top:10px; font-size:12px; max-height:240px; overflow:auto' });

    const buildFilter = () => {
        const clauses = [], params = [], desc = [];
        const names = namesIn.value.split(',').map((s) => s.trim()).filter(Boolean);
        if (names.length) { clauses.push(`lower(account_name) IN (${names.map(() => '?').join(', ')})`); params.push(...names.map((n) => n.toLowerCase())); desc.push(`names(${names.length})`); }
        if (level0.c.checked) { clauses.push('(steam_level = 0 OR steam_level IS NULL)'); desc.push('level 0'); }
        if (zero.c.checked) { clauses.push('(wallet_balance_cents = 0 OR wallet_balance_cents IS NULL)'); desc.push('wallet 0'); }
        if (maxWallet.value.trim()) { const cents = Math.round(Number(maxWallet.value) * 100); if (Number.isFinite(cents)) { clauses.push('(wallet_balance_cents IS NULL OR wallet_balance_cents < ?)'); params.push(cents); desc.push(`wallet < ${maxWallet.value}`); } }
        if (currency.value.trim()) { clauses.push('wallet_currency = ?'); params.push(currency.value.trim()); desc.push(`cur ${currency.value.trim()}`); }
        if (noToken.c.checked) { clauses.push('(account_name IS NULL OR lower(account_name) NOT IN (SELECT lower(account_name) FROM auth_tokens))'); desc.push('no token'); }
        if (whereIn.value.trim()) { clauses.push(`(${whereIn.value.trim()})`); desc.push('where'); }
        return clauses.length ? { sql: clauses.join(' AND '), params, described: desc.join(' AND ') } : null;
    };

    const run = async (target, commit) => {
        const f = buildFilter();
        if (!f) { toast('Pick at least one filter first', true); return; }
        if (commit && !confirm(`${target ? 'Flag skip_wallet on' : 'Unflag (track)'} accounts matching:\n\n${f.described}`)) return;
        results.replaceChildren(el('div', { className: 'dim' }, 'Running…'));
        try {
            const r = await api('/api/accounts/skip-wallet-bulk', { method: 'POST', body: JSON.stringify({ where: f.sql, params: f.params, target, commit }) });
            const verb = commit ? (target ? 'Flagged' : 'Unflagged') : `Would ${target ? 'flag' : 'unflag'}`;
            const head = el('div', {}, el('b', {}, `${verb} ${r.rows.length} account(s)`), commit ? ` — total skip_wallet: ${r.totalFlagged}` : '');
            const list = el('div', { style: 'font-family:var(--mono); margin-top:6px; color:var(--muted)' },
                ...r.rows.slice(0, 300).map((x) => el('div', {}, `${x.account_name || x.steam_id}  ${x.wallet_currency || ''} ${x.wallet_balance_cents == null ? '-' : (x.wallet_balance_cents / 100).toFixed(2)}  lvl ${x.steam_level ?? '-'}${x.loan_id != null ? '  [loaned]' : ''}`)));
            results.replaceChildren(head, list);
            if (commit && r.rows.length) load(); // reflect the change in the table + counts
        } catch (e) { results.replaceChildren(el('div', { className: 'empty' }, e.message)); }
    };

    const previewBtn = el('button', { className: 'act' }, 'Preview');
    const flagBtn = el('button', { className: 'act danger' }, 'Flag (skip wallet)');
    const unflagBtn = el('button', { className: 'act' }, 'Unflag (track)');
    previewBtn.onclick = () => run(1, false);
    flagBtn.onclick = () => run(1, true);
    unflagBtn.onclick = () => run(0, true);

    body.append(
        el('div', { style: 'font-size:12px; color:var(--muted); margin-bottom:8px' }, 'Filters combine with AND. Preview first — it changes nothing.'),
        el('div', {}, level0.l, zero.l, noToken.l, maxWallet, currency),
        namesIn, whereIn,
        el('div', { className: 'toolbar', style: 'margin-top:10px' }, previewBtn, flagBtn, unflagBtn),
        results);
    wrap.append(toggle, body);
    return wrap;
}

function viewAccounts() {
    // Persona and Source are hidden here to keep the row compact — both are shown
    // in the account detail dialog.
    const cols = [
        { key: 'account_name', label: 'Account' },
        { key: 'country', label: 'CC' }, { key: 'wallet', label: 'Wallet', num: true },
        { key: 'level', label: 'Lvl', num: true }, { key: 'points', label: 'Points', num: true },
        { key: 'friends', label: 'Friends', num: true }, { key: 'sent', label: 'Sent', num: true },
        { key: 'pending', label: 'Pend', num: true }, { key: 'licenses', label: 'Lic', num: true },
        { key: 'scanned', label: 'Scanned' }, { label: 'Note' }, { label: 'Flags' }, { label: 'Actions' }
    ];
    const rows = table(cols, state.rows, (a) => {
        const flags = el('td');
        if (String(a.steam_id).startsWith('pending:')) flags.append(el('span', { className: 'tag notok', title: 'Added without a SteamID — run a SteamID-only scan to resolve it' }, 'no SteamID'), ' ');
        if (a.skip_wallet) flags.append(el('span', { className: 'tag skip' }, 'skip_wallet'), ' ');
        if (a.loan_id != null) flags.append(el('span', { className: 'tag loan' }, `loan #${a.loan_id}`), ' ');
        if (!a.has_token) flags.append(el('span', { className: 'tag notok' }, 'no token'), ' ');
        if (a.email_token_refreshed_at && (Date.now() / 1000 - a.email_token_refreshed_at) >= MAIL_TOKEN_REFRESH_DAYS * 86400) {
            flags.append(el('span', { className: 'tag notok', title: 'Mailbox OAuth token is older than 2 months — rotate it' }, 'mail due'));
        }
        if (a.status && a.status !== 'available') flags.append(el('span', { className: 'tag loan', title: 'business status' }, a.status), ' ');

        const toggle = el('button', { className: 'act' }, a.skip_wallet ? 'Track wallet' : 'Skip wallet');
        toggle.onclick = async () => {
            toggle.disabled = true;
            try {
                await api(`/api/accounts/${a.steam_id}/skip-wallet`, {
                    method: 'POST', body: JSON.stringify({ value: a.skip_wallet ? 0 : 1 })
                });
                toast(`${a.account_name}: ${a.skip_wallet ? 'wallet tracked again' : 'wallet updates off'}`);
                load();
            } catch (err) { toast(err.message, true); toggle.disabled = false; }
        };

        // Queue a Steam password change to a fresh RANDOM one. Steam has no API for
        // it (it is a Guard-confirmed web flow), so the Worker can't do it inline: it
        // records the request, and the steam_change_password.py selenium script drains
        // the queue (--drain-requests) and does the real change (random by default).
        const chpw = el('button', { className: 'act', title: 'Queue a random Steam password change for this account' }, 'Change pass');
        chpw.onclick = async (ev) => {
            ev.preventDefault(); ev.stopPropagation();
            if (!a.account_name) { toast('No login name on this account', true); return; }
            if (!confirm(`Queue a random Steam password change for "${a.account_name}"?\n\n` +
                `It runs when steam_change_password.py --drain-requests next runs — the ` +
                `current password keeps working until then.`)) return;
            chpw.disabled = true;
            try {
                const r = await api(`/api/accounts/${a.steam_id}/change-password`, { method: 'POST' });
                toast(r.already ? `${a.account_name}: already queued` : `${a.account_name}: password change queued`);
            } catch (err) { toast(err.message, true); } finally { chpw.disabled = false; }
        };

        const del = el('button', { className: 'act danger', title: 'Delete this account and all its data from the DB' }, 'Delete');
        del.onclick = async () => {
            const owned = a.friend_count + a.sent_gift_count + a.pending_gift_count + a.license_count;
            if (!confirm(`Delete "${a.account_name || a.steam_id}" from the DB?\n\n` +
                `Removes the account row, its cached login token, and ${owned} owned row(s) ` +
                `(${a.friend_count} friends, ${a.license_count} licenses, ${a.sent_gift_count} sent + ${a.pending_gift_count} pending gifts).\n\n` +
                `This only edits the local database — it does NOT touch the real Steam account. It cannot be undone (re-scan to restore).`)) return;
            del.disabled = true;
            try {
                const r = await api(`/api/accounts/${a.steam_id}`, { method: 'DELETE' });
                toast(`Deleted ${r.account_name || a.steam_id}`);
                load();
            } catch (err) { toast(err.message, true); del.disabled = false; }
        };

        return el('tr', {},
            el('td', { className: 'name' }, a.account_name || '—'),
            el('td', { className: 'dim' }, a.country || '—'),
            el('td', { className: 'num' }, money(a.wallet_balance_cents, a.wallet_currency)),
            el('td', { className: 'num' }, a.steam_level ?? '—'),
            el('td', { className: 'num' }, a.steam_points ?? '—'),
            el('td', { className: 'num' }, a.friend_count),
            el('td', { className: 'num' }, a.sent_gift_count),
            el('td', { className: 'num' }, a.pending_gift_count),
            el('td', { className: 'num' }, a.license_count),
            el('td', { className: 'dim' }, date(a.scanned_at)),
            el('td', { className: 'dim', style: 'max-width:180px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap', title: a.note || '' }, a.note || '—'),
            flags,
            el('td', { style: 'white-space:nowrap' }, toggle, ' ', chpw, ' ', del)
        );
    }, (a) => openDetail(a.steam_id));

    const bar = toolbar({
        placeholder: 'Search account, persona, email, steamID…',
        filters: [['funded', 'Funded'], ['skip_wallet', 'skip_wallet'], ['tracked', 'Tracked'], ['loaned', 'Loaned'], ['no_token', 'No token'],
            ['renting', 'Renting'], ['sold', 'Sold'], ['reserved', 'Reserved']],
        counts: state.showCounts ? state.filterCounts : null
    });
    // Toggle the per-filter record counts on the chips (persisted).
    const countsToggle = el('button', { className: 'chip' + (state.showCounts ? ' on' : ''), title: 'Show a record count on each filter' },
        state.showCounts ? `# counts${state.filterCounts.total != null ? ` · ${state.filterCounts.total} total` : ''}` : '# counts off');
    countsToggle.onclick = () => {
        state.showCounts = !state.showCounts;
        try { localStorage.setItem('showCounts', state.showCounts ? '1' : '0'); } catch { /* ignore */ }
        load();
    };
    bar.insertBefore(countsToggle, bar.querySelector('.count'));

    // Bulk refresh wallet+level across all tokened accounts, minus skip_wallet /
    // loaned (mirrors update_wallet_level.js). Progress streams into `progress`.
    const progress = el('div');
    const refreshBtn = el('button', { className: 'act primary' }, 'Refresh wallets/levels');
    refreshBtn.onclick = async () => {
        if (!confirm('Log into every tracked account (except skip_wallet and loaned) and refresh wallet + level?\n\nThis runs a batch of Steam logins and can take a while.')) return;
        refreshBtn.disabled = true;
        try {
            const job = await api('/api/wallets/refresh', { method: 'POST', body: JSON.stringify({ mode: 'all' }) });
            if (!job.id) { toast(job.message || 'Nothing to refresh', true); refreshBtn.disabled = false; return; }
            const note = job.skipped_wallet ? ` (${job.skipped_wallet} skip_wallet excluded)` : '';
            toast(`Refreshing ${job.total} account(s)${note}…`);
            watchJob(job.id, progress, (done) => {
                toast(`Wallet refresh done: ${done.ok}/${done.total} ok, ${done.failed} failed`);
                refreshBtn.disabled = false;
                if (state.view === 'accounts') load(); // reload table with fresh values
            });
        } catch (err) { toast(err.message, true); refreshBtn.disabled = false; }
    };
    bar.insertBefore(refreshBtn, bar.querySelector('.count'));

    // Bulk friend-list sync for tracked (non-skip_wallet), tokened accounts.
    const friendsBtn = el('button', { className: 'act' }, 'Sync friends');
    friendsBtn.onclick = async () => {
        if (!confirm('Sync friend lists for every tracked account (skip_wallet excluded, token required)?\n\nRuns via the Steam Web API — no logins.')) return;
        friendsBtn.disabled = true;
        try {
            const job = await api('/api/friends/refresh', { method: 'POST', body: JSON.stringify({}) });
            if (!job.id) { toast(job.message || 'No accounts to sync', true); friendsBtn.disabled = false; return; }
            toast(`Syncing friends for ${job.total} account(s)…`);
            watchJob(job.id, progress, (done) => {
                toast(`Friends sync done: ${done.ok}/${done.total} ok, ${done.failed} failed`);
                friendsBtn.disabled = false;
                if (state.view === 'accounts') load();
            });
        } catch (err) { toast(err.message, true); friendsBtn.disabled = false; }
    };
    bar.insertBefore(friendsBtn, bar.querySelector('.count'));

    return [bar, progress, walletFilterBar(), bulkSkipWalletPanel(), rows, pager()];
}

// Pagination controls for the accounts list. state.total / state.pages come from
// the paginated /api/accounts response.
function pager() {
    const pages = state.pages || Math.max(1, Math.ceil(state.total / state.perPage));
    const bar = el('div', { className: 'toolbar', style: 'justify-content:flex-end; gap:10px; margin-top:10px' });
    if (state.total > state.perPage) {
        const prev = el('button', { className: 'act', disabled: state.page <= 1 }, '‹ Prev');
        const next = el('button', { className: 'act', disabled: state.page >= pages }, 'Next ›');
        prev.onclick = () => { if (state.page > 1) { state.page--; load(); } };
        next.onclick = () => { if (state.page < pages) { state.page++; load(); } };
        const from = (state.page - 1) * state.perPage + 1;
        const to = Math.min(state.page * state.perPage, state.total);
        bar.append(prev, el('span', { className: 'dim', style: 'font-size:12px' }, `${from}–${to} of ${state.total} · page ${state.page}/${pages}`), next);
    } else {
        bar.append(el('span', { className: 'dim', style: 'font-size:12px' }, `${state.total} account(s)`));
    }
    return bar;
}

// Wallet filter: currency dropdown (from the currencies actually present) + a
// min/max amount range in that currency's units. Amount alone across "any
// currency" mixes currencies, so we warn when a range is set without one.
function walletFilterBar() {
    const currencies = (state.summary?.wallets || []).map((w) => w.currency);
    const cur = el('select', {},
        el('option', { value: '' }, 'Any currency'),
        ...currencies.map((c) => el('option', { value: c, selected: state.wallet.currency === c }, c))
    );
    const min = el('input', { type: 'number', placeholder: 'min', step: '0.01', value: state.wallet.min, style: 'width:90px' });
    const max = el('input', { type: 'number', placeholder: 'max', step: '0.01', value: state.wallet.max, style: 'width:90px' });

    let timer;
    const apply = () => {
        state.wallet = { currency: cur.value, min: min.value.trim(), max: max.value.trim() };
        state.page = 1;
        load();
    };
    const debounced = () => { clearTimeout(timer); timer = setTimeout(apply, 250); };
    cur.onchange = apply;
    min.oninput = debounced;
    max.oninput = debounced;

    const clear = el('button', { className: 'chip' }, 'Clear');
    clear.onclick = () => { state.wallet = { currency: '', min: '', max: '' }; state.page = 1; load(); };

    const bar = el('div', { className: 'toolbar' },
        el('span', { className: 'dim', style: 'font-size:12px' }, 'Wallet:'),
        cur, min, el('span', { className: 'dim' }, '–'), max);
    if ((state.wallet.min || state.wallet.max) && !state.wallet.currency) {
        bar.append(el('span', { className: 'dim', style: 'font-size:12px; color:var(--warn)' }, 'range spans mixed currencies — pick one'));
    }
    if (state.wallet.currency || state.wallet.min || state.wallet.max) bar.append(clear);
    return bar;
}

// Sent-gift recipient cell. If the recipient is one of our own accounts (matched
// by steam_id), clicking opens that account's detail dialog. Otherwise it's an
// external Steam user — link out to their community profile in a new tab.
// The sender account (always one of ours) — click to open its detail dialog.
function sentFromCell(g) {
    const label = g.account_name || g.account_steam_id || '—';
    if (!g.account_steam_id) return el('td', { className: 'name' }, label);
    const link = el('a', { href: '#', style: 'color:var(--accent); cursor:pointer', title: 'Open sender account' }, label);
    link.onclick = (ev) => { ev.preventDefault(); openDetail(g.account_steam_id); };
    return el('td', { className: 'name' }, link);
}

function sentRecipientCell(g) {
    const label = g.recipient_name || g.recipient_steam_id || '—';
    // A copy button for the recipient name (or id) — quick to paste into a list.
    const copy = (g.recipient_name || g.recipient_steam_id)
        ? [' ', copyBtn(g.recipient_name || g.recipient_steam_id, 'recipient')] : [];
    if (g.recipient_account_id) {
        const link = el('a', { href: '#', style: 'color:var(--accent); cursor:pointer', title: 'One of your accounts — view details' }, label);
        link.onclick = (ev) => { ev.preventDefault(); openDetail(g.recipient_account_id); };
        return el('td', {}, link, ' ', el('span', { className: 'tag loan', title: 'Recipient is your account' }, 'account'), ...copy);
    }
    if (g.recipient_steam_id) {
        return el('td', {}, el('a', {
            href: `https://steamcommunity.com/profiles/${g.recipient_steam_id}`,
            target: '_blank', rel: 'noopener noreferrer',
            style: 'color:var(--accent)', title: 'External recipient — open Steam profile',
        }, label), ...copy);
    }
    return el('td', {}, label, ...copy);
}

function viewSent() {
    const bar = toolbar({ placeholder: 'Filter is client-side below…' });
    const progress = el('div');

    // Reuse sync_sent_gifts.js via /api/gifts/sync: re-scrape each account's live
    // "Sent Gifts" list and prune anything the recipient has since accepted.
    const refresh = el('button', { className: 'act primary' }, 'Sync from Steam');
    refresh.onclick = async () => {
        if (!confirm('Log into every account with pending sent gifts and re-check Steam?\n\nGifts the recipient has accepted get pruned. Takes a bit.')) return;
        refresh.disabled = true;
        try {
            const job = await api('/api/gifts/sync', { method: 'POST', body: JSON.stringify({}) });
            if (!job.id) { toast(job.message || 'Nothing to sync', true); refresh.disabled = false; return; }
            toast(`Sync job ${job.id} started (${job.total} account${job.total === 1 ? '' : 's'})`);
            watchJob(job.id, progress, (done) => {
                toast(`Sync done: ${done.ok}/${done.total} ok, ${done.pruned} pruned`);
                if (state.view === 'sent') load(); // reload the table with fresh data
            });
        } catch (err) { toast(err.message, true); refresh.disabled = false; }
    };
    // Multi-select delete. Selection is view-local; it resets after a reload.
    const selected = new Set();
    const rows = state.rows;
    // Distinct sender-account steam_ids behind the selected gift rows.
    const selectedAccountIds = () => [...new Set([...selected]
        .map((gid) => (rows.find((g) => g.gift_id === gid) || {}).account_steam_id)
        .filter(Boolean))];

    const delBtn = el('button', { className: 'act danger', disabled: true }, 'Delete selected');
    const refundBtn = el('button', { className: 'act', disabled: true }, 'Refund selected');
    const noteBtn = el('button', { className: 'act', disabled: true }, 'Add note to account');
    const paintSel = () => {
        delBtn.disabled = refundBtn.disabled = noteBtn.disabled = selected.size === 0;
        delBtn.textContent = selected.size ? `Delete selected (${selected.size})` : 'Delete selected';
        refundBtn.textContent = selected.size ? `Refund selected (${selected.size})` : 'Refund selected';
        const n = selectedAccountIds().length;
        noteBtn.textContent = n ? `Add note to account (${n})` : 'Add note to account';
    };
    delBtn.onclick = async () => {
        if (!selected.size) return;
        if (!confirm(`Delete ${selected.size} sent-gift row(s) from the database?\n\nThis only edits the DB — a gift still pending on Steam reappears on the next sync.`)) return;
        delBtn.disabled = true;
        try {
            const r = await api('/api/gifts/sent/delete', { method: 'POST', body: JSON.stringify({ gift_ids: [...selected] }) });
            toast(`Deleted ${r.deleted} sent gift(s)`);
            load();
        } catch (e) { toast(e.message, true); paintSel(); }
    };
    // Refund (DB-only bookkeeping): mark the selected gifts 'refunded' and free
    // their recipients so they're giftable again. No Steam action is taken.
    refundBtn.onclick = async () => {
        if (!selected.size) return;
        if (!confirm(`Refund ${selected.size} sent gift(s)?\n\nMarks each row 'refunded' and frees the recipient (they become giftable again). This only edits the DB — no refund is requested on Steam, and a gift still pending there reappears on the next sync.`)) return;
        refundBtn.disabled = true;
        try {
            const r = await api('/api/gifts/sent/refund', { method: 'POST', body: JSON.stringify({ gift_ids: [...selected] }) });
            toast(`Refunded ${r.refunded} gift(s), freed ${r.freed} recipient row(s)`);
            load();
        } catch (e) { toast(e.message, true); paintSel(); }
    };
    // Set a note on the sender accounts of the selected gifts.
    noteBtn.onclick = async () => {
        const ids = selectedAccountIds();
        if (!ids.length) return;
        const note = prompt(`Note for ${ids.length} account(s) — leave blank to clear:`);
        if (note === null) return; // cancelled
        noteBtn.disabled = true;
        try {
            const r = await api('/api/accounts/note', { method: 'POST', body: JSON.stringify({ steam_ids: ids, note }) });
            toast(`Note ${note.trim() ? 'set on' : 'cleared on'} ${r.updated} account(s)`);
        } catch (e) { toast(e.message, true); }
        paintSel();
    };
    bar.insertBefore(delBtn, bar.querySelector('.count'));
    bar.insertBefore(refundBtn, delBtn);
    bar.insertBefore(noteBtn, refundBtn);
    bar.insertBefore(refresh, noteBtn);

    const selectAll = el('input', { type: 'checkbox', title: 'Select all' });
    const boxes = [];
    const head = el('tr', {}, el('th', { className: 'no-sort' }, selectAll),
        ...['From', 'Recipient', 'Item', 'Sent', 'Status', 'Scanned'].map((l) => el('th', { className: 'no-sort' }, l)));
    const tbody = el('tbody', {}, ...rows.map((g) => {
        const cb = el('input', { type: 'checkbox' });
        cb.onchange = () => {
            cb.checked ? selected.add(g.gift_id) : selected.delete(g.gift_id);
            selectAll.checked = rows.length > 0 && selected.size === rows.length;
            paintSel();
        };
        boxes.push(cb);
        return el('tr', {}, el('td', {}, cb),
            sentFromCell(g),
            sentRecipientCell(g),
            el('td', {}, g.item_name || '—'),
            el('td', { className: 'dim' }, date(g.sent_at)),
            el('td', {}, g.status || '—'),
            el('td', { className: 'dim' }, date(g.scanned_at)));
    }));
    selectAll.onchange = () => {
        selected.clear();
        if (selectAll.checked) rows.forEach((g) => selected.add(g.gift_id));
        boxes.forEach((cb) => { cb.checked = selectAll.checked; });
        paintSel();
    };
    const tbl = rows.length
        ? el('div', { className: 'table-wrap' }, el('table', {}, el('thead', {}, head), tbody))
        : el('div', { className: 'empty' }, 'Nothing here.');
    return [bar, progress, tbl];
}

function viewFriends() {
    return [toolbar({ placeholder: 'Search friend name, steamID, owning account, gifted game…' }), table(
        [{ label: 'Account' }, { label: 'Friend' }, { label: 'SteamID' }, { label: 'Lvl', num: true }, { label: 'Added' }, { label: 'Gifted' }, { label: 'CC' }],
        state.rows,
        (f) => el('tr', {},
            el('td', { className: 'name' }, f.account_name || f.account_steam_id),
            el('td', {}, f.friend_name || '—'),
            el('td', { className: 'dim name' }, f.friend_steam_id),
            el('td', { className: 'num' }, f.friend_level ?? '—'),
            el('td', { className: 'dim' }, `${date(f.added_at)} (${ago(f.added_at)})`),
            el('td', { className: 'dim' }, f.gifted_game ? `${f.gifted_game} · ${date(f.gifted_at)}` : '—'),
            el('td', { className: 'dim' }, f.country || '—')
        )
    )];
}

// Licenses: one row per package (aggregated across every account), with a count
// of how many accounts own it. Click a row to see exactly which accounts do.
function viewLicenses() {
    const pkgName = (l) => (l.package_name && l.package_name !== '(unknown)')
        ? l.package_name
        : (l.app_names ? l.app_names.split(',')[0] : '(unknown)');
    return [toolbar({ placeholder: 'Search package name, app, package ID…' }), table(
        [{ label: 'Package' }, { label: 'ID' }, { label: 'Apps' }, { label: 'Owners', num: true }],
        state.rows,
        (l) => el('tr', {},
            el('td', { className: 'name' }, pkgName(l)),
            el('td', { className: 'dim num' }, l.package_id),
            el('td', { className: 'dim', title: l.app_names || '' }, l.app_names || '—'),
            el('td', { className: 'num' }, l.account_count)
        ),
        (l) => openLicenseOwners(l)
    )];
}

// Show which accounts own a given package, in the shared detail dialog. Each
// owner row is clickable through to that account's full detail.
async function openLicenseOwners(pkg) {
    const dlg = $('#detail');
    const body = $('#detail-body');
    const name = (pkg.package_name && pkg.package_name !== '(unknown)') ? pkg.package_name : (pkg.app_names || '(unknown)');
    $('#detail-title').textContent = `Package ${pkg.package_id} · ${name}`;
    body.replaceChildren(el('div', { className: 'empty' }, 'Loading…'));
    if (!dlg.open) dlg.showModal();
    let rows;
    try { rows = await api(`/api/licenses/owners?package_id=${encodeURIComponent(pkg.package_id)}`); }
    catch (err) { body.replaceChildren(el('div', { className: 'empty' }, err.message)); return; }

    body.replaceChildren(
        pkg.app_names
            ? el('div', { className: 'kv' }, el('div', {}, el('span', {}, 'Apps'), el('b', {}, pkg.app_names)))
            : el('div'),
        table(
            [{ label: 'Account' }, { label: 'SteamID' }, { label: 'Payment' }, { label: 'Type' }, { label: 'Bought' }],
            rows,
            (r) => el('tr', {},
                el('td', { className: 'name' }, r.account_name || '—'),
                el('td', { className: 'dim name' }, r.account_steam_id),
                el('td', { className: 'dim' }, r.payment_method || '—'),
                el('td', { className: 'dim' }, r.license_type || '—'),
                el('td', { className: 'dim' }, date(r.purchased_at))),
            (r) => openDetail(r.account_steam_id)
        )
    );
}

// Playtime leaderboard: accounts with the most game time. Each row expands to
// its per-game breakdown (lazy-loaded from /api/accounts/:id/playtime).
function viewPlaytime() {
    const hrs = (m) => `${((m || 0) / 60).toFixed(1)} h`;
    const bar = toolbar({ placeholder: 'Search account or game name…' });
    if (!state.rows.length) {
        return [bar, el('div', { className: 'empty' }, 'No playtime data — run a "playtime" scan (per-account Games tab, or Upload/Scan) first.')];
    }
    const head = el('tr', {}, ['Account', 'Games', 'Total', 'Last 2 weeks', ''].map((l, i) =>
        el('th', { className: (i >= 1 && i <= 3 ? 'num ' : '') + 'no-sort' }, l)));
    const tbody = el('tbody');
    state.rows.forEach((a) => {
        const gamesCell = el('td', { colSpan: 5, style: 'padding:0 0 0 24px' });
        const detailRow = el('tr', {}, gamesCell);
        detailRow.style.display = 'none';
        let loaded = false;
        const expandBtn = el('button', { className: 'act' }, 'Games ▸');
        const main = el('tr', { className: 'clickable' },
            el('td', { className: 'name' }, a.account_name || a.steam_id),
            el('td', { className: 'num' }, a.game_count),
            el('td', { className: 'num' }, hrs(a.playtime_minutes)),
            el('td', { className: 'num' }, a.playtime_2weeks_minutes ? hrs(a.playtime_2weeks_minutes) : '—'),
            el('td', {}, expandBtn));
        const toggle = async () => {
            const opening = detailRow.style.display === 'none';
            detailRow.style.display = opening ? '' : 'none';
            expandBtn.textContent = opening ? 'Games ▾' : 'Games ▸';
            if (opening && !loaded) {
                loaded = true;
                gamesCell.replaceChildren(el('div', { className: 'empty' }, 'Loading…'));
                try {
                    const pt = await api(`/api/accounts/${a.steam_id}/playtime`);
                    gamesCell.replaceChildren(table(
                        [{ label: 'Game' }, { label: 'Total', num: true }, { label: 'Last 2 weeks', num: true }, { label: 'Scanned' }],
                        pt.games,
                        (g) => el('tr', {},
                            el('td', {}, g.name || `app ${g.app_id}`),
                            el('td', { className: 'num' }, hrs(g.playtime_forever)),
                            el('td', { className: 'num' }, g.playtime_2weeks ? hrs(g.playtime_2weeks) : '—'),
                            el('td', { className: 'dim' }, date(g.scanned_at)))
                    ));
                } catch (e) { gamesCell.replaceChildren(el('div', { className: 'empty' }, e.message)); loaded = false; }
            }
        };
        main.onclick = (ev) => { if (!ev.target.closest('button') || ev.target === expandBtn) toggle(); };
        tbody.append(main, detailRow);
    });
    return [bar, el('div', { className: 'table-wrap' }, el('table', {}, el('thead', {}, head), tbody))];
}

// Gifting capacity: accounts running low on giftable friends, so you know which
// to top up (add friends, wait `days` for Steam's gifting cooldown). Self-fetches.
function viewGifting() {
    state.gift = state.gift || { max: 50, days: 30, tokened: true, country: '', walletMin: '', sort: 'gifted', dir: 'desc' };
    const g = state.gift;
    const wrap = el('div');
    const maxIn = el('input', { type: 'number', value: g.max, min: '1', style: 'width:66px' });
    const daysIn = el('input', { type: 'number', value: g.days, min: '0', style: 'width:56px' });
    const countryIn = el('input', { type: 'text', placeholder: 'e.g. US', value: g.country, style: 'width:60px; text-transform:uppercase' });
    const walletIn = el('input', { type: 'number', placeholder: '$ min', step: '0.01', min: '0', value: g.walletMin, style: 'width:72px' });
    const tokenedCb = el('input', { type: 'checkbox', checked: g.tokened });
    const panel = el('div', { className: 'empty' }, 'Loading…');
    // Sortable columns: [label, sortKey|null]
    const COLS = [['Account', 'account'], ['CC', 'country'], ['Status', null], ['Wallet', 'wallet'], ['Friends', 'friends'], ['Giftable', 'giftable'], ['Gifted', 'gifted'], ['In 7d', 'soon']];

    const refresh = async () => {
        panel.replaceChildren(el('div', { className: 'empty' }, 'Loading…'));
        g.max = Number(maxIn.value) || 50;
        g.days = Number(daysIn.value) >= 0 ? Number(daysIn.value) : 30;
        g.tokened = tokenedCb.checked;
        g.country = countryIn.value.trim().toUpperCase();
        g.walletMin = walletIn.value.trim();
        const qs = new URLSearchParams({ max: g.max, days: g.days, sort: g.sort, dir: g.dir });
        if (g.tokened) qs.set('tokened', '1');
        if (g.country) qs.set('country', g.country);
        if (g.walletMin !== '') qs.set('wallet_min', g.walletMin);
        try {
            const d = await api(`/api/accounts/gift-capacity?${qs}`);
            const note = el('div', { className: 'dim', style: 'margin-bottom:8px; font-size:12px' },
                `${d.count} account(s) under ${d.max} giftable friends${g.country ? ` · ${g.country}` : ''}${g.walletMin !== '' ? ` · wallet ≥ $${g.walletMin}` : ''}. "Gifted" = friends who already received any gift; "In 7d" = giftable friends crossing the ${d.days}-day cooldown within the next 7 days.`);
            if (!d.accounts.length) { panel.replaceChildren(note, el('div', { className: 'empty' }, 'None match 🎉')); return; }
            const head = el('tr', {}, ...COLS.map(([label, key]) => {
                const active = key && g.sort === key;
                const th = el('th', { className: (key === 'wallet' || key === 'friends' || key === 'giftable' || key === 'gifted' || key === 'soon' ? 'num ' : '') + (key ? '' : 'no-sort') },
                    label, active ? el('span', { className: 'arrow' }, g.dir === 'asc' ? ' ▲' : ' ▼') : '');
                if (key) th.onclick = () => { if (g.sort === key) g.dir = g.dir === 'asc' ? 'desc' : 'asc'; else { g.sort = key; g.dir = (key === 'account' || key === 'country') ? 'asc' : 'desc'; } refresh(); };
                return th;
            }));
            const tbl = el('div', { className: 'table-wrap' }, el('table', {}, el('thead', {}, head),
                el('tbody', {}, ...d.accounts.map((a) => {
                    const tr = el('tr', { className: 'clickable' },
                        el('td', { className: 'name' }, a.account_name || a.steam_id, a.has_token ? '' : el('span', { className: 'tag notok', style: 'margin-left:6px' }, 'no token')),
                        el('td', { className: 'dim' }, a.country || '—'),
                        el('td', {}, a.status && a.status !== 'available' ? el('span', { className: 'tag loan' }, a.status) : (a.status || '—')),
                        el('td', { className: 'num' }, money(a.wallet_balance_cents, a.wallet_currency)),
                        el('td', { className: 'num dim' }, a.friend_count),
                        el('td', { className: 'num' }, a.giftable),
                        el('td', { className: 'num' }, a.gifted),
                        el('td', { className: 'num dim' }, a.soon));
                    tr.onclick = (ev) => { if (!ev.target.closest('button')) openDetail(a.steam_id); };
                    return tr;
                }))));
            panel.replaceChildren(note, tbl);
        } catch (e) { panel.replaceChildren(el('div', { className: 'empty' }, e.message)); }
    };
    const go = el('button', { className: 'act primary' }, 'Apply');
    go.onclick = refresh;
    [maxIn, daysIn, countryIn, walletIn, tokenedCb].forEach((c) => { c.onchange = refresh; });
    const lbl = (t) => el('span', { className: 'dim', style: 'font-size:12px' }, t);
    wrap.append(
        el('div', { style: 'margin-bottom:8px; font-weight:600' }, 'Accounts low on giftable friends'),
        el('div', { className: 'toolbar', style: 'margin-bottom:12px; flex-wrap:wrap' },
            lbl('Under'), maxIn, lbl('giftable · cooldown'), daysIn, lbl('d'),
            lbl('· country'), countryIn, lbl('· wallet ≥ $'), walletIn,
            el('label', { style: 'display:flex; gap:5px; align-items:center; font-size:12px; color:var(--muted)' }, tokenedCb, 'tokened only'), go),
        panel);
    refresh();
    return [wrap];
}

function viewScan() {
    const wrap = el('div');

    const ta = el('textarea', {
        placeholder: 'Paste account lines, one per line — or drag a .txt/.csv file here:\n  user----pass----email----steamID\n  user:pass\n  id|email|x|user|pass',
        rows: 8,
        style: 'width:100%; font-family:var(--mono); font-size:13px; padding:10px; background:var(--panel); color:var(--text); border:1px solid var(--border); border-radius:8px; resize:vertical;'
    });
    const timeout = el('input', { type: 'number', value: '60', min: '10', step: '5', style: 'width:80px' });
    const rescan = el('input', { type: 'checkbox' });

    // File upload: read the chosen/dropped file's text into the box and remember
    // its name as the account source. `source` tracks the current textarea
    // content's origin; typing by hand clears it so we never mislabel pasted lines.
    let source = null;
    const fileInput = el('input', { type: 'file', accept: '.txt,.csv,text/plain', style: 'display:none' });
    const pickBtn = el('button', { className: 'act', type: 'button' }, 'Choose file…');
    const sourceLabel = el('span', { className: 'dim', style: 'font-size:12px' }, 'no file — source will be blank');
    const readFile = (f) => {
        if (!f) return;
        const reader = new FileReader();
        reader.onload = () => {
            ta.value = reader.result;
            source = f.name;
            sourceLabel.textContent = `source: ${f.name}`;
        };
        reader.onerror = () => toast('Could not read that file', true);
        reader.readAsText(f);
    };
    pickBtn.onclick = () => fileInput.click();
    fileInput.onchange = () => readFile(fileInput.files && fileInput.files[0]);

    // Drag-and-drop a file onto the textarea. preventDefault on dragover is what
    // makes it a valid drop target (otherwise the browser just opens the file).
    ta.addEventListener('dragover', (e) => { e.preventDefault(); ta.style.borderColor = 'var(--accent)'; });
    ta.addEventListener('dragleave', () => { ta.style.borderColor = 'var(--border)'; });
    ta.addEventListener('drop', (e) => {
        e.preventDefault();
        ta.style.borderColor = 'var(--border)';
        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) readFile(f);
    });
    const rescanLabel = el('label', { style: 'display:flex; gap:6px; align-items:center; font-size:12px; color:var(--muted); cursor:pointer' }, rescan, 'Rescan accounts already in DB');
    // Default mode: log in just far enough to learn each SteamID64 and save it \u2014
    // fast, and works when the uploaded lines have no SteamID (add-only can't).
    const idOnly = el('input', { type: 'checkbox', checked: true });
    const idOnlyLabel = el('label', { style: 'display:flex; gap:6px; align-items:center; font-size:12px; color:var(--muted); cursor:pointer' }, idOnly, 'Log in & save SteamID only (fast)');
    const addOnly = el('input', { type: 'checkbox' });
    const addOnlyLabel = el('label', { style: 'display:flex; gap:6px; align-items:center; font-size:12px; color:var(--muted); cursor:pointer' }, addOnly, 'Just add to DB (don\u2019t log in)');
    const emailTokens = el('input', { type: 'checkbox' });
    const emailTokensLabel = el('label', { style: 'display:flex; gap:6px; align-items:center; font-size:12px; color:var(--muted); cursor:pointer' }, emailTokens, 'Update email tokens (mail|pass|refresh_token|app_id)');
    const submit = el('button', { className: 'act primary' }, 'Get SteamIDs');
    const hint = el('span', { className: 'dim', style: 'font-size:12px' }, 'Default: log in to each account just to save its SteamID (fast). Uncheck "SteamID only" for a full scan (wallet, level, friends, licenses, gifts).');
    // Four mutually-exclusive modes: SteamID-only login (default), full scan,
    // add-only (steamID straight from the line, no login), and email-tokens.
    const modeBoxes = [idOnly, addOnly, emailTokens];
    const updateSubmitText = () => { submit.textContent = emailTokens.checked ? 'Update email tokens' : addOnly.checked ? 'Add accounts' : idOnly.checked ? 'Get SteamIDs' : 'Scan accounts'; };
    const exclusive = (on) => { if (on.checked) modeBoxes.forEach((m) => { if (m !== on) m.checked = false; }); updateSubmitText(); };
    modeBoxes.forEach((m) => { m.onchange = () => exclusive(m); });

    ta.oninput = () => { if (source) { source = null; sourceLabel.textContent = 'edited by hand — source will be blank'; } };

    submit.onclick = async () => {
        const text = ta.value.trim();
        if (!text) { toast('Paste some account lines first', true); return; }
        const count = text.split('\n').filter((l) => l.trim()).length;

        // Email-tokens mode: no Steam login, no job — update existing accounts'
        // mailbox OAuth columns by matching each line's email.
        if (emailTokens.checked) {
            if (!confirm(`Update mailbox tokens for ${count} line(s)?\n\nMatches existing accounts by email and updates only the email password / refresh token / app id.`)) return;
            submit.disabled = true;
            try {
                const r = await api('/api/email-tokens', { method: 'POST', body: JSON.stringify({ text }) });
                const parts = [`updated ${r.updated}`];
                if (r.not_found?.length) parts.push(`${r.not_found.length} email not in DB`);
                if (r.invalid?.length) parts.push(`${r.invalid.length} invalid line`);
                toast(parts.join(', '), r.updated === 0);
                if (r.updated > 0) { ta.value = ''; source = null; sourceLabel.textContent = 'no file — source will be blank'; }
            } catch (err) { toast(err.message, true); }
            submit.disabled = false;
            return;
        }

        const msg = idOnly.checked
            ? `Log into ${count} account(s) to fetch the SteamID only?\n\nQuick login — saves each SteamID (and password); no wallet, friends, licenses or gifts.`
            : `Scan ${count} line(s)?\n\nThis logs into each Steam account and may take ~${Math.ceil(count * (Number(timeout.value) || 60) / 60)} min at worst.`;
        if (!confirm(msg)) return;
        submit.disabled = true;
        try {
            const job = await api('/api/scan', { method: 'POST', body: JSON.stringify({ text, timeout: (Number(timeout.value) || 60) * 1000, rescan: rescan.checked, source, addOnly: addOnly.checked, idOnly: idOnly.checked }) });
            if (job.mode === 'add-only') {
                const parts = [`added ${job.added}`];
                if (job.added_pending?.length) parts.push(`${job.added_pending.length} without SteamID (pending)`);
                if (job.skipped_existing?.length) parts.push(`${job.skipped_existing.length} already in DB`);
                if (job.skipped_failed?.length) parts.push(`${job.skipped_failed.length} failed/invalid`);
                toast(parts.join(', '), job.added === 0);
                if (job.added > 0) { ta.value = ''; source = null; sourceLabel.textContent = 'no file — source will be blank'; }
                api('/api/summary').then((sm) => { state.summary = sm; $('#stats').replaceChildren(...statCards(sm)); }).catch(() => {});
                submit.disabled = false;
                return;
            }
            if (job.need_guard) { // single-account sync scan waiting on a Steam Guard code
                toast(`${job.account_name || 'account'} needs a Steam Guard code (${job.guard_type || '2FA'}) — use the login flow to finish`, true);
                api('/api/summary').then((sm) => { state.summary = sm; $('#stats').replaceChildren(...statCards(sm)); }).catch(() => {});
            } else if (job.ok !== undefined && !job.id) { // single-account sync scan finished inline
                const who = job.account?.username || job.account?.steam_id || 'account';
                toast(job.ok ? `Scanned ${who}` : `Scan failed: ${job.reason || 'unknown'}`, !job.ok);
                if (job.ok) ta.value = '';
                api('/api/summary').then((sm) => { state.summary = sm; $('#stats').replaceChildren(...statCards(sm)); }).catch(() => {});
            } else if (!job.id) { // everything was skipped as already-existing
                toast(job.message || 'Nothing to scan', true);
            } else {
                const notes = [];
                if (job.skipped_failed && job.skipped_failed.length) notes.push(`${job.skipped_failed.length} failed/invalid`);
                if (job.skipped_existing && job.skipped_existing.length) notes.push(`${job.skipped_existing.length} already in DB`);
                const note = notes.length ? ` (skipped ${notes.join(', ')})` : '';
                toast(`Scan job ${job.id} started (${job.total} account${job.total === 1 ? '' : 's'})${note}`);
                ta.value = '';
                renderJobList(document.querySelector('#view') && jobPanel);
                watchJob(job.id, jobPanel);
            }
        } catch (err) { toast(err.message, true); }
        submit.disabled = false;
    };

    wrap.append(
        el('div', { style: 'margin-bottom:8px; font-weight:600' }, 'Upload Steam accounts'),
        el('div', { className: 'toolbar', style: 'margin-bottom:8px' }, pickBtn, sourceLabel, fileInput),
        ta,
        el('div', { className: 'toolbar', style: 'margin-top:10px' },
            el('span', { className: 'dim', style: 'font-size:12px' }, 'Per-account timeout (s):'), timeout, idOnlyLabel, rescanLabel, addOnlyLabel, emailTokensLabel, submit),
        el('div', { style: 'margin-bottom:16px' }, hint)
    );

    const jobPanel = el('div');

    // Rotate stored mailbox OAuth tokens against Microsoft before they expire
    // (~90 days). Runs as a job on the box; progress streams into jobPanel.
    const rotateDue = el('button', { className: 'act primary' }, 'Rotate mailbox tokens (due > 60d)');
    const rotateAll = el('button', { className: 'act' }, 'Rotate ALL now');
    const runRotate = (body, label) => async () => {
        if (!confirm(`${label}?\n\nCalls Microsoft to exchange each stored refresh token for a fresh one and re-stamps the rotation time.`)) return;
        rotateDue.disabled = rotateAll.disabled = true;
        try {
            const job = await api('/api/email-tokens/refresh', { method: 'POST', body: JSON.stringify(body) });
            toast(`Rotation job ${job.id} started`);
            watchJob(job.id, jobPanel, () => { rotateDue.disabled = rotateAll.disabled = false; });
        } catch (e) { toast(e.message, true); rotateDue.disabled = rotateAll.disabled = false; }
    };
    rotateDue.onclick = runRotate({ dueDays: 60 }, 'Rotate mailbox tokens last refreshed over 60 days ago');
    rotateAll.onclick = runRotate({}, 'Rotate every stored mailbox token');
    wrap.append(
        el('div', { style: 'margin:18px 0 8px; font-weight:600' }, 'Mailbox token rotation'),
        el('div', { className: 'toolbar' }, rotateDue, rotateAll,
            el('span', { className: 'dim', style: 'font-size:12px' }, 'Outlook/Hotmail refresh tokens expire ~90d — rotate monthly.')));

    wrap.append(el('div', { style: 'margin:18px 0 8px; font-weight:600' }, 'Scan jobs'), jobPanel);
    renderJobList(jobPanel);
    return [wrap];
}

let jobPoll = null;
let loginPoll = null;
const stopLoginPoll = () => { if (loginPoll) { clearInterval(loginPoll); loginPoll = null; } };

async function renderJobList(container) {
    let jobsList;
    try { jobsList = await api('/api/jobs'); }
    catch (err) { container.replaceChildren(el('div', { className: 'empty' }, err.message)); return; }
    if (!jobsList.length) { container.replaceChildren(el('div', { className: 'empty' }, 'No scan jobs yet.')); return; }

    const rows = jobsList.map((j) => {
        const badge = j.status === 'running' ? el('span', { className: 'tag loan' }, 'running')
            : j.status === 'queued' ? el('span', { className: 'tag' }, 'queued')
            : j.status === 'error' ? el('span', { className: 'tag over' }, 'error')
            : j.status === 'cancelled' ? el('span', { className: 'tag over' }, 'stopped')
            : el('span', { className: 'tag done' }, 'done');
        const open = el('button', { className: 'act' }, 'View log');
        const panel = el('div');
        open.onclick = () => watchJob(j.id, panel);
        const controls = [open];
        // Stop a running job (cooperative) or cancel one still queued.
        if (j.status === 'running' || j.status === 'queued') {
            const queued = j.status === 'queued';
            const stop = el('button', { className: 'act danger' }, queued ? 'Cancel' : 'Stop');
            stop.onclick = async () => {
                if (!confirm(queued ? 'Cancel this queued job?' : 'Stop this job?\n\nIt finishes the account currently in flight, then stops.')) return;
                stop.disabled = true;
                try { await api(`/api/jobs/${j.id}/cancel`, { method: 'POST' }); toast(queued ? 'Cancelled' : 'Stopping…'); renderJobList(container); }
                catch (e) { toast(e.message, true); stop.disabled = false; }
            };
            controls.push(stop);
        }
        return el('div', { style: 'border:1px solid var(--border); border-radius:8px; padding:10px; margin-bottom:8px; background:var(--panel)' },
            el('div', { style: 'display:flex; gap:12px; align-items:center; flex-wrap:wrap' },
                badge,
                el('b', { style: 'font-family:var(--mono)' }, j.id),
                el('span', { className: 'dim' }, `${j.done}/${j.total} · ${j.ok} ok · ${j.failed} failed${j.guard_skipped ? ` · ${j.guard_skipped} guard-skipped` : ''}`),
                el('span', { className: 'dim', style: 'font-size:12px' }, dateTime(j.created_at)),
                ...controls),
            panel);
    });
    container.replaceChildren(...rows);
}

function watchJob(id, panel, onDone) {
    if (jobPoll) { clearInterval(jobPoll); jobPoll = null; }
    const pre = el('pre', {
        style: 'margin-top:10px; max-height:340px; overflow:auto; background:var(--bg); border:1px solid var(--border); border-radius:8px; padding:10px; font-size:12px; line-height:1.45; white-space:pre-wrap'
    }, 'Loading…');
    panel.replaceChildren(pre);

    const tick = async () => {
        let job;
        try { job = await api(`/api/jobs/${id}`); }
        catch (err) { pre.textContent = err.message; clearInterval(jobPoll); return; }
        const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
        pre.textContent = (job.lines || []).join('\n');
        if (atBottom) pre.scrollTop = pre.scrollHeight;
        if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') {
            clearInterval(jobPoll); jobPoll = null;
            // Refresh the header stats only — NOT the whole view, which would
            // rebuild the job list and detach this very log panel.
            api('/api/summary').then((s) => { state.summary = s; $('#stats').replaceChildren(...statCards(s)); }).catch(() => {});
            if (onDone) onDone(job);
        }
    };
    tick();
    jobPoll = setInterval(tick, 1500);
}

// --- detail dialog ----------------------------------------------------------

// Editable credentials for one account (in the detail dialog). Plaintext, behind
// the dashboard token. Only fields the user changes are sent; '' clears a field.
const MAIL_TOKEN_REFRESH_DAYS = 60; // rotate the mailbox OAuth token ~every 2 months
function credentialsSection(a) {
    const inStyle = 'width:100%; font-family:var(--mono); font-size:13px; padding:7px 9px; background:var(--panel-2); color:var(--text); border:1px solid var(--border); border-radius:6px; box-sizing:border-box';
    const input = (val, ro) => el('input', { type: 'text', value: val ?? '', readOnly: !!ro, autocomplete: 'off', spellcheck: 'false', style: inStyle + (ro ? '; opacity:.65' : '') });
    const area = (val) => { const t = el('textarea', { rows: 2, autocomplete: 'off', spellcheck: 'false', style: inStyle + '; resize:vertical; word-break:break-all' }); t.value = val ?? ''; return t; };
    const acctName = input(a.account_name, true);
    const steamPw = input(a.steam_password);
    const email = input(a.email);
    const emailPw = input(a.email_password);
    const emailRt = area(a.email_refresh_token);
    const emailCid = input(a.email_client_id);
    const token = area(a.refresh_token);

    const copyBtn = (node) => {
        const b = el('button', { className: 'act', type: 'button', style: 'font-size:11px; padding:2px 8px' }, 'Copy');
        b.onclick = () => { navigator.clipboard?.writeText(node.value || '').then(() => toast('Copied'), () => toast('Copy failed', true)); };
        return b;
    };
    const row = (label, node, extra) => el('div', { style: 'margin-bottom:10px' },
        el('div', { style: 'font-size:12px; color:var(--muted); margin-bottom:4px; display:flex; align-items:center; gap:8px' }, label, extra || ''),
        node);

    // Mailbox OAuth token rotation status + "mark refreshed".
    const refreshedInfo = el('span', { style: 'font-size:12px' });
    const paintRefreshed = () => {
        const ts = a.email_token_refreshed_at;
        if (!ts) { refreshedInfo.textContent = 'never refreshed'; refreshedInfo.style.color = 'var(--muted)'; return; }
        const days = Math.floor((Date.now() / 1000 - ts) / 86400);
        const due = days >= MAIL_TOKEN_REFRESH_DAYS;
        refreshedInfo.textContent = `refreshed ${days}d ago${due ? ` — DUE (rotate every ${MAIL_TOKEN_REFRESH_DAYS}d)` : ''}`;
        refreshedInfo.style.color = due ? '#e5534b' : 'var(--muted)';
    };
    paintRefreshed();

    // When the Steam password was last changed (stamped by the credentials endpoint,
    // which steam_change_password.py posts a rotated password to).
    const pwChanged = el('span', { style: 'font-size:12px; color:var(--muted)' });
    const paintPwChanged = () => {
        const ts = a.steam_password_changed_at;
        if (!ts) { pwChanged.textContent = 'never changed'; return; }
        const days = Math.floor((Date.now() / 1000 - ts) / 86400);
        const d = new Date(ts * 1000).toISOString().slice(0, 10);
        pwChanged.textContent = `changed ${days <= 0 ? 'today' : days + 'd ago'} (${d})`;
    };
    paintPwChanged();

    const markBtn = el('button', { className: 'act', type: 'button', style: 'font-size:11px; padding:2px 8px' }, 'Mark refreshed');
    markBtn.onclick = async () => {
        markBtn.disabled = true;
        try {
            await api(`/api/accounts/${a.steam_id}/credentials`, { method: 'POST', body: JSON.stringify({ stamp_refreshed: true }) });
            a.email_token_refreshed_at = Math.floor(Date.now() / 1000); paintRefreshed(); toast('Marked refreshed');
        } catch (e) { toast(e.message, true); } finally { markBtn.disabled = false; }
    };

    const status = el('span', { className: 'dim', style: 'font-size:12px; margin-left:10px' });
    const save = el('button', { className: 'act primary' }, 'Save credentials');
    save.onclick = async () => {
        save.disabled = true; status.textContent = 'Saving…';
        const hadNewMailToken = emailRt.value.trim() && emailRt.value.trim() !== (a.email_refresh_token ?? '');
        const changedSteamPw = steamPw.value !== (a.steam_password ?? '');
        try {
            await api(`/api/accounts/${a.steam_id}/credentials`, {
                method: 'POST',
                body: JSON.stringify({
                    email: email.value.trim(), email_password: emailPw.value, steam_password: steamPw.value,
                    email_refresh_token: emailRt.value.trim(), email_client_id: emailCid.value.trim(), refresh_token: token.value.trim(),
                })
            });
            // keep the in-memory account object in sync so re-opening the tab is correct
            a.email = email.value.trim(); a.email_password = emailPw.value; a.steam_password = steamPw.value;
            a.email_refresh_token = emailRt.value.trim(); a.email_client_id = emailCid.value.trim(); a.refresh_token = token.value.trim();
            if (hadNewMailToken) { a.email_token_refreshed_at = Math.floor(Date.now() / 1000); paintRefreshed(); }
            if (changedSteamPw) { a.steam_password_changed_at = Math.floor(Date.now() / 1000); paintPwChanged(); }
            status.textContent = 'Saved'; toast('Credentials saved');
        } catch (e) { status.textContent = ''; toast(e.message, true); }
        finally { save.disabled = false; setTimeout(() => { status.textContent = ''; }, 3000); }
    };

    // Quick-copy the account as a credential line, in the formats the upload / list
    // tools consume. Values are read live from the fields above (edited-but-unsaved
    // included). STT is an editable sequence number — two of the formats carry it.
    const stt = el('input', {
        type: 'text', value: '1', title: 'STT (sequence number)',
        style: 'width:54px; font-family:var(--mono); font-size:12px; padding:3px 6px; background:var(--panel-2); color:var(--text); border:1px solid var(--border); border-radius:6px; box-sizing:border-box'
    });
    const S = () => acctName.value.trim();      // steam login name
    const P = () => steamPw.value;              // steam password
    const E = () => email.value.trim();         // email
    const Q = () => emailPw.value;              // email password
    const N = () => stt.value.trim();           // STT
    const copyLine = (text, label) => navigator.clipboard?.writeText(text).then(() => toast(`Copied: ${label}`), () => toast('Copy failed', true));
    const fmtBtn = (label, build) => {
        const b = el('button', { className: 'act', type: 'button', style: 'font-size:11px; padding:3px 9px' }, label);
        b.onclick = () => copyLine(build(), label);
        return b;
    };
    const copyBlock = el('div', { style: 'border-top:1px solid var(--border); margin:14px 0 10px; padding-top:10px' },
        el('div', { style: 'font-size:12px; color:var(--muted); margin-bottom:6px' }, 'Copy as line'),
        el('div', { className: 'toolbar', style: 'gap:6px; flex-wrap:wrap; align-items:center' },
            el('span', { style: 'font-size:11px; color:var(--muted)' }, 'STT'), stt,
            fmtBtn('steam----pass', () => `${S()}----${P()}`),
            fmtBtn('STT|email|pass|steam|pass', () => `${N()}|${E()}|${Q()}|${S()}|${P()}`),
            fmtBtn('STT|email|pass|steam|steam----pass', () => `${N()}|${E()}|${Q()}|${S()}|${S()}----${P()}`))
    );

    return el('div', { style: 'max-width:560px' },
        el('div', { className: 'dim', style: 'font-size:12px; margin-bottom:12px' }, '⚠ Plaintext, stored in the database and visible to anyone with the dashboard token. Never share a screenshot.'),
        row('Steam login name', acctName),
        row('Steam password', steamPw, el('span', { style: 'display:flex; align-items:center; gap:8px' }, copyBtn(steamPw), pwChanged)),
        copyBlock,
        el('div', { style: 'border-top:1px solid var(--border); margin:14px 0 10px; padding-top:10px; font-size:12px; color:var(--muted)' }, 'Mailbox (email:pass:refresh_token:client_id)'),
        row('Email', email),
        row('Email password', emailPw, copyBtn(emailPw)),
        row('Email refresh token', emailRt, copyBtn(emailRt)),
        row('Email client ID', emailCid, copyBtn(emailCid)),
        row('Mailbox token', refreshedInfo, markBtn),
        el('div', { style: 'border-top:1px solid var(--border); margin:14px 0 10px; padding-top:10px; font-size:12px; color:var(--muted)' }, 'Steam'),
        row('Steam refresh token (blank to clear)', token, copyBtn(token)),
        el('div', { style: 'margin-top:4px' }, save, status)
    );
}

async function openDetail(steamID) {
    const dlg = $('#detail');
    const body = $('#detail-body');
    body.replaceChildren(el('div', { className: 'empty' }, 'Loading…'));
    if (!dlg.open) dlg.showModal();
    stopLoginPoll();
    let d;
    try { d = await api(`/api/accounts/${steamID}`); }
    catch (err) { body.replaceChildren(el('div', { className: 'empty' }, err.message)); return; }

    const a = d.account;
    $('#detail-title').textContent = `${a.account_name || '—'} · ${a.steam_id}`;

    const kv = el('div', { className: 'kv' },
        [['Persona', a.persona], ['Email', a.email], ['Country', a.country],
         ['Wallet', money(a.wallet_balance_cents, a.wallet_currency)], ['Level', a.steam_level],
         ['Points', a.steam_points], ['Friends', a.friend_count], ['Licenses', a.license_count],
         ['Sent gifts', a.sent_gift_count], ['Pending gifts', a.pending_gift_count],
         ['Playtime', a.playtime_minutes ? `${(a.playtime_minutes / 60).toFixed(1)} h (${a.game_count} games)` : '—'],
         ['Last scan', dateTime(a.scanned_at)], ['Source', a.source], ['Token', a.has_token ? 'cached' : 'none'],
         ['skip_wallet', a.skip_wallet ? 'yes' : 'no'], ['loan_id', a.loan_id ?? '—']
        ].map(([k, v]) => el('div', {}, el('span', {}, k), el('b', {}, v ?? '—')))
    );

    // Pending stub (added without a SteamID): the per-account actions key on a real
    // SteamID64, so first resolve it with an interactive login by name — enter the
    // password (and a Steam Guard code if prompted). On success the server saves the
    // real SteamID + token and drops the placeholder, and we reopen on the real id.
    if (String(a.steam_id).startsWith('pending:')) {
        const banner = el('div', { className: 'empty', style: 'border:1px dashed var(--border); border-radius:8px; padding:12px; margin-bottom:14px; text-align:left' },
            el('b', {}, 'No SteamID yet. '),
            `Added without one. Log in below to resolve and store its SteamID — enter the password, and a Steam Guard code if prompted. (Or run a "SteamID only" scan on the Upload / Scan tab.)`);

        if (!a.account_name) { body.replaceChildren(banner, kv); return; }

        const pw = el('input', { type: 'password', placeholder: 'account password', autocomplete: 'new-password', style: 'min-width:190px' });
        const goBtn = el('button', { className: 'act primary' }, 'Log in & resolve SteamID');
        const guardInput = el('input', { type: 'text', placeholder: 'Steam Guard code', autocomplete: 'off', style: 'width:150px; display:none' });
        const guardBtn = el('button', { className: 'act', style: 'display:none' }, 'Submit code');
        const st = el('span', { className: 'dim', style: 'font-size:12px' }, '');
        let sid = null;
        const showGuard = (on) => { guardInput.style.display = on ? '' : 'none'; guardBtn.style.display = on ? '' : 'none'; };
        const poll = async (s) => {
            let r;
            try { r = await api(`/api/accounts/login/${s}`); }
            catch (e) { stopLoginPoll(); st.textContent = e.message; goBtn.disabled = false; return; }
            if (r.status === 'need_guard') { st.textContent = `Steam Guard required (${r.guard_type}) — enter the code`; const wasHidden = guardInput.style.display === 'none'; showGuard(true); if (wasHidden) guardInput.focus(); }
            else if (r.status === 'done') { stopLoginPoll(); showGuard(false); st.textContent = 'resolved ✓'; toast(`${a.account_name}: SteamID resolved`); if (state.view === 'accounts') load(); openDetail(r.resolved_steam_id || a.steam_id); }
            else if (r.status === 'error') { stopLoginPoll(); showGuard(false); st.textContent = `failed: ${r.reason || 'unknown'}`; goBtn.disabled = false; }
            else st.textContent = r.status === 'logging_in' ? 'logging in…' : 'starting…';
        };
        goBtn.onclick = async () => {
            if (!pw.value) { toast('Enter the password first', true); return; }
            goBtn.disabled = true; showGuard(false); st.textContent = 'starting…';
            try {
                const r = await api('/api/accounts/login/start', { method: 'POST', body: JSON.stringify({ account_name: a.account_name, password: pw.value }) });
                pw.value = ''; sid = r.session_id; stopLoginPoll();
                loginPoll = setInterval(() => poll(sid), 1500); poll(sid);
            } catch (e) { st.textContent = ''; toast(e.message, true); goBtn.disabled = false; }
        };
        guardBtn.onclick = async () => {
            if (!guardInput.value || !sid) return;
            guardBtn.disabled = true;
            try { await api(`/api/accounts/login/${sid}/guard`, { method: 'POST', body: JSON.stringify({ code: guardInput.value }) }); guardInput.value = ''; showGuard(false); st.textContent = 'submitting code…'; }
            catch (e) { toast(e.message, true); }
            guardBtn.disabled = false;
        };
        const loginBar = el('div', { className: 'toolbar', style: 'margin-bottom:14px; flex-wrap:wrap' },
            el('span', { className: 'dim', style: 'font-size:12px' }, `Resolve (${a.account_name}):`), pw, goBtn, guardInput, guardBtn, st);
        body.replaceChildren(banner, loginBar, kv);
        return;
    }

    const tabs = el('div', { className: 'sub-tabs' });
    const pane = el('div');
    const sections = {
        [`Friends (${d.friends.length})`]: () => table(
            [{ label: 'Name' }, { label: 'SteamID' }, { label: 'CC' }, { label: 'Lvl', num: true }, { label: 'Added' }, { label: 'Gifted' }],
            d.friends,
            (f) => el('tr', {},
                el('td', {}, f.friend_name || '—'),
                el('td', { className: 'dim name' }, f.friend_steam_id),
                el('td', { className: 'dim' }, f.country || '—'),
                el('td', { className: 'num' }, f.friend_level ?? '—'),
                el('td', { className: 'dim' }, `${date(f.added_at)} (${ago(f.added_at)})`),
                el('td', { className: 'dim' }, f.gifted_game ? `${f.gifted_game} · ${date(f.gifted_at)}` : '—'))
        ),
        ['Credentials']: () => credentialsSection(a),
        [`Sent gifts (${d.sent_gifts.length})`]: () => table(
            [{ label: 'Recipient' }, { label: 'Item' }, { label: 'Sent' }, { label: 'Status' }],
            d.sent_gifts,
            (g) => el('tr', {}, el('td', {}, g.recipient_name || '—'), el('td', {}, g.item_name || '—'),
                el('td', { className: 'dim' }, date(g.sent_at)), el('td', {}, g.status || '—'))
        ),
        [`Licenses (${d.licenses.length})`]: () => table(
            [{ label: 'Package' }, { label: 'Name' }, { label: 'Payment' }, { label: 'Bought' }],
            d.licenses,
            (l) => el('tr', {}, el('td', { className: 'dim num' }, l.package_id), el('td', {}, l.app_names || (l.package_name && l.package_name !== '(unknown)' ? l.package_name : '') || '—'),
                el('td', { className: 'dim' }, l.payment_method || '—'), el('td', { className: 'dim' }, date(l.purchased_at)))
        ),
        [`Games`]: () => {
            const box = el('div');
            const list = el('div', { className: 'empty' }, 'Loading playtime…');
            const logPanel = el('div');
            const refreshBtn = el('button', { className: 'act' }, 'Refresh playtime');
            const hrs = (m) => (m / 60).toFixed(1);
            const loadGames = () => api(`/api/accounts/${a.steam_id}/playtime`).then((pt) => {
                if (!pt.games || !pt.games.length) { list.replaceChildren(el('div', { className: 'empty' }, 'No playtime yet — click Refresh to log in and fetch it.')); return; }
                const hdr = el('div', { className: 'dim', style: 'margin-bottom:8px' }, `${pt.count} games · ${pt.played} played · ${hrs(pt.total_minutes)} h total`);
                const tbl = table(
                    [{ label: 'Game' }, { label: 'Hours', num: true }, { label: 'Last 2wk', num: true }],
                    pt.games,
                    (g) => el('tr', {},
                        el('td', {}, g.name || `app ${g.app_id}`),
                        el('td', { className: 'num' }, hrs(g.playtime_forever)),
                        el('td', { className: 'num dim' }, g.playtime_2weeks ? hrs(g.playtime_2weeks) : '—'))
                );
                list.replaceChildren(hdr, tbl);
            }).catch((e) => list.replaceChildren(el('div', { className: 'empty' }, e.message)));
            refreshBtn.onclick = async () => {
                refreshBtn.disabled = true;
                try {
                    const job = await api(`/api/accounts/${a.steam_id}/run`, { method: 'POST', body: JSON.stringify({ action: 'playtime' }) });
                    toast('Refreshing playtime — logging in…');
                    watchJob(job.id, logPanel, (done) => {
                        refreshBtn.disabled = false;
                        if (done.ok) { toast('Playtime refreshed'); loadGames(); }
                        else toast('Playtime refresh failed — see log', true);
                    });
                } catch (err) { toast(err.message, true); refreshBtn.disabled = false; }
            };
            box.replaceChildren(
                el('div', { className: 'toolbar', style: 'margin-bottom:10px' }, refreshBtn, el('span', { className: 'dim', style: 'font-size:12px' }, 'logs into the account and re-reads its games')),
                logPanel, list);
            loadGames();
            return box;
        }
    };
    Object.keys(sections).forEach((name, i) => {
        const b = el('button', { className: 'chip' + (i === 0 ? ' on' : '') }, name);
        b.onclick = () => {
            tabs.querySelectorAll('.chip').forEach((c) => c.classList.remove('on'));
            b.classList.add('on');
            pane.replaceChildren(sections[name]());
        };
        tabs.append(b);
    });
    pane.replaceChildren(Object.values(sections)[0]());
    // Per-account actions — each reuses the same worker as its CLI script and runs
    // through the shared one-at-a-time Steam job queue.
    const runLog = el('div');
    const mkRun = (label, action) => {
        const btn = el('button', { className: 'act' }, label);
        btn.onclick = async () => {
            btn.disabled = true;
            try {
                const job = await api(`/api/accounts/${a.steam_id}/run`, { method: 'POST', body: JSON.stringify({ action }) });
                toast(`${label}: job ${job.id} started`);
                watchJob(job.id, runLog, (done) => {
                    api('/api/summary').then((sm) => { state.summary = sm; $('#stats').replaceChildren(...statCards(sm)); }).catch(() => {});
                    if (state.view === 'accounts') load(); // refresh the table underneath
                    if (done.ok) { toast(`${label}: done`); openDetail(a.steam_id); } // reopen with fresh data
                    else if (done.guard_skipped) toast(`${label}: skipped (Steam Guard)`, true);
                    else toast(`${label}: failed — see log`, true);
                });
            } catch (err) { toast(err.message, true); }
            btn.disabled = false;
        };
        return btn;
    };
    const runBar = el('div', { className: 'toolbar', style: 'margin-bottom:14px' },
        el('span', { className: 'dim', style: 'font-size:12px' }, 'Run on this account:'),
        mkRun('Scan', 'scan'),
        mkRun('Wallet + Level', 'wallet'),
        mkRun('Sync friends', 'friends'),
        mkRun('Playtime', 'playtime'),
        mkRun('Sync sent gifts', 'sync'),
        a.has_token ? '' : el('span', { className: 'tag notok' }, 'no token — needs a login')
    );

    // Quick invite link — logs in and creates a shareable "add me" link
    // (steam-user createQuickInviteLink, MODE='create' in multi_friend.js). The
    // returned link is shown in a read-only, copyable field rather than reopening
    // the dialog, so it isn't lost.
    const inviteOut = el('input', { readOnly: true, placeholder: 'invite link appears here', style: 'min-width:320px; font-family:var(--mono); font-size:12px; padding:6px; background:var(--panel-2); color:var(--text); border:1px solid var(--border); border-radius:6px; display:none' });
    const inviteCopy = el('button', { className: 'act', style: 'display:none' }, 'Copy');
    inviteCopy.onclick = async () => {
        if (!inviteOut.value) return;
        try { await navigator.clipboard.writeText(inviteOut.value); toast('Copied'); }
        catch (_) { inviteOut.select(); document.execCommand('copy'); toast('Copied'); }
    };
    const inviteBtn = el('button', { className: 'act' }, 'Get invite link');
    inviteBtn.onclick = async () => {
        inviteBtn.disabled = true;
        inviteOut.style.display = 'none'; inviteCopy.style.display = 'none'; inviteOut.value = '';
        try {
            const job = await api(`/api/accounts/${a.steam_id}/run`, { method: 'POST', body: JSON.stringify({ action: 'invite' }) });
            toast(`Invite link: job ${job.id} started`);
            watchJob(job.id, runLog, (done) => {
                inviteBtn.disabled = false;
                const r = (done.results || [])[0] || {};
                if (done.ok && r.invite_link) {
                    inviteOut.value = r.invite_link;
                    inviteOut.style.display = ''; inviteCopy.style.display = '';
                    toast('Invite link created');
                } else if (r.skipped || done.guard_skipped) {
                    toast('Invite: skipped (Steam Guard) — see log', true);
                } else {
                    toast('Invite: failed — see log', true);
                }
            });
        } catch (err) { toast(err.message, true); inviteBtn.disabled = false; }
    };
    const inviteBar = el('div', { className: 'toolbar', style: 'margin-bottom:14px; flex-wrap:wrap' },
        el('span', { className: 'dim', style: 'font-size:12px' }, 'Invite link:'),
        inviteBtn, inviteOut, inviteCopy,
        a.has_token ? '' : el('span', { className: 'tag notok' }, 'no token — needs a login')
    );

    // Remove friends — by name/steamID list or by friend_since date range.
    // Dry-run is the DEFAULT (it deletes real Steam friends); a real removal asks
    // to confirm. Runs on the box (proxied) and streams into the same runLog.
    const rfMode = el('select', {}, el('option', { value: 'name' }, 'by name / steamID'), el('option', { value: 'date' }, 'by date added'), el('option', { value: 'gifted' }, 'by gifted game'));
    const rfNames = el('textarea', { placeholder: 'names or 17-digit steamIDs, one per line', rows: 2, style: 'min-width:240px; font-family:var(--mono); font-size:12px; padding:6px; background:var(--panel-2); color:var(--text); border:1px solid var(--border); border-radius:6px' });
    const rfGames = el('textarea', { placeholder: 'gifted game name(s), one per line — blank = any gift', rows: 2, style: 'display:none; min-width:240px; font-family:var(--mono); font-size:12px; padding:6px; background:var(--panel-2); color:var(--text); border:1px solid var(--border); border-radius:6px' });
    const rfFrom = el('input', { type: 'date' });
    const rfTo = el('input', { type: 'date' });
    const rfDates = el('span', { style: 'display:none; align-items:center; gap:6px', className: 'dim' }, 'from ', rfFrom, ' to ', rfTo);
    const rfDry = el('input', { type: 'checkbox', checked: true });
    const rfBtn = el('button', { className: 'act' }, 'Preview');
    rfMode.onchange = () => {
        const m = rfMode.value;
        rfNames.style.display = m === 'name' ? '' : 'none';
        rfDates.style.display = m === 'date' ? 'inline-flex' : 'none';
        rfGames.style.display = m === 'gifted' ? '' : 'none';
    };
    rfDry.onchange = () => { rfBtn.textContent = rfDry.checked ? 'Preview' : 'Remove'; rfBtn.classList.toggle('primary', !rfDry.checked); };
    rfBtn.onclick = async () => {
        const mode = rfMode.value;
        const payload = { mode, dryRun: rfDry.checked };
        if (mode === 'name') {
            payload.names = rfNames.value.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
            if (!payload.names.length) { toast('Enter at least one name/steamID', true); return; }
        } else if (mode === 'gifted') {
            // Blank list = remove any friend who received a gift on this account.
            payload.games = rfGames.value.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
        } else {
            const f = Date.parse(rfFrom.value), t = Date.parse(rfTo.value + 'T23:59:59');
            if (!f || !t) { toast('Pick both dates', true); return; }
            payload.dateFrom = Math.floor(f / 1000); payload.dateTo = Math.floor(t / 1000);
        }
        if (!rfDry.checked && !confirm(`Really remove matching friends from ${a.account_name}? This cannot be undone.`)) return;
        rfBtn.disabled = true;
        try {
            const job = await api(`/api/accounts/${a.steam_id}/remove-friends`, { method: 'POST', body: JSON.stringify(payload) });
            toast(`Remove-friends job ${job.id} started`);
            watchJob(job.id, runLog, (done) => {
                const r = (done.results || [])[0] || {};
                toast(r.dryRun ? `Dry-run: ${r.matched} matched` : `Removed ${(r.removed || []).length}`);
                if (!rfDry.checked && state.view === 'accounts') load();
            });
        } catch (err) { toast(err.message, true); }
        rfBtn.disabled = false;
    };
    const rfBar = el('div', { className: 'toolbar', style: 'margin-bottom:14px; flex-wrap:wrap' },
        el('span', { className: 'dim', style: 'font-size:12px' }, 'Remove friends:'),
        rfMode, rfNames, rfGames, rfDates,
        el('label', { style: 'display:flex; gap:5px; align-items:center; font-size:12px; color:var(--muted)' }, rfDry, 'dry-run'),
        rfBtn);

    // Fetch/re-fetch a refresh token by logging in with the account password.
    // Handles a Steam Guard prompt inline. The password is sent once and cleared.
    const pw = el('input', { type: 'password', placeholder: 'account password', autocomplete: 'new-password', style: 'min-width:190px' });
    const fetchBtn = el('button', { className: 'act' }, a.has_token ? 'Re-fetch token' : 'Fetch token');
    const tokenStatus = el('span', { className: 'dim', style: 'font-size:12px' }, '');
    const guardInput = el('input', { type: 'text', placeholder: 'Steam Guard code', autocomplete: 'off', style: 'width:150px; display:none' });
    const guardBtn = el('button', { className: 'act', style: 'display:none' }, 'Submit code');
    let currentSid = null;

    const showGuard = (on) => { guardInput.style.display = on ? '' : 'none'; guardBtn.style.display = on ? '' : 'none'; };

    const pollLogin = async (sid) => {
        let st;
        try { st = await api(`/api/accounts/login/${sid}`); }
        catch (err) { stopLoginPoll(); tokenStatus.textContent = err.message; fetchBtn.disabled = false; return; }
        if (st.status === 'need_guard') {
            tokenStatus.textContent = `Steam Guard required (${st.guard_type}) — enter the code`;
            const wasHidden = guardInput.style.display === 'none';
            showGuard(true); if (wasHidden) guardInput.focus();
        } else if (st.status === 'done') {
            stopLoginPoll(); showGuard(false);
            tokenStatus.textContent = 'token cached \u2713';
            toast(`${a.account_name}: token cached`);
            openDetail(a.steam_id); // reopen — the "no token" tag is gone now
        } else if (st.status === 'error') {
            stopLoginPoll(); showGuard(false);
            tokenStatus.textContent = `failed: ${st.reason || 'unknown'}`;
            fetchBtn.disabled = false;
        } else {
            tokenStatus.textContent = st.status === 'logging_in' ? 'logging in\u2026' : 'starting\u2026';
        }
    };

    fetchBtn.onclick = async () => {
        if (!pw.value) { toast('Enter the password first', true); return; }
        fetchBtn.disabled = true; showGuard(false); tokenStatus.textContent = 'starting\u2026';
        try {
            const r = await api(`/api/accounts/${a.steam_id}/login`, { method: 'POST', body: JSON.stringify({ password: pw.value }) });
            pw.value = ''; // don't keep the password in the DOM
            currentSid = r.session_id;
            stopLoginPoll();
            loginPoll = setInterval(() => pollLogin(currentSid), 1500);
            pollLogin(currentSid);
        } catch (err) { tokenStatus.textContent = ''; toast(err.message, true); fetchBtn.disabled = false; }
    };
    guardBtn.onclick = async () => {
        if (!guardInput.value || !currentSid) return;
        guardBtn.disabled = true;
        try {
            await api(`/api/accounts/login/${currentSid}/guard`, { method: 'POST', body: JSON.stringify({ code: guardInput.value }) });
            guardInput.value = ''; showGuard(false); tokenStatus.textContent = 'submitting code\u2026';
        } catch (err) { toast(err.message, true); }
        guardBtn.disabled = false;
    };

    const tokenBar = el('div', { className: 'toolbar', style: 'margin-bottom:14px; flex-wrap:wrap' },
        el('span', { className: 'dim', style: 'font-size:12px' }, 'Token:'),
        pw, fetchBtn, guardInput, guardBtn, tokenStatus);

    // Business status — set it and (if a webhook is configured) publish to the
    // other repo. Saved immediately on change.
    const statusSel = el('select', { style: 'padding:4px 8px; background:var(--panel); color:var(--text); border:1px solid var(--border); border-radius:6px' },
        ...STATUSES.map((s) => el('option', { value: s, selected: (a.status || 'available') === s }, s)));
    statusSel.onchange = async () => {
        const prev = a.status || 'available';
        statusSel.disabled = true;
        try {
            const r = await api(`/api/accounts/${a.steam_id}/status`, { method: 'POST', body: JSON.stringify({ status: statusSel.value }) });
            a.status = statusSel.value;
            toast(`Status: ${statusSel.value}${r.pushed ? ' · pushed' : ''}`);
        } catch (e) { toast(e.message, true); statusSel.value = prev; }
        statusSel.disabled = false;
    };
    const statusBar = el('div', { className: 'toolbar', style: 'margin-bottom:14px' },
        el('span', { className: 'dim', style: 'font-size:12px' }, 'Status:'), statusSel);

    // Free-text note on the account — saved to accounts.note and shown in the list.
    const noteInput = el('input', { type: 'text', value: a.note || '', placeholder: 'note…', autocomplete: 'off',
        style: 'flex:1; min-width:220px; padding:4px 8px; background:var(--panel); color:var(--text); border:1px solid var(--border); border-radius:6px' });
    const noteSave = el('button', { className: 'act' }, 'Save note');
    const noteStatus = el('span', { className: 'dim', style: 'font-size:12px' });
    const saveNote = async () => {
        noteSave.disabled = true; noteStatus.textContent = 'Saving…';
        try {
            await api('/api/accounts/note', { method: 'POST', body: JSON.stringify({ steam_ids: [a.steam_id], note: noteInput.value }) });
            a.note = noteInput.value.trim();
            noteStatus.textContent = 'Saved'; toast(a.note ? 'Note saved' : 'Note cleared');
            if (state.view === 'accounts') load();
        } catch (e) { noteStatus.textContent = ''; toast(e.message, true); }
        finally { noteSave.disabled = false; setTimeout(() => { noteStatus.textContent = ''; }, 3000); }
    };
    noteSave.onclick = saveNote;
    noteInput.onkeydown = (e) => { if (e.key === 'Enter') saveNote(); };
    const noteBar = el('div', { className: 'toolbar', style: 'margin-bottom:14px; flex-wrap:wrap' },
        el('span', { className: 'dim', style: 'font-size:12px' }, 'Note:'), noteInput, noteSave, noteStatus);

    body.replaceChildren(runBar, inviteBar, rfBar, tokenBar, statusBar, noteBar, runLog, kv, tabs, pane);
}

// --- loading ----------------------------------------------------------------

const ENDPOINTS = {
    accounts: () => `/api/accounts?q=${encodeURIComponent(state.q)}&filter=${state.filter}&sort=${state.sort}&dir=${state.dir}`
        + `&currency=${encodeURIComponent(state.wallet.currency)}&wallet_min=${encodeURIComponent(state.wallet.min)}&wallet_max=${encodeURIComponent(state.wallet.max)}`
        + `&page=${state.page}&per=${state.perPage}`,
    sent: () => '/api/gifts/sent',
    friends: () => `/api/friends?q=${encodeURIComponent(state.q)}`,
    licenses: () => `/api/licenses?q=${encodeURIComponent(state.q)}`,
    playtime: () => `/api/playtime?q=${encodeURIComponent(state.q)}`,
    gifting: null,
    scan: null
};
const VIEWS = { accounts: viewAccounts, sent: viewSent, friends: viewFriends, licenses: viewLicenses, playtime: viewPlaytime, gifting: viewGifting, scan: viewScan };

async function load() {
    try {
        const s = await api('/api/summary');
        state.summary = s;
        $('#stats').replaceChildren(...statCards(s));
        if (!ENDPOINTS[state.view]) { // scan view builds itself, no row list
            $('#view').replaceChildren(...VIEWS[state.view]());
            return;
        }
        const data = await api(ENDPOINTS[state.view]());
        // Accounts is paginated → { rows, total, page, pages }; other views are arrays.
        const rows = Array.isArray(data) ? data : data.rows;
        state.total = Array.isArray(data) ? rows.length : data.total;
        if (!Array.isArray(data)) { state.page = data.page; state.pages = data.pages; }
        state.rows = rows;
        // The sent-gifts view filters client-side; the server has no search on it.
        if (state.view === 'sent' && state.q) {
            const needle = state.q.toLowerCase();
            state.rows = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(needle));
        }
        // Per-filter counts for the accounts chips, only when the toggle is on.
        if (state.view === 'accounts' && state.showCounts) {
            state.filterCounts = await api('/api/accounts/filter-counts').catch(() => ({}));
        }
        $('#view').replaceChildren(...VIEWS[state.view]());
    } catch (err) {
        $('#view').replaceChildren(el('div', { className: 'empty' }, `Failed to load: ${err.message}`));
    }
}

// Switch to a tab and (re)load it. Resets the per-view search/filter/page state.
function selectView(view) {
    if (!VIEWS[view]) view = 'accounts';
    document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('on', x.dataset.view === view));
    if (jobPoll) { clearInterval(jobPoll); jobPoll = null; }
    state.view = view;
    state.q = '';
    state.filter = '';
    state.wallet = { currency: '', min: '', max: '' };
    state.page = 1;
    if (view === 'accounts') { state.sort = ACCOUNTS_DEFAULT.sort; state.dir = ACCOUNTS_DEFAULT.dir; }
    load();
}

// The current tab lives in the URL hash (#friends), so an F5 stays on it and
// back/forward navigate between tabs. Nav clicks just set the hash.
const viewFromHash = () => (location.hash || '').replace(/^#/, '');
document.querySelectorAll('nav button').forEach((b) => {
    b.onclick = () => {
        const v = b.dataset.view;
        if (viewFromHash() === v) selectView(v); // re-click active tab: reload it
        else location.hash = v;                  // else the hashchange handler loads it
    };
});
window.addEventListener('hashchange', () => selectView(viewFromHash()));
$('#refresh').onclick = load;

// --- Backend health indicator ----------------------------------------------
// A header pill that polls GET /api/health (public liveness; richer diagnostics
// when the dashboard token/cookie is present). Green = ok, amber = DB degraded
// (HTTP 503), red = unreachable. The tooltip carries the detail. Clicking it
// re-checks immediately; it also auto-refreshes every 30s.
async function checkHealth() {
    const dot = $('#health-dot'), label = $('#health-label'), pill = $('#health');
    if (!dot) return;
    // Skip while the tab is hidden: each check runs a DB COUNT server-side, so a
    // backgrounded/forgotten dashboard shouldn't keep polling. visibilitychange
    // (below) fires an immediate re-check when the tab is foregrounded again.
    if (document.hidden) return;
    const set = (color, text, title) => { dot.style.background = color; label.textContent = text; pill.title = title; };
    try {
        const res = await fetch('/api/health');
        const h = await res.json().catch(() => ({}));
        if (res.ok && h.status === 'ok') {
            const db = h.checks?.db, bits = [];
            if (db) bits.push(`${db.backend} · ${Number(db.accounts).toLocaleString()} accounts`);
            if (h.checks?.edge?.colo) bits.push(`colo ${h.checks.edge.colo}`);
            set('#16a34a', 'healthy', `Backend OK${bits.length ? ' — ' + bits.join(' · ') : ''}${h.timestamp ? '\n' + h.timestamp : ''}`);
        } else {
            const err = h.checks?.db?.error;
            set('#d97706', 'degraded', `Backend degraded (HTTP ${res.status})${err ? ' — ' + err : ''}`);
        }
    } catch (e) {
        set('#dc2626', 'offline', `Health check failed — ${e.message}`);
    }
}
(function initHealthPill() {
    const ref = $('#refresh');
    if (!ref) return;
    const pill = el('button', {
        className: 'act', id: 'health', type: 'button',
        style: 'margin-left:10px; display:inline-flex; align-items:center; gap:6px',
        title: 'Backend health — checking…',
    }, el('span', { id: 'health-dot', style: 'width:9px; height:9px; border-radius:50%; background:#9ca3af; display:inline-block' }),
       el('span', { id: 'health-label' }, 'health'));
    pill.onclick = checkHealth;
    ref.parentNode.insertBefore(pill, ref); // sits just left of Refresh
    checkHealth();
    setInterval(checkHealth, 30000);
    // Refresh immediately when the tab is brought back to the foreground, so a
    // returning user sees current status rather than a stale (skipped) dot.
    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkHealth(); });
})();
// Close the detail dialog via the button, Escape, or a click on the backdrop
// (a click whose target is the <dialog> itself, i.e. outside the content box).
// The 'close' event centralizes cleanup so every path stops the login poll.
const detailDlg = $('#detail');
detailDlg.addEventListener('close', () => stopLoginPoll());
detailDlg.addEventListener('click', (e) => { if (e.target === detailDlg) detailDlg.close(); });
$('#detail-close').onclick = () => detailDlg.close();

// Honor the hash on first load so a refresh (F5) restores the tab you were on.
selectView(viewFromHash() || 'accounts');
