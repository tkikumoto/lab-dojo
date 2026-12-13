// Node positions for Containerlab's graph view (TopoViewer). The helper's
// `put-layout` action writes them to <lab>.clab.yml.annotations.json, which the
// viewer reads when it opens the lab. Pure: no lab host access here.
import { nodeIcon } from "./topology.mjs";

const COL = 300; // horizontal step
const ROW = 260; // vertical step between layers
const MARGIN = 100;

function adjacency(topology) {
  const adj = new Map(topology.nodes.map((n) => [n.name, new Set()]));
  for (const l of topology.links) {
    adj.get(l.a.node).add(l.b.node);
    adj.get(l.b.node).add(l.a.node);
  }
  return adj;
}

function circle(names, cx, cy, r) {
  return names.map((name, i) => {
    const a = -Math.PI / 2 + (2 * Math.PI * i) / names.length;
    return [name, cx + r * Math.cos(a), cy + r * Math.sin(a)];
  });
}

function templatePositions(topology) {
  const names = topology.nodes.map((n) => n.name);
  switch (topology.template) {
    case "line":
      return names.map((name, i) => [name, i * 240, 0]);
    case "ring":
    case "full-mesh":
      return circle(names, 0, 0, Math.max(200, names.length * 50));
    case "star":
      return [[names[0], 0, 0], ...circle(names.slice(1), 0, 0, Math.max(220, names.length * 45))];
    case "leaf-spine": {
      const row = (list, y) => list.map((name, i) => [name, (i - (list.length - 1) / 2) * COL, y]);
      return [...row(names.filter((n) => n.startsWith("spine")), 0), ...row(names.filter((n) => !n.startsWith("spine")), ROW)];
    }
    default:
      return null;
  }
}

/** A pair is two connected nodes named <stem>-1/-2 (or -a/-b, _1/_2): drawn side by side. */
function groupNodes(infra, adj) {
  const stemOf = (name) => /^(.+)[-_](\d{1,2}|[ab])$/.exec(name)?.[1];
  const byStem = new Map();
  for (const n of infra) {
    const stem = stemOf(n.name);
    if (stem) byStem.set(stem, [...(byStem.get(stem) ?? []), n.name]);
  }
  const groupOf = new Map();
  const groups = [];
  for (const n of infra) {
    if (groupOf.has(n.name)) continue;
    const mates = byStem.get(stemOf(n.name)) ?? [];
    const members = mates.length === 2 && adj.get(mates[0]).has(mates[1]) ? mates : [n.name];
    const g = { id: groups.length, members };
    groups.push(g);
    for (const m of members) groupOf.set(m, g);
  }
  return { groups, groupOf };
}

/**
 * Custom labs: switches and routers in layers by distance from the first node,
 * pairs side by side, and each host next to the pair or node it connects to.
 */
function customPositions(topology, adj) {
  const infra = topology.nodes.filter((n) => n.kind !== "host");
  const hosts = topology.nodes.filter((n) => n.kind === "host");
  const pos = new Map();
  const { groups, groupOf } = groupNodes(infra, adj);

  // Layers: breadth-first over groups; a disconnected part starts a new layer below.
  const gAdj = new Map(groups.map((g) => [g, new Set()]));
  for (const g of groups) {
    for (const m of g.members) for (const peer of adj.get(m)) {
      const h = groupOf.get(peer);
      if (h && h !== g) gAdj.get(g).add(h);
    }
  }
  const layerOf = new Map();
  const layers = [];
  for (const start of groups) {
    if (layerOf.has(start)) continue;
    const base = layers.length;
    layerOf.set(start, base);
    const queue = [start];
    while (queue.length) {
      const g = queue.shift();
      const L = layerOf.get(g);
      (layers[L] ??= []).push(g);
      for (const h of gAdj.get(g)) if (!layerOf.has(h)) { layerOf.set(h, L + 1); queue.push(h); }
    }
  }

  // Place layer by layer; order each layer by the mean x of its neighbours above.
  const centre = new Map();
  layers.forEach((layer, L) => {
    if (L > 0) {
      const bary = (g) => {
        const xs = [...gAdj.get(g)].filter((h) => centre.has(h)).map((h) => centre.get(h));
        return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : Infinity;
      };
      layer.sort((a, b) => bary(a) - bary(b) || a.id - b.id);
    }
    const widths = layer.map((g) => (g.members.length === 2 ? 2 * COL : 0));
    const total = widths.reduce((a, b) => a + b, 0) + COL * (layer.length - 1);
    let x = -total / 2;
    layer.forEach((g, i) => {
      g.members.forEach((m, k) => pos.set(m, [x + k * 2 * COL, L * ROW]));
      centre.set(g, x + widths[i] / 2);
      x += widths[i] + COL;
    });
  });

  // Hosts: centred between the two nodes of a pair they connect to (above the
  // pair, or below it on the last layer), or beside a single node.
  const spread = new Map();
  const loose = [];
  for (const h of hosts) {
    const peers = [...adj.get(h.name)].filter((p) => groupOf.has(p));
    if (!peers.length) { loose.push(h.name); continue; }
    const g = groupOf.get(peers[0]);
    const whole = g.members.length === 2 && peers.every((p) => g.members.includes(p));
    const key = whole ? `g${g.id}` : peers[0];
    const k = spread.get(key) ?? 0;
    spread.set(key, k + 1);
    const L = layerOf.get(g);
    const below = layers.length > 1 && L === layers.length - 1;
    if (whole) {
      const offset = k === 0 ? 0 : (k % 2 ? 1 : -1) * Math.ceil(k / 2) * 200;
      pos.set(h.name, [centre.get(g) + offset, L * ROW + (below ? 1 : -1) * ROW / 2]);
    } else {
      const [px, py] = pos.get(peers[0]);
      pos.set(h.name, [px + 150 + 180 * k, py + (below ? 1 : -1) * ROW / 2]);
    }
  }
  const bottom = Math.max(0, ...[...pos.values()].map(([, y]) => y)) + ROW;
  loose.forEach((name, i) => pos.set(name, [i * 200, bottom]));
  return [...pos].map(([name, [x, y]]) => [name, x, y]);
}

/** [{ name, x, y, icon }] for every node, with whole-number coordinates from MARGIN. */
export function layoutTopology(topology) {
  const adj = adjacency(topology);
  const raw = templatePositions(topology) ?? customPositions(topology, adj);
  const minX = Math.min(...raw.map(([, x]) => x));
  const minY = Math.min(...raw.map(([, , y]) => y));
  const byName = new Map(topology.nodes.map((n) => [n.name, n]));
  return raw.map(([name, x, y]) => ({
    name,
    x: Math.round(x - minX + MARGIN),
    y: Math.round(y - minY + MARGIN),
    icon: nodeIcon(topology, byName.get(name)),
  }));
}

/** The line-oriented spec the helper's put-layout action reads: `pos <node> <x> <y> <icon>`. */
export function layoutSpec(topology) {
  return layoutTopology(topology).map((p) => `pos ${p.name} ${p.x} ${p.y} ${p.icon}`).join("\n") + "\n";
}
