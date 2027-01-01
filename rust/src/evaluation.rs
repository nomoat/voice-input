//! In-memory comparison of runs on identical normalized audio.
//! No clock, file, provider, telemetry or network is opened by this module.

use crate::{
    Command, Commit, Content, Engine, Error, Event, HostAdapter, Profile, Request, Response,
    Session, Window, SAMPLE_RATE,
};
use std::time::Duration;

pub struct Observation {
    pub input: Window,
    pub result: Commit,
    /// Include all attempts. Omit for recorded answers.
    pub elapsed: Option<Duration>,
}

#[derive(Default)]
pub struct Run {
    observations: Vec<Observation>,
}

impl Run {
    pub fn observations(&self) -> &[Observation] {
        &self.observations
    }

    pub fn score(&self, reference: Option<&[Reference<'_>]>) -> Result<Score, Error> {
        if self.observations.is_empty() {
            return Err(Error::MismatchedInput);
        }
        if let Some(reference) = reference {
            if reference.len() != self.observations.len()
                || reference
                    .iter()
                    .zip(&self.observations)
                    .any(|(r, obs)| !same_input(r.window, &obs.input))
            {
                return Err(Error::MismatchedInput);
            }
        }
        Ok(score(self, reference))
    }

    /// For asynchronous adapters, keep the actual request until the final commit.
    pub fn record(
        &mut self,
        request: &Request,
        result: Commit,
        elapsed: Option<Duration>,
    ) -> Result<(), Error> {
        if request.attempt != result.attempt
            || result.window != request.window.info()
            || result.window.sequence != result.attempt.job.sequence
        {
            return Err(Error::Stale);
        }
        if result.engine != request.engine || result.language != request.language {
            return Err(Error::WrongProvider);
        }
        if let Some(last) = self.observations.last() {
            let prev = &last.result;
            if prev.attempt.job.run != result.attempt.job.run
                || prev.engine != result.engine
                || prev.language != result.language
            {
                return Err(Error::WrongProvider);
            }
            if prev.window.sequence.checked_add(1) != Some(result.window.sequence)
                || prev.window.samples.end > result.window.samples.start
            {
                return Err(Error::OutOfOrder);
            }
        }
        self.observations.push(Observation {
            input: request.window.clone(),
            result,
            elapsed,
        });
        Ok(())
    }
}

/// Drive a synchronous recognizer or recorded response through the same session contract.
/// The callback supplies a definitive result for each request. Confirmed failures count as
/// missing. An ambiguous response stops the run without silently retrying.
pub fn replay(
    profile: Profile,
    windows: &[Window],
    mut answer: impl FnMut(&Request) -> Response,
) -> Result<Run, Error> {
    let first = windows.first().ok_or(Error::InvalidRange)?.info().sequence;
    let (adapter, commands) = HostAdapter::channel(profile.engine.clone());
    let mut session = Session::for_windows(profile, adapter, first)?;
    let mut run = Run::default();
    for window in windows {
        session.submit_window(window)?;
        session.dispatch()?.ok_or(Error::Unresolved)?;
        let Command::Start(request) = commands.try_recv().map_err(|_| Error::Closed)? else {
            return Err(Error::Closed);
        };
        let mut event = session.accept(answer(&request))?;
        if let Event::Failed(id, _) = event {
            event = session.mark_missing(id)?;
        }
        let Event::Committed(result) = event else {
            return Err(Error::Unresolved);
        };
        run.record(&request, result, None)?;
    }
    session.seal()?;
    Ok(run)
}

#[derive(Clone, Copy)]
pub struct Reference<'a> {
    pub window: &'a Window,
    /// An empty reference marks known silence. Missing ground truth uses None.
    pub text: &'a str,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Edits {
    pub errors: u64,
    pub reference_units: u64,
}

impl Edits {
    pub fn rate(self) -> Option<f64> {
        (self.reference_units != 0).then(|| self.errors as f64 / self.reference_units as f64)
    }

    fn add<T: Eq>(&mut self, reference: Vec<T>, output: Vec<T>) {
        self.reference_units += reference.len() as u64;
        self.errors += distance(&reference, &output) as u64;
    }
}

