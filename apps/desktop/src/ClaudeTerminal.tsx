import { useEffect, useRef, useState } from 'react';
import { Channel, invoke } from '@tauri-apps/api/core';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import './claudeTerminal.css';
import type { ClaudeCodeRun } from './claudeCode';
import { errorText, report } from './report';

/** What `claude_terminal_open` answers (`src-tauri/src/claude_terminal.rs`). */
interface Opened {
  started: boolean;
  resumed: boolean;
}

/** How `claude` in the terminal ended. */
interface Ended {
  code: number | null;
}

type Phase =
  | { kind: 'starting' }
  | { kind: 'running'; resumed: boolean }
  | { kind: 'ended'; code: number | null }
  | { kind: 'failed'; message: string };

/** ANSI colors that read on River Pilot's light and dark canvases. */
const LIGHT_ANSI: ITheme = {
  black: '#24292f',
  red: '#b3372b',
  green: '#1a7741',
  yellow: '#8a4b00',
  blue: '#0a63d6',
  magenta: '#8250df',
  cyan: '#1b7c83',
  white: '#6e7781',
  brightBlack: '#57606a',
  brightRed: '#a40e26',
  brightGreen: '#116329',
  brightYellow: '#633c01',
  brightBlue: '#0550ae',
  brightMagenta: '#6639ba',
  brightCyan: '#1b7c83',
  brightWhite: '#8c959f',
};

const DARK_ANSI: ITheme = {
  black: '#484f58',
  red: '#f79a8e',
  green: '#5fc67f',
  yellow: '#f2a63c',
  blue: '#78b8ff',
  magenta: '#d2a8ff',
  cyan: '#76e3ea',
  white: '#b1bac4',
  brightBlack: '#6e7681',
  brightRed: '#ffa198',
  brightGreen: '#7ee2a8',
  brightYellow: '#f8c766',
  brightBlue: '#a5d6ff',
  brightMagenta: '#e2c5ff',
  brightCyan: '#b3f0ff',
  brightWhite: '#f0f6fc',
};

/** The terminal's colors, from the window's theme as it is now. */
function themeNow(): ITheme {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const dark = document.documentElement.dataset.theme === 'dark';
  return {
    ...(dark ? DARK_ANSI : LIGHT_ANSI),
    background: read('--canvas', dark ? '#1e1e20' : '#ffffff'),
    foreground: read('--text', dark ? '#ededef' : '#17191c'),
    cursor: read('--text', dark ? '#ededef' : '#17191c'),
    cursorAccent: read('--canvas', dark ? '#1e1e20' : '#ffffff'),
    selectionBackground: read('--selection-bg', dark ? '#1f4f8a' : '#b9d6ff'),
    selectionForeground: read('--selection-text', dark ? '#ffffff' : '#0b1f3a'),
  };
}

/**
 * Sends keystrokes to the terminal in the order they were typed: one call at a
 * time, with what is typed meanwhile sent together after it.
 */
function typist(threadId: string) {
  let waiting = '';
  let sending = false;
  const flush = () => {
    if (sending || !waiting) return;
    const data = waiting;
    waiting = '';
    sending = true;
    invoke('claude_terminal_input', { threadId, data })
      .catch((error: unknown) => void report(error))
      .finally(() => {
        sending = false;
        flush();
      });
  };
  return (data: string) => {
    waiting += data;
    flush();
  };
}

/**
 * A thread's Claude Code terminal: the user's own interactive `claude`, on the
 * Claude Code session the thread's agent runs (`claude_terminal.rs`). It keeps
 * running while the tab is closed or another thread is shown; opening it again
 * shows what it showed and goes on.
 */
