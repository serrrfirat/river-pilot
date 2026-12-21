import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { imeKey, insertNewline, pressed } from '../../keys';
import { useModelCatalog } from '../../model-catalog';
import { modelParts } from '../../models';
import { reportUnscoped } from '../../report';
import { holdMessage, leaveFirstRun, startChief, useHasModel } from '../data/firstRun';
import { go } from '../data/route';
import { useApp } from '../data/store';
import { Providers } from '../settings/ProvidersPage';
import { ChiefAvatar } from '../ui/brand';
import { Icon, type IconName } from '../ui/icons';
import { offerWords } from './ChiefPage';
import {
  bringLabel,
  declineImportOffer,
  ImportList,
  openImport,
  useImportOffer,
  useImportRun,
} from './ImportSheet';

type Step = 'hi' | 'model' | 'sessions' | 'task';

const NAMES: Record<Step, string> = {
  hi: 'Hello',
  model: 'A model',
  sessions: 'Your sessions',
  task: 'Your first task',
};

/**
 * The first run: the whole window, one thing to do on each step, dots for where you are, and
 * Back and the next thing at the bottom, in the same places on every step. Hello, a model to
 * think with, the Claude Code and Codex sessions to bring over when there are some, then what to
 * start on. The first message starts the Chief of Staff and opens the app around it; without a
 * model it waits there for one. "Skip, I'll look around" opens the app as it is.
 */
