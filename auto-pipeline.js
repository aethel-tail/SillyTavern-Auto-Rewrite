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

// Per-swipe metadata snapshot shared by the collapse and intercept commits.
export function swipeVersionInfo(message) {
    return { send_date: message.send_date, gen_started: message.gen_started, gen_finished: message.gen_finished,
        extra: structuredClone(message.extra ?? {}) };
}

// Shared version construction for automatic intercept delivery: the delivered
// message keeps the first draft as the previous swipe and points the current
// swipe at the rewritten text, with swipe_info, the revision record and
// per-swipe variables prepared in one pass. Pure and synchronous so both the
// legacy MESSAGE_RECEIVED commit (commitIntercept) and the host prepareReply
// hook (commitDelivery) build identical version lists, and so plain Node can
// unit-test the construction. `snapshot` must be a mutable clone of the
// delivered message; the caller decides how to write the result back.
// - normal delivery: the target has no swipes yet, the draft text becomes
//   swipe 0 and the rewrite swipe 1.
// - swipe delivery: the target already has the old swipes plus the freshly
//   appended current (empty) slot at sourceSwipe; the draft fills that slot
//   and the rewrite is appended after it.
export function buildRewriteVersion(snapshot, sourceSwipe, draftText, finalText, revisionKey, record) {
    snapshot.swipes ??= [snapshot.mes];
    if (!snapshot.swipes.length) snapshot.swipes.push(snapshot.mes);
    snapshot.swipes[sourceSwipe] = draftText;
    snapshot.swipe_info = snapshot.swipes.map((_, i) => structuredClone(snapshot.swipe_info?.[i] ?? {}));
    snapshot.swipe_info[sourceSwipe] = swipeVersionInfo(snapshot);
    const final = { ...snapshot, mes: finalText };
    final.extra = structuredClone(snapshot.extra ?? {});
    const originalSwipe = findOriginalSwipe(snapshot.swipes, snapshot.extra?.[revisionKey], sourceSwipe);
    final.extra[revisionKey] = { ...record, originalSwipe, originalHash: fingerprint(snapshot.swipes[originalSwipe]),
        sourceSwipe, rewrittenSwipe: snapshot.swipes.length };
    final.swipes = [...snapshot.swipes, finalText];
    final.swipe_id = snapshot.swipes.length;
    final.swipe_info = [...snapshot.swipe_info, swipeVersionInfo(final)];
    // Keep the per-swipe variable snapshots aligned; MVU's own receive listener
    // re-parses the final text into the new slot after delivery.
    if (Array.isArray(snapshot.variables)) {
        final.variables = [...snapshot.variables.map(value => structuredClone(value)), structuredClone(snapshot.variables[sourceSwipe] ?? {})];
    }
    return final;
}

// Content-scope selector: restrict a rewrite to the inner text of the first
// exact <tag>...</tag> pair. Literal indexOf/slicing only — no regex over the
// draft — so text content can never be reinterpreted as a pattern and the
// surrounding text is preserved byte-for-byte.
const TAG_NAME = /^[A-Za-z][A-Za-z0-9_:-]*$/;

// Parses the configured selector against the full draft. An empty selector
// selects the whole draft ('full' scope). A configured selector must be a
// plain XML/HTML tag name and match the first exact, attribute-free,
// case-sensitive <tag>...</tag> pair; anything else throws so callers abort
// instead of silently rewriting the full text.
export function resolveContentScope(text, selector) {
    const tag = typeof selector === 'string' ? selector.trim() : '';
    if (!tag) return { scoped: false, original: typeof text === 'string' ? text : '' };
    if (!TAG_NAME.test(tag)) throw new Error(`正文内容选择器“${tag}”不是有效的标签名，已中止重写`);
    if (typeof text !== 'string') throw new Error('初稿正文不可用，已中止重写');
    const open = `<${tag}>`;
    const close = `</${tag}>`;
    const openAt = text.indexOf(open);
    if (openAt < 0) throw new Error(`初稿中找不到 <${tag}> 标签，已中止重写`);
    const innerAt = openAt + open.length;
    const closeAt = text.indexOf(close, innerAt);
    if (closeAt < 0) throw new Error(`初稿中的 <${tag}> 标签缺少闭合，已中止重写`);
    // prefix keeps the opening tag and suffix the closing tag, so a rebuild
    // reproduces everything outside the inner text byte-for-byte.
    return { scoped: true, selector: tag, original: text,
        prefix: text.slice(0, innerAt), inner: text.slice(innerAt, closeAt), suffix: text.slice(closeAt) };
}

