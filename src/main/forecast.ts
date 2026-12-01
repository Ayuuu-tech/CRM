/**
 * Forecasting and anomaly detection — what happens next, not just what is.
 *
 * Everything else in this app reports the present: this week's revenue, today's
 * stock, the open pipeline. A business runs on the next question — *when* does
 * this run out, *is* this week unusual, *will* we land the quarter — and that is
 * arithmetic, not judgement, so it belongs in code where it can be tested rather
 * than in a prompt where it can be improvised.
 *
 * Deliberately simple statistics, and deliberately honest about it:
 *  - a least-squares line over the weekly series, because a handful of weekly
 *    points cannot support anything more and pretending otherwise is how a
 *    forecast becomes a lie with a decimal point;
 *  - a robust z-score (median and MAD, not mean and standard deviation) for
 *    anomalies, because the mean is dragged by the very outlier being looked for;
 *  - every result carries a CONFIDENCE and a sample size, and anything built on
 *    too little history says so instead of answering.
 *
 * Runs in the Electron main process; no electron import, no dependencies.
 */

export type Confidence = 'low' | 'medium' | 'high';

export interface Point { label: string; value: number }

export interface Trend {
  /** Change per period, in the series' own units. */
  slope: number;
  /** Where the line sits at the first point. */
  intercept: number;
  /** 0–1; how much of the movement the line explains. */
  fit: number;
  direction: 'rising' | 'falling' | 'flat';
  /** How many points the line was drawn through. */
  samples: number;
  confidence: Confidence;
}

/** Least-squares line through the series, with its goodness of fit. */
export function trend(values: number[]): Trend {
  const ys = values.filter((v) => Number.isFinite(v));
  const n = ys.length;
  if (n < 2) {
    return { slope: 0, intercept: ys[0] ?? 0, fit: 0, direction: 'flat', samples: n, confidence: 'low' };
  }
  const xs = ys.map((_, i) => i);
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - meanX) * (ys[i] - meanY);
    den += (xs[i] - meanX) ** 2;
  }
  const slope = den === 0 ? 0 : num / den;
  const intercept = meanY - slope * meanX;

  // R²: how much of the variation the line accounts for. A flat series has no
  // variation to explain, so the fit is reported as 1 rather than 0/0.
  let ssRes = 0;
  let ssTot = 0;
  for (let i = 0; i < n; i++) {
    ssRes += (ys[i] - (intercept + slope * xs[i])) ** 2;
    ssTot += (ys[i] - meanY) ** 2;
  }
  const fit = ssTot === 0 ? 1 : Math.max(0, 1 - ssRes / ssTot);

  // "Flat" is relative to the level of the series: ±1% of the mean per period.
  const flatBand = Math.abs(meanY) * 0.01;
  const direction = slope > flatBand ? 'rising' : slope < -flatBand ? 'falling' : 'flat';

  return {
    slope, intercept, fit, direction, samples: n,
    confidence: n >= 8 && fit >= 0.6 ? 'high' : n >= 4 && fit >= 0.3 ? 'medium' : 'low'
  };
}

export interface Forecast {
  /** The projected values, oldest first. */
  values: number[];
  trend: Trend;
  /** Plain words for a brief or a card. */
  summary: string;
}

/** Project the next `periods` points by continuing the fitted line. */
export function forecast(values: number[], periods = 4): Forecast {
  const t = trend(values);
  const n = values.filter((v) => Number.isFinite(v)).length;
  const projected: number[] = [];
  for (let i = 0; i < periods; i++) {
    // Never project a negative quantity: revenue and units have a floor at zero,
    // and a line extended far enough always crosses it.
    projected.push(Math.max(0, t.intercept + t.slope * (n + i)));
  }
  const summary = n < 3
    ? `Not enough history to project — ${n} ${n === 1 ? 'period' : 'periods'} so far.`
    : t.direction === 'flat'
      ? `Holding steady; the next period looks like ${Math.round(projected[0]).toLocaleString('en-US')}.`
      : `${t.direction === 'rising' ? 'Rising' : 'Falling'} about ${Math.abs(Math.round(t.slope)).toLocaleString('en-US')} per period `
        + `(${t.confidence} confidence from ${n} periods).`;
  return { values: projected, trend: t, summary };
}

