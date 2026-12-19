/**
 * Starters for artifacts that are slides, a sheet, a whiteboard or a long
 * document (the `artifact-templates` skill). The agent writes plain HTML with
 * a marker (`data-rp-deck`, `data-rp-sheet`, `data-rp-board`, `data-rp-doc`);
 * River Pilot styles it, so it reads well with no script at all (thumbnails,
 * printing, a downloaded file), and in the reader adds the interaction:
 *
 * - A deck shows one slide at a time, fitted to the pane, with the keyboard,
 *   a slide counter, speaker notes and an overview of every slide.
 * - A sheet's cells edit in place like a spreadsheet's: arrows, Enter, Tab,
 *   Escape, sorting by a column, totals, rows added and deleted, CSV out.
 * - A whiteboard's sticky notes drag, edit, recolour and come and go.
 * - A document gets a table of contents where it asks for one.
 *
 * What people change in a sheet or a board is kept in the artifact's shared
 * data (`sheets` and `boards` collections, keyed by the marker's name), where
 * the agent reads and edits it with `read_data` and `write_data`; the HTML
 * holds only the starting values. A page with no host to keep it (a shared
 * link, an older host) keeps it in the page's own storage instead.
 */

/** Whether `doc` uses a starter, so it needs `TEMPLATE_STYLES`. */
export function usesTemplates(doc: Document): boolean {
  return Boolean(doc.querySelector(TEMPLATE_MARKERS));
}

/** Whether `doc` has a starter that needs `TEMPLATE_RUNTIME` to work. */
export function needsTemplateRuntime(doc: Document): boolean {
  return Boolean(
    doc.querySelector('[data-rp-deck], [data-rp-sheet], [data-rp-board], [data-rp-toc]'),
  );
}

const TEMPLATE_MARKERS =
  '[data-rp-deck], [data-rp-sheet], [data-rp-board], [data-rp-doc], [data-rp-toc]';

