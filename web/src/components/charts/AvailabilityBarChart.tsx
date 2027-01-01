import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { BarChart3 } from "lucide-react";
import { EmptyState } from "@/components/telemetry/EmptyState";
import { formatLatency, formatUptimePercent } from "@/lib/formatters";

export interface AvailabilitySeriesPoint {
  date: string;
  uptimePercent: number | null;
  avgLatencyMs?: number | null;
  totalChecks: number;
}

export interface AvailabilityBarChartProps {
  series: AvailabilitySeriesPoint[];
  height?: number;
}

interface ChartRow {
  date: string;
  shortDate: string;
  uptimePercent: number | null;
  displayValue: number;
  avgLatencyMs: number | null;
  totalChecks: number;
}

interface TooltipPayloadItem {
  payload?: ChartRow;
}

function resolveBarColor(row: ChartRow): string {
  if (row.totalChecks === 0 || row.uptimePercent === null) {
    return "rgba(100, 116, 139, 0.35)";
  }
  if (row.uptimePercent < 95) {
    return "#f43f5e";
  }
  if (row.uptimePercent < 100) {
    return "#f59e0b";
  }
  return "#10b981";
}

function CustomTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: TooltipPayloadItem[];
}) {
  if (!active || !payload || payload.length === 0) {
    return null;
  }
  const row = payload[0]?.payload;
  if (!row) {
    return null;
  }

  return (
    <div className="rounded-md border border-slate-400/20 bg-[#0b111d]/95 px-3 py-2 text-xs shadow-xl shadow-black/60 space-y-1">
      <div className="font-mono-tabular text-[11px] font-semibold text-[#e6edf7]">
        {row.date}
      </div>
      <div className="flex items-center justify-between gap-4">
        <span className="text-[#7c92b0]">Uptime</span>
        <span className="font-mono-tabular font-medium text-emerald-300">
          {formatUptimePercent(row.uptimePercent)}
        </span>
      </div>
      {row.avgLatencyMs !== null && (
        <div className="flex items-center justify-between gap-4">
          <span className="text-[#7c92b0]">Latência média</span>
          <span className="font-mono-tabular text-sky-300">
            {formatLatency(row.avgLatencyMs)}
          </span>
        </div>
      )}
      <div className="flex items-center justify-between gap-4">
        <span className="text-[#7c92b0]">Checagens</span>
        <span className="font-mono-tabular text-[#cbd7e8]">{row.totalChecks}</span>
      </div>
    </div>
  );
}

export function AvailabilityBarChart({
  series,
  height = 220,
}: AvailabilityBarChartProps) {
  if (series.length === 0) {
    return (
      <EmptyState
        compact
        icon={<BarChart3 className="h-4 w-4" />}
        title="Sem dados diários de disponibilidade"
        description="O histórico diário será preenchido conforme o Monitora acumular checagens."
      />
    );
  }

  const rows: ChartRow[] = series.map((item) => ({
    date: item.date,
    shortDate: item.date.slice(5),
    uptimePercent: item.uptimePercent,
    displayValue: item.uptimePercent ?? 0,
    avgLatencyMs: item.avgLatencyMs ?? null,
    totalChecks: item.totalChecks,
  }));

  return (
    <div style={{ width: "100%", height }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart
          data={rows}
          margin={{ top: 6, right: 8, left: -12, bottom: 0 }}
        >
          <CartesianGrid
            stroke="rgba(148, 163, 184, 0.08)"
            strokeDasharray="3 3"
            vertical={false}
          />
          <XAxis
            dataKey="shortDate"
            tick={{ fill: "#6c7f99", fontSize: 10 }}
            axisLine={{ stroke: "rgba(148, 163, 184, 0.12)" }}
            tickLine={false}
            minTickGap={18}
          />
          <YAxis
            domain={[0, 100]}
            tickFormatter={(value: number) => `${value}%`}
            tick={{ fill: "#6c7f99", fontSize: 10 }}
            axisLine={false}
            tickLine={false}
            width={44}
          />
          <Tooltip content={<CustomTooltip />} cursor={{ fill: "rgba(148, 163, 184, 0.06)" }} />
          <Bar dataKey="displayValue" radius={[3, 3, 0, 0]} maxBarSize={24} isAnimationActive={false}>
            {rows.map((row) => (
              <Cell key={row.date} fill={resolveBarColor(row)} />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
