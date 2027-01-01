use crate::Error;
use std::num::NonZeroU64;
use std::sync::Arc;

pub const SAMPLE_RATE: u64 = 16_000;
pub const MAX_BLOCK: usize = 1_600;
const STEP: usize = 320;
const SAMPLES_PER_MS: u64 = SAMPLE_RATE / 1000;

/// Capture time of the first normalized sample in a continuous recording epoch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ClockAnchor {
    pub first_sample: u64,
    pub unix_ms: i64,
}

impl ClockAnchor {
    /// Round outwards for display. Exact comparisons should use sample positions.
    pub fn times(self, range: SampleRange) -> Result<std::ops::Range<i64>, Error> {
        if !range.is_valid() || range.start < self.first_sample {
            return Err(Error::InvalidRange);
        }
        let start = (range.start - self.first_sample) / SAMPLES_PER_MS;
        let end = (range.end - self.first_sample).div_ceil(SAMPLES_PER_MS);
        let at = |ms: u64| {
            self.unix_ms
                .checked_add_unsigned(ms)
                .ok_or(Error::InvalidRange)
        };
        Ok(at(start)?..at(end)?)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SampleRange {
    pub start: u64,
    pub end: u64,
}

impl SampleRange {
    pub fn is_valid(self) -> bool {
        self.start < self.end
    }

    pub fn start_ms(self) -> u64 {
        self.start / SAMPLES_PER_MS
    }

    pub fn end_ms(self) -> u64 {
        self.end.div_ceil(SAMPLES_PER_MS)
    }

    pub(crate) fn project(self, relative: Self) -> Result<Self, Error> {
        if !self.is_valid() || !relative.is_valid() || relative.end > self.end - self.start {
            return Err(Error::InvalidRange);
        }
        Ok(Self {
            start: self.start + relative.start,
            end: self.start + relative.end,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Boundary {
    Pause,
    Limit,
    Discontinuity,
    End,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WindowInfo {
    pub sequence: NonZeroU64,
    pub samples: SampleRange,
    pub reason: Boundary,
}

#[derive(Clone)]
pub struct Window {
    info: WindowInfo,
    audio: Arc<[i16]>,
}

impl Window {
    pub fn from_archive(info: WindowInfo, audio: Arc<[i16]>) -> Result<Self, Error> {
        if !info.samples.is_valid() || info.samples.end - info.samples.start != audio.len() as u64 {
            return Err(Error::InvalidRange);
        }
        Ok(Self { info, audio })
    }

    pub fn info(&self) -> WindowInfo {
        self.info
    }

    pub fn pcm(&self) -> &[i16] {
        &self.audio
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Segmentation {
    pub min_ms: u32,
    pub max_ms: u32,
    pub pause_ms: u32,
    pub quiet_rms: u16,
}

impl Default for Segmentation {
    fn default() -> Self {
        Self {
            min_ms: 20_000,
            max_ms: 60_000,
            pause_ms: 1_500,
            quiet_rms: 200,
        }
    }
}

pub struct Segmenter {
    policy: Segmentation,
    start: u64,
    next: u64,
    sequence: NonZeroU64,
    pending: Vec<i16>,
    quiet: usize,
}

impl Segmenter {
    pub fn new(
        policy: Segmentation,
        first_sample: u64,
        sequence: NonZeroU64,
    ) -> Result<Self, Error> {
        if policy.min_ms < 100
            || policy.max_ms < policy.min_ms
            || policy.max_ms > 300_000
            || policy.pause_ms == 0
            || policy.pause_ms > policy.max_ms
            || [policy.min_ms, policy.max_ms, policy.pause_ms]
                .iter()
                .any(|ms| ms % 20 != 0)
            || policy.quiet_rms > 32_768
        {
            return Err(Error::InvalidConfig);
        }
        Ok(Self {
            policy,
            start: first_sample,
            next: first_sample,
            sequence,
            pending: Vec::new(),
            quiet: 0,
        })
    }

    pub fn next_sample(&self) -> u64 {
        self.next
    }

    pub fn has_tail(&self) -> bool {
        !self.pending.is_empty()
    }

    pub fn push(&mut self, first_sample: u64, pcm: &[i16]) -> Result<Option<Window>, Error> {
        if first_sample != self.next {
            return Err(Error::Position {
                expected: self.next,
            });
        }
        if pcm.len() > MAX_BLOCK {
            return Err(Error::TooLarge);
        }
        if self.next.checked_add(pcm.len() as u64).is_none() || self.sequence.get() == u64::MAX {
            return Err(Error::InvalidRange);
        }
        let mut window = None;
        for &sample in pcm {
            self.pending.push(sample);
            self.next += 1;
            let len = self.pending.len();
            if len % STEP != 0 {
                continue;
            }
            let power: i64 = self.pending[len - STEP..]
                .iter()
                .map(|&x| i64::from(x).pow(2))
                .sum();
            let threshold = i64::from(self.policy.quiet_rms).pow(2) * STEP as i64;
            self.quiet = if power < threshold {
                self.quiet + STEP
            } else {
                0
            };
            let elapsed_ms = len / SAMPLES_PER_MS as usize;
            if elapsed_ms >= self.policy.max_ms as usize {
                window = self.flush(Boundary::Limit)?;
            } else if elapsed_ms >= self.policy.min_ms as usize
                && self.quiet / SAMPLES_PER_MS as usize >= self.policy.pause_ms as usize
            {
                window = self.flush(Boundary::Pause)?;
            }
        }
        Ok(window)
    }

    pub fn discontinuity(&mut self, resume_at: u64) -> Result<Option<Window>, Error> {
        if resume_at < self.next {
            return Err(Error::Position {
                expected: self.next,
            });
        }
        let window = self.flush(Boundary::Discontinuity)?;
        self.next = resume_at;
        self.start = resume_at;
        Ok(window)
    }

    pub fn finish(mut self) -> Result<Option<Window>, Error> {
        self.flush(Boundary::End)
    }

    fn flush(&mut self, reason: Boundary) -> Result<Option<Window>, Error> {
        if self.pending.is_empty() {
            return Ok(None);
        }
        let sequence = self.sequence;
        self.sequence = sequence.checked_add(1).ok_or(Error::InvalidRange)?;
        let samples = SampleRange {
            start: self.start,
            end: self.next,
        };
        let audio = std::mem::take(&mut self.pending).into();
        self.start = self.next;
        self.quiet = 0;
        Ok(Some(Window {
            info: WindowInfo {
                sequence,
                samples,
                reason,
            },
            audio,
        }))
    }
}
