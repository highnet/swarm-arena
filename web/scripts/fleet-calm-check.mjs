/**
 * Browser check for a calm fleet graph on the real site (issues #202, #221). Point it at a production
 * build (`npm run build && npm start` in web/) or the deployed site:
 *   node web/scripts/fleet-calm-check.mjs [url]   (default http://localhost:3000/fleet)
 * It records every node's position each frame while it drives the page: every ordered pair of
 * presets, a container resize and back, hover, a hidden tab coming back (the catch-up), the 24 h
 * replay, and a minute of live Realtime (with the 20 s prune clock). For each scenario, every node
 * present throughout must close on where it ends without overshoot (≤ MAX_OVERSHOOT px), the ones
 * it leaves alone (placed by the same data before and after) must move less than MAX_STILL px, and
 * every move must be over within MAX_SETTLE_MS of the scenario's last action. A resize may re-fit
 * the layout once (moves allowed, still without overshoot and within the time). It reports
 * time-to-stable, peak per-frame displacement, the longest layout (the renderer's
 * `swarm-graph layout` measures, which must stay under MAX_LAYOUT_MS) and, for comparison, the
 * longest main-thread task of any kind per scenario. The 24 h replay plays from start to end.
 * `--viewport WxH` runs it all at another size (#272): a phone's (`--viewport 390x844`, with
 * touch and a phone's pixel ratio) drives the preset menu instead of the buttons, and its resize
 * steps within phone widths, then out to a wide canvas and back (the grid of sectors becomes the
 * ring and back again: each crossing re-places the graph once, by the same rules as a re-fit).
 * Needs Playwright's Chromium. Exits 1 on a failed check.
 */
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');

const MAX_OVERSHOOT = 1; // px
const MAX_STILL = 2; // px
const MAX_SETTLE_MS = 700;
const MAX_LAYOUT_MS = 50; // the longest single layout: never a long task of its own
const args = process.argv.slice(2);
const sizeArg = args.indexOf('--viewport');
const [vw, vh] = sizeArg >= 0 ? args[sizeArg + 1].split('x').map(Number) : [1280, 900];
const url =
  args.find((a, i) => !a.startsWith('--') && (sizeArg < 0 || i !== sizeArg + 1)) ??
  'http://localhost:3000/fleet';
const phone = vw < 640;

const browser = await chromium.launch(
  // Through the sandbox's proxy when there is one (the page's own Realtime and REST calls).
  process.env.HTTPS_PROXY
    ? { proxy: { server: process.env.HTTPS_PROXY, bypass: 'localhost,127.0.0.1' } }
    : {},
);
const context = await browser.newContext({
  viewport: { width: vw, height: vh },
  ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 3 } : {}),
  ignoreHTTPSErrors: Boolean(process.env.HTTPS_PROXY),
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('crash', () => console.log('FAIL the page crashed (renderer)'));
await page.goto(url, { waitUntil: 'networkidle', timeout: 60_000 });
await page.waitForSelector('g.sg-node', { timeout: 30_000 });
await page.waitForTimeout(9000); // the intro, and the layout settling after it

