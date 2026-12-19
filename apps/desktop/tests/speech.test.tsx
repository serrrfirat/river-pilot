// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readableLines } from '../src/briefHtml';
import { spokenWords } from '../src/pageTools';
import { ReadAloudButton } from '../src/ReadAloud';
import { speak, speakingOwner, stopSpeaking, utterancePieces } from '../src/speech';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeUtterance {
  lang = '';
  rate = 1;
  onend: (() => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  constructor(readonly text: string) {}
}

/** A platform with one voice, whose engine speaks only when told to finish. */
function installVoices(voices = 1) {
  const queue: FakeUtterance[] = [];
  const listeners = new Set<() => void>();
  const synth = {
    paused: false,
    voices,
    getVoices: () => Array.from({ length: synth.voices }, (_, at) => ({ name: `Voice ${at}` })),
    speak: vi.fn((utterance: FakeUtterance) => void queue.push(utterance)),
    cancel: vi.fn(() => {
      for (const utterance of queue.splice(0)) utterance.onerror?.({ error: 'canceled' });
    }),
    resume: vi.fn(),
    addEventListener: (_: string, listener: () => void) => void listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => void listeners.delete(listener),
  };
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
  Object.assign(globalThis, { SpeechSynthesisUtterance: FakeUtterance });
  return {
    synth,
    queue,
    /** The engine says the next utterance. */
    sayNext: () => queue.shift()?.onend?.(),
    loadVoices(count: number) {
      synth.voices = count;
      listeners.forEach((listener) => listener());
    },
  };
}

afterEach(() => {
  stopSpeaking();
  delete (window as { speechSynthesis?: unknown }).speechSynthesis;
});

describe('reading aloud', () => {
  it('breaks a long text between sentences, and a long sentence between words', () => {
    expect(utterancePieces('One.  Two!\nThree?')).toEqual(['One. Two! Three?']);
    const sentence = `${'word '.repeat(60).trim()}.`;
    const pieces = utterancePieces(`Short one. ${sentence}`);
    expect(pieces[0]).toBe('Short one.');
    expect(pieces.every((piece) => piece.length <= 240)).toBe(true);
    expect(pieces.slice(1).join(' ')).toBe(sentence);
  });

  it('speaks one reading at a time, and says how each ended', async () => {
    const voices = installVoices();
    const first = speak('a', ['First page.']);
    expect(speakingOwner()).toBe('a');
    const second = speak('b', ['Second page.'], { language: 'pt-BR', rate: 1.2 });
    // The second replaced the first.
    await expect(first).resolves.toBe('stopped');
    expect(speakingOwner()).toBe('b');
    expect(voices.queue[0]).toMatchObject({ text: 'Second page.', lang: 'pt-BR', rate: 1.2 });
    voices.sayNext();
    await expect(second).resolves.toBe('completed');
    expect(speakingOwner()).toBeUndefined();

    const third = speak('c', ['Third.']);
    expect(stopSpeaking('someone-else')).toBe(false);
    expect(stopSpeaking('c')).toBe(true);
    await expect(third).resolves.toBe('stopped');
    expect(voices.synth.cancel).toHaveBeenCalled();
  });

  it('fails plainly where the computer has no voice', async () => {
    installVoices(0);
    await expect(speak('a', ['Hello.'])).rejects.toThrow('This computer has no voice');
  });

  it('reads a page’s words in reading order, leaving out what nobody hears', () => {
    const lines =
      readableLines(`<!DOCTYPE html><html><head><title>T</title><style>p{}</style></head><body>
      <h1>Checkout review</h1>
      <nav data-rp-toc><a href="#a">Build</a></nav>
      <p>Failures <b>doubled</b> after the change.</p>
      <svg><text>Retry change</text></svg>
      <section data-rp-slide><h2>Fixes</h2><ul><li>Warm the cache</li><li>Roll back faster</li></ul>
      <aside data-rp-notes>Say this aloud.</aside></section>
      <table><tr><th>Service</th><th>Failed</th></tr><tr><td>checkout</td><td>11</td></tr></table>
      <p hidden>Secret</p>
    </body></html>`);
    expect(lines).toEqual([
      'Checkout review',
      'Failures doubled after the change.',
      'Fixes',
      'Warm the cache',
      'Roll back faster',
      'Service, Failed',
      'checkout, 11',
    ]);
  });

  it('checks what a page asks to have read', () => {
    expect(spokenWords({ text: 'Hola', language: 'es', rate: 1 })).toEqual({
      text: 'Hola',
      language: 'es',
      rate: 1,
    });
    expect(spokenWords({ text: ' ' })).toBe('Give the text to read');
    expect(spokenWords({ text: 'x'.repeat(2001) })).toMatch(/at most 2000/);
    expect(spokenWords({ text: 'Hi', language: 'not a tag' })).toMatch(/BCP 47/);
    expect(spokenWords({ text: 'Hi', rate: 5 })).toMatch(/0.5 to 2/);
  });
});

describe('the read aloud button', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const render = (props: Partial<Parameters<typeof ReadAloudButton>[0]> = {}) =>
    act(async () =>
      root.render(
        <ReadAloudButton owner="artifact-1" lines={() => ['Hello there.', 'Bye.']} {...props} />,
      ),
    );
  const button = () => container.querySelector<HTMLButtonElement>('button.read-aloud');

  it('shows only once the computer has a voice', async () => {
    const voices = installVoices(0);
    await render();
    expect(button()).toBeNull();
    await act(async () => voices.loadVoices(2));
    expect(button()?.getAttribute('aria-label')).toBe('Read aloud');
  });

  it('reads the artifact, or the selection, and stops when pressed again or left', async () => {
    const voices = installVoices();
    await render();
    await act(async () => button()!.click());
    expect(voices.queue.map((utterance) => utterance.text)).toEqual(['Hello there.', 'Bye.']);
    expect(button()?.getAttribute('aria-pressed')).toBe('true');
    expect(button()?.getAttribute('aria-label')).toBe('Stop reading');
    await act(async () => button()!.click());
    expect(speakingOwner()).toBeUndefined();
    expect(button()?.getAttribute('aria-pressed')).toBe('false');

    await render({ selection: 'Just this.' });
    expect(button()?.getAttribute('aria-label')).toBe('Read the selection aloud');
    await act(async () => button()!.click());
    expect(voices.queue.map((utterance) => utterance.text)).toEqual(['Just this.']);
    // Leaving the artifact stops its reading.
    await act(async () => root.render(<p>Another view</p>));
    expect(speakingOwner()).toBeUndefined();
  });

  it('shows a reading the artifact’s page started, and stops it', async () => {
    installVoices();
    await render();
    let ended: Promise<string> | undefined;
    await act(async () => {
      ended = speak('artifact-1', ['From the page.']);
    });
    expect(button()?.getAttribute('aria-pressed')).toBe('true');
    await act(async () => button()!.click());
    await expect(ended).resolves.toBe('stopped');
  });
});
