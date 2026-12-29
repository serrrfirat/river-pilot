import { memo, useState } from 'react';
import { duration, toolHeading, useNow } from '../../Trace';
import type { Item } from '../../types';
import type { WorkRun } from '../../WorkBlock';
import { Icon, type IconName } from '../ui/icons';
import { WorkDots, type WorkKind } from '../ui/workDots';
import { nowKind } from './working';

/**
 * The work behind an answer, folded into one line: "Worked for 6m 12s" and
 * what it did, or "Working" and what it does now. Open it for each step, and
 * a step for its detail: a command's output, a thought, a change.
 */
export const WorkFold = memo(function WorkFold({
  run,
  stopped,
  titles,
  opened = false,
  answer,
  doing,
  doingKind,
  gist,
}: {
  run: WorkRun;
  /** The turn ended without finishing: stopped by the user or cut short. */
  stopped?: boolean;
  titles: Record<string, string>;
  /** Shows each step from the start, as when the user asked its answer for them. */
  opened?: boolean;
  /** The answer this work led to, when the work shows only on that answer's asking. */
  answer?: string;
  /** What the thread does, live, when it is more than Working: "Trying again", "Compacting…". */
  doing?: string;
  /** The dot display for `doing`, when it says more than the step under way. */
  doingKind?: WorkKind;
  /** What the finished work was about, in place of a count of its steps. */
  gist?: string;
}) {
  const live =
    run.continuing ||
    run.items.some((item) => item.state === 'running' || item.state === 'pending');
  const [open, setOpen] = useState(opened);
  const now = useNow(live);
  const time = duration(run.items, now);
  const current = live ? [...run.items].reverse().find((item) => item.kind === 'tool') : undefined;
  return (
    <div className={`wf${live ? ' is-live' : ''}${open ? ' is-open' : ''}`} data-work-of={answer}>
      <button
        className="wf-h"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {live ? (
          <>
            <WorkDots kind={doingKind ?? nowKind(run.items)} />
            <b>{doing ?? 'Working'}</b>
            {time && <span className="wf-t mono">{time}</span>}
            {current && <span className="wf-now">{stepWords(current, titles)}</span>}
          </>
        ) : stopped ? (
          <>
            <span className="wf-ok is-stop">
              <Icon name="pause" size={11} stroke={2.4} />
            </span>
            <b>{time ? `Stopped after ${time}` : 'Stopped'}</b>
            <span className="wf-sum">{summary(run.items)}</span>
          </>
        ) : (
          <>
            <span className="wf-ok">
              <Icon name="check" size={12} stroke={2.6} />
            </span>
            <b>{time ? `Worked for ${time}` : 'Worked'}</b>
            <span className="wf-sum">{gist ?? summary(run.items)}</span>
          </>
        )}
        <span className="wf-c">
          <Icon name="down" size={13} stroke={2} />
        </span>
      </button>
      {open && (
        <ol className="wis">
          {run.items.map((item) => (
            <WorkItem key={item.id} item={item} titles={titles} />
          ))}
        </ol>
      )}
    </div>
  );
});

function WorkItem({ item, titles }: { item: Item; titles: Record<string, string> }) {
  const [open, setOpen] = useState(false);
  if (item.kind === 'reasoning') {
    const secs = seconds(item);
    const text = item.text.trim();
    return (
      <li className="wi is-think">
        <button
          className="wi-h"
          type="button"
          aria-expanded={open}
          disabled={!text}
          onClick={() => setOpen((value) => !value)}
        >
          <Icon name="bulb" size={14} />
          <span className="v">{secs ? `Thought for ${secs}s` : 'Thought it through'}</span>
          {text && (
            <span className="wi-c">
              <Icon name="down" size={12} stroke={2} />
            </span>
          )}
        </button>
        {open && <p className="wi-think">{text}</p>}
      </li>
    );
  }
  if (item.kind === 'compaction')
    return (
      <li className="wi">
        <div className="wi-h is-row">
          <Icon name="archive" size={14} />
          <span className="v">Compacted the conversation</span>
        </div>
      </li>
    );
  const tool = item.tool;
  if (!tool) return null;
  const running = item.state === 'running' || item.state === 'pending';
  const { verb, object } = toolHeading(item, titles);
  const output = tool.output?.trim() ?? '';
  const command = tool.name === 'bash' || tool.name === 'shell';
  const detail = command || (output && output.length > 0);
  return (
    <li className="wi">
      <button
        className="wi-h"
        type="button"
        aria-expanded={open}
        disabled={!detail}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name={toolIcon(tool.name)} size={14} />
        <span className="v">{command ? (running ? 'Running' : 'Ran') : verb || tool.name}</span>
        {command ? <code>{object}</code> : object ? <span className="x">{object}</span> : null}
        {command && item.tool?.exitCode ? (
          <span className="x is-bad">exit {item.tool.exitCode}</span>
        ) : null}
        {detail && (
          <span className="wi-c">
            <Icon name="down" size={12} stroke={2} />
          </span>
        )}
      </button>
      {open && (
        <div className="term">
          {command && (
            <div className="term-h">
              <span className="mono">$ {commandOf(item)}</span>
              <span className="grow" />
              {running ? (
                <span className="term-x is-run">
                  <WorkDots kind="run" />
                  running
                </span>
              ) : (
                <span className={`term-x${item.tool?.exitCode ? ' is-bad' : ''}`}>
                  exit {item.tool?.exitCode ?? 0}
                </span>
              )}
            </div>
          )}
          <pre>{output || (running ? '' : 'No output.')}</pre>
        </div>
      )}
    </li>
  );
}

