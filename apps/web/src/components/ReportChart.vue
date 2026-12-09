<script setup lang="ts">
import { BarChart, LineChart, PieChart } from "echarts/charts";
import { GridComponent, LegendComponent, TooltipComponent } from "echarts/components";
import { init, use, type ECharts, type EChartsCoreOption } from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { ChartWidget, WidgetData } from "../lib/api.ts";
import { formatDate, formatValue } from "../lib/format.ts";
import { isDark } from "../lib/state.ts";

use([BarChart, LineChart, PieChart, GridComponent, LegendComponent, TooltipComponent, CanvasRenderer]);

/**
 * One report chart, drawn with ECharts from DBober's chart tokens.
 * Series colours follow the series (fixed slot order), never the rank.
 */
const props = defineProps<{ widget: ChartWidget; data: WidgetData }>();
const host = ref<HTMLDivElement>();
let chart: ECharts | undefined;
let observer: ResizeObserver | undefined;

const MAX_SERIES = 8;

function css(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function num(v: unknown) {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function label(v: unknown) {
  if (v == null) return "(none)";
  return /^\d{4}-\d{2}-\d{2}/.test(String(v)) ? formatDate(v) : String(v);
}

/** Series as { name, values[] } aligned with categories. Long data (a series column) is pivoted. */
function shape() {
  const w = props.widget;
  const idx = (name: string) => props.data.fields.findIndex((f) => f.name === name);
  const xi = idx(w.x);
  const categories: string[] = [];
  const seen = new Map<string, number>();
  for (const row of props.data.rows) {
    const c = label(row[xi]);
    if (!seen.has(c)) {
      seen.set(c, categories.length);
      categories.push(c);
    }
  }
  let series: { name: string; values: (number | null)[] }[];
  if (w.series) {
    const si = idx(w.series);
    const yi = idx(w.y[0]!);
    const totals = new Map<string, number>();
    for (const row of props.data.rows) totals.set(label(row[si]), (totals.get(label(row[si])) ?? 0) + (num(row[yi]) ?? 0));
    // Keep the first series in order of appearance; anything past the cap folds into "Other".
    const names = [...totals.keys()];
    const kept = new Set(names.length > MAX_SERIES ? names.slice(0, MAX_SERIES - 1) : names);
    const byName = new Map<string, (number | null)[]>();
    for (const row of props.data.rows) {
      const raw = label(row[si]);
      const name = kept.has(raw) ? raw : "Other";
      if (!byName.has(name)) byName.set(name, categories.map(() => null));
      const values = byName.get(name)!;
      const ci = seen.get(label(row[xi]))!;
      values[ci] = (values[ci] ?? 0) + (num(row[yi]) ?? 0);
    }
    series = [...byName.entries()].map(([name, values]) => ({ name, values }));
  } else {
    series = w.y.slice(0, MAX_SERIES).map((name) => {
      const yi = idx(name);
      const values = categories.map(() => null as number | null);
      for (const row of props.data.rows) values[seen.get(label(row[xi]))!] = num(row[yi]);
      return { name, values };
    });
  }
  return { categories, series };
}

function option(): EChartsCoreOption {
  const w = props.widget;
  const colors = Array.from({ length: 8 }, (_, i) => css(`--chart-${i + 1}`));
  const text = css("--color-text");
  const muted = css("--color-text-muted");
  const border = css("--color-border");
  const surface = css("--color-surface");
  const font = css("--font-ui");
  const fmt = (v: unknown) => formatValue(v, w.format ?? "number", w.currency);
  const fmtAxis = (v: unknown) => formatValue(v, w.format ?? "number", w.currency, true);
  const { categories, series } = shape();
  const tooltip = {
    backgroundColor: surface,
    borderColor: border,
    textStyle: { color: text, fontFamily: font, fontSize: 12 },
    extraCssText: "box-shadow: var(--shadow-md); border-radius: 6px;",
    valueFormatter: fmt,
  };
  const legend = series.length > 1 || w.kind === "pie" || w.kind === "donut" ? { top: 0, left: 0, icon: "roundRect", itemWidth: 10, itemHeight: 10, textStyle: { color: muted, fontFamily: font } } : undefined;

  if (w.kind === "pie" || w.kind === "donut") {
    const s = series[0];
    const data = categories.map((name, i) => ({ name, value: s?.values[i] ?? 0 }));
    return {
      color: colors,
      textStyle: { fontFamily: font },
      tooltip: { ...tooltip, trigger: "item" },
      legend: data.length > 6 ? { ...legend, type: "scroll" } : legend,
      series: [
        {
          type: "pie",
          radius: w.kind === "donut" ? ["52%", "76%"] : ["0%", "76%"],
          center: ["50%", "56%"],
          itemStyle: { borderColor: surface, borderWidth: 2, borderRadius: 4 },
          // The legend names the slices; labels carry the share, so nothing gets cut off in a narrow widget.
          label: {
            show: data.length <= 8,
            color: muted,
            overflow: "none",
            edgeDistance: 4,
            formatter: (p: { percent?: number }) => `${Math.round(p.percent ?? 0)}%`,
          },
          labelLine: { lineStyle: { color: border } },
          data,
        },
      ],
    };
  }

  const horizontal = w.kind === "bar" && w.horizontal;
  const valueAxis = {
    type: "value",
    axisLabel: { color: muted, formatter: fmtAxis },
    splitLine: { lineStyle: { color: border } },
    axisLine: { show: false },
  };
  const categoryAxis = {
    type: "category",
    data: categories,
    axisLabel: { color: muted, hideOverlap: true },
    axisLine: { lineStyle: { color: border } },
    axisTick: { show: false },
    boundaryGap: w.kind === "bar",
  };
  const showPoints = categories.length <= 24;
  return {
    color: colors,
    textStyle: { fontFamily: font },
    grid: { left: 4, right: 12, top: legend ? 32 : 12, bottom: 4, containLabel: true },
    legend,
    tooltip: { ...tooltip, trigger: "axis", axisPointer: { type: w.kind === "bar" ? "shadow" : "line", lineStyle: { color: muted } } },
    xAxis: horizontal ? valueAxis : categoryAxis,
    yAxis: horizontal ? { ...categoryAxis, inverse: true } : valueAxis,
    series: series.map((s) =>
      w.kind === "bar"
        ? {
            type: "bar",
            name: s.name,
            data: s.values,
            stack: w.stacked ? "total" : undefined,
            barMaxWidth: 32,
            itemStyle: { borderRadius: w.stacked ? 0 : horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0], borderColor: surface, borderWidth: w.stacked ? 1 : 0 },
          }
        : {
            type: "line",
            name: s.name,
            data: s.values,
            stack: w.stacked ? "total" : undefined,
            showSymbol: showPoints,
            symbolSize: 8,
            lineStyle: { width: 2 },
            itemStyle: { borderColor: surface, borderWidth: 2 },
            areaStyle: w.kind === "area" ? { opacity: 0.16 } : undefined,
            emphasis: { focus: "series" },
          },
    ),
  };
}

function render() {
  if (!host.value) return;
  chart ??= init(host.value, undefined, { renderer: "canvas" });
  chart.setOption(option(), true);
}

onMounted(() => {
  render();
  observer = new ResizeObserver(() => chart?.resize());
  if (host.value) observer.observe(host.value);
});
onBeforeUnmount(() => {
  observer?.disconnect();
  chart?.dispose();
});
watch(() => [props.data, props.widget, isDark.value], () => requestAnimationFrame(render), { deep: true });
</script>

<template>
  <div ref="host" class="chart" role="img" :aria-label="`${widget.kind} chart of ${widget.y.join(', ')} by ${widget.x}`" />
</template>

<style scoped>
.chart {
  width: 100%;
  height: 100%;
  min-height: 220px;
}
</style>
