//! What this laptop keeps for Ember: the folder with the sealed vault, and small secrets in the system's own key store
//! (Windows Credential Manager, macOS Keychain, Linux Secret Service).
use std::path::PathBuf;

use ember_core::{Error, Result, crypto, server::Link};
use keyring::Entry;
use zeroize::Zeroizing;

/// A second, separate Ember on the same computer, for tests: `EMBER_PROFILE=name`.
pub fn profile() -> String {
    let name = std::env::var("EMBER_PROFILE").unwrap_or_default();
    let name: String = name.chars().filter(|letter| letter.is_ascii_alphanumeric() || *letter == '-').collect();
    if name.is_empty() { "Ember".into() } else { format!("Ember-{name}") }
}

pub fn vault_file() -> Result<PathBuf> {
    Ok(folder()?.join("vault.db"))
}

/// Where this Ember keeps its files.
pub fn folder() -> Result<PathBuf> {
    let base = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    } else {
        let home = std::env::var_os("HOME").map(PathBuf::from);
        if cfg!(target_os = "macos") {
            home.map(|home| home.join("Library/Application Support"))
        } else {
            std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).or_else(|| home.map(|home| home.join(".local/share")))
        }
    };
    let folder = base.ok_or_else(|| Error::Storage("No folder for app data".into()))?.join(profile());
    std::fs::create_dir_all(&folder).map_err(|error| Error::Storage(error.to_string()))?;
    Ok(folder)
}

fn entry(name: &str) -> Result<Entry> {
    Entry::new(&profile(), name).map_err(failed)
}

fn failed(error: keyring::Error) -> Error {
    Error::Storage(format!("The system's key store did not answer: {error}"))
}

fn read(name: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
    match entry(name)?.get_secret() {
        Ok(secret) => Ok(Some(Zeroizing::new(secret))),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(failed(error)),
    }
}

/// The random half of the password lock. Without it a copied vault file cannot be guessed at.
pub fn password_part() -> Result<Zeroizing<[u8; 32]>> {
    // Never made anew here: with a different half, the right password would look wrong.
    have_password_part()?.ok_or_else(|| {
        Error::Storage("This computer's key store lost Ember's entry. Connect again with your Recovery Code.".into())
    })
}

pub fn new_password_part() -> Result<Zeroizing<[u8; 32]>> {
    if let Some(have) = have_password_part()? {
        return Ok(have);
    }
    let part = crypto::random::<32>()?;
    entry("password-part")?.set_secret(&*part).map_err(failed)?;
    Ok(part)
}

fn have_password_part() -> Result<Option<Zeroizing<[u8; 32]>>> {
    let Some(have) = read("password-part")? else { return Ok(None) };
    let part = have.as_slice().try_into().map_err(|_| Error::Storage("The key store entry is damaged".into()))?;
    Ok(Some(Zeroizing::new(part)))
}

pub fn link() -> Result<Option<Link>> {
    Ok(read("server")?.and_then(|link| serde_json::from_slice(&link).ok()))
}

pub fn save_link(link: &Link) -> Result<()> {
    let text = serde_json::to_vec(link).map_err(|_| Error::Storage("The server link could not be saved".into()))?;
    entry("server")?.set_secret(&Zeroizing::new(text)).map_err(failed)
}

/// This computer's name, for the device list on the server.
pub fn computer_name() -> String {
    let name = std::env::var("COMPUTERNAME").or_else(|_| std::fs::read_to_string("/etc/hostname")).unwrap_or_default();
    let name = name.trim();
    if name.is_empty() { "Laptop".into() } else { name.chars().take(40).collect() }
}

const COPIED: std::time::Duration = std::time::Duration::from_secs(30);

/// Copies a secret, keeps it out of the clipboard history and other devices, and clears it after 30 seconds unless
/// something else was copied since.
pub fn copy_secret(secret: &str, cx: &mut gpui_kit::App) -> Result<()> {
    put_secret(secret, cx)?;
    let mine = Zeroizing::new(secret.to_owned());
    cx.spawn(async move |cx| {
        cx.background_executor().timer(COPIED).await;
        cx.update(|cx| {
            if cx.read_from_clipboard().and_then(|item| item.text()).is_some_and(|now| now == *mine) {
                cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string(String::new()));
            }
        });
    })
    .detach();
    Ok(())
}

