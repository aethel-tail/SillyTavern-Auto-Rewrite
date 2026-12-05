import test from 'node:test';
import assert from 'node:assert/strict';
import { commitGuardReport, messageSnapshot, prefixMismatch } from '../intercept-diagnostics.js';
import { fingerprint } from '../auto-pipeline.js';

const makeJob = () => {
    const source = { mes: 'draft', swipe_id: 0, is_user: false, is_system: false,
        send_date: '2024-01-01', gen_started: 'g1', gen_finished: 'g2',
        swipes: ['draft'], swipe_info: [{}], variables: [{ stat_data: { hp: 1 } }], extra: {} };
    const chat = [{ mes: 'user hello', is_user: true }, source];
    const ctx = { chat, groupId: null, characterId: 7, getCurrentChatId: () => 'chat-a' };
    const job = { id: 'rewrite-x', key: '|7|chat-a', index: 1, source,
        attempt: { message: source, text: 'draft', swipeId: 0 },
        original: structuredClone(source), prefix: [chat[0]],
        cancelled: false, generating: true, generationFinished: true, completed: false,
        route: { label: 'main' }, timing: { startedAt: 1000, rewriteStartedAt: 2000, finishedAt: 3000 } };
    return { job, ctx };
};

test('messageSnapshot summarizes without content and survives odd shapes', () => {
    const snap = messageSnapshot({ mes: 'hello', swipe_id: 1, swipes: ['a', 'bb'],
        swipe_info: [{}, {}], variables: [{}, { k: 1 }], extra: { deep: { nested: true } } });
    assert.equal(snap.mesLength, 5);
    assert.equal(snap.mesFingerprint, fingerprint('hello'));
    assert.equal(snap.currentSwipeFingerprint, fingerprint('bb'));
    assert.deepEqual(snap.activeVariableKeys, ['k']);
    assert.deepEqual(snap.extraKeys, ['deep']);
    assert.equal(snap.swipesCount, 2);
    assert.equal(snap.variablesCount, 2);
    assert.equal(messageSnapshot(null), null);
    assert.equal(messageSnapshot('text'), null);
    const weird = messageSnapshot({ mes: 42 });
    assert.equal(weird.mesType, 'number');
    assert.equal(weird.mesLength, null);
    assert.equal(weird.mesFingerprint, null);
    const circular = { mes: 'x' };
    circular.extra = { self: circular };
    circular.variables = [{ loop: circular }];
    assert.doesNotThrow(() => JSON.stringify(messageSnapshot(circular)));
});

test('prefixMismatch counts reference changes, truncation and bad input', () => {
    const a = {}, b = {}, c = {};
    const drifted = prefixMismatch([a, b, c], [a, {}, c]);
    assert.equal(drifted.mismatchCount, 1);
    assert.deepEqual(drifted.firstMismatchIndices, [1]);
    assert.equal(drifted.missingTail, 0);
    const short = prefixMismatch([a, b, c], [a]);
    assert.equal(short.mismatchCount, 0);
    assert.equal(short.missingTail, 2);
    assert.equal(prefixMismatch(null, null).prefixLength, 0);
    const many = prefixMismatch([a, a, a, a, a, a, a], [{}, {}, {}, {}, {}, {}, {}], 3);
    assert.equal(many.mismatchCount, 7);
    assert.equal(many.firstMismatchIndices.length, 3);
});

test('commitGuardReport: intact job reports every condition true', () => {
    const { job, ctx } = makeJob();
    const report = commitGuardReport(job, ctx, '|7|chat-a');
    assert.deepEqual(report.conditions, { sameChatKey: true, currentIsSource: true, sourceNotUser: true,
        sourceNotSystem: true, sourceMesMatchesAttempt: true, sourceSwipeMatchesAttempt: true });
    assert.equal(report.sourceIndexInChat, 1);
    assert.equal(report.chat.length, 2);
    assert.equal(report.chat.characterId, 7);
    assert.equal(report.chat.currentChatId, 'chat-a');
    assert.equal(report.job.route, 'main');
    assert.equal(report.job.elapsedMs > 0, true);
    assert.equal(report.job.generationMs, 1000);
    assert.equal(report.attempt.messageIsSource, true);
    assert.equal(report.attempt.textFingerprint, fingerprint('draft'));
    assert.equal(report.original.mesFingerprint, fingerprint('draft'));
    assert.deepEqual(report.source.activeVariableKeys, ['stat_data']);
    assert.equal(report.prefix.mismatchCount, 0);
    assert.doesNotThrow(() => JSON.stringify(report));
});

test('commitGuardReport: pinpoints which guard failed', () => {
    // Mes edited in place by another listener (e.g. MVU write-back).
    let { job, ctx } = makeJob();
    ctx.chat[1].mes = 'edited';
    let report = commitGuardReport(job, ctx, '|7|chat-a');
    assert.equal(report.conditions.sourceMesMatchesAttempt, false);
    assert.equal(report.source.mesFingerprint, fingerprint('edited'));
    assert.equal(report.attempt.textFingerprint, fingerprint('draft'));
    // Source object replaced at its index (chat reload / external splice).
    ({ job, ctx } = makeJob());
    ctx.chat[1] = { ...ctx.chat[1] };
    report = commitGuardReport(job, ctx, '|7|chat-a');
    assert.equal(report.conditions.currentIsSource, false);
    assert.equal(report.sourceIndexInChat, -1);
    assert.equal(report.current.mesFingerprint, fingerprint('draft'));
    // Chat switched under the running rewrite.
    ({ job, ctx } = makeJob());
    report = commitGuardReport(job, ctx, '|7|other');
    assert.equal(report.conditions.sameChatKey, false);
    assert.equal(report.chat.currentChatId, 'chat-a');
    // Swipe moved away from the intercepted draft.
    ({ job, ctx } = makeJob());
    ctx.chat[1].swipe_id = 1;
    report = commitGuardReport(job, ctx, '|7|chat-a');
    assert.equal(report.conditions.sourceSwipeMatchesAttempt, false);
    assert.equal(report.source.swipeId, 1);
    assert.equal(report.attempt.swipeId, 0);
});

test('commitGuardReport: missing fields and circular data never throw', () => {
    const source = { mes: 'draft' };
    source.self = source;
    source.variables = [{ loop: source }];
    const job = { id: 'x', index: 0, source, attempt: { text: 'draft', swipeId: 0 }, prefix: [], timing: {} };
    const ctx = { chat: [source] }; // no getCurrentChatId, no ids, no route/timing
    const report = commitGuardReport(job, ctx, '');
    assert.equal(report.conditions.currentIsSource, true);
    assert.equal(report.conditions.sameChatKey, false);
    assert.equal(report.chat.currentChatId, null);
    assert.equal(report.job.elapsedMs, null);
    assert.equal(report.job.route, null);
    assert.equal(commitGuardReport(null, null, null).source, null);
    assert.doesNotThrow(() => JSON.stringify(report));
});
