import * as React from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Activity } from "lucide-react";
import { EmptyState } from "@/components/telemetry/EmptyState";
import {
  formatDateTime,
  formatLatency,
  formatPercent,
  formatShortDateTime,
  formatTime,
} from "@/lib/formatters";

export interface LatencyChartPoint {
  timestamp: string;
  latencyMs: number;
  ok: boolean;
}

export interface LatencyAreaChartProps {
  points: LatencyChartPoint[];
  windowHours?: number;
  height?: number;
}

interface DotProps {
  cx?: number;
  cy?: number;
  payload?: LatencyChartPoint;
}

function CustomPointDot({ cx, cy, payload }: DotProps) {
  if (cx === undefined || cy === undefined || !payload || payload.ok) {
    return null;
  }
  return (
    <circle
      cx={cx}
      cy={cy}
      r={3.5}
      fill="#f43f5e"
      stroke="#0f1623"
      strokeWidth={1.5}
    />
  );
}

interface TooltipPayloadItem {
  payload?: LatencyChartPoint;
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
    <div className="rounded-md border border-slate-400/20 bg-[#0b111d]/95 px-3 py-2 text-xs shadow-xl shadow-black/60">
      <div className="font-mono-tabular text-[11px] text-[#9fb0c8]">
        {formatDateTime(point.timestamp)}
      </div>
      <div className="mt-1 flex items-center justify-between gap-4">
        <span className="text-[#7c92b0]">Latência</span>
        <span className="font-mono-tabular font-semibold text-sky-300">
          {formatLatency(point.latencyMs)}
        </span>
      </div>
      <div className="mt-0.5 flex items-center justify-between gap-4">
        <span className="text-[#7c92b0]">Resultado</span>
        <span
          className={
            point.ok
              ? "font-medium text-emerald-300"
              : "font-medium text-rose-300"
          }
        >
          {point.ok ? "Sucesso" : "Falha"}
        </span>
      </div>
    </div>
  );
}

export function LatencyAreaChart({
  points,
  windowHours = 24,
  height = 240,
}: LatencyAreaChartProps) {
  const gradientId = React.useId();

  const stats = React.useMemo(() => {
    if (points.length === 0) {
      return null;
    }
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    let okCount = 0;

    for (const point of points) {
      if (point.latencyMs < min) {
        min = point.latencyMs;
      }
      if (point.latencyMs > max) {
        max = point.latencyMs;
      }
      sum += point.latencyMs;
      if (point.ok) {
        okCount += 1;
      }
    }

    return {
      min,
      avg: sum / points.length,
      max,
      successRate: (okCount / points.length) * 100,
    };
  }, [points]);

  if (points.length === 0 || !stats) {
    return (
      <EmptyState
        compact
        icon={<Activity className="h-4 w-4" />}
        title="Sem amostras de latência neste período"
        description="As amostras aparecerão automaticamente assim que o agendador concluir novas checagens."
      />
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 border-b border-slate-400/10 pb-2.5 text-[11px]">
        <div className="flex items-center gap-1.5">
          <span className="text-[#6c7f99]">Mín</span>
          <span className="font-mono-tabular font-medium text-[#e6edf7]">
            {formatLatency(stats.min)}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-[#6c7f99]">Média</span>
          <span className="font-mono-tabular font-medium text-sky-300">
            {formatLatency(stats.avg)}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-[#6c7f99]">Máx</span>
          <span className="font-mono-tabular font-medium text-[#e6edf7]">
            {formatLatency(stats.max)}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-[#6c7f99]">Sucesso</span>
          <span
            className={
              stats.successRate >= 99
                ? "font-mono-tabular font-medium text-emerald-300"
                : stats.successRate >= 95
                  ? "font-mono-tabular font-medium text-amber-300"
                  : "font-mono-tabular font-medium text-rose-300"
            }
          >
            {formatPercent(stats.successRate, 1)}
          </span>
        </div>
        <div className="ml-auto font-mono-tabular text-[10px] text-[#6c7f99]">
          {points.length} amostras
        </div>
      </div>

      <div style={{ width: "100%", height }}>
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart
            data={points}
            margin={{ top: 6, right: 8, left: -12, bottom: 0 }}
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#38bdf8" stopOpacity={0.28} />
                <stop offset="95%" stopColor="#38bdf8" stopOpacity={0.01} />
              </linearGradient>
            </defs>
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
              tickFormatter={(value: number) => `${Math.round(value)}ms`}
              tick={{ fill: "#6c7f99", fontSize: 10 }}
              axisLine={false}
              tickLine={false}
              width={54}
            />
            <Tooltip content={<CustomTooltip />} />
            <Area
              type="monotone"
              dataKey="latencyMs"
              stroke="#38bdf8"
              strokeWidth={1.75}
              fill={`url(#${gradientId})`}
              dot={<CustomPointDot />}
              activeDot={{
                r: 4,
                fill: "#38bdf8",
                stroke: "#0f1623",
                strokeWidth: 2,
              }}
              isAnimationActive={false}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
