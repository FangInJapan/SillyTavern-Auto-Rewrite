// Run with Node 24+ via node --test tests/rewrite.test.mjs.
// Stub only the SillyTavern host. All local modules are loaded from the extension.
import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';

registerHooks({
    resolve(specifier, context, next) {
        if (specifier === './ui.js') return { url: 'st:test-ui', shortCircuit: true };
        if (specifier.startsWith('../../')) return { url: 'st:mock', shortCircuit: true };
        return next(specifier, context);
    },
    load(url, context, next) {
        if (url === 'st:test-ui') return { format: 'module', shortCircuit: true,
            source: 'export function createRewriteUI(actions) { globalThis.actions = actions; return { install(){}, sync(){}, refresh(){}, dispose(){} }; }' };
        if (url !== 'st:mock') return next(url, context);
        return { format: 'module', shortCircuit: true, source: `
            export let isChatSaving = false;
            export const setSaving = value => { isChatSaving = value; };
            export const SWIPE_STATE = { SWIPING: 1, EDITING: 2 }, hasPendingFileAttachment = () => false;
            export const getContext = () => globalThis.ctx, SWIPE_DIRECTION = {}, SWIPE_SOURCE = {},
                getRegexedString = text => text, regex_placement = {}, extension_prompt_types = {},
                extension_prompt_roles = {}, settingsToUpdate = {}, model_list = [], proxies = [],
                CONNECT_API_MAP = { custom: { selected: 'openai', source: 'custom' } },
                getPresetManager = () => null, getChatCompletionModel = s => s[s.chat_completion_source + '_model'];
        ` };
    },
});

const { prepareInplace, restoreInplace, commitInplace, recoverInplace } = await import('../inplace-rewrite.js');
const { keyOf, TEMP, ownsTail, restore, REVISION } = await import('../revisions.js');
const { createModelRouting } = await import('../model-routing.js');
const { finishMvu, waitMvuWindow } = await import('../mvu-compat.js');
const { composedFeedback, normalizeEntry } = await import('../feedback-library.js');

function fixture() {
    const source = { name: 'AI', mes: 'draft', swipe_id: 0, swipes: ['draft', 'other'], extra: {} };
    const listeners = new Set();
    globalThis.ctx = {
        characterId: 1, getCurrentChatId: () => 'one', chat: [source], mainApi: 'openai',
        chatCompletionSettings: { chat_completion_source: 'openai', openai_model: 'A', custom_model: 'old',
            custom_url: 'https://a.invalid', custom_include_headers: 'A-only', custom_include_body: 'old-body' },
        extensionSettings: { connectionManager: { profiles: [{ id: 'b', name: 'B', mode: 'cc', api: 'custom',
            model: 'M', 'api-url': 'https://b.invalid', 'secret-id': 'profileKey' }] } },
        extensionPrompts: {}, setExtensionPrompt(k, text) { this.extensionPrompts[k] = text; },
        eventTypes: { CHAT_COMPLETION_SETTINGS_READY: 'ready' },
        eventSource: { on: (_, fn) => listeners.add(fn), removeListener: (_, fn) => listeners.delete(fn),
            async emit(event, data) { if (event === 'ready') for (const f of listeners) f(data); } },
        saveSettingsDebounced() {}, async saveChat() {}, addOneMessage() {}, substituteParams: t => t,
    };
    return { id: 'job', key: keyOf(ctx), index: 0, prefix: [], source, original: structuredClone(source),
        attempt: { text: source.mes, swipeId: 0 }, outputs: new Set() };
}

test('rollback preserves newer edits and is not replayed on recovery', async () => {
    const job = fixture();
    await prepareInplace(job, 'revise');
    job.source.mes = 'manual edit';
    ctx.chat.push({ is_user: true, mes: 'next' });
    assert.equal(await restoreInplace(job), false);
    assert.equal(ctx.chat.length, 2);
    ctx.chat.pop();
    assert.equal(await recoverInplace(), false);
    assert.equal(job.source.mes, 'manual edit');
    assert.deepEqual(ctx.extensionPrompts, {});
});

test('an ordinary failure restores an earlier swipe and all alternatives', async () => {
    const job = fixture();
    await prepareInplace(job, 'revise');
    job.nativeStarted = true;
    Object.assign(job.source, { swipe_id: 1, mes: 'other', extra: {} });
    assert.equal(await restoreInplace(job), true);
    assert.deepEqual(job.source, job.original);
});

test('commit preserves original alternatives and archives tool continuations', async () => {
    const job = fixture();
    await prepareInplace(job, 'revise');
    job.generating = job.nativeStarted = true;
    const tool = { is_system: true, extra: { tool_invocations: [{ name: 'test' }] } };
    const output = { mes: 'new' };
    ctx.chat.push(tool, output);
    job.outputs.add(output);
    await commitInplace(job, output);
    assert.equal(ctx.chat.length, 1);
    assert.deepEqual(ctx.chat[0].swipes, ['draft', 'other', 'new']);
    assert.deepEqual(ctx.chat[0].extra[REVISION].intermediates, [tool]);
});

