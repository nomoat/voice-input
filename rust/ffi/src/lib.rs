//! Local-only C boundary. All pointer lifetimes are described in voice_core.h.
//! The serial owner must not alias a handle, retain borrowed windows across calls,
//! or call back into this API during an operation.
#![deny(unsafe_op_in_unsafe_fn)]

use std::ffi::{c_char, CStr};
use std::sync::mpsc::Receiver;
use std::{ptr, slice, str};
use voice_input_core::*;

pub struct VoiceSession {
    core: Session<HostAdapter>,
    commands: Receiver<Command>,
    active: Option<Request>,
}

#[repr(C)]
pub struct VoiceWindow {
    sequence: u64,
    first_sample: u64,
    samples: *const i16,
    count: usize,
}

fn status(result: Result<(), Error>) -> i32 {
    result.err().map_or(0, Error::code)
}

unsafe fn string(raw: *const c_char) -> Result<String, Error> {
    if raw.is_null() {
        return Err(Error::InvalidConfig);
    }
    unsafe { CStr::from_ptr(raw) }
        .to_str()
        .map(str::to_owned)
        .map_err(|_| Error::InvalidConfig)
}

fn availability(code: i32) -> Result<Availability, Error> {
    use Unavailable::*;
    Ok(Err(match code {
        0 => return Ok(Ok(())),
        1 => Checking,
        2 => NotAvailable,
        3 => UnsupportedLanguage,
        4 => MissingModel,
        5 => Installing,
        6 => InstallFailed,
        7 => Cooling,
        8 => PermissionRequired,
        9 => Denied,
        10 => Restricted,
        11 => Offline,
        12 => InvalidModel,
        _ => return Err(Error::InvalidConfig),
    }))
}

/// # Safety
/// Strings must be valid C strings. Output points to a writable handle slot.
#[no_mangle]
pub unsafe extern "C" fn voice_core_open(
    run: u64,
    embedded: bool,
    name: *const c_char,
    revision: *const c_char,
    language: *const c_char,
    probe: i32,
    out: *mut *mut VoiceSession,
) -> i32 {
    status((|| {
        let out = unsafe { out.as_mut() }.ok_or(Error::InvalidConfig)?;
        *out = ptr::null_mut();
        let profile = Profile {
            run: u128::from(run),
            engine: Engine {
                name: unsafe { string(name) }?,
                revision: unsafe { string(revision) }?,
                execution: if embedded {
                    Execution::Embedded
                } else {
                    Execution::SystemOffline
                },
            },
            language: unsafe { string(language) }?,
            remote: RemoteAccess::Denied,
            max_queued: 1,
        };
        let (adapter, commands) = HostAdapter::channel(&profile, availability(probe)?);
        let core = Session::new(profile, adapter, Segmentation::default())?;
        *out = Box::into_raw(Box::new(VoiceSession {
            core,
            commands,
            active: None,
        }));
        Ok(())
    })())
}

/// # Safety
/// The handle is null or a live result of voice_core_open. Release exactly once.
#[no_mangle]
pub unsafe extern "C" fn voice_core_close(handle: *mut VoiceSession) {
    if !handle.is_null() {
        drop(unsafe { Box::from_raw(handle) });
    }
}

/// # Safety
/// The handle is exclusive and the input contains count readable signed samples.
#[no_mangle]
pub unsafe extern "C" fn voice_core_push(
    handle: *mut VoiceSession,
    first: u64,
    samples: *const i16,
    count: usize,
) -> i32 {
    status((|| {
        if samples.is_null() || count == 0 {
            return Err(Error::InvalidRange);
        }
        if count > MAX_BLOCK {
            return Err(Error::TooLarge);
        }
        let owner = unsafe { handle.as_mut() }.ok_or(Error::Closed)?;
        owner
            .core
            .push(first, unsafe { slice::from_raw_parts(samples, count) })?;
        Ok(())
    })())
}

/// # Safety
/// The handle must be live and exclusive.
#[no_mangle]
pub unsafe extern "C" fn voice_core_seal(handle: *mut VoiceSession) -> i32 {
    status(
        unsafe { handle.as_mut() }
            .ok_or(Error::Closed)
            .and_then(|s| s.core.seal().map(|_| ())),
    )
}

