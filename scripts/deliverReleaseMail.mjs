import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const DEFERRED = new Set(['idle', 'budget', 'busy', 'database-unavailable', 'unconfigured', 'provider-rejected', 'provider-limit']);
const RETRYABLE_HTTP = new Set([502, 503, 504]);

async function requestPage(token, kind, fetcher) {
    const response = await fetcher('https://www.mfilm.online/api/accounts', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(55000),
        headers: { 'Content-Type': 'application/json', 'X-Mfilm-Worker': token },
        body: JSON.stringify({ action: 'worker-release-mail', kind }),
    });
    if (!response.ok) throw Object.assign(new Error(`Release mail worker returned HTTP ${response.status}`), { status: response.status });
    const { data } = await response.json();
    if (typeof data?.state !== 'string') throw new Error('Release mail worker returned an invalid state');
    return data;
}

// Each call processes at most four addresses. Limit the work charged to one
// scheduled sync and leave larger audiences at their durable page cursor.
export async function deliverReleaseMail({ token, fetcher = fetch, log = console.log, pause = sleep }) {
    if (!token) throw new Error('Missing cloud worker token');
    for (const kind of ['Movies', 'Episodes']) {
        for (let i = 0; i < 4; i++) {
            let data;
            try { data = await requestPage(token, kind, fetcher); }
            catch (error) {
                if (!RETRYABLE_HTTP.has(error.status) && error.name !== 'TimeoutError' && error.message !== 'fetch failed') throw error;
                log('Release mail request interrupted; retrying with the same stored cursor', { kind, status: error.status || 'timeout-or-network' });
                await pause(5000);
                data = await requestPage(token, kind, fetcher);
            }
            log('Release mail', data);
            if (data.state === 'unconfigured') throw new Error(`Release mail worker is not configured for ${kind}`);
            if (DEFERRED.has(data.state)) break;
        }
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    await deliverReleaseMail({ token: process.env.CLOUD_WORKER_TOKEN });
}
