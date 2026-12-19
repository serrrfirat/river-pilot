import type { ArtifactComment } from '../../artifactComments';
import type { ArtifactVersion } from '../../artifactVersions';
import type { Artifact, PlanSummary } from '../../types';

/**
 * Pages agents made, as the Artifacts pane lists them: a dashboard, a set of
 * options to pick from, and a diagram, each self-contained HTML that themes
 * itself from `data-theme` the way a Rich HTML brief does.
 */

const theme = `
:root { --bg:#fbfaf8; --ink:#1d1b18; --muted:#6c675f; --line:#e7e3dc; --card:#fff; --accent:#2f6f5e; --warn:#a8552a; }
:root[data-theme="dark"] { --bg:#171614; --ink:#ece9e3; --muted:#9b958b; --line:#2c2a26; --card:#1f1e1b; --accent:#7cc3ad; --warn:#e29a6c; }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; background: var(--bg); color: var(--ink); }
main { max-width: 880px; margin: 0 auto; padding: 32px 28px 48px; }
h1 { font-size: 24px; line-height: 1.2; margin: 0 0 6px; letter-spacing: -0.01em; }
p.lede { color: var(--muted); margin: 0 0 24px; }
`;

const dashboard = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Deploy failures by service</title><style>${theme}
.tiles { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 24px; }
.tile { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; }
.tile b { display: block; font-size: 26px; font-variant-numeric: tabular-nums; }
.tile span { color: var(--muted); font-size: 13px; }
.bars { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 16px; }
.row { display: grid; grid-template-columns: 120px 1fr 36px; align-items: center; gap: 12px; margin: 8px 0; font-size: 14px; }
.track { height: 10px; border-radius: 5px; background: var(--line); overflow: hidden; }
.fill { height: 100%; background: var(--accent); border-radius: 5px; }
.row.hot .fill { background: var(--warn); }
.row output { text-align: right; font-variant-numeric: tabular-nums; }
.ask { margin-top: 20px; }
.ask button { font: inherit; font-size: 14px; padding: 7px 14px; border-radius: 8px; border: 1px solid var(--line); background: var(--card); color: var(--ink); cursor: pointer; }
.ask p { color: var(--muted); margin: 10px 0 0; max-width: 65ch; }
.ask ul { margin: 8px 0 0; padding-left: 18px; font-size: 14px; }
</style></head><body><main>
<h1>Deploy failures by service</h1>
<p class="lede">Last 7 days across 142 deploys. Checkout is the outlier.</p>
<div class="tiles">
<div class="tile"><b>142</b><span>deploys</span></div>
<div class="tile"><b>17</b><span>failed</span></div>
<div class="tile"><b>12%</b><span>failure rate</span></div>
</div>
<div class="bars">
<div class="row hot"><span>checkout</span><div class="track"><div class="fill" style="width:88%"></div></div><output>9</output></div>
<div class="row"><span>search</span><div class="track"><div class="fill" style="width:33%"></div></div><output>3</output></div>
<div class="row"><span>auth</span><div class="track"><div class="fill" style="width:22%"></div></div><output>2</output></div>
<div class="row"><span>billing</span><div class="track"><div class="fill" style="width:22%"></div></div><output>2</output></div>
<div class="row"><span>edge</span><div class="track"><div class="fill" style="width:11%"></div></div><output>1</output></div>
</div>
<section class="ask"><button type="button" id="why">Ask what to look at first</button> <button type="button" id="issues">Show open checkout issues</button><p id="said" aria-live="polite"></p><ul id="found"></ul></section>
<script>
// Asks the thread's model through the MCP Apps bridge (sampling/createMessage).
let next = 1;
const waiting = new Map();
addEventListener('message', (event) => {
  const reply = event.data;
  if (reply && reply.jsonrpc === '2.0' && waiting.has(reply.id)) {
    waiting.get(reply.id)(reply);
    waiting.delete(reply.id);
  }
});
const call = (method, params) => new Promise((resolve) => {
  const id = next++;
  waiting.set(id, resolve);
  parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
});
document.getElementById('why').addEventListener('click', async () => {
  const said = document.getElementById('said');
  said.textContent = 'Asking…';
  const answer = await call('sampling/createMessage', {
    messages: [{ role: 'user', content: { type: 'text', text: 'Checkout caused 9 of the 17 failed deploys this week. In one sentence, what should the team look at first?' } }],
    maxTokens: 200,
  });
  said.textContent = answer.result ? answer.result.content.text : answer.error.message;
});
// Reads the team's issues through the user's Linear connector (read-only).
document.getElementById('issues').addEventListener('click', async () => {
  const said = document.getElementById('said');
  const found = document.getElementById('found');
  said.textContent = 'Reading Linear…';
  const answer = await call('tools/call', {
    name: 'connector_read',
    arguments: { connector: 'linear', tool: 'list_issues', arguments: { query: 'checkout', state: 'open' } },
  });
  if (!answer.result || answer.result.isError) {
    said.textContent = answer.result ? answer.result.content[0].text : answer.error.message;
    return;
  }
  const issues = JSON.parse(answer.result.content[0].text);
  said.textContent = issues.length + ' open checkout issues in Linear';
  found.replaceChildren(...issues.map((issue) => {
    const item = document.createElement('li');
    item.textContent = issue.id + ' · ' + issue.title;
    return item;
  }));
});
</script>
</main></body></html>`;

const options = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Settings panel layouts</title><style>${theme}
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.opt { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px; }
.opt h2 { font-size: 15px; margin: 10px 0 4px; }
.opt p { margin: 0; color: var(--muted); font-size: 13px; }
.mock { height: 96px; border-radius: 6px; background: var(--bg); border: 1px solid var(--line); display: grid; gap: 6px; padding: 8px; }
.mock i { display: block; border-radius: 3px; background: var(--line); }
.a { grid-template-columns: 1fr 3fr; } .b { grid-template-rows: 1fr 1fr 1fr; } .c { grid-template-columns: 1fr 1fr 1fr; } .d { grid-template-columns: 2fr 1fr; }
</style></head><body><main>
<h1>Settings panel layouts</h1>
<p class="lede">Four directions, from dense to roomy, with the tradeoff under each.</p>
<div class="grid">
<div class="opt"><div class="mock a"><i></i><i></i></div><h2>Sidebar sections</h2><p>Fast to scan; long pages scroll.</p></div>
<div class="opt"><div class="mock b"><i></i><i></i><i></i></div><h2>Stacked groups</h2><p>Reads top to bottom; no navigation.</p></div>
<div class="opt"><div class="mock c"><i></i><i></i><i></i></div><h2>Cards</h2><p>Roomy; fewer settings above the fold.</p></div>
<div class="opt"><div class="mock d"><i></i><i></i></div><h2>Detail pane</h2><p>Room to explain each setting.</p></div>
</div>
</main></body></html>`;

