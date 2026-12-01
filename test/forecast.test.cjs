'use strict';

/**
 * Forecasting and anomalies. These numbers will be read as predictions, so the
 * tests are as much about REFUSING to answer as about answering: two weeks of
 * history is not a trend, four points cannot define "normal", and a product
 * nobody buys has no stockout date. A confident wrong answer here is worse than
 * "not enough history yet".
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const f = loadTs('src/main/forecast.ts');
const NOW = Date.parse('2026-09-18T00:00:00Z');

// ── trend ──────────────────────────────────────────────────────────────────

test('a clean rise is measured, with its slope and a good fit', () => {
  const t = f.trend([100, 200, 300, 400, 500]);
  assert.equal(t.slope, 100);
  assert.equal(t.direction, 'rising');
  assert.equal(Math.round(t.fit), 1);
  assert.equal(t.samples, 5);
});

test('a fall is a fall, and a flat line is flat', () => {
  assert.equal(f.trend([500, 400, 300, 200]).direction, 'falling');
  assert.equal(f.trend([300, 300, 300, 300]).direction, 'flat');
  // Noise around a level is still flat — the band is relative to the level.
  assert.equal(f.trend([1000, 1002, 999, 1001]).direction, 'flat');
});

test('confidence follows the evidence, not the wish', () => {
  assert.equal(f.trend([100, 200]).confidence, 'low', 'two points are never high confidence');
  assert.equal(f.trend([1, 2, 3, 4, 5, 6, 7, 8]).confidence, 'high');
  // Long but shapeless: many points, no line through them.
  assert.equal(f.trend([5, 90, 10, 80, 15, 70, 20, 95]).confidence, 'low');
});

test('one point or none never throws and never claims a direction', () => {
  assert.equal(f.trend([42]).direction, 'flat');
  assert.equal(f.trend([]).direction, 'flat');
  assert.equal(Number.isFinite(f.trend([]).slope), true);
});

// ── forecast ───────────────────────────────────────────────────────────────

test('the projection continues the line', () => {
  const r = f.forecast([100, 200, 300], 3);
  assert.deepEqual(r.values.map(Math.round), [400, 500, 600]);
  assert.match(r.summary, /Rising about 100 per period/);
});

test('a projection never goes negative — revenue has a floor', () => {
  const r = f.forecast([500, 300, 100], 6);
  assert.ok(r.values.every((v) => v >= 0), JSON.stringify(r.values));
});

test('two weeks of history refuses to forecast instead of guessing', () => {
  const r = f.forecast([1_264_000, 1_494_000], 4);
  assert.match(r.summary, /Not enough history/);
  assert.equal(r.trend.confidence, 'low');
});

// ── stockout ───────────────────────────────────────────────────────────────

test('the seeded SmartHub runs out in days, and says the date', () => {
  // 900 units on hand, selling ~2,624 a week.
  const s = f.stockoutDate('Product A', 900, [2080, 2624], NOW);
  assert.ok(s.days > 2 && s.days < 3, `got ${s.days}`);
  assert.equal(s.date, '2026-09-20');
  assert.match(s.summary, /runs out in about 2\.4 days/);
});

test('climbing demand pulls the stockout date in, and says so', () => {
  const steady = f.stockoutDate('X', 3000, [1000, 1000, 1000, 1000], NOW);
  const climbing = f.stockoutDate('X', 3000, [700, 900, 1100, 1300], NOW);
  assert.ok(climbing.days < steady.days, `${climbing.days} should beat ${steady.days}`);
  assert.equal(climbing.acceleratingDemand, true);
  assert.match(climbing.summary, /demand is climbing/);
});

test('a product nobody buys has no stockout date rather than an infinite one', () => {
  const s = f.stockoutDate('Slow mover', 500, [0, 0, 0], NOW);
  assert.equal(s.days, null);
  assert.equal(s.date, null);
  assert.match(s.summary, /not selling/);
});

test('already out of stock reads as today, not as a negative countdown', () => {
  const s = f.stockoutDate('Product A', 0, [2624], NOW);
  assert.equal(s.days, 0);
  assert.equal(s.date, '2026-09-18');
  assert.match(s.summary, /out of stock/);
});

// ── anomalies ──────────────────────────────────────────────────────────────

const week = (label, value) => ({ label, value });

test('one bad week stands out from a steady series', () => {
  const points = [
    week('w1', 1000), week('w2', 1020), week('w3', 980), week('w4', 1010),
    week('w5', 300), week('w6', 995)
  ];
  const found = f.anomalies(points);
  assert.equal(found.length, 1);
  assert.equal(found[0].label, 'w5');
  assert.equal(found[0].direction, 'below');
  assert.match(found[0].summary, /well below normal/);
});

test('the outlier does not hide inside its own effect on the threshold', () => {
  // With mean/standard deviation this 10x spike inflates the threshold enough to
  // hide itself. The median and MAD do not move for one point.
  const points = [
    week('w1', 100), week('w2', 105), week('w3', 95), week('w4', 102),
    week('w5', 98), week('w6', 1000)
  ];
  assert.deepEqual(f.anomalies(points).map((a) => a.label), ['w6']);
});

test('ordinary variation is not an anomaly', () => {
  const points = [
    week('w1', 1000), week('w2', 1100), week('w3', 950), week('w4', 1050),
    week('w5', 1020), week('w6', 980)
  ];
  assert.deepEqual(f.anomalies(points), []);
});

test('too little history reports nothing rather than flagging a new company', () => {
  assert.deepEqual(f.anomalies([week('w1', 10), week('w2', 1000)]), []);
  assert.deepEqual(f.anomalies([]), []);
});

test('an unchanging series has no anomalies and no division by zero', () => {
  const flat = Array.from({ length: 8 }, (_, i) => week(`w${i}`, 500));
  assert.deepEqual(f.anomalies(flat), []);
});

test('several anomalies come back worst first', () => {
  const points = [
    week('w1', 100), week('w2', 102), week('w3', 98), week('w4', 101),
    week('w5', 400), week('w6', 2000)
  ];
  const found = f.anomalies(points);
  assert.deepEqual(found.map((a) => a.label), ['w6', 'w5']);
  assert.ok(found[0].score > found[1].score);
});

// ── pipeline ───────────────────────────────────────────────────────────────

test('the pipeline is weighted by stage, not taken at face value', () => {
  const r = f.pipelineForecast([
    { stage: 'Negotiation', value: 100_000 },
    { stage: 'Proposal', value: 100_000 },
    { stage: 'Qualified', value: 100_000 }
  ]);
  assert.equal(r.openUsd, 300_000);
  assert.equal(r.expectedUsd, 130_000);            // 70% + 40% + 20%
  assert.match(r.summary, /Of 300,000 open, about 130,000/);
});

test('won and lost are not pipeline', () => {
  const r = f.pipelineForecast([
    { stage: 'Won', value: 500_000 },
    { stage: 'Lost', value: 200_000 },
    { stage: 'Proposal', value: 100_000 }
  ]);
  assert.equal(r.openUsd, 100_000);
  assert.equal(r.expectedUsd, 40_000);
});

test('an unknown stage is counted pessimistically, never at full value', () => {
  const r = f.pipelineForecast([{ stage: 'Vibes', value: 100_000 }]);
  assert.ok(r.expectedUsd < 100_000, 'an unrecognised label must not inflate the forecast');
  assert.equal(r.expectedUsd, 20_000);
});

test('an empty pipeline is zero, not NaN', () => {
  const r = f.pipelineForecast([]);
  assert.equal(r.expectedUsd, 0);
  assert.equal(r.openUsd, 0);
});

test('a collapse against a perfectly steady baseline is still caught', () => {
  // The MAD of a constant series is zero; scaling on it would divide the one
  // week that matters out of existence.
  const points = [
    week('w1', 150_000), week('w2', 150_000), week('w3', 150_000),
    week('w4', 150_000), week('w5', 150_000), week('w6', 20_000)
  ];
  const found = f.anomalies(points);
  assert.deepEqual(found.map((a) => a.label), ['w6']);
  assert.equal(found[0].direction, 'below');
});

// ── anomalies in a company that is growing ─────────────────────────────────
// Twelve weeks of real history exposed this: measured against the overall
// median, a growing company's own growth inflates the threshold until a bad
// week scores 1.5 and is reported as normal.

/** A climb from 925k to 1,264k with one collapsed week in the middle. */
const GROWING = [925, 964, 990, 1040, 1078, 852, 1110, 1137, 1175, 1214, 1264, 1494]
  .map((k, i) => week(`w${i + 1}`, k * 1000));

