//! All unsafe code: the LiteRT-LM C API (1.2) and a few operating system calls.

#![allow(unsafe_code)]

use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::fs::File;
use std::io;
use std::path::Path;
use std::ptr::{null, null_mut};
use std::rc::Rc;
use std::sync::Arc;

type Handle = *mut c_void;
type Callback = unsafe extern "C" fn(*mut c_void, *const c_void);

/// A status code of the library.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Status(c_int);

impl Status {
    pub(crate) fn name(self) -> &'static str {
        const NAMES: [&str; 17] = [
            "ok",
            "cancelled",
            "unknown",
            "invalid argument",
            "deadline exceeded",
            "not found",
            "already exists",
            "permission denied",
            "resource exhausted",
            "failed precondition",
            "aborted",
            "out of range",
            "unimplemented",
            "internal",
            "unavailable",
            "data loss",
            "unauthenticated",
        ];
        usize::try_from(self.0)
            .ok()
            .and_then(|i| NAMES.get(i).copied())
            .unwrap_or("unknown")
    }

    pub(crate) fn is_too_long(self) -> bool {
        self.0 == 8
    }
}

macro_rules! api {
    ($($name:ident: fn($($arg:ty),*) $(-> $ret:ty)?;)*) => {
        struct Api {
            $($name: unsafe extern "C" fn($($arg),*) $(-> $ret)?,)*
        }

        impl Api {
            fn resolve(library: &libloading::Library) -> Result<Self, String> {
                Ok(Self {
                    $($name: {
                        let symbol = concat!("litert_lm_", stringify!($name));
                        // SAFETY: the signature is the one in the 1.2 headers, and the
                        // pointer is only used while `Library` keeps the file loaded.
                        *unsafe { library.get(symbol.as_bytes()) }
                            .map_err(|_| format!("the library has no {symbol}"))?
                    },)*
                })
            }
        }
    };
}

api! {
    set_min_log_level: fn(c_int) -> c_int;
    get_last_error_message: fn() -> *const c_char;
    engine_settings_create: fn(*const c_char, *const c_char, *const c_char, *const c_char, *mut Handle) -> c_int;
    engine_settings_delete: fn(Handle);
    engine_settings_set_max_num_tokens: fn(Handle, c_int) -> c_int;
    engine_settings_set_cache_dir: fn(Handle, *const c_char) -> c_int;
    engine_create: fn(Handle, *mut Handle) -> c_int;
    engine_delete: fn(Handle);
    sampler_params_create: fn(c_int, *mut Handle) -> c_int;
    sampler_params_set_top_k: fn(Handle, i32) -> c_int;
    sampler_params_set_temperature: fn(Handle, f32) -> c_int;
    sampler_params_delete: fn(Handle);
    session_config_create: fn(*mut Handle) -> c_int;
    session_config_set_sampler_params: fn(Handle, Handle) -> c_int;
    session_config_delete: fn(Handle);
    conversation_config_create: fn(*mut Handle) -> c_int;
    conversation_config_set_session_config: fn(Handle, Handle) -> c_int;
    conversation_config_set_system_message: fn(Handle, *const c_char) -> c_int;
    conversation_config_set_messages: fn(Handle, *const c_char) -> c_int;
    conversation_config_set_enable_constrained_decoding: fn(Handle, bool) -> c_int;
    conversation_config_set_constraint_provider: fn(Handle, c_int) -> c_int;
    conversation_config_delete: fn(Handle);
    conversation_create: fn(Handle, Handle, *mut Handle) -> c_int;
    conversation_clone: fn(Handle, *mut Handle) -> c_int;
    conversation_delete: fn(Handle);
    conversation_optional_args_create: fn(*mut Handle) -> c_int;
    conversation_optional_args_set_constraint: fn(Handle, c_int, *const c_char) -> c_int;
    conversation_optional_args_set_max_output_tokens: fn(Handle, c_int) -> c_int;
    conversation_optional_args_delete: fn(Handle);
    conversation_send_message: fn(Handle, *const c_char, *const c_char, Handle, *mut Handle) -> c_int;
    json_response_delete: fn(Handle);
    conversation_send_message_stream: fn(Handle, *const c_char, *const c_char, Handle, Callback, *mut c_void) -> c_int;
    conversation_cancel_process: fn(Handle) -> c_int;
    conversation_wait_until_done: fn(Handle) -> c_int;
    stream_chunk_get_text: fn(*const c_void, *mut *const c_char) -> c_int;
    stream_chunk_is_final: fn(*const c_void, *mut bool) -> c_int;
    stream_chunk_get_error: fn(*const c_void, *mut *const c_char) -> c_int;
    stream_chunk_get_status_code: fn(*const c_void, *mut c_int) -> c_int;
    stream_chunk_get_finish_reason: fn(*const c_void, *mut *const c_char) -> c_int;
}

