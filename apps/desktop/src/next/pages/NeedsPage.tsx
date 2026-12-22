import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useSignIn } from '../../ChatgptControls';
import { DaemonCapabilities, FileThread } from '../../hooks';
import { useRequestId } from '../../Memory';
import { Markdown } from '../../Markdown';
import type { HumanNeed } from '../../NeedsYou';
import { openWebUrl, safeWebUrl } from '../../openLink';
import { reportUnscoped } from '../../report';
import { useThreadReferences } from '../../threadReferences';
import { useTranscript } from '../../useTranscript';
import { modelParts } from '../../models';
import { ContinueWithWalletCta } from '../../ProviderWallet';
import type { Item, MemoryNote, NeedsYouNotice } from '../../types';
import { act } from '../../api';
import { completeNeed, dismissNeed, dismissNotice } from '../data/actions';
import { aboutNeed, aboutNotice } from '../data/askAbout';
import { justDecided } from '../data/decisions';
import { ApprovalBar, ApprovalEvidence, QuestionForm } from './AskForms';
import { CardTalk, Outcome, TalkBox } from './CardTalk';
import { QuickPick, quickOptions } from './QuickPick';
import { projectOfThread, titleOf, type Project } from '../data/model';
import { go, openSettings } from '../data/route';
import { transcripts, useApp } from '../data/store';
import { Head } from '../ui/Head';
import { Icon, type IconName } from '../ui/icons';
import { ago } from '../ui/time';
import { KIND_WORD, nameOf, scopeWords, useMemoryNotes } from './MemoryPage';

const NO_ITEMS: Item[] = [];

/**
 * Needs you: only what the user's orders keep for them, each with what it
 * takes to decide. The list on the left, newest first, and the one open on
 * the right with its evidence and its buttons. Deciding moves on to the next.
 */
export function NeedsPage({
  needs,
  projects,
  selected,
}: {
  needs: readonly HumanNeed[];
  projects: readonly Project[];
  selected?: string;
}) {
  const notices = useApp((state) => state.notices);
  const shown = useMemo(() => needs.filter((need) => !need.dismissed), [needs]);
  const [open, setOpened] = useState<string | undefined>(selected);
  // What the user just decided here stays, with what comes of it, until they open another.
  const [kept, setDecided] = useState<Decided>();
  // Asked again since, it waits like any other.
  const again = shown.some(
    (need) => need.id === kept?.need.id && need.version !== kept.need.version,
  );
  const decided = again ? undefined : kept;
  const setOpen = (key: string | undefined) => {
    setOpened(key);
    if (key !== decided?.need.id) setDecided(undefined);
  };
  const waiting = decided ? shown.filter((need) => need.id !== decided.need.id) : shown;
  const listed = decided
    ? [...waiting.slice(0, decided.at), decided.need, ...waiting.slice(decided.at)]
    : shown;
  const keys = [...notices.map((notice) => `notice:${notice.id}`), ...listed.map((n) => n.id)];
  const current = open && keys.includes(open) ? open : keys[0];
  const index = current ? keys.indexOf(current) : -1;
  const next = () => setOpen(keys[index + 1] ?? keys[index - 1]);
  const total = notices.length + waiting.length;

  const need = listed.find((each) => each.id === current);
  const notice = notices.find((each) => `notice:${each.id}` === current);
  // A proposed memory's card names it by id; its words are read from memory as they stand.
  const memories = useMemoryNotes(shown.some((each) => each.memory));
  const proposalOf = (each: HumanNeed) => {
    const note = each.memory ? memories.get(each.memory) : undefined;
    return note?.status === 'candidate' ? note : undefined;
  };

  return (
    <>
      <Head
        title="Needs you"
        meta={total ? `${total} waiting, each with what you need to decide` : 'All caught up'}
      />
      {keys.length ? (
        <div className="needs-wrap">
          <nav className="nd-list" aria-label="What waits on you">
            {notices.map((each) => (
              <button
                key={each.id}
                className={`nd${current === `notice:${each.id}` ? ' is-on' : ''}`}
                type="button"
                onClick={() => setOpen(`notice:${each.id}`)}
              >
                <span className="nd-top">
                  <NoticeKind notice={each} />
                </span>
                <b>{each.title}</b>
              </button>
            ))}
            {listed.map((each) => {
              const done = each.id === decided?.need.id;
              const project = projectOfThread(projects, each.threadId);
              const [icon, kind] = kindOf(each);
              return (
                <button
                  key={each.id}
                  className={`nd${current === each.id ? ' is-on' : ''}${done ? ' is-done' : ''}`}
                  type="button"
                  onClick={() => setOpen(each.id)}
                >
                  <span className="nd-top">
                    <span className="kind">
                      <Icon name={done ? 'check' : icon} size={13} />
                      {done ? 'Decided' : kind}
                    </span>
                    {!done && each.priority === 'p0' && (
                      <span className="badge warn xs">Blocking</span>
                    )}
                  </span>
                  <b>{headline(each, proposalOf(each))}</b>
                  <small>{[project?.name, ago(each.since)].filter(Boolean).join(' · ')}</small>
                </button>
              );
            })}
          </nav>
          <section className="dec" key={current}>
            {need ? (
              <NeedDecision
                need={need}
                proposal={proposalOf(need)}
                projects={projects}
                onDone={next}
                decided={decided?.need.id === need.id ? decided.choice : undefined}
                onDecide={(choice) =>
                  setDecided(
                    choice === undefined
                      ? undefined
                      : { need, choice, at: Math.max(0, shown.indexOf(need)) },
                  )
                }
                onNext={total ? next : undefined}
              />
            ) : notice ? (
              <NoticeDecision notice={notice} onDone={next} />
            ) : null}
          </section>
        </div>
      ) : (
        <div className="th-body">
          <div className="empty-state">
            <span className="es-i">
              <Icon name="check" size={22} stroke={2.2} />
            </span>
            <b>Nothing needs you</b>
            <p>
              What your orders keep for you lands here: decisions, approvals and questions, each
              with what it takes to decide.
            </p>
          </div>
        </div>
      )}
    </>
  );
}

