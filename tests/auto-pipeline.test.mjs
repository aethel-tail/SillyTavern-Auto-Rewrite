import test from 'node:test';
import assert from 'node:assert/strict';
import { autoSkipReason, fingerprint, findOriginalSwipe, matchCancelRegex,
    resolveContentScope, rebuildContentScope, restoreScopedText, scopeInstruction } from '../auto-pipeline.js';

test('matchCancelRegex: empty or invalid input never matches', () => {
    assert.equal(matchCancelRegex('HTTP 503', []), null);
    assert.equal(matchCancelRegex('HTTP 503', null), null);
    assert.equal(matchCancelRegex('HTTP 503', '503'), null);
    assert.equal(matchCancelRegex(null, ['503']), null);
    assert.equal(matchCancelRegex('HTTP 503', ['', '   ', null, 42]), null);
});

test('matchCancelRegex: bare pattern matches anywhere in the draft', () => {
    assert.equal(matchCancelRegex('Error: upstream returned 503', ['503']), '503');
    assert.equal(matchCancelRegex('all good', ['503']), null);
});

test('matchCancelRegex: multiple patterns, first hit wins', () => {
    assert.equal(matchCancelRegex('rate limited: 429', ['503', '429', 'timeout']), '429');
});

test('matchCancelRegex: /pattern/flags literal form', () => {
    assert.equal(matchCancelRegex('ERROR 503', ['/error/i']), '/error/i');
    assert.equal(matchCancelRegex('ERROR 503', ['/error/']), null);
    assert.equal(matchCancelRegex('503', ['/503/']), '/503/');
});

test('matchCancelRegex: illegal regex is skipped without breaking valid ones', () => {
    assert.equal(matchCancelRegex('HTTP 503', ['(']), null);
    assert.equal(matchCancelRegex('HTTP 503', ['(', '\\d+']), '\\d+');
    assert.equal(matchCancelRegex('HTTP 503', ['/(/i', '503']), '503');
});

test('matchCancelRegex: global flag carries no lastIndex between calls', () => {
    const patterns = ['/503/g'];
    assert.equal(matchCancelRegex('503', patterns), '/503/g');
    assert.equal(matchCancelRegex('503', patterns), '/503/g');
});

test('matchCancelRegex: bare pattern with slashes stays a literal match', () => {
    assert.equal(matchCancelRegex('GET /api/v1 failed', ['/api/v1']), '/api/v1');
});

test('autoSkipReason: no valid trigger rules imposes no restriction', () => {
    assert.equal(autoSkipReason('draft', [], []), null);
    assert.equal(autoSkipReason('draft', null, null), null);
    assert.equal(autoSkipReason('draft', [], '503'), null);
    assert.equal(autoSkipReason('draft', [], ['', '   ', null, 42, '(']), null);
    // A non-string draft cannot match a valid trigger rule.
    assert.equal(autoSkipReason(null, [], ['/draft/']), 'trigger');
});

test('autoSkipReason: trigger rules require a hit once any valid rule exists', () => {
    assert.equal(autoSkipReason('battle scene', [], ['battle']), null);
    assert.equal(autoSkipReason('quiet scene', [], ['battle']), 'trigger');
    // Illegal entries are ignored but do not disable the valid ones.
    assert.equal(autoSkipReason('quiet scene', [], ['(', 'battle']), 'trigger');
    assert.equal(autoSkipReason('battle scene', [], ['(', 'battle']), null);
    assert.equal(autoSkipReason('BATTLE scene', [], ['/battle/i']), null);
});

test('autoSkipReason: cancel wins over trigger, alone or combined', () => {
    assert.equal(autoSkipReason('error 503', ['503'], []), 'cancel');
    assert.equal(autoSkipReason('error 503', ['503'], ['503']), 'cancel');
    assert.equal(autoSkipReason('error 503', ['503'], ['other']), 'cancel');
    assert.equal(autoSkipReason('error 503', ['503'], ['(', '']), 'cancel');
});

test('autoSkipReason: both configured, trigger hit and no cancel hit proceeds', () => {
    assert.equal(autoSkipReason('battle scene', ['error'], ['battle']), null);
});

test('autoSkipReason: trigger /g flag carries no lastIndex between calls', () => {
    const triggers = ['/battle/g'];
    assert.equal(autoSkipReason('battle scene', [], triggers), null);
    assert.equal(autoSkipReason('battle scene', [], triggers), null);
});

test('fingerprint: stable, string-only, content-sensitive', () => {
    assert.equal(fingerprint('draft'), fingerprint('draft'));
    assert.notEqual(fingerprint('draft'), fingerprint('draft!'));
    assert.equal(fingerprint(null), null);
    assert.equal(fingerprint(undefined), null);
    assert.match(fingerprint(''), /^0:\d+$/);
});

test('findOriginalSwipe: recorded hash wins over a stale index', () => {
    const swipes = ['gen1', 'draft', 'gen2'];
    const record = { originalHash: fingerprint('draft'), originalSwipe: 0 };
    assert.equal(findOriginalSwipe(swipes, record, 2), 1);
});