await page.evaluate(() => {
  window.__calm = [];
  window.__labels = [];
  window.__tasks = [];
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries())
        window.__tasks.push({ t: e.startTime, ms: e.duration, end: e.startTime + e.duration });
    }).observe({ type: 'longtask' });
  } catch {}
  const step = () => {
    const pos = {};
    // Where each node is linked to (its assignment, its sector): part of what places it.
    const ties = {};
    for (const l of document.querySelectorAll('path')) {
      const d = l.__data__;
      if (!d?.source?.id || !d.target?.id || d.kind === 'contribution') continue;
      (ties[d.source.id] ??= []).push(`${d.kind}>${d.target.id}`);
    }
    for (const g of document.querySelectorAll('g.sg-node')) {
      const d = g.__data__;
      const m = /translate\(([-\d.e]+),([-\d.e]+)\)/.exec(g.getAttribute('transform') ?? '');
      if (!d || !m) continue;
      // What places the node: when this changes, the node may move.
      const key = [d.sectorId, d.phase, d.workItem?.stage, ...(ties[d.id] ?? []).sort()].join('|');
      pos[d.id] = [
        Number(m[1]),
        Number(m[2]),
        g.style.opacity === '' ? 1 : Number(g.style.opacity),
        key,
      ];
    }
    window.__calm.push({ t: performance.now(), pos });
    // Labels (#241, #272), every 6th frame: no shown label on another label, or on a node other
    // than its own (its body, ring and icon: the circle round its bounding box).
    if (window.__calm.length % 6 === 0) {
      const texts = [...document.querySelectorAll('text.sg-label, text.sg-sub')]
        .filter((t) => t.textContent && t.getAttribute('display') !== 'none')
        .map((t) => ({ t, id: t.__data__?.id, b: t.getBoundingClientRect() }))
        .filter((x) => x.b.width > 0 && Number(getComputedStyle(x.t).opacity) > 0.05);
      // A node still fading in (or out) is not yet an obstacle the placer can see.
      const nodes = [...document.querySelectorAll('g.sg-node')]
        .filter((g) => Number(g.style.opacity === '' ? 1 : g.style.opacity) > 0.5)
        .map((g) => ({
          id: g.__data__?.id,
          b: g.querySelector('path.sg-body')?.getBoundingClientRect(),
        }))
        .filter((x) => x.b?.width > 0);
      const clashes = [];
      const m = 1; // a glyph box's line-height padding
      for (let i = 0; i < texts.length; i++) {
        const a = texts[i].b;
        for (let j = i + 1; j < texts.length; j++) {
          const b = texts[j].b;
          if (
            texts[i].id !== texts[j].id &&
            a.left + m < b.right &&
            b.left + m < a.right &&
            a.top + m < b.bottom &&
            b.top + m < a.bottom
          )
            clashes.push(`"${texts[i].t.textContent}" × "${texts[j].t.textContent}"`);
        }
        for (const o of nodes) {
          if (o.id === texts[i].id) continue;
          const cx = (o.b.left + o.b.right) / 2;
          const cy = (o.b.top + o.b.bottom) / 2;
          const r = Math.max(o.b.width, o.b.height) / 2;
          const nx = Math.max(a.left + m, Math.min(cx, a.right - m));
          const ny = Math.max(a.top + m, Math.min(cy, a.bottom - m));
          if (Math.hypot(cx - nx, cy - ny) < r)
            clashes.push(`"${texts[i].t.textContent}" on ${o.id}`);
        }
      }
      window.__labels.push({ t: performance.now(), clashes });
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
});
// Sizes (#221) on the real page, at the default viewport: sectors in a bounded range, agents
// with room for their icon, and no node name, sub-line or glyph under 11 px.
const sizes = await page.evaluate(() => {
  const nodes = [...document.querySelectorAll('g.sg-node')].map((g) => g.__data__);
  const r = (kind) => nodes.filter((n) => n.kind === kind).map((n) => n.r);
  let minFont = Infinity;
  let minText = '';
  for (const t of document.querySelectorAll('text.sg-label, text.sg-sub, text.sg-glyph')) {
    if (!t.textContent) continue;
    const px = Number(t.getAttribute('font-size')) * (t.getScreenCTM()?.a ?? 1);
    if (px < minFont) [minFont, minText] = [px, t.textContent];
  }
  return {
    sectorRatio: Math.max(...r('sector')) / Math.min(...r('sector')),
    minAgentDiameter: 2 * Math.min(...r('agent')),
    minFont,
    minText,
  };
});
const sizeChecks = [
  [
    'the largest sector is at most 1.6× the smallest',
    sizes.sectorRatio <= 1.6,
    `${sizes.sectorRatio.toFixed(2)}×`,
  ],
  [
    'agents have room for a 16–20 px icon',
    !(sizes.minAgentDiameter < 24),
    `${sizes.minAgentDiameter} px`,
  ],
  [
    'no node text under 11 px',
    sizes.minFont >= 11,
    `${sizes.minFont.toFixed(1)} px ("${sizes.minText}")`,
  ],
];

const clock = () => page.evaluate(() => performance.now());
const marks = [];
const scenario = async (name, act, { hold = 6000, refit = false } = {}) => {
  const start = await clock();
  await act();
  const acted = await clock();
  await page.waitForTimeout(hold);
  marks.push({ name, start, acted, end: await clock(), refit });
};

// A phone picks the preset from a menu; a wider screen from a row of buttons.
const presets = phone
  ? await page.$$eval('select[aria-label="Events shown"] option', (os) =>
      os.map((o) => o.textContent ?? ''),
    )
  : await page.$$eval('[aria-label="Events shown"] button', (bs) =>
      bs.map((b) => b.textContent ?? ''),
    );
const choose = (label) =>
  phone
    ? page.selectOption('select[aria-label="Events shown"]', { label })
    : page.click(`[aria-label="Events shown"] button:text-is(${JSON.stringify(label)})`);
const pressed = phone
  ? await page.$eval(
      'select[aria-label="Events shown"]',
      (s) => s.options[s.selectedIndex]?.textContent ?? '',
    )
  : await page.$eval(
      '[aria-label="Events shown"] button[aria-pressed="true"]',
      (b) => b.textContent ?? '',
    );
