import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { openBackup } from '../server/accounts/backup.js';
import { backupFailureDetails, encryptedBackup } from '../server/accounts/worker.js';

test('classifies collection errors without exposing raw errors or changing them', async () => {
    for (const [code, category] of [[8, 'quota'], ['unavailable', 'other']]) {
        const original = Object.assign(new Error('never log this raw value'), { code, status: 503 });
        const db = { collection() { throw original; } };
        await assert.rejects(encryptedBackup(db), error => {
            assert.equal(error, original);
            assert.equal(error.status, 503);
            assert.deepEqual(backupFailureDetails(error), { stage: 'collect', category });
            return true;
        });
    }
});

test('distinguishes missing encryption configuration and does not return an envelope', async () => {
    const originalKey = process.env.PRIVATE_BACKUP_KEY;
    delete process.env.PRIVATE_BACKUP_KEY;
    const query = { orderBy: () => query, limit: () => query, get: async () => ({ docs: [], size: 0 }) };
    const db = {
        collection: () => ({ ...query, doc: () => ({}) }),
        collectionGroup: () => query,
        runTransaction: callback => callback({ get: async () => ({ data: () => ({}) }), set() {} }),
    };
    try {
        await assert.rejects(encryptedBackup(db), error => {
            assert.deepEqual(backupFailureDetails(error), { stage: 'seal', category: 'configuration' });
            return true;
        });
        assert.equal(backupFailureDetails(new Error('unrelated')), undefined);
    } finally {
        if (originalKey !== undefined) process.env.PRIVATE_BACKUP_KEY = originalKey;
    }
});


test('successful backup remains decryptable and preserves its count', async () => {
    const originalKey = process.env.PRIVATE_BACKUP_KEY;
    const testKey = randomBytes(32).toString('base64');
    process.env.PRIVATE_BACKUP_KEY = testKey;
    const doc = { ref: { path: 'Users/test-user' }, data: () => ({ marker: 'synthetic' }) };
    const buildQuery = docs => {
        const query = { orderBy: () => query, limit: () => query, get: async () => ({ docs, size: docs.length, empty: !docs.length }) };
        return query;
    };
    const db = {
        projectId: 'demo-backup-diagnostics',
        collection: name => ({ ...buildQuery(name === 'Users' ? [doc] : []), doc: () => ({}) }),
        collectionGroup: () => buildQuery([]),
        runTransaction: callback => callback({ get: async () => ({ data: () => ({}) }), set() {} }),
    };
    try {
        const result = await encryptedBackup(db);
        const decoded = openBackup(result.envelope, testKey);
        assert.equal(result.count, 1);
        assert.equal(decoded.complete, true);
        assert.equal(decoded.documents[0].path, 'Users/test-user');
        assert.equal(decoded.documents[0].data.marker, 'synthetic');
    } finally {
        if (originalKey === undefined) delete process.env.PRIVATE_BACKUP_KEY;
        else process.env.PRIVATE_BACKUP_KEY = originalKey;
    }
});
