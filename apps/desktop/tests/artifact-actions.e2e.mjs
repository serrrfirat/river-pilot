/* global performance, HTMLInputElement, requestAnimationFrame */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { $, browser } from '@wdio/globals';
import { describe, it } from 'mocha';
import { openView } from './workspace-views.mjs';

const COUNT = 128;
const SAMPLES = 5;

async function invoke(command, args = {}) {
  const response = await browser.executeAsync(
    (command, args, done) => {
      window.__TAURI_INTERNALS__.invoke(command, args).then(
        (result) => done({ result }),
        (error) => done({ error: String(error) }),
      );
    },
    command,
    args,
  );
  assert.equal(response.error, undefined, `${command}: ${response.error}`);
  return response.result;
}

async function createThread(title) {
  const id = randomUUID();
  await invoke('workflow', {
    threadId: id,
    operation: 'create',
    input: { title, model: 'gpt-5.5', cwd: process.env.RIVER_PILOT_TEST_WORKSPACE },
  });
  await $(`.thread-row[data-thread="${id}"] .thread-select`).waitForExist({ timeout: 30_000 });
  await browser.waitUntil(
    async () => !(await invoke('snapshot')).threads.find((t) => t.id === id)?.setup,
    {
      timeout: 30_000,
      timeoutMsg: `${title} never finished workspace setup`,
    },
  );
  await $(`.thread-row[data-thread="${id}"] .thread-select`).click();
  await browser.waitUntil(async () => (await $('.title-bar h1').getText()) === title, {
    timeout: 15_000,
    timeoutMsg: `${title} never opened`,
  });
  return id;
}

function title(index) {
  return `Latency artifact ${String(index).padStart(3, '0')}`;
}

/** Click-to-next-frame feedback is independent of a backend reply or full body completion. */
async function measureFeedback(action, artifact = undefined) {
  const result = await browser.executeAsync(
    (action, artifact, done) => {
      const row =
        artifact &&
        [...document.querySelectorAll('.brief-list .file-list-entry')].find((node) => {
          const label = node.getAttribute('aria-label');
          return label === artifact.title || label === `${artifact.title} (unread)`;
        });
      const button = (label) =>
        [...document.querySelectorAll('button')].find(
          (node) => (node.getAttribute('aria-label') || node.textContent) === label,
        );
      if (!['back', 'briefs-tab', 'search'].includes(action) && !row) {
        done({ error: `Missing artifact ${artifact?.title}` });
        return;
      }
      const started = performance.now();
      if (action === 'select') row.querySelector('input[type="checkbox"]').click();
      else if (action === 'mark-read') button('Mark read').click();
      else if (action === 'row-open') row.click();
      else if (action === 'new-tab') button(`Open ${artifact.title} in new tab`).click();
      else if (action === 'back') button('Back to artifacts').click();
      else if (action === 'briefs-tab') document.getElementById('tab-briefs').click();
      else if (action === 'archive') button(`Archive ${artifact.title}`).click();
      const dispatched = performance.now();
      const feedback = () =>
        action === 'select'
          ? row.querySelector('input[type="checkbox"]').checked
          : action === 'row-open'
            ? document.querySelector('.brief-list')?.hidden === true &&
              document.querySelector('.workspace-panel:not([hidden]) .plan-preview') !== null
            : action === 'back'
              ? document.querySelector('.brief-list')?.hidden === false
              : action === 'briefs-tab'
                ? document.getElementById('tab-briefs')?.getAttribute('aria-selected') === 'true' &&
                  document.querySelector('.brief-list')?.hidden === false
                : action === 'new-tab'
                  ? document
                      .getElementById(`tab-plan:${artifact.id}`)
                      ?.getAttribute('aria-selected') === 'true'
                  : action === 'archive'
                    ? !row.isConnected
                    : action === 'mark-read'
                      ? !row.classList.contains('brief-unread')
                      : true;
      requestAnimationFrame((timestamp) => {
        const firstFrameFeedback = feedback();
        requestAnimationFrame((paint) => {
          const paintFeedback = feedback();
          done({
            action,
            feedback: firstFrameFeedback && paintFeedback,
            firstFrameFeedback,
            paintFeedback,
            kind: 'click-to-visible-DOM-feedback',
            callbackComplete: true,
            feedbackMilliseconds: timestamp - started,
            firstFrameFeedbackMilliseconds: timestamp - started,
            secondFrameFeedbackMilliseconds: paint - started,
            dispatchMilliseconds: dispatched - started,
            startedAt: started,
          });
        });
      });
    },
    action,
    artifact,
  );
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.feedback, true, JSON.stringify(result));
  return result;
}

