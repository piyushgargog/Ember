//! JNI bridge: `app.yaad.plugins.PqNative.sign(seed, purpose, message)` → hybrid ML-DSA-65 + Ed25519 signature,
//! and `publicKey(seed)`. The seed is wiped after use. Returns null on any error (the caller then falls back);
//! a panic is caught too, so a fault here can never take the app down.
use ember_vault::pq;
use jni::errors::{LogErrorAndDefault, Result};
use jni::objects::{JByteArray, JClass, JString};
use jni::{Env, EnvUnowned};
use zeroize::Zeroizing;

fn seed_of(env: &Env, seed: &JByteArray) -> Result<Option<Zeroizing<[u8; 32]>>> {
    let bytes = Zeroizing::new(env.convert_byte_array(seed)?);
    Ok(bytes.as_slice().try_into().ok().map(Zeroizing::new))
}

fn out<'l>(env: &mut Env<'l>, bytes: Option<Vec<u8>>) -> Result<JByteArray<'l>> {
    match bytes {
        Some(bytes) => env.byte_array_from_slice(&bytes),
        None => Ok(JByteArray::null()),
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_yaad_plugins_PqNative_sign<'l>(
    mut env: EnvUnowned<'l>,
    _class: JClass<'l>,
    seed: JByteArray<'l>,
    purpose: JString<'l>,
    message: JByteArray<'l>,
) -> JByteArray<'l> {
    env.with_env(|env| -> Result<_> {
        let purpose = purpose.try_to_string(env)?;
        let message = env.convert_byte_array(&message)?;
        let signed =
            seed_of(env, &seed)?.and_then(|seed| pq::hybrid_sign(&seed, &purpose, &message).ok());
        out(env, signed)
    })
    .resolve::<LogErrorAndDefault>()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_yaad_plugins_PqNative_publicKey<'l>(
    mut env: EnvUnowned<'l>,
    _class: JClass<'l>,
    seed: JByteArray<'l>,
) -> JByteArray<'l> {
    env.with_env(|env| -> Result<_> {
        let public = seed_of(env, &seed)?.map(|seed| pq::sign_public(&seed));
        out(env, public)
    })
    .resolve::<LogErrorAndDefault>()
}
