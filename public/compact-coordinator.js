// ABOUTME: Coordinates user-requested context compaction across independent UI entry points.
// ABOUTME: Distinguishes request acknowledgement from Pi's actual lifecycle completion event.

/** Interpret Pi's `compaction_end` contract: result/aborted/errorMessage. */
export function compactionEndOutcome(event = {}) {
  const result =
    event?.result && typeof event.result === "object" && !Array.isArray(event.result)
      ? event.result
      : null;
  const aborted = event?.aborted === true;
  const errorMessage =
    typeof event?.errorMessage === "string" && event.errorMessage.trim()
      ? event.errorMessage.trim()
      : "";
  const succeeded = result !== null && !aborted && !errorMessage;
  const summary = typeof result?.summary === "string" ? result.summary : "";
  const error = succeeded
    ? ""
    : errorMessage || (aborted ? "Compaction aborted" : "Compaction failed");
  return { succeeded, summary, error, aborted };
}

export function createCompactCoordinator({ send, onState = () => {} }) {
  let state = "idle";

  function setState(nextState) {
    state = nextState;
    onState(state);
  }

  return {
    get state() {
      return state;
    },
    get busy() {
      return state === "requested" || state === "running";
    },
    request() {
      if (state !== "idle") return Promise.resolve(false);
      setState("requested");
      return Promise.resolve(send())
        .then((response) => {
          if (response?.success === false) {
            setState("idle");
            return false;
          }
          return true;
        })
        .catch(() => {
          setState("idle");
          return false;
        });
    },
    started() {
      if (state === "idle" || state === "requested") setState("running");
    },
    ended({ success, error } = {}) {
      if (state === "idle") return false;
      setState("idle");
      return success !== false && !error;
    },
    reset() {
      if (state !== "idle") setState("idle");
    },
  };
}
