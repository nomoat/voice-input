use super::evaluation::*;
use super::*;
use std::num::NonZeroU64;
use std::sync::mpsc::Receiver;
use std::time::Duration;

fn segmentation() -> Segmentation {
    Segmentation {
        min_ms: 100,
        max_ms: 200,
        pause_ms: 40,
        quiet_rms: 100,
    }
}

fn cut(pcm: &[i16], block: usize) -> Vec<Window> {
    let mut s = Segmenter::new(segmentation(), 0, NonZeroU64::MIN).unwrap();
    let mut windows = Vec::new();
    for chunk in pcm.chunks(block) {
        windows.extend(s.push(s.next_sample(), chunk).unwrap());
    }
    windows.extend(s.finish().unwrap());
    windows
}

#[test]
fn packet_size_does_not_change_cuts_or_drop_samples() {
    let mut pcm = vec![500; 1280];
    pcm.extend([0; 640]);
    pcm.extend([i16::MIN; 3217]);
    let regular = cut(&pcm, MAX_BLOCK);
    let irregular = cut(&pcm, 73);
    let info = |items: &[Window]| items.iter().map(Window::info).collect::<Vec<_>>();
    assert_eq!(info(&regular), info(&irregular));
    assert_eq!(regular.len(), 3);
    assert_eq!(regular[0].info().reason, Boundary::Pause);
    assert_eq!(regular[0].info().samples.end, 1920);
    assert_eq!(regular[1].info().reason, Boundary::Limit);
    assert_eq!(regular[2].info().reason, Boundary::End);
    assert_eq!(regular[2].pcm().len(), 17);
    assert!(irregular.iter().flat_map(Window::pcm).copied().eq(pcm));
}

#[test]
fn gap_preserves_capture_time_and_rejects_overlap() {
    let mut s = Segmenter::new(segmentation(), 100, NonZeroU64::MIN).unwrap();
    s.push(100, &[7; 17]).unwrap();
    assert!(matches!(
        s.push(116, &[8]),
        Err(Error::Position { expected: 117 })
    ));
    assert!(matches!(
        s.push(117, &[0; MAX_BLOCK + 1]),
        Err(Error::TooLarge)
    ));
    let first = s.discontinuity(900).unwrap().unwrap();
    assert_eq!(first.info().reason, Boundary::Discontinuity);
    assert_eq!(first.pcm(), &[7; 17]);
    s.push(900, &[1; 16]).unwrap();
    let second = s.finish().unwrap().unwrap();
    let clock = ClockAnchor {
        first_sample: 100,
        unix_ms: 6000,
    };
    assert_eq!(clock.times(first.info().samples).unwrap(), 6000..6002);
    assert_eq!(clock.times(second.info().samples).unwrap(), 6050..6051);
}

fn profile(run: u128, execution: Execution) -> Profile {
    Profile {
        run,
        engine: Engine {
            name: format!("fixture-{run}"),
            revision: "1".into(),
            execution,
        },
        remote: RemoteAccess::default(),
        language: "zh".into(),
        max_queued: 1,
    }
}

fn open(p: Profile) -> (Session<HostAdapter>, Receiver<Command>) {
    let (adapter, commands) = HostAdapter::channel(&p, Ok(()));
    (Session::new(p, adapter, segmentation()).unwrap(), commands)
}

fn next(commands: &Receiver<Command>) -> Request {
    let Command::Start(req) = commands.try_recv().unwrap() else {
        panic!("expected start")
    };
    req
}

fn respond(req: &Request, update: Update) -> Response {
    Response {
        attempt: req.attempt,
        engine: req.engine.clone(),
        update,
    }
}

#[test]
fn rejected_block_is_safe_to_submit_again() {
    let (mut s, commands) = open(profile(1, Execution::Embedded));
    s.push(0, &[0; 1600]).unwrap();
    assert_eq!(s.push(1600, &[7]), Err(Error::Backpressure));
    s.dispatch().unwrap();
    let req = next(&commands);
    assert!(s.dispatch().unwrap().is_none());
    s.accept(respond(&req, Update::Silence)).unwrap();
    s.push(1600, &[7]).unwrap();
    assert_eq!(
        s.seal().unwrap().unwrap().samples,
        SampleRange {
            start: 1600,
            end: 1601
        }
    );
    assert!(!s.drained());
    s.dispatch().unwrap();
    let tail = next(&commands);
    assert_eq!(tail.window.pcm(), &[7]);
    s.accept(respond(&tail, Update::Final(Transcript::plain("a"))))
        .unwrap();
    assert!(s.drained());
    assert_eq!(s.push(1601, &[8]), Err(Error::Closed));
}