test('a bad week inside a rising trend is caught, not averaged away', () => {
  const found = f.anomalies(GROWING);
  const dip = found.find((a) => a.value === 852000);
  assert.ok(dip, `the collapsed week must be flagged: ${JSON.stringify(found.map((a) => a.label))}`);
  assert.equal(dip.direction, 'below');
  assert.ok(dip.score >= 3, `score was ${dip.score}`);
});

test('the figure it is compared against is where the trend said it should be', () => {
  // "852,000 against a usual 1,094,000" is true and useless in a growing
  // company; the number the CEO needs is the one the week should have hit.
  const dip = f.anomalies(GROWING).find((a) => a.value === 852000);
  assert.match(dip.summary, /expected 1,0\d\d,\d\d\d/, dip.summary);
  assert.match(dip.summary, /the trend/);
});

test('an unusually good week is reported as above, not as a problem', () => {
  const spike = f.anomalies(GROWING).find((a) => a.value === 1494000);
  assert.ok(spike);
  assert.equal(spike.direction, 'above');
  assert.match(spike.summary, /well above/);
});

test('a collapse at the END of a rising series cannot hide behind its own tilt', () => {
  // A least-squares line bends toward a final outlier and predicts it. This is
  // the regression that fix introduced once already, so it is pinned.
  const points = [900, 950, 1000, 1050, 1100, 1150, 1200, 400]
    .map((k, i) => week(`w${i + 1}`, k * 1000));
  const found = f.anomalies(points);
  assert.deepEqual(found.map((a) => a.label), ['w8']);
  assert.equal(found[0].direction, 'below');
});