export function FirstRun() {
  const offer = useImportOffer();
  const hasModel = useHasModel();
  const send = useFirstSend(() => {
    void leaveFirstRun();
    go({ page: 'chief' }, { replace: true });
  });
  const [at, setAt] = useState(0);
  // Whether the sessions step is on the way, settled on leaving the model step, so an answer
  // that comes later doesn't move the steps under the user.
  const [sessions, setSessions] = useState<boolean>();
  const steps: Step[] = [
    'hi',
    'model',
    ...((sessions ?? !!offer) ? (['sessions'] as const) : []),
    'task',
  ];
  const step = steps[Math.min(at, steps.length - 1)];
  const col = useRef<HTMLDivElement>(null);
  const next = () => {
    if (step === 'model') setSessions(!!offer);
    setAt((current) => Math.min(current + 1, steps.length - 1));
  };
  const back = () => setAt((current) => Math.max(current - 1, 0));

  // Each step takes focus where its next thing is: the message box, the step's main button, or
  // its heading, so Enter never chooses a provider for the user.
  useEffect(() => {
    const root = col.current;
    if (!root) return;
    const target =
      root.querySelector<HTMLElement>('.fr-step textarea') ??
      root.querySelector<HTMLElement>('.fr-act .btn.pri:not(:disabled)') ??
      root.querySelector<HTMLElement>('.fr-step h1');
    target?.focus({ preventScroll: true });
  }, [step, hasModel]);

  // Enter goes on from anywhere a key isn't already doing something.
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key !== 'Enter' || event.shiftKey || event.metaKey || event.ctrlKey) return;
    const target = event.target as HTMLElement;
    if (target.closest('button, a, input, textarea, select, [role="listbox"]')) return;
    const main = col.current?.querySelector<HTMLButtonElement>('.fr-act .btn.pri:not(:disabled)');
    if (!main) return;
    event.preventDefault();
    main.click();
  };

  /** A step in the window's frame: the dots, the step, and its buttons along the bottom. */
  const frame = (body: ReactNode, act: ReactNode) => (
    <div className="fr" onKeyDown={onKeyDown}>
      <div className="fr-col" ref={col}>
        <div className="fr-top">
          <ol className="fr-dots" aria-label={`Step ${at + 1} of ${steps.length}`}>
            {steps.map((each, index) => (
              <li
                key={each}
                className={index < at ? 'is-done' : index === at ? 'is-on' : undefined}
                aria-current={index === at ? 'step' : undefined}
              >
                <span className="fr-vh">{NAMES[each]}</span>
              </li>
            ))}
          </ol>
        </div>
        <div className="fr-body">
          <div className={`fr-step is-${step}`} key={step}>
            {body}
          </div>
        </div>
        <div className="fr-act">{act}</div>
      </div>
    </div>
  );
  let body: ReactNode;
  let act: ReactNode;
  const backButton =
    at > 0 ? (
      <button className="btn ghost" type="button" onClick={back}>
        Back
      </button>
    ) : null;
  if (step === 'hi') {
    body = (
      <>
        <div className="fr-mark">
          <ChiefAvatar size={64} />
        </div>
        <h1 tabIndex={-1}>Hi, I’m your Chief of Staff.</h1>
        <p className="fr-lede">
          I run your work through agents, so you can stay on what matters. Setting up takes about a
          minute.
        </p>
        <ul className="fr-how">
          <How icon="message" title="Say what you want">
            In plain words, the way you’d tell a colleague.
          </How>
          <How icon="branch" title="Agents do the work">
            Each task gets a worker of its own, and I keep them moving.
          </How>
          <How icon="inbox" title="Only what needs you reaches you">
            Merges, spending, and the questions only you can answer.
          </How>
        </ul>
      </>
    );
    act = (
      <>
        <span className="grow" />
        <button className="btn lg pri" type="button" onClick={next}>
          Get started <kbd>↵</kbd>
        </button>
      </>
    );
  } else if (step === 'model') {
    body = <ModelStep />;
    act = (
      <>
        {backButton}
        <span className="grow" />
        {!hasModel && (
          <button className="btn ghost" type="button" onClick={next}>
            Skip for now
          </button>
        )}
        <button className="btn lg pri" type="button" disabled={!hasModel} onClick={next}>
          Continue <kbd>↵</kbd>
        </button>
      </>
    );
  } else if (step === 'sessions') {
    return (
      <SessionsStep
        offerText={offer ? offerWords(offer) : ''}
        frame={frame}
        back={backButton}
        onDone={next}
      />
    );
  } else {
    body = (
      <>
        <h1 tabIndex={-1}>What should I start on?</h1>
        <p className="fr-lede">
          Say it in plain words. If it needs a repository, I’ll look for it on this computer, or ask
          you.
        </p>
        <FirstBox placeholder="Tell me what you’re working on" send={send} />
        <Starters send={send} />
        <p className="fr-also">
          <Icon name="repo" size={15} />
          <span>Have a repository in mind?</span>
          <button
            className="link"
            type="button"
            onClick={() => {
              void leaveFirstRun();
              go({ page: 'start' });
            }}
          >
            Start a project
          </button>
        </p>
      </>
    );
    act = (
      <>
        {backButton}
        <span className="grow" />
        <button
          className="btn ghost"
          type="button"
          onClick={() => {
            void leaveFirstRun();
            go({ page: 'chief' }, { replace: true });
          }}
        >
          Skip, I’ll look around
        </button>
      </>
    );
  }

  return frame(body, act);
}

function How({ icon, title, children }: { icon: IconName; title: string; children: ReactNode }) {
  return (
    <li>
      <span className="tile">
        <Icon name={icon} size={16} />
      </span>
      <div>
        <b>{title}</b>
        <small>{children}</small>
      </div>
    </li>
  );
}

/**
 * A model to think with: the providers to connect, in place, or the one connected, with Change.
 * Connecting is the same as in Settings › Models: a key is checked before it is saved, a sign-in
 * happens in the browser, and what went wrong shows in the row it went wrong in.
 */
function ModelStep() {
  const hasModel = useHasModel();
  const [changing, setChanging] = useState(false);
  return (
    <>
      <h1 tabIndex={-1}>A model to think with</h1>
      <p className="fr-lede">I use it for everything you ask, and for the agents I start.</p>
      {hasModel && !changing ? (
        <Connected onChange={() => setChanging(true)} />
      ) : (
        <div className="fr-conn">
          <Providers firstRun />
        </div>
      )}
    </>
  );
}

