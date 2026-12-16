// Builds rust/android (libember_pq.so: hybrid ML-DSA-65 + Ed25519 signing for background sync) into the APK's
// jniLibs, for both the personal and the public build. Needs the Android NDK and `cargo install cargo-ndk`.
import { spawnSync } from 'node:child_process'
import { readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const workspace = fileURLToPath(new URL('../../rust/', import.meta.url))
const jniLibs = fileURLToPath(new URL('../android/app/src/main/jniLibs/', import.meta.url))
const abis = ['arm64-v8a', 'x86_64']
rmSync(jniLibs, { recursive: true, force: true })
const result = spawnSync('cargo', ['ndk', ...abis.flatMap((a) => ['-t', a]), '-o', jniLibs, 'build', '--locked', '--release', '-p', 'ember-pq-android'], {
  cwd: workspace, stdio: 'inherit', shell: process.platform === 'win32',
  env: { ...process.env, CARGO_PROFILE_RELEASE_STRIP: 'symbols' },
})
if (result.error || result.status !== 0) { console.error('Could not build libember_pq.so (Android NDK + cargo-ndk needed).'); process.exit(result.status ?? 1) }
for (const abi of abis) {
  for (const file of readdirSync(join(jniLibs, abi))) {
    if (file !== 'libember_pq.so') rmSync(join(jniLibs, abi, file)) // only our bridge goes into the APK
  }
  console.log(`${abi}/libember_pq.so ${statSync(join(jniLibs, abi, 'libember_pq.so')).size} bytes`)
}
