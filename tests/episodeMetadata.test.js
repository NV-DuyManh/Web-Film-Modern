import test from 'node:test';
import assert from 'node:assert/strict';
import { createEpisodeMetadataHandler } from '../api/episode-metadata.js';

function request(handler) {
    const result = { headers: {} };
    return handler({ method: 'GET', url: '/api/episode-metadata?movieId=film' }, {
        setHeader(name, value) { result.headers[name] = value; },
        status(code) { result.status = code; return this; },
        end(body) { result.body = body; return result; },
    });
}

test('a recently expired matching episode cache serves metadata during a database failure', async () => {
    const now = () => 100000000;
    const handler = createEpisodeMetadataHandler({ now,
        readMovie: async () => ({ episodeMetadataVersion: 7 }),
        readCache: async () => ({ version: '2::7', refreshAfter: now() - 10,
            items: [{ id: 'episode', movieID: 'film', numberEpisode: 1, hasFirstServer: true, url2: 'https://example.test/internal' }] }),
        readEpisodes: async () => { throw new Error('Firestore unavailable'); },
    });
    const result = await request(handler);
    assert.equal(result.status, 200);
    assert.match(result.headers['Cache-Control'], /s-maxage=30/);
    const [item] = JSON.parse(result.body).items;
    assert.equal(item.id, 'episode');
    assert.equal(item.hasFirstServer, true);
    assert.equal(item.hasSecondServer, true);
    assert.equal(item.url2, undefined);
});

test('metadata from a different episode version is not used after a read failure', async () => {
    const handler = createEpisodeMetadataHandler({ now: () => 1000,
        readMovie: async () => ({ episodeMetadataVersion: 7 }),
        readCache: async () => ({ version: '2::6', refreshAfter: 900, items: [{ id: 'old', numberEpisode: 1 }] }),
        readEpisodes: async () => { throw new Error('Firestore unavailable'); },
    });
    const result = await request(handler);
    assert.equal(result.status, 503);
    assert.equal(result.headers['Cache-Control'], 'no-store');
});