const diagram = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>How a turn runs</title><style>${theme}
svg { width: 100%; height: auto; }
.box { fill: var(--card); stroke: var(--line); }
text { fill: var(--ink); font: 13px ui-sans-serif, system-ui, sans-serif; }
.arrow { stroke: var(--accent); stroke-width: 2; fill: none; }
</style></head><body><main>
<h1>How a turn runs</h1>
<p class="lede">The window asks, the daemon runs the agent, and rows stream back.</p>
<svg viewBox="0 0 760 140" role="img" aria-label="Window to daemon to model and back">
<defs><marker id="m" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<rect class="box" x="10" y="40" width="160" height="60" rx="10"/><text x="90" y="75" text-anchor="middle">Window</text>
<rect class="box" x="300" y="40" width="160" height="60" rx="10"/><text x="380" y="75" text-anchor="middle">Daemon</text>
<rect class="box" x="590" y="40" width="160" height="60" rx="10"/><text x="670" y="75" text-anchor="middle">Model</text>
<path class="arrow" d="M170 62H300" marker-end="url(#m)"/><path class="arrow" d="M460 62H590" marker-end="url(#m)"/>
<path class="arrow" d="M590 80H460" marker-end="url(#m)"/><path class="arrow" d="M300 80H170" marker-end="url(#m)"/>
</svg>
</main></body></html>`;

/** Pages made from the starters (`artifact-templates`): plain HTML with a marker, nothing else. */
const deck = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Checkout reliability review</title></head><body>
<main data-rp-deck="checkout-review">
<section data-rp-slide data-layout="title">
<h1>Checkout reliability, December</h1>
<p>Why deploys failed, what we changed, and what's left</p>
<aside data-rp-notes>Open with the headline number, then the one change that caused most of it.</aside>
</section>
<section data-rp-slide data-layout="big-number">
<strong>12%</strong>
<h2>of checkout deploys failed this month, against 3% elsewhere</h2>
<p>17 of 142 deploys, all in the payment health check.</p>
<aside data-rp-notes>Everyone has seen the dashboard; the point is that it is one service.</aside>
</section>
<section data-rp-slide data-layout="split">
<div>
<h2>Failures followed the retry change</h2>
<p>The health check started timing out after retries doubled its budget on December 4.</p>
</div>
<figure>
<svg viewBox="0 0 320 180" role="img" aria-label="Failures per day, rising after December 4">
<line x1="20" y1="160" x2="310" y2="160" stroke="currentColor" stroke-opacity="0.2"/>
<g fill="currentColor" fill-opacity="0.25"><rect x="28" y="150" width="22" height="10"/><rect x="62" y="146" width="22" height="14"/><rect x="96" y="150" width="22" height="10"/></g>
<g style="fill: var(--accent)"><rect x="130" y="98" width="22" height="62"/><rect x="164" y="76" width="22" height="84"/><rect x="198" y="84" width="22" height="76"/><rect x="232" y="64" width="22" height="96"/><rect x="266" y="90" width="22" height="70"/></g>
<line x1="124" y1="20" x2="124" y2="160" stroke="currentColor" stroke-dasharray="4 4" stroke-opacity="0.45"/>
<text x="130" y="30" font-size="11" fill="currentColor" fill-opacity="0.7">Retry change</text>
</svg>
<figcaption>Failed deploys per day</figcaption>
</figure>
</section>
<section data-rp-slide data-layout="section">
<h2>What we changed</h2>
</section>
<section data-rp-slide>
<h2>Three fixes, shipped this week</h2>
<ul>
<li>The health check waits on its own budget, not the retry's</li>
<li>Smoke tests warm the cache before they run</li>
<li>A failed check rolls back in one step instead of three</li>
</ul>
<aside data-rp-notes>PAY-412 and PAY-398 cover the first two; the rollback is in the deploy tool.</aside>
</section>
<section data-rp-slide>
<h2>Where each service stands</h2>
<table>
<thead><tr><th>Service</th><th>Deploys</th><th>Failed</th><th>Rate</th></tr></thead>
<tbody>
<tr><td>checkout</td><td>38</td><td>11</td><td>29%</td></tr>
<tr><td>billing</td><td>31</td><td>2</td><td>6%</td></tr>
<tr><td>search</td><td>44</td><td>3</td><td>7%</td></tr>
<tr><td>edge</td><td>29</td><td>1</td><td>3%</td></tr>
</tbody>
</table>
</section>
</main>
</body></html>`;