#[test]
fn a_remote_worker_requires_its_own_grant_and_cancels_on_revocation() {
    let mut p = profile(2, Execution::Remote);
    let (adapter, commands) = HostAdapter::channel(&p, Ok(()));
    assert!(matches!(
        Session::new(p.clone(), adapter, segmentation()),
        Err(Error::NotPermitted)
    ));
    assert!(commands.try_recv().is_err());

    p.remote = RemoteAccess::AuthorizedAtCapture;
    let (mut s, commands) = open(p);
    s.push(0, &[1]).unwrap();
    s.seal().unwrap();
    s.dispatch().unwrap();
    let req = next(&commands);
    s.revoke_remote();
    assert!(matches!(commands.try_recv(), Ok(Command::Cancel(id)) if id == req.attempt));
    assert!(matches!(
        s.accept(respond(&req, Update::Silence)),
        Err(Error::Stale)
    ));
    assert_eq!(s.dispatch(), Err(Error::Closed));
}

#[test]
fn a_timeout_cannot_start_a_second_job_and_late_answers_are_rejected() {
    let (mut s, commands) = open(profile(3, Execution::SystemOffline));
    s.push(0, &[7]).unwrap();
    s.seal().unwrap();
    s.dispatch().unwrap();
    let first = next(&commands);
    assert!(matches!(
        s.accept(respond(&first, Update::UnknownOutcome)),
        Ok(Event::Reconcile(_))
    ));
    assert_eq!(s.retry(first.attempt), Err(Error::Unresolved));
    assert_eq!(s.dispatch(), Ok(None));
    s.accept(respond(&first, Update::Failed(Failure::Provider)))
        .unwrap();
    s.retry(first.attempt).unwrap();
    s.dispatch().unwrap();
    let second = next(&commands);
    assert_eq!(second.attempt.job, first.attempt.job);
    assert_eq!(second.attempt.number, 2);
    assert!(matches!(
        s.accept(respond(&first, Update::Silence)),
        Err(Error::Stale)
    ));
    let mut wrong_engine = respond(&second, Update::Silence);
    wrong_engine.engine.revision = "other".into();
    assert!(matches!(s.accept(wrong_engine), Err(Error::WrongProvider)));
    assert!(matches!(
        s.accept(respond(&second, Update::Silence)),
        Ok(Event::Committed(_))
    ));
    assert!(matches!(
        s.accept(respond(&second, Update::Silence)),
        Err(Error::Stale)
    ));
}

#[test]
fn partials_never_commit_and_word_times_are_projected_once() {
    let (mut s, commands) = open(profile(4, Execution::Recorded));
    s.gap(16000).unwrap();
    s.push(16000, &[1; 100]).unwrap();
    s.seal().unwrap();
    s.dispatch().unwrap();
    let req = next(&commands);
    let partial = || {
        respond(
            &req,
            Update::Partial {
                revision: 1,
                transcript: Transcript::plain("半"),
            },
        )
    };
    assert!(matches!(s.accept(partial()), Ok(Event::Draft { .. })));
    assert!(matches!(s.accept(partial()), Err(Error::Stale)));
    assert!(matches!(
        s.accept(respond(&req, Update::Final(Transcript::plain(" ")))),
        Err(Error::InvalidResult)
    ));
    let word = |end| {
        respond(
            &req,
            Update::Final(Transcript {
                precision: Precision::Word,
                text: "好".into(),
                spans: vec![Span {
                    samples: SampleRange { start: 16, end },
                    text: "好".into(),
                }],
            }),
        )
    };
    assert!(matches!(s.accept(word(101)), Err(Error::InvalidRange)));
    assert!(!s.drained());
    let Event::Committed(commit) = s.accept(word(100)).unwrap() else {
        panic!()
    };
    let passage = Passage::from_commit(&commit, 9000);
    assert_eq!(passage.text, "好");
    let Content::Speech(t) = commit.content else {
        panic!()
    };
    assert_eq!(
        t.spans[0].samples,
        SampleRange {
            start: 16016,
            end: 16100
        }
    );
    assert!(s.drained());
}

#[test]
fn replay_separates_disagreement_from_accuracy() {
    let windows = cut(&[7; 10], 4);
    let a = replay(profile(5, Execution::Recorded), &windows, |req| {
        respond(req, Update::Final(Transcript::plain("今天")))
    })
    .unwrap();
    let b = replay(profile(6, Execution::Recorded), &windows, |req| {
        respond(req, Update::Final(Transcript::plain("今夭")))
    })
    .unwrap();
    let unscored = compare(&a, &b, None).unwrap();
    assert_eq!(unscored.disagreements, 1);
    assert!(unscored.left.accuracy.is_none());
    assert!(unscored.right.real_time_factor.is_none());
    let refs = [Reference {
        window: &windows[0],
        text: "今天",
    }];
    let scored = compare(&a, &b, Some(&refs)).unwrap();
    assert_eq!(scored.left.accuracy.unwrap().characters.rate(), Some(0.0));
    assert_eq!(scored.right.accuracy.unwrap().characters.rate(), Some(0.5));
}