#[cfg(windows)]
fn put_secret(secret: &str, _: &mut gpui_kit::App) -> Result<()> {
    use windows::{ApplicationModel::DataTransfer::{Clipboard, ClipboardContentOptions, DataPackage}, core::HSTRING};
    let copy = || -> windows::core::Result<bool> {
        let package = DataPackage::new()?;
        package.SetText(&HSTRING::from(secret))?;
        let options = ClipboardContentOptions::new()?;
        options.SetIsAllowedInHistory(false)?;
        options.SetIsRoamable(false)?;
        let done = Clipboard::SetContentWithOptions(&package, &options)?;
        Clipboard::Flush()?;
        Ok(done)
    };
    match copy() {
        Ok(true) => Ok(()),
        _ => Err(Error::invalid("Windows did not let Ember copy. Try again.")),
    }
}

#[cfg(not(windows))]
fn put_secret(secret: &str, cx: &mut gpui_kit::App) -> Result<()> {
    cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string(secret.to_owned()));
    Ok(())
}

#[cfg(windows)]
const AT_START: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";

/// Whether Ember starts, without a window, when the user signs in to Windows.
#[cfg(windows)]
pub fn starts_itself() -> bool {
    windows_registry::CURRENT_USER.open(AT_START).and_then(|key| key.get_string(profile())).is_ok()
}

#[cfg(windows)]
pub fn start_itself(on: bool) -> Result<()> {
    let key = windows_registry::CURRENT_USER.create(AT_START).map_err(|error| Error::Storage(error.to_string()))?;
    if on {
        let program = std::env::current_exe().map_err(|error| Error::Storage(error.to_string()))?;
        key.set_string(profile(), format!("\"{}\" --hidden", program.display())).map_err(|error| Error::Storage(error.to_string()))
    } else {
        key.remove_value(profile()).map_err(|error| Error::Storage(error.to_string()))
    }
}

/// Whether this is the only Ember of its profile. If not, the running one is asked to do `wish` ("show" or "quick").
#[cfg(windows)]
pub fn first(wish: &str) -> bool {
    use windows::{Win32::{Foundation::{ERROR_ALREADY_EXISTS, GetLastError}, System::Threading::{CreateMutexW, SetEvent}}, core::HSTRING};
    // SAFETY: plain system calls. The mutex handle is kept until the program ends.
    unsafe {
        let mutex = CreateMutexW(None, false, &HSTRING::from(format!("Local\\{}-running", profile())));
        if mutex.is_ok() && GetLastError() != ERROR_ALREADY_EXISTS {
            return true;
        }
        if let Ok(event) = wish_event(wish) {
            SetEvent(event).ok();
        }
        false
    }
}

#[cfg(windows)]
fn wish_event(wish: &str) -> windows::core::Result<windows::Win32::Foundation::HANDLE> {
    // SAFETY: a named event of this user's session.
    unsafe { windows::Win32::System::Threading::CreateEventW(None, false, false, &windows::core::HSTRING::from(format!("Local\\{}-{wish}", profile()))) }
}

/// Hears the wishes of later starts.
#[cfg(windows)]
pub fn listen(tell: crate::home::Tell) {
    use windows::Win32::{Foundation::WAIT_OBJECT_0, System::Threading::{INFINITE, WaitForMultipleObjects}};
    std::thread::spawn(move || {
        let (Ok(show), Ok(quick)) = (wish_event("show"), wish_event("quick")) else { return };
        loop {
            // SAFETY: both handles live as long as this thread.
            let which = unsafe { WaitForMultipleObjects(&[show, quick], false, INFINITE) };
            let event = match which.0.wrapping_sub(WAIT_OBJECT_0.0) {
                0 => crate::home::Event::Show,
                1 => crate::home::Event::QuickAdd,
                _ => return,
            };
            if tell.unbounded_send(event).is_err() {
                return;
            }
        }
    });
}

/// Whether Ember starts, without a window, when the user signs in to the desktop.
#[cfg(target_os = "linux")]
fn autostart() -> Result<PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")));
    Ok(base.ok_or_else(|| Error::Storage("No folder for settings".into()))?.join("autostart").join(format!("{}.desktop", profile().to_lowercase())))
}

