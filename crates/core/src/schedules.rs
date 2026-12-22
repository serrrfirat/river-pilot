//! Work a thread starts by itself at set times: once, on days of the week or
//! month, or every so many minutes. The user asks for it in words, the agent
//! saves it with the `schedule` tool, and River Pilot keeps the repeat.
//!
//! Schedules are part of their thread's row (`Thread::schedules`), so they
//! run on the host that runs the thread, whether or not any other computer
//! is on, and every linked host lists them from its copy of the row. Only the
//! thread's host changes them: a call for another host's thread is passed on
//! to it.
//!
//! Each run is a scheduled request, as a reminder is. A time that passed
//! while the host was off, asleep or restarting runs once when it is back. A
//! run whose last one has not ended is skipped, so a thread that is paused or
//! slow never piles up copies of the same work.

use std::pin::Pin;

use anyhow::{Context, Result, bail, ensure};
use jiff::{
    Timestamp, ToSpan, Zoned,
    civil::{Date, Time},
    tz::TimeZone,
};
use rusqlite::params;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    app::Core,
    delegation::RequestState,
    link::TIMEZONE_CAPABILITY_PREFIX,
    model::{Delegation, Placement, Thread},
    peers::Owner,
    session::Request,
    store::{Store, rows},
};

/// Most schedules one thread holds.
const MAX_SCHEDULES: usize = 20;
/// Most times of day one schedule names.
const MAX_TIMES: usize = 12;
/// Longest title, in characters.
const MAX_TITLE: usize = 80;
/// Longest prompt, in characters.
const MAX_PROMPT: usize = 8_000;
/// Shortest repeat, in minutes.
const MIN_EVERY_MINUTES: u32 = 5;
/// Longest repeat in minutes: a week. Longer ones name days.
const MAX_EVERY_MINUTES: u32 = 7 * 24 * 60;
/// A run this many seconds after its time says that it starts late.
const LATE_SECS: i64 = 10 * 60;

/// This host's threads with a schedule due at `?1`, on host `?2`. It searches
/// a deadline index: the scheduler asks every second.
pub(crate) const DUE_SCHEDULES: &str = "SELECT body FROM threads INDEXED BY threads_schedule_due WHERE json_extract(body,'$.scheduleDue') IS NOT NULL AND json_extract(body,'$.scheduleDue')<=?1 AND json_extract(body,'$.movedTo') IS NULL AND json_extract(body,'$.host')=?2 AND json_extract(body,'$.deleted') IS NOT 1";

#[derive(
    Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord, JsonSchema,
)]
#[serde(rename_all = "lowercase")]
pub enum Day {
    Mon,
    Tue,
    Wed,
    Thu,
    Fri,
    Sat,
    Sun,
}

impl Day {
    const ALL: [Self; 7] = [
        Self::Mon,
        Self::Tue,
        Self::Wed,
        Self::Thu,
        Self::Fri,
        Self::Sat,
        Self::Sun,
    ];

    fn of(date: Date) -> Self {
        Self::ALL[date.weekday().to_monday_zero_offset() as usize]
    }

    fn name(self) -> &'static str {
        match self {
            Self::Mon => "Monday",
            Self::Tue => "Tuesday",
            Self::Wed => "Wednesday",
            Self::Thu => "Thursday",
            Self::Fri => "Friday",
            Self::Sat => "Saturday",
            Self::Sun => "Sunday",
        }
    }
}

/// When a schedule runs, on the clock of its time zone. Either
/// `every_minutes`, or `times` on every day that `on`, `days` or `month_day`
/// allows: every day when none is given.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct When {
    /// `HH:MM`, in order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub times: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub days: Vec<Day>,
    /// 1 to 31; a shorter month runs on its last day.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub month_day: Option<u8>,
    /// `YYYY-MM-DD`: it runs once, then goes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub every_minutes: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Schedule {
    pub id: String,
    pub title: String,
    /// What the thread is asked to do each time.
    pub prompt: String,
    pub when: When,
    /// The IANA time zone `when` is read in.
    pub timezone: String,
    /// The next run (UTC); kept while paused as what it was.
    pub next_at: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub paused: bool,
    pub created_at: String,
    /// The thread that set it for this one, when another did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_at: Option<String>,
    /// The request its last run made.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_request: Option<String>,
    /// Failed attempts to start the run that is due.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub failures: u32,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum ScheduleOp {
    Add,
    List,
    Update,
    Pause,
    Resume,
    Remove,
    Run,
}