const sheet = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Launch checklist</title>
<style>main { max-width: 920px; margin: 0 auto; padding: 32px 28px 48px; } h1 { margin: 0 0 6px; font-size: 22px; } main > p { margin: 0 0 18px; color: var(--muted); }</style>
</head><body><main>
<h1>Launch checklist</h1>
<p>Everything left before the artifacts release. Edit a cell to update it; the agent reads the same rows.</p>
<table data-rp-sheet="launch-checklist" data-rp-totals>
<thead><tr><th>Task</th><th>Owner</th><th>Status</th><th data-type="number">Hours</th></tr></thead>
<tbody>
<tr><td>Write the changelog</td><td>Ana</td><td>In review</td><td>3</td></tr>
<tr><td>Record the walkthrough video</td><td>Sam</td><td>Not started</td><td>5</td></tr>
<tr><td>Check thumbnails in dark mode</td><td>Lee</td><td>Done</td><td>1.5</td></tr>
<tr><td>Update the docs for folders</td><td>Ana</td><td>In progress</td><td>2</td></tr>
<tr><td>Ship the desktop build</td><td>Kim</td><td>Not started</td><td>4</td></tr>
</tbody>
</table>
</main></body></html>`;

const board = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Sprint retro</title>
<style>main { max-width: 1040px; margin: 0 auto; padding: 32px 28px 48px; } h1 { margin: 0 0 6px; font-size: 22px; } main > p { margin: 0 0 14px; color: var(--muted); }</style>
</head><body><main>
<h1>Sprint retro</h1>
<p>Add a note, drag it where it belongs, and the agent sums it up afterwards.</p>
<div data-rp-board="sprint-retro" aria-label="Sprint retro board">
<div data-rp-frame data-label="Went well" style="left:16px;top:16px;width:264px;height:400px"></div>
<div data-rp-frame data-label="To improve" style="left:296px;top:16px;width:264px;height:400px"></div>
<div data-rp-frame data-label="Try next" style="left:576px;top:16px;width:264px;height:400px"></div>
<div data-rp-note data-id="n1" data-color="green" style="left:40px;top:52px">Importer kept every project and title</div>
<div data-rp-note data-id="n2" data-color="green" style="left:72px;top:176px">Versions saved us twice in review</div>
<div data-rp-note data-id="n3" data-color="pink" style="left:320px;top:52px">Checkout deploys still flaky</div>
<div data-rp-note data-id="n4" data-color="yellow" style="left:360px;top:176px">Too many settings pages</div>
<div data-rp-note data-id="n5" data-color="blue" style="left:600px;top:52px">Pair on the health check fix</div>
</div>
</main></body></html>`;

