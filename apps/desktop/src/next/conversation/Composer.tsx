import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { backend as call } from '../../api';
import { isPicture } from '../../attachmentPreviews';
import { attachmentLink } from '../../attachmentReferences';
import { briefArchived, useBriefState } from '../../briefState';
import { fileToken, lastSentText, useFileMatches } from '../../composerAssist';
import { useComposerDraft, useComposerPosition } from '../../composerDrafts';
import { useOwnerStats } from '../../ContextUsage';
import { hasFiles } from '../../dropGuard';
import { FileHost } from '../../hooks';
import { fileHost } from '../../hosts';
import { imeKey, insertNewline, pressed } from '../../keys';
import { MentionTextarea } from '../../MentionTextarea';
import { useOutbox } from '../../outbox';
import { PictureThumbnail } from '../../PictureThumbnail';
import { matchImages } from '../../pictureNames';
import { useBriefSummaries } from '../../planStore';
import { reportUnscoped } from '../../report';
import type { ThreadContext } from '../../SkillsDialog';
import { useDetails } from '../../ThreadHeader';
import {
  briefMentionToken,
  composerText,
  matchBriefs,
  matchThreads,
  mentionQuery,
  mentionToken,
  shownOffset,
} from '../../threadMentions';
import type { Skill, Thread } from '../../types';
import { sendDraft, stop } from '../data/actions';
import { isWorking } from '../data/model';
import { transcripts, useApp } from '../data/store';
import { useDismiss } from '../ui/dismiss';
import { Icon } from '../ui/icons';
import { attachFiles, detach, subscribeUploads, uploadsNow } from './attach';
import { ContextButton, ContextPop } from './ContextUse';
import { ModelButton, ModelMenu } from './ModelMenu';

const MAX_HEIGHT = 240;
const NO_THREADS: Thread[] = [];

/**
 * The message box, at the Claude app's grade: what is typed stays in the
 * thread's draft across switches and restarts; @ names a thread, file,
 * artifact or attached picture as a chip; / attaches a skill; files and
 * pictures come from +, ⌘U, a paste or a drop anywhere on the box; Plan
 * first sends the message with the plan skill. The model, its effort and the
 * context the thread uses sit by Send. While the thread works, Enter joins
 * its turn and Tab sends after it; ↑ in an empty box brings back the last
 * message sent.
 */
export const Composer = memo(function Composer({
  thread,
  placeholder,
  focus = true,
  beforeSend,
}: {
  thread: Thread;
  placeholder: string;
  focus?: boolean;
  /** A control by Send, such as the Chief's call button. */
  beforeSend?: ReactNode;
}) {
  return (
    <FileHost value={fileHost(thread) ?? null}>
      <Box thread={thread} placeholder={placeholder} focus={focus} beforeSend={beforeSend} />
    </FileHost>
  );
});

type Menu = 'plus' | 'model' | 'context';

/** The `@` or `/` word under the caret, as the span of the written text it covers. */
interface Completion {
  threadId: string;
  kind: 'skill' | 'mention';
  start: number;
  end: number;
  cursor: number;
}

interface Option {
  key: string;
  kind: 'skill' | 'thread' | 'artifact' | 'file' | 'picture';
  label: string;
  detail: string;
  /** What replaces the typed `@word` or `/word`. */
  text: string;
  picture?: string;
}

const GROUPS: { kind: Option['kind']; title: string }[] = [
  { kind: 'picture', title: 'Pictures' },
  { kind: 'thread', title: 'Threads' },
  { kind: 'artifact', title: 'Artifacts' },
  { kind: 'file', title: 'Files' },
];