test('foreign assistant and system records survive both cleanup paths', async () => {
    for (const is_system of [true, false]) {
        const job = fixture();
        await prepareInplace(job, 'revise');
        const note = { is_system, mes: 'independent' };
        ctx.chat.push(note);
        await assert.rejects(commitInplace(job, note));
        assert.equal(await restoreInplace(job), false);
        assert.equal(ctx.chat.at(-1), note);
        const fallback = fixture();
        fallback.feedback = { extra: { [TEMP]: { id: fallback.id } }, mes: 'review' };
        ctx.chat.push(fallback.feedback, note);
        assert.equal(ownsTail(fallback), false);
        assert.equal(await restore(fallback), false);
        assert.equal(ctx.chat.at(-1), note);
    }
});

test('no update event in a different chat after saving', async () => {
    const job = fixture();
    await prepareInplace(job, 'revise');
    ctx.saveChat = async () => { ctx.getCurrentChatId = () => 'two'; };
    ctx.eventSource.emit = async () => assert.fail('wrong chat');
    await commitInplace(job, { mes: 'new' });
});

test('alternate connection restores settings and unregisters the key selector', async () => {
    fixture();
    const settings = ctx.chatCompletionSettings;
    const before = structuredClone(settings);
    const router = createModelRouting();
    const route = router.acquire({ profileId: 'b' }, () => true);
    assert.equal(settings.custom_include_headers, '');
    assert.equal(settings.custom_include_body, '');
    assert.equal(settings.custom_model, 'M');
    assert.equal(settings.chat_completion_source, 'custom');
    const request = { chat_completion_source: 'custom' };
    await ctx.eventSource.emit('ready', request);
    assert.equal(request.secret_id, 'profileKey');
    route.release();
    route.release();
    assert.deepEqual(settings, before);
    const later = { chat_completion_source: 'custom' };
    await ctx.eventSource.emit('ready', later);
    assert.equal(later.secret_id, undefined);
    assert.throws(() => router.acquire({ profileId: 'deleted' }, () => true));
});

test('same-provider override preserves concurrent user model changes', () => {
    fixture();
    const route = createModelRouting().acquire({ model: 'override' }, () => true);
    assert.equal(ctx.chatCompletionSettings.openai_model, 'override');
    ctx.chatCompletionSettings.openai_model = 'manual';
    route.release();
    assert.equal(ctx.chatCompletionSettings.openai_model, 'manual');
});

test('MVU time limit cancels before generation but retains completed prose afterwards', async t => {
    t.mock.method(Date, 'now', (() => { let time = 0; return () => time += 61000; })());
    globalThis.Mvu = { isDuringExtraAnalysis: () => true };
    t.after(() => { delete globalThis.Mvu; });
    await assert.rejects(waitMvuWindow(0, () => true), /MVU/);
    const result = { mes: 'new' }, job = { mvu: { baseline: { stat_data: { hp: 1 } } } };
    await finishMvu(job, result, () => true);
    assert.equal(result.mes, 'new');
    assert.equal(job.mvuPending, true);
    assert.deepEqual(result.variables[0], job.mvu.baseline);
});

test('combination follows activation, character binding and user order', () => {
    const feedbackEntries = [
        normalizeEntry({ always: true, content: 'last', order: 2 }),
        normalizeEntry({ characters: [{ avatar: 'a' }], content: 'first', order: 1 }),
        normalizeEntry({ always: true, content: 'off', enabled: false }),
    ];
    assert.equal(composedFeedback({ feedbackEntries }, { character: { avatar: 'a' } }).text, 'first\n\nlast');
    assert.equal(composedFeedback({ feedbackEntries }, {}).text, 'last');
});

test('a manual rewrite waiting for a save never follows the user to another swipe', async t => {
    const job = fixture();
    const { setSaving } = await import('st:mock');
    const messages = [];
    Object.assign(globalThis, {
        document: { addEventListener() {}, removeEventListener() {}, getElementById: () => null,
            querySelector: () => null, querySelectorAll: () => [] },
        window: { addEventListener() {}, removeEventListener() {} },
        jQuery() {}, $: () => ({ on() {}, off() {} }), toastr: { info: text => messages.push(text) },
    });
    const { enable, disable } = await import('../index.js');
    t.after(() => { setSaving(false); disable(); });
    enable();
    await new Promise(resolve => setImmediate(resolve));
    setSaving(true);
    const attempt = actions.getView().reply;
    const waiting = actions.onRewrite(attempt);
    assert.equal(actions.getView().waiting, true);
    job.source.swipe_id = 1;
    job.source.mes = 'other';
    setSaving(false);
    await waiting;
    assert.equal(actions.getView().waiting, false);
    assert.match(messages[0], /取消/);
    assert.deepEqual(ctx.chat, [job.source]);
    assert.equal(job.source.mes, 'other');
    assert.deepEqual(ctx.extensionPrompts, {});
});

