import test from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { randomUUID } from 'node:crypto';
import admin from 'firebase-admin';
import { initializeApp, deleteApp } from 'firebase/app';
import { getFirestore, connectFirestoreEmulator, terminate } from 'firebase/firestore';
import { crawlOnCloud } from '../scripts/crawlKkphim.mjs';
import { runCloudSync } from '../scripts/cloudSync.mjs';
import accountHandler from '../api/accounts.js';
import { deliverReleaseMail } from '../scripts/deliverReleaseMail.mjs';
import { drainReleaseMail } from '../server/accounts/releaseMail.js';
import { BACKGROUND_READ_LIMIT, quotaDay } from '../src/utils/backgroundQuota.js';
import { createAccountService } from '../server/accounts/service.js';

const emulator = '127.0.0.1:18089';
const env = {
    RELEASE_MAIL_ENABLED: 'true', RELEASE_MAIL_START_AT: '2020-01-01T00:00:00Z',
    RELEASE_MAIL_DAILY_LIMIT: '100', EMAILJS_SERVICE_ID: 'service', EMAILJS_PUBLIC_KEY: 'public', EMAILJS_PRIVATE_KEY: 'private',
    EMAILJS_NEW_MOVIE_TEMPLATE_ID: 'movie', EMAILJS_NEW_EPISODE_TEMPLATE_ID: 'episode',
};

test('disabled or incomplete release mail does no database or provider work', async () => {
    for (const override of [{ RELEASE_MAIL_ENABLED: 'false' }, { EMAILJS_PRIVATE_KEY: '' }, { RELEASE_MAIL_START_AT: '' }, { EMAILJS_NEW_MOVIE_TEMPLATE_ID: '' }, { RELEASE_MAIL_DAILY_LIMIT: '' }]) {
        assert.equal((await drainReleaseMail({ kind: 'Movies', env: { ...env, ...override } })).state, 'unconfigured');
    }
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
    assert.ok(parallel.some(result => result.sent === 1));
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
    await db.doc('Episodes/four').set({ movieID: movieId, nameEpisode: '4', releaseMailAt: admin.firestore.FieldValue.serverTimestamp() });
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

});