/** A decision made on this page: the card as it was, what was chosen, and its place in the list. */
interface Decided {
  need: HumanNeed;
  choice: string;
  at: number;
}

function NeedDecision({
  need,
  proposal,
  projects,
  onDone,
  decided,
  onDecide,
  onNext,
}: {
  need: HumanNeed;
  /** The memory the card proposes, while it still waits. */
  proposal?: MemoryNote;
  projects: readonly Project[];
  onDone(): void;
  /** What the user just chose here. */
  decided?: string;
  /** Called with the choice as it is sent, and with none when it could not be. */
  onDecide(choice: string | undefined): void;
  /** Opens the next card, when another waits. */
  onNext?(): void;
}) {
  const warps = useApp((state) => state.warps);
  const project = projectOfThread(projects, need.threadId);
  const [icon, kind] = kindOf(need);
  const references = useThreadReferences(need.threadId);
  // A worker's question or approval names its item: it is read from that thread's transcript,
  // so it can be answered here. One the latest page doesn't hold opens in its thread instead.
  const asks =
    !need.question && !!need.itemId && (need.kind === 'question' || need.kind === 'approval');
  const history = useTranscript(transcripts, need.threadId, NO_ITEMS, !asks);
  const asked = asks ? history.items.find((item) => item.id === need.itemId) : undefined;
  const question = need.question ?? asked;
  const approval = question?.kind === 'approval' || need.kind === 'approval';
  // A decision with a few short options is a row of buttons, unless the user wants the whole form.
  const [inWords, setInWords] = useState(false);
  const quick = question && !approval && !inWords ? quickOptions(need, question) : undefined;
  const about = aboutNeed(need, {
    kind,
    headline: headline(need, proposal),
    project: project?.name,
    shown: proposal?.text,
  });
  return (
    <FileThread value={need.threadId}>
      <div className="dec-scroll">
        <div className="dec-top">
          <span className="kind">
            <Icon name={icon} size={13} />
            {kind}
          </span>
          {project && <span className="chip">{project.name}</span>}
          <button
            className="dec-from link"
            type="button"
            onClick={() => go({ page: 'thread', id: need.threadId })}
          >
            from {need.threadTitle} · {ago(need.since)}
          </button>
        </div>
        <h2 className="dec-q">
          {proposal
            ? proposal.scope === 'global'
              ? 'Keep this memory for every thread?'
              : `Keep this memory for ${scopeWords(proposal.scope, warps)}?`
            : headline(need)}
        </h2>
        {need.blockedOn && !quick && (
          <p className={`dec-why${need.priority === 'p0' ? ' is-block' : ''}`}>
            <Icon name="alert" size={14} />
            {need.blockedOn}
          </p>
        )}
        {need.context && (
          <div className="dec-ctx md-body">
            <Markdown text={need.context} breaks {...references} />
          </div>
        )}
        {proposal ? (
          // In place of the card's own words, written when it was proposed: memory as it stands.
          <MemoryEvidence note={proposal} from={need.threadTitle} />
        ) : (
          need.body &&
          !need.context && (
            <div className="dec-ctx md-body">
              <Markdown text={need.body} breaks {...references} />
            </div>
          )
        )}
        {need.pr && <PrEvidence need={need} />}
        {question && approval && <ApprovalEvidence item={question} />}
        {question && quick && (
          <>
            {decided === undefined ? (
              <QuickPick
                need={need}
                item={question}
                options={quick}
                onDecide={onDecide}
                inWords={() => setInWords(true)}
              />
            ) : (
              <Outcome need={need} question={question.id} choice={decided} />
            )}
          </>
        )}
        <CardTalk about={about} />
        {decided !== undefined && (
          <div className="ic-next">
            {onNext ? (
              <button className="btn sm ring" type="button" onClick={onNext}>
                Next
              </button>
            ) : (
              <button
                className="btn sm ring"
                type="button"
                onClick={() => go({ page: 'chief', tab: 'daily' })}
              >
                Open today’s page
              </button>
            )}
          </div>
        )}
        {question && !approval && !quick && (
          <QuestionForm
            need={need}
            item={question}
            to={need.threadTitle}
            onDone={onDone}
            key={question.id}
          />
        )}
      </div>
      {proposal ? (
        <MemoryBar note={proposal} onDone={onDone} />
      ) : question && approval ? (
        <ApprovalBar item={question} to={need.threadTitle} onDone={onDone} />
      ) : question ? null : (
        <PlainBar need={need} onDone={onDone} />
      )}
      <TalkBox about={about} />
    </FileThread>
  );
}

