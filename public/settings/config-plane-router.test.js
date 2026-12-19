// ABOUTME: Verifies Settings config-plane routing: only proven global ops reach
// ABOUTME: the on-demand config runtime, project-data reads need the live
// ABOUTME: session runtime, and unknown ops fail safe to the session plane.
import { expect, test, vi } from "vitest";
import { createConfigPlaneRouter, PROJECT_DATA_OPS } from "./config-plane-router.js";

function harness({ hasSession = true, globalGateway = null } = {}) {
  const sessionGateway = { call: vi.fn(() => Promise.resolve("session")) };
  const onDemand = { call: vi.fn(() => Promise.resolve("on-demand")) };
  const router = createConfigPlaneRouter({
    sessionGateway,
    globalGateway: globalGateway ?? onDemand,
    hasSessionTarget: () => hasSession,
  });
  return { router, sessionGateway, onDemand };
}

test("a proven global operation uses the on-demand runtime", async () => {
  const { router, sessionGateway, onDemand } = harness();
  await expect(router.call("list_model_catalog", {}, {})).resolves.toBe("on-demand");
  expect(onDemand.call).toHaveBeenCalledWith("list_model_catalog", {}, {});
  expect(sessionGateway.call).not.toHaveBeenCalled();
});

test("project-data reads use the live session runtime while it exists", async () => {
  const { router, sessionGateway, onDemand } = harness();
  for (const op of PROJECT_DATA_OPS) {
    await expect(router.call(op, {}, {})).resolves.toBe("session");
  }
  expect(sessionGateway.call).toHaveBeenCalledTimes(PROJECT_DATA_OPS.size);
  expect(onDemand.call).not.toHaveBeenCalled();
});

test("project-data reads fall back to the global runtime without a session", async () => {
  const { router, onDemand } = harness({ hasSession: false });
  await expect(router.call("mcp_list_servers", {}, {})).resolves.toBe("on-demand");
  expect(onDemand.call).toHaveBeenCalledWith("mcp_list_servers", {}, {});
});

test("mutations of the global layer never wait for a session", async () => {
  const { router, sessionGateway, onDemand } = harness({ hasSession: false });
  await router.call("mcp_save_server", { scope: "piGlobal" }, {});
  await router.call("set_package_skill_enabled", { scope: "global" }, {});
  expect(onDemand.call).toHaveBeenCalledTimes(2);
  expect(sessionGateway.call).not.toHaveBeenCalled();
});

test("an op nobody proved on the sessionless runtime stays on the session plane", async () => {
  const { router, sessionGateway, onDemand } = harness();
  // Session-scoped bridge ops (chat tree navigation) must never be rerouted.
  for (const op of ["navigate_tree", "rename_historical_session", "generate_session_title"]) {
    await expect(router.call(op, {}, {})).resolves.toBe("session");
  }
  expect(sessionGateway.call).toHaveBeenCalledTimes(3);
  expect(onDemand.call).not.toHaveBeenCalled();
});

test("a page without the on-demand runtime keeps every op on the session plane", async () => {
  const sessionGateway = { call: vi.fn(() => Promise.resolve("session")) };
  const router = createConfigPlaneRouter({
    sessionGateway,
    globalGateway: null,
    hasSessionTarget: () => true,
  });
  await expect(router.call("list_model_catalog", {}, {})).resolves.toBe("session");
  expect(sessionGateway.call).toHaveBeenCalledTimes(1);
});

test("a health check rides the on-demand runtime (models page calls it)", async () => {
  const { router, sessionGateway, onDemand } = harness({ hasSession: false });
  await expect(router.call("check_model_health", { provider: "anthropic" }, {})).resolves.toBe(
    "on-demand",
  );
  expect(onDemand.call).toHaveBeenCalledWith("check_model_health", { provider: "anthropic" }, {});
  expect(sessionGateway.call).not.toHaveBeenCalled();
});

test("quota and subagents configuration works without an active session", async () => {
  const { router, sessionGateway, onDemand } = harness({ hasSession: false });
  const ops = [
    "provider_quota_report",
    "codex_reset_credits_inspect",
    "codex_reset_credits_consume",
    "subagents.config.get",
    "subagents.config.set",
    "subagents.timeout.get",
    "subagents.timeout.set",
  ];
  for (const op of ops) {
    await expect(router.call(op, {}, {})).resolves.toBe("on-demand");
  }
  expect(onDemand.call).toHaveBeenCalledTimes(ops.length);
  expect(sessionGateway.call).not.toHaveBeenCalled();
});

test("migration is routed by target: global ids on on-demand, project ids never", async () => {
  const { router, sessionGateway, onDemand } = harness({ hasSession: false });
  for (const target of ["adapterGlobal", "sharedGlobal"]) {
    await expect(router.call("mcp_migrate_adapter_config", { target }, {})).resolves.toBe(
      "on-demand",
    );
  }
  // Project migration writes `<root>/.pi/mcp.json`; those targets must never be
  // sent anywhere from Settings any more (the project layer is read-only).
  for (const target of ["adapterProject", "sharedProject"]) {
    await expect(router.call("mcp_migrate_adapter_config", { target }, {})).rejects.toThrow(
      /project/i,
    );
  }
  expect(sessionGateway.call).not.toHaveBeenCalled();
  expect(onDemand.call).toHaveBeenCalledTimes(2);
});
