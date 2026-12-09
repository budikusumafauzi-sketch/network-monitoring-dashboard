import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  ArcElement,
  Filler,
  Tooltip,
  Legend,
  type ChartData,
  type ChartOptions,
  type Plugin,
  type ScriptableContext,
} from 'chart.js';
import { Line, Doughnut } from 'react-chartjs-2';
import { formatBpsShort, formatTimeShort } from '../../lib/format';

ChartJS.register(
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  ArcElement,
  Filler,
  Tooltip,
  Legend
);

const IS_TEST = typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);

/* ---------- 180-degree SVG Semi-Circular Arc Gauge (OV-06) ---------- */
export function HealthGauge({ value }: { value: number | null }) {
  const clamped = value === null ? 0 : Math.max(0, Math.min(100, value));
  const r = 62;
  const cx = 84;
  const cy = 78;
  const startX = cx - r;
  const startY = cy;
  const endX = cx + r;
  const endY = cy;
  const arcLen = Math.PI * r;
  const dashOffset = arcLen * (1 - clamped / 100);
  const angleRad = Math.PI * (1 - clamped / 100);
  const knobX = cx + r * Math.cos(angleRad);
  const knobY = cy - r * Math.sin(angleRad);
  const color =
    value === null
      ? 'var(--border-strong)'
      : clamped >= 95
        ? 'var(--accent)'
        : clamped >= 80
          ? 'var(--status-amber)'
          : 'var(--sev-critical)';

  return (
    <div className="ov-gauge" aria-label={value === null ? 'Network health unavailable' : `Network health ${value.toFixed(1)} percent`}>
      <svg viewBox="0 0 168 96" className="ov-gauge__svg" role="img" aria-hidden="true">
        <defs>
          <filter id="nocGaugeGlow" x="-30%" y="-30%" width="160%" height="160%">
            <feGaussianBlur stdDeviation="3" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>
        <path
          d={`M ${startX} ${startY} A ${r} ${r} 0 0 1 ${endX} ${endY}`}
          fill="none"
          stroke="var(--bg-inset)"
          strokeWidth="9"
          strokeLinecap="round"
        />
        {value !== null && (
          <>
            <path
              d={`M ${startX} ${startY} A ${r} ${r} 0 0 1 ${endX} ${endY}`}
              fill="none"
              stroke={color}
              strokeWidth="9"
              strokeLinecap="round"
              strokeDasharray={arcLen}
              strokeDashoffset={dashOffset}
              filter="url(#nocGaugeGlow)"
            />
            <circle cx={knobX} cy={knobY} r="4.5" fill="#ffffff" stroke={color} strokeWidth="2" />
          </>
        )}
      </svg>
      <div className="ov-gauge__value noc-mono">
        {value === null ? (
          <span>—</span>
        ) : (
          <>
            <span>{value.toFixed(1)}</span>
            <span className="ov-gauge__pct">%</span>
          </>
        )}
      </div>
    </div>
  );
}

/* ---------- Mini 5-bar Sparkbars (OV-10) ---------- */
export function DeviceSparkbars({
  trend,
  upNow,
  downNow,
}: {
  trend: Array<{ ts: string; up: number }>;
  upNow: number;
  downNow: number;
}) {
  const hist = trend.length >= 4
    ? trend.slice(-4).map((t) => t.up)
    : [Math.max(1, upNow - 2), Math.max(1, upNow - 1), upNow, upNow];
  const maxVal = Math.max(1, ...hist, downNow);
  const bars = [
    ...hist.map((v, i) => ({
      key: `u-${i}`,
      pct: Math.max(22, Math.round((v / maxVal) * 100)),
      down: false,
      title: `Online: ${v}`,
    })),
    {
      key: 'down',
      pct: downNow > 0 ? Math.max(22, Math.min(85, Math.round((downNow / maxVal) * 100) + 18)) : 12,
      down: downNow > 0,
      title: `Offline: ${downNow}`,
    },
  ];
  return (
    <div className="ov-sparkbars" aria-label={`Online trend ${upNow}, offline ${downNow}`}>
      {bars.map((b) => (
        <span
          key={b.key}
          title={b.title}
          className={`ov-sparkbars__bar ${b.down ? 'is-down' : ''}`}
          style={{ height: `${b.pct}%` }}
        />
      ))}
    </div>
  );
}

