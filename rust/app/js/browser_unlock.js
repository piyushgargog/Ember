import { openVaultDb } from './existing_vault.js';

const enrollmentKey = 'browserUnlock';
const context = new TextEncoder().encode('ember/browser-unlock/v1');
const maxAttempts = 5;

function matches(header, enrollment, salt, recovery) {
    return header?.salt === salt && header?.recovery?.c === recovery
        && enrollment?.vaultSalt === salt && enrollment?.recoveryBox === recovery;
}

function readEnrollment(db) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction('meta', 'readonly');
        const meta = tx.objectStore('meta');
        const header = meta.get('header');
        const stored = meta.get(enrollmentKey);
        tx.onabort = () => reject(tx.error);
        tx.oncomplete = () => resolve([header.result?.value, stored.result?.value]);
    });
}

export async function browserDeviceUnlockAvailable() {
    if (globalThis.Capacitor?.getPlatform?.() === 'android') return false;
    const db = await openVaultDb();
    try {
        const [header, enrollment] = await readEnrollment(db);
        return typeof header?.salt === 'string' && typeof header?.recovery?.c === 'string'
            && matches(header, enrollment, header.salt, header.recovery.c);
    } finally {
        db.close();
    }
}

function sameBytes(left, right) {
    const a = new Uint8Array(left);
    const b = new Uint8Array(right);
    return a.length === b.length && a.every((value, index) => value === b[index]);
}

// Both clients share the same lock name, metadata envelope and retry counter.
function finishAttempt(db, salt, recovery, enrollment, verified) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction('meta', 'readwrite');
        const meta = tx.objectStore('meta');
        const header = meta.get('header');
        const stored = meta.get(enrollmentKey);
        let result = -1;
        let remaining = 2;

        tx.onabort = () => reject(tx.error);
        tx.oncomplete = () => resolve(result);
        const check = () => {
            if (--remaining !== 0) return;
            const current = stored.result?.value;
            if (!matches(header.result?.value, current, salt, recovery)
                || !sameBytes(current.iv, enrollment.iv) || !sameBytes(current.body, enrollment.body)) return;
            const count = current.attempts;
            if (!Number.isInteger(count) || count < 0 || count >= maxAttempts) {
                meta.delete(enrollmentKey);
                result = -2;
            } else if (verified) {
                if (count) meta.put({ key: enrollmentKey, value: { ...current, attempts: 0 } });
                meta.put({ key: 'lastFullUnlock', value: Date.now() });
                result = 0;
            } else if (count + 1 >= maxAttempts) {
                meta.delete(enrollmentKey);
                result = -2;
            } else {
                meta.put({ key: enrollmentKey, value: { ...current, attempts: count + 1 } });
                result = maxAttempts - count - 1;
            }
        };
        header.onsuccess = stored.onsuccess = check;
    });
}

export function attemptBrowserDeviceUnlock(salt, recovery, verify) {
    const run = async () => {
        const db = await openVaultDb();
        try {
            const [header, enrollment] = await readEnrollment(db);
            if (!matches(header, enrollment, salt, recovery)) return -1;
            let clear;
            try {
                clear = new Uint8Array(await crypto.subtle.decrypt({
                    name: 'AES-GCM', iv: enrollment.iv, additionalData: context,
                }, enrollment.deviceKey, enrollment.body));
            } catch {
                return await finishAttempt(db, salt, recovery, enrollment, false);
            }
            let verified;
            try {
                verified = verify(clear);
            } finally {
                clear.fill(0);
            }
            return await finishAttempt(db, salt, recovery, enrollment, verified);
        } finally {
            db.close();
        }
    };
    return navigator.locks ? navigator.locks.request('ember-browser-unlock', run) : run();
}
