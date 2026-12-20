/* global requestAnimationFrame, URL */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { $, browser } from '@wdio/globals';
import { describe, it } from 'mocha';

const workflow = (threadId, operation, input) => invoke('workflow', { threadId, operation, input });

async function invoke(command, args) {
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

// The native runner starts on the classic surface. Navigate the same throwaway
// window to the new app's Artifacts page with its normal route restoration.
describe('Page element comments', () => {
  it('picks the second button without pressing it, saves, revisits and explicitly hands off', async () => {
    await invoke('initialize', {});
    const thread = randomUUID();
    await workflow(thread, 'create', {
      title: 'Review fixture',
      model: 'gpt-5.5',
      cwd: process.env.RIVER_PILOT_TEST_WORKSPACE,
    });
    const { id } = await workflow(thread, 'create_brief', {
      title: 'Button pair',
      summary: 'Synthetic controls',
      text: `<!DOCTYPE html><style>body{margin:0;display:flex}button{width:50vw;height:100vh}</style>
      <body><button>Run</button><button>Run</button><script>
      let presses=0;
      window.addEventListener('pointerdown',()=>presses++);
      window.addEventListener('click',()=>presses++);
      window.addEventListener('message',e=>{if(e.data==='inspect') parent.postMessage({presses, outline:getComputedStyle(document.querySelectorAll('button')[1]).outlineStyle},'*')});
      </script></body>`,
    });
    await browser.execute((artifact) => {
      window.sessionStorage.setItem(
        'river-pilot-next-place',
        JSON.stringify({ route: { page: 'chief', tab: 'artifacts', artifact } }),
      );
      requestAnimationFrame(() => location.replace(new URL('next.html', location.href).href));
    }, id);
    const tool = $('.art-page-view button[aria-label="Comment on element"]');
    await tool.waitForDisplayed({ timeout: 30000 });
    await $('.art-page-view iframe.html-preview').waitForExist();
    const inspect = async (outline) =>
      browser.waitUntil(
        () =>
          browser.execute((style) => {
            const frame = document.querySelector('.art-frame iframe').contentWindow;
            if (!window.inspectElement) {
              window.inspectElement = {};
              window.addEventListener('message', (e) => {
                if (e.source === frame && typeof e.data?.presses === 'number')
                  window.inspectElement = e.data;
              });
            }
            frame.postMessage('inspect', '*');
            return window.inspectElement.outline === style && window.inspectElement.presses === 0;
          }, outline),
        {
          timeout: 10000,
          timeoutMsg: `Expected ${outline} on the second button and no activation`,
        },
      );
    await inspect('none');
    await tool.click();
    const shield = $('.art-pick-shield');
    await shield.waitForDisplayed();
    const offset = Math.floor((await shield.getSize()).width / 4);
    await shield.moveTo({ xOffset: offset });
    await inspect('dashed');
    await shield.click({ x: offset, y: 0 });
    const box = $('.comments-panel textarea');
    await box.waitForDisplayed();
    await inspect('solid');
    await box.setValue('Make this blue.');
    await $('.comment-composer button[type="submit"]').click();
    const send = $('.comments-send button');
    await send.waitForDisplayed();
    const [saved] = await workflow(thread, 'artifact_comments', { id });
    assert.equal(saved.anchor.exact, 'body > button:nth-child(2)');
    assert.equal(saved.anchor.suffix, '3');
    assert.match(saved.anchor.prefix, /^river-pilot:element:1:1:\d+:Run$/);
    assert.ok(!saved.sentAt);
    await inspect('none');
    await $('.comment-card .comment-quote').click();
    await inspect('solid');
    await send.click();
    await browser.waitUntil(
      async () => !!(await workflow(thread, 'artifact_comments', { id }))[0].sentAt,
    );
    await browser.waitUntil(
      async () => {
        const page = await invoke('transcript_page', { threadId: thread, before: null });
        return page.items.some(
          (item) =>
            item.kind === 'user' &&
            item.text.includes('Make this blue.') &&
            item.text.includes(saved.anchor.exact) &&
            item.text.includes('> Run'),
        );
      },
      { timeoutMsg: 'The owner did not receive the element and comment' },
    );
  });
});