test('a collapse at the START of a rising series is caught too', () => {
  const points = [300, 950, 1000, 1050, 1100, 1150, 1200, 1250]
    .map((k, i) => week(`w${i + 1}`, k * 1000));
  assert.deepEqual(f.anomalies(points).map((a) => a.label), ['w1']);
});

test('ordinary noise with no trend stays silent, however long the series', () => {
  // The expensive failure in the other direction: an alert that fires on
  // nothing teaches the CEO to ignore the one that matters.
  const noisy = [1000, 1100, 950, 1050, 1020, 980, 1040, 990, 1060, 970]
    .map((v, i) => week(`w${i + 1}`, v));
  assert.deepEqual(f.anomalies(noisy), []);
});

test('a steady climb with no bad week reports nothing', () => {
  const clean = [900, 950, 1000, 1050, 1100, 1150, 1200, 1250]
    .map((k, i) => week(`w${i + 1}`, k * 1000));
  assert.deepEqual(f.anomalies(clean), []);
});

test('a falling company is not one long anomaly', () => {
  // Every week is below the week before. None of them is unusual.
  const falling = [1200, 1150, 1100, 1050, 1000, 950, 900, 850]
    .map((k, i) => week(`w${i + 1}`, k * 1000));
  assert.deepEqual(f.anomalies(falling), []);
});

test('a line that fits only part of the series is not treated as the trend', () => {
  // Four points on a line and two far off it: a robust fit threads the four and
  // calls the other two anomalies. Counting every point instead keeps the
  // comparison honest.
  const points = [week('w1', 1000), week('w2', 1100), week('w3', 950),
                  week('w4', 1050), week('w5', 1020), week('w6', 980)];
  assert.deepEqual(f.anomalies(points), []);
});
