// ABOUTME: Chooses the Settings config data plane for one request. Only ops
// ABOUTME: that Settings' global config pages prove on the sessionless runtime
// ABOUTME: are allowed there; everything else stays on the live session runtime,
// ABOUTME: which is also the only runtime allowed to read project data.
const GLOBAL_CONFIG_OPS = new Set([
  // Settings → Models
  "list_model_catalog",
  "set_model_visibility",
  "check_model_health",
  "read_models_config",
  "write_models_config",
  "set_api_key",
  "remove_api_key",
  "open_external",
  // Settings → Configuration editors
  "read_agent_config",
  "write_agent_config",
  "read_agents_md",
  "write_agents_md",
  "read_append_system_md",
  "write_append_system_md",
  // Settings → global defaults
  "get_default_thinking_level",
  "set_default_thinking_level",
  "get_default_auto_compaction",
  "set_default_auto_compaction",
  "get_default_codemode",
  "set_default_codemode",
  // Settings → Usage quota and reset credits (ephemeral probe runtime)
  "provider_quota_report",
  "codex_reset_credits_inspect",
  "codex_reset_credits_consume",
  // Settings → Subagents global context inheritance
  "subagents.config.get",
  "subagents.config.set",
  // Settings → Subagents global timeout (pi-subagents config.json)
  "subagents.timeout.get",
  "subagents.timeout.set",
  // Settings → MCP (global layer)
  "mcp_list_servers",
  "mcp_save_server",
  "mcp_delete_server",
  "mcp_toggle_server",
  // Settings → Skills (package inventory/skill filters)
  "list_package_skill_inventory",
  "set_package_skill_enabled",
  // Installed-extension settings (models catalog + per-extension config files)
  "list_scoped_models",
  "set_scoped_model",
  "advisor.config.get",
  "advisor.config.set",
  "planMode.config.get",
  "planMode.config.set",
  "safetyGuard.config.get",
  "safetyGuard.config.set",
  "webaccess.config.get",
  "webaccess.config.set",
]);

// Ops that carry project-layer data. The bridge reads it through the
// `PI_STUDIO_MCP_PROJECT_ROOT` marker, which the host issues only on the
// registry-verified primary session launch — the sessionless runtime can never
// answer them for a project.
const PROJECT_DATA_OPS = new Set(["mcp_list_servers", "list_package_skill_inventory"]);

// Migration ids are per-file: only the two global sources may be migrated from
// Settings. The project sources write `<root>/.pi/mcp.json`, which this page no
// longer writes at all, so they are refused instead of being routed anywhere.
const GLOBAL_MIGRATION_TARGETS = new Set(["adapterGlobal", "sharedGlobal"]);

export { GLOBAL_CONFIG_OPS, PROJECT_DATA_OPS };

export function createConfigPlaneRouter({ sessionGateway, globalGateway, hasSessionTarget }) {
  return {
    /**
     * @param {string} op picot-config operation
     * @param {object} [params]
     * @param {object} [options] forwarded unchanged to the chosen gateway
     */
    call(op, params, options) {
      // No on-demand runtime on this page (a remote host cannot spawn one) →
      // the session gateway is the only plane.
      if (!globalGateway) return sessionGateway.call(op, params, options);
      if (PROJECT_DATA_OPS.has(op) && hasSessionTarget()) {
        return sessionGateway.call(op, params, options);
      }
      if (op === "mcp_migrate_adapter_config") {
        const target = params?.target;
        if (!GLOBAL_MIGRATION_TARGETS.has(target)) {
          return Promise.reject(
            new Error(`Project MCP migration target "${target}" is not available`),
          );
        }
        return globalGateway.call(op, params, options);
      }
      // Fail safe: an op nobody proved on the sessionless runtime stays where
      // it has always run (navigate_tree and the other chat-tree ops live here).
      if (!GLOBAL_CONFIG_OPS.has(op)) return sessionGateway.call(op, params, options);
      return globalGateway.call(op, params, options);
    },
  };
}