test('findOriginalSwipe: hash miss falls back to recorded index', () => {
    const swipes = ['draft', 'gen1', 'gen2'];
    const record = { originalHash: fingerprint('deleted'), originalSwipe: 0 };
    assert.equal(findOriginalSwipe(swipes, record, 2), 0);
});

test('findOriginalSwipe: both miss fall back to caller fallback', () => {
    const swipes = ['draft', 'gen1', 'gen2'];
    const record = { originalHash: fingerprint('deleted'), originalSwipe: 9 };
    assert.equal(findOriginalSwipe(swipes, record, 1), 1);
    assert.equal(findOriginalSwipe(swipes, null, 1), 1);
    assert.equal(findOriginalSwipe(swipes, {}, 1), 1);
});

test('findOriginalSwipe: unusable fallback returns null', () => {
    assert.equal(findOriginalSwipe(['a'], null, 5), null);
    assert.equal(findOriginalSwipe(['a'], undefined, null), null);
    assert.equal(findOriginalSwipe([], { originalSwipe: 0 }, 0), null);
    assert.equal(findOriginalSwipe(null, { originalSwipe: 0 }, 0), null);
});

test('findOriginalSwipe: multi-generation chain keeps pointing at the true draft', () => {
    // gen2 was rewritten from gen1; both records must resolve to swipe 0.
    const swipes = ['draft', 'gen1', 'gen2'];
    const gen1Record = { originalHash: fingerprint('draft'), originalSwipe: 0 };
    const gen2Record = { originalHash: fingerprint('draft'), originalSwipe: 0, sourceSwipe: 1, rewrittenSwipe: 2 };
    assert.equal(findOriginalSwipe(swipes, gen1Record, 1), 0);
    assert.equal(findOriginalSwipe(swipes, gen2Record, 2), 0);
    // After the draft swipe text is edited away, the recorded index still resolves.
    const edited = ['draft (edited)', 'gen1', 'gen2'];
    assert.equal(findOriginalSwipe(edited, gen2Record, 2), 0);
});

test('resolveContentScope: empty selector selects the full draft', () => {
    for (const selector of ['', '   ', null, undefined, 42]) {
        const scope = resolveContentScope('hello', selector);
        assert.equal(scope.scoped, false);
        assert.equal(scope.original, 'hello');
        // Full scope rebuild returns the generated text unchanged.
        assert.equal(rebuildContentScope(scope, 'new text'), 'new text');
    }
});

test('resolveContentScope: basic extraction and rebuild round-trip', () => {
    const scope = resolveContentScope('前文<content>正文</content>后文', 'content');
    assert.equal(scope.scoped, true);
    assert.equal(scope.selector, 'content');
    assert.equal(scope.original, '前文<content>正文</content>后文');
    assert.equal(scope.prefix, '前文<content>');
    assert.equal(scope.inner, '正文');
    assert.equal(scope.suffix, '</content>后文');
    assert.equal(rebuildContentScope(scope, '新正文'), '前文<content>新正文</content>后文');
});

test('resolveContentScope: inner whitespace and newlines are preserved verbatim', () => {
    const scope = resolveContentScope('pre<content>\n\n  内文  \n</content>post', 'content');
    assert.equal(scope.inner, '\n\n  内文  \n');
    assert.equal(scope.prefix, 'pre<content>');
    assert.equal(scope.suffix, '</content>post');
    assert.equal(rebuildContentScope(scope, 'X'), 'pre<content>X</content>post');
});

test('resolveContentScope: multiple pairs take the first match only', () => {
    const scope = resolveContentScope('<content>a</content>中间<content>b</content>', 'content');
    assert.equal(scope.inner, 'a');
    assert.equal(scope.prefix, '<content>');
    assert.equal(scope.suffix, '</content>中间<content>b</content>');
    assert.equal(rebuildContentScope(scope, 'z'), '<content>z</content>中间<content>b</content>');
});

test('resolveContentScope: missing close, lone close or attribute open tag throws', () => {
    assert.throws(() => resolveContentScope('只有开<content>没有闭', 'content'), /缺少闭合/);
    assert.throws(() => resolveContentScope('只有闭</content>没有开', 'content'), /找不到/);
    assert.throws(() => resolveContentScope('<content lang="zh">x</content>', 'content'), /找不到/);
});

test('resolveContentScope: invalid tag names throw instead of matching', () => {
    for (const selector of ['1tag', 'a b', 'tag>', '<tag', 'a<b', 'content/', '标 签']) {
        assert.throws(() => resolveContentScope('<content>x</content>', selector), /不是有效的标签名/);
    }
});

test('resolveContentScope: matching is case-sensitive', () => {
    assert.throws(() => resolveContentScope('<Content>x</Content>', 'content'), /找不到/);
    const scope = resolveContentScope('<Content>x</Content>', 'Content');
    assert.equal(scope.inner, 'x');
});