/** How the starters look, with and without the runtime. */
export const TEMPLATE_STYLES = `
/* Slides: 16:9 pages whose type scales with the slide, stacked when nothing runs. */
/* The deck is the size container when nothing runs (each slide is as wide as
   it), and each slide's frame is one in the reader: a slide's own padding and
   type measure against the slide, never the window. */
[data-rp-deck] {
  counter-reset: rp-slide;
  container-type: inline-size;
  display: grid;
  gap: 28px;
  max-width: 1080px;
  margin: 0 auto;
  padding: 28px;
}
[data-rp-slide] {
  counter-increment: rp-slide;
  position: relative;
  aspect-ratio: 16 / 9;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 2.4cqw;
  padding: 6.5cqw 7.5cqw;
  background: var(--sheet);
  color: var(--ink);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.04), 0 10px 28px -12px rgb(0 0 0 / 0.18);
  font-size: 2.35cqw;
  line-height: 1.42;
}
[data-rp-slide]::after {
  content: counter(rp-slide);
  position: absolute;
  right: 3.2cqw;
  bottom: 2.6cqw;
  color: var(--muted);
  font-size: max(1.35cqw, 10px);
  font-variant-numeric: tabular-nums;
}
[data-rp-slide] h1 {
  margin: 0;
  font-size: 5.8cqw;
  line-height: 1.06;
  letter-spacing: -0.025em;
  font-weight: 700;
  text-wrap: balance;
}
[data-rp-slide] h2 {
  margin: 0;
  font-size: 3.9cqw;
  line-height: 1.1;
  letter-spacing: -0.018em;
  font-weight: 680;
  text-wrap: balance;
}
[data-rp-slide] h3 { margin: 0; font-size: 2.6cqw; line-height: 1.2; font-weight: 640; }
/* A column inside a slide (one side of a split) spaces its parts like the slide does. */
[data-rp-slide] > :is(div, header, hgroup) { display: grid; gap: 1.8cqw; align-content: center; min-width: 0; }
[data-rp-slide] p { margin: 0; max-width: 62ch; text-wrap: pretty; }
[data-rp-slide] ul,
[data-rp-slide] ol { display: grid; gap: 1.2cqw; margin: 0; padding-left: 1.15em; }
[data-rp-slide] li::marker { color: var(--accent); }
[data-rp-slide] small,
[data-rp-slide] .muted { color: var(--muted); }
[data-rp-slide] h1 + p,
[data-rp-slide] h2 + p { color: var(--ink-2); font-size: 1.15em; }
[data-rp-slide] figure { margin: 0; min-height: 0; }
[data-rp-slide] figcaption { margin-top: 1cqw; color: var(--muted); font-size: 0.8em; }
[data-rp-slide] svg,
[data-rp-slide] img { display: block; max-width: 100%; max-height: 100%; }
[data-rp-slide] table { width: 100%; font-size: 0.85em; font-variant-numeric: tabular-nums; }
[data-rp-slide] th,
[data-rp-slide] td { padding: 0.7cqw 1.2cqw; border-bottom: 1px solid var(--border); text-align: left; }
[data-rp-slide] th { color: var(--ink-2); font-weight: 600; }
[data-rp-slide] strong { font-weight: 650; }
[data-rp-slide][data-layout="title"] { justify-content: flex-end; padding-bottom: 9cqw; }
[data-rp-slide][data-layout="title"] h1 { font-size: 7cqw; max-width: 16ch; }
[data-rp-slide][data-layout="section"] h2 { font-size: 5.4cqw; max-width: 18ch; }
[data-rp-slide][data-layout="split"] {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  align-items: center;
  align-content: center;
  column-gap: 5cqw;
}
[data-rp-slide][data-layout="big-number"] strong:first-child,
[data-rp-slide] [data-rp-big] {
  display: block;
  font-size: 12cqw;
  line-height: 0.95;
  letter-spacing: -0.04em;
  font-weight: 720;
  font-variant-numeric: tabular-nums;
  color: var(--accent);
}
[data-rp-notes] { display: none; }

/* Slides in the reader: one at a time, fitted to the pane, with a bar of controls. */
html[data-rp-presenting],
html[data-rp-presenting] body { overflow: hidden; }
[data-rp-deck][data-rp-live] { container-type: normal; }
.rp-slide-frame { container-type: inline-size; min-width: 0; }
.rp-slide-frame > [data-rp-slide] { width: 100%; }
[data-rp-deck][data-rp-live] [data-rp-slide]::after { content: attr(data-rp-number); }
[data-rp-deck][data-rp-live][data-view="slide"] {
  position: fixed;
  inset: 0 0 64px;
  z-index: 10;
  display: grid;
  place-items: center;
  max-width: none;
  margin: 0;
  padding: 20px 24px 8px;
  background: var(--bg);
}
[data-rp-deck][data-rp-live][data-view="slide"][data-notes] { bottom: calc(64px + min(28vh, 200px)); }
[data-rp-deck][data-rp-live][data-view="slide"] > .rp-slide-frame {
  width: min(100%, calc((100vh - 92px) * 16 / 9));
}
[data-rp-deck][data-rp-live][data-view="slide"][data-notes] > .rp-slide-frame {
  width: min(100%, calc((100vh - 92px - min(28vh, 200px)) * 16 / 9));
}
[data-rp-deck][data-rp-live][data-view="slide"] > .rp-slide-frame:not([data-rp-current]) { display: none; }
/* The bar counts the slides while one shows at a time. */
[data-rp-deck][data-rp-live][data-view="slide"] [data-rp-slide]::after { content: none; }
[data-rp-deck][data-rp-live][data-view="all"] {
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 20px;
  padding-bottom: 88px;
}
[data-rp-deck][data-rp-live][data-view="all"] [data-rp-slide] {
  cursor: pointer;
  transition: border-color 140ms, box-shadow 140ms;
}
[data-rp-deck][data-rp-live][data-view="all"] [data-rp-slide]:hover { border-color: var(--border-strong); }
[data-rp-deck][data-rp-live][data-view="all"] [data-rp-slide][data-rp-current] {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent), 0 10px 28px -12px rgb(0 0 0 / 0.18);
}
/* The current slide's ring already shows where the keys act. */
[data-rp-deck][data-rp-live] [data-rp-slide]:focus-visible:not([data-rp-current]) { outline: 2px solid var(--accent); outline-offset: 3px; }
[data-rp-deck][data-rp-live] [data-rp-slide][data-rp-current]:focus-visible { outline: none; }
.rp-deck-notes {
  position: fixed;
  left: 24px;
  right: 24px;
  bottom: 64px;
  z-index: 11;
  height: min(28vh, 200px);
  overflow: auto;
  padding: 12px 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  color: var(--ink-2);
  font-size: 13.5px;
  line-height: 1.55;
}
.rp-deck-notes:empty::before { content: "No notes for this slide."; color: var(--muted); }

/* The controls every starter shares. */
.rp-template-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12.5px;
  color: var(--ink-2);
}
.rp-deck-bar {
  position: fixed;
  left: 50%;
  bottom: 12px;
  z-index: 12;
  translate: -50% 0;
  padding: 4px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: 0 6px 20px -8px rgb(0 0 0 / 0.22);
}
.rp-template-bar button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  min-width: 30px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font: inherit;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms, color 120ms;
}
.rp-template-bar button.rp-icon { padding: 0; width: 30px; }
.rp-template-bar [hidden],
.rp-deck-notes[hidden] { display: none !important; }
.rp-template-bar button:hover:not(:disabled) { background: var(--hover); color: var(--ink); }
.rp-template-bar button:disabled { opacity: 0.4; cursor: default; }
.rp-template-bar button[aria-pressed="true"] { background: var(--surface-subtle); border-color: var(--border); color: var(--ink); }
.rp-template-bar button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.rp-template-bar svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
.rp-template-bar .rp-divider { width: 1px; height: 18px; margin: 0 4px; background: var(--border); }
.rp-deck-count { min-width: 64px; text-align: center; font-variant-numeric: tabular-nums; color: var(--ink); }
.rp-template-status { margin-left: auto; padding: 0 4px; color: var(--muted); font-size: 12px; white-space: nowrap; }
.rp-template-status[data-state="error"] { color: var(--error); }

/* Sheets: a plain table that edits like a spreadsheet in the reader. */
.rp-sheet { margin: 16px 0; }
.rp-sheet > .rp-template-bar { margin-bottom: 8px; }
.rp-sheet-scroll { overflow: auto; max-width: 100%; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); }
table[data-rp-sheet] {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  background: var(--surface);
  color: var(--ink);
  font-size: 13px;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
}
:not(.rp-sheet-scroll) > table[data-rp-sheet] { border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
table[data-rp-sheet] caption { padding: 0 0 8px; text-align: left; color: var(--ink-2); font-weight: 600; }
table[data-rp-sheet] th,
table[data-rp-sheet] td {
  height: 32px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
  border-right: 1px solid color-mix(in srgb, var(--border) 65%, transparent);
  text-align: left;
  vertical-align: middle;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
table[data-rp-sheet] th:last-child,
table[data-rp-sheet] td:last-child { border-right: 0; }
table[data-rp-sheet] tbody tr:last-child td { border-bottom: 0; }
table[data-rp-sheet] thead th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--surface-subtle);
  color: var(--ink-2);
  font-weight: 600;
  white-space: nowrap;
}
table[data-rp-sheet] th[data-type="number"],
table[data-rp-sheet] td[data-type="number"],
table[data-rp-sheet] td.rp-number { text-align: right; }
table[data-rp-sheet] tfoot td {
  border-top: 1px solid var(--border-strong);
  border-bottom: 0;
  background: var(--surface-subtle);
  font-weight: 650;
}
table[data-rp-sheet][data-rp-live] td[tabindex] { cursor: cell; }
table[data-rp-sheet][data-rp-live] td[tabindex]:focus { outline: 2px solid var(--accent); outline-offset: -2px; }
table[data-rp-sheet][data-rp-live] td[data-editing] {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
  background: var(--sheet);
  cursor: text;
  box-shadow: inset 0 0 0 4px color-mix(in srgb, var(--accent) 12%, transparent);
}
table[data-rp-sheet][data-rp-live] tbody tr:hover td { background: color-mix(in srgb, var(--ink) 2.5%, transparent); }
.rp-sheet-sort {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: inherit;
  cursor: pointer;
}
th[data-type="number"] .rp-sheet-sort { justify-content: flex-end; }
.rp-sheet-sort svg { flex: none; width: 10px; height: 10px; fill: none; stroke: currentColor; stroke-width: 1.6; opacity: 0; }
th[aria-sort] .rp-sheet-sort svg { opacity: 1; }
th[aria-sort="ascending"] .rp-sheet-sort svg { rotate: 180deg; }
.rp-sheet-sort:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 3px; }
table[data-rp-sheet] .rp-sheet-actions { width: 34px; padding: 0 4px; text-align: center; }
.rp-sheet-delete {
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  opacity: 0;
  transition: opacity 120ms, background-color 120ms;
}
tr:hover .rp-sheet-delete,
tr:focus-within .rp-sheet-delete,
.rp-sheet-delete:focus-visible { opacity: 1; }
.rp-sheet-delete:hover { background: var(--hover); color: var(--error); }
.rp-sheet-delete:focus-visible { outline: 2px solid var(--accent); }
.rp-sheet-delete svg { width: 12px; height: 12px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; }

/* Whiteboards: sticky notes on a dotted board. */
.rp-board { margin: 16px 0; }
.rp-board > .rp-template-bar { margin-bottom: 8px; }
[data-rp-board] {
  position: relative;
  min-height: 480px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 12px;
  background-color: var(--surface-subtle);
  background-image: radial-gradient(color-mix(in srgb, var(--ink) 16%, transparent) 1px, transparent 1.4px);
  background-size: 22px 22px;
}
[data-rp-note],
.rp-board-swatch { --rp-note: #fbe7a1; }
[data-rp-note] {
  position: absolute;
  width: 176px;
  min-height: 104px;
  padding: 12px 14px;
  border-radius: 4px;
  background: var(--rp-note);
  color: #23211b;
  box-shadow: 0 1px 1px rgb(0 0 0 / 0.08), 0 8px 18px -10px rgb(0 0 0 / 0.35);
  font-size: 13.5px;
  line-height: 1.4;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
[data-color="green"]:is([data-rp-note], .rp-board-swatch) { --rp-note: #cdebcf; }
[data-color="blue"]:is([data-rp-note], .rp-board-swatch) { --rp-note: #cfe2fa; }
[data-color="pink"]:is([data-rp-note], .rp-board-swatch) { --rp-note: #f8d3e2; }
[data-color="gray"]:is([data-rp-note], .rp-board-swatch) { --rp-note: #e7e3da; }
:root[data-theme="dark"] :is([data-rp-note], .rp-board-swatch) { --rp-note: #e9d47f; }
:root[data-theme="dark"] [data-color="green"]:is([data-rp-note], .rp-board-swatch) { --rp-note: #b3d8b6; }
:root[data-theme="dark"] [data-color="blue"]:is([data-rp-note], .rp-board-swatch) { --rp-note: #b4cbe9; }
:root[data-theme="dark"] [data-color="pink"]:is([data-rp-note], .rp-board-swatch) { --rp-note: #e6b8cb; }
:root[data-theme="dark"] [data-color="gray"]:is([data-rp-note], .rp-board-swatch) { --rp-note: #cfcac0; }
[data-rp-frame] {
  position: absolute;
  border: 1.5px dashed var(--border-strong);
  border-radius: 14px;
}
[data-rp-frame]::before {
  content: attr(data-label);
  position: absolute;
  top: 8px;
  left: 12px;
  color: var(--muted);
  font-size: 12px;
  font-weight: 600;
}
[data-rp-board][data-rp-live] [data-rp-note] { cursor: grab; touch-action: none; user-select: none; -webkit-user-select: none; }
[data-rp-board][data-rp-live] [data-rp-note][data-dragging] {
  cursor: grabbing;
  z-index: 2;
  box-shadow: 0 2px 2px rgb(0 0 0 / 0.08), 0 18px 34px -14px rgb(0 0 0 / 0.45);
}
[data-rp-board][data-rp-live] [data-rp-note]:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
[data-rp-board][data-rp-live] [data-rp-note][data-editing] {
  cursor: text;
  user-select: text;
  -webkit-user-select: text;
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.rp-template-bar button.rp-board-swatch {
  width: 20px;
  min-width: 20px;
  height: 20px;
  margin: 0 2px;
  padding: 0;
  border: 1px solid color-mix(in srgb, #000 18%, transparent);
  border-radius: 50%;
  background: var(--rp-note);
}
.rp-template-bar button.rp-board-swatch:hover:not(:disabled) { background: var(--rp-note); }
.rp-board-swatch[aria-pressed="true"] { box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--accent); }
.rp-board-hint { min-width: 0; overflow: hidden; padding: 0 6px; color: var(--muted); font-size: 12px; white-space: nowrap; text-overflow: ellipsis; }

/* Documents: a readable column with a clear type scale. */
[data-rp-doc] {
  max-width: 70ch;
  margin: 0 auto;
  padding: 48px 28px 96px;
  color: var(--ink);
  font-size: 15.5px;
  line-height: 1.65;
}
[data-rp-doc] h1 { margin: 0 0 0.35em; font-size: 2.2em; line-height: 1.12; letter-spacing: -0.025em; text-wrap: balance; }
[data-rp-doc] h1 + p { margin-bottom: 1.6em; color: var(--ink-2); font-size: 1.16em; line-height: 1.55; }
[data-rp-doc] h2 { margin: 2.3em 0 0.55em; font-size: 1.4em; line-height: 1.25; letter-spacing: -0.012em; text-wrap: balance; }
[data-rp-doc] h3 { margin: 1.8em 0 0.45em; font-size: 1.1em; line-height: 1.3; }
[data-rp-doc] p,
[data-rp-doc] ul,
[data-rp-doc] ol { margin: 0 0 1em; text-wrap: pretty; }
[data-rp-doc] li + li { margin-top: 0.3em; }
[data-rp-doc] code { padding: 0.1em 0.35em; border-radius: 4px; background: var(--surface-subtle); font-size: 0.9em; }
[data-rp-doc] pre { padding: 12px 14px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); font-size: 13px; overflow: auto; }
[data-rp-doc] pre code { padding: 0; background: none; }
[data-rp-doc] blockquote { margin: 1.4em 0; padding: 0 1.4em; color: var(--ink-2); font-style: italic; }
[data-rp-doc] figure { margin: 1.8em 0; }
[data-rp-doc] figcaption { margin-top: 0.6em; color: var(--muted); font-size: 0.85em; }
[data-rp-doc] table { width: 100%; margin: 1.4em 0; font-size: 0.92em; font-variant-numeric: tabular-nums; }
[data-rp-doc] th,
[data-rp-doc] td { padding: 7px 10px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
[data-rp-doc] th { border-bottom-color: var(--border-strong); color: var(--ink-2); font-weight: 600; }
[data-rp-doc] hr { margin: 2.4em 0; border: 0; border-top: 1px solid var(--border); }
[data-rp-doc] aside[data-rp-callout] {
  margin: 1.6em 0;
  padding: 12px 16px;
  border: 1px solid color-mix(in srgb, var(--accent) 35%, var(--border));
  border-radius: 10px;
  background: color-mix(in srgb, var(--accent) 7%, var(--surface));
}
[data-rp-doc] aside[data-rp-callout] > :last-child { margin-bottom: 0; }
[data-rp-toc]:empty { display: none; }
[data-rp-toc] { margin: 0 0 2.2em; padding: 14px 18px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); font-size: 0.9em; }
[data-rp-toc] > strong { display: block; margin-bottom: 6px; color: var(--muted); font-size: 0.85em; font-weight: 600; }
[data-rp-toc] ol { margin: 0; padding: 0; list-style: none; display: grid; gap: 3px; }
[data-rp-toc] ol ol { padding-left: 14px; margin-top: 3px; }
[data-rp-toc] a { color: var(--ink-2); text-decoration: none; }
[data-rp-toc] a:hover { color: var(--accent); text-decoration: underline; text-underline-offset: 3px; }

@media (prefers-reduced-motion: reduce) {
  .rp-template-bar button,
  .rp-sheet-delete,
  [data-rp-deck][data-rp-live] [data-rp-slide] { transition: none; }
}
@media print {
  html[data-rp-presenting],
  html[data-rp-presenting] body { overflow: visible; }
  .rp-template-bar,
  .rp-deck-notes,
  .rp-sheet-actions { display: none !important; }
  [data-rp-deck],
  [data-rp-deck][data-rp-live][data-view] { position: static; display: block; max-width: none; padding: 0; background: none; }
  [data-rp-deck][data-rp-live][data-view] > .rp-slide-frame { display: block !important; width: 100% !important; }
  [data-rp-deck] [data-rp-slide] {
    display: flex !important;
    width: 100% !important;
    margin: 0;
    break-after: page;
    border: 0;
    border-radius: 0;
    box-shadow: none;
  }
  .rp-sheet-scroll { overflow: visible; border: 0; }
  [data-rp-board] { overflow: visible; break-inside: avoid; }
}
`.trim();