function Box({
  thread,
  placeholder,
  focus,
  beforeSend,
}: {
  thread: Thread;
  placeholder: string;
  focus: boolean;
  beforeSend?: ReactNode;
}) {
  const fail = useCallback((error: unknown) => reportUnscoped(error), []);
  const config = useApp((state) => state.config);
  const [draft, update] = useComposerDraft(thread, fail);
  const box = useComposerPosition(thread.id, focus);
  const insertWritten = useRef<
    ((text: string, range?: { start: number; end: number }) => boolean) | null
  >(null);
  const picker = useRef<HTMLInputElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const working = isWorking(thread);
  const context = useThreadContext(thread, fail);
  const planFirst = usePlanFirst(thread.id);
  const uploads = useSyncExternalStore(subscribeUploads, uploadsNow).filter(
    (upload) => upload.threadId === thread.id,
  );
  const outbox = useOutbox(thread.id);
  const { details } = useDetails(thread.id);
  const stats = useOwnerStats(thread.id, details?.stats, !!details?.ownerOffline);

  const [opened, setOpened] = useState<{ threadId: string; menu: Menu } | null>(null);
  const menu = opened?.threadId === thread.id ? opened.menu : null;
  const closeMenu = useCallback(() => setOpened(null), []);
  const toggle = (next: Menu) =>
    setOpened((current) =>
      current?.threadId === thread.id && current.menu === next
        ? null
        : { threadId: thread.id, menu: next },
    );
  useDismiss(wrap, menu !== null, closeMenu);

  const [typed, setCompletion] = useState<Completion | null>(null);
  const completion = typed?.threadId === thread.id ? typed : null;
  const [dropping, setDropping] = useState(false);

  // The box grows with what is typed, up to a point, then scrolls.
  useLayoutEffect(() => fitHeight(box.current), [box, draft.text]);

  const skills = context?.skills ?? [];
  const attached = attachedSkills(draft.text, skills);
  const plan = skills.find((skill) => skill.name === 'plan');
  const compact = skills.find((skill) => skill.name === 'compact');
  const planOn = planFirst && !!plan;
  const pictures = draft.attachments.filter((each) => isPicture(each.mediaType));
  const others = draft.attachments.filter((each) => !isPicture(each.mediaType));

  // What the open completion offers, best first.
  const query = completion ? draft.text.slice(completion.start + 1, completion.end) : '';
  const mentioning = completion?.kind === 'mention';
  // The thread list only while @ is open, so other threads' work never redraws the box.
  const threads = useApp((state) => (mentioning ? state.threads : NO_THREADS));
  const files = useFileMatches(thread, mentioning ? query : undefined, fail);
  useBriefState(mentioning);
  const briefs = useBriefSummaries(mentioning);
  let options: Option[] = [];
  if (completion?.kind === 'skill')
    options = skills
      .filter((skill) => skill.name.startsWith(query.toLowerCase()))
      .map((skill) => ({
        key: skill.path,
        kind: 'skill',
        label: `/${skill.name}`,
        detail: skill.description,
        text: `/${skill.name} `,
      }));
  else if (mentioning) {
    const artifacts = matchBriefs(
      briefs.filter((brief) => !briefArchived(brief)),
      query,
      files.length ? 3 : 4,
    );
    options = [
      ...matchImages(draft.attachments, query).map((picture): Option => ({
        key: `picture:${picture.path}`,
        kind: 'picture',
        label: picture.name,
        detail: 'In this message',
        picture: picture.path,
        text: `${attachmentLink(picture.name, picture.path)} `,
      })),
      ...matchThreads(
        threads.filter((each) => !each.deleted && each.title),
        query,
        thread.id,
        files.length || artifacts.length ? 5 : 8,
      ).map((each): Option => ({
        key: each.id,
        kind: 'thread',
        label: each.title,
        detail: each.placement === 'retired' ? 'Closed' : '',
        text: `${mentionToken(each)} `,
      })),
      ...artifacts.map((brief): Option => ({
        key: `artifact:${brief.id}`,
        kind: 'artifact',
        label: brief.title,
        detail: 'Artifact',
        text: `${briefMentionToken(brief)} `,
      })),
      ...files.map((file): Option => ({
        key: `file:${file.path}`,
        kind: 'file',
        label: file.path,
        detail: '',
        text: `${fileToken(file.path)} `,
      })),
    ];
  }
  const cursor = completion ? Math.min(completion.cursor, Math.max(0, options.length - 1)) : 0;

  const readCompletion = (text: string, caret: number) => {
    const before = text.slice(0, caret);
    const slash = /(^|\s)\/([a-z0-9-]*)$/i.exec(before);
    if (slash) {
      const start = caret - slash[2].length - 1;
      setCompletion({ threadId: thread.id, kind: 'skill', start, end: caret, cursor: 0 });
      return;
    }
    const mention = mentionQuery(text, caret);
    setCompletion(
      mention
        ? {
            threadId: thread.id,
            kind: 'mention',
            start: mention.start,
            end: mention.end,
            cursor: 0,
          }
        : null,
    );
  };

  const complete = (option: Option) => {
    if (!completion) return;
    const range = { start: completion.start, end: completion.end };
    setCompletion(null);
    if (insertWritten.current?.(option.text, range)) return;
    const text = `${draft.text.slice(0, range.start)}${option.text}${draft.text.slice(range.end)}`;
    update((current) => ({ ...current, text }));
    const caret = shownOffset(composerText(text), range.start + option.text.length);
    requestAnimationFrame(() => box.current?.setSelectionRange(caret, caret));
  };

  /** Types `mark` at the caret, after a space where a word ends there, so its list opens. */
  const typeHere = (mark: '@' | '/') => {
    closeMenu();
    const input = box.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    const before = input.value.slice(0, input.selectionStart);
    document.execCommand('insertText', false, `${before && !/\s$/.test(before) ? ' ' : ''}${mark}`);
  };

  const attach = (files: Iterable<File>) => attachFiles(thread, files, fail);

  const empty = !draft.text.trim() && !draft.attachments.length && !uploads.length;
  const submit = (delivery: 'steer' | 'queue') => {
    if (empty) return;
    setCompletion(null);
    const skillsSent = planOn && plan && !attached.includes(plan) ? [...attached, plan] : attached;
    sendDraft(thread, { delivery, skills: skillsSent }).then((sent) => {
      if (sent) setPlanFirst(thread.id, false);
    }, reportUnscoped);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (imeKey(event.nativeEvent)) return;
    if (completion) {
      const count = options.length;
      if (count && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setCompletion({ ...completion, cursor: (cursor + step + count) % count });
        return;
      }
      if (count && (event.key === 'Tab' || event.key === 'Enter') && !event.shiftKey) {
        event.preventDefault();
        complete(options[cursor]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setCompletion(null);
        return;
      }
    }
    const mod = event.metaKey || event.ctrlKey;
    if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'u') {
      event.preventDefault();
      picker.current?.click();
      return;
    }
    if (
      event.key === 'ArrowUp' &&
      !mod &&
      !event.shiftKey &&
      !event.altKey &&
      !draft.text &&
      !draft.attachments.length
    ) {
      // A message still on its way counts: it is the last one sent.
      const last = lastSentText([
        ...transcripts.get(thread.id).items,
        ...outbox.map((send) => send.item),
      ]);
      if (last) {
        event.preventDefault();
        update((current) => ({ ...current, text: last }));
      }
      return;
    }
    const native = event.nativeEvent;
    if (working && pressed(config, 'send_after_turn', native)) {
      if (empty) return;
      event.preventDefault();
      submit('queue');
    } else if (pressed(config, 'send', native)) {
      event.preventDefault();
      submit('steer');
    } else if (pressed(config, 'newline', native)) {
      insertNewline(event);
    }
  };

  return (
    <div
      className="cmp-wrap"
      ref={wrap}
      onDragOver={(event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        if (!dropping) setDropping(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        setDropping(false);
        attach(Array.from(event.dataTransfer.files));
        box.current?.focus({ preventScroll: true });
      }}
    >
      {completion && (
        <CompletionList
          kind={completion.kind}
          query={query}
          options={options}
          cursor={cursor}
          loaded={!!context}
          onPick={complete}
          onHover={(index) => setCompletion({ ...completion, cursor: index })}
        />
      )}
      {menu === 'plus' && (
        <div className="menu-pop plus-pop" role="menu" aria-label="Add to your message">
          <button
            role="menuitem"
            type="button"
            onClick={() => {
              closeMenu();
              picker.current?.click();
            }}
          >
            <Icon name="paperclip" size={15} />
            <span>Add files or photos</span>
            <kbd>⌘U</kbd>
          </button>
          <button role="menuitem" type="button" onClick={() => typeHere('@')}>
            <Icon name="at" size={15} />
            <span>Mention a thread, file or artifact</span>
            <kbd>@</kbd>
          </button>
          <button role="menuitem" type="button" onClick={() => typeHere('/')}>
            <Icon name="slash" size={15} />
            <span>Use a skill</span>
            <kbd>/</kbd>
          </button>
          {plan && (
            <>
              <hr />
              <button
                role="menuitemcheckbox"
                aria-checked={planOn}
                type="button"
                onClick={() => setPlanFirst(thread.id, !planOn)}
              >
                <Icon name="list" size={15} />
                <span>
                  Plan first<small>Writes a plan and waits for your Build</small>
                </span>
                <span className={`switch${planOn ? ' is-on' : ''}`}>
                  <i />
                </span>
              </button>
            </>
          )}
        </div>
      )}
      {menu === 'model' && <ModelMenu thread={thread} onDone={closeMenu} />}
      {menu === 'context' && (
        <ContextPop
          thread={thread}
          stats={stats}
          config={config}
          compact={compact}
          skills={skillsLine(context, attached.length)}
          onSkills={() => typeHere('/')}
          onDone={closeMenu}
        />
      )}
      <div className={`composer v7${dropping ? ' is-drop' : ''}`}>
        {(attached.length > 0 || draft.attachments.length > 0 || uploads.length > 0) && (
          <div className="atts7">
            {attached.map((skill) => (
              <span className="att skill" key={skill.path}>
                <span className="mono">/{skill.name}</span>
                <small>{skill.description}</small>
                <button
                  className="sq-btn xs"
                  type="button"
                  aria-label={`Take out /${skill.name}`}
                  onClick={() =>
                    update((current) => ({ ...current, text: withoutSkill(current.text, skill) }))
                  }
                >
                  <Icon name="x" size={12} stroke={2.4} />
                </button>
              </span>
            ))}
            {pictures.map((picture) => (
              <span className="att7 img is-shot" key={picture.path} title={picture.name}>
                <PictureThumbnail path={picture.path} className="att7-pic" />
                <small>{picture.name}</small>
                <button
                  className="att-x"
                  type="button"
                  aria-label={`Take out ${picture.name}`}
                  onClick={() => detach(thread.id, picture)}
                >
                  <Icon name="x" size={10} stroke={2.6} />
                </button>
              </span>
            ))}
            {others.map((file) => (
              <span className="att7 file" key={file.path} title={file.name}>
                <span className="att-i">
                  <Icon name="file" size={16} />
                </span>
                <span>
                  <b>{file.name}</b>
                  <small>{kindOf(file.name, file.mediaType)}</small>
                </span>
                <button
                  className="att-x"
                  type="button"
                  aria-label={`Take out ${file.name}`}
                  onClick={() => detach(thread.id, file)}
                >
                  <Icon name="x" size={10} stroke={2.6} />
                </button>
              </span>
            ))}
            {uploads.map((upload) => (
              <span className="att7 file is-up" key={upload.id}>
                <span className="att-i">
                  <span className="spin sm" />
                </span>
                <span>
                  <b>{upload.name}</b>
                  <small>Adding…</small>
                </span>
              </span>
            ))}
          </div>
        )}
        <MentionTextarea
          ref={box}
          insertWritten={insertWritten}
          value={draft.text}
          placeholder={placeholder}
          aria-label="Message"
          rows={1}
          onChange={(text, caret) => {
            update((current) => (current.text === text ? current : { ...current, text }));
            readCompletion(text, caret);
          }}
          onKeyDown={onKeyDown}
          onBlur={() => setCompletion(null)}
          onPaste={(event) => {
            const pasted = Array.from(event.clipboardData.files);
            if (!pasted.length) return;
            event.preventDefault();
            attach(pasted);
          }}
        />
        <div className="cmp-bar">
          <button
            className={`cbb${menu === 'plus' ? ' is-on' : ''}`}
            type="button"
            aria-label="Add files, mentions and skills"
            title="Add"
            aria-haspopup="menu"
            aria-expanded={menu === 'plus'}
            onClick={() => toggle('plus')}
          >
            <Icon name="plus" size={17} stroke={2} />
          </button>
          {planOn && (
            <button
              className="cmp-tag"
              type="button"
              aria-label="Plan first is on. Turn it off"
              onClick={() => setPlanFirst(thread.id, false)}
            >
              <Icon name="list" size={13} />
              Plan first
              <Icon name="x" size={11} stroke={2.4} />
            </button>
          )}
          <span className="grow" />
          <ModelButton thread={thread} open={menu === 'model'} onClick={() => toggle('model')} />
          <ContextButton
            stats={stats}
            open={menu === 'context'}
            onClick={() => toggle('context')}
          />
          {beforeSend}
          {working && empty ? (
            <button
              className="stop"
              type="button"
              aria-label="Stop the turn"
              title="Stop"
              onClick={() => void stop(thread.id)}
            >
              <Icon name="stop" size={14} stroke={2.2} />
            </button>
          ) : (
            <button
              className="send"
              type="button"
              aria-label={working ? 'Send into this turn' : 'Send'}
              title={working ? 'Send into this turn' : 'Send'}
              disabled={empty}
              onClick={() => submit('steer')}
            >
              <Icon name="up" size={16} stroke={2.2} />
            </button>
          )}
        </div>
        <div className="drop-ov" aria-hidden="true">
          <Icon name="paperclip" size={18} />
          <b>Drop to attach</b>
          <span>Files and pictures go with this message</span>
        </div>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          tabIndex={-1}
          onChange={(event) => {
            const chosen = Array.from(event.target.files ?? []);
            event.target.value = '';
            if (chosen.length) attach(chosen);
            box.current?.focus({ preventScroll: true });
          }}
        />
      </div>
      <div className="cmp-line">
        {working ? (
          <span>Enter joins this turn · Tab sends after it</span>
        ) : (
          <span>Enter sends · ⇧Enter for a new line · @ for a thread or file · / for a skill</span>
        )}
      </div>
    </div>
  );
}

/** The `/` list or the `@` list, over the box. */
function CompletionList({
  kind,
  query,
  options,
  cursor,
  loaded,
  onPick,
  onHover,
}: {
  kind: Completion['kind'];
  query: string;
  options: Option[];
  cursor: number;
  loaded: boolean;
  onPick(option: Option): void;
  onHover(index: number): void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('.is-on')?.scrollIntoView({ block: 'nearest' });
  }, [cursor]);
  const row = (option: Option) => {
    const index = options.indexOf(option);
    const on = index === cursor;
    return (
      <button
        key={option.key}
        className={`mp-row${option.kind === 'skill' ? ' sk-row' : ''}${on ? ' is-on' : ''}`}
        type="button"
        role="option"
        aria-selected={on}
        // Picking keeps the caret in the box.
        onMouseDown={(event) => event.preventDefault()}
        onMouseEnter={() => onHover(index)}
        onClick={() => onPick(option)}
      >
        {option.kind === 'skill' ? (
          <>
            <span className="sk-n mono">{option.label}</span>
            <small>{option.detail}</small>
          </>
        ) : (
          <>
            {option.picture ? (
              <PictureThumbnail path={option.picture} className="mp-pic" />
            ) : (
              <Icon
                name={
                  option.kind === 'thread'
                    ? 'message'
                    : option.kind === 'artifact'
                      ? 'book'
                      : 'file'
                }
                size={14}
              />
            )}
            <span className={option.kind === 'file' ? 'mono' : undefined}>{option.label}</span>
            {option.detail && <small>{option.detail}</small>}
          </>
        )}
      </button>
    );
  };
  if (kind === 'skill')
    return (
      <div className="pop slash" role="listbox" aria-label="Skills">
        <div className="mp-list" ref={list}>
          {options.map(row)}
        </div>
        {!options.length && (
          <p className="mp-empty">
            {loaded
              ? `No skill starts with “/${query}”. Your message goes as you wrote it.`
              : 'Reading this thread’s skills…'}
          </p>
        )}
        <div className="mp-f">
          <span>{options.length ? '↑↓ to move · Tab or Enter to add' : 'Esc to close'}</span>
        </div>
      </div>
    );
  return (
    <div className="pop mention" role="listbox" aria-label="Mention">
      <div className="mp-list" ref={list}>
        {GROUPS.map(({ kind: group, title }) => {
          const rows = options.filter((option) => option.kind === group);
          if (!rows.length) return null;
          return (
            <div key={group} role="group" aria-label={title}>
              <div className="mp-h">{title}</div>
              {rows.map(row)}
            </div>
          );
        })}
      </div>
      {!options.length && (
        <p className="mp-empty">
          {query ? 'No thread, file or artifact by that name.' : 'Type to find a thread or file.'}
        </p>
      )}
      <div className="mp-f">Tab or Enter to insert · Esc to close</div>
    </div>
  );
}

