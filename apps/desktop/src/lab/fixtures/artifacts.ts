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

const pages: Array<[string, string, string, string]> = [
  [
    'lab-artifact-deploys',
    'Deploy failures by service',
    'Last 7 days across 142 deploys.',
    dashboard,
  ],
  ['lab-artifact-layouts', 'Settings panel layouts', 'Four layouts with their tradeoffs.', options],
  ['lab-artifact-turn', 'How a turn runs', 'The window, the daemon and the model.', diagram],
];

/** The artifacts in the lab, owned by `threadIds` in turn, newest first. */
export function labArtifacts(threadIds: string[]): Artifact[] {
  return pages.map(([id, title, summary, html], index) => ({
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
  }));
}

/** `plans` and `plan` answers for `artifacts`. */
export function artifactReads(artifacts: Artifact[]): Record<string, unknown> {
  const summaries = artifacts.map((artifact): PlanSummary => {
    const summary: Partial<Artifact> = { ...artifact };
    delete summary.text;
    delete summary.html;
    return summary as PlanSummary;
  });
  return {
    plans: { plans: summaries },
    plan: (asked: { id?: string }) =>
      artifacts.find((artifact) => artifact.id === asked.id) ?? null,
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
