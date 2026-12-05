import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { openBackup } from '../server/accounts/backup.js';
import { decryptPassword, encryptPassword } from '../server/accounts/credentials.js';
import { backupFailureDetails, encryptedBackup } from '../server/accounts/worker.js';

test('backup refuses to scan if either recovery key is missing or invalid', async () => {
    const keys = { PRIVATE_BACKUP_KEY: randomBytes(32).toString('base64'), ACCOUNT_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
    const original = Object.fromEntries(Object.keys(keys).map(key => [key, process.env[key]]));
    try {
        for (const key of Object.keys(keys)) for (const invalid of [undefined, 'invalid']) {
            Object.assign(process.env, keys);
            if (invalid === undefined) delete process.env[key];
            else process.env[key] = invalid;
            let scanned = false;
            await assert.rejects(encryptedBackup({ collection() { scanned = true; throw new Error('unexpected firestore scan'); } }), error => {
                assert.equal(scanned, false, 'invalid recovery config must not consume Firestore quota');
                assert.deepEqual(backupFailureDetails(error), { stage: 'setup', category: 'configuration' });
                return true;
            });
        }
    } finally {
        for (const [key, value] of Object.entries(original)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});

test('classifies collection failures and never returns an envelope', async () => {
    const original = process.env;
    process.env = { ...original, PRIVATE_BACKUP_KEY: randomBytes(32).toString('base64'), ACCOUNT_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
    try {
        for (const [code, category] of [[8, 'quota'], ['unavailable', 'other']]) {
            const failure = Object.assign(new Error('never log this raw value'), { code, status: 503 });
            await assert.rejects(encryptedBackup({ collection() { throw failure; } }), error => {
                assert.equal(error, failure);
                assert.equal(error.status, 503);
                assert.deepEqual(backupFailureDetails(error), { stage: 'collect', category });
                return true;
            });
        }
        assert.equal(backupFailureDetails(new Error('unrelated')), undefined);
    } finally {
        process.env = original;
    }
});

test('successful backup remains decryptable and preserves its count', async () => {
    const original = process.env;
    const testKey = randomBytes(32).toString('base64');
    const accountKey = randomBytes(32).toString('base64');
    process.env = { ...original, PRIVATE_BACKUP_KEY: testKey, ACCOUNT_ENCRYPTION_KEY: accountKey };
    const doc = { ref: { path: 'Users/test-user' }, data: () => ({ marker: 'synthetic' }) };
    const credential = encryptPassword('synthetic-only', accountKey, 'test-user');
    const credentialDoc = { ref: { path: 'AccountCredentials/test-user' }, data: () => ({ credential }) };
    const buildQuery = docs => {
        const query = { orderBy: () => query, limit: () => query, get: async () => ({ docs, size: docs.length, empty: !docs.length }) };
        return query;
    };
    const db = {
        projectId: 'demo-backup-diagnostics',
        collection: name => ({ ...buildQuery(name === 'Users' ? [doc] : name === 'AccountCredentials' ? [credentialDoc] : []), doc: () => ({}) }),
        collectionGroup: () => buildQuery([]),
        runTransaction: callback => callback({ get: async () => ({ data: () => ({}) }), set() {} }),
    };
    try {
        const result = await encryptedBackup(db);
        const decoded = openBackup(result.envelope, testKey);
        assert.equal(result.count, 2);
        assert.equal(decoded.complete, true);
        assert.equal(decoded.accountEncryptionKey, accountKey);
        const protectedRecord = decoded.documents.find(item => item.path === credentialDoc.ref.path);
        assert.equal(decryptPassword(protectedRecord.data.credential, decoded.accountEncryptionKey, 'test-user'), 'synthetic-only');
        assert.throws(() => openBackup(result.envelope, randomBytes(32).toString('base64')));
        const altered = Buffer.from(result.envelope.ciphertext, 'base64');
        altered[0] ^= 1;
        assert.throws(() => openBackup({ ...result.envelope, ciphertext: altered.toString('base64') }, testKey));
        assert.equal(decoded.documents[0].path, 'Users/test-user');
        assert.equal(decoded.documents[0].data.marker, 'synthetic');
    } finally {
        process.env = original;
    }
});