struct Loaded {
    api: Api,
    // Dropped last: the function pointers above point into it.
    _dependencies: Vec<libloading::Library>,
    _library: libloading::Library,
}

fn check(code: c_int) -> Result<(), Status> {
    if code == 0 { Ok(()) } else { Err(Status(code)) }
}

fn cstring(text: &str) -> CString {
    CString::new(text.replace('\0', " ")).unwrap_or_default()
}

fn open_file(path: &Path) -> Result<libloading::Library, libloading::Error> {
    #[cfg(windows)]
    {
        use libloading::os::windows::{LOAD_WITH_ALTERED_SEARCH_PATH, Library};
        // SAFETY: loading runs the file's start-up code; the path is absolute and
        // was chosen by the app, not found by a search.
        unsafe { Library::load_with_flags(path, LOAD_WITH_ALTERED_SEARCH_PATH) }.map(Into::into)
    }
    #[cfg(not(windows))]
    {
        // SAFETY: as above.
        unsafe { libloading::Library::new(path) }
    }
}

pub(crate) struct Library(Arc<Loaded>);

impl Library {
    pub(crate) fn open(path: &Path) -> Result<Self, String> {
        // The GPU backend asks for these by name, so load them from beside the library.
        let dependencies = if cfg!(windows) {
            ["dxil.dll", "dxcompiler.dll"]
                .iter()
                .map(|name| path.with_file_name(name))
                .filter(|file| file.is_file())
                .filter_map(|file| open_file(&file).ok())
                .collect()
        } else {
            Vec::new()
        };
        let library = open_file(path).map_err(|_| "LiteRT-LM could not be loaded".to_owned())?;
        type Version = unsafe extern "C" fn(*mut c_int, *mut c_int, *mut c_int) -> c_int;
        // SAFETY: this signature never changes between library versions.
        let version = *unsafe { library.get::<Version>(b"litert_lm_get_api_version") }
            .map_err(|_| "this LiteRT-LM is too old".to_owned())?;
        let (mut major, mut minor, mut patch) = (0, 0, 0);
        // SAFETY: three valid out pointers.
        let code = unsafe { version(&mut major, &mut minor, &mut patch) };
        if code != 0 || major != 1 || minor < 2 {
            return Err(format!(
                "LiteRT-LM C API {major}.{minor} is not 1.2 or later 1.x"
            ));
        }
        let api = Api::resolve(&library)?;
        // SAFETY: plain value argument; 1000 is "silent".
        unsafe { (api.set_min_log_level)(1000) };
        Ok(Self(Arc::new(Loaded {
            api,
            _dependencies: dependencies,
            _library: library,
        })))
    }