#[test]
fn identical_timing_cannot_hide_different_audio_or_model_failure() {
    let a = cut(&[1; 10], 2);
    let b = cut(&[2; 10], 2);
    let silence = replay(profile(7, Execution::Recorded), &a, |req| {
        respond(req, Update::Silence)
    })
    .unwrap();
    let failed = replay(profile(8, Execution::Recorded), &b, |req| {
        respond(req, Update::Failed(Failure::MissingModel))
    })
    .unwrap();
    assert!(matches!(
        compare(&silence, &failed, None),
        Err(Error::MismatchedInput)
    ));
    let refs = [Reference {
        window: &b[0],
        text: "one two",
    }];
    let score = failed.score(Some(&refs)).unwrap();
    assert_eq!(score.missing, 1);
    assert_eq!(score.silence, 0);
    assert_eq!(score.accuracy.unwrap().words.errors, 2);
    assert!(matches!(
        silence.score(Some(&refs)),
        Err(Error::MismatchedInput)
    ));
}

#[test]
fn rates_use_corpus_denominators_and_include_insertions_in_silence() {
    let mut score = Accuracy::default();
    score.add("", "extra");
    assert_eq!(score.words.rate(), None);
    score.add("a b c d", "a b d");
    assert_eq!(score.words.rate(), Some(0.5));
}

#[test]
fn measured_run_uses_audio_duration_excluding_gaps() {
    let (mut s, commands) = open(profile(9, Execution::Embedded));
    s.gap(32000).unwrap();
    s.push(32000, &[0; 1600]).unwrap();
    s.seal().unwrap();
    s.dispatch().unwrap();
    let req = next(&commands);
    let Event::Committed(commit) = s.accept(respond(&req, Update::Silence)).unwrap() else {
        panic!()
    };
    let mut run = Run::default();
    run.record(&req, commit, Some(Duration::from_millis(50)))
        .unwrap();
    assert_eq!(run.score(None).unwrap().real_time_factor, Some(0.5));
}

const DELIVERY: DeliveryPolicy = DeliveryPolicy {
    delay_ms: 60_000,
    trigger_units: 500,
    max_parts: 16,
    max_units: 8192,
};
const SUMMARY: SummaryPolicy = SummaryPolicy {
    first_ms: 20_000,
    live_ms: 90_000,
    burst_ms: 8000,
    burst_units: 4000,
    max_fresh_units: 48_000,
    max_chapters: 12,
};

fn passage(sequence: u64, text: &str, available_ms: u64) -> Passage<'_> {
    Passage {
        sequence,
        text,
        available_ms,
        missing: false,
        samples: SampleRange {
            start: (sequence - 1) * 1600,
            end: sequence * 1600,
        },
    }
}

#[test]
fn delivery_and_model_schedules_use_distinct_clocks() {
    let a = "字".repeat(340);
    let b = "🎤".repeat(90);
    let parts = [
        passage(1, "", 100),
        passage(2, &a, 1000),
        passage(3, &b, 13000),
    ];
    let first = Pending {
        through: 0,
        last_sequence: None,
        passages: &parts[..2],
    };
    assert!(matches!(
        plan_delivery(first, false, 60_999, DELIVERY),
        Ok(Delivery::WaitUntil(61_000))
    ));
    assert!(matches!(
        plan_delivery(first, false, 61_000, DELIVERY),
        Ok(Delivery::Append {
            trigger: Trigger::Deadline,
            ..
        })
    ));
    let all = Pending {
        passages: &parts,
        ..first
    };
    assert!(
        matches!(plan_delivery(all, false, 13_000, DELIVERY), Ok(Delivery::Append {trigger:Trigger::Size, fresh}) if fresh.len() == 3)
    );
    let received = [
        passage(1, "", 14_000),
        passage(2, &a, 14_000),
        passage(3, &b, 14_000),
    ];
    let pending = Pending {
        passages: &received,
        ..first
    };
    assert!(matches!(
        plan_summary(pending, &[], 14_000, SUMMARY),
        Ok(Summary::WaitUntil(34_000))
    ));
    let Summary::Generate(input) = plan_summary(pending, &[], 34_000, SUMMARY).unwrap() else {
        panic!()
    };
    assert_eq!(input.fresh_units, 521);
    assert_eq!(input.fresh_text(), format!("{a}\n{b}"));
    assert_eq!(input.kind, SummaryKind::Excerpt);
}