/** Measure controlled-field feedback separately from deferred result completion. */
async function measureSearch(text) {
  const result = await browser.executeAsync((text, done) => {
    const input = document.querySelector('.brief-list input[type="search"]');
    if (!input) return done({ error: 'Missing artifact search' });
    const started = performance.now();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    requestAnimationFrame((paint) => {
      done({
        action: 'search-feedback',
        feedback: input.value === text,
        callbackComplete: true,
        kind: 'search-input-to-controlled-value-feedback',
        feedbackMilliseconds: paint - started,
        startedAt: started,
      });
    });
  }, text);
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.feedback, true, JSON.stringify(result));
  return result;
}

async function completeSearch(expected, since) {
  let state;
  try {
    await browser.waitUntil(
      async () => {
        state = await browser.execute((expected) => {
          if (document.querySelector('.brief-list')?.hidden) {
            return { rendered: false, matches: false, status: 'Artifact list is hidden' };
          }
          if (document.querySelector('.index-filters[aria-busy="true"]')) {
            return { rendered: false, matches: false, status: 'Search results are updating' };
          }
          if (document.querySelector('[aria-label="Loading artifacts"]')) {
            return { rendered: false, matches: false, status: 'Artifact bodies are loading' };
          }
          const rows = [...document.querySelectorAll('.brief-list .file-list-entry')];
          const matches =
            rows.length === expected.count &&
            (!expected.title ||
              rows.some((row) => {
                const label = row.getAttribute('aria-label');
                return label === expected.title || label === `${expected.title} (unread)`;
              }));
          return {
            rendered: true,
            matches,
            status: `Found ${rows.length} rows, expected ${expected.count}`,
          };
        }, expected);
        return state.matches;
      },
      {
        timeout: 5000,
        interval: 16,
        timeoutMsg: `Search results did not settle: ${expected.title}`,
      },
    );
    const completedAt = await browser.execute(() => performance.now());
    return { resultMilliseconds: completedAt - since };
  } catch (error) {
    throw new Error(`Search completion failed: ${state?.status ?? 'unknown state'}`, {
      cause: error,
    });
  }
}

async function complete(artifact, since) {
  try {
    await browser.waitUntil(
      async () =>
        browser.execute(
          (bodyTitle) =>
            [
              ...document.querySelectorAll(
                '.workspace-panel:not([hidden]) .plan-preview .markdown h1, .workspace-panel:not([hidden]) .plan-preview .markdown h2, .workspace-panel:not([hidden]) .plan-preview .markdown p',
              ),
            ].some((node) => node.textContent?.includes(bodyTitle)),
          artifact.title,
        ),
      {
        timeout: 5000,
        timeoutMsg: `${artifact.title} did not finish within 5s`,
        interval: 16,
      },
    );
    const completedAt = await browser.execute(() => performance.now());
    return since === undefined ? {} : { documentCompletionMilliseconds: completedAt - since };
  } catch (error) {
    throw new Error(`${artifact.title} did not render its expected document`, { cause: error });
  }
}

async function clearSelection() {
  const clicked = await browser.execute(() => {
    const clear = [...document.querySelectorAll('button')].find(
      (b) => b.getAttribute('aria-label') === 'Clear selection',
    );
    clear?.click();
    return Boolean(clear);
  });
  assert.equal(clicked, true, 'Clear selection control was not present');
  await browser.waitUntil(
    async () =>
      browser.execute(() =>
        [...document.querySelectorAll('.brief-list .file-list-entry input[type="checkbox"]')].every(
          (checkbox) => !checkbox.checked,
        ),
      ),
    { timeout: 5000, timeoutMsg: 'Selected artifact checkboxes did not clear' },
  );
}

