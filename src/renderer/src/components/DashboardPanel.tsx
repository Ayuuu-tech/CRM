/**
 * The business at a glance — the Command Center's dashboard tab.
 *
 * FORM FIRST. Each block is the form its data's job asks for, not a chart for
 * the sake of one: headline figures are stat tiles (a one-bar bar chart is not a
 * chart); "which region is biggest" is ranked bars on a shared baseline; "how
 * much stock is left against its limit" is a meter list, one row per product.
 *
 * COLOR LAST, and almost none of it. The app's six accents fail a categorical
 * palette check against this surface (two of them are 9 ΔE apart — a reader with
 * full colour vision cannot tell them apart), so nothing here encodes identity by
 * hue. Magnitude is carried by bar LENGTH in a single hue; the only other colour
 * is the fixed status palette on the meters, and it never travels alone — every
 * status ships with a word.
 *
 * Inline SVG, like MemoryGraphPanel: a few dozen marks, no dependency, and DOM
 * hover for free. The figures come from `dashboard/dashboardData.ts`, which is
 * pure and tested; this file is only pixels.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { PixelPanel } from './PixelPanel';
import { PixelButton } from './PixelButton';
import {
  kpis, regionBars, pipelineBars, inventoryMeters, openDealCount,
  compactMoney, compactCount, sparkPoints,
  type DashboardInput, type Kpi, type Bar, type Meter, type Status, type Delta
} from './dashboard/dashboardData';

/** The one hue that carries magnitude. Lilac clears 3:1 on both surfaces, which
 *  the softer accents (mint, sky, lemon, peach) do not. */
const SERIES = 'var(--cth-lilac)';
const TRACK = 'var(--cth-cream-200)';
const GRID = 'var(--cth-ink-300)';

/** Fixed status palette — never themed, never reused as a series colour. */
const STATUS_COLOR: Record<Status, string> = {
  good: '#0ca30c',
  warning: '#fab219',
  critical: '#d03b3b'
};
const STATUS_WORD: Record<Status, string> = { good: 'healthy', warning: 'watch', critical: 'act now' };

type Forecast = NonNullable<Awaited<ReturnType<typeof window.cth.companyForecast>>>;

const EMPTY: DashboardInput = { weeks: [], regions: [], products: [], inventory: [], stages: [], openTickets: [] };

const label: React.CSSProperties = {
  fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '12px',
  color: 'var(--cth-ink-500)', textTransform: 'uppercase'
};
const figure: React.CSSProperties = {
  fontFamily: 'var(--cth-font-ui)', fontSize: 26, lineHeight: '30px',
  color: 'var(--cth-ink-900)'
};
const muted: React.CSSProperties = { fontSize: 12, lineHeight: '17px', color: 'var(--cth-ink-500)' };
const rowText: React.CSSProperties = { fontSize: 13, color: 'var(--cth-ink-900)' };
/** Columns of numbers line up; a headline figure does not want fixed widths. */
const tabular: React.CSSProperties = { fontVariantNumeric: 'tabular-nums' };

export interface DashboardPanelProps {
  /** Poll interval; the Activity tab's five seconds is the house cadence. */
  pollMs?: number;
}