/** "Thinking with Opus 5.5 · Anthropic", or the provider when its default model isn't known. */
export function Connected({ onChange }: { onChange?: () => void }) {
  const config = useApp((state) => state.config);
  const catalog = useModelCatalog(config);
  const list = 'list' in catalog ? catalog.list : undefined;
  const chosen =
    list?.models.find((model) => model.id === config.defaultModel) ??
    list?.models.find((model) => model.model === config.defaultModel);
  const parts = chosen ? modelParts(list, chosen.id) : undefined;
  const first = list?.models[0];
  const provider = parts?.provider || first?.providerName || first?.provider || '';
  return (
    <div className="fr-ok" role="status">
      <Icon name="check" size={15} stroke={2.4} />
      <span>
        {parts ? (
          <>
            Thinking with <b>{parts.name}</b>
            {provider && ` · ${provider}`}
          </>
        ) : (
          <>
            Connected to <b>{provider || 'your provider'}</b>
          </>
        )}
      </span>
      {onChange && (
        <button className="link" type="button" onClick={onChange}>
          Change
        </button>
      )}
    </div>
  );
}

/** The sessions found on this computer, ticked to bring over, or Not now. */
function SessionsStep({
  offerText,
  frame,
  back,
  onDone,
}: {
  offerText: string;
  frame(body: ReactNode, act: ReactNode): ReactNode;
  back: ReactNode;
  onDone(): void;
}) {
  const run = useImportRun();
  return frame(
    <>
      <h1 tabIndex={-1}>Bring your sessions?</h1>
      <p className="fr-lede">
        {offerText} Each comes over as an idle thread in its project, history and all.
      </p>
      <div className="box fr-imp">
        <ImportList run={run} />
      </div>
    </>,
    <>
      {!run.busy && back}
      <span className="grow" />
      <button
        className="btn ghost"
        type="button"
        disabled={run.busy}
        onClick={() => {
          declineImportOffer();
          onDone();
        }}
      >
        Not now
      </button>
      <button
        className="btn lg pri"
        type="button"
        disabled={!run.canBring}
        onClick={() =>
          void run.bringAll().then((brought) => {
            if (!brought) return;
            // What is left stays a click away, in ⌘K and Settings.
            declineImportOffer();
            onDone();
          })
        }
      >
        {run.busy && <span className="spin sm" aria-hidden="true" />}
        {bringLabel(run)}
      </button>
    </>,
  );
}

/** What is typed in a first message box, kept when the steps give way to the app. */
let typed = '';

/** Puts `words` in the next first message box to show, as Edit on a waiting message does. */
export const keepTyped = (words: string) => {
  typed = words;
};

export type FirstSend = ReturnType<typeof useFirstSend>;

/**
 * How a first message goes, for the box and the starters beside it: it starts the Chief
 * (`startChief`), or, with no model connected yet, waits on this computer for one
 * (`holdMessage`). `submit` resolves whether it went either way; `onSent` hears which.
 */
