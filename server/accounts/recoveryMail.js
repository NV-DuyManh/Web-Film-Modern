import process from 'node:process';
import { emailjsConfigured, sendTemplate } from './emailjs.js';

export function recoveryMailConfigured(env = process.env) {
    return emailjsConfigured(env) && ['EMAILJS_RESET_TEMPLATE_ID', 'PASSWORD_RESET_SECRET']
        .every(key => typeof env[key] === 'string' && !!env[key].trim());
}

export function createRecoveryMailer(env = process.env, fetcher = fetch) {
    return async ({ email, code, expiresInMinutes, requestId }) => {
        if (!recoveryMailConfigured(env)) throw new Error('Recovery mail is not configured');
        await sendTemplate(env.EMAILJS_RESET_TEMPLATE_ID, {
            mfilm_reset: true, to_email: email, code, expires_minutes: expiresInMinutes,
            app_name: 'MFilm', request_id: requestId,
        }, env, fetcher);
    };
}