const longDoc = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>How a deploy reaches production</title></head><body>
<article data-rp-doc>
<h1>How a deploy reaches production</h1>
<p>A merge to main builds once, runs the smoke tests against a canary, and promotes the same build to every region only after the health check passes twice.</p>
<nav data-rp-toc></nav>
<h2>Build</h2>
<p>CI builds one image per merge and tags it with the commit. Nothing later rebuilds it, so what passed the tests is what ships.</p>
<h3>What the build checks</h3>
<p>Unit tests, the type checker and the license scan. A failure stops the pipeline before anything is deployed.</p>
<h2>Canary</h2>
<p>The image goes to one instance per region with 2% of traffic. The smoke tests run against it with a warm cache.</p>
<aside data-rp-callout><p>Checkout's health check fails here most often: its timeout is shorter than its retry budget. PAY-412 tracks the fix.</p></aside>
<h2>Promote or roll back</h2>
<p>Two passing health checks promote the build region by region. One failure rolls the canary back and pages the service's owner.</p>
<h3>Rolling back by hand</h3>
<p>Run the deploy tool's rollback with the previous tag. It takes under a minute and needs no new build.</p>
</article>
</body></html>`;

const pages: Array<[string, string, string, string]> = [
  [
    'lab-artifact-deploys',
    'Deploy failures by service',
    'Last 7 days across 142 deploys.',
    dashboard,
  ],
  ['lab-artifact-layouts', 'Settings panel layouts', 'Four layouts with their tradeoffs.', options],
  ['lab-artifact-turn', 'How a turn runs', 'The window, the daemon and the model.', diagram],
  ['lab-artifact-deck', 'Checkout reliability review', 'Six slides for Monday’s review.', deck],
  ['lab-artifact-sheet', 'Launch checklist', 'What’s left before the release, by owner.', sheet],
  ['lab-artifact-board', 'Sprint retro', 'Notes from the team, in three columns.', board],
  [
    'lab-artifact-doc',
    'How a deploy reaches production',
    'Build, canary, then promote or roll back.',
    longDoc,
  ],
];

const releaseNotes = [
  '# Release notes draft',
  '',
  'This release makes artifacts first-class: they open beside the chat, keep every version, and take comments.',
  '',
  '## What changed',
  '',
  '- Artifacts open in the thread’s pane as soon as the agent writes one.',
  '- The library shows them as a gallery of thumbnails.',
  '- Every saved version is kept and can be restored.',
  '',
  '## Known issues',
  '',
  'Thumbnails of very long pages show only their first screen. Checkout deploys still fail more often than the rest; see the deploy dashboard.',
].join('\n');

/** The artifacts in the lab, owned by `threadIds` in turn, newest first. */
export function labArtifacts(threadIds: string[]): Artifact[] {
  const made: Artifact[] = pages.map(([id, title, summary, html], index) => ({
    id,
    threadId: threadIds[index % threadIds.length]!,
    kind: 'brief',
    title,
    summary,
    html,
    text: `# ${title}\n\n${summary}`,
    revision: index === 0 ? 3 : 1,
    at: `2026-12-1${8 - index}T1${index}:20:00Z`,
    unread: index === 0,
    // Two folders, so the library shows its folder filter and column.
    ...(index === 0 ? { folder: 'Reliability' } : index === 1 ? { folder: 'Launch' } : {}),
  }));
  made.push({
    id: 'lab-artifact-release',
    threadId: threadIds[0]!,
    kind: 'brief',
    title: 'Release notes draft',
    summary: 'What this release changes, for the changelog.',
    text: releaseNotes,
    revision: 2,
    at: '2026-12-14T15:05:00Z',
    // The oldest artifact, pinned, so it leads the list.
    pinned: true,
    folder: 'Launch',
  });
  return made;
}

