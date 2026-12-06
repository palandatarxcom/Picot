import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initI18n, setLocale } from "../i18n.js";
import "./dashboard.js";
import {
  renderCostInfobar,
  renderInfobarModels,
  renderInfobarOverview,
  renderInfobarProjects,
  renderInfobarToolCost,
  renderInfobarUsage,
  // Activity heatmap covers the last 90 days; keep fixture dates inside it.
} from "./infobar.js";

const localeDir = resolve(import.meta.dirname, "..", "locales");

// Activity heatmap covers the last 90 days; keep fixture dates inside it.
const isoDaysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString();
const shortMonthOf = (iso) => new Date(iso).toLocaleDateString(undefined, { month: "short" });
const enMessages = JSON.parse(readFileSync(resolve(localeDir, "en.json"), "utf-8"));
const zhMessages = JSON.parse(readFileSync(resolve(localeDir, "zh.json"), "utf-8"));

function clearLanguageCookie() {
  document.cookie = "picot-language=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
}

function buildInfobarSection() {
  const section = document.createElement("section");
  for (const id of [
    "infobar-page-title",
    "infobar-overview-grid",
    "infobar-activity-panel",
    "infobar-overview-note",
    "infobar-dow-panel",
    "infobar-tod-panel",
    "infobar-models-list",
    "infobar-tool-cost-panel",
    "infobar-projects-list",
    "infobar-sessions-panel",
  ]) {
    const element = document.createElement("div");
    element.id = id;
    section.appendChild(element);
  }
  return section;
}

