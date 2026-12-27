// ABOUTME: Lays out read-only History commit lanes from real parent OIDs across pages.
// ABOUTME: Renders non-interactive SVG rows and an open-lane tail for the next page.

const SVG_NS = "http://www.w3.org/2000/svg";
const GRAPH_ROW_HEIGHT = 28;
const GRAPH_TAIL_HEIGHT = 12;
export const GRAPH_LANE_WIDTH = 12;
export const GRAPH_VIEWPORT_WIDTH = 60;
const NODE_Y = GRAPH_ROW_HEIGHT / 2;

function laneX(lane) {
  return lane * GRAPH_LANE_WIDTH + GRAPH_LANE_WIDTH / 2;
}

function firstFreeLane(lanes) {
  const index = lanes.indexOf(null);
  return index === -1 ? lanes.length : index;
}

export function layoutHistoryGraph(commits) {
  const lanes = [];
  const rows = [];
  let laneCount = 1;
  const note = (lane) => {
    laneCount = Math.max(laneCount, lane + 1);
  };
  for (const commit of commits) {
    const parents = Array.isArray(commit?.parents) ? commit.parents : [];
    const before = lanes.slice();
    const incoming = [];
    for (let index = 0; index < before.length; index += 1) {
      if (before[index] === commit.oid) incoming.push(index);
    }
    let lane = incoming[0];
    if (lane === undefined) {
      lane = firstFreeLane(lanes);
      if (lane === lanes.length) lanes.push(null);
    }
    for (const index of incoming) lanes[index] = null;
    lanes[lane] = null;
    const outgoing = [];
    for (const [index, parent] of parents.entries()) {
      let target = lanes.indexOf(parent);
      if (target === -1) {
        target = index === 0 ? lane : firstFreeLane(lanes);
        if (target === lanes.length) lanes.push(parent);
        else lanes[target] = parent;
      }
      outgoing.push(target);
    }
    const after = lanes.slice();
    const pass = [];
    for (let index = 0; index < Math.max(before.length, after.length); index += 1) {
      const previous = before[index] ?? null;
      if (previous !== null && previous === (after[index] ?? null)) pass.push(index);
    }
    note(lane);
    for (const index of [...incoming, ...outgoing, ...pass]) note(index);
    rows.push({ lane, incoming, outgoing, pass });
  }
  for (let index = 0; index < lanes.length; index += 1) {
    if (lanes[index] !== null) note(index);
  }
  while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
  return { rows, lanes: lanes.map((oid) => oid ?? null), laneCount };
}

function svgElement(name, attributes) {
  const element = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attributes)) {
    element.setAttribute(key, String(value));
  }
  return element;
}

function createSvg(laneCount, className, height) {
  const width = Math.max(1, laneCount) * GRAPH_LANE_WIDTH;
  return svgElement("svg", {
    class: className,
    viewBox: `0 0 ${width} ${height}`,
    width,
    height,
    "aria-hidden": "true",
    focusable: "false",
  });
}

function addPath(svg, d) {
  svg.append(svgElement("path", { d, fill: "none" }));
}

export function createGraphSvg(row, laneCount) {
  const svg = createSvg(laneCount, "git-history-graph", GRAPH_ROW_HEIGHT);
  for (const index of row.pass) {
    const x = laneX(index);
    addPath(svg, `M ${x} 0 V ${GRAPH_ROW_HEIGHT}`);
  }
  const nodeX = laneX(row.lane);
  for (const index of row.incoming) {
    const x = laneX(index);
    addPath(
      svg,
      index === row.lane
        ? `M ${nodeX} 0 V ${NODE_Y}`
        : `M ${x} 0 C ${x} ${NODE_Y - 5}, ${nodeX} ${NODE_Y - 9}, ${nodeX} ${NODE_Y}`,
    );
  }
  for (const index of row.outgoing) {
    const x = laneX(index);
    addPath(
      svg,
      index === row.lane
        ? `M ${nodeX} ${NODE_Y} V ${GRAPH_ROW_HEIGHT}`
        : `M ${nodeX} ${NODE_Y} C ${nodeX} ${NODE_Y + 5}, ${x} ${NODE_Y + 9}, ${x} ${GRAPH_ROW_HEIGHT}`,
    );
  }
  svg.append(svgElement("circle", { cx: nodeX, cy: NODE_Y, r: 3 }));
  return svg;
}

export function createGraphTail(lanes, laneCount) {
  const open = [];
  for (let index = 0; index < lanes.length; index += 1) {
    if (lanes[index] !== null) open.push(index);
  }
  if (!open.length) return null;
  const svg = createSvg(laneCount, "git-history-graph-tail", GRAPH_TAIL_HEIGHT);
  for (const index of open) {
    const x = laneX(index);
    svg.append(svgElement("line", { x1: x, y1: 0, x2: x, y2: GRAPH_TAIL_HEIGHT }));
  }
  return svg;
}
