import test from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import admin from 'firebase-admin';
import { initializeApp, deleteApp } from 'firebase/app';
import { getFirestore, connectFirestoreEmulator, terminate } from 'firebase/firestore';
import { crawlOnCloud } from '../scripts/crawlKkphim.mjs';
import { runCloudSync } from '../scripts/cloudSync.mjs';
import accountHandler from '../api/accounts.js';
import { deliverReleaseMail } from '../scripts/deliverReleaseMail.mjs';
import { drainReleaseMail } from '../server/accounts/releaseMail.js';
import { BACKGROUND_READ_LIMIT, quotaDay } from '../src/utils/backgroundQuota.js';
import { createManualEpisode } from '../src/utils/manualEpisodeMail.js';
import { createAccountService } from '../server/accounts/service.js';

const emulator = '127.0.0.1:18089';
const env = {
    RELEASE_MAIL_ENABLED: 'true', RELEASE_MAIL_START_AT: '2020-01-01T00:00:00Z',
    RELEASE_MAIL_DAILY_LIMIT: '100', RELEASE_MAIL_ROLLING_LIMIT: '150', EMAILJS_SERVICE_ID: 'service', EMAILJS_PUBLIC_KEY: 'public', EMAILJS_PRIVATE_KEY: 'private',
    EMAILJS_NEW_MOVIE_TEMPLATE_ID: 'movie', EMAILJS_NEW_EPISODE_TEMPLATE_ID: 'episode',
};

test('disabled or incomplete release mail does no database or provider work', async () => {
    for (const override of [{ RELEASE_MAIL_ENABLED: 'false' }, { EMAILJS_PRIVATE_KEY: '' }, { RELEASE_MAIL_START_AT: '' }, { EMAILJS_NEW_MOVIE_TEMPLATE_ID: '' }, { RELEASE_MAIL_DAILY_LIMIT: '' }, { RELEASE_MAIL_ROLLING_LIMIT: '' }]) {
        assert.equal((await drainReleaseMail({ kind: 'Movies', env: { ...env, ...override } })).state, 'unconfigured');
    }
});

test('a Firestore quota or RPC failure defers mail before a recipient can be contacted', async () => {
    for (const [code, state] of [[8, 'budget'], [4, 'database-unavailable'], [14, 'database-unavailable']]) {
        const unavailable = { get: async () => { throw Object.assign(new Error('Fixture RPC failure'), { code }); } };
        const cursor = { collection: () => ({ doc: () => unavailable }) };
        const db = { collection: () => ({ doc: id => id === 'private' ? cursor : unavailable }) };
        const result = await drainReleaseMail({ db, kind: 'Movies', env, fetcher: () => assert.fail('provider contacted') });
        assert.equal(result.state, state);
        if (code === 8) assert.ok(result.resumeAt > Date.now());
    }
});

test('an HTTP gateway timeout is retried once and a deferred movie stream does not stop episodes', async () => {
    const actions = [];
    const pauses = [];
    await deliverReleaseMail({ token: 'fixture', log: () => {}, pause: async delay => pauses.push(delay), fetcher: async (_url, options) => {
        const { kind } = JSON.parse(options.body);
        actions.push(kind);
        if (actions.length === 1) return new Response(null, { status: 504 });
        return Response.json({ data: { state: kind === 'Movies' ? 'database-unavailable' : 'idle' } });
    } });
    assert.deepEqual(actions, ['Movies', 'Movies', 'Episodes']);
    assert.deepEqual(pauses, [5000]);
});