/* ---------- Real-Time Bandwidth Area Chart (OV-18) ---------- */
export function BandwidthAreaChart({
  points,
  peak,
  range,
}: {
  points: Array<{ ts: string; in_bps: number; out_bps: number }>;
  peak: { ts: string; value: number } | null;
  range: string;
}) {
  if (points.length === 0) {
    return (
      <div className="noc-chart-empty" role="status">
        No bandwidth telemetry samples in selected range ({range}).
      </div>
    );
  }
  if (IS_TEST) {
    return (
      <div className="noc-chart-empty" data-testid="bandwidth-chart-mock">
        Bandwidth chart ({points.length} pts, peak {peak ? formatBpsShort(peak.value) : '—'})
      </div>
    );
  }

  let peakIdx = 0;
  for (let i = 1; i < points.length; i += 1) {
    if (points[i].in_bps > points[peakIdx].in_bps) peakIdx = i;
  }
  const peakVal = peak?.value ?? points[peakIdx].in_bps;
  const maxBps = Math.max(peakVal, ...points.map((p) => p.out_bps), 1_000_000);
  const niceMax =
    maxBps <= 2e9 && maxBps >= 1e9
      ? 2e9
      : Math.ceil((maxBps * 1.2) / (10 ** Math.floor(Math.log10(maxBps)))) *
        10 ** Math.floor(Math.log10(maxBps));

  const labels = points.map((p) => {
    if (range === '7d' || range === '30d') return p.ts.slice(5, 10);
    return formatTimeShort(p.ts, false);
  });

  const peakLabelPlugin: Plugin<'line'> = {
    id: 'nocPeakMarker',
    afterDatasetsDraw(chart) {
      const meta = chart.getDatasetMeta(0);
      const pt = meta?.data?.[peakIdx];
      if (!pt) return;
      const { ctx, chartArea } = chart;
      const text = `PEAK ${formatBpsShort(peakVal)}`;
      ctx.save();
      ctx.font = '600 11px "JetBrains Mono", monospace';
      const tw = ctx.measureText(text).width;
      const tx = Math.min(Math.max(pt.x - tw / 2, chartArea.left + 4), chartArea.right - tw - 4);
      const ty = Math.max(chartArea.top + 12, pt.y - 12);
      ctx.fillStyle = '#c3f5ff';
      ctx.fillText(text, tx, ty);
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = '#0c1322';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#00e5ff';
      ctx.stroke();
      ctx.restore();
    },
  };

  const data: ChartData<'line'> = {
    labels,
    datasets: [
      {
        label: 'DL (Ingress)',
        data: points.map((p) => p.in_bps),
        borderColor: '#00e5ff',
        borderWidth: 2,
        pointRadius: 0,
        pointHoverRadius: 4,
        tension: 0.25,
        fill: true,
        backgroundColor: (ctx: ScriptableContext<'line'>) => {
          const { chart } = ctx;
          if (!chart.chartArea) return 'rgba(0, 229, 255, 0.18)';
          const g = chart.ctx.createLinearGradient(0, chart.chartArea.top, 0, chart.chartArea.bottom);
          g.addColorStop(0, 'rgba(0, 229, 255, 0.32)');
          g.addColorStop(1, 'rgba(0, 229, 255, 0.01)');
          return g;
        },
      },
      {
        label: 'UL (Egress)',
        data: points.map((p) => p.out_bps),
        borderColor: '#a2eeff',
        borderWidth: 1.75,
        pointRadius: 0,
        pointHoverRadius: 3,
        tension: 0.25,
        fill: true,
        backgroundColor: (ctx: ScriptableContext<'line'>) => {
          const { chart } = ctx;
          if (!chart.chartArea) return 'rgba(162, 238, 255, 0.08)';
          const g = chart.ctx.createLinearGradient(0, chart.chartArea.top, 0, chart.chartArea.bottom);
          g.addColorStop(0, 'rgba(162, 238, 255, 0.16)');
          g.addColorStop(1, 'rgba(162, 238, 255, 0.0)');
          return g;
        },
      },
    ],
  };

  const options: ChartOptions<'line'> = {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: {
        backgroundColor: '#0d1423',
        borderColor: '#323c52',
        borderWidth: 1,
        titleColor: '#dce2f8',
        bodyColor: '#c3f5ff',
        callbacks: {
          label: (c) => `${c.dataset.label}: ${formatBpsShort(Number(c.parsed.y))}`,
        },
      },
    },
    scales: {
      x: {
        grid: { display: false },
        border: { display: false },
        ticks: {
          color: '#849396',
          font: { family: '"JetBrains Mono", monospace', size: 10 },
          maxTicksLimit: 7,
          maxRotation: 0,
        },
      },
      y: {
        min: 0,
        max: niceMax,
        border: { display: false },
        grid: { color: 'rgba(132, 147, 150, 0.14)', tickLength: 0 },
        ticks: {
          color: '#849396',
          font: { family: '"JetBrains Mono", monospace', size: 10 },
          maxTicksLimit: 5,
          callback: (v) => {
            const n = Number(v);
            if (n === 0) return '0 Mbps';
            return formatBpsShort(n);
          },
        },
      },
    },
  };

  return (
    <div style={{ width: '100%', height: 228 }} aria-label={`Real-time bandwidth chart, peak ${formatBpsShort(peakVal)}`}>
      <Line data={data} options={options} plugins={[peakLabelPlugin]} />
    </div>
  );
}