/**
 * The starters' interaction, run in the page before the author's scripts.
 * It talks to River Pilot only through the page bridge (`tools/call` for
 * `read_data` and `write_data`), with request ids of its own.
 */
export const TEMPLATE_RUNTIME = String.raw`(() => {
  if (window.RiverPilotTemplates) return;
  window.RiverPilotTemplates = { version: 1 };
  const reduceMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const icon = (d) => {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
    return svg;
  };
  const button = (label, options) => {
    const el = document.createElement('button');
    el.type = 'button';
    if (options && options.icon) {
      el.className = 'rp-icon';
      el.setAttribute('aria-label', label);
      el.title = options.title || label;
      el.append(icon(options.icon));
    } else {
      el.textContent = label;
    }
    if (options && options.pressed !== undefined) el.setAttribute('aria-pressed', String(options.pressed));
    return el;
  };
  const editable = (target) =>
    target instanceof Element &&
    Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])'));
  const nameOf = (el, kind, index) => {
    const raw = (el.getAttribute('data-rp-' + kind) || '').trim();
    const clean = raw.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64);
    return clean || kind + '-' + (index + 1);
  };
  const readLocal = (key) => {
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : undefined;
    } catch (error) {
      return undefined;
    }
  };
  const writeLocal = (key, value) => {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (error) {
      return false;
    }
  };

  // The page bridge, in the MCP Apps dialect River Pilot speaks.
  const host = window.parent && window.parent !== window ? window.parent : null;
  const pending = new Map();
  let sequence = 0;
  window.addEventListener('message', (event) => {
    if (!host || event.source !== host) return;
    const data = event.data;
    if (!data || data.jsonrpc !== '2.0' || typeof data.id !== 'string' || !pending.has(data.id)) return;
    const waiting = pending.get(data.id);
    pending.delete(data.id);
    clearTimeout(waiting.timer);
    if (data.error) waiting.reject(new Error(data.error.message || 'The host refused'));
    else waiting.resolve(data.result);
  });
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      if (!host) {
        reject(new Error('No host to keep it'));
        return;
      }
      sequence += 1;
      const id = 'rp-template-' + sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('The host did not answer'));
      }, 5000);
      pending.set(id, { resolve, reject, timer });
      host.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
    });
  const tool = (name, args) =>
    call('tools/call', { name, arguments: args }).then((result) => {
      if (!result || result.isError) {
        const text = result && result.content && result.content[0] && result.content[0].text;
        throw new Error(text || 'The host refused');
      }
      return result.structuredContent || {};
    });

  // Keeps what people change: in the artifact's shared data, where the agent
  // reads it, or in this page's own storage when no host keeps it.
  // A record's value is at most 64 KiB of JSON, as the host keeps it.
  const MAX_SAVED = 64 * 1024;
  const keeper = (collection, key, status) => {
    const localKey = 'rp-' + collection + ':' + key;
    let shared = false;
    let timer = 0;
    let latest;
    let saving = false;
    let again = false;
    const flush = async () => {
      timer = 0;
      if (saving) {
        again = true;
        return;
      }
      saving = true;
      const value = latest;
      try {
        if (new TextEncoder().encode(JSON.stringify(value)).length > MAX_SAVED) throw new Error('too big to keep; remove some');
        if (shared) {
          await tool('write_data', { collection, key, value });
          status('saved', 'Saved');
        } else if (writeLocal(localKey, value)) {
          status('saved', 'Saved on this computer');
        } else {
          throw new Error('this page cannot keep it');
        }
      } catch (error) {
        status('error', 'Not saved: ' + error.message);
      }
      saving = false;
      if (again) {
        again = false;
        void flush();
      }
    };
    return {
      async load() {
        try {
          const answer = await tool('read_data', { collection, key });
          shared = true;
          return answer.record ? answer.record.value : undefined;
        } catch (error) {
          shared = false;
          return readLocal(localKey);
        }
      },
      save(value) {
        latest = value;
        status('saving', 'Saving…');
        clearTimeout(timer);
        timer = setTimeout(flush, 400);
      },
    };
  };
  const statusLine = () => {
    const el = document.createElement('span');
    el.className = 'rp-template-status';
    el.setAttribute('role', 'status');
    return {
      el,
      set(state, text) {
        el.setAttribute('data-state', state);
        el.textContent = text;
      },
    };
  };
  const placeCaret = (el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const selection = window.getSelection();
    if (!selection) return;
    selection.removeAllRanges();
    selection.addRange(range);
  };
  const startEditing = (el) => {
    el.setAttribute('contenteditable', 'plaintext-only');
    if (el.contentEditable !== 'plaintext-only') el.setAttribute('contenteditable', 'true');
    el.setAttribute('data-editing', '');
    el.focus();
    placeCaret(el);
  };
  const stopEditing = (el) => {
    el.removeAttribute('contenteditable');
    el.removeAttribute('data-editing');
  };

  // Slides: one at a time, the keyboard, notes and an overview.
  const decks = [];
  const deck = (root, index) => {
    const slides = Array.from(root.children).filter((el) => el.hasAttribute('data-rp-slide'));
    if (!slides.length) return;
    const stateKey = 'rp-deck:' + nameOf(root, 'deck', index);
    const saved = readLocal(stateKey) || {};
    let current = Math.min(Math.max(Number(saved.slide) || 0, 0), slides.length - 1);
    let view = saved.view === 'all' ? 'all' : 'slide';
    const hasNotes = slides.some((slide) => slide.querySelector('[data-rp-notes]'));
    let notes = hasNotes && saved.notes === true;
    root.setAttribute('data-rp-live', '');
    root.setAttribute('aria-roledescription', 'slide deck');
    const frames = slides.map((slide, at) => {
      const frame = document.createElement('div');
      frame.className = 'rp-slide-frame';
      slide.before(frame);
      frame.append(slide);
      slide.setAttribute('data-rp-number', String(at + 1));
      return frame;
    });
    slides.forEach((slide, at) => {
      slide.setAttribute('aria-roledescription', 'slide');
      slide.setAttribute('aria-label', 'Slide ' + (at + 1) + ' of ' + slides.length);
      slide.addEventListener('click', () => {
        if (view !== 'all') return;
        view = 'slide';
        go(at, 0);
      });
    });
    const bar = document.createElement('nav');
    bar.className = 'rp-template-bar rp-deck-bar';
    bar.setAttribute('aria-label', 'Slides');
    const previous = button('Previous slide', { icon: 'M10 3.5 5.5 8l4.5 4.5', title: 'Previous slide (←)' });
    const count = document.createElement('output');
    count.className = 'rp-deck-count';
    count.setAttribute('aria-live', 'polite');
    const next = button('Next slide', { icon: 'M6 3.5 10.5 8 6 12.5', title: 'Next slide (→)' });
    const divider = document.createElement('span');
    divider.className = 'rp-divider';
    const notesButton = button('Notes', { pressed: notes });
    notesButton.title = 'Speaker notes (N)';
    const overview = button('All slides', { pressed: view === 'all' });
    overview.title = 'All slides (Esc)';
    bar.append(previous, count, next, divider);
    if (hasNotes) bar.append(notesButton);
    bar.append(overview);
    const notesPanel = document.createElement('div');
    notesPanel.className = 'rp-deck-notes';
    notesPanel.setAttribute('aria-label', 'Speaker notes');
    document.body.append(bar, notesPanel);
    const render = (direction) => {
      root.setAttribute('data-view', view);
      root.toggleAttribute('data-notes', notes && view === 'slide');
      document.documentElement.toggleAttribute('data-rp-presenting', view === 'slide');
      slides.forEach((slide, at) => {
        slide.toggleAttribute('data-rp-current', at === current);
        frames[at].toggleAttribute('data-rp-current', at === current);
        slide.tabIndex = view === 'all' ? 0 : -1;
      });
      count.textContent = current + 1 + ' / ' + slides.length;
      count.setAttribute('aria-label', 'Slide ' + (current + 1) + ' of ' + slides.length);
      previous.disabled = current === 0;
      next.disabled = current === slides.length - 1;
      previous.hidden = next.hidden = count.hidden = divider.hidden = view === 'all';
      notesButton.setAttribute('aria-pressed', String(notes));
      notesButton.hidden = view === 'all';
      overview.setAttribute('aria-pressed', String(view === 'all'));
      notesPanel.hidden = !(notes && view === 'slide');
      const source = slides[current].querySelector('[data-rp-notes]');
      notesPanel.replaceChildren(...(source ? Array.from(source.childNodes, (node) => node.cloneNode(true)) : []));
      if (direction && view === 'slide' && !reduceMotion() && slides[current].animate) {
        slides[current].animate(
          [
            { opacity: 0, transform: 'translateX(' + direction * 18 + 'px)' },
            { opacity: 1, transform: 'none' },
          ],
          { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        );
      }
      writeLocal(stateKey, { slide: current, view, notes });
    };
    const go = (to, direction) => {
      const target = Math.min(Math.max(to, 0), slides.length - 1);
      const moved = target !== current;
      current = target;
      render(moved ? direction : 0);
      if (view === 'all') slides[current].focus({ preventScroll: false });
    };
    previous.addEventListener('click', () => go(current - 1, -1));
    next.addEventListener('click', () => go(current + 1, 1));
    notesButton.addEventListener('click', () => {
      notes = !notes;
      render(0);
    });
    overview.addEventListener('click', () => {
      view = view === 'all' ? 'slide' : 'all';
      render(0);
      if (view === 'all') slides[current].scrollIntoView({ block: 'center' });
    });
    decks.push({
      key(event) {
        if (view === 'all') {
          const at = slides.indexOf(document.activeElement);
          if (at >= 0 && (event.key === 'Enter' || event.key === ' ')) {
            view = 'slide';
            go(at, 0);
            return true;
          }
          if (event.key === 'Escape') {
            view = 'slide';
            render(0);
            return true;
          }
          return false;
        }
        const forward = ['ArrowRight', 'ArrowDown', 'PageDown', 'l', 'j'];
        const back = ['ArrowLeft', 'ArrowUp', 'PageUp', 'h', 'k'];
        if (forward.includes(event.key) || (event.key === ' ' && !event.shiftKey)) go(current + 1, 1);
        else if (back.includes(event.key) || (event.key === ' ' && event.shiftKey)) go(current - 1, -1);
        else if (event.key === 'Home') go(0, -1);
        else if (event.key === 'End') go(slides.length - 1, 1);
        else if ((event.key === 'n' || event.key === 'N') && hasNotes) {
          notes = !notes;
          render(0);
        } else if (event.key === 'Escape') {
          view = 'all';
          render(0);
          slides[current].focus();
        } else return false;
        return true;
      },
    });
    render(0);
  };
  document.addEventListener('keydown', (event) => {
    if (!decks.length || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (editable(event.target)) return;
    if (decks[0].key(event)) event.preventDefault();
  });

  // Sheets: cells that edit in place, sorting, totals, rows, CSV.
  const number = (text) => {
    const clean = String(text).replace(/[^0-9.\-]/g, '');
    if (!/[0-9]/.test(clean)) return null;
    const value = Number(clean);
    return Number.isFinite(value) ? value : null;
  };
  const sheet = (table, index) => {
    const head = table.tHead;
    const body = table.tBodies[0] || table.createTBody();
    const headRow = head && head.rows[head.rows.length - 1];
    if (!headRow) return;
    const headers = Array.from(headRow.cells);
    const columns = headers.map((th) => ({
      label: th.textContent.trim(),
      numeric: th.getAttribute('data-type') === 'number',
    }));
    const name = nameOf(table, 'sheet', index);
    let nextId = 0;
    const rowOf = (cells) => ({ id: ++nextId, cells: columns.map((_, at) => String(cells[at] ?? '')) });
    let rows = Array.from(body.rows).map((tr) => rowOf(Array.from(tr.cells, (td) => td.textContent.trim())));
    let sort = null;
    let edited = false;
    let active = { row: rows.length ? rows[0].id : 0, col: 0 };
    table.setAttribute('data-rp-live', '');
    const wrap = document.createElement('div');
    wrap.className = 'rp-sheet';
    const scroll = document.createElement('div');
    scroll.className = 'rp-sheet-scroll';
    const bar = document.createElement('div');
    bar.className = 'rp-template-bar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', (table.caption ? table.caption.textContent.trim() : 'Sheet') + ' actions');
    const addRow = button('Add row');
    const download = button('Download CSV');
    const status = statusLine();
    bar.append(addRow, download, status.el);
    table.before(wrap);
    scroll.append(table);
    wrap.append(bar, scroll);
    const store = keeper('sheets', name, status.set);
    const actionsHead = document.createElement('th');
    actionsHead.className = 'rp-sheet-actions';
    actionsHead.setAttribute('aria-label', 'Row actions');
    headRow.append(actionsHead);
    headers.forEach((th, col) => {
      const sorter = document.createElement('button');
      sorter.type = 'button';
      sorter.className = 'rp-sheet-sort';
      sorter.append(...Array.from(th.childNodes));
      sorter.append(icon('M4 6.5 8 10.5 12 6.5'));
      th.append(sorter);
      sorter.addEventListener('click', () => {
        sort =
          !sort || sort.col !== col
            ? { col, dir: 1 }
            : sort.dir === 1
              ? { col, dir: -1 }
              : null;
        render(false);
      });
    });
    let foot = null;
    if (table.hasAttribute('data-rp-totals') || (table.tFoot && table.tFoot.hasAttribute('data-rp-totals'))) {
      foot = table.tFoot || table.createTFoot();
    }
    const ordered = () => {
      if (!sort) return rows;
      const { col, dir } = sort;
      const collate = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      return rows.slice().sort((a, b) => {
        const x = a.cells[col];
        const y = b.cells[col];
        if (columns[col].numeric) {
          const nx = number(x);
          const ny = number(y);
          if (nx === null || ny === null) return (nx === null) - (ny === null);
          return dir * (nx - ny);
        }
        if (!x || !y) return !x - !y;
        return dir * collate.compare(x, y);
      });
    };
    const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
    const cellAt = (rowId, col) => body.querySelector('tr[data-row="' + rowId + '"] > td[data-col="' + col + '"]');
    const render = (focus) => {
      headers.forEach((th, col) => {
        if (sort && sort.col === col) th.setAttribute('aria-sort', sort.dir === 1 ? 'ascending' : 'descending');
        else th.removeAttribute('aria-sort');
      });
      const visible = ordered();
      body.replaceChildren(
        ...visible.map((row, at) => {
          const tr = document.createElement('tr');
          tr.setAttribute('data-row', String(row.id));
          row.cells.forEach((text, col) => {
            const td = document.createElement('td');
            td.textContent = text;
            td.setAttribute('data-col', String(col));
            if (columns[col].numeric) td.setAttribute('data-type', 'number');
            td.tabIndex = row.id === active.row && col === active.col ? 0 : -1;
            tr.append(td);
          });
          const actions = document.createElement('td');
          actions.className = 'rp-sheet-actions';
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'rp-sheet-delete';
          remove.setAttribute('aria-label', 'Delete row ' + (at + 1));
          remove.title = 'Delete row';
          remove.append(icon('M4.5 4.5l7 7M11.5 4.5l-7 7'));
          remove.addEventListener('click', () => {
            rows = rows.filter((each) => each.id !== row.id);
            const after = ordered();
            const near = after[Math.min(at, after.length - 1)];
            active = { row: near ? near.id : 0, col: active.col };
            changed();
            render(Boolean(near));
            if (!near) addRow.focus();
          });
          actions.append(remove);
          tr.append(actions);
          return tr;
        }),
      );
      renderFoot();
      if (focus) {
        const cell = cellAt(active.row, active.col);
        if (cell) cell.focus();
      }
    };
    const renderFoot = () => {
      if (foot) {
        const tr = document.createElement('tr');
        columns.forEach((column, col) => {
          const td = document.createElement('td');
          if (column.numeric) {
            td.setAttribute('data-type', 'number');
            let total = 0;
            for (const row of rows) total += number(row.cells[col]) || 0;
            td.textContent = format.format(total);
          } else if (col === 0) {
            td.textContent = 'Total';
          }
          tr.append(td);
        });
        tr.append(document.createElement('td'));
        foot.replaceChildren(tr);
      }
    };
    const changed = () => {
      edited = true;
      store.save({ columns: columns.map((column) => column.label), rows: rows.map((row) => row.cells) });
    };
    const move = (rowStep, colStep) => {
      const visible = ordered();
      const at = visible.findIndex((row) => row.id === active.row);
      if (at < 0) return;
      const row = visible[Math.min(Math.max(at + rowStep, 0), visible.length - 1)];
      const col = Math.min(Math.max(active.col + colStep, 0), columns.length - 1);
      active = { row: row.id, col };
      const previous = body.querySelector('td[tabindex="0"]');
      if (previous) previous.tabIndex = -1;
      const cell = cellAt(active.row, active.col);
      if (cell) {
        cell.tabIndex = 0;
        cell.focus();
      }
    };
    let editing = null;
    const edit = (td, replace) => {
      const row = rows.find((each) => String(each.id) === td.parentElement.getAttribute('data-row'));
      if (!row) return;
      const col = Number(td.getAttribute('data-col'));
      active = { row: row.id, col };
      editing = { td, row, col, before: row.cells[col] };
      if (replace !== undefined) td.textContent = replace;
      startEditing(td);
    };
    const finish = (keep) => {
      if (!editing) return;
      const { td, row, col, before } = editing;
      editing = null;
      stopEditing(td);
      const text = keep ? td.textContent.replace(/\n+$/, '') : before;
      td.textContent = text;
      if (keep && text !== before) {
        row.cells[col] = text;
        changed();
        renderFoot();
        // A sorted sheet re-orders once focus has settled where the user moved it.
        if (sort) setTimeout(() => render(body.contains(document.activeElement)), 0);
      }
    };
    body.addEventListener('focusin', (event) => {
      const td = event.target.closest && event.target.closest('td[data-col]');
      if (!td) return;
      const previous = body.querySelector('td[tabindex="0"]');
      if (previous && previous !== td) previous.tabIndex = -1;
      td.tabIndex = 0;
      active = { row: Number(td.parentElement.getAttribute('data-row')), col: Number(td.getAttribute('data-col')) };
    });
    body.addEventListener('focusout', (event) => {
      if (editing && event.target === editing.td) finish(true);
    });
    body.addEventListener('dblclick', (event) => {
      const td = event.target.closest && event.target.closest('td[data-col]');
      if (td && !editing) edit(td);
    });
    body.addEventListener('keydown', (event) => {
      const td = event.target.closest && event.target.closest('td[data-col]');
      if (!td) return;
      if (editing && editing.td === td) {
        if (event.key === 'Escape') {
          event.preventDefault();
          finish(false);
          td.focus();
        } else if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          finish(true);
          move(1, 0);
        } else if (event.key === 'Tab') {
          event.preventDefault();
          finish(true);
          move(0, event.shiftKey ? -1 : 1);
        }
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const steps = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
      if (steps[event.key]) {
        event.preventDefault();
        move(steps[event.key][0], steps[event.key][1]);
      } else if (event.key === 'Tab' && !(event.shiftKey ? active.col === 0 : active.col === columns.length - 1)) {
        event.preventDefault();
        move(0, event.shiftKey ? -1 : 1);
      } else if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        move(0, event.key === 'Home' ? -columns.length : columns.length);
      } else if (event.key === 'Enter' || event.key === 'F2') {
        event.preventDefault();
        edit(td);
      } else if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        edit(td, '');
        finish(true);
        td.focus();
      } else if (event.key.length === 1) {
        event.preventDefault();
        edit(td, event.key);
      }
    });
    addRow.addEventListener('click', () => {
      if (editing) finish(true);
      const row = rowOf([]);
      rows.push(row);
      sort = null;
      active = { row: row.id, col: 0 };
      changed();
      render(false);
      const cell = cellAt(row.id, 0);
      if (cell) edit(cell);
    });
    download.addEventListener('click', () => {
      const quote = (text) => (/[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text);
      const lines = [columns.map((column) => quote(column.label)).join(',')]
        .concat(ordered().map((row) => row.cells.map(quote).join(',')));
      call('ui/download-file', {
        contents: [{ type: 'resource', resource: { uri: name + '.csv', mimeType: 'text/csv', text: lines.join('\n') + '\n' } }],
      }).then(
        (result) => {
          if (result && result.isError) status.set('idle', '');
        },
        (error) => status.set('error', 'Not downloaded: ' + error.message),
      );
    });
    render(false);
    void store.load().then((saved) => {
      if (edited || !saved || !Array.isArray(saved.rows)) return;
      rows = saved.rows.filter(Array.isArray).map(rowOf);
      active = { row: rows.length ? rows[0].id : 0, col: 0 };
      render(false);
    });
  };

  // Whiteboards: sticky notes to drag, write on, recolour, add and remove.
  const COLORS = ['yellow', 'green', 'blue', 'pink', 'gray'];
  const board = (root, index) => {
    const name = nameOf(root, 'board', index);
    let nextId = 0;
    const noteOf = (raw) => ({
      id: String(raw.id || 'note-' + ++nextId),
      x: Math.max(0, Math.round(Number(raw.x) || 0)),
      y: Math.max(0, Math.round(Number(raw.y) || 0)),
      text: String(raw.text || ''),
      color: COLORS.includes(raw.color) ? raw.color : 'yellow',
    });
    let notes = Array.from(root.querySelectorAll(':scope > [data-rp-note]'), (el) =>
      noteOf({
        id: el.getAttribute('data-id'),
        x: parseFloat(el.style.left) || el.offsetLeft,
        y: parseFloat(el.style.top) || el.offsetTop,
        text: el.textContent.trim(),
        color: el.getAttribute('data-color'),
      }),
    );
    let edited = false;
    let focused = null;
    root.setAttribute('data-rp-live', '');
    root.setAttribute('aria-roledescription', 'whiteboard');
    if (!root.hasAttribute('aria-label')) root.setAttribute('aria-label', 'Whiteboard');
    const wrap = document.createElement('div');
    wrap.className = 'rp-board';
    const bar = document.createElement('div');
    bar.className = 'rp-template-bar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Whiteboard actions');
    const add = button('Add note');
    const swatches = COLORS.map((color) => {
      const swatch = button(color[0].toUpperCase() + color.slice(1), { pressed: false });
      swatch.textContent = '';
      swatch.className = 'rp-board-swatch';
      swatch.setAttribute('data-color', color);
      swatch.setAttribute('aria-label', 'Color ' + color);
      swatch.title = 'Color ' + color;
      swatch.addEventListener('mousedown', (event) => event.preventDefault());
      swatch.addEventListener('click', () => {
        const note = notes.find((each) => each.id === focused);
        if (!note) return;
        note.color = color;
        changed();
        render();
        const el = elementOf(note.id);
        if (el) el.focus();
      });
      return swatch;
    });
    const hint = document.createElement('span');
    hint.className = 'rp-board-hint';
    hint.textContent = 'Double-click the board to add a note';
    const status = statusLine();
    const divider = document.createElement('span');
    divider.className = 'rp-divider';
    bar.append(add, divider, ...swatches, hint, status.el);
    root.before(wrap);
    wrap.append(bar, root);
    const store = keeper('boards', name, status.set);
    const elementOf = (id) => root.querySelector(':scope > [data-rp-note][data-id="' + CSS.escape(id) + '"]');
    const syncSwatches = () => {
      const note = notes.find((each) => each.id === focused);
      swatches.forEach((swatch) => {
        swatch.disabled = !note;
        swatch.setAttribute('aria-pressed', String(Boolean(note && note.color === swatch.getAttribute('data-color'))));
      });
    };
    const fit = () => {
      let bottom = 0;
      for (const el of root.children) bottom = Math.max(bottom, el.offsetTop + el.offsetHeight);
      root.style.minHeight = Math.max(480, bottom + 48) + 'px';
    };
    const render = () => {
      root.querySelectorAll(':scope > [data-rp-note]').forEach((el) => el.remove());
      for (const note of notes) {
        const el = document.createElement('div');
        el.setAttribute('data-rp-note', '');
        el.setAttribute('data-id', note.id);
        el.setAttribute('data-color', note.color);
        el.tabIndex = 0;
        el.style.left = note.x + 'px';
        el.style.top = note.y + 'px';
        el.textContent = note.text;
        root.append(el);
      }
      fit();
      syncSwatches();
    };
    const changed = () => {
      edited = true;
      store.save({ notes: notes.map(({ id, x, y, text, color }) => ({ id, x, y, text, color })) });
    };
    const noteFor = (el) => notes.find((each) => each.id === el.getAttribute('data-id'));
    const finish = (el) => {
      const note = noteFor(el);
      stopEditing(el);
      if (!note) return;
      const text = el.textContent.replace(/\s+$/, '');
      if (text !== note.text) {
        note.text = text;
        changed();
      }
      fit();
    };
    const addNote = (x, y) => {
      const note = noteOf({ x, y, text: '', color: notes.length ? notes[notes.length - 1].color : 'yellow' });
      while (notes.some((each) => each.id === note.id)) note.id = 'note-' + ++nextId;
      notes.push(note);
      changed();
      render();
      const el = elementOf(note.id);
      if (el) startEditing(el);
    };
    root.addEventListener('focusin', (event) => {
      const el = event.target.closest && event.target.closest('[data-rp-note]');
      focused = el ? el.getAttribute('data-id') : null;
      syncSwatches();
    });
    root.addEventListener('focusout', (event) => {
      const el = event.target;
      if (el.hasAttribute && el.hasAttribute('data-editing')) finish(el);
    });
    root.addEventListener('dblclick', (event) => {
      const el = event.target.closest && event.target.closest('[data-rp-note]');
      if (el) {
        if (!el.hasAttribute('data-editing')) startEditing(el);
        return;
      }
      if (event.target !== root && !(event.target.hasAttribute && event.target.hasAttribute('data-rp-frame'))) return;
      const box = root.getBoundingClientRect();
      addNote(event.clientX - box.left + root.scrollLeft - 88, event.clientY - box.top + root.scrollTop - 24);
    });
    add.addEventListener('click', () => {
      const last = notes[notes.length - 1];
      addNote(last ? last.x + 24 : 32, last ? last.y + 24 : 32);
    });
    let drag = null;
    root.addEventListener('pointerdown', (event) => {
      const el = event.target.closest && event.target.closest('[data-rp-note]');
      if (!el || event.button !== 0 || el.hasAttribute('data-editing')) return;
      const note = noteFor(el);
      if (!note) return;
      drag = { el, note, x: event.clientX, y: event.clientY, id: event.pointerId, moved: false };
      if (el.setPointerCapture) el.setPointerCapture(event.pointerId);
      el.focus({ preventScroll: true });
    });
    root.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
      drag.moved = true;
      drag.el.setAttribute('data-dragging', '');
      drag.el.style.transform = 'translate(' + Math.max(dx, -drag.note.x) + 'px, ' + Math.max(dy, -drag.note.y) + 'px)';
    });
    const end = (event, keep) => {
      if (!drag || event.pointerId !== drag.id) return;
      const { el, note, moved, x, y } = drag;
      drag = null;
      el.removeAttribute('data-dragging');
      el.style.transform = '';
      if (!moved || !keep) return;
      note.x = Math.max(0, Math.round(note.x + event.clientX - x));
      note.y = Math.max(0, Math.round(note.y + event.clientY - y));
      el.style.left = note.x + 'px';
      el.style.top = note.y + 'px';
      // Last moved comes out on top.
      notes = notes.filter((each) => each !== note).concat(note);
      root.append(el);
      el.focus({ preventScroll: true });
      fit();
      changed();
    };
    root.addEventListener('pointerup', (event) => end(event, true));
    root.addEventListener('pointercancel', (event) => end(event, false));
    root.addEventListener('keydown', (event) => {
      const el = event.target.closest && event.target.closest('[data-rp-note]');
      if (!el) return;
      if (el.hasAttribute('data-editing')) {
        if (event.key === 'Escape' || (event.key === 'Enter' && (event.metaKey || event.ctrlKey))) {
          event.preventDefault();
          finish(el);
          el.focus();
        }
        return;
      }
      const note = noteFor(el);
      if (!note || event.metaKey || event.ctrlKey || event.altKey) return;
      const step = event.shiftKey ? 32 : 8;
      const moves = { ArrowUp: [0, -step], ArrowDown: [0, step], ArrowLeft: [-step, 0], ArrowRight: [step, 0] };
      if (moves[event.key]) {
        event.preventDefault();
        note.x = Math.max(0, note.x + moves[event.key][0]);
        note.y = Math.max(0, note.y + moves[event.key][1]);
        el.style.left = note.x + 'px';
        el.style.top = note.y + 'px';
        fit();
        changed();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        startEditing(el);
      } else if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        const at = notes.indexOf(note);
        notes = notes.filter((each) => each !== note);
        changed();
        render();
        const near = notes[Math.min(at, notes.length - 1)];
        const next = near && elementOf(near.id);
        if (next) next.focus();
        else add.focus();
      }
    });
    render();
    void store.load().then((saved) => {
      if (edited || !saved || !Array.isArray(saved.notes)) return;
      notes = saved.notes.map(noteOf);
      render();
    });
  };

  // Documents: a table of contents from the headings, where one is asked for.
  const contents = (nav) => {
    const scope = nav.closest('[data-rp-doc]') || document.body;
    const headings = Array.from(scope.querySelectorAll('h2, h3')).filter((h) => !nav.contains(h));
    if (!headings.length) return;
    const used = new Set(Array.from(document.querySelectorAll('[id]'), (el) => el.id));
    const list = document.createElement('ol');
    let sub = null;
    for (const heading of headings) {
      if (!heading.id) {
        const base = heading.textContent.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section';
        let id = base;
        for (let n = 2; used.has(id); n++) id = base + '-' + n;
        used.add(id);
        heading.id = id;
      }
      const item = document.createElement('li');
      const link = document.createElement('a');
      link.href = '#' + heading.id;
      link.textContent = heading.textContent.trim();
      item.append(link);
      if (heading.localName === 'h3' && list.lastElementChild) {
        if (!sub || sub.parentElement !== list.lastElementChild) {
          sub = document.createElement('ol');
          list.lastElementChild.append(sub);
        }
        sub.append(item);
      } else {
        sub = null;
        list.append(item);
      }
    }
    const title = document.createElement('strong');
    title.textContent = nav.getAttribute('data-rp-toc') || 'Contents';
    nav.setAttribute('aria-label', title.textContent);
    nav.replaceChildren(title, list);
    // Scroll in place: the reader treats a followed link as leaving the page.
    list.addEventListener('click', (event) => {
      const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
      const target = link && document.getElementById(decodeURIComponent(link.getAttribute('href').slice(1)));
      if (!target) return;
      event.preventDefault();
      target.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'start' });
      if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
      target.focus({ preventScroll: true });
    });
  };

  const start = () => {
    document.querySelectorAll('[data-rp-toc]').forEach(contents);
    document.querySelectorAll('[data-rp-deck]').forEach(deck);
    document.querySelectorAll('table[data-rp-sheet]').forEach(sheet);
    document.querySelectorAll('[data-rp-board]').forEach(board);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();`;
