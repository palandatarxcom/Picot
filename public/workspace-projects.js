// ABOUTME: Builds stable workspace identities and merges Pi history with live instances.
// ABOUTME: Resolves ordered workspace groups for workspace Pins.

import { basenameLocalPath, localPathKey, normalizeLocalPath } from "./workspace/path-utils.js";

export function normalizeWorkspacePath(value) {
  const normalized = normalizeLocalPath(value);
  const isAbsolute =
    normalized.startsWith("/") || normalized.startsWith("//") || /^[A-Za-z]:\//.test(normalized);
  return isAbsolute ? normalized : "";
}

export function workspacePathKey(value) {
  const normalized = normalizeWorkspacePath(value);
  if (!normalized) return "";
  return normalized.startsWith("//") || /^[A-Za-z]:\//.test(normalized)
    ? normalized.toLowerCase()
    : normalized;
}
export function provisionalWorkspaceId(path) {
  const normalized = workspacePathKey(path);
  return normalized ? `path:${normalized}` : "";
}

const stripIdPrefix = (value) => String(value || "").replace(/^(ws|workspace|history|path):/, "");

/**
 * Does this sidebar row denote that workspace id? Rows carry a DISPLAY id
 * (`ws:<registry uuid>`) while the registry, the tab sets and the host's
 * broadcasts use the bare uuid, so both spellings have to match.
 */
export function workspaceIdsMatch(project, workspaceId) {
  if (!project || !workspaceId) return false;
  const wanted = stripIdPrefix(workspaceId);
  return [project.workspaceId, project.registryId]
    .filter(Boolean)
    .some((candidate) => stripIdPrefix(candidate) === wanted);
}
const time = (value) => {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : 0;
};
const sessionTime = (s) => {
  const modified = Number(s?.mtime);
  if (Number.isFinite(modified)) return modified;
  return Math.max(time(s?.timestamp), Number(s?.ctime) || 0);
};
function latestActivity(sessions, instances) {
  let latest = 0;
  for (const session of sessions) latest = Math.max(latest, sessionTime(session));
  for (const instance of instances) latest = Math.max(latest, time(instance?.startedAt));
  return latest;
}
function folderName(path) {
  return basenameLocalPath(path) || String(path || "");
}

/**
 * Merge DB-registered workspaces (workspace.list rows) with live Pi
 * instances. Registry order (pinned DESC, last_opened_at DESC from SQL) is
 * preserved verbatim; live-only instances become provisional rows appended
 * after registered ones. Sessions arrive lazily per expanded row.
 */
// Bucket directory name for a session file path (the `--work-live--` segment
// under ~/.pi/agent/sessions). Handles POSIX and Windows separators; returns
// "" when no parent segment exists.
function sessionFileBucketName(sessionFile) {
  if (typeof sessionFile !== "string" || !sessionFile) return "";
  const normalized = normalizeLocalPath(sessionFile);
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return "";
  const parent = normalized.slice(0, slash);
  const parentSlash = parent.lastIndexOf("/");
  return parentSlash >= 0 ? parent.slice(parentSlash + 1) : parent;
}

// Running instances rendered as clickable session rows (the client-side
// counterpart of the retired server-wide mergeLiveInstanceSessions).
function runningInstanceSessions(instances) {
  const sessions = [];
  for (const instance of Array.isArray(instances) ? instances : []) {
    const sessionFile = instance?.sessionFile;
    if (typeof sessionFile !== "string" || !sessionFile) continue;
    const file = basenameLocalPath(sessionFile);
    const startedMs = instance.startedAt ? new Date(instance.startedAt).getTime() : Date.now();
    const stamp = Number.isFinite(startedMs) ? startedMs : Date.now();
    sessions.push({
      file,
      filePath: sessionFile,
      cwd: instance.cwd || "",
      timestamp: instance.startedAt || new Date().toISOString(),
      mtime: stamp,
      ctime: stamp,
      port: instance.port ?? null,
      pid: instance.pid ?? null,
      isRunning: true,
      startedAt: instance.startedAt,
    });
  }
  return sessions;
}

