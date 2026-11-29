// Draws a lab with Drawbridge and serves the result from a small web server on
// this machine, so the user can keep the drawing open in a browser.
//
// Two things here leave the usual path (server -> SSH -> helper):
//   - draw_topology sends the lab's cabling (node names, kinds and port names;
//     no addresses) to the Drawbridge service, which lays it out and returns SVG.
//   - the web server listens on LAB_DOJO_WEB_HOST:LAB_DOJO_WEB_PORT. It only ever
//     reads drawings saved under LAB_DOJO_WEB_DIR: a request never reaches the
//     lab host, and it answers GET only.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PAGE_JS, pageVersion, renderIndex, renderPage } from "./page.mjs";
import { cliCommand, isBare, LAB_NAME_RE, linkInterfaces, loopbackIfName, nodeByName, osIfName } from "./topology.mjs";

export const drawbridgeUrl = process.env.LAB_DOJO_DRAWBRIDGE_URL ?? "https://drawbridge.fortiknight.com/mcp";
// Loopback unless the user names an address of this machine: the page is not behind a login.
const webHost = process.env.LAB_DOJO_WEB_HOST ?? "127.0.0.1";
const webPort = Number(process.env.LAB_DOJO_WEB_PORT ?? 8930);
const webDir = process.env.LAB_DOJO_WEB_DIR ?? path.join(os.homedir(), ".cache", "lab-dojo", "drawings");

const MAX_SVG_BYTES = 4 * 1024 * 1024;
const HEALTH = "lab-dojo drawings\n";
// Text Drawbridge adds to every result; anything else it says is a note about the source.
const BOILERPLATE_RE = /^(Every label, caption|Suggested path)/;

// ------------------------------------------------------------------ the drawing

const quote = (value) => `"${String(value).replace(/["\\]/g, "\\$&")}"`;
// EOS's own short form (Et1), as `show interfaces status` prints it: full names collide on short cables.
const portLabel = (kind, eth) => (kind === "ceos" ? eth.replace(/^eth/, "Et") : eth);

/** What a node is, in Drawbridge's vocabulary. A bare cEOS node is a switch: its link ports are switchports. */
function symbol(topology, node) {
  if (node.kind === "host") return "server";
  return node.kind === "ceos" && isBare(topology) ? "switch" : "router";
}

// Layer 3 sits at the top of the drawing: routers above switches above hosts.
const LAYER = { router: 3, switch: 2, server: 1 };

/**
 * The lab as Graphviz DOT for Drawbridge: what connects to what, never where it
 * sits. The one thing it does say is which end of a cable is the upper one.
 * `status` is inspectLab(); on a deployed lab a node that is not running is
 * drawn grey.
 */
export function topologyDot(topology, status = {}) {
  const deployed = Object.keys(status).length > 0;
  const out = [`digraph ${quote(topology.name)} {`];
  for (const node of topology.nodes) {
    const down = deployed && status[node.name]?.state !== "running";
    out.push(`  ${quote(node.name)} [kind=${symbol(topology, node)} label=${quote(node.name)}${down ? ' color="#9ca3af" notes="not running"' : ""}]`);
  }
  // Two nodes joined by parallel links are peers (an MLAG pair, a port-channel): side by side, not stacked.
  const cables = new Map();
  for (const link of topology.links) {
    const pair = `${link.a.node} ${link.b.node}`;
    cables.set(pair, (cables.get(pair) ?? 0) + 1);
  }
  for (const [pair, count] of cables) {
    if (count > 1) out.push(`  { rank=same; ${pair.split(" ").map(quote).join("; ")} }`);
  }
  const layer = (end) => LAYER[symbol(topology, nodeByName(topology, end.node))];
  for (const link of topology.links) {
    // Drawbridge draws a cable from its first end down, so the higher layer goes first.
    // Two devices of one layer keep the order they were declared in.
    const ends = layer(link.a) < layer(link.b) ? [link.b, link.a] : [link.a, link.b];
    // Ports only: addresses under every port collide on a dense lab, and the page's cabling table has them.
    const [from, to] = ends.map((end) => `${quote(end.node)}:${quote(portLabel(nodeByName(topology, end.node).kind, end.interface))}`);
    out.push(`  ${from} -> ${to}`);
  }
  out.push("}");
  return `${out.join("\n")}\n`;
}

const linkState = (i) => (i.admin === "down" ? "admin down" : i.oper === "up" ? "up" : "down");

/**
 * One row per interface of a node. `live` is the node's get_interfaces() result when the
 * node was read; otherwise the rows are the addresses the lab was built with.
 */