    pub(crate) fn engine(
        &self,
        model: &str,
        backend: &str,
        cache_dir: &str,
        context_tokens: u32,
    ) -> Result<Engine, (Status, String)> {
        let api = &self.0.api;
        let (model, backend, cache_dir) = (cstring(model), cstring(backend), cstring(cache_dir));
        let mut settings = null_mut();
        let mut engine = null_mut();
        // SAFETY: the strings outlive the calls, the out pointers are valid, and
        // the settings are used only if creating them worked and then deleted once.
        let result = unsafe {
            check((api.engine_settings_create)(
                model.as_ptr(),
                backend.as_ptr(),
                null(),
                // Listening; the processor does it in well under a second.
                c"cpu".as_ptr(),
                &mut settings,
            ))
            .and_then(|()| {
                let result = check((api.engine_settings_set_max_num_tokens)(
                    settings,
                    c_int::try_from(context_tokens).unwrap_or(c_int::MAX),
                ))
                .and_then(|()| {
                    check((api.engine_settings_set_cache_dir)(
                        settings,
                        cache_dir.as_ptr(),
                    ))
                })
                .and_then(|()| check((api.engine_create)(settings, &mut engine)));
                (api.engine_settings_delete)(settings);
                result
            })
        };
        match result {
            Ok(()) => Ok(Engine(Rc::new(EngineHandle {
                library: self.0.clone(),
                pointer: engine,
            }))),
            Err(status) => {
                // SAFETY: the message is a NUL-terminated string owned by the
                // library for this thread; it is copied at once.
                let detail = unsafe {
                    let text = (api.get_last_error_message)();
                    if text.is_null() {
                        String::new()
                    } else {
                        CStr::from_ptr(text).to_string_lossy().into_owned()
                    }
                };
                Err((status, detail))
            }
        }
    }
}

struct EngineHandle {
    library: Arc<Loaded>,
    pointer: Handle,
}

impl Drop for EngineHandle {
    fn drop(&mut self) {
        // SAFETY: every conversation holds an `Arc` to this, so none is left.
        unsafe { (self.library.api.engine_delete)(self.pointer) }
    }
}

pub(crate) struct Engine(Rc<EngineHandle>);

/// How to create a conversation.
pub(crate) struct Setup<'a> {
    /// The system message's content as JSON (not a message with a role).
    pub system: Option<&'a str>,
    /// Earlier turns as a JSON array of messages.
    pub history: Option<&'a str>,
    pub constrained: bool,
    pub top_k: u32,
    pub temperature: f32,
}

impl Engine {
    pub(crate) fn conversation(&self, setup: &Setup) -> Result<Conversation, Status> {
        let api = &self.0.library.api;
        let system = setup.system.map(cstring);
        let history = setup.history.map(cstring);
        let (mut sampler, mut session, mut config) = (null_mut(), null_mut(), null_mut());
        let mut conversation = null_mut();
        // SAFETY: every handle is checked before use, the strings outlive the
        // calls, and the three temporary objects are deleted exactly once.
        let result = unsafe {
            let result = (|| {
                // 1 is the top-k sampler.
                check((api.sampler_params_create)(1, &mut sampler))?;
                let top_k = i32::try_from(setup.top_k).unwrap_or(i32::MAX);
                check((api.sampler_params_set_top_k)(sampler, top_k))?;
                check((api.sampler_params_set_temperature)(
                    sampler,
                    setup.temperature,
                ))?;
                check((api.session_config_create)(&mut session))?;
                check((api.session_config_set_sampler_params)(session, sampler))?;
                check((api.conversation_config_create)(&mut config))?;
                check((api.conversation_config_set_session_config)(
                    config, session,
                ))?;
                if let Some(system) = &system {
                    check((api.conversation_config_set_system_message)(
                        config,
                        system.as_ptr(),
                    ))?;
                }
                if let Some(history) = &history {
                    check((api.conversation_config_set_messages)(
                        config,
                        history.as_ptr(),
                    ))?;
                }
                if setup.constrained {
                    // 1 is LlGuidance.
                    check((api.conversation_config_set_constraint_provider)(config, 1))?;
                    check((api.conversation_config_set_enable_constrained_decoding)(
                        config, true,
                    ))?;
                }
                check((api.conversation_create)(
                    self.0.pointer,
                    config,
                    &mut conversation,
                ))
            })();
            if !config.is_null() {
                (api.conversation_config_delete)(config);
            }
            if !session.is_null() {
                (api.session_config_delete)(session);
            }
            if !sampler.is_null() {
                (api.sampler_params_delete)(sampler);
            }
            result
        };
        result.map(|()| Conversation {
            engine: self.0.clone(),
            pointer: conversation,
        })
    }
}

