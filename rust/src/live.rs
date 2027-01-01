use crate::SAMPLE_RATE;

pub const PREVIEW: u32 = 1;
pub const REFINE: u32 = 2;
pub const SEAL: u32 = 4;
pub const SPEAKING: u32 = 8;

const MS: u64 = SAMPLE_RATE / 1_000;
const PREVIEW_INTERVAL: u64 = 320 * MS;
const REFINE_PAUSE: u64 = 320 * MS;
const END_PAUSE: u64 = 1_120 * MS;
const LIMIT: u64 = 30 * SAMPLE_RATE;

#[derive(Debug, Default)]
pub struct Live {
    length: u64,
    since_preview: u64,
    voiced: u64,
    quiet: u64,
    speaking: bool,
    refined: bool,
}

impl Live {
    pub fn push(&mut self, pcm: &[i16], probability: Option<f32>) -> u32 {
        if pcm.is_empty() {
            return 0;
        }
        let n = pcm.len() as u64;
        let speech = match probability.filter(|p| (0.0..=1.0).contains(p)) {
            Some(p) => p >= if self.speaking { 0.35 } else { 0.55 },
            None => {
                let power = pcm.iter().map(|&x| i64::from(x).pow(2) as u64).sum::<u64>();
                let threshold: u64 = if self.speaking { 200 } else { 320 };
                power >= threshold * threshold * n
            }
        };
        self.length += n;
        self.since_preview += n;
        if speech {
            self.voiced += n;
            self.quiet = 0;
            self.refined = false;
            self.speaking = true;
        } else {
            self.quiet += n;
            if self.quiet >= 128 * MS {
                self.speaking = false;
            }
        }

        let mut flags = if self.speaking { SPEAKING } else { 0 };
        if self.since_preview >= PREVIEW_INTERVAL {
            self.since_preview %= PREVIEW_INTERVAL;
            flags |= PREVIEW;
        }
        if self.voiced >= 64 * MS && self.quiet >= REFINE_PAUSE && !self.refined {
            self.refined = true;
            flags |= REFINE;
        }
        let pause = if self.length >= 20 * SAMPLE_RATE {
            512 * MS
        } else {
            END_PAUSE
        };
        if self.length >= LIMIT || (self.refined && self.quiet >= pause) {
            flags |= SEAL;
            *self = Self::default();
        }
        flags
    }
}