function interfaceRows(topology, node, live) {
  const peers = new Map(linkInterfaces(topology, node).map((i) => [i.interface, `${i.peer} ${i.peer_interface}`]));
  if (live) {
    // Kernel devices FRR never uses (tunl0, sit0, ...) have neither an address nor a cable.
    const loopbackFirst = (i) => (/^(lo|Loopback)/.test(i.name) ? 0 : 1);
    return live.filter((i) => i.addresses.length || peers.has(i.name))
      .sort((x, y) => loopbackFirst(x) - loopbackFirst(y))
      .map((i) => ({ name: i.name, addresses: i.addresses, state: linkState(i), peer: peers.get(i.name) ?? "" }));
  }
  const rows = linkInterfaces(topology, node).map((i) => ({
    name: i.interface, addresses: i.ip ? [i.ip] : [], peer: `${i.peer} ${i.peer_interface}`,
  }));
  return node.loopback ? [{ name: loopbackIfName(node.kind), addresses: [`${node.loopback}/32`], peer: "" }, ...rows] : rows;
}

/**
 * Everything the page shows besides the picture. `live` maps node names to what the running nodes
 * report (see readAddresses in index.mjs), and is left out while an exercise is running.
 */
export function drawingModel(topology, status = {}, live = {}) {
  const end = (e) => `${e.node} ${osIfName(nodeByName(topology, e.node).kind, e.interface)}${e.ip ? ` ${e.ip}` : ""}`;
  return {
    lab: topology.name,
    routing: topology.routing,
    deployed: Object.keys(status).length > 0,
    drawn_at: new Date().toISOString(),
    ...(live.held_back ? { addresses_held_back: live.held_back } : {}),
    nodes: topology.nodes.map((n) => ({
      name: n.name,
      kind: n.kind,
      state: status[n.name]?.state ?? "not deployed",
      mgmt_ipv4: status[n.name]?.mgmt_ipv4,
      loopback: n.loopback,
      cli: cliCommand(topology, n),
      addresses_from: live.nodes?.[n.name] ? "device" : "plan",
      interfaces: interfaceRows(topology, n, live.nodes?.[n.name]),
    })),
    links: topology.links.map((l) => ({ a: end(l.a), b: end(l.b), subnet: l.subnet })),
  };
}

async function drawbridge(tool, args) {
  let response;
  try {
    response = await fetch(drawbridgeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "User-Agent": "lab-dojo" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new Error(`Drawbridge cannot be reached at ${drawbridgeUrl} (${error.cause?.code ?? error.cause?.message ?? error.message}). Check the network, or LAB_DOJO_DRAWBRIDGE_URL.`);
  }
  if (!response.ok) throw new Error(`Drawbridge at ${drawbridgeUrl} answered HTTP ${response.status}.`);
  let body = await response.text();
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    body = body.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).at(-1) ?? "";
  }
  let message;
  try {
    message = JSON.parse(body);
  } catch {
    throw new Error(`Drawbridge at ${drawbridgeUrl} did not answer with JSON.`);
  }
  if (message.error) throw new Error(`Drawbridge refused the request: ${message.error.message}`);
  const texts = (message.result?.content ?? []).filter((part) => part.type === "text").map((part) => part.text);
  if (message.result?.isError) throw new Error(`Drawbridge could not draw the lab: ${texts.join(" ").slice(0, 500)}`);
  return texts;
}

async function drawSvg(source, theme) {
  const [svg = "", ...rest] = await drawbridge("create_diagram", { source, kind: "svg", theme });
  if (!/^\s*(<\?xml[^>]*\?>\s*)?<svg[\s>]/.test(svg) || svg.length > MAX_SVG_BYTES) {
    throw new Error("Drawbridge did not return an SVG drawing.");
  }
  return { svg, notes: rest.filter((text) => !BOILERPLATE_RE.test(text)) };
}

/** draw_topology: draw the lab in both themes, save it for the web server, and say where the page is. */
export async function drawLab(topology, status, live = {}) {
  const source = topologyDot(topology, status);
  const [light, dark] = await Promise.all([drawSvg(source, "light"), drawSvg(source, "dark")]);
  const drawing = { ...drawingModel(topology, status, live), svg: { light: light.svg, dark: dark.svg } };
  saveDrawing(drawing);
  const web = await ensureWeb();
  const loopbackOnly = /^(127\.|::1$|localhost$)/.test(webHost);
  return {
    lab: topology.name,
    page: `${web.url}/${topology.name}`,
    drawn_at: drawing.drawn_at,
    drawn_by: drawbridgeUrl,
    interface_addresses: drawing.addresses_held_back
      ? `as the lab was built: ${drawing.addresses_held_back}`
      : `read from ${drawing.nodes.filter((n) => n.addresses_from === "device").length} running node(s); any other node shows the addresses the lab was built with`,
    ...(light.notes.length ? { drawbridge_notes: light.notes } : {}),
    ...(loopbackOnly
      ? { reachable_from: `this machine only. To open it from another machine, set LAB_DOJO_WEB_HOST to an address of this machine and reconnect the server, or forward the port: ssh -L ${webPort}:localhost:${webPort} <this machine>` }
      : { reachable_from: `any machine that can reach ${webHost} port ${webPort}; the page has no login` }),
    show_user: "Give the user the `page` link. The page shows the lab as of this call and reloads itself when you draw again.",
  };
}

