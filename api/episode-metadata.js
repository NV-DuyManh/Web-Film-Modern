import process from 'node:process';
import { accountServices } from '../server/accounts/firebase.js';
import { initializeApp, getApps } from 'firebase/app';
import { getFirestore, doc, collection, query, where, onSnapshot } from 'firebase/firestore';
import { normalizeEpisodes } from '../src/utils/episodes.js';

export const config = { maxDuration: 20 };

let database;
const db = () => database ||= getFirestore(getApps().find(app => app.name === 'episode-metadata') || initializeApp({ projectId: 'manhfilm-105b3', apiKey: 'AIzaSyB2Ond6N_MfRlTIWj8nWD5VZm5BQQGh5xk' }, 'episode-metadata'));
const stamp = movie => `2:${movie.sourceEpisodesFingerprint || ''}:${movie.episodeMetadataVersion || 0}`;

// Read the initial server snapshot and close the listener. This is the same
// Firestore read path used by the player for the selected episode.
export async function readEpisodeSnapshot(subscribe, timeoutMs = 5000) {
    let unsubscribe, timer;
    try {
        return await new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error('Episode snapshot timed out')), timeoutMs);
            unsubscribe = subscribe(snapshot => {
                if (!snapshot.metadata?.fromCache) resolve(snapshot);
            }, reject);
        });
    } finally {
        clearTimeout(timer);
        unsubscribe?.();
    }
}

function readDocument(collectionName, id) {
    return readEpisodeSnapshot((next, error) => collectionName === 'Settings' && process.env.SECURE_ACCOUNTS_ENABLED === 'true'
        ? accountServices().db.collection(collectionName).doc(id).onSnapshot(next, error)
        : onSnapshot(doc(db(), collectionName, id), { includeMetadataChanges: true }, next, error));
}

function readEpisodeCollection(id) {
    return readEpisodeSnapshot((next, error) => onSnapshot(
        query(collection(db(), 'Episodes'), where('movieID', '==', id)),
        { includeMetadataChanges: true }, next, error,
    ));
}
export const publicEpisodeMetadata = episodes => normalizeEpisodes(episodes).map(episode => ({
    id: episode.id, movieID: episode.movieID, numberEpisode: episode.numberEpisode, nameEpisode: String(episode.nameEpisode || episode.numberEpisode),
    legacyEpisodeNumbers: episode.legacyEpisodeNumbers || [], hasFirstServer: Boolean(episode.url || episode.urlM3u8), hasSecondServer: Boolean(episode.url2),
}));

export function createEpisodeMetadataHandler({
    readMovie = async id => (await readDocument('Movies', id)).data(),
    readCache = async id => (await readDocument('Settings', `EpisodeMetadata_${id}`)).data(),
    readEpisodes = async id => (await readEpisodeCollection(id)).docs.map(item => ({ ...item.data(), id: item.id })),
    now = Date.now,
} = {}) {
    const memory = new Map(), pending = new Map();
    return async (req, res) => {
        if (!['GET', 'HEAD'].includes(req.method)) return res.status(405).end();
        const id = new URL(req.url, 'https://www.mfilm.online').searchParams.get('movieId') || '';
        if (!/^[a-zA-Z0-9_-]{1,350}$/.test(id)) return res.status(400).end('Invalid movie.');
        try {
            let cached = memory.get(id);
            if (!cached || cached.expiresAt <= now()) {
                let loading = pending.get(id);
                if (!loading) {
                    loading = (async () => {
                        const [movie, previous] = await Promise.all([readMovie(id), readCache(id).catch(() => null)]);
                        if (!movie) return { items: [], missing: true };
                        if (previous?.version === stamp(movie) && previous.refreshAfter > now() && Array.isArray(previous.items)) return { items: previous.items };
                        const items = publicEpisodeMetadata(await readEpisodes(id));
                        // GET must never wait for a Firestore write. The SDK can
                        // retry quota-exhausted writes beyond the request timeout.
                        // Shared memory/CDN caches below already cache this list.
                        return { items };
                    })().finally(() => pending.delete(id));
                    pending.set(id, loading);
                }
                const value = await loading;
                cached = { ...value, expiresAt: now() + 300000 }; memory.set(id, cached);
                if (memory.size > 200) memory.delete(memory.keys().next().value);
            }
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=3600');
            res.setHeader('X-Robots-Tag', 'noindex');
            return res.status(cached.missing ? 404 : 200).end(req.method === 'HEAD' ? '' : JSON.stringify({ items: cached.items }));
        } catch (error) {
            console.warn('Episode metadata unavailable:', error.code || error.message);
            const cached = memory.get(id);
            if (cached && !cached.missing) {
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300');
                return res.status(200).end(req.method === 'HEAD' ? '' : JSON.stringify({ items: cached.items }));
            }
            res.setHeader('Cache-Control', 'no-store');
            return res.status(503).end('Episode list temporarily unavailable');
        }
    };
}
export default createEpisodeMetadataHandler();
