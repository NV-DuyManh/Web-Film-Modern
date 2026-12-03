import process from 'node:process';
import { fileURLToPath } from 'node:url';

// Each call processes at most four addresses. Limit the work charged to one
// scheduled sync and leave larger audiences at their durable page cursor.
export async function deliverReleaseMail({ token, fetcher = fetch, log = console.log }) {
    if (!token) throw new Error('Missing cloud worker token');
    for (const kind of ['Movies', 'Episodes']) {
        for (let i = 0; i < 4; i++) {
            const response = await fetcher('https://www.mfilm.online/api/accounts', {
                method: 'POST', redirect: 'error', signal: AbortSignal.timeout(85000),
                headers: { 'Content-Type': 'application/json', 'X-Mfilm-Worker': token },
                body: JSON.stringify({ action: 'worker-release-mail', kind }),
            });
            if (!response.ok) throw new Error(`Release mail worker returned HTTP ${response.status}`);
            const { data } = await response.json();
            log('Release mail', data);
            if (['idle', 'budget', 'busy', 'unconfigured', 'provider-rejected', 'provider-limit'].includes(data.state)) break;
        }
    }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    await deliverReleaseMail({ token: process.env.CLOUD_WORKER_TOKEN });
}