// Extra instruction for scoped rewrites: the model only receives the inner
// text and must answer with replacement inner text, without the outer tags.
export function scopeInstruction(selector) {
    return `\n\n【正文范围】本轮只需要重写 <${selector}> 标签内的正文，提供的待重写正文就是标签内部的内容。请只返回替换后的内文，不要输出 <${selector}> 或 </${selector}> 标签本身，也不要重复或改动标签以外的任何内容。`;
}

// Rebuilds the full text from a scoped rewrite result: the model's inner text
// goes back between the untouched prefix and suffix. If the model wrapped its
// answer in one identical tag layer anyway, that layer is stripped first.
export function rebuildContentScope(scope, inner) {
    if (!scope?.scoped) return inner;
    let body = String(inner ?? '');
    const open = `<${scope.selector}>`;
    const close = `</${scope.selector}>`;
    const trimmed = body.trim();
    if (trimmed.length >= open.length + close.length && trimmed.startsWith(open) && trimmed.endsWith(close)) {
        body = trimmed.slice(open.length, trimmed.length - close.length);
    }
    return scope.prefix + body + scope.suffix;
}

// Merges a persisted scope marker (as stored by applyScope: scoped/original/
// inner/prefix/suffix) with the message's current text when a scoped rewrite
// is reverted. Returns the text to write back, or null when the inputs cannot
// be trusted (the caller then keeps the marker instead of writing a bad
// message):
// - current === inner: the swap is untouched, restore the original verbatim.
// - current already carries the full prefix...suffix shape: a third party
//   restored or rewrote the whole message; keep it exactly as-is.
// - otherwise current is treated as a third-party edit of the inner range:
//   keep that edit and put the untouched outer text back around it, so text
//   outside the tags is never lost.
export function restoreScopedText(scope, current) {
    if (!scope?.scoped || typeof scope.original !== 'string' || typeof scope.inner !== 'string'
        || typeof scope.prefix !== 'string' || typeof scope.suffix !== 'string'
        || typeof current !== 'string') return null;
    if (current === scope.inner) return scope.original;
    if (current.length >= scope.prefix.length + scope.suffix.length
        && current.startsWith(scope.prefix) && current.endsWith(scope.suffix)) return current;
    return scope.prefix + current + scope.suffix;
}

const REGEX_LITERAL = /^\/(.*)\/([dgimsuvy]*)$/;

function compileRegex(raw, kind = '取消自动重写') {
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
        console.warn(`[Auto Rewrite] 忽略非法的${kind}正则:`, line, error);
        return null;
    }
}

// Returns the first pattern line that matches the received draft, or null.
export function matchCancelRegex(text, patterns) {
    if (typeof text !== 'string' || !Array.isArray(patterns)) return null;
    for (const raw of patterns) {
        const regex = compileRegex(raw);
        if (regex?.test(text)) return raw.trim();
    }
    return null;
}

// Combined gate for the automatic rewrite: 'cancel' when the draft hits any
// valid cancel pattern (cancel always wins), 'trigger' when at least one
// valid trigger pattern exists but none match the draft, null when the
// rewrite may proceed. Trigger rules with no valid pattern (empty, blank or
// all-illegal) impose no restriction, preserving the legacy behavior.
export function autoSkipReason(text, cancelRegexes, triggerRegexes) {
    if (matchCancelRegex(text, cancelRegexes)) return 'cancel';
    if (!Array.isArray(triggerRegexes)) return null;
    let hasValid = false;
    for (const raw of triggerRegexes) {
        const regex = compileRegex(raw, '触发自动重写');
        if (!regex) continue;
        hasValid = true;
        if (typeof text === 'string' && regex.test(text)) return null;
    }
    return hasValid ? 'trigger' : null;
}