#[cfg(target_os = "linux")]
pub fn starts_itself() -> bool {
    autostart().is_ok_and(|file| file.exists())
}

#[cfg(target_os = "linux")]
pub fn start_itself(on: bool) -> Result<()> {
    let failed = |error: std::io::Error| Error::Storage(error.to_string());
    let file = autostart()?;
    if !on {
        return std::fs::remove_file(file).map_err(failed);
    }
    if let Some(folder) = file.parent() {
        std::fs::create_dir_all(folder).map_err(failed)?;
    }
    // An AppImage runs from a folder that changes at every start; it says where the file itself is.
    let program = std::env::var_os("APPIMAGE").map(PathBuf::from).map_or_else(std::env::current_exe, Ok).map_err(failed)?;
    std::fs::write(file, autostart_entry(&program.display().to_string())).map_err(failed)
}

#[cfg(target_os = "linux")]
fn autostart_entry(program: &str) -> String {
    // The rules of the Exec key: quote, escape, and a percent sign is written twice.
    let program: String = program.chars().filter(|letter| !letter.is_control()).flat_map(|letter| match letter {
        '\\' => vec!['\\'; 4],
        '"' | '`' | '$' => vec!['\\', '\\', letter],
        '%' => vec!['%', '%'],
        _ => vec![letter],
    }).collect();
    format!("[Desktop Entry]\nType=Application\nName=Ember\nIcon=ember\nExec=\"{program}\" --hidden\n")
}

/// Whether this is the only Ember of its profile. If not, the running one is asked to do `wish` ("show" or "quick").
#[cfg(unix)]
pub fn first(wish: &str) -> bool {
    use std::{io::Write as _, os::unix::net::UnixStream};
    let Ok(folder) = folder() else { return true };
    // The lock ends with the program, also after a crash. The file is kept open on purpose.
    let Ok(lock) = std::fs::File::create(folder.join("running.lock")) else { return true };
    if lock.try_lock().is_ok() {
        std::mem::forget(lock);
        return true;
    }
    if let Ok(mut door) = UnixStream::connect(folder.join("ember.sock")) {
        door.write_all(wish.as_bytes()).ok();
    }
    false
}

/// Hears the wishes of later starts.
#[cfg(unix)]
pub fn listen(tell: crate::home::Tell) {
    use std::{io::Read as _, os::unix::net::UnixListener, time::Duration};
    let Ok(door) = folder().map(|folder| folder.join("ember.sock")) else { return };
    // Left over from an Ember that did not end by itself; `first` made sure that no other one runs.
    std::fs::remove_file(&door).ok();
    let listener = match UnixListener::bind(&door) {
        Ok(listener) => listener,
        Err(error) => return eprintln!("later starts are not heard: {error}"),
    };
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            stream.set_read_timeout(Some(Duration::from_secs(1))).ok();
            let mut wish = String::new();
            if stream.take(16).read_to_string(&mut wish).is_err() {
                continue;
            }
            let event = match wish.as_str() {
                "show" => crate::home::Event::Show,
                "quick" => crate::home::Event::QuickAdd,
                _ => continue,
            };
            if tell.unbounded_send(event).is_err() {
                return;
            }
        }
    });
}

/// Held while a file window is open, so pressing the button again does not open a second one.
pub struct Choosing;

static CHOOSING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

impl Choosing {
    pub fn begin() -> Option<Self> {
        (!CHOOSING.swap(true, std::sync::atomic::Ordering::AcqRel)).then(|| Self)
    }
}

impl Drop for Choosing {
    fn drop(&mut self) {
        CHOOSING.store(false, std::sync::atomic::Ordering::Release);
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    #[test]
    fn a_folder_name_cannot_add_a_command() {
        assert!(super::autostart_entry("/opt/My Ember/ember").contains("Exec=\"/opt/My Ember/ember\" --hidden\n"));
        assert!(super::autostart_entry("/a\" --x 100%\nExec=evil$").contains("Exec=\"/a\\\\\" --x 100%%Exec=evil\\\\$\" --hidden\n"));
    }
}