#[test]
fn stop_flushes_but_a_hole_blocks_seal_and_final_summary() {
    let parts = [passage(1, "first", 0), passage(3, "last", 0)];
    let pending = Pending {
        through: 0,
        last_sequence: Some(3),
        passages: &parts,
    };
    assert!(
        matches!(plan_delivery(pending,true,1,DELIVERY), Ok(Delivery::Append {trigger:Trigger::Stop,fresh}) if fresh.len()==1)
    );
    let gap = Pending {
        through: 1,
        passages: &parts[1..],
        ..pending
    };
    assert!(matches!(
        plan_delivery(gap, true, 1, DELIVERY),
        Ok(Delivery::Idle)
    ));
    assert!(matches!(
        plan_summary(gap, &[], 1, SUMMARY),
        Ok(Summary::Idle)
    ));
    let filled = [passage(2, "middle", 10), parts[1]];
    let ready = Pending {
        passages: &filled,
        ..gap
    };
    let chapters = [Chapter {
        through: 1,
        id: "earlier",
    }];
    let Summary::Generate(input) = plan_summary(ready, &chapters, 10, SUMMARY).unwrap() else {
        panic!()
    };
    assert_eq!(input.kind, SummaryKind::Final);
    assert_eq!(input.previous[0].id, "earlier");
    assert_eq!(input.fresh_text(), "middle\nlast");
    let delivered = Pending {
        through: 3,
        passages: &[],
        ..ready
    };
    assert!(matches!(
        plan_delivery(delivered, true, 10, DELIVERY),
        Ok(Delivery::Seal { last_sequence: 3 })
    ));
}

#[test]
fn blank_tail_advances_without_repeating_the_last_chapter() {
    let blank = [passage(4, "", 20)];
    let pending = Pending {
        through: 3,
        last_sequence: None,
        passages: &blank,
    };
    let chapters = [Chapter {
        through: 3,
        id: "earlier",
    }];
    assert!(matches!(
        plan_summary(pending, &chapters, 20, SUMMARY),
        Ok(Summary::Advance { through: 4 })
    ));
    let done = Pending {
        last_sequence: Some(4),
        ..pending
    };
    assert!(
        matches!(plan_summary(done,&chapters,20,SUMMARY), Ok(Summary::Finish {through:4,reuse:Some(chapter)}) if chapter.id=="earlier")
    );
}

#[test]
fn summary_respects_whole_passages_and_separator_budget() {
    let parts = [passage(1, "🎤", 0), passage(2, "ab", 0)];
    let pending = Pending {
        through: 0,
        last_sequence: Some(2),
        passages: &parts,
    };
    let policy = SummaryPolicy {
        max_fresh_units: 4,
        ..SUMMARY
    };
    let Summary::Generate(input) = plan_summary(pending, &[], 0, policy).unwrap() else {
        panic!()
    };
    assert_eq!(input.trigger, Trigger::Capacity);
    assert_eq!(input.through, 1);
    assert_eq!(input.fresh_text(), "🎤");
    let too_small = SummaryPolicy {
        max_fresh_units: 1,
        ..SUMMARY
    };
    assert!(matches!(
        plan_summary(pending, &[], 0, too_small),
        Err(Error::BudgetExceeded)
    ));
}

#[test]
fn a_burst_combines_prior_chapters_but_counts_only_fresh_text() {
    let text = "x".repeat(4000);
    let parts = [passage(3, &text, 1000)];
    let pending = Pending {
        through: 2,
        last_sequence: None,
        passages: &parts,
    };
    let chapters = [
        Chapter {
            through: 1,
            id: "a",
        },
        Chapter {
            through: 2,
            id: "b",
        },
    ];
    let policy = SummaryPolicy {
        max_chapters: 2,
        ..SUMMARY
    };
    assert!(matches!(
        plan_summary(pending, &chapters, 8999, policy),
        Ok(Summary::WaitUntil(9000))
    ));
    let Summary::Generate(input) = plan_summary(pending, &chapters, 9000, policy).unwrap() else {
        panic!()
    };
    assert_eq!(input.kind, SummaryKind::Combine);
    assert_eq!(input.previous.len(), 2);
    assert_eq!(input.trigger, Trigger::Burst);
    assert_eq!(input.fresh_units, 4000);
    assert_eq!(input.fresh_text(), text);
}

#[test]
fn missing_assets_block_handoff_before_audio_is_queued() {
    let p = profile(10, Execution::Embedded);
    let (adapter, commands) = HostAdapter::channel(&p, Err(Unavailable::MissingModel));
    assert_eq!(adapter.availability("zh"), Err(Unavailable::MissingModel));
    assert_eq!(
        adapter.availability("es"),
        Err(Unavailable::UnsupportedLanguage)
    );
    assert!(matches!(
        Session::new(p, adapter, segmentation()),
        Err(Error::Unavailable(Unavailable::MissingModel))
    ));
    assert!(commands.try_recv().is_err());
}