/** A proposed memory exactly as Memory would keep it: its words, where it applies, who proposed it. */
function MemoryEvidence({ note, from }: { note: MemoryNote; from: string }) {
  const warps = useApp((state) => state.warps);
  return (
    <div className="ev-grid">
      <div className="box ev">
        <header>
          <Icon name="bookmark" size={14} />
          The memory<span>exactly as Memory would keep it</span>
        </header>
        <div className="bx">
          <blockquote className="mem-words">{note.text}</blockquote>
          <div className="mem-meta">
            <span>
              Applies to <b>{scopeWords(note.scope, warps)}</b>
            </span>
            <span>
              Kind <b>{KIND_WORD[note.kind]}</b>
            </span>
            <span>
              Proposed by <b>{from}</b>
            </span>
          </div>
        </div>
      </div>
      {note.filing?.rationale && (
        <div className="box ev">
          <header>
            <Icon name="folder" size={14} />
            Memory’s note
          </header>
          <div className="bx">
            <p className="ev-text">{note.filing.rationale}</p>
          </div>
        </div>
      )}
    </div>
  );
}

/** Keep a proposed memory, which makes it yours, or don't, which retires it; or see it in Memory. */
function MemoryBar({ note, onDone }: { note: MemoryNote; onDone(): void }) {
  // A daemon from before confirmations would drop the request unanswered.
  const confirmable = useContext(DaemonCapabilities).includes('memory_confirm');
  // One id for this confirmation, so a retry after a lost answer keeps it once.
  const request = useRequestId(`${note.id}:${note.revision}`);
  const [busy, setBusy] = useState<'keep' | 'decline'>();
  const decide = (keep: boolean) => {
    setBusy(keep ? 'keep' : 'decline');
    act({
      action: 'memory',
      op: keep
        ? { op: 'promote', id: note.id, revision: note.revision, request }
        : { op: 'invalidate', id: note.id, revision: note.revision },
    }).then(onDone, (error: unknown) => {
      setBusy(undefined);
      reportUnscoped(error);
    });
  };
  return (
    <div className="dec-bar">
      {confirmable && note.author.who !== 'external' && (
        <button className="btn pri lg" type="button" disabled={!!busy} onClick={() => decide(true)}>
          {busy === 'keep' ? 'Keeping…' : 'Keep it'} <kbd>⌘↵</kbd>
        </button>
      )}
      <button className="btn ring lg" type="button" disabled={!!busy} onClick={() => decide(false)}>
        {busy === 'decline' ? 'Declining…' : 'Don’t keep'}
      </button>
      <span className="grow" />
      <button
        className="link"
        type="button"
        onClick={() => go({ page: 'chief', tab: 'memory', memory: note.id })}
      >
        See it in Memory
      </button>
    </div>
  );
}

