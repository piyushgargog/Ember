export async function readExistingVault() {
    const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('tracker');
        request.onupgradeneeded = () => request.transaction.abort();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(['meta', 'records'], 'readonly');
            const header = tx.objectStore('meta').get('header');
            const secret = tx.objectStore('meta').get('secretKey');
            const rows = tx.objectStore('records').getAll();
            tx.onabort = () => reject(tx.error);
            tx.oncomplete = () => resolve([JSON.stringify(header.result?.value ?? null),
                secret.result?.value ?? '', JSON.stringify(rows.result)]);
        });
    } finally {
        db.close();
    }
}

function decodeBase64(value) {
    return Uint8Array.from(atob(value), letter => letter.charCodeAt(0));
}

export async function requestVaultPasskey(passkeysJson) {
    const passkeys = JSON.parse(passkeysJson);
    const salts = Object.fromEntries(passkeys.map(({ credId, prfSalt }) => [
        credId.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''),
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
