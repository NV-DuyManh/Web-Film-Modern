import process from 'node:process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { FieldPath, Timestamp } from 'firebase-admin/firestore';
import { createQuotaCounter, nextQuotaReset, quotaDay } from '../../src/utils/backgroundQuota.js';
import { episodeInfo } from '../../src/utils/episodes.js';
import { resolveMovieImages } from '../../src/utils/movieImages.js';
import { emailjsConfigured, sendTemplate } from './emailjs.js';

const PAGE = 4;
const ROLLING_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const templates = { Movies: 'EMAILJS_NEW_MOVIE_TEMPLATE_ID', Episodes: 'EMAILJS_NEW_EPISODE_TEMPLATE_ID' };

async function databaseCall(operation, timeoutMs = 5000) {
    const deadlineError = () => Object.assign(new Error('Release mail database deadline exceeded'), { code: 'deadline-exceeded' });
    if (timeoutMs <= 0) throw deadlineError();
    let timer;
    try {
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(deadlineError()), timeoutMs);
        });
        return await Promise.race([Promise.resolve().then(operation), timeout]);
    } finally { clearTimeout(timer); }
}

function deferredDelivery(error, kind, now) {
    if (error.code === 'background-quota' || [8, '8', 'resource-exhausted', 'RESOURCE_EXHAUSTED'].includes(error.code)) {
        return { kind, state: 'budget', resumeAt: error.resumeAt ?? nextQuotaReset(now()) };
    }
    if ([4, 10, 13, 14, 'DEADLINE_EXCEEDED', 'ABORTED', 'INTERNAL', 'UNAVAILABLE', 'deadline-exceeded', 'aborted', 'internal', 'unavailable'].includes(error.code)) {
        return { kind, state: 'database-unavailable' };
    }
    return null;
}

export async function drainReleaseMail(options) {
    try { return await processReleasePage(options); }
    catch (error) {
        const deferred = deferredDelivery(error, options.kind, options.now ?? Date.now);
        if (!deferred) throw error;
        return deferred;
    }
}

function recipient(user, kind, movieId, releasedAt) {
    const email = typeof user?.email === 'string' ? user.email.trim().toLowerCase() : '';
    if (email.length > 254 || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)) return '';
    const eligible = kind === 'Movies'
        ? user.newMovieMail === true && user.newMovieMailSince > 0 && user.newMovieMailSince <= releasedAt
        : user.favoriteEpisodeMail !== false && Array.isArray(user.listFavorite) && user.listFavorite.includes(movieId);
    return eligible ? email : '';
}