/// One thing the engine said while streaming.
pub(crate) enum Chunk<'a> {
    /// A message as JSON.
    Message(&'a [u8]),
    End {
        truncated: bool,
    },
    Error(Status),
}

struct Stream {
    library: Arc<Loaded>,
    on_chunk: Box<dyn FnMut(Chunk) + Send>,
}

/// # Safety
/// `data` is the `Stream` given to the library and `chunk` is valid for this call.
unsafe extern "C" fn on_stream_chunk(data: *mut c_void, chunk: *const c_void) {
    let mut last = false;
    // SAFETY: the box stays alive until the final chunk, which frees it below, and
    // the library does not call back after that one. Chunk strings are only
    // borrowed during this call.
    unsafe {
        let stream = &mut *data.cast::<Stream>();
        let api = &stream.library.api;
        (api.stream_chunk_is_final)(chunk, &mut last);
        let mut error = null();
        (api.stream_chunk_get_error)(chunk, &mut error);
        // A panic must not cross into C.
        let forwarded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if !error.is_null() {
                let mut code = 2;
                (api.stream_chunk_get_status_code)(chunk, &mut code);
                (stream.on_chunk)(Chunk::Error(Status(code)));
            } else if last {
                let mut reason = null();
                (api.stream_chunk_get_finish_reason)(chunk, &mut reason);
                let truncated = !reason.is_null() && CStr::from_ptr(reason) == c"max_tokens";
                (stream.on_chunk)(Chunk::End { truncated });
            } else {
                let mut text = null();
                (api.stream_chunk_get_text)(chunk, &mut text);
                if !text.is_null() {
                    (stream.on_chunk)(Chunk::Message(CStr::from_ptr(text).to_bytes()));
                }
            }
        }));
        if forwarded.is_err() {
            std::process::abort();
        }
        if last {
            drop(Box::from_raw(data.cast::<Stream>()));
        }
    }
}

/// Used by one thread only; the raw pointer keeps it from being sent elsewhere.
pub(crate) struct Conversation {
    engine: Rc<EngineHandle>,
    pointer: Handle,
}

struct Arguments {
    library: Arc<Loaded>,
    pointer: Handle,
}

impl Drop for Arguments {
    fn drop(&mut self) {
        // SAFETY: created once, deleted once.
        unsafe { (self.library.api.conversation_optional_args_delete)(self.pointer) }
    }
}

impl Conversation {
    fn api(&self) -> &Api {
        &self.engine.library.api
    }

    fn arguments(&self, schema: Option<&str>, max_tokens: u32) -> Result<Arguments, Status> {
        let mut pointer = null_mut();
        // SAFETY: valid out pointer.
        check(unsafe { (self.api().conversation_optional_args_create)(&mut pointer) })?;
        let arguments = Arguments {
            library: self.engine.library.clone(),
            pointer,
        };
        let max = c_int::try_from(max_tokens.max(1)).unwrap_or(c_int::MAX);
        // SAFETY: live handle.
        check(unsafe {
            (self.api().conversation_optional_args_set_max_output_tokens)(pointer, max)
        })?;
        if let Some(schema) = schema {
            let schema = cstring(schema);
            // SAFETY: live handle and string; 2 is a JSON schema.
            check(unsafe {
                (self.api().conversation_optional_args_set_constraint)(pointer, 2, schema.as_ptr())
            })?;
        }
        Ok(arguments)
    }