test('stalled MVU parser cannot discard a completed draft', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    globalThis.Mvu = { parseMessage: () => new Promise(() => {}) };
    t.after(() => { delete globalThis.Mvu; });
    const result = { mes: 'done <UpdateVariable>' }, job = { mvu: { baseline: { schema: {}, stat_data: {} } } };
    const done = finishMvu(job, result, () => true);
    t.mock.timers.tick(60001);
    await done;
    assert.equal(job.mvuPending, true);
    assert.equal(result.mes, 'done <UpdateVariable>');
    assert.deepEqual(result.variables[0], job.mvu.baseline);
});

test('closing a chat cancels queued and waiting rewrites before native chat change', async t => {
    const job = fixture();
    const { setSaving } = await import('st:mock');
    const hooks = new Map(), domHooks = new Map();
    Object.assign(ctx.eventTypes, { GENERATION_STARTED: 'start', MESSAGE_RECEIVED: 'received', GENERATION_ENDED: 'end', CHAT_CHANGED: 'changed' });
    ctx.eventSource = {
        on(type, fn) { const list = hooks.get(type) ?? []; list.push(fn); hooks.set(type, list); },
        removeListener(type, fn) { hooks.set(type, (hooks.get(type) ?? []).filter(f => f !== fn)); },
        async emit(type, ...args) { for (const fn of hooks.get(type) ?? []) await fn(...args); },
    };
    let requests = 0;
    ctx.swipe = { async to() { requests++; throw new Error('mocked generation'); } };
    Object.assign(globalThis, {
        document: { addEventListener(type, fn) { domHooks.set(type, fn); },
            removeEventListener(type, fn) { if (domHooks.get(type) === fn) domHooks.delete(type); },
            getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
        window: { addEventListener() {}, removeEventListener() {} },
        jQuery() {}, $: () => ({ on() {}, off() {} }), toastr: { info() {}, warning() {} },
    });
    const { enable, disable } = await import('../index.js');
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    t.after(() => { setSaving(false); disable(); });
    enable();
    await pause(10);
    actions.onAuto(true);
    await ctx.eventSource.emit('start', 'normal');
    await ctx.eventSource.emit('received', 0, 'normal');
    const closeClick = () => domHooks.get('click')?.({ target: { closest: selector =>
        selector.includes('option_close_chat') ? {} : null } });
    // Model the original race: native close has been clicked, but its
    // asynchronous saving and clearChat operations haven't emitted CHAT_CHANGED.
    closeClick();
    await pause(100);
    assert.equal(requests, 0, 'auto rewrite must not start while native close is in progress');
    // Late receive events from the same turn must not recreate the queue.
    await ctx.eventSource.emit('received', 0, 'normal');
    await pause(30);
    assert.equal(requests, 0);
    assert.deepEqual(ctx.chat, [job.source]);
    assert.deepEqual(ctx.extensionPrompts, {});
    setSaving(true);
    const waiting = actions.onRewrite(actions.getView().reply);
    assert.equal(actions.getView().waiting, true);
    closeClick();
    setSaving(false);
    await waiting;
    assert.equal(actions.getView().waiting, false);
    assert.equal(requests, 0);
    assert.deepEqual(ctx.chat, [job.source]);

    // A rewrite may already have prepared metadata and be awaiting its save.
    let finishSave;
    const saved = new Promise(resolve => { finishSave = resolve; });
    ctx.saveChat = () => saved;
    await actions.onRewrite(actions.getView().reply);
    assert.equal(actions.getView().busy, true);
    closeClick();
    finishSave();
    await pause(30);
    assert.equal(requests, 0);
    assert.equal(actions.getView().busy, false);
    assert.deepEqual(job.source, job.original);
    assert.deepEqual(ctx.extensionPrompts, {});

    // A genuinely active request must remain stoppable through native controls.
    let finishRequest;
    const request = new Promise(resolve => { finishRequest = resolve; });
    let stops = 0;
    ctx.stopGeneration = () => { stops++; };
    ctx.swipe.to = async () => {
        requests++;
        await ctx.eventSource.emit('start', 'swipe', {});
        await request;
        job.source.swipe_id = job.source.swipes.length;
        job.source.mes = 'rewritten';
        job.source.swipes.push('rewritten');
        await ctx.eventSource.emit('received', 0, 'swipe');
    };
    await actions.onRewrite(actions.getView().reply);
    await pause(10);
    assert.equal(requests, 1);
    closeClick();
    assert.equal(stops, 0);
    assert.equal(actions.getView().busy, true);
    finishRequest();
    await pause(30);
    assert.equal(actions.getView().busy, false);
    assert.deepEqual(job.source.swipes, ['draft', 'other', 'rewritten']);
    assert.deepEqual(ctx.extensionPrompts, {});
    assert.equal(stops, 0);
});