let current = pressed;
await scenario('idle', async () => {});
for (const from of presets)
  for (const to of presets) {
    if (from === to) continue;
    if (current !== from) {
      await choose(from);
      await page.waitForTimeout(6000);
    }
    await scenario(`preset ${from} → ${to}`, () => choose(to));
    current = to;
  }
const resizes = phone
  ? [
      ['resize narrower', vw - 30],
      ['resize back', vw],
      ['resize past the grid (to a wide canvas)', 1100],
      ['resize back to the phone', vw],
    ]
  : [
      ['resize narrower', 1100],
      ['resize back', 1280],
    ];
for (const [name, width] of resizes)
  await scenario(name, () => page.setViewportSize({ width, height: vh }), { refit: true });
await scenario('hover', async () => {
  const box = await page.$eval('svg', (s) => {
    const r = s.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  for (let i = 0; i < 20; i++)
    await page.mouse.move(box.x + box.w * (0.2 + 0.03 * i), box.y + box.h * (0.3 + 0.02 * i), {
      steps: 4,
    });
});
await scenario(
  'hidden tab, then back (catch-up)',
  async () => {
    const set = (hidden) =>
      page.evaluate((h) => {
        Object.defineProperty(document, 'visibilityState', {
          value: h ? 'hidden' : 'visible',
          configurable: true,
        });
        Object.defineProperty(document, 'hidden', { value: h, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      }, hidden);
    await set(true);
    await page.waitForTimeout(30_000);
    await set(false);
  },
  { hold: 10_000 },
);
const replay = page.locator('button[title^="Play back the last 24"]');
/** After the replay plays to its end, the page is live again on its own (#278). */
const liveChecks = [];
/** Each replay played: when it started and when the page was live again. */
const replayRuns = [];
if (await replay.count()) {
  // A primary scenario (#221): the whole replay, start to end (the site plays it over 60 s),
  // and the hand-back to live it makes by itself (#278): nothing pressed.
  await scenario('the 24 h replay, start to end, back to live', async () => {
    await replay.first().click();
    replayRuns.push({ name: 'natural end', start: await clock() });
    await page.waitForSelector('[data-slot="replay-scrubber"]', { timeout: 5000 });
    await page.waitForSelector('[data-slot="replay-scrubber"]', {
      state: 'detached',
      timeout: 75_000,
    });
    replayRuns.at(-1).end = await clock();
  });
  const note = await page.textContent('[data-slot="swarm-live-note"]');
  liveChecks.push(
    [
      'a replay played to its end goes back to live',
      (await page.locator('[data-slot="replay-scrubber"]').count()) === 0 &&
        (await replay.first().isVisible()),
      'scrubber gone, "Replay last 24 h" back',
    ],
    ['it says so once, politely', note === 'Replay finished. Back to live.', JSON.stringify(note)],
  );
}
if (await replay.count()) {
  // The End key while it plays: back to live at once (#278), without the history (#279).
  await scenario('the 24 h replay, End key while playing, back to live', async () => {
    await replay.first().click();
    replayRuns.push({ name: 'End key', start: await clock() });
    await page.waitForSelector('[data-slot="replay-scrubber"]', { timeout: 5000 });
    await page.waitForTimeout(15_000);
    await page.focus('[data-slot="replay-scrubber"] [role="slider"]');
    await page.keyboard.press('End');
    await page.waitForSelector('[data-slot="replay-scrubber"]', {
      state: 'detached',
      timeout: 10_000,
    });
    replayRuns.at(-1).end = await clock();
  });
}
await scenario('a minute of live Realtime and prune ticks', async () => {}, { hold: 60_000 });

// In slices: a long run's frame log is too big to hand over in one piece on a phone-sized page.
const frames = [];
const count = await page.evaluate(() => window.__calm.length);
for (let i = 0; i < count; i += 1500)
  frames.push(...(await page.evaluate((from) => window.__calm.slice(from, from + 1500), i)));
const tasks = await page.evaluate(() => window.__tasks);
const labelSamples = await page.evaluate(() => window.__labels);
const layouts = await page.evaluate(() =>
  performance
    .getEntriesByName('swarm-graph layout')
    .map((e) => ({ t: e.startTime, ms: e.duration, end: e.startTime + e.duration })),
);
await browser.close();

// The hand-back to live (#279): every agent on screen around it is one the replay's last frame
// showed or one the live graph shows after it. The whole history flashing up fails this.
const agentsOf = (f) => Object.keys(f?.pos ?? {}).filter((id) => id.startsWith('agent:'));
for (const r of replayRuns) {
  if (r.end === undefined) continue;
  const during = frames
    .filter((f) => f.t >= r.start && f.t < r.end - 300)
    .map((f) => agentsOf(f).length);
  const before = frames.filter((f) => f.t < r.end - 300).at(-1);
  const after = frames.filter((f) => f.t <= r.end + 3000).at(-1);
  const around = frames.filter((f) => f.t >= r.end - 300 && f.t <= r.end + 3000);
  const allowed = new Set([...agentsOf(before), ...agentsOf(after)]);
  const extra = new Set(around.flatMap(agentsOf).filter((id) => !allowed.has(id)));
  const peak = Math.max(0, ...around.map((f) => agentsOf(f).length));
  liveChecks.push([
    `replay (${r.name}): the hand-back to live does not flash the history`,
    extra.size === 0,
    `agents over the replay ${Math.min(...during)}–${Math.max(...during)}, last frame ` +
      `${agentsOf(before).length}, peak at hand-back ${peak}, live after ${agentsOf(after).length}` +
      (extra.size ? `, ${extra.size} from neither` : ''),
  ]);
}

let ok = errors.length === 0;
const rows = [];
for (const m of marks) {
  // The hidden tab draws nothing: measure from the moment it is back.
  // From the last frame before the change: a node the change adds was not present before it.
  const i0 = Math.max(
    0,
    frames.findLastIndex((f) => f.t < m.start),
  );
  const w = frames.slice(i0).filter((f) => f.t <= m.end);
  if (!w.length) continue;
  const a = w[0].pos;
  const z = w[w.length - 1].pos;
  const ids = Object.keys(a).filter((id) => w.every((f) => f.pos[id]));
  let still = 0;
  let who = '';
  let overshoot = 0;
  let oWho = '';
  let perFrame = 0;
  let lastMove = m.acted;
  for (const id of ids) {
    // Placed by the same data throughout: it should not move at all.
    const same = !m.refit && w.every((f) => f.pos[id][3] === a[id][3]);
    let closest = Infinity;
    for (let i = 0; i < w.length; i++) {
      const p = w[i].pos[id];
      const d = Math.hypot(p[0] - z[id][0], p[1] - z[id][1]);
      closest = Math.min(closest, d);
      if (d - closest > overshoot) [overshoot, oWho] = [d - closest, id];
      if (i > 0) {
        const q = w[i - 1].pos[id];
        const step = Math.hypot(p[0] - q[0], p[1] - q[1]);
        perFrame = Math.max(perFrame, step);
        if (step > 0.05) lastMove = Math.max(lastMove, w[i].t);
      }
      if (same && !id.startsWith('hub')) {
        const s = Math.hypot(p[0] - a[id][0], p[1] - a[id][1]);
        if (s > still) [still, who] = [s, id];
      }
    }
  }
  const settleMs = Math.max(0, lastMove - m.acted);
  const within = (list) => list.filter((t) => t.end >= m.start && t.t <= m.end).map((t) => t.ms);
  const layout = Math.max(0, ...within(layouts));
  const task = Math.max(
    0,
    ...tasks.filter((t) => t.end >= m.acted && t.t <= m.end).map((t) => t.ms),
  );
  // Label clashes seen in this scenario, once the moves it set off are over (a label rides on its
  // moving node, and is re-placed each frame, so it may brush another for a frame in flight).
  const clashes = new Set(
    labelSamples
      .filter((f) => f.t >= m.acted + MAX_SETTLE_MS && f.t <= m.end)
      .flatMap((f) => f.clashes),
  );
  const pass =
    clashes.size === 0 &&
    overshoot <= MAX_OVERSHOOT &&
    settleMs <= MAX_SETTLE_MS &&
    (m.refit || still < MAX_STILL) &&
    layout <= MAX_LAYOUT_MS;
  ok &&= pass;
  rows.push({
    name: m.name,
    nodes: ids.length,
    still,
    overshoot,
    settleMs,
    perFrame,
    layout,
    task,
    labelClashes: [...clashes],
    pass,
  });
  console.log(
    `${pass ? 'ok  ' : 'FAIL'} ${m.name}: ${ids.length} nodes, ` +
      (m.refit ? 're-fit, ' : `still ${still.toFixed(1)} px, `) +
      `overshoot ${overshoot.toFixed(1)} px, time-to-stable ${Math.round(settleMs)} ms, ` +
      `peak ${perFrame.toFixed(1)} px/frame, longest layout ${layout.toFixed(1)} ms ` +
      `(any task ${Math.round(task)} ms)` +
      `, label clashes ${clashes.size}` +
      (pass ? '' : ` (${[who, oWho, ...[...clashes].slice(0, 4)].filter(Boolean).join(', ')})`),
  );
}
for (const [name, pass, value] of [...sizeChecks, ...liveChecks]) {
  ok &&= pass;
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}: ${value}`);
}
if (process.argv.includes('--json')) console.log(JSON.stringify(rows));
if (errors.length) console.log('FAIL page errors', errors);
process.exit(ok ? 0 : 1);