describe('Artifact interaction latency', () => {
  it('shows immediate feedback and completes warm interactions', async function () {
    this.timeout(180_000);
    await $('.status-bar').waitForExist();
    const threadId = await createThread('Artifact interaction fixture');
    const created = await browser.executeAsync(
      async (threadId, count, done) => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        try {
          const warm = [];
          for (let index = 0; index < count; index += 1) {
            const artifact = await invoke('workflow', {
              threadId,
              operation: 'create_brief',
              input: {
                title: `Latency artifact ${String(index).padStart(3, '0')}`,
                summary: 'Synthetic local interaction fixture',
                text: `# Latency artifact ${String(index).padStart(3, '0')}\n\nWarm body token ${String(index).padStart(3, '0')}-end.`,
              },
            });
            if (index <= 5)
              warm.push({
                id: artifact.id,
                title: `Latency artifact ${String(index).padStart(3, '0')}`,
              });
          }
          done({ warm });
        } catch (error) {
          done({ error: String(error) });
        }
      },
      threadId,
      COUNT,
    );
    assert.equal(created?.error, undefined, created?.error);
    assert.equal(created?.warm.length, SAMPLES + 1);

    await openView('Artifacts');
    await $('button[aria-label="List"]').click();
    await browser.waitUntil(
      async () =>
        (await browser.execute(
          () => document.querySelectorAll('.brief-list .file-list-entry').length,
        )) === COUNT,
      { timeout: 30_000, timeoutMsg: `${COUNT} fixture artifacts never reached the list` },
    );

    // The first read is fixture preparation, not a warm benchmark sample. The sixth
    // is loaded for search but never opened, so Mark read still has work to do.
    for (const artifact of created.warm.slice(0, SAMPLES)) {
      const opened = await browser.execute((bodyTitle) => {
        const row = [...document.querySelectorAll('.brief-list .file-list-entry')].find((node) => {
          const label = node.getAttribute('aria-label');
          return label === bodyTitle || label === `${bodyTitle} (unread)`;
        });
        row?.click();
        return Boolean(row);
      }, artifact.title);
      assert.equal(opened, true, `Missing preparation artifact ${artifact.title}`);
      await complete(artifact);
      await measureFeedback('back');
    }

    const report = {
      fixture: {
        artifacts: COUNT,
        repeatedActions: SAMPLES,
        backend:
          'isolated local daemon; document completion is measured at the DOM, not as IPC completion',
        cache: 'five synthetic Markdown bodies loaded by reading; a sixth loaded for body search',
        feedback:
          'click to expected DOM at first rAF and double-rAF; separate from document/query completion',
        nativeFixtureAttempt:
          'An earlier version was attempted once; this revision has native syntax checking only',
      },
      samples: [],
    };
    for (const artifact of created.warm.slice(0, SAMPLES)) {
      report.samples.push(await measureFeedback('select', artifact));
      await clearSelection();
      const sample = await measureFeedback('row-open', artifact);
      report.samples.push({
        ...sample,
        ...(await complete(artifact, sample.startedAt)),
      });
      await measureFeedback('back');
      const tabSample = await measureFeedback('new-tab', artifact);
      report.samples.push({
        ...tabSample,
        ...(await complete(artifact, tabSample.startedAt)),
      });
      report.samples.push(await measureFeedback('briefs-tab', artifact));
    }
    await browser.waitUntil(
      async () =>
        browser.execute(
          () =>
            !document.querySelector('.brief-list[aria-busy="true"]') &&
            !document.querySelector('[aria-label="Loading artifacts"]'),
        ),
      { timeout: 5_000, timeoutMsg: 'Artifact library hydration did not settle' },
    );
    async function search(text, expected) {
      const feedback = await measureSearch(text);
      report.samples.push({ ...feedback, ...(await completeSearch(expected, feedback.startedAt)) });
    }
    await search('No matching artifact', { count: 0 });
    await $('button[aria-label="Clear search"]').click();
    await browser.waitUntil(async () =>
      browser.execute(
        () => document.querySelector('input[aria-label="Select all"]')?.checked === false,
      ),
    );
    await search(title(0), { count: 1, title: title(0) });
    await $('button[aria-label="Clear search"]').click();
    await search(`Warm body token ${String(SAMPLES).padStart(3, '0')}-end.`, {
      count: 1,
      title: title(SAMPLES),
    });
    await $('button[aria-label="Clear search"]').click();
    await $(`.brief-list .file-list-entry[aria-label="${title(SAMPLES)} (unread)"]`).waitForExist({
      timeout: 5_000,
      timeoutMsg: 'Search did not settle before the unread action',
    });
    await measureFeedback('select', { title: title(SAMPLES) });
    report.samples.push(await measureFeedback('mark-read', { title: title(SAMPLES) }));
    report.samples.push(await measureFeedback('archive', created.warm[2]));
    process.stdout.write(`[artifact-native] ${JSON.stringify(report)}\n`);
  });
});
