import { useEffect, useState } from 'react';
import type { Thread } from '../../types';
import { askChief } from '../data/actions';
import { titleOf } from '../data/model';
import { go } from '../data/route';
import {
  changeSchedule,
  lastWords,
  nextWords,
  useSchedules,
  whenWords,
  zoneWords,
  type Scheduled,
} from '../data/schedules';
import { Icon } from '../ui/icons';
import { useWhere } from '../ui/ThreadHost';

/**
 * Schedules: what the user's threads start by themselves, on this computer and every linked one,
 * the next to run first. A row says what, when and where; it opens to the words the thread is
 * given and the few things to do about it. New ones, and changes, are asked of the Chief.
 */
export function SchedulesPage({ chief }: { chief: Thread | undefined }) {
  const all = useSchedules();
  const [open, setOpen] = useState<string>();
  useMinute();
  const ask = chief && (
    <button
      className="btn sm ring"
      type="button"
      onClick={() => askChief(chief, 'Set up a schedule: ')}
    >
      <Icon name="plus" size={14} />
      New schedule
    </button>
  );
  return (
    <div className="th-body">
      <div className="th-col page-col">
        <div className="page-h has-seg">
          <div>
            <h2>Schedules</h2>
            <p>
              {all.length
                ? 'Work your threads start by themselves. To add or change one, tell the Chief.'
                : 'Work your threads start by themselves, at the times you choose.'}
            </p>
          </div>
          {all.length > 0 && ask}
        </div>
        {all.length ? (
          <ul className="sch">
            {all.map((each) => (
              <Row
                key={each.schedule.id}
                each={each}
                open={open === each.schedule.id}
                onToggle={() =>
                  setOpen((now) => (now === each.schedule.id ? undefined : each.schedule.id))
                }
              />
            ))}
          </ul>
        ) : (
          <div className="sch-none">
            <p>
              Tell the Chief what to do and when, such as “every weekday at 9, sum up what changed
              overnight”. It can run on this computer or on any computer you linked.
            </p>
            {ask}
          </div>
        )}
      </div>
    </div>
  );
}

function Row({ each, open, onToggle }: { each: Scheduled; open: boolean; onToggle(): void }) {
  const { thread, schedule, pending } = each;
  const where = useWhere(thread);
  const [removing, setRemoving] = useState(false);
  const zone = schedule.when.everyMinutes ? '' : zoneWords(schedule.timezone);
  const id = `schedule-${schedule.id}`;
  const next = schedule.paused ? 'Paused' : nextWords(schedule.nextAt);
  const busy = !!pending || where.down;
  return (
    <li className={`sch-i${open ? ' is-open' : ''}${schedule.paused ? ' is-paused' : ''}`}>
      <button
        className="sch-r"
        type="button"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          setRemoving(false);
          onToggle();
        }}
      >
        <span className="sch-m">
          <b>{schedule.title}</b>
          <small>
            {whenWords(schedule.when)}
            {zone && `, ${zone}`}
          </small>
        </span>
        <span className={`sch-w${where.down ? ' is-down' : ''}`}>
          <Icon name={where.mark} size={14} />
          <bdi>{where.name}</bdi>
        </span>
        <span className="sch-n">{next}</span>
        <Icon name="down" size={14} stroke={2.2} />
      </button>
      {open && (
        <div className="sch-d" id={id}>
          <p className="sch-p">{schedule.prompt}</p>
          <p className="sch-s">
            Runs in{' '}
            <button
              className="link"
              type="button"
              onClick={() => go({ page: 'thread', id: thread.id })}
            >
              {titleOf(thread)}
            </button>
            {schedule.lastAt && `. Last ran ${lastWords(schedule.lastAt)}`}.
          </p>
          {where.down && (
            <p className="sch-s is-down">
              {where.name} isn’t answering, so this can’t be changed from here. It still runs there
              while that computer is on.
            </p>
          )}
          {removing ? (
            <div className="sch-a" role="group" aria-label={`Remove ${schedule.title}?`}>
              <span>Remove this schedule?</span>
              <button
                className="btn sm pri"
                type="button"
                disabled={busy}
                onClick={() => void changeSchedule(each, 'remove')}
              >
                Remove
              </button>
              <button className="btn sm ghost" type="button" onClick={() => setRemoving(false)}>
                Keep it
              </button>
            </div>
          ) : (
            <div className="sch-a">
              <button
                className="btn sm ring"
                type="button"
                disabled={busy}
                onClick={() => void changeSchedule(each, schedule.paused ? 'resume' : 'pause')}
              >
                <Icon name={schedule.paused ? 'play' : 'pause'} size={14} />
                {schedule.paused ? 'Resume' : 'Pause'}
              </button>
              <button
                className="btn sm ghost"
                type="button"
                disabled={busy}
                onClick={() => void changeSchedule(each, 'run')}
              >
                {pending === 'run' ? 'Starting…' : 'Run now'}
              </button>
              <button
                className="btn sm ghost"
                type="button"
                disabled={busy}
                onClick={() => setRemoving(true)}
              >
                Remove
              </button>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

/** Redraws once a minute, so "Today 14:00" doesn't outlive its time. */
function useMinute() {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((count) => count + 1), 60_000);
    return () => clearInterval(timer);
  }, []);
}