test('manual episode submit sends only after a successful save and isolates provider failure', async () => {
    const order = [];
    const values = { movieID: 'film', numberEpisode: 12 };
    const result = await createManualEpisode(values, {
        addDocument: async (collection, payload) => {
            assert.equal(collection, 'Episodes');
            assert.equal(payload, values);
            order.push('saved');
            return { id: 'manual', ...payload };
        },
        movie: { slug: 'film-name', name: 'Film' },
        users: [
            { email: 'fan@example.test', listFavorite: ['film'] },
            { email: 'FAN@example.test', listFavorite: ['film'] },
            { email: 'unrelated@example.test', listFavorite: ['another-film'] },
            { email: 'optout@example.test', listFavorite: ['film'], favoriteEpisodeMail: false },
            {},
        ],
        send: async params => {
            order.push(params.to_email);
            assert.equal(params.episode_number, 12);
            assert.equal(params.mail_title, ' | Thông báo tập mới');
            assert.equal(params.watch_url, 'https://mfilm.online/phim/film-name');
            throw new Error('provider unavailable');
        },
        onFailure: () => order.push('provider rejected'),
    });
    await setImmediate();
    assert.equal(result.id, 'manual');
    assert.deepEqual(order, ['saved', 'fan@example.test', 'provider rejected']);

    await assert.rejects(createManualEpisode(values, {
        addDocument: async () => { throw new Error('write failed'); },
        users: [{ email: 'fan@example.test', listFavorite: ['film'] }],
        send: () => assert.fail('mail sent after failed write'),
    }), /write failed/);
});

test('manual episode notifications space out requests across saves and preserve the episode label', { timeout: 8000 }, async () => {
    const requests = [];
    const saves = [];
    const failures = [];
    const { promise: delivered, resolve } = Promise.withResolvers();
    const options = {
        addDocument: async (_, values) => { saves.push(values.nameEpisode); return values; },
        users: [{ email: 'fan@example.test', listFavorite: ['film'] }],
        movie: { slug: 'film-name' },
        send: async params => {
            requests.push({ label: params.episode_number, at: performance.now() });
            if (requests.length === 1) throw new Error('provider rejected first email');
            resolve();
        },
        onFailure: error => failures.push(error.message),
    };

    await Promise.all([
        createManualEpisode({ movieID: 'film', nameEpisode: '39-40', numberEpisode: 39 }, options),
        createManualEpisode({ movieID: 'film', nameEpisode: '41', numberEpisode: 41 }, options),
    ]);
    assert.deepEqual(saves, ['39-40', '41']);
    assert.ok(requests.length < 2);

    await delivered;
    assert.deepEqual(requests.map(request => request.label), ['39-40', '41']);
    assert.ok(requests[1].at - requests[0].at >= 1000);
    assert.deepEqual(failures, ['provider rejected first email']);
});

test('accounts API rejects release mail without worker authentication', async t => {
    const prior = process.env.SECURE_ACCOUNTS_ENABLED;
    process.env.SECURE_ACCOUNTS_ENABLED = 'true';
    t.after(() => { if (prior === undefined) delete process.env.SECURE_ACCOUNTS_ENABLED; else process.env.SECURE_ACCOUNTS_ENABLED = prior; });
    await accountHandler({
        method: 'POST', headers: { 'content-type': 'application/json' }, body: { action: 'worker-release-mail', kind: 'Movies' },
    }, {
        setHeader() {},
        status(code) { assert.equal(code, 401); return this; },
        json(body) { assert.deepEqual(body, { error: 'Worker authentication required' }); },
    });
});

