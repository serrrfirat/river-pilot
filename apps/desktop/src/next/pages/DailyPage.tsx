import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { listen } from '@tauri-apps/api/event';
import { act, backend } from '../../api';
import { copyText } from '../../clipboard';
import { fitTextHeight } from '../../composerAssist';
import { dayMarkdown, dayTitle, shiftDate, shortDay } from '../../dailyOutline';
import { unsavedDaily } from '../../dailyWriter';
import { openFileDialog } from '../../fileDialog';
import { KeyConfig } from '../../keys';
import { Markdown } from '../../Markdown';
import { openWebUrl, safeWebUrl } from '../../openLink';
import { reportUnscoped } from '../../report';
import { fetchWhenSubscribed } from '../../subscribed';
import type {
  DailyBlock,
  DailyDay,
  DailyFile,
  DailyOp,
  DailyPageSummary,
  DailyPageView,
  Thread,
} from '../../types';
import { useDaily, type Caret } from '../../useDaily';
import { useDayNews } from '../data/dayNews';
import { chiefOf, isWorking, needsOf } from '../data/model';
import { go as goTo } from '../data/route';
import { useApp } from '../data/store';
import { useDismiss } from '../ui/dismiss';
import { Icon } from '../ui/icons';
import { WorkDots } from '../ui/workDots';
import { DailyItemCard } from './DailyItemCard';

