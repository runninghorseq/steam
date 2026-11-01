// Parse a Steam gift date string ("Sent to X on 15 Mar") to a unix epoch.
// Steam omits the year, so we assume the current one. Imported by store.js;
// db.js and (as an inline copy) the Worker keep byte-identical copies, so every
// path stamps sent_at identically — fix all three together.
function parseGiftedAt(sentAt) {
    if (!sentAt) return null;
    // Steam gift dates always carry a day number ("15 Mar"). Without one, V8's
    // lenient Date parser still reads the appended year alone and defaults to
    // 1 Jan — turning junk ("", "n/a", a phrase with no day) into a bogus
    // 1-Jan epoch instead of null. Require a digit so junk returns null.
    if (!/\d/.test(String(sentAt))) return null;
    const d = new Date(`${sentAt} ${new Date().getFullYear()}`);
    return Number.isFinite(d.getTime()) ? Math.floor(d.getTime() / 1000) : null;
}

module.exports = parseGiftedAt;