/// One `schedule` call: `op` picks what it does, the other fields fill or change a schedule.
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ScheduleCall {
    pub op: ScheduleOp,
    /// update, pause, resume, remove, run: the schedule's id, from op=list.
    #[serde(default)]
    pub id: Option<String>,
    /// The thread that does the work, by id; it runs on that thread's computer. Omit for this thread. For an existing schedule, the thread that holds it, from op=list.
    #[serde(default)]
    pub thread: Option<String>,
    /// A short name the user would recognize, such as "Check open pull requests".
    #[serde(default)]
    pub title: Option<String>,
    /// What to do each time, written to stand on its own: the thread reads only this and its own conversation.
    #[serde(default)]
    pub prompt: Option<String>,
    /// Local 24-hour times, each HH:MM, such as ["09:00"]. Every day, unless days, month_day or on is given.
    #[serde(default)]
    pub time: Option<Vec<String>>,
    /// The days of the week it runs on, such as ["mon"].
    #[serde(default)]
    pub days: Option<Vec<Day>>,
    /// The day of the month it runs on, 1 to 31; a shorter month runs on its last day.
    #[serde(default)]
    pub month_day: Option<u8>,
    /// The one local date it runs on, YYYY-MM-DD, with one time. It is removed after it runs.
    #[serde(default)]
    pub on: Option<String>,
    /// Repeat every this many minutes (5 to 10080) instead of at set times.
    #[serde(default)]
    pub every_minutes: Option<u32>,
    /// IANA time zone, such as Europe/Berlin. Omit for the user's own.
    #[serde(default)]
    pub timezone: Option<String>,
    /// Filled in by River Pilot: the thread on another computer that asks.
    #[serde(default)]
    #[schemars(skip)]
    pub by: Option<String>,
}

impl ScheduleCall {
    /// The time the call gives, or `None` when it names no part of one.
    fn when(&self) -> Result<Option<When>> {
        let given = self.time.is_some()
            || self.days.is_some()
            || self.month_day.is_some()
            || self.on.is_some()
            || self.every_minutes.is_some();
        if !given {
            return Ok(None);
        }
        let mut when = When {
            times: Vec::new(),
            days: self.days.clone().unwrap_or_default(),
            month_day: self.month_day,
            on: self.on.clone(),
            every_minutes: self.every_minutes,
        };
        when.days.sort_unstable();
        when.days.dedup();
        let mut times = self
            .time
            .iter()
            .flatten()
            .map(|text| parse_time(text))
            .collect::<Result<Vec<_>>>()?;
        times.sort_unstable();
        times.dedup();
        when.times = times
            .iter()
            .map(|time| time.strftime("%H:%M").to_string())
            .collect();
        when.check()?;
        Ok(Some(when))
    }
}

fn parse_time(text: &str) -> Result<Time> {
    Time::strptime("%H:%M", text.trim())
        .ok()
        .with_context(|| format!("{text:?} is not a 24-hour time such as 09:00"))
}

fn parse_date(text: &str) -> Result<Date> {
    Date::strptime("%Y-%m-%d", text.trim())
        .ok()
        .with_context(|| format!("{text:?} is not a date such as 2027-01-31"))
}