/**
 * `plans` and `plan` answers for `artifacts`, and `set_brief_states`, which pins
 * and files them in place as a daemon does (`set_brief_state` for one, asked of its owner).
 */
export function artifactReads(artifacts: Artifact[]): Record<string, unknown> {
  const summaries = () =>
    artifacts.map((artifact): PlanSummary => {
      const summary: Partial<Artifact> = { ...artifact };
      delete summary.text;
      delete summary.html;
      return summary as PlanSummary;
    });
  type Update = {
    id: string;
    pinned?: boolean;
    folder?: string;
    unread?: boolean;
    archived?: boolean;
  };
  return {
    plans: () => ({ plans: summaries() }),
    plan: (asked: { id?: string }) =>
      artifacts.find((artifact) => artifact.id === asked.id) ?? null,
    set_brief_states: ({ updates = [] }: { updates?: Update[] }) => {
      const updated = updates.flatMap((update) => {
        const artifact = artifacts.find((each) => each.id === update.id);
        if (!artifact) return [];
        if (update.unread !== undefined) artifact.unread = update.unread;
        if (update.archived !== undefined) artifact.archived = update.archived;
        if (update.pinned !== undefined) artifact.pinned = update.pinned || undefined;
        if (update.folder !== undefined) artifact.folder = update.folder.trim() || undefined;
        return [
          {
            id: artifact.id,
            threadId: artifact.threadId,
            unread: artifact.unread,
            archived: artifact.archived,
            pinned: artifact.pinned === true,
            folder: artifact.folder ?? '',
          },
        ];
      });
      return { updated, unsupported: [], failed: [] };
    },
    // One artifact read or archived, asked of the thread that owns it.
    set_brief_state: (update: Update) => {
      const artifact = artifacts.find((each) => each.id === update.id);
      if (!artifact) throw new Error(`No artifact ${update.id}`);
      if (update.unread !== undefined) artifact.unread = update.unread;
      if (update.archived !== undefined) artifact.archived = update.archived;
      return null;
    },
  };
}

/** `artifact_data` and `write_artifact_data` for one record at a time, kept while the lab runs. */
export function artifactDataReads(): Record<string, unknown> {
  type Record_ = { collection: string; key: string; value: unknown; revision: number; at: string };
  const records = new Map<string, Record_>();
  const where = (input: { id?: string; collection?: string; key?: string }) =>
    `${input.id}\u0000${input.collection}\u0000${input.key}`;
  return {
    artifact_data: (input: { id?: string; collection?: string; key?: string }) => ({
      record: records.get(where(input)) ?? null,
    }),
    write_artifact_data: (input: {
      id?: string;
      collection?: string;
      key?: string;
      value?: unknown;
    }) => {
      const record = {
        collection: input.collection ?? '',
        key: input.key ?? '',
        value: input.value,
        revision: (records.get(where(input))?.revision ?? 0) + 1,
        at: new Date().toISOString(),
      };
      records.set(where(input), record);
      return { record };
    },
  };
}

/** The dashboard's two earlier versions: a Markdown note, then a first page. */
function earlierDashboards(current: Artifact): Artifact[] {
  const firstPage = dashboard
    .replaceAll('Deploy failures by service', 'Deploy failures this week')
    .replace('Last 7 days across 142 deploys. Checkout is the outlier.', 'Checkout fails most.')
    .replace('<b>142</b>', '<b>118</b>')
    .replace('<b>17</b>', '<b>11</b>')
    .replace('<b>12%</b>', '<b>9%</b>')
    .replace(
      /<div class="row"><span>billing<\/span>.*?<\/div><\/div><output>2<\/output><\/div>\n/,
      '',
    )
    .replace(
      /<div class="row"><span>edge<\/span>.*?<\/div><\/div><output>1<\/output><\/div>\n/,
      '',
    );
  return [
    {
      ...current,
      title: 'Deploy failures this week',
      summary: 'Checkout fails most.',
      html: firstPage,
      text: '# Deploy failures this week\n\nCheckout fails most.',
      revision: 2,
      at: '2026-12-18T09:05:00Z',
    },
    {
      ...current,
      title: 'Deploy failures',
      summary: 'First pass from the deploy log.',
      html: undefined,
      text: [
        '# Deploy failures',
        '',
        'Checkout failed 6 of 40 deploys this week. Search and auth failed twice each.',
        '',
        '| Service | Failed |',
        '| --- | --- |',
        '| checkout | 6 |',
        '| search | 2 |',
        '| auth | 2 |',
      ].join('\n'),
      revision: 1,
      at: '2026-12-17T16:40:00Z',
    },
  ];
}

