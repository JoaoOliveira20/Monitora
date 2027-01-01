import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Cpu } from "lucide-react";
import { EmptyState } from "@/components/telemetry/EmptyState";
import {
  formatDateTime,
  formatPercent,
  formatShortDateTime,
  formatTime,
} from "@/lib/formatters";

export interface HostMetricPoint {
  timestamp: string;
  cpuPercent: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
}

export interface HostMetricsChartProps {
  points: HostMetricPoint[];
  cpuThresholdPercent?: number;
  memoryThresholdPercent?: number;
  diskThresholdPercent?: number;
  windowHours?: number;
  height?: number;
}

interface TooltipPayloadItem {
  payload?: HostMetricPoint;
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
  const point = payload[0]?.payload;
  if (!point) {
    return null;
  }

  return (
    <div className="rounded-md border border-slate-400/20 bg-[#0b111d]/95 px-3 py-2 text-xs shadow-xl shadow-black/60 space-y-1">
      <div className="font-mono-tabular text-[11px] text-[#9fb0c8]">
        {formatDateTime(point.timestamp)}
      </div>
      <div className="flex items-center justify-between gap-5">
        <span className="flex items-center gap-1.5 text-[#7c92b0]">
          <span className="h-2 w-2 rounded-full bg-sky-400" />
          CPU
        </span>
        <span className="font-mono-tabular font-medium text-sky-300">
          {formatPercent(point.cpuPercent)}
        </span>
      </div>
      <div className="flex items-center justify-between gap-5">
        <span className="flex items-center gap-1.5 text-[#7c92b0]">
          <span className="h-2 w-2 rounded-full bg-violet-400" />
          RAM
        </span>
        <span className="font-mono-tabular font-medium text-violet-300">
          {formatPercent(point.memoryPercent)}
        </span>
      </div>
      <div className="flex items-center justify-between gap-5">
        <span className="flex items-center gap-1.5 text-[#7c92b0]">
          <span className="h-2 w-2 rounded-full bg-amber-400" />
          Disco
        </span>
        <span className="font-mono-tabular font-medium text-amber-300">
          {formatPercent(point.diskPercent)}
        </span>
      </div>
    </div>
  );
}

export function HostMetricsChart({
  points,
  cpuThresholdPercent,
  memoryThresholdPercent,
  diskThresholdPercent,
  windowHours = 24,
  height = 240,
}: HostMetricsChartProps) {
  if (points.length === 0) {
    return (
      <EmptyState
        compact
        icon={<Cpu className="h-4 w-4" />}
        title="Sem séries de CPU, RAM ou Disco neste período"
        description="Aguarde as próximas coletas do endpoint Prometheus / Node Exporter."
      />
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-slate-400/10 pb-2 text-[11px]">
        <span className="inline-flex items-center gap-1.5 text-[#cbd7e8]">
          <span className="h-2 w-2 rounded-full bg-sky-400" />
          CPU
          {cpuThresholdPercent !== undefined && (
            <span className="font-mono-tabular text-[#6c7f99]">
              (limite {cpuThresholdPercent}%)
            </span>
          )}
        </span>
        <span className="inline-flex items-center gap-1.5 text-[#cbd7e8]">
          <span className="h-2 w-2 rounded-full bg-violet-400" />
          RAM
          {memoryThresholdPercent !== undefined && (
            <span className="font-mono-tabular text-[#6c7f99]">
              (limite {memoryThresholdPercent}%)
            </span>
          )}
        </span>
        <span className="inline-flex items-center gap-1.5 text-[#cbd7e8]">
          <span className="h-2 w-2 rounded-full bg-amber-400" />
          Disco
          {diskThresholdPercent !== undefined && (
            <span className="font-mono-tabular text-[#6c7f99]">
              (limite {diskThresholdPercent}%)
            </span>
          )}
        </span>
      </div>

      <div style={{ width: "100%", height }}>
        <ResponsiveContainer width="100%" height="100%">
          <LineChart
            data={points}
            margin={{ top: 6, right: 8, left: -12, bottom: 0 }}
          >
            <CartesianGrid
              stroke="rgba(148, 163, 184, 0.08)"
              strokeDasharray="3 3"
              vertical={false}
            />
            <XAxis
              dataKey="timestamp"
              tickFormatter={(value: string) =>
                windowHours <= 24
                  ? formatTime(value).slice(0, 5)
                  : formatShortDateTime(value)
              }
              tick={{ fill: "#6c7f99", fontSize: 10 }}
              axisLine={{ stroke: "rgba(148, 163, 184, 0.12)" }}
              tickLine={false}
              minTickGap={34}
            />
            <YAxis
              domain={[0, 100]}
              tickFormatter={(value: number) => `${value}%`}
              tick={{ fill: "#6c7f99", fontSize: 10 }}
              axisLine={false}
              tickLine={false}
              width={44}
            />
            <Tooltip content={<CustomTooltip />} />
            {cpuThresholdPercent !== undefined && (
              <ReferenceLine
                y={cpuThresholdPercent}
                stroke="#38bdf8"
                strokeDasharray="4 4"
                strokeOpacity={0.5}
              />
            )}
            {memoryThresholdPercent !== undefined && (
              <ReferenceLine
                y={memoryThresholdPercent}
                stroke="#a78bfa"
                strokeDasharray="4 4"
                strokeOpacity={0.5}
              />
            )}
            {diskThresholdPercent !== undefined && (
              <ReferenceLine
                y={diskThresholdPercent}
                stroke="#f59e0b"
                strokeDasharray="4 4"
                strokeOpacity={0.5}
              />
            )}
            <Line
              type="monotone"
              dataKey="cpuPercent"
              stroke="#38bdf8"
              strokeWidth={1.75}
              dot={false}
              connectNulls
              isAnimationActive={false}
            />
            <Line
              type="monotone"
              dataKey="memoryPercent"
              stroke="#a78bfa"
              strokeWidth={1.75}
              dot={false}
              connectNulls
              isAnimationActive={false}
            />
            <Line
              type="monotone"
              dataKey="diskPercent"
              stroke="#f59e0b"
              strokeWidth={1.75}
              dot={false}
              connectNulls
              isAnimationActive={false}
            />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
