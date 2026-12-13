export function openVaultDb() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open('tracker');
        request.onupgradeneeded = () => request.transaction.abort();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

export async function readExistingVault(includeSecret) {
    const db = await openVaultDb();
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(['meta', 'records'], 'readonly');
            const header = tx.objectStore('meta').get('header');
            const secret = includeSecret ? tx.objectStore('meta').get('secretKey') : null;
            const device = tx.objectStore('meta').get('deviceId');
            const rows = tx.objectStore('records').getAll();
            tx.onabort = () => reject(tx.error);
            tx.oncomplete = () => resolve([JSON.stringify(header.result?.value ?? null),
                secret?.result?.value ?? '', JSON.stringify(rows.result), device.result?.value ?? null]);
        });
    } finally {
        db.close();
    }
}

function sameBox(left, right) {
    return typeof left?.n === 'string' && typeof left?.c === 'string'
        && left.n === right?.n && left.c === right?.c;
}

function sameRow(current, expected) {
    if (!expected) return current === undefined;
    if (!current || current.id !== expected.id || current.updatedAt !== expected.updatedAt
        || !sameBox(current.box, expected.box)) return false;
    const left = current.vv ?? {};
    const right = expected.vv ?? {};
    return Object.keys(left).length === Object.keys(right).length
        && Object.keys(left).every(key => Object.hasOwn(right, key) && left[key] === right[key]);
}

export async function writeExistingNote(recoveryJson, expectedDevice, device, expectedRowJson, rowJson) {
    const recovery = JSON.parse(recoveryJson);
    const expected = JSON.parse(expectedRowJson);
    const next = JSON.parse(rowJson);
    const db = await openVaultDb();
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(['meta', 'records'], 'readwrite');
            const meta = tx.objectStore('meta');
            const records = tx.objectStore('records');
            const header = meta.get('header');
            const identity = meta.get('deviceId');
            const row = records.get(next.id);
            let outcome = 'conflict';
            let outstanding = 3;

            tx.onabort = () => reject(tx.error);
            tx.oncomplete = () => resolve(outcome);
            const check = () => {
                if (--outstanding !== 0) return;
                if (!sameBox(header.result?.value?.recovery, recovery)) {
                    outcome = 'vault-changed';
                    return;
                }
                if ((identity.result?.value ?? undefined) !== expectedDevice || !sameRow(row.result, expected)) return;
                if (expectedDevice === undefined) meta.add({ key: 'deviceId', value: device });
                records.put({ ...row.result, ...next });
                outcome = 'saved';
            };
            header.onsuccess = identity.onsuccess = row.onsuccess = check;
        });
    } finally {
        db.close();
    }
}

function decodeBase64(value) {
    return Uint8Array.from(atob(value), letter => letter.charCodeAt(0));
}

function toBase64Url(value) {
    return value.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function decodeBase64Url(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
        throw new Error('Invalid passkey response encoding');
    }
    const bytes = decodeBase64(value.replaceAll('-', '+').replaceAll('_', '/'));
    const canonical = btoa(String.fromCharCode(...bytes));
    if (toBase64Url(canonical) !== value) {
        bytes.fill(0);
        throw new Error('Invalid passkey response encoding');
    }
    return [canonical, bytes];
}

async function readAndroidPasskeyRpId() {
    const db = await openVaultDb();
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction('meta', 'readonly');
            const request = tx.objectStore('meta').get('rpId');
            tx.onabort = () => reject(tx.error);
            tx.oncomplete = () => resolve(request.result?.value);
        });
    } finally {
        db.close();
    }
}

async function requestAndroidVaultPasskey(passkeys, native) {
    if (globalThis.location?.origin !== 'https://localhost' || typeof native.nativePromise !== 'function') {
        throw new Error('The Android passkey bridge requires the local Ember app');
    }
    const rpId = await readAndroidPasskeyRpId() ||
        document.querySelector('meta[name="ember-android-passkey-rp"]')?.content;
    if (typeof rpId !== 'string' || rpId.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(rpId)) {
        throw new Error('No configured Android passkey domain');
    }
    if (!passkeys.length) throw new Error('No enrolled Ember passkeys');

    const identifiers = new Set(passkeys.map(({ credId }) => toBase64Url(credId)));
    const challenge = toBase64Url(btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))));
    const request = {
        rpId, challenge, userVerification: 'required', timeout: 120000,
        allowCredentials: [...identifiers].map(id => ({ type: 'public-key', id })),
        extensions: { prf: { evalByCredential: Object.fromEntries(passkeys.map(({ credId, prfSalt }) => [
            toBase64Url(credId), { first: toBase64Url(prfSalt) },
        ])) } },
    };
    const { responseJson } = await native.nativePromise('Passkey', 'get', { requestJson: JSON.stringify(request) });
    const response = JSON.parse(responseJson);
    const rawId = response.rawId ?? response.id;
    if (!identifiers.has(rawId)) throw new Error('The credential does not belong to this Ember vault');

    const [, clientData] = decodeBase64Url(response.response?.clientDataJSON);
    const signed = JSON.parse(new TextDecoder().decode(clientData));
    if (signed.type !== 'webauthn.get' || signed.challenge !== challenge) {
        throw new Error('The passkey response does not match this request');
    }
    const [id] = decodeBase64Url(rawId);
    const [, prf] = decodeBase64Url(response.clientExtensionResults?.prf?.results?.first);
    if (prf.length !== 32) {
        prf.fill(0);
        throw new Error('No passkey PRF result');
    }
    return [id, prf];
}

export async function requestVaultPasskey(passkeysJson) {
    const passkeys = JSON.parse(passkeysJson);
    const native = globalThis.Capacitor;
    if (native?.getPlatform?.() === 'android') return requestAndroidVaultPasskey(passkeys, native);
    const salts = Object.fromEntries(passkeys.map(({ credId, prfSalt }) => [
        toBase64Url(credId),
        { first: decodeBase64(prfSalt) },
    ]));
    const credential = await navigator.credentials.get({
        publicKey: {
            challenge: crypto.getRandomValues(new Uint8Array(32)),
            userVerification: 'required',
            timeout: 120000,
            allowCredentials: passkeys.map(({ credId }) => ({ type: 'public-key', id: decodeBase64(credId) })),
            extensions: { prf: { evalByCredential: salts } },
        },
    });
    const prf = credential?.getClientExtensionResults().prf?.results?.first;
    if (prf?.byteLength !== 32) throw new Error('No passkey PRF result');
    const id = btoa(String.fromCharCode(...new Uint8Array(credential.rawId)));
    return [id, new Uint8Array(prf)];
}

export function startVaultAutoLock(lock) {
    const activityEvents = ['pointerdown', 'keydown', 'touchstart'];
    let timer;
    let lastActivity;
    const reset = () => {
        clearTimeout(timer);
        lastActivity = Date.now();
        timer = setTimeout(lock, 60000);
    };
    const check = () => { if (Date.now() - lastActivity >= 60000) lock(); };
    for (const type of activityEvents) window.addEventListener(type, reset, { passive: true });
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pageshow', check);
    reset();
    return () => {
        clearTimeout(timer);
        for (const type of activityEvents) window.removeEventListener(type, reset);
        document.removeEventListener('visibilitychange', check);
        window.removeEventListener('pageshow', check);
    };
}