fn distance<T: Eq>(left: &[T], right: &[T]) -> usize {
    let (short, long) = if left.len() <= right.len() {
        (left, right)
    } else {
        (right, left)
    };
    let mut row: Vec<_> = (0..=short.len()).collect();
    for (i, item) in long.iter().enumerate() {
        let mut diagonal = row[0];
        row[0] = i + 1;
        for (j, other) in short.iter().enumerate() {
            let old = row[j + 1];
            row[j + 1] = (diagonal + usize::from(item != other)).min(1 + old.min(row[j]));
            diagonal = old;
        }
    }
    row[short.len()]
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Accuracy {
    pub characters: Edits,
    pub words: Edits,
}

impl Accuracy {
    /// Unicode scalar values and whitespace-delimited words. No case or punctuation folding.
    pub fn add(&mut self, reference: &str, output: &str) {
        self.characters
            .add(reference.chars().collect(), output.chars().collect());
        self.words.add(
            reference.split_whitespace().collect(),
            output.split_whitespace().collect(),
        );
    }
}

#[derive(Debug)]
pub struct Score {
    pub engine: Engine,
    pub missing: usize,
    pub silence: usize,
    pub retries: u64,
    pub accuracy: Option<Accuracy>,
    /// Total observed recognition time divided by audio duration, excluding gaps.
    pub real_time_factor: Option<f64>,
}

#[derive(Debug)]
pub struct Comparison {
    pub windows: usize,
    pub disagreements: usize,
    pub left: Score,
    pub right: Score,
}

fn same_input(a: &Window, b: &Window) -> bool {
    a.info() == b.info() && a.pcm() == b.pcm()
}

fn text(content: &Content) -> &str {
    match content {
        Content::Speech(t) => &t.text,
        Content::Missing(_) | Content::Silence => "",
    }
}

fn score(run: &Run, reference: Option<&[Reference<'_>]>) -> Score {
    let mut score = Score {
        engine: run.observations[0].result.engine.clone(),
        missing: 0,
        silence: 0,
        retries: 0,
        accuracy: reference.map(|_| Accuracy::default()),
        real_time_factor: None,
    };
    let mut samples = 0_u64;
    let mut elapsed = Some(Duration::ZERO);
    for (index, obs) in run.observations.iter().enumerate() {
        let result = &obs.result;
        samples += obs.input.pcm().len() as u64;
        elapsed = elapsed.and_then(|d| d.checked_add(obs.elapsed?));
        score.retries += u64::from(result.attempt.number.saturating_sub(1));
        score.missing += usize::from(matches!(result.content, Content::Missing(_)));
        score.silence += usize::from(matches!(result.content, Content::Silence));
        if let (Some(expected), Some(accuracy)) = (reference, &mut score.accuracy) {
            accuracy.add(expected[index].text, text(&result.content));
        }
    }
    score.real_time_factor = elapsed.map(|d| d.as_secs_f64() * SAMPLE_RATE as f64 / samples as f64);
    score
}

/// Check every window before computing any scores. Keep track of failed windows even if
/// the reference is empty. Differences in timing precision alone do not change text agreement.
pub fn compare(
    left: &Run,
    right: &Run,
    reference: Option<&[Reference<'_>]>,
) -> Result<Comparison, Error> {
    let windows = left.observations.len();
    if windows == 0
        || right.observations.len() != windows
        || reference.is_some_and(|r| r.len() != windows)
    {
        return Err(Error::MismatchedInput);
    }
    let mut disagreements = 0;
    for (i, (a, b)) in left
        .observations
        .iter()
        .zip(&right.observations)
        .enumerate()
    {
        if a.result.language != b.result.language
            || !same_input(&a.input, &b.input)
            || reference.is_some_and(|r| !same_input(&a.input, r[i].window))
        {
            return Err(Error::MismatchedInput);
        }
        let (a, b) = (&a.result.content, &b.result.content);
        if std::mem::discriminant(a) != std::mem::discriminant(b) || text(a) != text(b) {
            disagreements += 1;
        }
    }
    Ok(Comparison {
        windows,
        disagreements,
        left: score(left, reference),
        right: score(right, reference),
    })
}