const versionOf = (body: Artifact): ArtifactVersion => ({
  revision: body.revision,
  at: body.at ?? '',
  title: body.title,
  summary: body.summary ?? '',
  html: Boolean(body.html),
  bytes: new TextEncoder().encode(body.html || body.text).length,
});

/**
 * `artifact_versions`, `artifact_version` and `update_note` answers for the
 * threads owning `artifacts`: the dashboard keeps two earlier versions, and a
 * restore saves a new one.
 */
export function artifactVersionReads(artifacts: Artifact[]): Record<string, unknown> {
  const kept = new Map(
    artifacts.map((artifact) => [
      artifact.id,
      artifact.revision > 1 ? [artifact, ...earlierDashboards(artifact)] : [artifact],
    ]),
  );
  return {
    artifact_versions: (asked: { id?: string }) => (kept.get(asked.id ?? '') ?? []).map(versionOf),
    artifact_version: (asked: { id?: string; revision?: number }) =>
      kept.get(asked.id ?? '')?.find((body) => body.revision === asked.revision) ?? {
        __error: `Version ${asked.revision} of this document is not kept`,
      },
    update_note: (asked: { id?: string; name?: string; overview?: string; plan?: string }) => {
      const versions = kept.get(asked.id ?? '');
      const current = versions?.[0];
      if (!versions || !current) return { __error: 'Note not found in this thread' };
      const page = /^\s*<(!doctype|html)/i.test(asked.plan ?? '');
      const saved: Artifact = {
        ...current,
        title: asked.name ?? current.title,
        summary: asked.overview ?? current.summary,
        html: page ? asked.plan : undefined,
        text: page ? `# ${asked.name}\n\n${asked.overview}` : (asked.plan ?? current.text),
        revision: current.revision + 1,
        at: new Date().toISOString(),
      };
      versions.unshift(saved);
      return saved;
    },
  };
}

/** Comments on the release notes and the dashboard, as their threads' hosts keep them. */
function labComments(artifacts: Artifact[]): Map<string, ArtifactComment[]> {
  const owner = (id: string) => artifacts.find((artifact) => artifact.id === id)?.threadId ?? '';
  const release = 'lab-artifact-release';
  const deploys = 'lab-artifact-deploys';
  const comment = (
    artifactId: string,
    id: string,
    fields: Partial<ArtifactComment> & Pick<ArtifactComment, 'text' | 'at'>,
  ): ArtifactComment => ({
    id,
    artifactId,
    threadId: owner(artifactId),
    revision: 2,
    author: 'user',
    ...fields,
  });
  return new Map([
    [
      release,
      [
        comment(release, 'lab-comment-gallery', {
          text: 'Say how many thumbnails it shows at once.',
          at: '2026-12-15T09:12:00Z',
          anchor: {
            exact: 'The library shows them as a gallery of thumbnails.',
            prefix: 'opens in the thread’s pane as soon as the agent writes one.',
            suffix: 'Every saved version',
          },
          resolved: false,
          sentAt: '2026-12-15T09:20:00Z',
        }),
        comment(release, 'lab-comment-gallery-reply', {
          author: 'agent',
          text: 'It keeps 24 live at a time; I’ll add that line.',
          at: '2026-12-15T09:24:00Z',
          replyTo: 'lab-comment-gallery',
        }),
        comment(release, 'lab-comment-checkout', {
          text: 'Link the dashboard here instead of naming it.',
          at: '2026-12-15T09:31:00Z',
          anchor: { exact: 'see the deploy dashboard', prefix: 'than the rest; ', suffix: '.' },
          resolved: false,
        }),
        comment(release, 'lab-comment-tone', {
          text: 'Lead with what users can do now, not what changed.',
          at: '2026-12-15T09:33:00Z',
          resolved: false,
        }),
        comment(release, 'lab-comment-title', {
          text: 'Drop “draft” from the title before it ships.',
          at: '2026-12-14T16:00:00Z',
          resolved: true,
          resolvedBy: 'agent',
          resolvedAt: '2026-12-14T16:30:00Z',
        }),
      ],
    ],
    [
      deploys,
      [
        comment(deploys, 'lab-comment-outlier', {
          text: 'Is checkout failing on the same step each time?',
          at: '2026-12-18T11:02:00Z',
          anchor: { exact: 'Checkout is the outlier.' },
          resolved: false,
          revision: 3,
        }),
      ],
    ],
  ]);
}

