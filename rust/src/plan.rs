use crate::{Commit, Content, Error, SampleRange};

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Passage<'a> {
    pub sequence: u64,
    pub samples: SampleRange,
    pub text: &'a str,
    pub missing: bool,
    pub available_ms: u64,
}

impl<'a> Passage<'a> {
    pub fn from_commit(commit: &'a Commit, available_ms: u64) -> Self {
        Self {
            sequence: commit.window.sequence.get(),
            samples: commit.window.samples,
            text: match &commit.content {
                Content::Speech(transcript) => &transcript.text,
                Content::Missing(_) | Content::Silence => "",
            },
            missing: matches!(commit.content, Content::Missing(_)),
            available_ms,
        }
    }

    pub fn units(self) -> usize {
        if self.text.trim().is_empty() {
            0
        } else {
            self.text.encode_utf16().count()
        }
    }
}

#[derive(Clone, Copy)]
pub struct Pending<'a> {
    pub through: u64,
    pub last_sequence: Option<u64>,
    pub passages: &'a [Passage<'a>],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trigger {
    Deadline,
    Size,
    Burst,
    Capacity,
    Stop,
    Complete,
}

#[derive(Clone, Copy)]
pub enum Delivery<'a> {
    Idle,
    WaitUntil(u64),
    Append {
        fresh: &'a [Passage<'a>],
        trigger: Trigger,
    },
    Seal {
        last_sequence: u64,
    },
}

#[derive(Debug, Clone, Copy)]
pub struct DeliveryPolicy {
    pub delay_ms: u64,
    pub trigger_units: usize,
    pub max_parts: usize,
    pub max_units: usize,
}

#[derive(Debug, Clone, Copy)]
pub struct SummaryPolicy {
    pub first_ms: u64,
    pub live_ms: u64,
    pub burst_ms: u64,
    pub burst_units: usize,
    pub max_fresh_units: usize,
    pub max_chapters: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SummaryKind {
    Excerpt,
    Combine,
    Final,
}

#[derive(Clone, Copy)]
pub struct Chapter<'a> {
    pub through: u64,
    pub id: &'a str,
}

#[derive(Clone, Copy)]
pub struct SummaryInput<'a> {
    pub kind: SummaryKind,
    pub fresh: &'a [Passage<'a>],
    pub previous: &'a [Chapter<'a>],
    pub through: u64,
    pub fresh_units: usize,
    pub trigger: Trigger,
}

impl SummaryInput<'_> {
    /// The fresh excerpt only. Keep earlier chapter references separate.
    pub fn fresh_text(&self) -> String {
        let mut text = String::new();
        for p in self.fresh {
            if p.text.trim().is_empty() {
                continue;
            }
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(p.text);
        }
        text
    }
}

#[derive(Clone, Copy)]
pub enum Summary<'a> {
    Idle,
    WaitUntil(u64),
    Advance {
        through: u64,
    },
    Generate(SummaryInput<'a>),
    Finish {
        through: u64,
        reuse: Option<Chapter<'a>>,
    },
}

struct Prefix<'a> {
    fresh: &'a [Passage<'a>],
    through: u64,
    units: usize,
    oldest_ms: Option<u64>,
    full: bool,
}

impl<'a> Pending<'a> {
    fn prefix(
        self,
        max_parts: usize,
        budget: usize,
        separators: bool,
    ) -> Result<Prefix<'a>, Error> {
        if max_parts == 0 || budget == 0 {
            return Err(Error::InvalidConfig);
        }
        if self.last_sequence.is_some_and(|n| self.through > n) {
            return Err(Error::OutOfOrder);
        }
        let mut through = self.through;
        let mut units = 0_usize;
        let mut count = 0;
        let mut oldest_ms = None;
        let mut full = false;
        let mut previous_end = 0;
        for p in self.passages {
            if p.sequence <= through || self.last_sequence.is_some_and(|n| p.sequence > n) {
                return Err(Error::OutOfOrder);
            }
            if p.sequence != through + 1 {
                break;
            }
            if !p.samples.is_valid() || p.samples.start < previous_end {
                return Err(Error::InvalidRange);
            }
            if p.missing && !p.text.is_empty() {
                return Err(Error::InvalidResult);
            }
            let size = p.units();
            let separator = usize::from(separators && size > 0 && units > 0);
            let next = units.saturating_add(size).saturating_add(separator);
            if count == max_parts || next > budget {
                if count == 0 {
                    return Err(Error::BudgetExceeded);
                }
                full = true;
                break;
            }
            if size > 0 {
                oldest_ms = Some(p.available_ms.min(oldest_ms.unwrap_or(u64::MAX)));
            }
            units = next;
            previous_end = p.samples.end;
            through = p.sequence;
            count += 1;
        }
        Ok(Prefix {
            fresh: &self.passages[..count],
            through,
            units,
            oldest_ms,
            full: full || count == max_parts || units == budget,
        })
    }
}

