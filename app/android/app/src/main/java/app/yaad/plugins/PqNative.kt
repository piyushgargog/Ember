package app.yaad.plugins

/*
 * Post-quantum hybrid signatures (ML-DSA-65 + Ed25519) from Ember's own Rust crypto (rust/android → libember_pq.so),
 * the same code the app and the server use. If the library is missing, everything returns null and the caller keeps
 * using the device's old token, so background sync never breaks because of this.
 */
internal object PqNative {
    private val loaded: Boolean = try { System.loadLibrary("ember_pq"); true } catch (_: Throwable) { false }

    @JvmStatic private external fun sign(seed: ByteArray, purpose: String, message: ByteArray): ByteArray?
    @JvmStatic private external fun publicKey(seed: ByteArray): ByteArray?

    fun signOrNull(seed: ByteArray, purpose: String, message: ByteArray): ByteArray? =
        if (!loaded) null else try { sign(seed, purpose, message) } catch (_: Throwable) { null }

    fun publicKeyOrNull(seed: ByteArray): ByteArray? =
        if (!loaded) null else try { publicKey(seed) } catch (_: Throwable) { null }
}