export function ClaudeTerminal({
  threadId,
  cwd,
  run,
  active,
}: {
  threadId: string;
  cwd: string;
  run: ClaudeCodeRun;
  /** Whether the tab is the one shown: it takes the keyboard when it becomes so. */
  active: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: 'starting' });
  // Starting again remounts the session below with a new attempt.
  const [attempt, setAttempt] = useState(0);
  const { program, model } = run;

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    let gone = false;
    setPhase({ kind: 'starting' });
    const term = new Terminal({
      allowProposedApi: false,
      cursorBlink: true,
      fontFamily: getComputedStyle(element).fontFamily,
      fontSize: 12.5,
      lineHeight: 1.15,
      scrollback: 5000,
      theme: themeNow(),
    });
    const fitter = new FitAddon();
    term.loadAddon(fitter);
    term.open(element);
    terminal.current = term;
    fit.current = fitter;
    try {
      fitter.fit();
    } catch {
      // Not laid out yet: the observer below fits it once it is.
    }
    // The window's own shortcuts (⌘ on macOS, Ctrl+Shift elsewhere) stay the window's.
    term.attachCustomKeyEventHandler(
      (event) => !(event.metaKey || (event.ctrlKey && event.shiftKey)),
    );
    const type = typist(threadId);
    const typed = term.onData(type);
    const output = new Channel<ArrayBuffer | Ended>();
    output.onmessage = (message) => {
      if (gone) return;
      if (message instanceof ArrayBuffer) term.write(new Uint8Array(message));
      else setPhase({ kind: 'ended', code: message.code });
    };
    invoke<Opened>('claude_terminal_open', {
      threadId,
      cwd,
      program,
      model,
      cols: term.cols,
      rows: term.rows,
      output,
    }).then(
      (opened) => {
        if (!gone) setPhase({ kind: 'running', resumed: opened.resumed });
      },
      (error: unknown) => {
        if (!gone) setPhase({ kind: 'failed', message: errorText(error) });
      },
    );
    let frame = 0;
    const resized = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (gone || !element.isConnected || element.clientWidth === 0) return;
        try {
          fitter.fit();
        } catch {
          return;
        }
        invoke('claude_terminal_resize', { threadId, cols: term.cols, rows: term.rows }).catch(
          () => {
            // No terminal yet, or no longer: the next open sizes it.
          },
        );
      });
    });
    resized.observe(element);
    const themed = new MutationObserver(() => {
      term.options.theme = themeNow();
    });
    themed.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-palette', 'style'],
    });
    return () => {
      gone = true;
      cancelAnimationFrame(frame);
      resized.disconnect();
      themed.disconnect();
      typed.dispose();
      output.onmessage = () => {};
      // `claude` keeps running: this tab only stops showing it.
      void invoke('claude_terminal_detach', { threadId, channel: output.id }).catch(() => {});
      term.dispose();
      terminal.current = null;
      fit.current = null;
    };
  }, [threadId, cwd, program, model, attempt]);

  // An ended session takes no more typing, and shows no cursor to type at.
  const ended = phase.kind === 'ended';
  useEffect(() => {
    const term = terminal.current;
    if (!term || !ended) return;
    term.options.disableStdin = true;
    term.options.cursorBlink = false;
    term.write('\x1b[?25l');
  }, [ended]);

  useEffect(() => {
    if (!active) return;
    const term = terminal.current;
    if (!term) return;
    try {
      fit.current?.fit();
    } catch {
      // Laid out on the next resize.
    }
    term.focus();
  }, [active, phase.kind]);

  const end = () => {
    void invoke('claude_terminal_close', { threadId })
      .then(() => setPhase({ kind: 'ended', code: null }))
      .catch((error: unknown) => void report(error));
  };

  return (
    <div className="claude-terminal-pane" data-phase={phase.kind}>
      <div className="claude-terminal-bar">
        <span className="claude-terminal-status" role="status">
          {phase.kind === 'starting'
            ? 'Starting Claude Code…'
            : phase.kind === 'running'
              ? phase.resumed
                ? 'Claude Code, in this thread’s conversation'
                : 'Claude Code, in a new conversation for this thread'
              : phase.kind === 'ended'
                ? phase.code === null || phase.code === 0
                  ? 'Claude Code ended'
                  : `Claude Code ended with code ${phase.code}`
                : 'Claude Code didn’t start'}
        </span>
        {phase.kind === 'running' && (
          <button type="button" className="claude-terminal-action" onClick={end}>
            End session
          </button>
        )}
        {(phase.kind === 'ended' || phase.kind === 'failed') && (
          <button
            type="button"
            className="claude-terminal-action"
            onClick={() => setAttempt((count) => count + 1)}
          >
            Start again
          </button>
        )}
      </div>
      {phase.kind === 'failed' && (
        <p className="claude-terminal-problem" role="alert">
          {phase.message}
        </p>
      )}
      <div className="claude-terminal-screen" ref={host} />
    </div>
  );
}