test('resolveContentScope: tag names allow digits, underscore, colon and dash', () => {
    const scope = resolveContentScope('<my-tag:v2_x>body</my-tag:v2_x>', 'my-tag:v2_x');
    assert.equal(scope.inner, 'body');
    assert.equal(rebuildContentScope(scope, 'n'), '<my-tag:v2_x>n</my-tag:v2_x>');
});

test('resolveContentScope/rebuild: regex-special characters in text stay literal', () => {
    const text = 'a $& $1 .* \\d+ <content>$` cost (.*)?</content> [z]$';
    const scope = resolveContentScope(text, 'content');
    assert.equal(scope.inner, '$` cost (.*)?');
    assert.equal(rebuildContentScope(scope, '$& replacement $1'), 'a $& $1 .* \\d+ <content>$& replacement $1</content> [z]$');
});

test('rebuildContentScope: one identical wrapping tag layer is stripped', () => {
    const scope = resolveContentScope('前<content>旧</content>后', 'content');
    assert.equal(rebuildContentScope(scope, '<content>新</content>'), '前<content>新</content>后');
    // Surrounding whitespace around the wrapping layer is tolerated.
    assert.equal(rebuildContentScope(scope, ' \n<content>新</content>\n '), '前<content>新</content>后');
    // An empty wrapped answer strips to an empty inner text.
    assert.equal(rebuildContentScope(scope, '<content></content>'), '前<content></content>后');
    // A different tag, or tags that do not wrap the whole answer, stay as-is.
    assert.equal(rebuildContentScope(scope, '<other>新</other>'), '前<content><other>新</other></content>后');
    assert.equal(rebuildContentScope(scope, '<content>a</content>尾巴'), '前<content><content>a</content>尾巴</content>后');
});

test('rebuildContentScope: text outside the tags is preserved byte-for-byte', () => {
    const before = '\uFEFF前文 <b>粗体</b>\r\n';
    const after = ' 后文\u2028尾部';
    const scope = resolveContentScope(`${before}<content>内</content>${after}`, 'content');
    const rebuilt = rebuildContentScope(scope, '新');
    assert.equal(rebuilt, `${before}<content>新</content>${after}`);
});

test('restoreScopedText: untouched swap restores the original verbatim', () => {
    const scope = resolveContentScope('前文<content>正文</content>后文', 'content');
    assert.equal(restoreScopedText(scope, scope.inner), '前文<content>正文</content>后文');
});

test('restoreScopedText: a third-party edit of the inner range is kept, outer text restored', () => {
    const scope = resolveContentScope('前文<content>正文</content>后文', 'content');
    assert.equal(restoreScopedText(scope, '正文（第三方追加）'), '前文<content>正文（第三方追加）</content>后文');
    // Even a fully replaced inner range keeps the outer text.
    assert.equal(restoreScopedText(scope, '完全不同的内文'), '前文<content>完全不同的内文</content>后文');
    // An emptied inner range still restores prefix and suffix.
    assert.equal(restoreScopedText(scope, ''), '前文<content></content>后文');
});

test('restoreScopedText: an already complete prefix...suffix text is kept as-is', () => {
    const scope = resolveContentScope('前文<content>正文</content>后文', 'content');
    const complete = '前文<content>第三方改过的内文</content>后文';
    assert.equal(restoreScopedText(scope, complete), complete);
    // The original full text itself also qualifies.
    assert.equal(restoreScopedText(scope, scope.original), scope.original);
});

test('restoreScopedText: prefix/suffix bytes are preserved exactly', () => {
    const before = '\uFEFF前文 <b>粗体</b>\r\n';
    const after = ' 后文\u2028尾部';
    const scope = resolveContentScope(`${before}<content>\n 内 \n</content>${after}`, 'content');
    assert.equal(restoreScopedText(scope, '改过'), `${before}<content>改过</content>${after}`);
    assert.equal(restoreScopedText(scope, scope.inner), `${before}<content>\n 内 \n</content>${after}`);
});

test('restoreScopedText: invalid input returns null so the caller keeps the marker', () => {
    const scope = resolveContentScope('前<content>内</content>后', 'content');
    assert.equal(restoreScopedText(scope, null), null);
    assert.equal(restoreScopedText(scope, 42), null);
    assert.equal(restoreScopedText(null, 'x'), null);
    assert.equal(restoreScopedText({ scoped: false, original: 'x' }, 'x'), null);
    // A marker missing any scope field is untrustworthy.
    for (const field of ['original', 'inner', 'prefix', 'suffix']) {
        const broken = { ...scope };
        delete broken[field];
        assert.equal(restoreScopedText(broken, scope.inner), null);
    }
});

test('scopeInstruction: names the tag and forbids echoing the outer tags', () => {
    const instruction = scopeInstruction('content');
    assert.ok(instruction.includes('<content>'));
    assert.ok(instruction.includes('</content>'));
    assert.ok(instruction.includes('只返回替换后的内文'));
});