/** Sizes the box to what is typed, up to `MAX_HEIGHT`, past which it scrolls. */
function fitHeight(element: HTMLTextAreaElement | null) {
  if (!element) return;
  element.style.height = '';
  element.style.height = `${Math.min(element.scrollHeight, MAX_HEIGHT)}px`;
}

/** What a file is, in a word or two: its extension, else its media type's kind. */
function kindOf(name: string, mediaType: string): string {
  const extension = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1];
  if (extension) return `${extension.toUpperCase()} file`;
  const kind = mediaType.split('/')[0];
  return kind && kind !== 'application'
    ? `${kind.charAt(0).toUpperCase()}${kind.slice(1)}`
    : 'File';
}

/** The skills a message names with `/name`, in the order the thread lists them. */
function attachedSkills(text: string, skills: readonly Skill[]): Skill[] {
  if (!text.includes('/')) return [];
  const named = new Set(
    [...text.matchAll(/(?:^|\s)\/([a-z0-9-]+)(?=\s|$)/gi)].map((match) => match[1].toLowerCase()),
  );
  return skills.filter((skill) => named.has(skill.name));
}

/** `text` without its `/name` for `skill`. */
function withoutSkill(text: string, skill: Skill): string {
  const name = skill.name.replace(/-/g, '\\-');
  return text.replace(new RegExp(`(^|\\s)/${name}(?=\\s|$)[ \\t]?`, 'gi'), '$1');
}