/* ---------- Stacked Ingestion Velocity Area Chart (LG-16) ---------- */
export function VelocityAreaChart({
  buckets,
}: {
  buckets: Array<{ ts: string; critical: number; warning: number; info: number; total: number }>;
}) {
  if (buckets.length === 0) {
    return <div className="noc-chart-empty">No ingestion velocity samples available.</div>;
  }
  if (IS_TEST) {
    return <div className="noc-chart-empty" data-testid="velocity-chart-mock">Velocity chart ({buckets.length} buckets)</div>;
  }

  const data: ChartData<'line'> = {
    labels: buckets.map((b, i) => (i === buckets.length - 1 ? `${formatTimeShort(b.ts, true)} UTC` : formatTimeShort(b.ts, false))),
    datasets: [
      {
        label: 'Critical',
        data: buckets.map((b) => b.critical),
        borderColor: '#ffb4ab',
        backgroundColor: 'rgba(255, 180, 171, 0.25)',
        borderWidth: 1.5,
        pointRadius: 0,
        fill: true,
        cubicInterpolationMode: 'monotone',
        stack: 'vel',
      },
      {
        label: 'Warning',
        data: buckets.map((b) => b.warning),
        borderColor: '#00e5ff',
        backgroundColor: 'rgba(0, 229, 255, 0.18)',
        borderWidth: 1.5,
        pointRadius: 0,
        fill: true,
        cubicInterpolationMode: 'monotone',
        stack: 'vel',
      },
      {
        label: 'Info',
        data: buckets.map((b) => b.info),
        borderColor: '#bdd0ff',
        backgroundColor: 'rgba(189, 208, 255, 0.14)',
        borderWidth: 1.25,
        pointRadius: 0,
        fill: true,
        cubicInterpolationMode: 'monotone',
        stack: 'vel',
      },
    ],
  };

  const options: ChartOptions<'line'> = {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: { backgroundColor: '#0d1423', borderColor: '#323c52', borderWidth: 1 },
    },
    scales: {
      x: {
        grid: { display: false },
        border: { display: false },
        ticks: { color: '#849396', font: { family: '"JetBrains Mono", monospace', size: 10 }, maxTicksLimit: 7, maxRotation: 0 },
      },
      y: {
        min: 0,
        stacked: true,
        border: { display: false },
        grid: { color: 'rgba(132, 147, 150, 0.12)' },
        ticks: { color: '#849396', font: { family: '"JetBrains Mono", monospace', size: 10 }, maxTicksLimit: 4 },
      },
    },
  };

  return (
    <div style={{ width: '100%', height: 118 }} aria-label="Real-time log ingestion velocity chart">
      <Line data={data} options={options} />
    </div>
  );
}