function PrEvidence({ need }: { need: HumanNeed }) {
  const pr = need.pr!;
  const url = safeWebUrl(pr.url);
  return (
    <div className="ev-grid">
      <div className="box ev">
        <header>
          <Icon name="pr" size={14} />
          Pull request
          {need.action && <span>{need.action}</span>}
        </header>
        <div className="bx">
          <div className="ev-row">
            <span>
              #{pr.number} {pr.title}
            </span>
            {url && (
              <button
                className="link"
                type="button"
                onClick={() => void openWebUrl(url).catch(reportUnscoped)}
              >
                Open on GitHub
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** A decision with no question, an action to do, or a pull request: open it, or say it's done. */
function PlainBar({ need, onDone }: { need: HumanNeed; onDone(): void }) {
  const url = safeWebUrl(need.url, { httpsOnly: true }) ?? (need.pr && safeWebUrl(need.pr.url));
  const action = need.declaredKind === 'action';
  return (
    <div className="dec-bar">
      {action && !need.memory ? (
        <button
          className="btn pri lg"
          type="button"
          onClick={() => {
            const unsay = justDecided(need, 'done');
            void completeNeed(need).then(onDone, (error: unknown) => {
              unsay();
              reportUnscoped(error);
            });
          }}
        >
          Done
        </button>
      ) : url ? (
        <button
          className="btn pri lg"
          type="button"
          onClick={() => void openWebUrl(url).catch(reportUnscoped)}
        >
          Open
          <Icon name="external" size={14} />
        </button>
      ) : (
        <button
          className="btn pri lg"
          type="button"
          onClick={() => go({ page: 'thread', id: need.threadId })}
        >
          Open the thread
        </button>
      )}
      <button
        className="btn ring lg"
        type="button"
        onClick={() => void dismissNeed(need).then(onDone, reportUnscoped)}
      >
        Set aside
      </button>
      <span className="grow" />
      {action && url && (
        <button
          className="link"
          type="button"
          onClick={() => void openWebUrl(url).catch(reportUnscoped)}
        >
          Open the link
        </button>
      )}
    </div>
  );
}

/** What a card about the app itself is: a sign-in, a used-up limit, or River Pilot's own. */
function noticeKind(notice: NeedsYouNotice): [IconName, string] {
  if (notice.signIn) return ['key', 'Sign in'];
  if (notice.overflowTarget || notice.openProviders) return ['clock', 'Usage limit'];
  return ['alert', 'River Pilot'];
}

function NoticeKind({ notice }: { notice: NeedsYouNotice }) {
  const [icon, kind] = noticeKind(notice);
  return (
    <span className="kind">
      <Icon name={icon} size={13} />
      {kind}
    </span>
  );
}

/**
 * A card about the app itself: a sign-in that ran out, a used-up limit. It says the fix and
 * does it in place, never with raw error text. A sign-in opens the browser from here; a limit
 * shows the thread it stopped and the way to keep it going.
 */
function NoticeDecision({ notice, onDone }: { notice: NeedsYouNotice; onDone(): void }) {
  const url = notice.url ? safeWebUrl(notice.url, { httpsOnly: true }) : undefined;
  const stopped = useApp((state) =>
    notice.overflowTarget?.threadId
      ? state.threads.find((thread) => thread.id === notice.overflowTarget?.threadId)
      : undefined,
  );
  const config = useApp((state) => state.config);
  const about = aboutNotice(notice, noticeKind(notice)[1]);
  const setAside = (
    <button
      className="btn ring lg"
      type="button"
      onClick={() => void dismissNotice(notice.id).then(onDone, reportUnscoped)}
    >
      Set aside
    </button>
  );
  const openUrl = url && (
    <button
      className={`btn ${notice.signIn || notice.overflowTarget || notice.openProviders ? 'ring' : 'pri'} lg`}
      type="button"
      onClick={() => void openWebUrl(url).catch(reportUnscoped)}
    >
      {notice.urlLabel ?? 'Open the page'}
    </button>
  );
  return (
    <>
      <div className="dec-scroll">
        <div className="dec-top">
          <NoticeKind notice={notice} />
        </div>
        <h2 className="dec-q">{notice.title}</h2>
        <p className="dec-ctx">{notice.text}</p>
        {stopped && (
          <div className="box ev">
            <header>
              <Icon name="pause" size={14} />
              Stopped by the limit
            </header>
            <div className="bx">
              <button
                className="ev-row ev-link"
                type="button"
                onClick={() => go({ page: 'thread', id: stopped.id })}
              >
                <span>{titleOf(stopped)}</span>
                <small>{modelParts(undefined, notice.overflowTarget!.model).name}</small>
                <Icon name="right" size={14} stroke={2} />
              </button>
            </div>
          </div>
        )}
        <CardTalk about={about} />
      </div>
      {notice.signIn ? (
        <SignInAgainBar account={notice.signIn}>
          {openUrl}
          {setAside}
        </SignInAgainBar>
      ) : (
        <div className="dec-bar">
          {notice.overflowTarget?.threadId && (
            <div className="dec-cta">
              <ContinueWithWalletCta
                model={notice.overflowTarget.model}
                threadId={notice.overflowTarget.threadId}
                targetPreset={notice.overflowTarget.preset}
                config={config}
                openProviders={() => openSettings('models')}
                fail={reportUnscoped}
              />
            </div>
          )}
          {notice.openProviders && (
            <button
              className={`btn ${notice.overflowTarget?.threadId ? 'ring' : 'pri'} lg`}
              type="button"
              onClick={() => openSettings('models')}
            >
              Open Models
            </button>
          )}
          {openUrl}
          {setAside}
        </div>
      )}
      <TalkBox about={about} />
    </>
  );
}

/**
 * Sign in again, from the card: the account's own sign-in opens in the browser, and the card
 * waits for it. Once the account is signed in, its host takes the card away.
 */
function SignInAgainBar({ account, children }: { account: string; children: ReactNode }) {
  const { status, phase, error, perform } = useSignIn(account);
  const failure = error || status?.error || '';
  useEffect(() => {
    if (failure) reportUnscoped(failure);
  }, [failure]);
  const waiting = phase === 'begin' || phase === 'sign_out' || !!status?.pending;
  const signedIn = !!status?.signedIn && !status.requiresReauth && !waiting;
  const again = async () => {
    if (status?.signedIn && !status.requiresReauth && (await perform('sign_out')) === undefined)
      return;
    await perform('begin');
  };
  return (
    <div className="dec-bar">
      {signedIn ? (
        <span className="badge ok">
          <Icon name="check" size={12} stroke={2.4} />
          Signed in
        </span>
      ) : (
        <button
          className="btn pri lg"
          type="button"
          disabled={!status || waiting}
          aria-busy={waiting}
          onClick={() => void again()}
        >
          {waiting ? (
            <>
              <span className="spin" aria-hidden="true" />
              Waiting for the browser
            </>
          ) : (
            'Sign in again'
          )}
        </button>
      )}
      {children}
      <span className="dec-t" role="status">
        {waiting
          ? 'Finish signing in in the browser window that opened.'
          : failure
            ? 'That sign-in didn’t go through. Try again.'
            : signedIn
              ? 'The card goes once your threads can use the account again.'
              : 'Opens your browser to sign in.'}
      </span>
    </div>
  );
}

export function kindOf(need: HumanNeed): [IconName, string] {
  if (need.memory) return ['bookmark', 'Remember'];
  if (need.declaredKind === 'action') return ['check', 'Action'];
  if (need.kind === 'pr_approval') return ['pr', 'Pull request'];
  if (need.kind === 'approval' || need.question?.kind === 'approval') return ['shield', 'Approval'];
  if (need.kind === 'question') return ['message', 'Question'];
  return ['alert', 'Decision'];
}

/** The line a card leads with: its question when it asks one, else its title. */
export function headline(need: HumanNeed, proposal?: MemoryNote): string {
  if (proposal) return `Keep: ${nameOf(proposal)}`;
  if (need.memory) return 'Keep a proposed memory?';
  const asked = need.question?.request?.questions;
  if (asked?.length === 1) return asked[0].question;
  return need.title || need.question?.text.split('\n')[0] || 'Waiting on you';
}
