import type { AdminStatsPoint, StatsPoint } from '../lib/types';
import { cn, formatBytes } from '../lib/utils';

type Point = Pick<StatsPoint, 'day' | 'label' | 'count' | 'views' | 'bytes'> &
  Partial<Pick<AdminStatsPoint, 'bandwidth'>>;

function LineGraph({
  id,
  values,
  color,
  labels,
  format,
}: {
  id: string;
  values: number[];
  color: string;
  labels: string[];
  format: (value: number) => string;
}) {
  const max = Math.max(1, ...values);
  const points = values.map((value, index) => {
    const x = values.length === 1 ? 50 : (index / (values.length - 1)) * 100;
    const y = 54 - (value / max) * 46;
    return { x, y, value };
  });
  const polyline = points.map((point) => `${point.x},${point.y}`).join(' ');
  const area = `M0,58 L${points.map((point) => `${point.x},${point.y}`).join(' L')} L100,58 Z`;
  const gradientId = `chart-line-${id.replace(/[^a-z0-9]/gi, '-')}`;
  return (
    <div className="mt-3">
      <svg viewBox="0 0 100 60" preserveAspectRatio="none" className="h-28 w-full overflow-visible" role="img" aria-label="Seven day trend">
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.32" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        {[14, 28, 42, 54].map((y) => (
          <line key={y} x1="0" x2="100" y1={y} y2={y} stroke="var(--border)" strokeWidth="0.35" strokeDasharray="1.5 1.5" opacity="0.65" />
        ))}
        <path d={area} fill={`url(#${gradientId})`} />
        <polyline points={polyline} fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        {points.map((point, index) => (
          <circle key={index} cx={point.x} cy={point.y} r="1.4" fill="var(--card)" stroke={color} strokeWidth="1.2" vectorEffect="non-scaling-stroke">
            <title>{`${labels[index]}: ${format(point.value)}`}</title>
          </circle>
        ))}
      </svg>
      <div className="mt-2 flex gap-1.5">
        {labels.map((label, index) => {
          const every = Math.max(1, Math.ceil(labels.length / 7));
          const visible = index === 0 || index === labels.length - 1 || index % every === 0;
          return <span key={index} className="flex-1 text-center text-[9px] text-muted-foreground">{visible ? label : ''}</span>;
        })}
      </div>
    </div>
  );
}


function Panel({
  title,
  total,
  values,
  labels,
  color,
  format,
  subtitle,
}: {
  title: string;
  total: string;
  values: number[];
  labels: string[];
  color: string;
  format: (value: number) => string;
  subtitle: string;
}) {
  return (
    <div className="rounded-xl border border-border/40 bg-input/15 p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-2xs font-bold uppercase tracking-[0.14em] text-muted-foreground">{title}</p>
          <p className="mt-1 text-lg font-semibold tracking-tight tabular-nums">{total}</p>
        </div>
        <span className={cn('size-2 rounded-full')} style={{ background: color }} />
      </div>
      <p className="mt-0.5 text-[10px] text-muted-foreground">{subtitle}</p>
      <LineGraph id={title} values={values} color={color} labels={labels} format={format} />
    </div>
  );
}

export function StatsChart({ series, bandwidth = false }: { series: Point[]; bandwidth?: boolean }) {
  const labels = series.map((point) => point.label);
  const countTotal = series.reduce((sum, point) => sum + point.count, 0);
  const viewTotal = series.reduce((sum, point) => sum + point.views, 0);
  const byteTotal = series.reduce((sum, point) => sum + point.bytes, 0);
  const bandwidthTotal = series.reduce((sum, point) => sum + (point.bandwidth || 0), 0);
  return (
    <div className={cn('grid gap-3', bandwidth ? 'sm:grid-cols-2 lg:grid-cols-4' : 'sm:grid-cols-3')}>
      <Panel title="Uploaded files" total={String(countTotal)} subtitle="Files added in the last seven days" values={series.map((point) => point.count)} labels={labels} color="var(--chart-1)" format={(value) => String(value)} />
      <Panel title="File views" total={String(viewTotal)} subtitle="Logged file opens in the last seven days" values={series.map((point) => point.views)} labels={labels} color="var(--chart-2)" format={(value) => String(value)} />
      <Panel title="Upload volume" total={formatBytes(byteTotal)} subtitle="New file bytes in the last seven days" values={series.map((point) => point.bytes)} labels={labels} color="var(--chart-4)" format={(value) => formatBytes(value)} />
      {bandwidth ? (
        <Panel title="Bandwidth served" total={formatBytes(bandwidthTotal)} subtitle="Logged bytes delivered in the last seven days" values={series.map((point) => point.bandwidth || 0)} labels={labels} color="var(--chart-3)" format={(value) => formatBytes(value)} />
      ) : null}
    </div>
  );
}
