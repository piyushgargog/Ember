//! JNI bridge: `app.yaad.plugins.PqNative.sign(seed, purpose, message)` → hybrid ML-DSA-65 + Ed25519 signature,
//! and `publicKey(seed)`. The seed is wiped after use. Returns null on any error (the caller then falls back).
use jni::JNIEnv;
use jni::objects::{JByteArray, JClass, JString};
use jni::sys::jbyteArray;
use zeroize::Zeroizing;

fn seed_of(env: &mut JNIEnv, seed: &JByteArray) -> Option<Zeroizing<[u8; 32]>> {
    let bytes = Zeroizing::new(env.convert_byte_array(seed).ok()?);
    Some(Zeroizing::new(bytes.as_slice().try_into().ok()?))
}

fn out(env: &mut JNIEnv, bytes: Option<Vec<u8>>) -> jbyteArray {
    bytes
        .and_then(|b| env.byte_array_from_slice(&b).ok())
        .map(|a| a.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_yaad_plugins_PqNative_sign<'l>(
    mut env: JNIEnv<'l>,
    _class: JClass<'l>,
    seed: JByteArray<'l>,
    purpose: JString<'l>,
    message: JByteArray<'l>,
) -> jbyteArray {
    let signed = (|| {
        let seed = seed_of(&mut env, &seed)?;
        let purpose: String = env.get_string(&purpose).ok()?.into();
        let message = env.convert_byte_array(&message).ok()?;
        ember_vault::pq::hybrid_sign(&seed, &purpose, &message).ok()
    })();
    out(&mut env, signed)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_yaad_plugins_PqNative_publicKey<'l>(
    mut env: JNIEnv<'l>,
    _class: JClass<'l>,
    seed: JByteArray<'l>,
) -> jbyteArray {
    let public = seed_of(&mut env, &seed).map(|s| ember_vault::pq::sign_public(&s));
    out(&mut env, public)
}