beforeEach(async () => {
  clearLanguageCookie();
  vi.spyOn(global, "fetch").mockImplementation((url) => {
    const path = String(url);
    const body = path.includes("/locales/zh.json")
      ? zhMessages
      : path.includes("/locales/en.json")
        ? enMessages
        : {};
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(body),
    });
  });
  await initI18n();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cost infobar renderers", () => {
  afterEach(() => {
    delete window.Chart;
  });

  it("renders overview cards", () => {
    const target = document.createElement("div");
    renderInfobarOverview(
      target,
      {
        totalCost: 9,
        sessions: 7,
        messages: 22,
        totalTokens: 3550,
        activeDays: 4,
        currentStreak: 1,
        longestStreak: 3,
        peakHour: "3 PM",
        favoriteModel: "gpt-4.1",
      },
      {
        inputTokens: 2000,
        outputTokens: 1000,
        cacheRead: 400,
        cacheWrite: 150,
        toolCalls: 6,
      },
    );

    expect(target.querySelectorAll(".infobar-stat-card")).toHaveLength(12);
    expect(target.textContent).toContain("Total cost");
    expect(target.textContent).toContain("$9.00");
    expect(target.textContent).not.toContain("Peak hour");
    expect(target.textContent).toContain("Sessions");
    expect(target.textContent).toContain("Messages");
    expect(target.textContent).toContain("Tool Calls");
  });

  it("renders ranked model and project rows plus usage totals", () => {
    const models = document.createElement("div");
    const projects = document.createElement("div");
    const usage = document.createElement("div");
    const toolCost = document.createElement("div");
    const toolCostMeta = document.createElement("span");
    const OriginalChart = window.Chart;

    window.Chart = function MockChart() {
      return {
        destroy() {},
      };
    };

    try {
      renderInfobarModels(
        models,
        [
          { name: "gpt-4.1", cost: 7.5, count: 2, fraction: 1 },
          { name: "gpt-4.1-mini", cost: 1.5, count: 1, fraction: 0.2 },
        ],
        {
          sessions: [
            {
              model: "gpt-4.1",
              time: "2026-06-05T10:00:00.000Z",
              totalTokens: 3200,
              inputTokens: 2000,
              outputTokens: 900,
            },
            {
              model: "gpt-4.1-mini",
              time: "2026-06-06T10:00:00.000Z",
              totalTokens: 1200,
              inputTokens: 600,
              outputTokens: 400,
            },
          ],
        },
      );
      renderInfobarProjects(projects, [
        { name: "pi-alpha", path: "/work/pi-alpha", cost: 7.5, sessions: 2, fraction: 1 },
      ]);
      renderInfobarUsage(usage, {
        totalTokens: 3550,
        inputTokens: 2000,
        outputTokens: 1000,
        cacheRead: 400,
        cacheWrite: 150,
        toolCalls: 6,
        tools: [
          { name: "read_file", count: 2, cost: 1.6, fraction: 1 },
          { name: "edit_file", count: 2, cost: 1.4, fraction: 0.875 },
        ],
      });
      renderInfobarToolCost(
        toolCost,
        {
          totalTokens: 3550,
          inputTokens: 2000,
          outputTokens: 1000,
          cacheRead: 400,
          cacheWrite: 150,
          toolCalls: 6,
          tools: [
            { name: "read_file", count: 2, cost: 1.6, fraction: 1 },
            { name: "edit_file", count: 2, cost: 1.4, fraction: 0.875 },
          ],
        },
        toolCostMeta,
      );

      expect(models.querySelectorAll(".infobar-model-legend-row")).toHaveLength(2);
      expect(projects.querySelector(".infobar-projects-chart")).not.toBeNull();
      expect(usage.textContent).toContain("Total tokens");
      expect(toolCost.textContent).toContain("read_file");
      expect(toolCostMeta.textContent).toContain("2 tracked");
    } finally {
      window.Chart = OriginalChart;
    }
  });

  it("uses the same model palette for chart bars and legend dots", () => {
    const models = document.createElement("div");
    const chartCalls = [];
    const OriginalChart = window.Chart;

    window.Chart = function MockChart(_canvas, config) {
      chartCalls.push(config);
      return {
        destroy() {},
      };
    };

    try {
      renderInfobarModels(
        models,
        [
          { name: "claude-sonnet-4-6", cost: 7.5, count: 2, fraction: 1 },
          { name: "claude-opus-4-7", cost: 3.1, count: 1, fraction: 0.4 },
          { name: "claude-opus-4-8", cost: 1.2, count: 1, fraction: 0.16 },
        ],
        {
          sessions: [
            {
              model: "claude-sonnet-4-6",
              time: "2026-06-05T10:00:00.000Z",
              totalTokens: 3200,
              inputTokens: 2000,
              outputTokens: 900,
            },
            {
              model: "claude-opus-4-7",
              time: "2026-06-06T10:00:00.000Z",
              totalTokens: 1200,
              inputTokens: 600,
              outputTokens: 400,
            },
            {
              model: "claude-opus-4-8",
              time: "2026-06-07T10:00:00.000Z",
              totalTokens: 900,
              inputTokens: 500,
              outputTokens: 300,
            },
          ],
        },
      );

      expect(chartCalls).toHaveLength(1);
      const datasets = chartCalls[0].data.datasets;
      expect(datasets[0].backgroundColor).toBe("#3b82f6");
      expect(datasets[1].backgroundColor).toBe("#10b981");
      expect(datasets[2].backgroundColor).toBe("#f59e0b");
      expect(datasets[0].borderRadius({ dataIndex: 0 })).toEqual({
        topLeft: 6,
        topRight: 6,
        bottomLeft: 6,
        bottomRight: 6,
      });
      expect(datasets[1].borderRadius({ dataIndex: 0 })).toBe(0);
    } finally {
      window.Chart = OriginalChart;
    }
  });

  it("renders a local model chart fallback when Chart.js is unavailable", () => {
    const models = document.createElement("div");

    renderInfobarModels(
      models,
      [
        { name: "claude-sonnet-4-6", cost: 7.5, count: 2, fraction: 1 },
        { name: "gpt-5.5", cost: 3.1, count: 1, fraction: 0.4 },
      ],
      {
        sessions: [
          {
            model: "claude-sonnet-4-6",
            time: "2026-06-05T10:00:00.000Z",
            totalTokens: 3200,
            inputTokens: 2000,
            outputTokens: 900,
          },
          {
            model: "gpt-5.5",
            time: "2026-06-06T10:00:00.000Z",
            totalTokens: 1200,
            inputTokens: 600,
            outputTokens: 400,
          },
        ],
      },
    );

    expect(models.textContent).not.toContain("Chart unavailable in this environment.");
    expect(models.querySelector(".infobar-models-chart-fallback")).not.toBeNull();
    expect(models.querySelectorAll(".infobar-models-fallback-column")).toHaveLength(2);
  });

  it("renders a local projects chart fallback when Chart.js is unavailable", () => {
    const projects = document.createElement("div");

    renderInfobarProjects(projects, [
      { name: "pi-alpha", path: "/work/pi-alpha", cost: 7.5, sessions: 2, fraction: 1 },
      { name: "pi-beta", path: "/work/pi-beta", cost: 2.5, sessions: 1, fraction: 0.33 },
    ]);

    const fallback = projects.querySelector(".infobar-tool-chart-fallback");
    expect(projects.textContent).not.toContain("Chart unavailable in this environment.");
    expect(fallback).not.toBeNull();
    expect(fallback.getAttribute("style")).toContain("var(--bg-solid, #f4f1ec)");
  });

  it("renders the single-page infobar sections including sessions", () => {
    const section = buildInfobarSection();

    renderCostInfobar(section, {
      range: {
        range: "30d",
        scope: "all",
        from: "2026-05-11T00:00:00.000Z",
        to: "2026-06-06T00:00:00.000Z",
      },
      series: [
        { bucket: "2026-06-05", cost: 2.4, tokens: 1000 },
        { bucket: "2026-06-06", cost: 5.1, tokens: 3000 },
      ],
      sessions: [
        {
          title: "Session 1",
          workspace: "/work/pi-alpha",
          model: "gpt-4.1",
          time: new Date(new Date().setHours(10, 0, 0, 0)).toISOString(),
          totalCost: 1.2,
          totalTokens: 900,
          toolCalls: 1,
          userMessages: 1,
          assistantMessages: 1,
        },
        {
          title: "Session 2",
          workspace: "/work/pi-alpha",
          model: "gpt-4.1",
          time: new Date(new Date().setHours(15, 0, 0, 0)).toISOString(),
          totalCost: 4.2,
          totalTokens: 3200,
          toolCalls: 6,
          userMessages: 2,
          assistantMessages: 2,
        },
        {
          title: "Session 3",
          workspace: "/work/pi-beta",
          model: "gpt-4.1-mini",
          time: new Date(new Date().setHours(20, 0, 0, 0)).toISOString(),
          totalCost: 2.4,
          totalTokens: 1400,
          toolCalls: 3,
          userMessages: 2,
          assistantMessages: 2,
        },
      ],
      summary: {
        totalTokens: 5500,
      },
      infobar: {
        overview: {
          totalCost: 9,
          sessionCount: 7,
          messageCount: 22,
          daysActive: 4,
        },
        models: [{ name: "gpt-4.1", cost: 7.5, count: 2, fraction: 1 }],
        projects: [
          { name: "pi-alpha", path: "/work/pi-alpha", cost: 7.5, sessions: 2, fraction: 1 },
        ],
        usage: {
          totalTokens: 3550,
          inputTokens: 2000,
          outputTokens: 1000,
          cacheRead: 400,
          cacheWrite: 150,
          toolCalls: 6,
          tools: [{ name: "read_file", count: 2, cost: 1.6, fraction: 1 }],
        },
      },
    });

    expect(section.querySelectorAll("#infobar-overview-grid .infobar-stat-card")).toHaveLength(12);
    expect(section.querySelector("#infobar-overview-grid").textContent).toContain("Total cost");
    expect(section.querySelector("#infobar-overview-grid").textContent).toContain("$9.00");
    expect(section.querySelector("#infobar-overview-grid").textContent).not.toContain("Peak hour");
    expect(
      section.querySelector("#infobar-activity-panel .infobar-activity-months").textContent,
    ).toContain(shortMonthOf(isoDaysAgo(2)));
    expect(
      section.querySelector("#infobar-activity-panel .infobar-activity-weekdays").textContent,
    ).toContain("Mon");
    expect(
      section.querySelector("#infobar-activity-panel").querySelectorAll(".infobar-activity-cell")
        .length,
    ).toBeGreaterThan(0);
    expect(
      section.querySelector("#infobar-activity-panel .infobar-activity-footer").textContent,
    ).toContain("More");
    expect(section.querySelector("#infobar-overview-note").textContent).toContain("War and Peace");
    expect(section.querySelector("#infobar-models-list").textContent).toContain("gpt-4.1");
    expect(section.querySelector("#infobar-models-list").textContent).toContain("gpt-4.1");
    // session-breakdown 风格的模型明细表：sessions / cost / cost-per-session / share
    const modelTable = section.querySelector("#infobar-models-list .infobar-table");
    expect(modelTable).toBeTruthy();
    expect(modelTable.textContent).toContain("gpt-4.1");
    expect(modelTable.textContent).toContain("$7.50");
    expect(modelTable.textContent).toContain("$3.75");
    expect(modelTable.textContent).toContain("100%");

    // 星期/时段分布：7 行星期 + 5 行时段，成本落本地今天对应桶
    const dowTable = section.querySelector("#infobar-dow-panel .infobar-table");
    const todTable = section.querySelector("#infobar-tod-panel .infobar-table");
    expect(dowTable).toBeTruthy();
    expect(todTable).toBeTruthy();
    expect(dowTable.querySelectorAll("tbody tr")).toHaveLength(7);
    expect(todTable.querySelectorAll("tbody tr")).toHaveLength(5);
    const todayDow = new Date().toLocaleDateString(undefined, { weekday: "short" });
    expect(dowTable.textContent).toContain(todayDow);
    expect(dowTable.textContent).toContain("$7.80");
    expect(todTable.textContent).toContain("$1.20");
    expect(todTable.textContent).toContain("$4.20");
    expect(todTable.textContent).toContain("$2.40");
    expect(section.querySelector("#infobar-tool-cost-panel").textContent).toContain("read_file");
    expect(section.querySelector("#infobar-sessions-panel").textContent).toContain("Session 1");
    expect(section.querySelector("#infobar-sessions-panel").textContent).toContain("Session 1");
  });

  it("hides model rows below 1% share", () => {
    const div = document.createElement("div");
    renderInfobarModels(
      div,
      [
        { name: "gpt-4.1", cost: 7.5, count: 2, fraction: 1 },
        { name: "tiny-model", cost: 0.05, count: 1, fraction: 0.01 },
      ],
      {},
    );
    const table = div.querySelector(".infobar-table");
    expect(table).toBeTruthy();
    expect(table.textContent).toContain("gpt-4.1");
    expect(table.textContent).not.toContain("tiny-model");
    expect(table.querySelectorAll("tbody tr")).toHaveLength(1);
  });

  it("renders translated Chinese cost labels after locale switch", async () => {
    await setLocale("zh");
    const overview = document.createElement("div");
    renderInfobarOverview(
      overview,
      {
        totalCost: 9,
        sessions: 7,
        messages: 22,
        totalTokens: 3550,
        activeDays: 4,
        currentStreak: 1,
        longestStreak: 3,
      },
      { inputTokens: 2000, outputTokens: 1000, cacheRead: 400, cacheWrite: 150, toolCalls: 6 },
    );
    expect(overview.textContent).toContain("总成本");
    expect(overview.textContent).toContain("工具调用");

    const toolCost = document.createElement("div");
    renderInfobarToolCost(toolCost, { tools: [] });
    expect(toolCost.textContent).toContain("所选范围内无工具使用。");

    const section = buildInfobarSection();
    renderCostInfobar(section, {
      range: { from: "2026-06-01T00:00:00.000Z", to: "2026-06-02T00:00:00.000Z" },
      sessions: [{ time: "2026-06-01T10:00:00.000Z", totalTokens: 100 }],
      infobar: { overview: { sessionCount: 1 } },
    });
    expect(section.querySelector("#infobar-activity-panel").textContent).toContain("周一");
    expect(section.querySelector("#infobar-activity-panel").textContent).toContain("较多");
  });

  it("repaints the usage dashboard shell when the locale changes", async () => {
    const dashboard = document.createElement("cost-dashboard");
    dashboard.setAttribute("defer-load", "");
    document.body.appendChild(dashboard);

    await setLocale("zh");

    expect(dashboard.shadowRoot.querySelector("#usage-overview h3").textContent).toBe("概览");
    expect(dashboard.shadowRoot.querySelector("#usage-models h3").textContent).toBe("模型");
    expect(dashboard.shadowRoot.querySelector("#usage-tool-cost h3").textContent).toBe("工具成本");
    expect(dashboard.shadowRoot.querySelector("#usage-projects h3").textContent).toBe("项目");
    expect(dashboard.shadowRoot.querySelector("#usage-sessions h3").textContent).toBe("会话");
    expect(dashboard.shadowRoot.querySelector(".infobar-subsection-head span").textContent).toBe(
      "范围内的最近会话",
    );
    expect(dashboard.shadowRoot.querySelector('[data-range-chip="7d"]').textContent).toBe("7 天");

    dashboard.remove();
  });
});
