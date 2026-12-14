// ABOUTME: Shared on-demand config runtime — lazily spawns a sessionless/toolless
// ABOUTME: Pi that hosts picot-bridge so ConfigGateway ops (models, MCP, package
// ABOUTME: skills, configuration, advisor) work without a workspace session.
// ABOUTME: Landing holds it for the page; project Settings leases it while the
// ABOUTME: panel is open and releases it on close. See
// ABOUTME: 2026-09-18-landing-bridge-runtime-design.md.
import { ConfigGateway } from "./config-gateway.js";
import { createOauthGateway } from "./oauth-gateway.js";

// Host admission rejects a dead target before delivering the command, so the
// rebuild below never re-runs a mutation the runtime already executed.
const STALE_INSTANCE = /unknown ephemeral instance|stale ephemeral generation/i;

/**
 * One on-demand config runtime per page. The spawn is idempotent host-side;
 * here we cache the descriptor and expose gateway PROXIES that transparently
 * ensure the runtime on first use — pages render against the proxy exactly
 * like a workspace gateway.
 *
 * Responses arrive as `ephemeral_event` frames (the ephemeral command engine
 * bypasses workspace-scoped runtime_request admission, which a sessionless
 * frame can never satisfy); notify payloads are routed back into the gateways
 * by request id.
 *
 * Lifecycle: `retain()`/`release()` is a lease count, so closing Settings can
 * never stop a runtime another surface still holds. `release()` defers while a
 * command is in flight and, when the spawn itself is still running, closes the
 * instance the moment it lands. `invalidate()` drops a target the host already
 * swept (workspace transition) without closing it again.
 */
