import process from 'node:process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { FieldPath, Timestamp } from 'firebase-admin/firestore';
import { createQuotaCounter, quotaDay } from '../../src/utils/backgroundQuota.js';
import { episodeInfo } from '../../src/utils/episodes.js';
import { resolveMovieImages } from '../../src/utils/movieImages.js';
import { emailjsConfigured, sendTemplate } from './emailjs.js';

const PAGE = 4;
const ROLLING_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const templates = { Movies: 'EMAILJS_NEW_MOVIE_TEMPLATE_ID', Episodes: 'EMAILJS_NEW_EPISODE_TEMPLATE_ID' };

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
export async function drainReleaseMail({ db, kind, env = process.env, fetcher = fetch, pause = sleep, now = Date.now }) {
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
    try {
        const acquired = await db.runTransaction(async tx => {
            if ((await tx.get(lock)).data()?.until > now()) return false;
            const counter = createQuotaCounter((await tx.get(quota)).data() || {}, { now });
            // Includes both lease transactions, cursor, source, event, parent and query.
            counter.charge(10 + PAGE, 5);
            tx.set(quota, { ...counter.snapshot(), updatedAt: now() }, { merge: true });
            tx.set(lock, { owner, until: now() + 120000 });
            return true;
        });
        if (!acquired) return { kind, state: 'busy' };
    } catch (error) {
        if (error.code === 'background-quota') return { kind, state: 'budget', resumeAt: error.resumeAt };
        throw error;
    }
    try {
        const previous = (await cursor.get()).data();
        let query = db.collection(kind).where('releaseMailAt', '>=', Timestamp.fromMillis(start))
            .orderBy('releaseMailAt').orderBy(FieldPath.documentId());
        if (previous) query = query.startAfter(previous.at, previous.id);
        const [source] = (await query.limit(1).get()).docs;
        if (!source) return { kind, state: 'idle' };
        const data = source.data();
        const at = data.releaseMailAt;
        const movieId = kind === 'Movies' ? source.id : data.movieID;
        const info = kind === 'Episodes' ? episodeInfo(data) : null;
        const movie = kind === 'Movies' ? data : typeof movieId === 'string' && movieId && !movieId.includes('/')
            ? (await db.collection('Movies').doc(movieId).get()).data() : null;
        const advance = () => cursor.set({ at, id: source.id });
        if (!movie || movie.crawlImportState === 'pending' || (kind === 'Episodes' && (!info || data.syncMergedInto || data.releaseMailSource !== 'worker'))) {
            await advance();
            return { kind, state: 'skipped' };
        }
        const identity = kind === 'Movies' && movie.sourceSlug ? ['kkphim', movie.sourceSlug] : ['movie', movieId];
        const eventId = digest([kind, identity, info?.key || '']);
        const event = root.collection('events').doc(eventId);
        const progress = (await event.get()).data() || {};
        if (progress.done) {
            await advance();
            return { kind, state: 'duplicate' };
        }

        let audience = kind === 'Movies' ? db.collection('Users').where('newMovieMail', '==', true)
            : db.collection('Users').where('listFavorite', 'array-contains', movieId);
        audience = audience.orderBy(FieldPath.documentId());
        if (progress.after) audience = audience.startAfter(progress.after);
        const page = await audience.limit(PAGE + 1).get();
        const users = page.docs.slice(0, PAGE);
        if (users.length) {
            try {
                await db.runTransaction(async tx => {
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
        for (const user of users) {
            const claim = await db.runTransaction(async tx => {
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
            if (!claim) { result.skipped++; continue; }
            if (claim.limited) return { ...result, state: 'provider-limit' };
            if (claim.uncertain) { result.unknown++; continue; }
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
                    await claim.receipt.delete();
                    await pause(1100);
                    return { ...result, state: 'provider-rejected', status: error.providerStatus };
                }
                outcome = [400, 422].includes(error.providerStatus) ? 'failed' : 'unknown';
            }
            await claim.receipt.update({ state: outcome, at: now() });
            result[outcome]++;
            await pause(1100);
        }
        const done = page.size <= PAGE;
        await event.set({ done, after: users.at(-1)?.id || progress.after || '' });
        if (done) await advance();
        return result;
    } finally {
        await db.runTransaction(async tx => {
            if ((await tx.get(lock)).data()?.owner === owner) tx.delete(lock);
        });
    }
}