// Give a workspace row its running instances as visible session items so
// unregistered live windows are never rendered as empty 0-count zombies,
// and derive the sessions bucket name for click navigation before the lazy
// endpoint load stamps the authoritative value.
function attachLiveSessions(row) {
  if (!row || !Array.isArray(row.runningInstances)) return;
  const live = runningInstanceSessions(row.runningInstances);
  if (live.length === 0) return;
  const known = new Set(
    (Array.isArray(row.sessions) ? row.sessions : [])
      .map((session) => localPathKey(session?.filePath))
      .filter(Boolean),
  );
  row.sessions = [
    ...live.filter((session) => {
      const key = localPathKey(session.filePath);
      return !key || !known.has(key);
    }),
    ...row.sessions,
  ];
  if (!row.dirName) row.dirName = sessionFileBucketName(live[0].filePath) || row.dirName;
}

export function mergeRegistryWorkspaces(
  registryRows = [],
  runningInstances = [],
  previousProjects = [],
) {
  const projects = [];
  const registeredIds = new Set();
  const registeredPaths = new Map();
  for (const row of Array.isArray(registryRows) ? registryRows : []) {
    const key = workspacePathKey(row?.canonicalPath);
    if (!key) continue;
    const ids = registeredPaths.get(key) || new Set();
    ids.add(String(row.workspaceId));
    registeredPaths.set(key, ids);
  }
  const liveByPath = new Map();
  const liveById = new Map();
  for (const instance of Array.isArray(runningInstances) ? runningInstances : []) {
    const path = normalizeWorkspacePath(instance?.cwd);
    const key = workspacePathKey(path);
    if (!key) continue;
    if (instance.workspaceId) {
      const id = String(instance.workspaceId);
      const list = liveById.get(id) || [];
      list.push({ ...instance, cwd: path });
      liveById.set(id, list);
    }
    const list = liveByPath.get(key) || [];
    list.push({ ...instance, cwd: path });
    liveByPath.set(key, list);
  }

  const previousById = new Map(
    (Array.isArray(previousProjects) ? previousProjects : [])
      .filter((project) => project.source === "registry")
      .map((project) => [
        String(project.registryId ?? stripIdPrefix(project.workspaceId)),
        project,
      ]),
  );
  for (const row of Array.isArray(registryRows) ? registryRows : []) {
    // The Rust layer serializes with rename_all = "camelCase"; no snake_case
    // fallback exists on the wire.
    const path = normalizeWorkspacePath(row?.canonicalPath);
    if (!path) continue;
    const key = workspacePathKey(path);
    const id = String(row.workspaceId);
    if (registeredIds.has(id)) continue;
    registeredIds.add(id);
    const instances = [
      ...(liveById.get(id) || []),
      ...(liveByPath.get(key) || []).filter(
        (instance) =>
          !instance.workspaceId && (registeredPaths.get(key).size === 1 || instance.cwd === path),
      ),
    ];
    const lastOpenedMs = Number(row.lastOpenedAt ?? 0) * 1000;
    const activityAt = Math.max(
      Number.isFinite(lastOpenedMs) ? lastOpenedMs : 0,
      latestActivity([], instances),
    );
    // Registry reloads must not wipe what this page already knows: counts
    // and cached session lists survive a refresh (the sidebar's "refresh"
    // button reloads rows server-side; without carry-over every badge would
    // flash to 0 and the one-shot warmup would never restore them).
    const previousRow = previousById.get(id);
    // Carry over cached sessions deduped by filePath: a previous page state
    // may already hold duplicate rows for the same file, and the remerge
    // contract collapses them instead of propagating both.
    const carriedSessions = [];
    const carriedSeen = new Set();
    for (const session of Array.isArray(previousRow?.sessions) ? previousRow.sessions : []) {
      const filePath = session?.filePath;
      const fileKey = localPathKey(filePath);
      if (!filePath || !fileKey) {
        carriedSessions.push(session);
        continue;
      }
      if (carriedSeen.has(fileKey)) continue;
      carriedSeen.add(fileKey);
      carriedSessions.push(session);
    }
    const project = {
      // Registry identity is the DB UUID; stable across machines/renames.
      workspaceId: `ws:${id}`,
      registryId: id,
      pinned: Boolean(row.pinned),
      path,
      folderName: row.displayName || folderName(path),
      dirName: previousRow?.dirName ?? null,
      sessions: carriedSessions,
      sessionCount: typeof previousRow?.sessionCount === "number" ? previousRow.sessionCount : null,
      runningInstances: instances,
      isProvisional: false,
      source: "registry",
      activityAt,
      lastActivityAt: activityAt,
    };
    attachLiveSessions(project);
    projects.push(project);
  }
  // Unregistered live-only windows sort among themselves by activity.
  const provisional = [...liveByPath.keys()]
    .filter((key) => !registeredPaths.has(key))
    .map((key) => {
      const instances = liveByPath
        .get(key)
        .filter((instance) => !registeredIds.has(String(instance.workspaceId)));
      if (instances.length === 0) return null;
      const displayPath = instances[0]?.cwd || key;
      const activityAt = latestActivity([], instances);
      const row = {
        workspaceId: provisionalWorkspaceId(displayPath),
        path: displayPath,
        folderName: folderName(displayPath),
        dirName: "",
        sessions: [],
        runningInstances: instances,
        isProvisional: true,
        source: "live",
        activityAt,
        lastActivityAt: activityAt,
      };
      attachLiveSessions(row);
      return row;
    })
    .filter(Boolean)
    .sort((a, b) => b.activityAt - a.activityAt || a.workspaceId.localeCompare(b.workspaceId));
  projects.push(...provisional);

  // A provisional `path:` id resolves to its stable `ws:` id on this load;
  // the sidebar carries over expansion so rows do not snap back collapsed.
  const reconciliations = [];
  for (const old of Array.isArray(previousProjects) ? previousProjects : []) {
    if (!old.isProvisional) continue;
    const key = workspacePathKey(old.path);
    const candidates = projects.filter(
      (project) => project.source === "registry" && workspacePathKey(project.path) === key,
    );
    const project =
      candidates.length === 1
        ? candidates[0]
        : candidates.find((project) => project.path === normalizeWorkspacePath(old.path));
    if (project && old.workspaceId !== project.workspaceId) {
      reconciliations.push({
        fromId: old.workspaceId,
        toId: project.workspaceId,
        path: project.path,
      });
    }
  }

  return { projects, reconciliations };
}

export function registryPinsFromProjects(projects = []) {
  return projects
    .filter((project) => project.source === "registry" && project.pinned)
    .map((project) => ({ id: project.workspaceId, path: project.path }));
}

export function resolvePinnedWorkspaceGroups({ pinState = {}, projects = [] } = {}) {
  const byId = new Map(projects.map((p) => [p.workspaceId, p]));
  const byPath = new Map(projects.map((p) => [workspacePathKey(p.path), p]));
  const groups = [];
  const owned = new Set();
  for (const pin of Array.isArray(pinState.workspaces) ? pinState.workspaces : []) {
    const project = byId.get(pin.id) || byPath.get(workspacePathKey(pin.path));
    if (!project) {
      groups.push({
        workspace: { workspaceId: pin.id, path: pin.path, sessions: [], unavailable: true },
        workspacePin: true,
        sessions: [],
        unavailable: true,
      });
      continue;
    }
    owned.add(project.workspaceId);
    groups.push({
      workspace: project,
      workspacePin: true,
      sessions: project.sessions || [],
      unavailable: false,
    });
  }
  return groups;
}