export function setupConfigRuntime({ transport, wsClient }) {
  const state = {
    descriptor: null,
    spawnPromise: null,
    closePromise: null,
    closeRequested: false,
    // True once the last hold was given back: a rebuild triggered after that
    // (a stale retry) must not leave an instance nobody holds.
    released: false,
    leases: 0,
    // True while a live OAuth operation holds the instance (see buildGateways).
    oauthHold: false,
    pending: 0,
    gateway: null,
    oauth: null,
  };
  // Every live OAuth listener. Rebuilds re-attach them to the new gateway, so a
  // dialog opened before a rebuild keeps streaming (the old gateway dies with
  // its instance).
  const oauthListeners = new Set();
  const oauthSubscriptions = new Map(); // listener -> unsubscribe on current gateway
  // Whichever frame answers a forwarded command — the runtime's reply or the
  // host's `ephemeral_command_failed` — settles that command's promise, so a
  // refused frame reports the host's real error instead of leaving the caller
  // to its own 30s timeout with no explanation.
  const commandOutcomes = new Map();

  function settleCommand(requestId, error) {
    const outcome = commandOutcomes.get(requestId);
    if (!outcome) return;
    commandOutcomes.delete(requestId);
    clearTimeout(outcome.timer);
    state.pending = Math.max(0, state.pending - 1);
    if (error) outcome.reject(new Error(error));
    else outcome.resolve(null);
    // A command that settled may have been the last thing holding the
    // instance open for a pending release.
    maybeClose();
  }

  function settleAll(reason) {
    for (const requestId of [...commandOutcomes.keys()]) settleCommand(requestId, reason);
  }

  function buildGateways(descriptor) {
    const send = (command) => {
      const accepted = wsClient.sendEphemeral(
        descriptor.instanceId,
        descriptor.generation,
        command,
      );
      if (accepted === null) {
        return Promise.reject(new Error("config runtime transport unavailable"));
      }
      state.pending += 1;
      return new Promise((resolve, reject) => {
        // Bounded: an unanswered frame must not pin the map entry forever.
        const timer = setTimeout(() => {
          commandOutcomes.delete(accepted);
          state.pending = Math.max(0, state.pending - 1);
          reject(new Error("config runtime command timed out"));
          maybeClose();
        }, 60_000);
        commandOutcomes.set(accepted, { resolve, reject, timer });
      });
    };
    const target = () => ({
      workspaceId: "landing",
      sessionId: `config-${descriptor.instanceId}`,
      instanceId: descriptor.instanceId,
    });
    state.gateway = new ConfigGateway({
      runtime: { request: send },
      getTarget: target,
      // The spawn control op resolves only after the health wait, so a
      // resolved spawn IS readiness — no foreground-snapshot gate needed.
      waitUntilReady: () => Promise.resolve(),
    });
    state.oauth = createOauthGateway({
      runtime: { request: send },
      getTarget: target,
      // A device-code login outlives its start command: hold the instance for
      // as long as the operation is live so closing Settings cannot pull the
      // runtime out from under the dialog.
      onOperationChange: (active) => {
        if (active) {
          state.oauthHold = true;
          retain();
        } else if (state.oauthHold) {
          state.oauthHold = false;
          release();
        }
      },
    });
    for (const listener of oauthListeners) attachOauth(listener);
  }

  function attachOauth(listener) {
    oauthSubscriptions.get(listener)?.();
    oauthSubscriptions.set(listener, state.oauth?.subscribe(listener) ?? null);
  }

  function detachOauth() {
    for (const unsubscribe of oauthSubscriptions.values()) unsubscribe?.();
    oauthSubscriptions.clear();
  }

  /**
   * Retire the OAuth transport: settle requests, end the live operation and
   * give back the hold that operation was keeping. `gateway` is passed in when
   * the instance was already detached, so returning the hold cannot re-enter
   * the close path on a swept target.
   */
  function abortOauth(reason, gateway = state.oauth) {
    const held = state.oauthHold;
    state.oauthHold = false;
    try {
      gateway?.abort(reason);
    } catch (error) {
      console.warn("[config-runtime] OAuth abort failed:", error);
    }
    if (held) release();
  }

  /**
   * Single decision point for "should this instance go away now?". A hold
   * (lease) always wins over a pending close: reopening Settings while a
   * request is still in flight must keep the instance, not lose a race to it.
   * An in-flight command defers the close to its own settle, so nothing is
   * stranded mid-request.
   */
  function maybeClose() {
    if (!state.descriptor) return;
    if (state.leases > 0) {
      state.closeRequested = false;
      return;
    }
    if (!state.closeRequested || state.pending > 0) return;
    closeNow();
  }

  function closeNow() {
    const descriptor = state.descriptor;
    if (!descriptor) return;
    const oauth = state.oauth;
    state.closeRequested = false;
    // Detach the target first (so returning the OAuth hold cannot re-enter
    // this path), but abort before dropping subscriptions so the dialog still
    // receives its terminal event.
    state.descriptor = null;
    state.gateway = null;
    abortOauth("config runtime closed", oauth);
    detachOauth();
    state.oauth = null;
    const closing = Promise.resolve()
      .then(() => transport.closeEphemeral(descriptor.instanceId, descriptor.generation))
      .catch((error) => {
        // A failed close leaves the host's own sweep as the fallback; it must
        // not fail the user's Settings close.
        console.warn("[config-runtime] close failed:", error);
      })
      .then(() => {
        state.closePromise = null;
      });
    state.closePromise = closing;
  }

  function spawnNow() {
    const spawning = transport
      .spawnConfigRuntime()
      .then((descriptor) => {
        state.spawnPromise = null;
        state.descriptor = descriptor;
        buildGateways(descriptor);
        // Released while spawning — or a released page rebuilt it — close
        // *after* the awaiting caller had its chance to send: a synchronous
        // close here refuses that command and its retry would spawn an orphan
        // nobody holds.
        if (state.leases === 0 && state.released) {
          state.closeRequested = true;
          setTimeout(() => maybeClose(), 0);
        }
        return descriptor;
      })
      .catch((error) => {
        // A failed spawn must not poison the page: reset so the next
        // activation retries.
        state.spawnPromise = null;
        throw error;
      });
    state.spawnPromise = spawning;
    return spawning;
  }

  function ensure() {
    if (state.descriptor) return Promise.resolve(state.descriptor);
    if (state.spawnPromise) return state.spawnPromise;
    // Serialize behind an in-flight close: a command sent into a closing
    // instance is refused by the host and reports as a stale target.
    if (state.closePromise) {
      return state.closePromise.then(() => ensure());
    }
    return spawnNow();
  }

  /** Drop a target the host already swept; the next use spawns a fresh one. */
  function invalidate(reason = "stale ephemeral generation") {
    if (!state.descriptor) return;
    // The instance is gone host-side: no further OAuth event can arrive, so the
    // live operation has to be terminated here or the dialog waits forever.
    // Detach first: returning the operation's hold must not try to close an
    // instance the host already swept.
    const oauth = state.oauth;
    state.descriptor = null;
    state.gateway = null;
    abortOauth(reason, oauth);
    detachOauth();
    state.oauth = null;
    settleAll(reason);
    state.pending = 0;
    // `closeRequested` survives: a released page must not end up with a live
    // instance just because the rebuild happened after the release.
  }

  function retain() {
    state.leases += 1;
    state.released = false;
    // A new hold cancels a close that has not happened yet.
    state.closeRequested = false;
  }

  function release() {
    // A stray release (panel never opened) must never stop a runtime another
    // surface holds.
    if (state.leases === 0) return;
    state.leases -= 1;
    if (state.leases > 0) return;
    state.released = true;
    if (!state.descriptor && !state.spawnPromise) return; // nothing to close yet
    state.closeRequested = true;
    // A landing spawn closes itself once the awaiting caller has sent.
    if (state.spawnPromise) return;
    maybeClose();
  }

  /** Ensure, delegate, and rebuild once when the cached target went stale. */
  function withRebuild(run) {
    return ensure()
      .then(run)
      .catch((error) => {
        if (!STALE_INSTANCE.test(String(error?.message ?? error))) throw error;
        invalidate(error?.message);
        return ensure().then(run);
      });
  }

  /** Transparent gateway proxy: ensures the runtime, then delegates. */
  const configGateway = {
    call(op, params, options) {
      return withRebuild((descriptor) => {
        if (!state.descriptor || state.descriptor.generation !== descriptor.generation) {
          throw new Error("unknown ephemeral instance");
        }
        return state.gateway.call(op, params, options);
      });
    },
  };

  /**
   * OAuth proxy: commands ensure + delegate; subscriptions live in this module
   * so a rebuild re-attaches them to the new gateway instead of silently
   * dropping a dialog that subscribed to the retired one.
   */
  const oauthGateway = {
    command(frame, options) {
      return withRebuild(() => state.oauth.command(frame, options));
    },
    subscribe(listener) {
      oauthListeners.add(listener);
      if (state.oauth) attachOauth(listener);
      return () => {
        oauthListeners.delete(listener);
        oauthSubscriptions.get(listener)?.();
        oauthSubscriptions.delete(listener);
      };
    },
  };

  function handleEphemeralEvent(event) {
    const detail = event?.detail ?? {};
    const payload = detail.payload;
    const current = state.descriptor;
    // Frames from a retired instance must never answer current work: every
    // instance restarts its request ids (`oa-1`, `cfg-…`), so a late reply from
    // the old one would otherwise settle the new instance's request.
    const sameInstance =
      !current ||
      ((typeof detail.instanceId !== "string" || detail.instanceId === current.instanceId) &&
        (typeof detail.generation !== "number" || detail.generation === current.generation));
    const message =
      sameInstance && payload?.type === "extension_ui_request" ? payload.message : null;
    if (typeof message === "string") {
      // OAuth frames settle first (M3 mutual exclusion), config frames second.
      // consumeFrame expects the runtime_event envelope shape ({ type, event }).
      // The routing runs before settleCommand: settling may close the instance
      // and drop the gateways this frame still has to answer.
      if (message.includes("__picotOauth")) {
        state.oauth?.consumeFrame({ type: "runtime_event", event: payload });
      } else if (message.includes("__picotConfig")) {
        // OAuth command responses arrive as __picotConfig frames tagged with
        // the oa- id prefix; the oauth gateway must consume them first (M3
        // mutual exclusion, same order as the workspace shell's runtimeEvent
        // dispatch) or every oauthCall waits out its full timeout.
        if (!state.oauth?.consumeFrame({ type: "runtime_event", event: payload })) {
          state.gateway?.consumeNotify(payload, null);
        }
      }
    }
    settleCommand(detail.requestId, null);
  }

  wsClient.addEventListener("ephemeralEvent", handleEphemeralEvent);
  wsClient.addEventListener("ephemeralCommandFailed", (event) => {
    const requestId = event?.detail?.requestId;
    if (typeof requestId === "string") settleCommand(requestId, event.detail?.error || "failed");
    maybeClose();
  });

  return {
    ensure,
    configGateway,
    oauthGateway,
    descriptor: () => state.descriptor,
    retain,
    release,
    invalidate,
  };
}