/// # Safety
/// The handle is exclusive and out is writable. The view expires on the next call.
#[no_mangle]
pub unsafe extern "C" fn voice_core_next(handle: *mut VoiceSession, out: *mut VoiceWindow) -> i32 {
    status((|| {
        let owner = unsafe { handle.as_mut() }.ok_or(Error::Closed)?;
        let out = unsafe { out.as_mut() }.ok_or(Error::InvalidConfig)?;
        *out = VoiceWindow {
            sequence: 0,
            first_sample: 0,
            samples: ptr::null(),
            count: 0,
        };
        if owner.active.is_some() {
            return Err(Error::Unresolved);
        }
        if owner.core.dispatch()?.is_none() {
            return Ok(());
        }
        let Command::Start(request) = owner.commands.try_recv().map_err(|_| Error::Closed)? else {
            return Err(Error::Closed);
        };
        let info = request.window.info();
        let pcm = request.window.pcm();
        *out = VoiceWindow {
            sequence: info.sequence.get(),
            first_sample: info.samples.start,
            samples: pcm.as_ptr(),
            count: pcm.len(),
        };
        owner.active = Some(request);
        Ok(())
    })())
}

/// # Safety
/// The handle is exclusive. Name and revision are C strings. Text is length UTF-8 bytes.
#[no_mangle]
pub unsafe extern "C" fn voice_core_resolve(
    handle: *mut VoiceSession,
    sequence: u64,
    name: *const c_char,
    revision: *const c_char,
    code: i32,
    text: *const u8,
    length: usize,
) -> i32 {
    status((|| {
        let owner = unsafe { handle.as_mut() }.ok_or(Error::Closed)?;
        let active = owner.active.as_ref().ok_or(Error::Stale)?;
        if active.attempt.job.sequence.get() != sequence {
            return Err(Error::Stale);
        }
        let mut engine = active.engine.clone();
        engine.name = unsafe { string(name) }?;
        engine.revision = unsafe { string(revision) }?;
        let update = match code {
            0 => {
                if text.is_null() || length == 0 {
                    return Err(Error::InvalidResult);
                }
                if length > isize::MAX as usize {
                    return Err(Error::TooLarge);
                }
                let bytes = unsafe { slice::from_raw_parts(text, length) };
                Update::Final(Transcript::plain(
                    str::from_utf8(bytes).map_err(|_| Error::InvalidResult)?,
                ))
            }
            3 => Update::Failed(Failure::UnsupportedLanguage),
            4 => Update::Failed(Failure::MissingModel),
            9 => Update::Failed(Failure::Permission),
            20 => Update::Failed(Failure::Provider),
            21 => Update::Failed(Failure::NoResult),
            22 => Update::Failed(Failure::TimedOut),
            23 => Update::Failed(Failure::InvalidAudio),
            _ => return Err(Error::InvalidConfig),
        };
        let event = owner.core.accept(Response {
            attempt: active.attempt,
            engine,
            update,
        })?;
        owner.active = None;
        match event {
            Event::Committed(_) => Ok(()),
            // An empty answer fails just this window. Keep later speech reachable
            // even if the current window contains a long pause.
            Event::Failed(attempt, Failure::NoResult) => {
                owner.core.mark_missing(attempt).map(|_| ())
            }
            Event::Failed(_, _) => {
                owner.core.cancel();
                Ok(())
            }
            _ => Err(Error::Unresolved),
        }
    })())
}

#[no_mangle]
pub extern "C" fn voice_core_due(
    units: usize,
    oldest: u64,
    now: u64,
    stopped: bool,
    threshold: usize,
    delay_ms: u64,
) -> u64 {
    let policy = DeliveryPolicy {
        delay_ms,
        trigger_units: threshold,
        max_parts: usize::MAX,
        max_units: usize::MAX,
    };
    match policy.schedule(
        units,
        (oldest != u64::MAX).then_some(oldest),
        false,
        stopped,
        now,
    ) {
        Ok(Schedule::Send(_)) => 0,
        Ok(Schedule::WaitUntil(due)) => due,
        _ => u64::MAX,
    }
}

#[no_mangle]
pub extern "C" fn voice_live_open() -> *mut live::Live {
    Box::into_raw(Box::<live::Live>::default())
}

#[no_mangle]
pub unsafe extern "C" fn voice_live_push(
    state: *mut live::Live,
    samples: *const i16,
    count: usize,
    probability: f32,
) -> u32 {
    if samples.is_null() || count == 0 || count > MAX_BLOCK {
        return 0;
    }
    let Some(state) = (unsafe { state.as_mut() }) else {
        return 0;
    };
    state.push(
        unsafe { slice::from_raw_parts(samples, count) },
        Some(probability),
    )
}

#[no_mangle]
pub unsafe extern "C" fn voice_live_close(state: *mut live::Live) {
    if !state.is_null() {
        drop(unsafe { Box::from_raw(state) });
    }
}
