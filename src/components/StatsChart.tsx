import type { AdminStatsPoint, StatsPoint } from '../lib/types';
import { cn, formatBytes } from '../lib/utils';

type Point = Pick<StatsPoint, 'day' | 'label' | 'count' | 'views' | 'bytes'> &
  Partial<Pick<AdminStatsPoint, 'bandwidth'>>;

function Bars({
  values,
  color,
  labels,
  format,
}: {
  values: number[];
  color: string;
  labels: string[];
  format: (value: number) => string;
}) {
  const max = Math.max(1, ...values);
  return (
    <div className="mt-3">
      <div className="flex h-28 items-end gap-1.5" role="img" aria-label="Seven day chart">
        {values.map((value, index) => (
          <div key={index} className="group flex h-full flex-1 flex-col justify-end" title={`${labels[index]}: ${format(value)}`}>
            <span className="mb-1 text-center text-[9px] font-semibold tabular-nums text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100">
              {format(value)}
            </span>
            <div
              className="w-full rounded-t-[4px] transition-all"
              style={{
                height: `${Math.max(value > 0 ? 5 : 1, (value / max) * 100)}%`,
                background: value > 0 ? color : 'var(--secondary)',
                opacity: value > 0 ? 0.9 : 0.35,
              }}
            />
          </div>
        ))}
      </div>
      <div className="mt-2 flex gap-1.5">
        {labels.map((label, index) => (
          <span key={index} className="flex-1 text-center text-[9px] text-muted-foreground">{label}</span>
        ))}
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
      <Bars values={values} color={color} labels={labels} format={format} />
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