export interface Stockout {
  product: string;
  /** Days until it runs out at the current rate; null when it is not running out. */
  days: number | null;
  /** The date it runs out, YYYY-MM-DD, or null. */
  date: string | null;
  /** True when the trend says demand is growing, so the date is optimistic. */
  acceleratingDemand: boolean;
  summary: string;
}

/**
 * When does this product run out?
 *
 * Uses the trend in weekly units when there is enough history for one, and the
 * latest week's rate otherwise. A rising trend shortens the date, which is the
 * point: "six days at today's rate" is cold comfort if demand is climbing.
 */
export function stockoutDate(
  product: string,
  onHand: number,
  weeklyUnits: number[],
  now = Date.now()
): Stockout {
  const history = weeklyUnits.filter((v) => Number.isFinite(v) && v >= 0);
  const latest = history[history.length - 1] ?? 0;
  if (!(onHand > 0)) {
    return { product, days: 0, date: isoDay(now), acceleratingDemand: false, summary: `${product} is out of stock.` };
  }
  if (latest <= 0) {
    return { product, days: null, date: null, acceleratingDemand: false, summary: `${product} is not selling; no stockout to predict.` };
  }

  const t = trend(history);
  const accelerating = history.length >= 3 && t.direction === 'rising' && t.confidence !== 'low';

  // Walk forward a week at a time, spending the projected demand of each week.
  let remaining = onHand;
  let days = 0;
  for (let week = 0; week < 52 && remaining > 0; week++) {
    const demand = accelerating
      ? Math.max(0, t.intercept + t.slope * (history.length + week))
      : latest;
    const perDay = demand / 7;
    if (perDay <= 0) return { product, days: null, date: null, acceleratingDemand: accelerating, summary: `${product} is not selling; no stockout to predict.` };
    const daysThisWeek = Math.min(7, remaining / perDay);
    days += daysThisWeek;
    remaining -= daysThisWeek * perDay;
  }
  const rounded = Math.round(days * 10) / 10;
  return {
    product,
    days: rounded,
    date: isoDay(now + rounded * 86_400_000),
    acceleratingDemand: accelerating,
    summary: `${product} runs out in about ${rounded} days`
      + (accelerating ? ', sooner than the current rate suggests — demand is climbing.' : '.')
  };
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export interface Anomaly {
  label: string;
  value: number;
  /** Robust z-score: how many MADs from the median. */
  score: number;
  direction: 'above' | 'below';
  summary: string;
}

/**
 * Points that do not belong with the rest, by median absolute deviation.
 *
 * The mean and standard deviation are the obvious choice and the wrong one: a
 * single bad week drags both, so the outlier hides inside its own effect on the
 * threshold. The median and MAD do not move for one point, which is exactly the
 * property this needs.
 */
export function anomalies(points: Point[], threshold = 3): Anomaly[] {
  const values = points.map((p) => p.value).filter((v) => Number.isFinite(v));
  // Four points cannot establish what "normal" looks like; claiming otherwise
  // would flag ordinary variation on a brand-new company's first month.
  if (values.length < 5) return [];

  // Score against the TREND, not against the overall median.
  //
  // This matters in a growing company and it is not a refinement. Twelve weeks
  // climbing from 925k to 1,264k with one week collapsing to 852k: measured
  // against the median, the climb itself inflates the MAD until that collapse
  // scores 1.5 and gets reported as normal.
  //
  // But the line has to be one a single bad week cannot bend. Least squares is
  // not: fit it to five steady weeks and a final collapse and it tilts down onto
  // the collapse, predicts it, and hides it — the exact failure this function
  // exists to prevent, moved one level up. So the line here is Theil-Sen, whose
  // slope is a median of slopes and therefore unmoved by any one point. A flat
  // series is the degenerate case: slope zero, and this reduces to the median.
  // And the line is used only when it genuinely EXPLAINS the series.
  //
  // Fit a line to six weeks of ordinary noise and it will find some slope, and
  // the residuals around it will be smaller than the spread around the median —
  // at which point routine variation starts scoring like a crisis. A false alarm
  // is not the lesser failure here: an alert that fires on nothing teaches the
  // CEO to ignore the one that matters. So both readings are measured, and the
  // trend wins only when it shrinks the spread decisively.
  // Note which measure does which job. CHOOSING between the two readings uses a
  // mean, which every point votes in: a line that misses a third of the weeks is
  // not explaining the series, however neatly it threads the rest, and a median
  // here would let it claim it was. SCORING then uses the MAD, which no single
  // point can move — otherwise an outlier sets the threshold that is supposed to
  // catch it.
  const level = median(values);
  const line = robustLine(values);
  const residuals = values.map((v, i) => v - (line.intercept + line.slope * i));
  const midResidual = median(residuals);

  const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
  const flatFit = mean(values.map((v) => Math.abs(v - level)));
  const trendFit = mean(residuals.map((r) => Math.abs(r - midResidual)));

  const trending = trendFit < flatFit * 0.6;
  const expected = (i: number): number => (trending ? line.intercept + line.slope * i : level);
  const mad = trending
    ? median(residuals.map((r) => Math.abs(r - midResidual)))
    : median(values.map((v) => Math.abs(v - level)));

  // Two regimes, because one formula cannot serve both.
  //
  // Normally: scale by the MAD of the residuals, which one outlier cannot move
  // (0.6745 makes it comparable to a standard deviation on normal data).
  //
  // But a series that sits exactly on its line has a MAD of zero — five
  // identical weeks and one collapse — and scaling anything by zero either
  // divides by it or, if you scale by the lone deviation instead, defines that
  // deviation as normal and hides it. With a baseline that steady the honest
  // rule is proportional to the usual LEVEL: more than a tenth off is unusual,
  // and the score says by how much.
  const scale = mad > 0
    ? mad / 0.6745
    : Math.abs(level) * 0.1;
  if (!(scale > 0)) return [];                      // every point identical, or all zero

  return points
    .map((p, i) => {
      // "Normal" is what this point should have been: where the line says it
      // belonged. Saying that out loud is the difference between "852,000
      // against a usual 1,094,000" — true, and confusing in a growing company —
      // and "852,000 against an expected 1,100,000".
      const norm = expected(i);
      const score = Math.abs(p.value - norm) / scale;
      const above = p.value >= norm;
      return {
        label: p.label,
        value: p.value,
        score: Math.round(score * 10) / 10,
        direction: (above ? 'above' : 'below') as 'above' | 'below',
        summary: `${p.label} is ${above ? 'well above' : 'well below'} `
          + `${trending ? 'the trend' : 'normal'} `
          + `(${Math.round(p.value).toLocaleString('en-US')} against `
          + `${trending ? 'an expected' : 'a usual'} ${Math.round(norm).toLocaleString('en-US')}).`
      };
    })
    .filter((a) => a.score >= threshold)
    .sort((a, b) => b.score - a.score);
}

/**
 * A line through the points that no single point can tilt (Theil-Sen).
 *
 * The slope is the median of the slopes between every pair, so an outlier
 * contributes a handful of extreme pairwise slopes and the median ignores them.
 * The intercept is then the median offset from that slope. O(n^2) in the number
 * of points, which for weeks of history is nothing.
 */
function robustLine(values: number[]): { slope: number; intercept: number } {
  const slopes: number[] = [];
  for (let i = 0; i < values.length; i++) {
    for (let j = i + 1; j < values.length; j++) {
      slopes.push((values[j] - values[i]) / (j - i));
    }
  }
  if (!slopes.length) return { slope: 0, intercept: values[0] ?? 0 };
  const slope = median(slopes);
  return { slope, intercept: median(values.map((v, i) => v - slope * i)) };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface PipelineForecast {
  /** Weighted by the usual chance of each stage closing. */
  expectedUsd: number;
  /** The raw total, for contrast — never the number to plan with. */
  openUsd: number;
  summary: string;
}

/** Stage-weighted pipeline: what the open deals are actually worth. */
export function pipelineForecast(
  stages: { stage: string; value: number }[],
  weights: Record<string, number> = { qualified: 0.2, proposal: 0.4, negotiation: 0.7 }
): PipelineForecast {
  let expected = 0;
  let open = 0;
  for (const s of stages) {
    const key = (s.stage || '').toLowerCase();
    if (/^(won|lost)$/.test(key)) continue;
    const value = Number(s.value) || 0;
    open += value;
    // An unknown stage is counted at a deliberately pessimistic weight rather
    // than at full value: an unrecognised label must never inflate a forecast.
    expected += value * (weights[key] ?? 0.2);
  }
  return {
    expectedUsd: Math.round(expected),
    openUsd: Math.round(open),
    summary: `Of ${Math.round(open).toLocaleString('en-US')} open, about `
      + `${Math.round(expected).toLocaleString('en-US')} is likely to close.`
  };
}