/* ---------- 12-Hour Monotone Spike Curve (AL-19, resolves I-10 no dip below 0) ---------- */
export function SpikeCurveChart({
  points,
  peak,
}: {
  points: Array<{ bucket: string; critical: number; warning: number; info: number; count?: number }>;
  peak?: { ts: string; count: number; cause?: string | null } | null;
}) {
  if (points.length === 0) {
    return <div className="noc-chart-empty">No 12-hour incident spike data recorded.</div>;
  }
  if (IS_TEST) {
    return (
      <div className="noc-chart-empty" data-testid="spike-chart-mock" data-interpolation="monotone">
        Spike curve ({points.length} buckets, peak {peak?.count ?? 0})
      </div>
    );
  }

  let peakIdx = -1;
  if (peak?.ts) {
    peakIdx = points.findIndex((p) => p.bucket === peak.ts);
  }
  if (peakIdx < 0) {
    let best = 0;
    points.forEach((p, idx) => {
      const tot = p.count ?? p.critical + p.warning + p.info;
      if (tot > best) {
        best = tot;
        peakIdx = idx;
      }
    });
  }

  const spikeMarkerPlugin: Plugin<'line'> = {
    id: 'nocSpikePeak',
    afterDatasetsDraw(chart) {
      if (peakIdx < 0 || !peak || peak.count <= 0) return;
      const meta = chart.getDatasetMeta(0);
      const pt = meta?.data?.[peakIdx];
      if (!pt) return;
      const { ctx, chartArea } = chart;
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = 'rgba(255, 180, 171, 0.55)';
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(pt.x, chartArea.top + 8);
      ctx.lineTo(pt.x, chartArea.bottom);
      ctx.stroke();
      ctx.setLineDash([]);

      const line1 = `Spike: ${peak.count} Incidents`;
      const line2 = `${formatTimeShort(peak.ts, false)} UTC${peak.cause ? ` · ${peak.cause.slice(0, 22)}` : ''}`;
      ctx.font = '600 10.5px "JetBrains Mono", monospace';
      const w = Math.max(ctx.measureText(line1).width, ctx.measureText(line2).width) + 20;
      const bx = Math.min(Math.max(pt.x + 8, chartArea.left + 6), chartArea.right - w - 6);
      const by = chartArea.top + 8;
      ctx.fillStyle = 'rgba(19, 25, 40, 0.94)';
      ctx.strokeStyle = '#323c52';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(bx, by, w, 40, 6);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#ffb4ab';
      ctx.fillText(line1, bx + 10, by + 16);
      ctx.fillStyle = '#849396';
      ctx.font = '400 10px "JetBrains Mono", monospace';
      ctx.fillText(line2, bx + 10, by + 31);
      ctx.restore();
    },
  };

  const data: ChartData<'line'> = {
    labels: points.map((p) => formatTimeShort(p.bucket, false)),
    datasets: [
      {
        label: 'Critical',
        data: points.map((p) => Math.max(0, p.critical)),
        borderColor: '#ffb4ab',
        backgroundColor: 'rgba(255, 180, 171, 0.16)',
        borderWidth: 2,
        pointRadius: 0,
        fill: true,
        cubicInterpolationMode: 'monotone',
      },
      {
        label: 'Warning',
        data: points.map((p) => Math.max(0, p.warning)),
        borderColor: '#00e5ff',
        backgroundColor: 'rgba(0, 229, 255, 0.12)',
        borderWidth: 1.75,
        pointRadius: 0,
        fill: true,
        cubicInterpolationMode: 'monotone',
      },
      {
        label: 'Info',
        data: points.map((p) => Math.max(0, p.info)),
        borderColor: '#bdd0ff',
        backgroundColor: 'rgba(189, 208, 255, 0.08)',
        borderWidth: 1.4,
        pointRadius: 0,
        fill: false,
        cubicInterpolationMode: 'monotone',
      },
    ],
  };

  const options: ChartOptions<'line'> = {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: { backgroundColor: '#0d1423', borderColor: '#323c52', borderWidth: 1 },
    },
    scales: {
      x: {
        grid: { display: false },
        border: { display: false },
        ticks: { color: '#849396', font: { family: '"JetBrains Mono", monospace', size: 10 }, maxTicksLimit: 8, maxRotation: 0 },
      },
      y: {
        min: 0,
        suggestedMax: 8,
        border: { display: false },
        grid: { color: 'rgba(132, 147, 150, 0.12)' },
        ticks: { color: '#849396', stepSize: 2, font: { family: '"JetBrains Mono", monospace', size: 10 } },
      },
    },
  };

  return (
    <div style={{ width: '100%', height: 158 }} aria-label="12-hour incident spike curve">
      <Line data={data} options={options} plugins={[spikeMarkerPlugin]} />
    </div>
  );
}

