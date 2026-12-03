import process from 'node:process';

export function emailjsConfigured(env) {
    return ['EMAILJS_SERVICE_ID', 'EMAILJS_PUBLIC_KEY', 'EMAILJS_PRIVATE_KEY']
        .every(key => typeof env[key] === 'string' && !!env[key].trim());
}

export async function sendTemplate(template, params, env = process.env, fetcher = fetch) {
    const response = await fetcher('https://api.emailjs.com/api/v1.0/email/send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(12_000),
        body: JSON.stringify({
            service_id: env.EMAILJS_SERVICE_ID, template_id: template, user_id: env.EMAILJS_PUBLIC_KEY,
            accessToken: env.EMAILJS_PRIVATE_KEY, template_params: params,
        }),
    });
    if (!response.ok) throw Object.assign(new Error('Mail provider rejected request'), { code: `emailjs-http-${response.status}`, providerStatus: response.status });
}
