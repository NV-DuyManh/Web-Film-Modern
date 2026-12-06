import process from 'node:process';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

function accountApp(name) {
    let app = getApps().find(item => item.name === name);
    const emulator = process.env.MFILM_TEST_PROJECT?.startsWith('demo-') && process.env.NODE_ENV !== 'production' && !process.env.VERCEL;
    if (!app && emulator) {
        if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8089' || process.env.FIREBASE_AUTH_EMULATOR_HOST !== '127.0.0.1:9099') throw new Error('Local emulators required for account test mode');
        app = initializeApp({ projectId: process.env.MFILM_TEST_PROJECT }, name);
    }
    if (!app) {
        if (!process.env.FIREBASE_CLIENT_EMAIL || !process.env.FIREBASE_PRIVATE_KEY) {
            const error = new Error('Account service has not been configured');
            error.status = 503;
            throw error;
        }
        app = initializeApp({ credential: cert({
            projectId: process.env.FIREBASE_PROJECT_ID || 'manhfilm-105b3',
            clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
            privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
        }) }, name);
    }
    return app;
}

export function accountServices() {
    const app = accountApp('mfilm-private-accounts');
    return { db: getFirestore(app), auth: getAuth(app) };
}

let mailDb;
export function releaseMailDatabase() {
    if (mailDb) return mailDb;
    const db = getFirestore(accountApp('mfilm-release-mail'));
    // Keep the worker's RPCs within the function deadline. The default SDK
    // retries quota errors for minutes, including while claiming a delivery.
    const methods = Object.fromEntries(['BatchGetDocuments', 'RunQuery', 'BeginTransaction', 'Commit', 'Rollback'].map(method => [
        method, { timeout_millis: 2500, retry_codes_name: 'no_retry' },
    ]));
    db.settings({ clientConfig: { interfaces: { 'google.firestore.v1.Firestore': {
        methods, retry_codes: { no_retry: [] },
    } } } });
    return (mailDb = db);
}
