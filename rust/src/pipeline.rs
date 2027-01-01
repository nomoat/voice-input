use crate::{Error, SampleRange, Segmentation, Segmenter, Window, WindowInfo};
use std::collections::VecDeque;
use std::num::NonZeroU64;
use std::sync::mpsc;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Execution {
    Embedded,
    SystemOffline,
    Remote,
    /// Previously captured outcomes, with no live model or service.
    Recorded,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Engine {
    pub name: String,
    pub revision: String,
    pub execution: Execution,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RemoteAccess {
    #[default]
    Denied,
    AuthorizedAtCapture,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct JobId {
    pub run: u128,
    pub sequence: NonZeroU64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Attempt {
    pub job: JobId,
    pub number: u32,
}

#[derive(Clone)]
pub struct Request {
    pub attempt: Attempt,
    pub engine: Engine,
    pub language: String,
    pub window: Window,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i32)]
pub enum Unavailable {
    Checking = 1,
    NotAvailable = 2,
    UnsupportedLanguage = 3,
    MissingModel = 4,
    Installing = 5,
    InstallFailed = 6,
    Cooling = 7,
    PermissionRequired = 8,
    Denied = 9,
    Restricted = 10,
    Offline = 11,
    InvalidModel = 12,
}

pub type Availability = Result<(), Unavailable>;

pub trait Recognizer {
    fn engine(&self) -> Engine;
    /// Inspect cached capabilities for this language without starting work, prompting
    /// for permissions, installing assets or sending any audio.
    fn availability(&self, language: &str) -> Availability;
    /// Enqueue without blocking. Err means no worker received the request.
    /// After handoff, report failures or ambiguous outcomes through Response.
    fn start(&mut self, request: Request) -> Result<(), Error>;
    fn cancel(&mut self, attempt: Attempt);
}

impl<R: Recognizer + ?Sized> Recognizer for Box<R> {
    fn engine(&self) -> Engine {
        (**self).engine()
    }
    fn availability(&self, language: &str) -> Availability {
        (**self).availability(language)
    }
    fn start(&mut self, request: Request) -> Result<(), Error> {
        (**self).start(request)
    }
    fn cancel(&mut self, attempt: Attempt) {
        (**self).cancel(attempt)
    }
}

pub enum Command {
    Start(Request),
    Cancel(Attempt),
}

/// Pull commands from a serial host worker. The host returns results via Session::accept.
pub struct HostAdapter {
    engine: Engine,
    language: String,
    availability: Availability,
    sender: mpsc::Sender<Command>,
}

impl HostAdapter {
    pub fn channel(
        profile: &Profile,
        availability: Availability,
    ) -> (Self, mpsc::Receiver<Command>) {
        let (sender, receiver) = mpsc::channel();
        (
            Self {
                engine: profile.engine.clone(),
                language: profile.language.clone(),
                availability,
                sender,
            },
            receiver,
        )
    }
}

impl Recognizer for HostAdapter {
    fn engine(&self) -> Engine {
        self.engine.clone()
    }

    fn availability(&self, language: &str) -> Availability {
        if self.language == language {
            self.availability
        } else {
            Err(Unavailable::UnsupportedLanguage)
        }
    }

    fn start(&mut self, request: Request) -> Result<(), Error> {
        self.sender
            .send(Command::Start(request))
            .map_err(|_| Error::Closed)
    }

    fn cancel(&mut self, attempt: Attempt) {
        let _ = self.sender.send(Command::Cancel(attempt));
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Precision {
    Window,
    Line,
    Word,
}

#[derive(Clone, PartialEq, Eq)]
pub struct Span {
    pub samples: SampleRange,
    pub text: String,
}

#[derive(Clone, PartialEq, Eq)]
pub struct Transcript {
    pub text: String,
    pub precision: Precision,
    pub spans: Vec<Span>,
}

impl Transcript {
    pub fn plain(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            precision: Precision::Window,
            spans: Vec::new(),
        }
    }

    fn project(mut self, window: SampleRange) -> Result<Self, Error> {
        if self.text.trim().is_empty() {
            return Err(Error::InvalidResult);
        }
        if self.precision == Precision::Window {
            if !self.spans.is_empty() {
                return Err(Error::InvalidResult);
            }
            self.spans.push(Span {
                samples: window,
                text: self.text.clone(),
            });
        } else {
            if self.spans.is_empty() {
                return Err(Error::InvalidResult);
            }
            let mut last_start = 0;
            for span in &mut self.spans {
                if span.text.trim().is_empty() || span.samples.start < last_start {
                    return Err(Error::InvalidResult);
                }
                last_start = span.samples.start;
                span.samples = window.project(span.samples)?;
            }
        }
        Ok(self)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i32)]
pub enum Failure {
    MissingModel = 4,
    UnsupportedLanguage = 3,
    Permission = 9,
    Provider = 20,
    NoResult = 21,
    TimedOut = 22,
    InvalidAudio = 23,
}

pub enum Update {
    Partial {
        revision: u64,
        transcript: Transcript,
    },
    Final(Transcript),
    Silence,
    Failed(Failure),
    UnknownOutcome,
}

pub struct Response {
    pub attempt: Attempt,
    pub engine: Engine,
    pub update: Update,
}

#[derive(Clone, PartialEq, Eq)]
pub enum Content {
    Speech(Transcript),
    Silence,
    Missing(Failure),
}

#[derive(Clone, PartialEq, Eq)]
pub struct Commit {
    pub attempt: Attempt,
    pub engine: Engine,
    pub language: String,
    pub window: WindowInfo,
    pub content: Content,
}

pub enum Event {
    Draft {
        attempt: Attempt,
        revision: u64,
        transcript: Transcript,
    },
    Committed(Commit),
    Failed(Attempt, Failure),
    Reconcile(Attempt),
}

#[derive(Clone)]
pub struct Profile {
    pub run: u128,
    pub language: String,
    pub engine: Engine,
    pub remote: RemoteAccess,
    pub max_queued: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Ready,
    Active(Attempt, u64),
    Failed(Attempt, Failure),
    Closed,
}

pub struct Session<R: Recognizer> {
    profile: Profile,
    provider: R,
    segmenter: Option<Segmenter>,
    queue: VecDeque<Window>,
    state: State,
    attempts: u32,
    next_sequence: NonZeroU64,
    next_position: u64,
    input_ended: bool,
}

impl<R: Recognizer> Session<R> {
    pub fn new(profile: Profile, provider: R, segmentation: Segmentation) -> Result<Self, Error> {
        let mut session = Self::for_windows(profile, provider, NonZeroU64::MIN)?;
        session.segmenter = Some(Segmenter::new(segmentation, 0, session.next_sequence)?);
        Ok(session)
    }

    pub fn for_windows(
        profile: Profile,
        provider: R,
        first_sequence: NonZeroU64,
    ) -> Result<Self, Error> {
        if profile.run == 0
            || profile.language.trim().is_empty()
            || profile.max_queued == 0
            || profile.engine.name.trim().is_empty()
            || profile.engine.revision.trim().is_empty()
        {
            return Err(Error::InvalidConfig);
        }
        if profile.engine.execution == Execution::Remote
            && profile.remote != RemoteAccess::AuthorizedAtCapture
        {
            return Err(Error::NotPermitted);
        }
        if provider.engine() != profile.engine {
            return Err(Error::WrongProvider);
        }
        provider
            .availability(&profile.language)
            .map_err(Error::Unavailable)?;
        Ok(Self {
            profile,
            provider,
            segmenter: None,
            queue: VecDeque::new(),
            state: State::Ready,
            attempts: 0,
            next_sequence: first_sequence,
            next_position: 0,
            input_ended: false,
        })
    }

    fn check_input(&self) -> Result<(), Error> {
        if self.state == State::Closed || self.input_ended {
            return Err(Error::Closed);
        }
        if self.queue.len() >= self.profile.max_queued {
            return Err(Error::Backpressure);
        }
        Ok(())
    }

    fn enqueue(&mut self, window: Window) -> Result<WindowInfo, Error> {
        let info = window.info();
        if info.sequence != self.next_sequence || info.samples.start < self.next_position {
            return Err(Error::OutOfOrder);
        }
        self.next_sequence = info.sequence.checked_add(1).ok_or(Error::InvalidRange)?;
        self.next_position = info.samples.end;
        self.queue.push_back(window);
        Ok(info)
    }

    pub fn push(&mut self, first_sample: u64, pcm: &[i16]) -> Result<Option<WindowInfo>, Error> {
        self.check_input()?;
        let window = self
            .segmenter
            .as_mut()
            .ok_or(Error::InvalidConfig)?
            .push(first_sample, pcm)?;
        window.map(|w| self.enqueue(w)).transpose()
    }

    pub fn gap(&mut self, resume_at: u64) -> Result<Option<WindowInfo>, Error> {
        self.check_input()?;
        let window = self
            .segmenter
            .as_mut()
            .ok_or(Error::InvalidConfig)?
            .discontinuity(resume_at)?;
        window.map(|w| self.enqueue(w)).transpose()
    }

    pub fn submit_window(&mut self, window: &Window) -> Result<WindowInfo, Error> {
        self.check_input()?;
        if self.segmenter.is_some() {
            return Err(Error::InvalidConfig);
        }
        self.enqueue(window.clone())
    }

    pub fn seal(&mut self) -> Result<Option<WindowInfo>, Error> {
        if self.input_ended || self.state == State::Closed {
            return Err(Error::Closed);
        }
        if self.segmenter.as_ref().is_some_and(Segmenter::has_tail) {
            self.check_input()?;
        }
        let tail = self
            .segmenter
            .take()
            .map(Segmenter::finish)
            .transpose()?
            .flatten();
        self.input_ended = true;
        tail.map(|w| self.enqueue(w)).transpose()
    }

    pub fn drained(&self) -> bool {
        self.input_ended && self.queue.is_empty() && self.state != State::Closed
    }

    pub fn dispatch(&mut self) -> Result<Option<Attempt>, Error> {
        if self.state == State::Closed {
            return Err(Error::Closed);
        }
        if self.state != State::Ready {
            return Ok(None);
        }
        let Some(window) = self.queue.front() else {
            return Ok(None);
        };
        if self.provider.engine() != self.profile.engine {
            return Err(Error::WrongProvider);
        }
        self.provider
            .availability(&self.profile.language)
            .map_err(Error::Unavailable)?;
        self.attempts = self.attempts.checked_add(1).ok_or(Error::InvalidRange)?;
        let attempt = Attempt {
            job: JobId {
                run: self.profile.run,
                sequence: window.info().sequence,
            },
            number: self.attempts,
        };
        self.provider.start(Request {
            attempt,
            window: window.clone(),
            engine: self.profile.engine.clone(),
            language: self.profile.language.clone(),
        })?;
        self.state = State::Active(attempt, 0);
        Ok(Some(attempt))
    }

    pub fn accept(&mut self, response: Response) -> Result<Event, Error> {
        let State::Active(attempt, previous) = self.state else {
            return Err(Error::Stale);
        };
        if response.attempt != attempt {
            return Err(Error::Stale);
        }
        if response.engine != self.profile.engine {
            return Err(Error::WrongProvider);
        }
        let range = self.queue.front().ok_or(Error::Stale)?.info().samples;
        match response.update {
            Update::Partial {
                revision,
                transcript,
            } => {
                if revision <= previous {
                    return Err(Error::Stale);
                }
                let transcript = transcript.project(range)?;
                self.state = State::Active(attempt, revision);
                Ok(Event::Draft {
                    attempt,
                    revision,
                    transcript,
                })
            }
            Update::Final(result) => self.commit(attempt, Content::Speech(result.project(range)?)),
            Update::Silence => self.commit(attempt, Content::Silence),
            Update::UnknownOutcome => Ok(Event::Reconcile(attempt)),
            Update::Failed(failure) => {
                self.state = State::Failed(attempt, failure);
                Ok(Event::Failed(attempt, failure))
            }
        }
    }

    pub fn retry(&mut self, failed: Attempt) -> Result<(), Error> {
        if !matches!(self.state, State::Failed(id, _) if id == failed) {
            return Err(Error::Unresolved);
        }
        self.state = State::Ready;
        Ok(())
    }

    pub fn mark_missing(&mut self, failed: Attempt) -> Result<Event, Error> {
        let State::Failed(id, failure) = self.state else {
            return Err(Error::Unresolved);
        };
        if id != failed {
            return Err(Error::Stale);
        }
        self.commit(failed, Content::Missing(failure))
    }

    fn commit(&mut self, attempt: Attempt, content: Content) -> Result<Event, Error> {
        let window = self.queue.pop_front().ok_or(Error::Stale)?.info();
        self.attempts = 0;
        self.state = State::Ready;
        Ok(Event::Committed(Commit {
            attempt,
            window,
            engine: self.profile.engine.clone(),
            language: self.profile.language.clone(),
            content,
        }))
    }

    pub fn revoke_remote(&mut self) {
        self.profile.remote = RemoteAccess::Denied;
        if self.profile.engine.execution == Execution::Remote {
            self.cancel();
        }
    }

    pub fn cancel(&mut self) {
        let previous = std::mem::replace(&mut self.state, State::Closed);
        if let State::Active(id, _) = previous {
            self.provider.cancel(id);
        }
        self.queue.clear();
        self.segmenter = None;
    }
}

impl<R: Recognizer> Drop for Session<R> {
    fn drop(&mut self) {
        self.cancel();
    }
}