test('scheduled discovery, episode sync and mail worker against local Firestore', {
    skip: process.env.MFILM_RELEASE_MAIL_TEST !== '1', timeout: 120000,
}, async t => {
    assert.equal(process.env.FIRESTORE_EMULATOR_HOST, emulator);
    const projectId = 'demo-mail-' + randomUUID().slice(0, 8);
    const firebase = initializeApp({ projectId, apiKey: 'demo', appId: 'demo' }, projectId);
    const client = getFirestore(firebase);
    connectFirestoreEmulator(client, '127.0.0.1', 18089);
    const app = admin.initializeApp({ projectId });
    const db = app.firestore();
    t.after(async () => { await terminate(client); await deleteApp(firebase); await app.delete(); });
    const movieId = 'kkphim-mail-fixture';
    const episode = n => ({ name: String(n), link_embed: 'https://fixture.invalid/' + n });
    const source = { slug: 'mail-fixture', name: 'Mail fixture', type: 'series', status: 'ongoing', year: 2026 };
    const episodes = [episode(1)];
    t.mock.method(globalThis, 'fetch', async url => {
        const { origin, pathname, searchParams } = new URL(url);
        assert.equal(origin, 'https://phimapi.com');
        if (pathname.endsWith('/images')) return Response.json({});
        if (pathname.includes('/danh-sach/')) return Response.json({ data: { items: searchParams.get('page') === '1' ? [source] : [] } });
        assert.equal(pathname, '/phim/mail-fixture');
        return Response.json({ movie: source, episodes: [{ server_data: episodes }] });
    });
    const priorActions = process.env.GITHUB_ACTIONS;
    process.env.GITHUB_ACTIONS = 'true';
    t.after(() => { if (priorActions === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = priorActions; });
    await db.doc('Plans/free').set({ level: 0, price: 0 });
    const profiles = db.collection('Users');
    for (const [id, extra] of Object.entries({
        subscriber: {}, follower: { listFavorite: [movieId] }, unrelated: {}, optedOut: { listFavorite: [movieId], favoriteEpisodeMail: false },
    })) await profiles.doc(id).set({ email: id + '@example.test', ...extra });
    const accounts = createAccountService({ db, auth: {}, encryptionKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' });
    await accounts.save({ user: { id: 'subscriber' } }, { newMovieMail: true });
    const sent = [];
    let provider = async () => ({ ok: true });
    const drain = (kind, overrides = {}) => drainReleaseMail({ db, kind, env, pause: async () => {}, fetcher: async (url, options) => {
        assert.equal(url, 'https://api.emailjs.com/api/v1.0/email/send');
        const body = JSON.parse(options.body);
        assert.equal(body.template_params.mfilm_release, true);
        assert.equal(body.template_params.mfilm_new_movie, kind === 'Movies');
        assert.equal(body.template_params.to, body.template_params.to_email);
        assert.equal(body.template_params.mail_title, kind === 'Movies' ? ' | Thông báo phim mới' : ' | Thông báo tập mới');
        assert.equal(body.template_params.preferences_url, 'https://www.mfilm.online/account/account');
        sent.push([body.template_id, body.template_params.to_email, body.template_params.episode_number]);
        return provider();
    }, ...overrides });
    const publish = async catalog => assert.ok(catalog.Movies.some(movie => movie.id === movieId));
    await crawlOnCloud({ database: client, publish, daily: true });
    assert.equal((await db.doc('Movies/' + movieId).get()).get('crawlImportState'), 'complete');
    await crawlOnCloud({ database: client, publish, daily: true });
    await profiles.doc('late').set({ email: 'late@example.test', newMovieMail: true, newMovieMailSince: Date.now() + 10000 });
    const logs = [];
    await deliverReleaseMail({ token: 'fixture', log: (_, result) => logs.push(result), fetcher: async (_, options) => {
        assert.equal(options.headers['X-Mfilm-Worker'], 'fixture');
        const { kind, action } = JSON.parse(options.body);
        assert.equal(action, 'worker-release-mail');
        return Response.json({ data: await drain(kind) });
    } });
    assert.deepEqual(sent, [['movie', 'subscriber@example.test', '']]);
    assert.ok(logs.some(item => item.kind === 'Episodes' && item.state === 'idle'));
    episodes.push(episode(2));
    await runCloudSync(client, ['--dry-run', '--force']);
    assert.equal((await drain('Episodes')).state, 'idle');
    await runCloudSync(client, ['--force']);
    const parallel = await Promise.all([drain('Episodes'), drain('Episodes')]);
    assert.ok(parallel.some(result => result.sent === 1), JSON.stringify(parallel));
    assert.deepEqual(sent.at(-1), ['episode', 'follower@example.test', '2']);
    const ep = db.doc('Episodes/' + movieId + '_2');
    await db.doc('Episodes/legacy-id').set({ ...(await ep.get()).data(), releaseMailAt: admin.firestore.FieldValue.serverTimestamp() });
    assert.equal((await drain('Episodes')).state, 'duplicate');
    episodes[1].link_embed += '?repaired';
    source.status = 'completed';
    await runCloudSync(client, ['--force']);
    await runCloudSync(client, ['--force']);
    assert.equal((await ep.get()).get('url'), episodes[1].link_embed);
    assert.equal((await drain('Episodes')).state, 'idle');
    assert.equal(sent.length, 2);

    // Use the legacy API entry point on the same demo DB for another release.
    const { default: cron } = await import('../api/cron-sync.js');
    episodes.push(episode(3));
    await db.doc('Settings/AutoSync').set({ interval: 30, syncPages: 1 });
    let result;
    await cron({ method: 'GET' }, { status(code) { assert.equal(code, 200); return this; }, json(body) { result = body; } });
    assert.equal(result.stats.newEpisodes, 1);
    provider = async () => ({ ok: false, status: 429 });
    assert.equal((await drain('Episodes')).state, 'provider-rejected');
    provider = async () => { throw new Error('ambiguous network timeout'); };
    assert.equal((await drain('Episodes')).unknown, 1);
    assert.equal((await drain('Episodes')).state, 'idle');
    assert.equal((await db.collectionGroup('deliveries').where('state', '==', 'unknown').get()).size, 1);

    await accounts.save({ user: { id: 'subscriber' } }, { newMovieMail: false });
    await db.doc('Movies/next').set({ name: 'Next', releaseMailAt: admin.firestore.FieldValue.serverTimestamp() });
    assert.equal((await drain('Movies')).sent, 0);

    // The provider limit applies across pages and streams. The recipient cursor
    // can resume with a new allowance without delivering to the first page twice.
    for (let i = 0; i < 6; i++) await profiles.doc('page-' + i).set({
        email: i === 5 ? 'page-0@example.test' : 'page-' + i + '@example.test',
        listFavorite: [movieId],
    });
    await db.doc('Episodes/four').set({ movieID: movieId, nameEpisode: '4', releaseMailSource: 'worker', releaseMailAt: admin.firestore.FieldValue.serverTimestamp() });
    const budget = db.doc('Settings/BackgroundQuota');
    await budget.set({ day: quotaDay(), reads: BACKGROUND_READ_LIMIT, writes: 0 });
    assert.equal((await drain('Episodes')).state, 'budget');
    await budget.set({ day: quotaDay(), reads: 0, writes: 0 });
    const usage = db.doc('ReleaseMail/private/limits/provider');
    const attempts = (await usage.get()).get('attempts');
    provider = async () => ({ ok: true });
    const allowance = await drain('Episodes', { env: { ...env, RELEASE_MAIL_DAILY_LIMIT: String(attempts + 2) } });
    assert.equal(allowance.state, 'provider-limit');
    assert.equal(allowance.sent, 2);
    await profiles.doc('page-2').update({ favoriteEpisodeMail: false });
    assert.equal((await drain('Episodes')).sent, 1);
    assert.equal((await drain('Episodes')).sent, 2);
    assert.equal((await drain('Episodes')).state, 'idle');
    assert.deepEqual(sent.filter(item => item[2] === '4').map(item => item[1]), [
        'follower@example.test', 'page-0@example.test', 'page-1@example.test', 'page-3@example.test', 'page-4@example.test',
    ]);

    const currentUsage = (await usage.get()).data();
    const yesterday = quotaDay(Date.now() - 24 * 60 * 60 * 1000);
    const expiredDay = quotaDay(Date.now() - 40 * 24 * 60 * 60 * 1000);
    await usage.set({ day: yesterday, attempts: 150, recentDays: { [yesterday]: 150, [expiredDay]: 150 } });
    await db.doc('Movies/rolling-limit-fixture').set({ name: 'Rolling limit', releaseMailAt: admin.firestore.FieldValue.serverTimestamp() });
    await profiles.doc('late').update({ newMovieMail: false });
    await accounts.save({ user: { id: 'subscriber' } }, { newMovieMail: true });
    await profiles.doc('subscriber').set({ newMovieMailSince: 1 }, { merge: true });
    assert.equal((await drain('Movies')).state, 'provider-limit');
    await usage.set({ day: expiredDay, attempts: 150, recentDays: { [expiredDay]: 150 } });
    assert.equal((await drain('Movies')).sent, 1);
    assert.equal((await usage.get()).get('recentDays')[expiredDay], undefined);
    await usage.set(currentUsage);

    // The manual admin flow delivers while the worker is disabled. After
    // enabling it, a sync can repair the same episode without taking ownership.
    assert.equal((await drain('Episodes', { env: { ...env, RELEASE_MAIL_ENABLED: 'false' } })).state, 'unconfigured');
    const manual = [];
    const manualRef = db.doc('Episodes/manual-five');
    await createManualEpisode({ movieID: movieId, nameEpisode: '5', numberEpisode: 5, url: 'https://fixture.invalid/legacy' }, {
        addDocument: async (_, values) => { await manualRef.set(values); return values; },
        movie: source,
        users: [{ email: 'follower@example.test', listFavorite: [movieId] }],
        send: params => manual.push(params.to_email),
    });
    assert.deepEqual(manual, ['follower@example.test']);
    assert.equal((await manualRef.get()).get('releaseMailAt'), undefined);
    // An old timestamp alone also cannot make a browser-owned record eligible.
    await manualRef.update({ releaseMailAt: admin.firestore.FieldValue.serverTimestamp() });
    episodes.push(episode(5));
    await runCloudSync(client, ['--force']);
    assert.equal((await manualRef.get()).get('url'), episodes.at(-1).link_embed);
    assert.equal((await drain('Episodes')).state, 'skipped');
    assert.equal((await drain('Episodes')).state, 'idle');
    assert.equal(sent.filter(item => item[2] === '5').length, 0);


});


test('an empty movie audience makes no provider call; later releases reach only the opted-in address', {
    skip: process.env.MFILM_RELEASE_MAIL_TEST !== '1', timeout: 30000,
}, async t => {
    assert.equal(process.env.FIRESTORE_EMULATOR_HOST, emulator);
    const projectId = 'demo-audience-' + randomUUID().slice(0, 8);
    const app = admin.initializeApp({ projectId }, projectId);
    t.after(() => app.delete());
    const db = app.firestore();
    const sentTo = [];
    const now = Date.now();
    const release = admin.firestore.Timestamp.fromMillis;
    const drain = () => drainReleaseMail({ db, kind: 'Movies', env, now: () => now, pause: async () => {},
        fetcher: async (_url, options) => {
            sentTo.push(JSON.parse(options.body).template_params.to_email);
            return { ok: true };
        },
    });
    const movie = (id, at) => db.doc('Movies/' + id).set({ name: 'Synthetic fixture', releaseMailAt: release(at) });
    await db.doc('Users/bystander').set({ email: 'bystander@example.test', newMovieMail: false });
    await movie('first', now - 2000);
    const empty = await drain();
    assert.deepEqual([empty.state, empty.sent, empty.skipped, empty.failed, empty.unknown], ['processed', 0, 0, 0, 0]);
    assert.deepEqual(sentTo, []);
    await Promise.all([
        db.doc('Users/target').set({ email: ' Test-Recipient@Example.Test ', newMovieMail: true, newMovieMailSince: now - 1500 }),
        db.doc('Users/too-late').set({ email: 'late@example.test', newMovieMail: true, newMovieMailSince: now + 1 }),
        movie('second', now - 1000),
    ]);
    const result = await drain();
    assert.deepEqual([result.state, result.sent, result.skipped], ['processed', 1, 1]);
    assert.deepEqual(sentTo, ['test-recipient@example.test']);
    assert.equal((await drain()).state, 'idle');
    assert.equal(sentTo.length, 1);
});