function seconds(item: Item): number {
  const start = Date.parse(item.at ?? '');
  const end = Date.parse(item.doneAt ?? '');
  return Number.isFinite(start) && Number.isFinite(end) && end > start
    ? Math.max(1, Math.round((end - start) / 1000))
    : 0;
}

function argsOf(item: Item): Record<string, unknown> {
  const value = item.tool?.arguments;
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>;
  if (typeof value === 'string')
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {
      // Not JSON: no arguments to read.
    }
  return {};
}

function commandOf(item: Item): string {
  const command = argsOf(item).command;
  return typeof command === 'string' ? command : '';
}

/** What the live line says the thread is doing now. */
function stepWords(item: Item, titles: Record<string, string>): string {
  const { verb, object } = toolHeading(item, titles);
  if (item.tool?.name === 'bash' || item.tool?.name === 'shell') return `Running ${object}`;
  return [verb, object].filter(Boolean).join(' ');
}

const ICONS: Record<string, IconName> = {
  bash: 'terminal',
  shell: 'terminal',
  code_execution: 'terminal',
  read_file: 'file',
  edit_file: 'pencil',
  write_file: 'pencil',
  search: 'search',
  web_search: 'globe',
  open_page: 'globe',
  create_plan: 'list',
  update_plan: 'list',
  create_brief: 'book',
  update_brief: 'book',
  read_brief: 'book',
  delegate: 'flag',
  read_thread: 'message',
  commit: 'commit',
  merge_pr: 'merge',
  attach_pr: 'pr',
  pr_status: 'pr',
  watch_pr: 'eye',
  ask_question: 'message',
  scratchpad: 'pencil',
  view_image: 'scan',
};

const toolIcon = (name: string): IconName => ICONS[name] ?? 'dot';

/** The work in one line: "Ran 2 commands · read 1 file · edited 3 files". */
export function summary(items: readonly Item[]): string {
  let commands = 0;
  let searches = 0;
  let thoughts = 0;
  let other = 0;
  const read = new Set<string>();
  const edited = new Set<string>();
  for (const item of items) {
    if (item.kind === 'reasoning') thoughts++;
    if (item.kind !== 'tool' || !item.tool) continue;
    const name = item.tool.name;
    const args = argsOf(item);
    const path = typeof args.path === 'string' ? args.path : '';
    if (name === 'bash' || name === 'shell' || name === 'code_execution') commands++;
    else if (name === 'read_file') read.add(path || item.id);
    else if (name === 'edit_file' || name === 'write_file') edited.add(path || item.id);
    else if (name === 'web_search' || name === 'search' || name === 'open_page') searches++;
    else other++;
  }
  const count = (n: number, one: string, many: string) => (n === 1 ? one : `${n} ${many}`);
  const parts = [
    commands && `Ran ${count(commands, 'a command', 'commands')}`,
    read.size && `read ${count(read.size, '1 file', 'files')}`,
    edited.size && `edited ${count(edited.size, '1 file', 'files')}`,
    searches && `searched ${count(searches, 'once', 'times')}`,
    other && `${count(other, '1 other step', 'other steps')}`,
    !commands &&
      !read.size &&
      !edited.size &&
      !searches &&
      !other &&
      thoughts &&
      'thought it through',
  ].filter(Boolean) as string[];
  const words = parts.join(' · ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