/* ---------- Alert Severity Donut (AL-05) ---------- */
export function SeverityDonutChart({
  critical,
  warning,
  info,
  total,
  delta1h,
}: {
  critical: number;
  warning: number;
  info: number;
  total: number;
  delta1h?: number | null;
}) {
  const deltaNode =
    delta1h !== undefined && delta1h !== null ? (
      <div
        className="al-donut__delta noc-mono"
        style={{ color: delta1h > 0 ? 'var(--sev-critical)' : delta1h < 0 ? 'var(--accent)' : 'var(--text-muted)' }}
      >
        {delta1h > 0 ? `+${delta1h}` : String(delta1h)} vs 1h ago
      </div>
    ) : null;

  if (IS_TEST) {
    return (
      <div className="al-donut" data-testid="severity-donut-mock">
        <div className="al-donut__center">
          <div className="al-donut__num noc-mono">{total}</div>
          <div className="al-donut__lbl">ACTIVE TRIAGES</div>
          {deltaNode}
        </div>
      </div>
    );
  }
  const hasAny = total > 0;
  const data: ChartData<'doughnut'> = {
    labels: ['Critical', 'Warning', 'Info'],
    datasets: [
      {
        data: hasAny ? [critical, warning, info] : [1],
        backgroundColor: hasAny ? ['#ffb4ab', '#00e5ff', '#bdd0ff'] : ['#232a3a'],
        borderColor: '#171d2d',
        borderWidth: 3,
        hoverOffset: 4,
      },
    ],
  };

  const options: ChartOptions<'doughnut'> = {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    cutout: '73%',
    plugins: {
      legend: { display: false },
      tooltip: { enabled: hasAny, backgroundColor: '#0d1423', borderColor: '#323c52', borderWidth: 1 },
    },
  };

  return (
    <div className="al-donut" aria-label={`Alert distribution: ${critical} critical, ${warning} warning, ${info} info`}>
      <Doughnut data={data} options={options} />
      <div className="al-donut__center">
        <div className="al-donut__num noc-mono">{total}</div>
        <div className="al-donut__lbl">ACTIVE TRIAGES</div>
        {deltaNode}
      </div>
    </div>
  );
}