impl When {
    fn check(&self) -> Result<()> {
        if let Some(minutes) = self.every_minutes {
            ensure!(
                self.times.is_empty()
                    && self.days.is_empty()
                    && self.month_day.is_none()
                    && self.on.is_none(),
                "every_minutes takes no time, days, month_day or on"
            );
            ensure!(
                (MIN_EVERY_MINUTES..=MAX_EVERY_MINUTES).contains(&minutes),
                "every_minutes must be from {MIN_EVERY_MINUTES} to {MAX_EVERY_MINUTES}"
            );
            return Ok(());
        }
        ensure!(
            !self.times.is_empty(),
            "Give the time of day it runs, such as time: [\"09:00\"]"
        );
        ensure!(
            self.times.len() <= MAX_TIMES,
            "A schedule runs at most {MAX_TIMES} times a day; use every_minutes"
        );
        let picks = usize::from(!self.days.is_empty())
            + usize::from(self.month_day.is_some())
            + usize::from(self.on.is_some());
        ensure!(picks <= 1, "Give only one of days, month_day and on");
        if let Some(day) = self.month_day {
            ensure!((1..=31).contains(&day), "month_day must be from 1 to 31");
        }
        if let Some(on) = &self.on {
            parse_date(on)?;
            ensure!(self.times.len() == 1, "A single run takes one time");
        }
        Ok(())
    }

    fn runs_on(&self, date: Date) -> Result<bool> {
        if let Some(on) = &self.on {
            return Ok(parse_date(on)? == date);
        }
        if let Some(day) = self.month_day {
            return Ok(date.day() == (day as i8).min(date.days_in_month()));
        }
        Ok(self.days.is_empty() || self.days.contains(&Day::of(date)))
    }

    /// The first run after `after`, or `None` when there is none left. A
    /// repeat in minutes counts from `anchor`. A time that a clock change
    /// skips runs right after it; one it repeats runs the first time.
    pub(crate) fn next(
        &self,
        zone: &TimeZone,
        anchor: Timestamp,
        after: Timestamp,
    ) -> Result<Option<Timestamp>> {
        if let Some(minutes) = self.every_minutes {
            let step = i64::from(minutes.max(1)) * 60;
            let past = (after.as_second() - anchor.as_second()).max(0);
            return Ok(Some(Timestamp::from_second(
                anchor.as_second() + (past / step + 1) * step,
            )?));
        }
        let mut date = match &self.on {
            Some(on) => parse_date(on)?,
            None => after.to_zoned(zone.clone()).date(),
        };
        // Two months hold a run of every rule.
        for _ in 0..62 {
            if self.runs_on(date)? {
                for time in &self.times {
                    let at = date
                        .to_datetime(parse_time(time)?)
                        .to_zoned(zone.clone())?
                        .timestamp();
                    if at > after {
                        return Ok(Some(at));
                    }
                }
            }
            if self.on.is_some() {
                break;
            }
            date = date.tomorrow()?;
        }
        Ok(None)
    }

    /// The rule in words, such as "Every Monday at 09:00".
    pub(crate) fn words(&self) -> String {
        if let Some(minutes) = self.every_minutes {
            return match minutes {
                60 => "Every hour".into(),
                1440 => "Every 24 hours".into(),
                minutes if minutes % 60 == 0 => format!("Every {} hours", minutes / 60),
                minutes => format!("Every {minutes} minutes"),
            };
        }
        let at = listed(&self.times);
        if let Some(on) = &self.on {
            return format!("Once on {on} at {at}");
        }
        if let Some(day) = self.month_day {
            return format!("Every month on day {day} at {at}");
        }
        let days = match self.days.as_slice() {
            [] => "Every day".to_owned(),
            days if days.len() == 7 => "Every day".to_owned(),
            [Day::Mon, Day::Tue, Day::Wed, Day::Thu, Day::Fri] => "Every weekday".to_owned(),
            days => format!(
                "Every {}",
                listed(&days.iter().map(|day| day.name()).collect::<Vec<_>>())
            ),
        };
        format!("{days} at {at}")
    }
}

/// "a", "a and b", "a, b and c".
fn listed<T: AsRef<str>>(parts: &[T]) -> String {
    let parts: Vec<&str> = parts.iter().map(AsRef::as_ref).collect();
    match parts.as_slice() {
        [] => String::new(),
        [one] => (*one).to_owned(),
        [most @ .., last] => format!("{} and {last}", most.join(", ")),
    }
}

