import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createContextReceiptTracker } from "./context-projection";
import { startOrphanWatchdog } from "./orphan-watchdog";
import { handlePicotConfig } from "./picot-config";
import { registerPicotLeaf } from "./picot-leaf";
import { handleSubagentActivity } from "./picot-subagent-activity";
import projectTrust from "./project-trust";
import { registerAutomaticSessionTitle } from "./session-title-auto";

type ConfigRequest = {
  id?: string;
  op?: string;
  params?: Record<string, unknown>;
};

export const PICOT_BRIDGE_CAPABILITIES = Object.freeze({
  protocolVersion: 1,
  operations: Object.freeze({
    "picot.navigateTree": "Pi ctx.navigateTree",
    "picot.reloadResources": "Pi ctx.reload",
    "picot.projectTrust": "Pi project_trust event",
  }),
});

type NavigateArguments = {
  targetId: string;
  summarize?: boolean;
  customInstructions?: string;
  replaceInstructions?: boolean;
  label?: string;
};

export default function picotBridge(pi: ExtensionAPI) {
  projectTrust(pi);
  registerPicotLeaf(pi);
  registerAutomaticSessionTitle(pi);
  const contextReceipts = createContextReceiptTracker();
  pi.on("message_end", (event, ctx) => {
    contextReceipts.observe(event?.message, ctx?.sessionManager);
  });
  startOrphanWatchdog();

  pi.registerCommand("picot-capabilities", {
    description: "Describe the namespaced Picot bridge operations",
    handler: async (_args, ctx) => {
      ctx.ui.notify(JSON.stringify(PICOT_BRIDGE_CAPABILITIES), "info");
    },
  });

  pi.registerCommand("picot-reload-resources", {
    description: "Reload Pi extensions, skills, prompts, themes, and context",
    handler: async (_args, ctx) => {
      await ctx.reload();
    },
  });

  pi.registerCommand("picot-navigate-tree", {
    description: "Navigate the Pi session tree using a JSON argument",
    handler: async (rawArguments, ctx) => {
      let args: NavigateArguments;
      try {
        args = JSON.parse(rawArguments) as NavigateArguments;
      } catch {
        return;
      }
      if (!args.targetId || typeof args.targetId !== "string") {
        throw new Error("picot.navigateTree requires targetId");
      }
      await ctx.navigateTree(args.targetId, {
        summarize: args.summarize,
        customInstructions: args.customInstructions,
        replaceInstructions: args.replaceInstructions,
        label: args.label,
      });
    },
  });

  // Configuration data plane. Invoked by the WebView via a native RPC prompt
  // (`/picot-config <json>`); extension commands run immediately without
  // hitting the LLM or session history. The result is streamed back through
  // `ctx.ui.notify(JSON)` and correlated by request id on the frontend
  // (see public/settings/config-gateway.js).
  pi.registerCommand("picot-config", {
    description: "Picot Settings data plane over the live Pi model registry",
    handler: async (rawArguments: string, ctx) => {
      let request: ConfigRequest;
      try {
        request = JSON.parse(rawArguments) as ConfigRequest;
      } catch {
        return;
      }
      const id = typeof request.id === "string" ? request.id : "";
      if (!id) return;
      const responseKey =
        request.op === "context_projection" || request.op === "context_budget"
          ? "__picotContextProjection"
          : "__picotConfig";
      const respond = (payload: Record<string, unknown>) => {
        ctx.ui.notify(JSON.stringify({ [responseKey]: id, ...payload }), "info");
      };
      // OAuth login events stream over the same config channel: each frame
      // carries the initiating request id so only the requesting window's
      // active session consumes them.
      const oauthNotify = (event: unknown) => {
        ctx.ui.notify(JSON.stringify({ __picotOauth: id, event }), "info");
      };
      const op = typeof request.op === "string" ? request.op : "";
      const params = request.params && typeof request.params === "object" ? request.params : {};
      try {
        const result = await handlePicotConfig(op, params, {
          ...ctx,
          oauthNotify,
          getSystemPrompt: () => ctx.getSystemPrompt(),
          getActiveTools: () => pi.getActiveTools(),
          getAllTools: () => pi.getAllTools(),
          observedContextReceipts: contextReceipts.snapshot(),
        });
        // SAFETY: handlePicotConfig returns PicotConfigResult ({ ok, data?,
        // error? }) — a plain JSON-serializable record by construction; the
        // cast only widens the discriminated union to its record shape.
        respond(result as unknown as Record<string, unknown>);
      } catch (error) {
        respond({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
  });

  // Background task panel data plane: child activity lines for the
  // pi-subagents async rows. Same native-RPC prompt path as `picot-config`
  // (extension commands run immediately — no model turn, no session history),
  // so the WebView may poll it on a timer.
  pi.registerCommand("picot-subagent-activity", {
    description: "Picot background panel child activity over the pi-subagents RPC bridge",
    handler: async (rawArguments: string, ctx) => {
      let request: { id?: unknown; lines?: unknown };
      try {
        request = JSON.parse(rawArguments) as { id?: unknown; lines?: unknown };
      } catch {
        return;
      }
      const id = typeof request?.id === "string" ? request.id : "";
      if (!id) return;
      const respond = (payload: Record<string, unknown>) => {
        ctx.ui.notify(JSON.stringify({ __picotSubagentActivity: id, ...payload }), "info");
      };
      try {
        respond(await handleSubagentActivity(request, { events: pi.events }));
      } catch (error) {
        respond({ runs: [], error: error instanceof Error ? error.message : String(error) });
      }
    },
  });
}
