// Pure diagnostics for the automatic intercept commit guard. Keep this module
// free of host imports so it can be unit-tested with plain Node (node --test).
// Every helper only reads primitives, key lists and fingerprints, so the
// resulting report stays JSON-serializable even when the chat holds circular
// objects, and never contains full message text or variable contents.
import { fingerprint } from './auto-pipeline.js';

const scalar = value => (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : null);
const safeFingerprint = value => (typeof value === 'string' ? fingerprint(value) : null);
const safeKeys = value => {
    if (!value || typeof value !== 'object') return null;
    try { return Object.keys(value); } catch { return null; }
};

// Compact, content-free description of one chat message (or a clone of one).
export function messageSnapshot(message) {
    if (!message || typeof message !== 'object') return null;
    const swipeId = Number.isInteger(message.swipe_id) ? message.swipe_id : 0;
    const swipes = Array.isArray(message.swipes) ? message.swipes : null;
    const variables = Array.isArray(message.variables) ? message.variables : null;
    return {
        mesType: typeof message.mes,
        mesLength: typeof message.mes === 'string' ? message.mes.length : null,
        mesFingerprint: safeFingerprint(message.mes),
        swipeId,
        isUser: Boolean(message.is_user),
        isSystem: Boolean(message.is_system),
        sendDate: scalar(message.send_date),
        genStarted: scalar(message.gen_started),
        genFinished: scalar(message.gen_finished),
        swipesCount: swipes ? swipes.length : null,
        swipeInfoCount: Array.isArray(message.swipe_info) ? message.swipe_info.length : null,
        variablesCount: variables ? variables.length : null,
        currentSwipeFingerprint: swipes ? safeFingerprint(swipes[swipeId]) : null,
        activeVariableKeys: safeKeys(variables?.[swipeId]),
        keys: safeKeys(message),
        extraKeys: safeKeys(message.extra),
    };
}

// How far the current chat's head has drifted from the prefix snapshot taken
// when the rewrite started (reference identity per slot).
export function prefixMismatch(prefix, chat, limit = 5) {
    const before = Array.isArray(prefix) ? prefix : [];
    const current = Array.isArray(chat) ? chat : [];
    const compared = Math.min(before.length, current.length);
    let mismatchCount = 0;
    const firstMismatchIndices = [];
    for (let i = 0; i < compared; i++) {
        if (before[i] === current[i]) continue;
        mismatchCount++;
        if (firstMismatchIndices.length < limit) firstMismatchIndices.push(i);
    }
    return { prefixLength: before.length, comparedLength: compared,
        missingTail: before.length - compared, mismatchCount, firstMismatchIndices };
}

// Full report for a failed commitIntercept guard: each condition as its own
// boolean plus the actual/expected values behind it. `chatKey` is the key the
// caller computed from the live context.
export function commitGuardReport(job, ctx, chatKey) {
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const source = job?.source ?? null;
    const current = Number.isInteger(job?.index) ? chat[job.index] : undefined;
    const attempt = job?.attempt ?? {};
    const timing = job?.timing ?? {};
    const now = Date.now();
    let currentChatId = null;
    try { currentChatId = typeof ctx?.getCurrentChatId === 'function' ? scalar(ctx.getCurrentChatId() ?? null) : null; }
    catch { currentChatId = null; }
    return {
        now,
        job: {
            id: scalar(job?.id),
            index: Number.isInteger(job?.index) ? job.index : null,
            key: scalar(job?.key),
            cancelled: Boolean(job?.cancelled),
            completed: Boolean(job?.completed),
            generating: Boolean(job?.generating),
            generationFinished: Boolean(job?.generationFinished),
            route: scalar(job?.route?.label),
            startedAt: scalar(timing.startedAt),
            rewriteStartedAt: scalar(timing.rewriteStartedAt),
            finishedAt: scalar(timing.finishedAt),
            elapsedMs: Number.isFinite(timing.rewriteStartedAt) ? now - timing.rewriteStartedAt : null,
            generationMs: Number.isFinite(timing.rewriteStartedAt) && Number.isFinite(timing.finishedAt)
                ? timing.finishedAt - timing.rewriteStartedAt : null,
        },
        chat: {
            key: scalar(chatKey),
            groupId: scalar(ctx?.groupId),
            characterId: scalar(ctx?.characterId),
            currentChatId,
            length: chat.length,
        },
        conditions: {
            sameChatKey: chatKey === job?.key,
            currentIsSource: current === source,
            sourceNotUser: !source?.is_user,
            sourceNotSystem: !source?.is_system,
            sourceMesMatchesAttempt: source?.mes === attempt.text,
            sourceSwipeMatchesAttempt: (source?.swipe_id ?? 0) === attempt.swipeId,
        },
        sourceIndexInChat: source ? chat.indexOf(source) : -1,
        source: messageSnapshot(source),
        original: messageSnapshot(job?.original),
        current: messageSnapshot(current),
        attempt: {
            messageIsSource: attempt.message === source,
            textLength: typeof attempt.text === 'string' ? attempt.text.length : null,
            textFingerprint: safeFingerprint(attempt.text),
            swipeId: Number.isInteger(attempt.swipeId) ? attempt.swipeId : null,
        },
        prefix: prefixMismatch(job?.prefix, chat),
    };
}