    /// A copy with the same processed text.
    pub(crate) fn duplicate(&self) -> Result<Conversation, Status> {
        let mut pointer = null_mut();
        // SAFETY: live handle, valid out pointer.
        check(unsafe { (self.api().conversation_clone)(self.pointer, &mut pointer) })?;
        Ok(Conversation {
            engine: self.engine.clone(),
            pointer,
        })
    }

    pub(crate) fn send_and_wait(&self, message: &str, max_tokens: u32) -> Result<(), Status> {
        let arguments = self.arguments(None, max_tokens)?;
        let message = cstring(message);
        let mut response = null_mut();
        // SAFETY: live handles and string; the response is deleted once.
        unsafe {
            check((self.api().conversation_send_message)(
                self.pointer,
                message.as_ptr(),
                null(),
                arguments.pointer,
                &mut response,
            ))?;
            (self.api().json_response_delete)(response);
        }
        Ok(())
    }

    /// `on_chunk` runs on a library thread; `End` or `Error` comes last.
    pub(crate) fn send_streaming(
        &self,
        message: &str,
        schema: Option<&str>,
        max_tokens: u32,
        on_chunk: impl FnMut(Chunk) + Send + 'static,
    ) -> Result<(), Status> {
        let arguments = self.arguments(schema, max_tokens)?;
        let message = cstring(message);
        let data = Box::into_raw(Box::new(Stream {
            library: self.engine.library.clone(),
            on_chunk: Box::new(on_chunk),
        }));
        // SAFETY: live handles and string; `data` is owned by the callback from
        // here unless the call fails.
        let result = check(unsafe {
            (self.api().conversation_send_message_stream)(
                self.pointer,
                message.as_ptr(),
                null(),
                arguments.pointer,
                on_stream_chunk,
                data.cast(),
            )
        });
        if result.is_err() {
            // SAFETY: the stream did not start, so the callback will never run.
            drop(unsafe { Box::from_raw(data) });
        }
        result
    }

    pub(crate) fn cancel(&self) {
        // SAFETY: live handle; the header allows this while a stream runs.
        unsafe { (self.api().conversation_cancel_process)(self.pointer) };
    }

    pub(crate) fn wait(&self) {
        // SAFETY: live handle.
        unsafe { (self.api().conversation_wait_until_done)(self.pointer) };
    }
}

impl Drop for Conversation {
    fn drop(&mut self) {
        // SAFETY: the engine is still alive because `self.engine` holds it.
        unsafe { (self.api().conversation_delete)(self.pointer) }
    }
}

/// The library opens files with the system's narrow functions on Windows, which
/// do not understand UTF-8, so a folder such as a non-English user name would
/// fail. Its short 8.3 form is plain ASCII. The folder must exist.
pub(crate) fn readable_folder(folder: &Path) -> String {
    let given = folder.to_string_lossy().into_owned();
    #[cfg(windows)]
    if !given.is_ascii() {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;
        let wide: Vec<u16> = folder.as_os_str().encode_wide().chain([0]).collect();
        let mut short = vec![0u16; 32_768];
        // SAFETY: a NUL-terminated input and an output buffer of the stated size.
        let length =
            unsafe { GetShortPathNameW(wide.as_ptr(), short.as_mut_ptr(), short.len() as u32) };
        if length > 0 && (length as usize) < short.len() {
            // Short names can be switched off; then this stays as it was.
            return String::from_utf16_lossy(&short[..length as usize]);
        }
    }
    given
}