export function DashboardPanel({ pollMs = 5000 }: DashboardPanelProps) {
  const [data, setData] = useState<DashboardInput>(EMPTY);
  const [asTable, setAsTable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number; lines: string[] } | null>(null);
  const [ahead, setAhead] = useState<Forecast | null>(null);

  const load = useCallback(async () => {
    try {
      const q = async <T,>(name: string): Promise<T[]> =>
        ((await window.cth.companyQuery(name)) as T[] | null) ?? [];
      const [weeks, regions, products, inventory, stages, openTickets] = await Promise.all([
        q<{ week: string; revenue: number }>('salesByWeek'),
        q<{ region: string; revenue: number; previousRevenue: number }>('salesByRegion'),
        q<{ product: string; units: number; revenue: number }>('salesByProduct'),
        q<DashboardInput['inventory'][number]>('inventory'),
        q<{ stage: string; deals: number; value: number }>('pipelineByStage'),
        q<DashboardInput['openTickets'][number]>('openTickets')
      ]);
      setData({ weeks, regions, products, inventory, stages, openTickets });
      // What happens next is computed in main (forecast.ts) — the same
      // arithmetic the watchers use, so the panel and the alerts never disagree.
      setAhead(await window.cth.companyForecast().catch(() => null));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'could not read the company data');
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), pollMs);
    return () => clearInterval(t);
  }, [load, pollMs]);

  const tiles = useMemo(() => kpis(data), [data]);
  const regions = useMemo(() => regionBars(data.regions), [data.regions]);
  const pipeline = useMemo(() => pipelineBars(data.stages), [data.stages]);
  const meters = useMemo(() => inventoryMeters(data.inventory, data.products), [data.inventory, data.products]);
  const deals = useMemo(() => openDealCount(data.stages), [data.stages]);

  const show = (e: React.MouseEvent, lines: string[]): void =>
    setTip({ x: e.clientX, y: e.clientY, lines });
  const hide = (): void => setTip(null);

  const hasAnything = data.weeks.length || data.regions.length || data.inventory.length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 2 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <span style={label}>The business right now</span>
        {/* A table view is not a fallback: it is how someone reads exact values,
            and how anyone who cannot use the chart reads it at all. */}
        <PixelButton size="sm" variant="secondary" onClick={() => setAsTable((v) => !v)}>
          {asTable ? 'charts' : 'table'}
        </PixelButton>
      </div>

      {error && <div style={{ ...muted, color: STATUS_COLOR.critical }}>{error}</div>}
      {!hasAnything && !error && (
        <div style={muted}>No company data yet — it appears as soon as the hive is open.</div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 }}>
        {tiles.map((t) => <Tile key={t.key} tile={t} subtitle={t.key === 'pipeline' ? `${deals} open` : undefined} />)}
      </div>

      {asTable ? (
        <Tables regions={regions} pipeline={pipeline} meters={meters} />
      ) : (
        <>
          <Card title="Revenue by region" note="this week, against last week">
            <BarList bars={regions} onHover={show} onLeave={hide}
              render={(b) => [`${b.label}: ${compactMoney(b.value)}`, (b as typeof regions[number]).delta.label]} />
          </Card>

          <Card title="Open pipeline by stage" note={`${deals} deals still open`}>
            <BarList bars={pipeline} onHover={show} onLeave={hide}
              render={(b) => [`${b.label}: ${compactMoney(b.value)}`, b.sub ?? '']} />
          </Card>

          <Card title="Stock against reorder point" note="worst first">
            <MeterList meters={meters} onHover={show} onLeave={hide} />
          </Card>

          {ahead && <WhatsNext ahead={ahead} />}
        </>
      )}

      {tip && (
        <div
          role="tooltip"
          style={{
            position: 'fixed', left: Math.min(tip.x + 12, window.innerWidth - 220), top: tip.y + 12,
            maxWidth: 210, padding: '6px 8px', background: 'var(--cth-cream-100)',
            boxShadow: 'inset 0 0 0 1px var(--cth-ink-300), var(--cth-shadow-hard)',
            fontFamily: 'var(--cth-font-ui)', fontSize: 12, lineHeight: '17px',
            color: 'var(--cth-ink-900)', pointerEvents: 'none', zIndex: 60
          }}
        >
          {tip.lines.filter(Boolean).map((l, i) => (
            <div key={i} style={i ? muted : undefined}>{l}</div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── pieces ──────────────────────────────────────────────────────────────────

/**
 * The forward-looking block. Every line here is a projection, so every line says
 * what it is built on — a forecast that hides its sample size is a guess wearing
 * a decimal point.
 */
function WhatsNext({ ahead }: { ahead: Forecast }) {
  const soon = ahead.stockouts.filter((s) => (s.days ?? 999) <= 21).slice(0, 3);
  const confident = ahead.revenue.trend.confidence !== 'low';
  return (
    <Card title="What happens next" note={`from ${ahead.weeks.length} ${ahead.weeks.length === 1 ? 'week' : 'weeks'} of history`}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <Line
          text={ahead.revenue.summary}
          note={confident
            ? `Next four weeks: ${ahead.revenue.values.map((v) => compactMoney(v)).join(' · ')}`
            : 'Too little history to project — this fills in as the weeks accumulate.'}
        />
        <Line text={ahead.pipeline.summary} note="Weighted by stage, not the raw open total." />
        {soon.map((s) => (
          <Line
            key={s.product}
            text={s.summary}
            note={s.date ? `Expected around ${s.date}.` : undefined}
            urgent={(s.days ?? 999) <= 7}
          />
        ))}
        {ahead.anomalies.slice(0, 2).map((a) => (
          <Line key={a.label} text={a.summary} note={`${a.score}× the usual variation.`} urgent={a.direction === 'below'} />
        ))}
      </div>
    </Card>
  );
}

function Line({ text, note, urgent }: { text: string; note?: string; urgent?: boolean }) {
  return (
    <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
      <span aria-hidden style={{
        width: 8, height: 8, marginTop: 6, flexShrink: 0,
        background: urgent ? STATUS_COLOR.critical : 'var(--cth-ink-300)'
      }} />
      <span style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
        <span style={rowText}>{text}</span>
        {note && <span style={muted}>{note}</span>}
      </span>
    </div>
  );
}

function Card({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <PixelPanel variant="inset" noPadding>
      <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
          <span style={label}>{title}</span>
          {note && <span style={muted}>{note}</span>}
        </div>
        {children}
      </div>
    </PixelPanel>
  );
}

function Tile({ tile, subtitle }: { tile: Kpi; subtitle?: string }) {
  const d = tile.delta;
  // Direction alone is not good or bad: a rise in revenue is good, a rise in
  // open tickets is not. The tile is told which way is up.
  const deltaColor = !d || d.pct === null || d.direction === 'flat'
    ? 'var(--cth-ink-500)'
    : (d.direction === 'up') === (tile.upIsGood !== false) ? STATUS_COLOR.good : STATUS_COLOR.critical;
  const spark = sparkPoints(tile.trend ?? []);

  return (
    <PixelPanel variant="inset" noPadding>
      <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
        <span style={{ ...label, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{tile.label}</span>
        <span style={figure}>{tile.value}</span>
        {d && <span style={{ fontSize: 12, lineHeight: '17px', color: deltaColor }}>{d.label}</span>}
        {subtitle && <span style={muted}>{subtitle}</span>}
        {tile.status && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--cth-ink-700)' }}>
            <span aria-hidden style={{ width: 8, height: 8, background: STATUS_COLOR[tile.status], flexShrink: 0 }} />
            {STATUS_WORD[tile.status]}
          </span>
        )}
        {spark.length > 1 && (
          <svg viewBox="0 0 100 24" width="100%" height={24} preserveAspectRatio="none" aria-hidden>
            <polyline
              points={spark.map((p) => `${p.x * 100},${2 + p.y * 20}`).join(' ')}
              fill="none" stroke={SERIES} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
        )}
      </div>
    </PixelPanel>
  );
}

interface HoverProps {
  onHover: (e: React.MouseEvent, lines: string[]) => void;
  onLeave: () => void;
}

/** Ranked bars on one baseline, one hue, value printed at the end of each row. */
function BarList<T extends Bar>({ bars, render, onHover, onLeave }: HoverProps & {
  bars: T[]; render: (b: T) => string[];
}) {
  if (!bars.length) return <div style={muted}>Nothing to show yet.</div>;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {bars.map((b) => (
        <div
          key={b.label}
          // The whole row is the hit target, not the 10px bar inside it.
          onMouseEnter={(e) => onHover(e, render(b))}
          onMouseMove={(e) => onHover(e, render(b))}
          onMouseLeave={onLeave}
          style={{ display: 'grid', gridTemplateColumns: '84px 1fr auto', alignItems: 'center', gap: 8, cursor: 'default' }}
        >
          <span style={{ ...rowText, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{b.label}</span>
          <div style={{ height: 10, background: TRACK, position: 'relative' }}>
            <div style={{
              position: 'absolute', inset: 0, width: `${b.ratio * 100}%`,
              background: SERIES, borderRadius: '0 3px 3px 0'
            }} />
          </div>
          <span style={{ ...rowText, ...tabular, color: 'var(--cth-ink-700)' }}>{compactMoney(b.value)}</span>
        </div>
      ))}
    </div>
  );
}

/** One row per product: name, a bar against its own limit, the figure, a word. */
function MeterList({ meters, onHover, onLeave }: HoverProps & { meters: Meter[] }) {
  if (!meters.length) return <div style={muted}>No products yet.</div>;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {meters.map((m) => (
        <div
          key={m.sku || m.product}
          onMouseEnter={(e) => onHover(e, [
            `${m.product}: ${compactCount(m.onHand)} units`,
            `Reorder point ${compactCount(m.reorderPoint)} · ${m.cover} days of cover`,
            m.action ?? 'Above its reorder point.'
          ])}
          onMouseMove={(e) => onHover(e, [
            `${m.product}: ${compactCount(m.onHand)} units`,
            `Reorder point ${compactCount(m.reorderPoint)} · ${m.cover} days of cover`,
            m.action ?? 'Above its reorder point.'
          ])}
          onMouseLeave={onLeave}
          style={{ display: 'flex', flexDirection: 'column', gap: 3, cursor: 'default' }}
        >
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
            <span style={rowText}>{m.product}</span>
            <span style={{ ...muted, ...tabular }}>
              {compactCount(m.onHand)} units · {m.cover} days
            </span>
          </div>
          <div style={{ height: 10, background: TRACK, position: 'relative' }}>
            <div style={{
              position: 'absolute', inset: 0, width: `${Math.max(m.ratio, 0.02) * 100}%`,
              background: STATUS_COLOR[m.status], borderRadius: '0 3px 3px 0'
            }} />
            {/* The limit this meter is read against, drawn as a hairline. */}
            <div style={{ position: 'absolute', top: -2, bottom: -2, left: '100%', width: 1, background: GRID }} />
          </div>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--cth-ink-700)' }}>
            <span aria-hidden style={{ width: 8, height: 8, background: STATUS_COLOR[m.status], flexShrink: 0 }} />
            {STATUS_WORD[m.status]}
            {m.action && <span style={muted}>· {m.action}</span>}
          </span>
        </div>
      ))}
    </div>
  );
}

function Tables({ regions, pipeline, meters }: {
  regions: (Bar & { delta: Delta })[]; pipeline: Bar[]; meters: Meter[];
}) {
  const th: React.CSSProperties = { ...label, textAlign: 'left', padding: '4px 8px 4px 0' };
  const td: React.CSSProperties = { ...rowText, ...tabular, padding: '3px 8px 3px 0', whiteSpace: 'nowrap' };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <Card title="Revenue by region">
        <table style={{ borderCollapse: 'collapse', width: '100%' }}>
          <thead><tr><th style={th}>Region</th><th style={th}>This week</th><th style={th}>Change</th></tr></thead>
          <tbody>
            {regions.map((r) => (
              <tr key={r.label}>
                <td style={{ ...td, fontVariantNumeric: 'normal' }}>{r.label}</td>
                <td style={td}>{compactMoney(r.value)}</td>
                <td style={td}>{r.delta.label}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <Card title="Open pipeline by stage">
        <table style={{ borderCollapse: 'collapse', width: '100%' }}>
          <thead><tr><th style={th}>Stage</th><th style={th}>Value</th><th style={th}>Deals</th></tr></thead>
          <tbody>
            {pipeline.map((p) => (
              <tr key={p.label}>
                <td style={{ ...td, fontVariantNumeric: 'normal' }}>{p.label}</td>
                <td style={td}>{compactMoney(p.value)}</td>
                <td style={td}>{p.sub}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <Card title="Stock">
        <table style={{ borderCollapse: 'collapse', width: '100%' }}>
          <thead><tr>
            <th style={th}>Product</th><th style={th}>On hand</th><th style={th}>Reorder at</th>
            <th style={th}>Cover</th><th style={th}>State</th>
          </tr></thead>
          <tbody>
            {meters.map((m) => (
              <tr key={m.sku || m.product}>
                <td style={{ ...td, fontVariantNumeric: 'normal' }}>{m.product}</td>
                <td style={td}>{compactCount(m.onHand)}</td>
                <td style={td}>{compactCount(m.reorderPoint)}</td>
                <td style={td}>{m.cover} days</td>
                <td style={{ ...td, fontVariantNumeric: 'normal' }}>{STATUS_WORD[m.status]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
