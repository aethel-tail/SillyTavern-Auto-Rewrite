// Pure helpers for the automatic rewrite pipeline. Keep this module free of
// host imports so it can be unit-tested with plain Node (node --test).

export function fingerprint(text) {
    // Native swipe generation can temporarily expose an unfilled array slot.
    if (typeof text !== 'string') return null;
    let value = 2166136261;
    for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
    return `${text.length}:${value >>> 0}`;
}

// Locate the true first draft among a message's swipes. The recorded hash is
// authoritative; a stale recorded index is only a fallback, then the caller's
// own fallback (usually the swipe the current rewrite started from).
export function findOriginalSwipe(swipes, record, fallback = null) {
    if (!Array.isArray(swipes) || !swipes.length) return null;
    if (record?.originalHash) {
        const byHash = swipes.findIndex(text => fingerprint(text) === record.originalHash);
        if (byHash >= 0) return byHash;
    }
    if (Number.isInteger(record?.originalSwipe) && record.originalSwipe >= 0 && record.originalSwipe < swipes.length) {
        return record.originalSwipe;
    }
    return Number.isInteger(fallback) && fallback >= 0 && fallback < swipes.length ? fallback : null;
}

const REGEX_LITERAL = /^\/(.*)\/([dgimsuvy]*)$/;

function compileCancelRegex(raw) {
    if (typeof raw !== 'string') return null;
    const line = raw.trim();
    if (!line) return null;
    const literal = line.match(REGEX_LITERAL);
    const source = literal ? literal[1] : line;
    if (!source) return null;
    try {
        // A fresh instance per call: /g or /y must never carry lastIndex over.
        return new RegExp(source, literal ? literal[2] : '');
    } catch (error) {
        console.warn('[Auto Rewrite] 忽略非法的取消自动重写正则:', line, error);
        return null;
    }
}

// Returns the first pattern line that matches the received draft, or null.
export function matchCancelRegex(text, patterns) {
    if (typeof text !== 'string' || !Array.isArray(patterns)) return null;
    for (const raw of patterns) {
        const regex = compileCancelRegex(raw);
        if (regex?.test(text)) return raw.trim();
    }
    return null;
}