/** Inline Markdown or a time worth rendering; anything else shows as plain text. */
const MARKUP = /[*_`[\]<>~$\\|#]|https?:\/\/|\d:\d\d/;
/** A time in an item means its day: local noon of that date. */
const dayTime = (date: string) => `${date}T12:00`;

/**
 * The Chief's Daily tab: one page per day that the user and every thread
 * write. Items are edited in place as an outline (Enter splits, Tab nests,
 * Backspace on an empty item removes it), ticked by anyone, and an item can
 * open a subpage where threads post results. `onUnread` hears how much is
 * unread as the page knows it, in the same frame.
 */
export function DailyPage({ onUnread }: { onUnread?: (unread: number) => void }) {
  const config = useApp((state) => state.config);
  return (
    <KeyConfig value={config}>
      <DailyView onUnread={onUnread} />
    </KeyConfig>
  );
}

function DailyView({ onUnread }: { onUnread?: (unread: number) => void }) {
  const threads = useApp((state) => state.threads);
  const daily = useDaily(reportUnscoped);
  const news = useDayNews(daily);
  const waiting = useApp(
    (state) => state.notices.length + needsOf(state).filter((need) => !need.dismissed).length,
  );
  // The item opened to what it is about, one at a time.
  const [opened, setOpened] = useState<string>();
  const read = !!daily.shown;
  useLayoutEffect(() => {
    if (read) onUnread?.(daily.unread);
  }, [read, daily.unread, onUnread]);
  const { shown, blocks, outline, page, setPage, setDate, setHighlight } = daily;
  if (page)
    return (
      <Subpage
        key={page}
        id={page}
        threads={threads}
        back={(target) => {
          setPage(undefined);
          if (target) {
            setDate(target.date === shown?.today ? undefined : target.date);
            setHighlight(target.block);
          }
        }}
      />
    );
  if (!shown)
    return (
      <div className="th-body">
        <div className="th-col page-col">
          {daily.error ? (
            <div className="day-empty">
              <p>Couldn’t read Daily just now.</p>
              <button className="btn sm ring" type="button" onClick={daily.reload}>
                Try again
              </button>
            </div>
          ) : (
            <p className="day-empty" aria-busy="true">
              <span className="spin sm" aria-hidden="true" /> Opening today’s page…
            </p>
          )}
        </div>
      </div>
    );

  const today = shown.today;
  const isToday = shown.date === today;
  const pages = new Map(shown.pages.map((summary) => [summary.id, summary]));
  const authorOf = (id: string) => threads.find((thread) => thread.id === id);
  const lastTop = outline.filter((row) => row.depth === 0).at(-1)?.block.id;
  const chief = chiefOf(threads);
  const inbox = inboxOf(outline);
  return (
    <div className="th-body">
      <div className="th-col page-col day-col">
        <header className="page-h day-h">
          <h2>{dayTitle(shown.date, today)}</h2>
          <DayTools daily={daily} blocks={blocks} />
          <p>
            {isToday
              ? chief
                ? 'One page for today: what is planned and what got done. The Chief starts it each morning, and you and every thread write the rest. What needs your decision waits in Needs you.'
                : 'One page for today. You and every thread write here. A thread can add items and tick any box, and changes only what it wrote.'
              : shown.date < today
                ? 'An earlier day. What wasn’t ticked here carried over to the next day you opened.'
                : 'A day ahead. What you add here waits on that day’s page.'}
          </p>
        </header>
        <Unsaved keep={(text) => daily.writer.keep(text)} />
        <ul className="daily" aria-label={`Daily for ${dayTitle(shown.date, today)}`}>
          {isToday && waiting > 0 && <NeedsLine waiting={waiting} />}
          {outline.map(({ block, depth }, index) => (
            <Fragment key={block.id}>
              <Item
                block={block}
                depth={depth}
                page={block.page ? pages.get(block.page) : undefined}
                author={block.author === 'user' ? undefined : authorOf(block.author)}
                inbox={block.id === inbox.id}
                ends={block.id === inbox.end}
                // Under the inbox, its writer's name is on the inbox itself.
                quiet={inbox.items.has(block.id) && block.author === inbox.author}
                isNew={!block.checked && (!!block.unread || news.has(block.id))}
                pageIsNew={!!block.page && news.has(block.page)}
                editing={daily.editing?.id === block.id ? daily.editing : undefined}
                highlighted={daily.highlight === block.id}
                opened={opened === block.id}
                toggle={
                  // The inbox heads its items; its own page is the morning's whole picture.
                  block.id === inbox.id || !block.text.trim()
                    ? undefined
                    : () => {
                        daily.seen(block);
                        news.drop(block.id);
                        setOpened((now) => (now === block.id ? undefined : block.id));
                      }
                }
                edit={(caret) => {
                  daily.seen(block);
                  news.drop(block.id);
                  daily.edit(block.id, caret);
                }}
                stop={() =>
                  daily.setEditing((current) => (current?.id === block.id ? undefined : current))
                }
                typed={(text) => daily.typed(block, text)}
                keyed={(event) => daily.keyed(block, index, event)}
                check={(checked) => {
                  news.drop(block.id);
                  daily.check(block, checked);
                }}
                go={daily.go}
                openPage={() => {
                  daily.seen(block);
                  news.drop(block.id);
                  if (block.page) {
                    news.drop(block.page);
                    setPage(block.page);
                  } else daily.addPage(block);
                }}
                remove={() => daily.remove(block)}
              />
              {opened === block.id && (
                <li className="ic-row" style={{ '--depth': depth } as CSSProperties}>
                  <DailyItemCard
                    key={block.page}
                    block={block}
                    author={authorOf(block.author)}
                    openPage={() => block.page && setPage(block.page)}
                  />
                </li>
              )}
              {block.id === inbox.id && inbox.empty && !block.page && (
                <InboxWriting author={authorOf(block.author)} />
              )}
            </Fragment>
          ))}
          <AddItem
            empty={!outline.length}
            isToday={isToday}
            add={(text) => daily.insert({ after: lastTop }, text)}
          />
        </ul>
        {isToday && (
          <p className="page-foot">
            <Icon name="calendar" size={14} />
            What wasn’t ticked on the last day you used carries over here.
            <button className="link" type="button" onClick={() => daily.go(shiftDate(today, -1))}>
              Open {shortDay(shiftDate(today, -1))}
            </button>
          </p>
        )}
      </div>
    </div>
  );
}

/** What waits on the user, in a line that opens it: decisions are made there, not here. */
function NeedsLine({ waiting }: { waiting: number }) {
  return (
    <li className="dl-needs">
      <button type="button" onClick={() => goTo({ page: 'needs' })}>
        <Icon name="inbox" size={17} />
        <span>{waiting === 1 ? '1 thing waits' : `${waiting} things wait`} in Needs you</span>
        <Icon name="right" size={15} stroke={2} />
      </button>
    </li>
  );
}

/** Moving between days, unread items, and copying the day. */
function DayTools({ daily, blocks }: { daily: ReturnType<typeof useDaily>; blocks: DailyBlock[] }) {
  const shown = daily.shown!;
  // The day in view is read, so what is left is on other days.
  const unreadOn = shown.unreadDates.includes(shown.date)
    ? ''
    : shown.unreadDates.length === 1
      ? ` on ${shortDay(shown.unreadDates[0])}`
      : ' on other days';
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  useDismiss(wrap, open, () => setOpen(false));
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="page-tools day-tools">
      {daily.unread > 0 && (
        <button
          className="btn sm ring day-unread"
          type="button"
          title="Go to the first day with something unread"
          onClick={() => daily.firstUnread && daily.go(daily.firstUnread)}
        >
          <span className="udot" aria-hidden="true" />
          {`${daily.unread} unread${unreadOn}`}
        </button>
      )}
      <span className="day-nav" role="group" aria-label="Day">
        <button
          className="sq-btn"
          type="button"
          aria-label="Previous day"
          onClick={() => daily.go(shiftDate(shown.date, -1))}
        >
          <Icon name="left" size={16} />
        </button>
        <button
          className="btn sm ghost"
          type="button"
          disabled={shown.date === shown.today}
          onClick={() => daily.go(shown.today)}
        >
          Today
        </button>
        <button
          className="sq-btn"
          type="button"
          aria-label="Next day"
          onClick={() => daily.go(shiftDate(shown.date, 1))}
        >
          <Icon name="right" size={16} />
        </button>
      </span>
      <span className="th-mn" ref={wrap}>
        <button
          className={`sq-btn${open ? ' is-on' : ''}`}
          type="button"
          aria-label="More for this day"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((now) => !now)}
        >
          <Icon name={copied ? 'check' : 'more'} size={16} />
        </button>
        {open && (
          <div className="menu-pop th-pop" role="menu" aria-label="This day">
            <button
              role="menuitem"
              type="button"
              onClick={() => {
                setOpen(false);
                void copyText(dayMarkdown(shown.date, blocks)).then(
                  () => setCopied(true),
                  reportUnscoped,
                );
              }}
            >
              <Icon name="copy" size={15} />
              <span>Copy as Markdown</span>
            </button>
          </div>
        )}
      </span>
    </div>
  );
}

/** Text typed here that could not be saved anywhere: kept until tried again or let go. */
function Unsaved({ keep }: { keep(text: string): void }) {
  const [texts, setTexts] = useState(unsavedDaily.get);
  useEffect(() => unsavedDaily.subscribe(() => setTexts(unsavedDaily.get())), []);
  if (!texts.length) return null;
  return (
    <ul className="day-unsaved" role="alert" aria-label="Not saved">
      {texts.map((text, index) => (
        <li key={index}>
          <span>
            <b>Not saved yet:</b> {text}
          </span>
          <button
            className="btn sm ring"
            type="button"
            onClick={() => {
              unsavedDaily.remove(index);
              keep(text);
            }}
          >
            Try again
          </button>
          <button className="btn sm ghost" type="button" onClick={() => unsavedDaily.remove(index)}>
            Discard
          </button>
        </li>
      ))}
    </ul>
  );
}

function Item({
  block,
  depth,
  page,
  author,
  inbox = false,
  ends = false,
  quiet = false,
  isNew = false,
  pageIsNew = false,
  editing,
  highlighted,
  opened,
  toggle,
  edit,
  stop,
  typed,
  keyed,
  check,
  go,
  openPage,
  remove,
}: {
  block: DailyBlock;
  depth: number;
  page?: DailyPageSummary;
  author?: Thread;
  /** The day's inbox, which heads the items written under it. */
  inbox?: boolean;
  /** The last row of the inbox and what is under it. */
  ends?: boolean;
  /** Leaves out who wrote it, said once on the row above. */
  quiet?: boolean;
  /** A thread wrote or changed it since you last looked at this day. */
  isNew?: boolean;
  /** Its page has something since then too. */
  pageIsNew?: boolean;
  editing?: { caret: Caret; request: number };
  highlighted: boolean;
  /** What it is about shows under it. */
  opened: boolean;
  /** Shows or hides what it is about, for an item that has more to say than its words. */
  toggle?(): void;
  edit(caret: Caret): void;
  stop(): void;
  typed(text: string): void;
  keyed(event: KeyboardEvent<HTMLTextAreaElement>): void;
  check(checked: boolean): void;
  go(date: string): void;
  openPage(): void;
  remove(): void;
}) {
  const area = useRef<HTMLTextAreaElement>(null);
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  useDismiss(wrap, open, () => setOpen(false));
  useLayoutEffect(() => {
    if (area.current) fitTextHeight(area.current, 0, '0');
  });
  useLayoutEffect(() => {
    const element = area.current;
    if (!editing || !element) return;
    element.focus();
    const caret = editing.caret === 'end' ? element.value.length : editing.caret;
    element.setSelectionRange(caret, caret);
  }, [editing?.request, editing?.caret, editing]);
  const by = block.author === 'user' ? undefined : (author?.title ?? 'A thread');
  const label = block.text.trim() || 'Empty item';
  // A thread's item opens where it is clicked; your own you click to edit, and its arrow opens it.
  const opens = !!toggle && block.author !== 'user';
  return (
    <li
      className={[
        'dl',
        depth ? 'is-kid' : '',
        block.checked ? 'is-done' : '',
        isNew ? 'is-unread' : '',
        inbox ? 'is-inbox' : '',
        ends ? 'is-end' : '',
        highlighted ? 'is-hi' : '',
        editing ? 'is-editing' : '',
        opens ? 'is-opens' : '',
        opened ? 'is-open' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-block={block.id}
      style={{ '--depth': depth } as CSSProperties}
    >
      <button
        className={`ck${block.checked ? ' is-on' : ''}`}
        type="button"
        role="checkbox"
        aria-checked={!!block.checked}
        aria-label={label}
        onClick={() => check(!block.checked)}
      >
        {block.checked && <Icon name="check" size={11} stroke={3} />}
      </button>
      {editing ? (
        <textarea
          ref={area}
          className="dl-t dl-edit"
          aria-label="Item"
          rows={1}
          value={block.text}
          onChange={(event) => typed(event.target.value)}
          onKeyDown={keyed}
          onBlur={() =>
            // Moving an item can blur it for a moment; stop only if focus left.
            requestAnimationFrame(() => {
              if (document.activeElement !== area.current) stop();
            })
          }
        />
      ) : (
        <div
          className="dl-t"
          {...(opens ? {} : { role: 'textbox', tabIndex: 0, 'aria-label': label })}
          onClick={(event) => {
            if ((event.target as HTMLElement).closest('a, button')) return;
            if (opens) toggle();
            else edit('end');
          }}
          onFocus={(event) => {
            if (!opens && event.target === event.currentTarget) edit('end');
          }}
        >
          {!block.text ? (
            <span className="dl-blank"> </span>
          ) : MARKUP.test(block.text) ? (
            <div className="md-body">
              <Markdown
                text={block.text}
                at={dayTime(block.date)}
                threadId={author?.id}
                cwd={author?.cwd}
              />
            </div>
          ) : (
            block.text
          )}
        </div>
      )}
      <span className="dl-meta">
        {block.carriedFrom && (
          <button
            className="dl-chip"
            type="button"
            title="Carried over from this day"
            onClick={() => go(block.carriedFrom!.date)}
          >
            <Icon name="undo" size={12} />
            {shortDay(block.carriedFrom.date)}
          </button>
        )}
        {block.carriedTo && (
          <button
            className="dl-chip"
            type="button"
            title="Carried over to this day"
            onClick={() => go(block.carriedTo!)}
          >
            <Icon name="right" size={12} />
            {shortDay(block.carriedTo)}
          </button>
        )}
        {page && (!opens || page.results > 0) && (
          <button
            className={`dl-chip is-page${page.unread || pageIsNew ? ' is-unread' : ''}`}
            type="button"
            title="Open its page"
            aria-label={`Open the page ${page.title}${page.results ? `, ${page.results} results` : ''}`}
            onClick={openPage}
          >
            <Icon name="file" size={12} />
            <span>{page.title}</span>
            {page.results > 0 && <small>{page.results}</small>}
          </button>
        )}
        {quiet ? null : by ? (
          <button
            className="dl-by"
            type="button"
            title={`Written by ${by}. Open the thread.`}
            onClick={() => author && goTo({ page: 'thread', id: author.id })}
          >
            {by}
          </button>
        ) : (
          <span className="dl-by is-you">You</span>
        )}
        {isNew && (
          <span className="udot" role="img" aria-label="New" title="New since you last looked" />
        )}
        <span className="th-mn dl-mn" ref={wrap}>
          <button
            className={`sq-btn sm${open ? ' is-on' : ''}`}
            type="button"
            aria-label={`More for ${label}`}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => setOpen((now) => !now)}
          >
            <Icon name="more" size={15} />
          </button>
          {open && (
            <div className="menu-pop th-pop" role="menu" aria-label={label}>
              {opens && (
                <button
                  role="menuitem"
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    edit('end');
                  }}
                >
                  <Icon name="pencil" size={15} />
                  <span>Edit</span>
                </button>
              )}
              <button
                role="menuitem"
                type="button"
                onClick={() => {
                  setOpen(false);
                  openPage();
                }}
              >
                <Icon name="file" size={15} />
                <span>{page ? 'Open its page' : 'Give it a page'}</span>
              </button>
              <button
                className="danger"
                role="menuitem"
                type="button"
                onClick={() => {
                  setOpen(false);
                  remove();
                }}
              >
                <Icon name="trash" size={15} />
                <span>Delete</span>
              </button>
            </div>
          )}
        </span>
        {toggle ? (
          <button
            className="dl-tg"
            type="button"
            aria-expanded={opened}
            aria-label={`${opened ? 'Close' : 'Open'} ${label}`}
            onClick={toggle}
          >
            <Icon name="right" size={15} stroke={2} />
          </button>
        ) : (
          <span className="dl-tg" aria-hidden="true" />
        )}
      </span>
    </li>
  );
}

/**
 * Where the day's inbox is in the outline: its block, who wrote it, the rows
 * under it, its group's last row, and whether anything is under it yet.
 */
function inboxOf(outline: readonly { block: DailyBlock; depth: number }[]) {
  const start = outline.findIndex(({ block, depth }) => depth === 0 && block.inbox);
  if (start < 0) return { items: new Set<string>(), empty: false } as const;
  const block = outline[start]!.block;
  const after = outline.findIndex((row, index) => index > start && row.depth === 0);
  const rows = outline.slice(start + 1, after < 0 ? undefined : after);
  return {
    id: block.id,
    author: block.author,
    items: new Set(rows.map((row) => row.block.id)),
    end: (rows.at(-1) ?? outline[start]!).block.id,
    empty: !rows.length,
  } as const;
}

/** Under an inbox nothing is written in yet, while its writer is at work on it. */
function InboxWriting({ author }: { author?: Thread }) {
  if (!author || !isWorking(author)) return null;
  return (
    <li className="dl is-kid dl-wait" style={{ '--depth': 1 } as CSSProperties} role="status">
      <WorkDots kind="read" />
      <span>Reading your threads and connectors</span>
    </li>
  );
}

/** The last row: type an item and press Enter to add it to the end of the day. */
function AddItem({
  empty,
  isToday,
  add,
}: {
  empty: boolean;
  isToday: boolean;
  add(text: string): void;
}) {
  const [text, setText] = useState('');
  return (
    <li className="dl is-new">
      <span className="ck is-ghost" aria-hidden="true">
        <Icon name="plus" size={11} stroke={2.4} />
      </span>
      <input
        value={text}
        placeholder={empty && isToday ? 'What do you want to do today?' : 'Add an item'}
        aria-label="Add an item"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          const typed = text.trim();
          if (!typed) return;
          add(typed);
          setText('');
        }}
      />
    </li>
  );
}

/**
 * An item's page: what it is about, and what threads posted to it as
 * results, with files. The user edits it, attaches files, and adds notes.
 */
function Subpage({
  id,
  threads,
  back,
}: {
  id: string;
  threads: readonly Thread[];
  back(target?: { date: string; block: string }): void;
}) {
  const [view, setView] = useState<DailyPageView>();
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<{ title: string; body: string; revision: number }>();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState('');
  const markRefused = useRef(false);
  useEffect(() => {
    let active = true;
    const load = () =>
      void backend<DailyPageView>('daily', { page: id }).then(
        (data) => {
          if (!active) return;
          setView(data);
          setFailed(false);
          if (data.page.unread && !markRefused.current)
            void act({ action: 'daily', op: { op: 'seen', page: id } }).catch((error: unknown) => {
              markRefused.current = true;
              reportUnscoped(error);
            });
        },
        (error: unknown) => {
          if (!active) return;
          console.debug('Daily page', error);
          setFailed(true);
        },
      );
    const stop = listen('river-pilot-daily', load);
    const resync = listen('river-pilot-resync', load);
    fetchWhenSubscribed([stop, resync], load, () => active);
    return () => {
      active = false;
      void stop.then((unlisten) => unlisten()).catch(() => {});
      void resync.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [id]);
  const run = (op: DailyOp, done?: () => void) => {
    setBusy(true);
    setRefused('');
    void act({ action: 'daily', op })
      .then(
        () => done?.(),
        (error: unknown) =>
          setRefused(
            (error instanceof Error ? error.message : String(error)).replace(/^Error: /, ''),
          ),
      )
      .finally(() => setBusy(false));
  };
  const byline = (author: string, at: string): ReactNode => {
    const thread = author === 'user' ? undefined : threads.find((each) => each.id === author);
    return (
      <span className="sp-by">
        {author === 'user' ? (
          <b>You</b>
        ) : (
          <button
            className="link"
            type="button"
            onClick={() => thread && goTo({ page: 'thread', id: thread.id })}
          >
            {thread?.title ?? 'A thread'}
          </button>
        )}
        <time dateTime={at}>
          {new Date(at).toLocaleString(undefined, {
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
          })}
        </time>
      </span>
    );
  };
  const backTo = view?.block && { date: view.block.date, block: view.block.id };
  const top = (
    <div className="sp-top">
      <button className="btn sm ghost" type="button" onClick={() => back(backTo || undefined)}>
        <Icon name="left" size={15} />
        {view?.block ? shortDay(view.block.date) : 'Daily'}
      </button>
      {view && !editing && (
        <span className="sp-acts">
          <button
            className="btn sm ring"
            type="button"
            onClick={() =>
              setEditing({
                title: view.page.title,
                body: view.page.body,
                revision: view.page.revision,
              })
            }
          >
            <Icon name="pencil" size={14} />
            Edit
          </button>
          <button
            className="btn sm ghost"
            type="button"
            disabled={busy}
            onClick={() =>
              void openFileDialog({ multiple: false, title: 'Attach a file' }).then((path) => {
                if (path) run({ op: 'attach', page: id, path });
              }, reportUnscoped)
            }
          >
            <Icon name="paperclip" size={14} />
            Attach a file…
          </button>
        </span>
      )}
    </div>
  );
  if (!view)
    return (
      <div className="th-body">
        <div className="th-col page-col day-col">
          {top}
          {failed ? (
            <p className="day-empty">Couldn’t open this page just now.</p>
          ) : (
            <p className="day-empty" aria-busy="true">
              <span className="spin sm" aria-hidden="true" /> Opening the page…
            </p>
          )}
        </div>
      </div>
    );
  const { page, files } = view;
  const inResults = new Set(page.results.flatMap((result) => result.files ?? []));
  const fileById = (file: string) => files.find((item) => item.id === file);
  return (
    <div className="th-body">
      <div className="th-col page-col day-col">
        {top}
        {editing ? (
          <form
            className="sp-edit"
            onSubmit={(event) => {
              event.preventDefault();
              run(
                {
                  op: 'update_page',
                  page: id,
                  revision: editing.revision,
                  title: editing.title,
                  body: editing.body,
                },
                () => setEditing(undefined),
              );
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                setEditing(undefined);
              }
            }}
          >
            <label className="key is-name">
              <input
                autoFocus
                aria-label="Page title"
                value={editing.title}
                onChange={(event) => setEditing({ ...editing, title: event.target.value })}
              />
            </label>
            <textarea
              aria-label="Page body"
              rows={10}
              value={editing.body}
              placeholder="What this item is about, in Markdown"
              onChange={(event) => setEditing({ ...editing, body: event.target.value })}
            />
            {refused && <small className="set-err">Couldn’t save it: {refused}</small>}
            <div className="sp-form-acts">
              <button className="btn sm pri" type="submit" disabled={busy}>
                {busy ? 'Saving…' : 'Save'}
              </button>
              <button className="btn sm ghost" type="button" onClick={() => setEditing(undefined)}>
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <div className="sp-head">
            <header className="page-h sp-h">
              <h2>{page.title}</h2>
              <div className="sp-line">{byline(page.author, page.createdAt)}</div>
            </header>
            {page.body && (
              <div className="md-body sp-body">
                <Markdown text={page.body} at={dayTime(page.date)} />
              </div>
            )}
          </div>
        )}
        {files.some((file) => !inResults.has(file.id)) && (
          <section className="sp-sec" aria-label="Files">
            <h3>Files</h3>
            <ul className="sp-files">
              {files
                .filter((file) => !inResults.has(file.id))
                .map((file) => (
                  <FileRow key={file.id} file={file} />
                ))}
            </ul>
          </section>
        )}
        <section className="sp-sec" aria-label="Results">
          <h3>Results</h3>
          {page.results.length === 0 && (
            <p className="sp-none">Nothing yet. Threads post what they find here.</p>
          )}
          <ol className="sp-results">
            {page.results.map((result, index) => (
              <li key={`${result.at}-${index}`}>
                {byline(result.author, result.at)}
                <div className="md-body">
                  <Markdown text={result.text} at={result.at} />
                </div>
                {!!result.files?.length && (
                  <ul className="sp-files">
                    {result.files.map((file) => {
                      const stored = fileById(file);
                      return stored ? <FileRow key={file} file={stored} /> : null;
                    })}
                  </ul>
                )}
              </li>
            ))}
          </ol>
          <form
            className="keyrow sp-note"
            onSubmit={(event) => {
              event.preventDefault();
              if (note.trim())
                run({ op: 'result', page: id, text: note.trim() }, () => setNote(''));
            }}
          >
            <label className="key is-name">
              <Icon name="message" size={15} />
              <input
                aria-label="Add a note"
                placeholder="Add a note"
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            </label>
            <button className="btn sm pri" type="submit" disabled={busy || !note.trim()}>
              Add
            </button>
          </form>
          {refused && !editing && <small className="set-err">Couldn’t save it: {refused}</small>}
        </section>
      </div>
    </div>
  );
}

const KIND: Record<DailyFile['kind'], string> = {
  image: 'Image',
  html: 'Page',
  markdown: 'Markdown',
  text: 'Text',
  other: 'File',
  link: 'Link',
};

/** A file on a page: a link opens in the browser; the rest name their kind and size. */
function FileRow({ file }: { file: DailyFile }) {
  const url = file.kind === 'link' ? safeWebUrl(file.url) : undefined;
  return (
    <li className="sp-file">
      <Icon name={file.kind === 'link' ? 'external' : 'file'} size={15} />
      {url ? (
        <a
          href={url}
          rel="noopener noreferrer"
          title={url}
          onClick={(event) => {
            event.preventDefault();
            void openWebUrl(url).catch(reportUnscoped);
          }}
        >
          {file.name}
        </a>
      ) : (
        <span title={file.path}>{file.name}</span>
      )}
      <small>
        {KIND[file.kind]}
        {file.kind !== 'link' && ` · ${size(file.size)}`}
      </small>
    </li>
  );
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Unread items on Daily across every day, for the Chief's tab, and its
 * setter. While the page is `open` it says the count itself (`onUnread`).
 */
export function useDailyUnread(open: boolean): [number, (unread: number) => void] {
  const [unread, setUnread] = useState(0);
  useEffect(() => {
    if (open) return;
    let active = true;
    const read = () =>
      void backend<DailyDay | null>('daily', {}).then(
        // A daemon from before Daily answers nothing.
        (day) => active && setUnread(day?.unread ?? 0),
        (error: unknown) => console.debug('Daily unread', error),
      );
    const stop = listen('river-pilot-daily', read);
    const resync = listen('river-pilot-resync', read);
    fetchWhenSubscribed([stop, resync], read, () => active);
    return () => {
      active = false;
      void stop.then((unlisten) => unlisten()).catch(() => {});
      void resync.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [open]);
  return [unread, setUnread];
}