fn stamp(at: Timestamp) -> String {
    // The form SQLite's own stamps take, so they compare as text.
    at.strftime("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn zone(name: &str) -> Result<TimeZone> {
    TimeZone::get(name.trim())
        .ok()
        .with_context(|| format!("{name:?} is not a time zone such as Europe/Berlin"))
}

fn local(at: &str, timezone: &str) -> Option<Zoned> {
    Some(at.parse::<Timestamp>().ok()?.to_zoned(zone(timezone).ok()?))
}

/// A stored time as its zone's clock shows it, such as "Mon Dec 28, 09:00".
fn local_words(at: &str, timezone: &str) -> String {
    local(at, timezone).map_or_else(
        || at.to_owned(),
        |at| at.strftime("%a %b %-d, %H:%M").to_string(),
    )
}

/// The time zone this computer is set to, when it says which.
pub(crate) fn own_timezone() -> Option<String> {
    TimeZone::system()
        .iana_name()
        .filter(|name| *name != "Etc/Unknown")
        .map(str::to_owned)
}

/// Whether `name` is the zone a server is usually left in, which says
/// nothing about where its user is.
fn says_nothing(name: &str) -> bool {
    matches!(
        name,
        "UTC" | "Etc/UTC" | "Etc/UCT" | "UCT" | "Zulu" | "Etc/Zulu" | "GMT" | "Etc/GMT"
    )
}

/// The time zone the user means by a bare "at 9": that of the computer they
/// use this host from, when one links to it, else this host's own.
pub(crate) fn user_timezone(core: &Core) -> String {
    core.state
        .peers
        .all()
        .iter()
        .filter(|peer| peer.session.opened_by_peer() && !peer.is_shared())
        .flat_map(|peer| peer.capabilities())
        .filter_map(|capability| {
            capability
                .strip_prefix(TIMEZONE_CAPABILITY_PREFIX)
                .map(str::to_owned)
        })
        .find(|name| !says_nothing(name) && zone(name).is_ok())
        .or_else(own_timezone)
        .unwrap_or_else(|| "UTC".into())
}

impl Schedule {
    /// Sets the next run after `now`, and forgets failed attempts at the
    /// last. False when the schedule has no run left.
    fn advance(&mut self, now: Timestamp) -> Result<bool> {
        self.failures = 0;
        let anchor = self.created_at.parse().unwrap_or(now);
        let Some(next) = self.when.next(&zone(&self.timezone)?, anchor, now)? else {
            return Ok(false);
        };
        self.next_at = stamp(next);
        Ok(true)
    }

    /// What the thread is asked at a run due at `due`.
    fn request(&self, due: Option<&str>, now: Timestamp, persistent: bool) -> String {
        let late = due
            .filter(|due| {
                due.parse::<Timestamp>()
                    .is_ok_and(|due| now.as_second() - due.as_second() > LATE_SECS)
            })
            .map(|due| {
                format!(
                    " It was due {} and starts late.",
                    local_words(due, &self.timezone)
                )
            })
            .unwrap_or_default();
        // A persistent thread going idle alerts no one.
        let tell = if persistent {
            "\n\nIf the user should hear the result, send it with notify_user."
        } else {
            ""
        };
        format!(
            "Scheduled work, \"{}\" ({}, {}).{late} Do it now:\n\n{}{tell}",
            self.title,
            self.when.words(),
            self.timezone,
            self.prompt
        )
    }

    fn listed(&self, thread: &Thread) -> Value {
        let mut entry = json!({
            "id": self.id,
            "thread": thread.id,
            "threadTitle": thread.title,
            "title": self.title,
            "prompt": self.prompt,
            "runs": self.when.words(),
            "timezone": self.timezone,
        });
        if self.paused {
            entry["paused"] = json!(true);
        } else {
            entry["next"] = json!(local_words(&self.next_at, &self.timezone));
            entry["nextAt"] = json!(self.next_at);
        }
        if let Some(last) = &self.last_at {
            entry["last"] = json!(local_words(last, &self.timezone));
        }
        entry
    }
}

/// Sets when `thread`'s first schedule is due, after any change to them.
fn settle(thread: &mut Thread) {
    thread.schedule_due = thread
        .schedules
        .iter()
        .filter(|schedule| !schedule.paused)
        .map(|schedule| schedule.next_at.clone())
        .min();
}

impl Store {
    /// Applies `change` to thread `id`'s schedule `schedule` and saves the
    /// thread; `change` returns false to remove the schedule. `None` when
    /// the thread no longer holds it.
    fn edit_schedule(
        &mut self,
        id: &str,
        schedule: &str,
        change: impl FnOnce(&mut Schedule) -> Result<bool>,
    ) -> Result<Option<Thread>> {
        let mut thread = self.thread(id)?;
        let Some(index) = thread.schedules.iter().position(|own| own.id == schedule) else {
            return Ok(None);
        };
        if !change(&mut thread.schedules[index])? {
            thread.schedules.remove(index);
        }
        settle(&mut thread);
        self.save_thread(&thread)?;
        Ok(Some(thread))
    }

    /// Whether the request a schedule's last run made is still waiting or
    /// being worked on.
    fn run_open(&self, id: &str, schedule: &Schedule) -> Result<bool> {
        let Some(last) = &schedule.last_request else {
            return Ok(false);
        };
        for state in [RequestState::Queued, RequestState::Active] {
            if self
                .requests(id, state)?
                .iter()
                .any(|open| open.id == *last)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

/// A run to start, chosen under the store's lock.
struct Run {
    thread: String,
    schedule: String,
    request: String,
    prompt: String,
    epochs: crate::agent::Epochs,
}

/// Starts every run that is due on this host.
pub fn run_due(core: &Core) -> Result<()> {
    run_due_at(core, Timestamp::now())
}

pub(crate) fn run_due_at(core: &Core, now: Timestamp) -> Result<()> {
    let (runs, moved) = {
        let mut store = core.state.store.lock();
        let due = rows(&store.conn, DUE_SCHEDULES, params![stamp(now), store.host])?;
        if due.is_empty() {
            return Ok(());
        }
        choose(core, &mut store, due, now)
    };
    for run in runs {
        let started = crate::queue::submit(
            core,
            &run.thread,
            run.prompt.clone(),
            Vec::new(),
            Vec::new(),
            crate::queue::Delivery::Queue,
            crate::queue::RequestOrigin::Scheduled {
                notice: crate::message::Notice::Reminder { text: run.prompt },
                request: Some(run.request.clone()),
            },
            run.epochs,
        );
        let edited =
            core.state
                .store
                .lock()
                .edit_schedule(&run.thread, &run.schedule, |schedule| match &started {
                    Ok(_) => {
                        schedule.last_at = Some(stamp(now));
                        schedule.last_request = Some(run.request.clone());
                        schedule.advance(now)
                    }
                    Err(_) => {
                        // `next_at` moves on, but the run keeps its request
                        // id, so a start whose answer was lost runs once.
                        schedule.failures += 1;
                        let wait = crate::sleep::wake_failure_backoff_secs(schedule.failures);
                        schedule.next_at = stamp(now + (wait as i64).seconds());
                        Ok(true)
                    }
                });
        if let Err(error) = &started {
            tracing::warn!(
                thread = %run.thread,
                error = %format!("{error:#}"),
                "starting scheduled work failed; trying again later"
            );
        }
        if let Some(thread) = edited? {
            crate::warps::emit_thread(core, &thread)?;
        }
    }
    for thread in moved {
        crate::warps::emit_thread(core, &thread)?;
    }
    Ok(())
}

/// Splits what is due into runs to start and threads whose schedules only
/// moved to their next time: retired ones, and ones still on the last run. A
/// thread that fails is logged and left, so it never holds up another.
fn choose(
    core: &Core,
    store: &mut Store,
    due: Vec<Value>,
    now: Timestamp,
) -> (Vec<Run>, Vec<Thread>) {
    let mut runs = Vec::new();
    let mut moved = Vec::new();
    let now_text = stamp(now);
    for row in due {
        let id = row["id"].as_str().unwrap_or_default().to_owned();
        let step = (|| -> Result<()> {
            let thread: Thread = serde_json::from_value(row)?;
            for schedule in &thread.schedules {
                if schedule.paused || schedule.next_at > now_text {
                    continue;
                }
                if thread.placement == Placement::Retired || store.run_open(&thread.id, schedule)? {
                    moved.extend(
                        store.edit_schedule(&thread.id, &schedule.id, |own| own.advance(now))?,
                    );
                    continue;
                }
                runs.push(Run {
                    thread: thread.id.clone(),
                    schedule: schedule.id.clone(),
                    request: crate::store::derived_id(&format!(
                        "river-pilot schedule\n{}\n{}",
                        schedule.id,
                        schedule.last_request.as_deref().unwrap_or_default()
                    )),
                    prompt: schedule.request(
                        (schedule.failures == 0).then_some(schedule.next_at.as_str()),
                        now,
                        thread.persistent.is_some(),
                    ),
                    epochs: core.state.agent.epochs(&thread.id),
                });
            }
            Ok(())
        })();
        if let Err(error) = step {
            tracing::warn!(thread = %id, error = %format!("{error:#}"), "reading scheduled work");
        }
    }
    (runs, moved)
}

/// Runs one `schedule` call from thread `caller`: the agent's tool, the
/// user's window, or (`peer`) a linked host passing one on to the thread's
/// own host. It is boxed here, not by its caller: `workflow::execute_inner`
/// is every operation's stack frame, and must not make room for this one.
pub(crate) fn execute<'a>(
    core: &'a Core,
    caller: &'a str,
    input: Value,
    agent: bool,
    peer: bool,
) -> Pin<Box<dyn Future<Output = Result<Value>> + Send + 'a>> {
    Box::pin(run(core, caller, input, agent, peer))
}

async fn run(core: &Core, caller: &str, input: Value, agent: bool, peer: bool) -> Result<Value> {
    let mut call: ScheduleCall =
        serde_json::from_value(input).context("Invalid schedule request")?;
    if agent || !peer {
        call.by = None;
    }
    if call.op == ScheduleOp::List {
        ensure!(!peer, "Schedules are listed on the computer that asks");
        return list(core, caller, agent);
    }
    let target = call.thread.take().unwrap_or_else(|| caller.to_owned());
    if target != caller {
        // The user's window names the thread itself, and a peer's call is
        // checked where it was made.
        ensure!(agent, "Name the thread the schedule is on");
        ensure!(
            core.state.reader.lock().thread(caller)?.delegate,
            "Only a thread that acts for the user can change another thread's schedules"
        );
        crate::peers::reject_shared_thread(core, &target, "scheduling")?;
        call.by = Some(caller.to_owned());
    }
    match crate::peers::owner(core, &target) {
        Owner::Here => {}
        Owner::Unknown => bail!("No thread {target}"),
        Owner::Peer(host) => {
            // "At 9" means 9 where the user is, which this computer knows
            // better than the server it passes the call on to.
            if call.op == ScheduleOp::Add && call.timezone.is_none() {
                call.timezone = Some(user_timezone(core));
            }
            return crate::peers::forward(
                core,
                &host,
                Request::Workflow {
                    thread_id: target,
                    operation: "schedule".into(),
                    input: Some(call.passed_on()),
                },
            )
            .await;
        }
    }
    if call.op == ScheduleOp::Run {
        return run_now(core, &target, call.id()?);
    }
    let zone = call.timezone.clone().unwrap_or_else(|| user_timezone(core));
    let (thread, schedule) = change(core, &target, &call, &zone, agent)?;
    crate::warps::emit_thread(core, &thread)?;
    let mut answer = schedule.listed(&thread);
    answer["computer"] = json!(crate::remote_control::computer_name());
    if call.op == ScheduleOp::Remove {
        answer = json!({"id": schedule.id, "title": schedule.title, "removed": true});
    }
    Ok(answer)
}

impl ScheduleCall {
    fn id(&self) -> Result<&str> {
        self.id
            .as_deref()
            .context("Give the schedule's id, from op=list")
    }

    /// The call as another host takes it, without its thread, which the
    /// request names.
    fn passed_on(&self) -> Value {
        let op = match self.op {
            ScheduleOp::Add => "add",
            ScheduleOp::List => "list",
            ScheduleOp::Update => "update",
            ScheduleOp::Pause => "pause",
            ScheduleOp::Resume => "resume",
            ScheduleOp::Remove => "remove",
            ScheduleOp::Run => "run",
        };
        let mut input = json!({
            "op": op,
            "id": self.id,
            "title": self.title,
            "prompt": self.prompt,
            "time": self.time,
            "days": self.days,
            "month_day": self.month_day,
            "on": self.on,
            "every_minutes": self.every_minutes,
            "timezone": self.timezone,
            "by": self.by,
        });
        if let Some(fields) = input.as_object_mut() {
            fields.retain(|_, value| !value.is_null());
        }
        input
    }
}

fn bounded(text: &str, field: &str, max: usize) -> Result<String> {
    let text = text.trim();
    ensure!(!text.is_empty(), "A schedule needs a {field}");
    ensure!(
        text.chars().count() <= max,
        "{field} is longer than {max} characters"
    );
    Ok(text.to_owned())
}

/// Adds, updates, pauses, resumes or removes a schedule of this host's
/// thread `id`, and returns both as they are after it.
fn change(
    core: &Core,
    id: &str,
    call: &ScheduleCall,
    timezone: &str,
    agent: bool,
) -> Result<(Thread, Schedule)> {
    let now = Timestamp::now();
    let mut store = core.state.store.lock();
    store.writable(id)?;
    let mut thread = store.thread(id)?;
    let past = "That time has passed; give one in the future";
    if call.op == ScheduleOp::Add {
        ensure!(
            thread.placement != Placement::Retired,
            "{} is closed; reopen it or pick another thread",
            thread.title
        );
        ensure!(
            !agent || !thread.delegated() || thread.delegation == Some(Delegation::Finished),
            "This thread closes once its parent accepts its work, and its schedules stop with it; ask the parent to set the schedule on a thread that stays"
        );
        ensure!(
            thread.schedules.len() < MAX_SCHEDULES,
            "A thread holds at most {MAX_SCHEDULES} schedules; remove one first"
        );
        zone(timezone)?;
        let mut schedule = Schedule {
            id: Uuid::new_v4().to_string(),
            title: bounded(
                call.title.as_deref().unwrap_or_default(),
                "title",
                MAX_TITLE,
            )?,
            prompt: bounded(
                call.prompt.as_deref().unwrap_or_default(),
                "prompt",
                MAX_PROMPT,
            )?,
            when: call
                .when()?
                .context("Say when it runs: time, with days, month_day or on; or every_minutes")?,
            timezone: timezone.trim().to_owned(),
            next_at: String::new(),
            paused: false,
            created_at: stamp(now),
            by: call.by.clone(),
            last_at: None,
            last_request: None,
            failures: 0,
        };
        ensure!(schedule.advance(now)?, "{past}");
        thread.schedules.push(schedule.clone());
        settle(&mut thread);
        store.save_thread(&thread)?;
        return Ok((thread, schedule));
    }
    let wanted = call.id()?;
    let mut after = None;
    let thread = store
        .edit_schedule(id, wanted, |schedule| {
            let keep = match call.op {
                ScheduleOp::Update => {
                    if let Some(title) = &call.title {
                        schedule.title = bounded(title, "title", MAX_TITLE)?;
                    }
                    if let Some(prompt) = &call.prompt {
                        schedule.prompt = bounded(prompt, "prompt", MAX_PROMPT)?;
                    }
                    let when = call.when()?;
                    if when.is_some() || call.timezone.is_some() {
                        if let Some(when) = when {
                            schedule.when = when;
                        }
                        if let Some(timezone) = &call.timezone {
                            zone(timezone)?;
                            schedule.timezone = timezone.trim().to_owned();
                        }
                        ensure!(schedule.advance(now)?, "{past}");
                    }
                    true
                }
                ScheduleOp::Pause => {
                    schedule.paused = true;
                    true
                }
                ScheduleOp::Resume => {
                    if schedule.paused {
                        // What came due meanwhile was paused, not missed.
                        ensure!(schedule.advance(now)?, "{past}");
                        schedule.paused = false;
                    }
                    true
                }
                ScheduleOp::Remove => false,
                ScheduleOp::Add | ScheduleOp::List | ScheduleOp::Run => {
                    bail!("Not a change to a schedule")
                }
            };
            after = Some(schedule.clone());
            Ok(keep)
        })?
        .with_context(|| format!("{} has no schedule {wanted}", thread.title))?;
    Ok((thread, after.context("No schedule changed")?))
}

/// Starts schedule `wanted` of this host's thread `id` now, beside its set
/// times, which stay as they are.
fn run_now(core: &Core, id: &str, wanted: &str) -> Result<Value> {
    let now = Timestamp::now();
    let (prompt, title, epochs) = {
        let store = core.state.store.lock();
        store.writable(id)?;
        let thread = store.thread(id)?;
        ensure!(
            thread.placement != Placement::Retired,
            "{} is closed; reopen it first",
            thread.title
        );
        let schedule = thread
            .schedules
            .iter()
            .find(|own| own.id == wanted)
            .with_context(|| format!("{} has no schedule {wanted}", thread.title))?;
        ensure!(
            !store.run_open(id, schedule)?,
            "Its last run has not ended yet"
        );
        (
            schedule.request(None, now, thread.persistent.is_some()),
            schedule.title.clone(),
            core.state.agent.epochs(id),
        )
    };
    let request = Uuid::new_v4().to_string();
    crate::queue::submit(
        core,
        id,
        prompt.clone(),
        Vec::new(),
        Vec::new(),
        crate::queue::Delivery::Queue,
        crate::queue::RequestOrigin::Scheduled {
            notice: crate::message::Notice::Reminder { text: prompt },
            request: Some(request.clone()),
        },
        epochs,
    )?;
    let edited = core
        .state
        .store
        .lock()
        .edit_schedule(id, wanted, |schedule| {
            schedule.last_at = Some(stamp(now));
            schedule.last_request = Some(request);
            Ok(true)
        })?;
    if let Some(thread) = edited {
        crate::warps::emit_thread(core, &thread)?;
    }
    Ok(json!({"id": wanted, "title": title, "started": true}))
}

/// The schedules `caller` may see, soonest first and paused ones last: its
/// own, or for the user and a thread that acts for them every open thread's
/// on every linked host, from this host's copies.
fn list(core: &Core, caller: &str, agent: bool) -> Result<Value> {
    let threads: Vec<Thread> = {
        let store = core.state.reader.lock();
        if agent && !store.thread(caller)?.delegate {
            vec![store.thread(caller)?]
        } else {
            store.threads()?
        }
    };
    let own_host = &core.state.host;
    let mut found: Vec<(bool, String, Value)> = Vec::new();
    for thread in &threads {
        if thread.placement == Placement::Retired || thread.deleted {
            continue;
        }
        for schedule in &thread.schedules {
            let mut entry = schedule.listed(thread);
            if thread.host == *own_host {
                entry["computer"] = json!(crate::remote_control::computer_name());
            } else {
                let peer = core.state.peers.get(&thread.host);
                entry["computer"] = json!(
                    peer.as_ref()
                        .map_or_else(|| thread.host.clone(), |peer| peer.name.clone())
                );
                if !peer.is_some_and(|peer| peer.session.connected()) {
                    // What it last said; it may have run or changed since.
                    entry["offline"] = json!(true);
                }
            }
            found.push((schedule.paused, schedule.next_at.clone(), entry));
        }
    }
    found.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
    let schedules: Vec<Value> = found.into_iter().map(|(_, _, entry)| entry).collect();
    Ok(json!({"localTime": crate::sleep::local_time(), "schedules": schedules}))
}