// -------------------------------------------------------------------- the store

const drawingFile = (dir, lab) => path.join(dir, `${lab}.json`);

export function saveDrawing(drawing, dir = webDir) {
  if (!LAB_NAME_RE.test(drawing.lab ?? "")) throw new Error(`invalid lab name: ${drawing.lab}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Written whole, then renamed: the web server never reads half a file.
  const temp = path.join(dir, `.${drawing.lab}.${process.pid}.tmp`);
  fs.writeFileSync(temp, JSON.stringify(drawing), { mode: 0o600 });
  fs.renameSync(temp, drawingFile(dir, drawing.lab));
}

export function loadDrawing(lab, dir = webDir) {
  if (!LAB_NAME_RE.test(lab ?? "")) return null;
  try {
    const drawing = JSON.parse(fs.readFileSync(drawingFile(dir, lab), "utf8"));
    return drawing?.lab === lab && drawing.svg ? drawing : null;
  } catch {
    return null;
  }
}

export function listDrawings(dir = webDir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((n) => n.endsWith(".json")).map((n) => loadDrawing(n.slice(0, -5), dir)).filter(Boolean)
    .sort((a, b) => a.lab.localeCompare(b.lab));
}

/** A lab whose definition is gone keeps no drawing, and no action items. */
export function forgetDrawing(lab, dir = webDir) {
  if (!LAB_NAME_RE.test(lab ?? "")) return;
  fs.rmSync(drawingFile(dir, lab), { force: true });
  forgetTasks(lab, dir);
}

// ------------------------------------------------------------- the action items

// Their own folder: a redraw rewrites <lab>.json and must not touch them, and listDrawings never sees them.
const tasksFile = (dir, lab) => path.join(dir, "tasks", `${lab}.json`);
const MAX_TEXT = 1000;

/**
 * The action items Claude gives a learner for a lab, checked and numbered: phase N, steps N.1, N.2...
 * Text may use `code` and **bold**; the page escapes everything else.
 */
export function normaliseTasks(lab, { title, brief = [], phases, notes = [], first_phase: first = 1 }) {
  const text = (value, what) => {
    const s = String(value ?? "").trim();
    if (!s || s.length > MAX_TEXT) throw new Error(`${what} must be 1 to ${MAX_TEXT} characters`);
    return s;
  };
  const texts = (list, what, max) => {
    if (!Array.isArray(list) || list.length > max) throw new Error(`${what}: at most ${max} entries`);
    return list.map((v) => text(v, what));
  };
  if (!Array.isArray(phases) || !phases.length || phases.length > 20) throw new Error("phases: 1 to 20 phases");
  if (first !== 0 && first !== 1) throw new Error("first_phase must be 0 or 1");
  return {
    lab,
    title: text(title ?? "Action items", "title"),
    brief: texts(brief, "brief", 20),
    phases: phases.map((p, i) => {
      const number = first + i;
      if (!Array.isArray(p.steps) || !p.steps.length || p.steps.length > 30) throw new Error(`phase ${number}: 1 to 30 steps`);
      return {
        number,
        label: `Phase ${number}: ${text(p.title, `phase ${number} title`)}`,
        ...(p.goal ? { goal: text(p.goal, `phase ${number} goal`) } : {}),
        steps: p.steps.map((s, j) => ({
          id: `${number}.${j + 1}`,
          text: text(s.text, `step ${number}.${j + 1}`),
          details: texts(s.details ?? [], `step ${number}.${j + 1} details`, 12),
          checks: texts(s.checks ?? [], `step ${number}.${j + 1} checks`, 12),
        })),
        checks: texts(p.checks ?? [], `phase ${number} checks`, 12),
      };
    }),
    notes: texts(notes, "notes", 12),
    updated_at: new Date().toISOString(),
  };
}

export function saveTasks(tasks, dir = webDir) {
  if (!LAB_NAME_RE.test(tasks.lab ?? "")) throw new Error(`invalid lab name: ${tasks.lab}`);
  fs.mkdirSync(path.join(dir, "tasks"), { recursive: true, mode: 0o700 });
  const temp = path.join(dir, "tasks", `.${tasks.lab}.${process.pid}.tmp`);
  fs.writeFileSync(temp, JSON.stringify(tasks), { mode: 0o600 });
  fs.renameSync(temp, tasksFile(dir, tasks.lab));
}

export function loadTasks(lab, dir = webDir) {
  if (!LAB_NAME_RE.test(lab ?? "")) return null;
  try {
    const tasks = JSON.parse(fs.readFileSync(tasksFile(dir, lab), "utf8"));
    return tasks?.lab === lab && Array.isArray(tasks.phases) ? tasks : null;
  } catch {
    return null;
  }
}

export function forgetTasks(lab, dir = webDir) {
  if (LAB_NAME_RE.test(lab ?? "")) fs.rmSync(tasksFile(dir, lab), { force: true });
}

export { renderIndex, renderPage };

// ---------------------------------------------------------------- the web server

const HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};
const PAGE_CSP = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'";
// The SVG comes from another service: opened by itself it may style itself, and nothing more.
const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'";
const TEXT = "text/plain; charset=utf-8";
const HTML = "text/html; charset=utf-8";

/** Serves saved drawings and nothing else: GET only, no request reaches the lab host. */
export function createWebServer(dir = webDir) {
  return http.createServer((request, response) => {
    const send = (status, type, body, csp = PAGE_CSP, extra = {}) => {
      response.writeHead(status, { ...HEADERS, "Content-Security-Policy": csp, "Content-Type": type, ...extra });
      response.end(request.method === "HEAD" ? undefined : body);
    };
    if (request.method !== "GET" && request.method !== "HEAD") return send(405, TEXT, "GET only\n", PAGE_CSP, { Allow: "GET, HEAD" });
    let url;
    try {
      url = new URL(request.url, "http://lab-dojo");
    } catch {
      return send(400, TEXT, "bad request\n");
    }
    if (url.pathname === "/") return send(200, HTML, renderIndex(listDrawings(dir)));
    if (url.pathname === "/-/health") return send(200, TEXT, HEALTH);
    if (url.pathname === "/-/page.js") return send(200, "text/javascript; charset=utf-8", PAGE_JS);
    const match = /^\/([a-z][a-z0-9-]{0,19})(\.svg|\/version)?$/.exec(url.pathname);
    const drawing = match && loadDrawing(match[1], dir);
    if (!drawing) return send(404, TEXT, "No such drawing. Ask Claude to draw the lab.\n");
    if (match[2] === ".svg") return send(200, "image/svg+xml; charset=utf-8", drawing.svg[url.searchParams.get("theme") === "dark" ? "dark" : "light"], SVG_CSP);
    const tasks = loadTasks(match[1], dir);
    if (match[2] === "/version") return send(200, TEXT, pageVersion(drawing, tasks));
    return send(200, HTML, renderPage(drawing, { tasks }));
  });
}

const bracket = (host) => (host.includes(":") ? `[${host}]` : host);

/** The address a person types: a wildcard bind is reached by this machine's name. */
function publicUrl(host, port) {
  const shown = host === "0.0.0.0" || host === "::" ? os.hostname() : host === "127.0.0.1" || host === "::1" ? "localhost" : bracket(host);
  return `http://${shown}:${port}`;
}

async function servedByLabDojo(host, port) {
  const probe = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "[::1]" : bracket(host);
  try {
    const response = await fetch(`http://${probe}:${port}/-/health`, { signal: AbortSignal.timeout(2_000) });
    return response.ok && (await response.text()) === HEALTH;
  } catch {
    return false;
  }
}

/**
 * Starts the web server. When another lab-dojo process (a second Claude session,
 * or `npm run web`) already serves the same port, that one is used: drawings
 * are files, so every process serves the same ones.
 * `keepAlive: false` lets the MCP server exit when its client disconnects.
 */
export function startWeb({ host = webHost, port = webPort, dir = webDir, keepAlive = false } = {}) {
  return new Promise((resolve, reject) => {
    const server = createWebServer(dir);
    server.once("error", async (error) => {
      if (error.code === "EADDRINUSE" && await servedByLabDojo(host, port)) return resolve({ url: publicUrl(host, port), shared: true });
      return reject(new Error(error.code === "EADDRINUSE"
        ? `The drawing web server cannot start: port ${port} on ${host} is used by another program. Set LAB_DOJO_WEB_PORT to a free port and reconnect the server.`
        : `The drawing web server cannot listen on ${host} port ${port} (${error.code ?? error.message}). Check LAB_DOJO_WEB_HOST and LAB_DOJO_WEB_PORT.`));
    });
    server.listen(port, host, () => {
      if (!keepAlive) server.unref();
      resolve({ url: publicUrl(host, server.address().port), server });
    });
  });
}

let web;

/** The running web server, started on first use. A shared one is checked again each time: its owner may have exited. */
export async function ensureWeb() {
  if (!web?.server?.listening) web = await startWeb();
  return web;
}

/** A drawing made in an earlier session stays reachable after a restart. */
export function resumeWeb() {
  if (listDrawings().length) ensureWeb().catch(() => {});
}