export function useFirstSend(onSent?: (how: 'started' | 'held') => void) {
  const hasModel = useHasModel();
  const [busy, setBusy] = useState(false);
  const submit = async (words: string): Promise<boolean> => {
    if (!words.trim() || busy) return false;
    // A model still being asked about is no model yet: the message waits the moment it takes.
    if (!hasModel) {
      holdMessage(words);
      onSent?.('held');
      return true;
    }
    setBusy(true);
    try {
      const id = await startChief(words);
      if (!id) return false;
      onSent?.('started');
      return true;
    } catch (error) {
      reportUnscoped(error);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { hasModel, busy, submit };
}

/** The message box before there is a Chief, sending through `send` (`useFirstSend`). */
export function FirstBox({ placeholder, send }: { placeholder: string; send: FirstSend }) {
  const config = useApp((state) => state.config);
  const { hasModel, busy } = send;
  const [text, setText] = useState(typed);
  const box = useRef<HTMLTextAreaElement>(null);
  // Opened, it takes the keys, as the Chief's own message box does.
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    element.focus({ preventScroll: true });
    element.setSelectionRange(element.value.length, element.value.length);
  }, []);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    element.style.height = '';
    element.style.height = `${Math.min(element.scrollHeight, 240)}px`;
  }, [text]);
  const change = (value: string) => {
    typed = value;
    setText(value);
  };
  const empty = !text.trim();
  const submit = () => {
    const words = text;
    void send.submit(words).then((went) => {
      // Words typed while it went stay; only what went leaves the box.
      if (went && typed === words) change('');
    });
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (imeKey(event.nativeEvent)) return;
    if (pressed(config, 'send', event.nativeEvent)) {
      event.preventDefault();
      submit();
    } else if (pressed(config, 'newline', event.nativeEvent)) insertNewline(event);
  };
  return (
    <div className="cmp-wrap fr-box">
      <div className="composer v7">
        <textarea
          ref={box}
          value={text}
          placeholder={placeholder}
          aria-label="Message your Chief of Staff"
          rows={1}
          readOnly={busy}
          onChange={(event) => change(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="cmp-bar">
          <span className={`fr-model${hasModel ? '' : ' is-none'}`}>
            {hasModel ? (
              <ModelName />
            ) : (
              <>
                <Icon name="clock" size={13} />
                Waits for a model
              </>
            )}
          </span>
          <span className="grow" />
          <button
            className="send"
            type="button"
            aria-label={hasModel ? 'Send' : 'Keep it until a model is connected'}
            title={hasModel ? 'Send' : 'Keep it until a model is connected'}
            disabled={empty || busy}
            onClick={submit}
          >
            {busy ? <span className="spin sm" /> : <Icon name="up" size={16} stroke={2.2} />}
          </button>
        </div>
      </div>
      <div className="cmp-line">
        <span>
          {hasModel
            ? 'Enter sends · ⇧Enter for a new line'
            : 'You can write now. It goes the moment a model is connected.'}
        </span>
      </div>
    </div>
  );
}

/** The model new threads start on, by name, beside Send. */
function ModelName() {
  const config = useApp((state) => state.config);
  const catalog = useModelCatalog(config);
  const list = 'list' in catalog ? catalog.list : undefined;
  const chosen =
    list?.models.find((model) => model.id === config.defaultModel) ??
    list?.models.find((model) => model.model === config.defaultModel);
  const name = chosen ? modelParts(list, chosen.id).name : '';
  return name ? <>{name}</> : null;
}

const STARTERS: readonly [IconName, string, string][] = [
  ['compass', 'What can you do?', 'A short answer. Nothing to set up'],
  ['pr', 'What’s waiting on me on GitHub?', 'With the GitHub CLI, if you’re signed in to it'],
  ['folder', 'Find the projects on this computer', 'The repositories in your usual folders'],
];

/** A few first messages that work on any computer, each sent with one click. */
export function Starters({ send }: { send: FirstSend }) {
  return (
    <div className="box fr-starts">
      <header>Or start with one of these</header>
      <div className="bx">
        {STARTERS.map(([icon, title, about]) => (
          <button
            key={title}
            className="row"
            type="button"
            disabled={send.busy}
            onClick={() => void send.submit(title)}
          >
            <span className="tile">
              <Icon name={icon} size={16} />
            </span>
            <div>
              <b>{title}</b>
              <small>{about}</small>
            </div>
            <Icon name="arrowRight" size={15} />
          </button>
        ))}
      </div>
    </div>
  );
}

/** The quiet ways in under the Chief's hello: sessions to bring over, and a project. */
export function HelloAlso() {
  const offer = useImportOffer();
  return (
    <div className="fr-also-g">
      <p className="fr-also">
        <Icon name="history" size={15} />
        <span>
          {offer ? `${offerWords(offer)}` : 'Worked in Claude Code or Codex on this computer?'}
        </span>
        <button className="link" type="button" onClick={openImport}>
          {offer ? 'Bring them over' : 'Bring those sessions over'}
        </button>
      </p>
      <p className="fr-also">
        <Icon name="repo" size={15} />
        <span>Have a repository in mind?</span>
        <button className="link" type="button" onClick={() => go({ page: 'start' })}>
          Start a project
        </button>
      </p>
    </div>
  );
}