/// Keeps a private copy of stdout for the protocol and points stdout and stderr
/// at nothing, for this program and for any library loaded later.
pub(crate) fn take_protocol_stdout() -> io::Result<File> {
    let null = std::fs::OpenOptions::new()
        .write(true)
        .open(if cfg!(windows) { "NUL" } else { "/dev/null" })?;
    #[cfg(windows)]
    {
        use std::os::windows::io::{AsHandle, IntoRawHandle};
        use windows_sys::Win32::System::Console::{
            STD_ERROR_HANDLE, STD_OUTPUT_HANDLE, SetStdHandle,
        };
        let own = io::stdout().as_handle().try_clone_to_owned()?;
        // The C runtime keeps its own table; a library sharing it writes to fds 1 and 2.
        let for_crt = null.try_clone()?.into_raw_handle();
        // SAFETY: `for_crt` is an open handle whose ownership passes to the runtime.
        unsafe {
            let descriptor = libc::open_osfhandle(for_crt as isize, 0);
            if descriptor >= 0 {
                libc::dup2(descriptor, 1);
                libc::dup2(descriptor, 2);
            }
        }
        // A library with its own C runtime reads these instead. The handle is
        // left open for the life of the process.
        let handle = null.into_raw_handle();
        // SAFETY: a valid handle that is never closed.
        unsafe {
            SetStdHandle(STD_OUTPUT_HANDLE, handle);
            SetStdHandle(STD_ERROR_HANDLE, handle);
        }
        Ok(File::from(own))
    }
    #[cfg(unix)]
    {
        use std::os::fd::{AsFd, AsRawFd};
        let own = io::stdout().as_fd().try_clone_to_owned()?;
        // SAFETY: both descriptors are open.
        unsafe {
            libc::dup2(null.as_raw_fd(), 1);
            libc::dup2(null.as_raw_fd(), 2);
        }
        Ok(File::from(own))
    }
}

/// No crash dialog, and no prompt memory in crash dumps.
pub(crate) fn harden_worker_process() {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Diagnostics::Debug::{
            SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX, SetErrorMode,
        };
        use windows_sys::Win32::System::ErrorReporting::{
            WER_FAULT_REPORTING_FLAG_NOHEAP, WerSetFlags,
        };
        // SAFETY: both only set flags on this process.
        unsafe {
            SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
            WerSetFlags(WER_FAULT_REPORTING_FLAG_NOHEAP);
        }
    }
    #[cfg(unix)]
    {
        let none = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        // SAFETY: a valid limit structure.
        unsafe { libc::setrlimit(libc::RLIMIT_CORE, &none) };
    }
}

/// Ends the process without running any library's teardown.
pub(crate) fn hard_exit(code: i32) -> ! {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};
        // SAFETY: ends this process.
        unsafe { TerminateProcess(GetCurrentProcess(), code.cast_unsigned()) };
        std::process::abort()
    }
    #[cfg(unix)]
    {
        // SAFETY: ends this process.
        unsafe { libc::_exit(code) }
    }
}

/// A Windows job that kills its processes when this handle closes, which the
/// system does for us if the app dies. Elsewhere closing stdin is enough.
pub(crate) struct KillWithParent {
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
}

impl KillWithParent {
    pub(crate) fn adopt(child: &std::process::Child) -> Option<Self> {
        #[cfg(windows)]
        {
            use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
            use windows_sys::Win32::System::JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
                SetInformationJobObject,
            };
            // SAFETY: an unnamed job with default security; the structure is plain
            // data of the stated size, and both handles are open.
            unsafe {
                let raw = CreateJobObjectW(null(), null());
                if raw.is_null() {
                    return None;
                }
                let job = OwnedHandle::from_raw_handle(raw);
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let set = SetInformationJobObject(
                    job.as_raw_handle(),
                    JobObjectExtendedLimitInformation,
                    (&raw const limits).cast(),
                    size_of_val(&limits) as u32,
                );
                let assigned =
                    set != 0 && AssignProcessToJobObject(raw, child.as_raw_handle()) != 0;
                assigned.then_some(Self { _job: job })
            }
        }
        #[cfg(not(windows))]
        {
            let _ = child;
            Some(Self {})
        }
    }
}