/** The thread's skills in one line, as the context popover's link shows them. */
function skillsLine(context: ThreadContext | undefined, attached: number): string {
  if (!context) return '';
  return [
    `${context.skills.length} skills`,
    attached > 0 && `${attached} in this message`,
    context.invalidSkills.length > 0 && `${context.invalidSkills.length} unreadable`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/* What each thread's agent can load, read once per thread and folder and kept for the window. */
const contexts = new Map<string, ThreadContext>();

function useThreadContext(
  thread: Pick<Thread, 'id' | 'cwd' | 'remote' | 'setup'>,
  fail: (error: unknown) => void,
): ThreadContext | undefined {
  const key = `${thread.id}\n${thread.cwd}\n${thread.remote ?? ''}`;
  const [read, setRead] = useState<{ key: string; context: ThreadContext }>();
  const setup = thread.setup?.state;
  useEffect(() => {
    if (setup === 'preparing') return;
    let current = true;
    call<ThreadContext>('context', { threadId: thread.id }).then(
      (context) => {
        contexts.set(key, context);
        if (current) setRead({ key, context });
      },
      (error: unknown) => {
        if (current) fail(new Error(`Reading this thread’s skills failed: ${String(error)}`));
      },
    );
    return () => {
      current = false;
    };
  }, [key, thread.id, setup, fail]);
  return read?.key === key ? read.context : contexts.get(key);
}

/* Plan first, per thread, until the message it goes with is sent. */
const planning = new Set<string>();
const planListeners = new Set<() => void>();
let planRev = 0;

function setPlanFirst(threadId: string, on: boolean) {
  if (on === planning.has(threadId)) return;
  if (on) planning.add(threadId);
  else planning.delete(threadId);
  planRev += 1;
  planListeners.forEach((listener) => listener());
}

function usePlanFirst(threadId: string): boolean {
  useSyncExternalStore(
    (listener) => {
      planListeners.add(listener);
      return () => void planListeners.delete(listener);
    },
    () => planRev,
  );
  return planning.has(threadId);
}