/** `ask_artifact_model` and `artifact_tool` for the threads owning artifacts: the dashboard's question, answered, and its Linear read. */
export const artifactModelAnswers = {
  artifact_tool: (asked: { tool?: string }) =>
    asked.tool === 'connectors'
      ? {
          connectors: [
            {
              connector: 'linear',
              name: 'Linear',
              state: 'connected',
              tools: ['list_issues', 'get_issue'],
            },
          ],
        }
      : JSON.stringify([
          { id: 'PAY-412', title: 'Payment health check times out after retry change' },
          { id: 'PAY-398', title: 'Checkout deploy smoke test flakes on cold cache' },
          { id: 'WEB-1207', title: 'Cart total mismatch after currency switch' },
        ]),
  ask_artifact_model: () => ({
    text: 'Start with checkout’s payment health check: 7 of its 9 failures timed out there after Tuesday’s retry change.',
    model: 'anthropic/claude-sonnet-4-6',
    truncated: false,
  }),
};

/** `artifact_comments` and the comment operations for the threads owning `artifacts`. */
export function artifactCommentReads(artifacts: Artifact[]): Record<string, unknown> {
  const kept = labComments(artifacts);
  const list = (id = '') => {
    if (!kept.has(id)) kept.set(id, []);
    return kept.get(id)!;
  };
  const find = (id = '', comment = '') => list(id).find((each) => each.id === comment);
  return {
    artifact_comments: (asked: { id?: string }) => [...list(asked.id)],
    comment_artifact: (asked: {
      id?: string;
      text?: string;
      anchor?: ArtifactComment['anchor'];
      reply_to?: string;
    }) => {
      const comments = list(asked.id);
      const root = asked.reply_to ? find(asked.id, asked.reply_to) : undefined;
      const saved: ArtifactComment = {
        id: `lab-comment-${comments.length + 1}-${Date.now()}`,
        artifactId: asked.id ?? '',
        threadId: artifacts.find((artifact) => artifact.id === asked.id)?.threadId ?? '',
        revision: artifacts.find((artifact) => artifact.id === asked.id)?.revision ?? 1,
        author: 'user',
        text: (asked.text ?? '').trim(),
        at: new Date().toISOString(),
        ...(asked.anchor ? { anchor: asked.anchor } : {}),
        ...(root ? { replyTo: root.replyTo ?? root.id } : { resolved: false }),
      };
      comments.push(saved);
      return saved;
    },
    resolve_artifact_comment: (asked: { id?: string; comment?: string; resolved?: boolean }) => {
      const comment = find(asked.id, asked.comment);
      if (!comment) return { __error: 'That comment is not on this document' };
      comment.resolved = asked.resolved ?? true;
      if (comment.resolved) {
        comment.resolvedAt = new Date().toISOString();
        comment.resolvedBy = 'user';
      } else {
        delete comment.resolvedAt;
        delete comment.resolvedBy;
      }
      return { ...comment };
    },
    delete_artifact_comment: (asked: { id?: string; comment?: string }) => {
      const comments = list(asked.id);
      const before = comments.length;
      const left = comments.filter(
        (each) => each.id !== asked.comment && each.replyTo !== asked.comment,
      );
      kept.set(asked.id ?? '', left);
      return { deleted: before - left.length };
    },
    sent_artifact_comments: (asked: { id?: string; comments?: string[] }) => {
      const at = new Date().toISOString();
      return (asked.comments ?? []).flatMap((id) => {
        const comment = find(asked.id, id);
        if (!comment) return [];
        comment.sentAt ??= at;
        return [{ ...comment }];
      });
    },
  };
}