pub fn plan_delivery<'a>(
    pending: Pending<'a>,
    stopped: bool,
    now_ms: u64,
    policy: DeliveryPolicy,
) -> Result<Delivery<'a>, Error> {
    if policy.trigger_units == 0 {
        return Err(Error::InvalidConfig);
    }
    let prefix = pending.prefix(policy.max_parts, policy.max_units, false)?;
    if prefix.fresh.is_empty() {
        return Ok(
            if stopped && pending.last_sequence == Some(pending.through) {
                Delivery::Seal {
                    last_sequence: pending.through,
                }
            } else {
                Delivery::Idle
            },
        );
    }
    Ok(
        match policy.schedule(prefix.units, prefix.oldest_ms, prefix.full, stopped, now_ms)? {
            Schedule::Idle => Delivery::Idle,
            Schedule::WaitUntil(due) => Delivery::WaitUntil(due),
            Schedule::Send(trigger) => Delivery::Append {
                fresh: prefix.fresh,
                trigger,
            },
        },
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Schedule {
    Idle,
    WaitUntil(u64),
    Send(Trigger),
}

impl DeliveryPolicy {
    /// Hosts with a durable queue can supply counters for its contiguous, nonempty
    /// prefix without copying sensitive transcript text across a language boundary.
    pub fn schedule(
        self,
        units: usize,
        oldest_ms: Option<u64>,
        full: bool,
        stopped: bool,
        now_ms: u64,
    ) -> Result<Schedule, Error> {
        if self.trigger_units == 0 || self.max_parts == 0 || self.max_units == 0 {
            return Err(Error::InvalidConfig);
        }
        let trigger = if stopped {
            Trigger::Stop
        } else if full || units >= self.max_units {
            Trigger::Capacity
        } else if units >= self.trigger_units {
            Trigger::Size
        } else if let Some(first) = oldest_ms {
            let due = first.saturating_add(self.delay_ms);
            if now_ms < due {
                return Ok(Schedule::WaitUntil(due));
            }
            Trigger::Deadline
        } else {
            return Ok(Schedule::Idle);
        };
        Ok(Schedule::Send(trigger))
    }
}

pub fn plan_summary<'a>(
    pending: Pending<'a>,
    chapters: &'a [Chapter<'a>],
    now_ms: u64,
    policy: SummaryPolicy,
) -> Result<Summary<'a>, Error> {
    if policy.burst_units == 0 || policy.max_chapters == 0 {
        return Err(Error::InvalidConfig);
    }
    let mut previous = 0;
    for chapter in chapters {
        if chapter.through <= previous || chapter.through > pending.through || chapter.id.is_empty()
        {
            return Err(Error::OutOfOrder);
        }
        previous = chapter.through;
    }
    let prefix = pending.prefix(usize::MAX, policy.max_fresh_units, true)?;
    let complete = pending.last_sequence == Some(prefix.through);
    if prefix.units == 0 {
        if complete && chapters.len() <= 1 {
            return Ok(Summary::Finish {
                through: prefix.through,
                reuse: chapters.first().copied(),
            });
        }
        if !complete {
            return Ok(if prefix.through > pending.through {
                Summary::Advance {
                    through: prefix.through,
                }
            } else {
                Summary::Idle
            });
        }
    }
    let trigger = if complete {
        Trigger::Complete
    } else if prefix.full {
        Trigger::Capacity
    } else {
        let first = prefix.oldest_ms.ok_or(Error::InvalidResult)?;
        let normal = if chapters.is_empty() {
            policy.first_ms
        } else {
            policy.live_ms
        };
        let burst = prefix.units >= policy.burst_units && policy.burst_ms < normal;
        let delay = if burst { policy.burst_ms } else { normal };
        let due = first.saturating_add(delay);
        if now_ms < due {
            return Ok(Summary::WaitUntil(due));
        }
        if burst {
            Trigger::Burst
        } else {
            Trigger::Deadline
        }
    };
    let kind = if complete {
        SummaryKind::Final
    } else if chapters.len() >= policy.max_chapters {
        SummaryKind::Combine
    } else {
        SummaryKind::Excerpt
    };
    Ok(Summary::Generate(SummaryInput {
        kind,
        fresh: prefix.fresh,
        through: prefix.through,
        previous: if kind == SummaryKind::Excerpt {
            &[]
        } else {
            chapters
        },
        fresh_units: prefix.units,
        trigger,
    }))
}