// One bounded page per request. The source marker commits with the catalog write.
// Private cursors and per-address receipts survive worker restarts and document replays.
async function processReleasePage({ db, kind, env = process.env, fetcher = fetch, pause = sleep, now = Date.now }) {
    if (!Object.hasOwn(templates, kind)) throw Object.assign(new Error('Invalid release type'), { status: 400 });
    const start = Date.parse(env.RELEASE_MAIL_START_AT);
    const template = env[templates[kind]];
    const dailyLimit = Number(env.RELEASE_MAIL_DAILY_LIMIT);
    const rollingLimit = Number(env.RELEASE_MAIL_ROLLING_LIMIT);
    if (env.RELEASE_MAIL_ENABLED !== 'true' || !Number.isFinite(start) || !emailjsConfigured(env) || !template?.trim()
        || !Number.isSafeInteger(dailyLimit) || dailyLimit < 1 || !Number.isSafeInteger(rollingLimit) || rollingLimit < dailyLimit) {
        return { state: 'unconfigured', kind };
    }
    const root = db.collection('ReleaseMail').doc('private');
    const lock = root.collection('worker').doc('lease');
    const cursor = root.collection('streams').doc(kind);
    const quota = db.collection('Settings').doc('BackgroundQuota');
    const owner = randomUUID();
    const deadline = Date.now() + 42000;
    const readOrWrite = operation => databaseCall(operation, Math.min(5000, deadline - Date.now()));
    const runTransaction = callback => readOrWrite(() => db.runTransaction(callback, { maxAttempts: 1 }));
    const readNext = async () => {
        const previous = (await readOrWrite(() => cursor.get())).data();
        let query = db.collection(kind).where('releaseMailAt', '>=', Timestamp.fromMillis(start))
            .orderBy('releaseMailAt').orderBy(FieldPath.documentId());
        if (previous) query = query.startAfter(previous.at, previous.id);
        const [source] = (await readOrWrite(() => query.limit(1).get())).docs;
        return { previous, source };
    };
    const beforeLease = await readNext();
    if (!beforeLease.source) return { kind, state: 'idle' };
    const lease = await readOrWrite(() => lock.get());
    if (lease.data()?.until > now()) return { kind, state: 'busy' };
    try {
        const value = { owner, until: now() + 120000 };
        if (lease.exists) await readOrWrite(() => lock.update(value, { lastUpdateTime: lease.updateTime }));
        else await readOrWrite(() => lock.create(value));
    } catch (error) {
        if ([6, 9, 10, 'already-exists', 'failed-precondition', 'aborted'].includes(error.code)) return { kind, state: 'busy' };
        throw error;
    }
    try {
        await runTransaction(async tx => {
            const counter = createQuotaCounter((await tx.get(quota)).data() || {}, { now });
            // Include the lease operations, cursor, source, event and audience.
            counter.charge(13 + PAGE, 5);
            tx.set(quota, { ...counter.snapshot(), updatedAt: now() }, { merge: true });
        });
        const current = (await readOrWrite(() => cursor.get())).data();
        const sameCursor = current?.id === beforeLease.previous?.id
            && (current?.at?.isEqual(beforeLease.previous?.at) ?? !beforeLease.previous?.at);
        const { source } = sameCursor ? beforeLease : await readNext();
        if (!source) return { kind, state: 'idle' };
        const data = source.data();
        const at = data.releaseMailAt;
        const movieId = kind === 'Movies' ? source.id : data.movieID;
        const info = kind === 'Episodes' ? episodeInfo(data) : null;
        const movie = kind === 'Movies' ? data : typeof movieId === 'string' && movieId && !movieId.includes('/')
            ? (await readOrWrite(() => db.collection('Movies').doc(movieId).get())).data() : null;
        const advance = () => readOrWrite(() => cursor.set({ at, id: source.id }));
        if (!movie || movie.crawlImportState === 'pending' || (kind === 'Episodes' && (!info || data.syncMergedInto || data.releaseMailSource !== 'worker'))) {
            await advance();
            return { kind, state: 'skipped' };
        }
        const identity = kind === 'Movies' && movie.sourceSlug ? ['kkphim', movie.sourceSlug] : ['movie', movieId];
        const eventId = digest([kind, identity, info?.key || '']);
        const event = root.collection('events').doc(eventId);
        const progress = (await readOrWrite(() => event.get())).data() || {};
        if (progress.done) {
            await advance();
            return { kind, state: 'duplicate' };
        }

        let audience = kind === 'Movies' ? db.collection('Users').where('newMovieMail', '==', true)
            : db.collection('Users').where('listFavorite', 'array-contains', movieId);
        audience = audience.orderBy(FieldPath.documentId());
        if (progress.after) audience = audience.startAfter(progress.after);
        const page = await readOrWrite(() => audience.limit(PAGE + 1).get());
        const users = page.docs.slice(0, PAGE);
        if (users.length) {
            try {
                await runTransaction(async tx => {
                    const counter = createQuotaCounter((await tx.get(quota)).data() || {}, { now });
                    counter.charge(1 + 3 * users.length, 1 + 3 * users.length);
                    tx.set(quota, { ...counter.snapshot(), updatedAt: now() }, { merge: true });
                });
            } catch (error) {
                if (error.code === 'background-quota') return { kind, state: 'budget', resumeAt: error.resumeAt };
                throw error;
            }
        }
        const result = { kind, eventId, state: 'processed', sent: 0, skipped: 0, failed: 0, unknown: 0 };
        const releasedAt = at.toMillis();
        let after = progress.after || '';
        for (const user of users) {
            // Reserve time for the claim, the provider and its delivery receipt.
            if (deadline - Date.now() < 23000) {
                if (after !== (progress.after || '')) await readOrWrite(() => event.set({ done: false, after }));
                return { ...result, state: 'continue' };
            }
            const claim = await runTransaction(async tx => {
                const current = (await tx.get(user.ref)).data();
                const email = recipient(current, kind, movieId, releasedAt);
                if (!email) return null;
                const receipt = event.collection('deliveries').doc(digest([email]));
                const existing = await tx.get(receipt);
                if (existing.exists) return existing.get('state') === 'claimed' ? { uncertain: true } : null;
                const claimedAt = now();
                const day = quotaDay(claimedAt);
                const usage = root.collection('limits').doc('provider');
                const counter = (await tx.get(usage)).data();
                const attempts = counter?.day === day ? counter.attempts : 0;
                if (attempts >= dailyLimit) return { limited: true };
                const oldestDay = quotaDay(claimedAt - ROLLING_WINDOW_MS);
                const history = counter?.recentDays || (counter?.day ? { [counter.day]: counter.attempts } : {});
                const recentDays = Object.fromEntries(Object.entries(history).filter(([date]) => date >= oldestDay));
                if (Object.values(recentDays).reduce((sum, count) => sum + count, 0) >= rollingLimit) return { limited: true };
                recentDays[day] = attempts + 1;
                tx.set(usage, { day, attempts: attempts + 1, recentDays });
                tx.create(receipt, { state: 'claimed', at: claimedAt, userId: user.id, movieId, episode: info?.key || '' });
                return { receipt, email, name: current.name || email };
            });
            if (!claim) { result.skipped++; after = user.id; continue; }
            if (claim.limited) return { ...result, state: 'provider-limit' };
            if (claim.uncertain) { result.unknown++; after = user.id; continue; }
            let outcome = 'sent';
            try {
                await sendTemplate(template, {
                    mfilm_release: true, mfilm_new_movie: kind === 'Movies',
                    mail_title: kind === 'Movies' ? ' | Thông báo phim mới' : ' | Thông báo tập mới',
                    to: claim.email, to_email: claim.email, user_name: claim.name,
                    movie_name: movie.otherName || movie.name || 'MFILM',
                    episode_number: info?.label || '', movie_banner: resolveMovieImages(movie).bannerUrl,
                    watch_url: 'https://www.mfilm.online/phim/' + encodeURIComponent(movieId),
                    preferences_url: 'https://www.mfilm.online/account/account',
                    release_date: new Date(releasedAt).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }),
                }, env, fetcher);
            } catch (error) {
                // A definite rejection is safe to retry. Ambiguous acceptance is held for review.
                if ([401, 402, 403, 404, 429].includes(error.providerStatus)) {
                    await readOrWrite(() => claim.receipt.delete());
                    await pause(1100);
                    return { ...result, state: 'provider-rejected', status: error.providerStatus };
                }
                outcome = [400, 422].includes(error.providerStatus) ? 'failed' : 'unknown';
            }
            await readOrWrite(() => claim.receipt.update({ state: outcome, at: now() }));
            result[outcome]++;
            after = user.id;
            await pause(1100);
        }
        const done = page.size <= PAGE;
        await readOrWrite(() => event.set({ done, after }));
        if (done) await advance();
        return result;
    } finally {
        try {
            const current = await databaseCall(() => lock.get());
            if (current.data()?.owner === owner) await databaseCall(() => lock.delete({ lastUpdateTime: current.updateTime }));
        } catch (error) {
            // A transient unlock failure must not discard delivery results.
            // The lease expires on its own before the next scheduled run.
            console.warn('Release mail lease cleanup deferred', { kind, code: error.code || 'unknown' });
        }
    }
}
