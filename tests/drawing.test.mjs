// Pure logic and a web server on this machine only: nothing here reaches the lab host or Drawbridge.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildTopology } from "../server/src/topology.mjs";
import {
  createWebServer, drawingModel, forgetDrawing, listDrawings, loadDrawing, loadTasks, normaliseTasks, renderPage, saveDrawing, saveTasks, topologyDot,
} from "../server/src/drawing.mjs";

const mlag = () => buildTopology({
  name: "mlag-lab",
  routing: "bare",
  nodes: [{ name: "sw1", kind: "ceos" }, { name: "sw2", kind: "ceos" }, { name: "srv1", kind: "host" }, { name: "r1", kind: "frr" }],
  links: [{ a: "sw1", b: "sw2" }, { a: "sw1", b: "sw2" }, { a: "srv1", b: "sw1" }, { a: "sw2", b: "r1" }],
});
const running = (topology) => Object.fromEntries(topology.nodes.map((n, i) => [n.name, { state: "running", mgmt_ipv4: `172.20.20.${i + 2}` }]));

test("the drawing source says what each node is and names both ports of every cable", () => {
  const dot = topologyDot(mlag());
  assert.match(dot, /^digraph "mlag-lab" \{/);
  // A bare cEOS node is a switch, an FRR node a router, a host a server.
  assert.match(dot, /"sw1" \[kind=switch label="sw1"\]/);
  assert.match(dot, /"r1" \[kind=router label="r1"\]/);
  assert.match(dot, /"srv1" \[kind=server label="srv1"\]/);
  // Parallel links make the two switches peers, drawn side by side.
  assert.match(dot, /\{ rank=same; "sw1"; "sw2" \}/);
  assert.match(dot, /"sw1":"Et1" -> "sw2":"Et1"\n/);
  assert.match(dot, /"sw1":"Et2" -> "sw2":"Et2"\n/);
  // Layer 3 on top: a cable runs from the router down to the switch, and from the
  // switch down to the host, whatever order the lab declared them in.
  assert.match(dot, /"r1":"eth1" -> "sw2":"Et3"\n/);
  assert.match(dot, /"sw1":"Et3" -> "srv1":"eth1"\n/);
  // Layout is Drawbridge's job.
  assert.doesNotMatch(dot, /pos=|width=|height=/);
});

test("a routed lab draws routers, keeps addresses to the page, and shows a stopped node grey", () => {
  const ring = buildTopology({ name: "ring3", template: "ring", size: 3, routing: "ospf", node_kinds: { r3: "ceos" } });
  const dot = topologyDot(ring, { r1: { state: "running" }, r2: { state: "exited" }, r3: { state: "running" } });
  assert.match(dot, /"r3" \[kind=router label="r3"\]/);
  assert.match(dot, /"r1":"eth1" -> "r2":"eth1"\n/);
  // Only names go to Drawbridge; the page's own cabling table carries the addresses.
  assert.doesNotMatch(dot, /10\.\d+\.\d+\.\d+/);
  assert.equal(drawingModel(ring).links[0].a, "r1 eth1 10.1.2.1");
  assert.equal(drawingModel(ring).links[0].subnet, "10.1.2.0/30");
  assert.match(dot, /"r2" \[kind=router label="r2" color="#9ca3af" notes="not running"\]/);
  assert.doesNotMatch(dot, /rank=same/);
  // Not deployed: no state to show, so nothing is greyed out.
  assert.doesNotMatch(topologyDot(ring), /color=/);
});

test("the page lists access details and escapes everything it shows", () => {
  const topology = mlag();
  const drawing = { ...drawingModel(topology, running(topology)), svg: { light: "<svg/>", dark: "<svg/>" } };
  const page = renderPage(drawing);
  assert.match(page, /4 of 4 nodes running/);
  assert.match(page, /docker exec -it clab-mlag-lab-sw1 Cli/);
  assert.match(page, /<code>sw1 Ethernet3<\/code><\/td><td><code>srv1 eth1<\/code>/);
  assert.match(page, /src="\/mlag-lab\.svg\?theme=light"/);

  drawing.nodes[0].mgmt_ipv4 = '<script>alert("x")</script>';
  assert.doesNotMatch(renderPage(drawing), /<script>alert/);
  assert.match(renderPage({ ...drawing, deployed: false }), /Not deployed/);
});

test("the page links to the Containerlab web app only when one is set", () => {
  const topology = mlag();
  const drawing = { ...drawingModel(topology, running(topology)), svg: { light: "<svg/>", dark: "<svg/>" } };
  assert.doesNotMatch(renderPage(drawing, { clabWeb: "" }), /Open in Containerlab/);
  assert.match(renderPage(drawing, { clabWeb: "https://10.0.0.1:3001" }), /<a class="button" href="https:\/\/10\.0\.0\.1:3001" target="_blank" rel="noopener">Open in Containerlab/);
});

test("the page lists every interface's addresses, from the devices when they were read", () => {
  const ring = buildTopology({ name: "ring3", template: "ring", size: 3, routing: "ospf", node_kinds: { r3: "ceos" } });
  const status = running(ring);

  // Not read: the addresses the lab was built with, loopback first, with the neighbour.
  const built = drawingModel(ring, status);
  const r1 = built.nodes.find((n) => n.name === "r1");
  assert.equal(r1.addresses_from, "plan");
  assert.deepEqual(r1.interfaces[0], { name: "lo", addresses: [`${r1.loopback}/32`], peer: "" });
  assert.deepEqual(r1.interfaces[1], { name: "eth1", addresses: ["10.1.2.1/30"], peer: "r2 eth1" });
  assert.equal(built.nodes.find((n) => n.name === "r3").interfaces[0].name, "Loopback0");

  // Read: what the router reports, including addresses the plan never had; unused kernel devices are dropped.
  const live = { nodes: { r1: [
    { name: "lo", admin: "up", oper: "up", addresses: ["10.255.0.1/32", "192.0.2.1/24"] },
    { name: "eth1", admin: "down", oper: "down", addresses: ["10.1.2.1/30"] },
    { name: "tunl0", admin: "down", oper: "down", addresses: [] },
  ] } };
  const read = drawingModel(ring, status, live).nodes.find((n) => n.name === "r1");
  assert.equal(read.addresses_from, "device");
  assert.deepEqual(read.interfaces.map((i) => i.name), ["lo", "eth1"]);
  assert.equal(read.interfaces[1].state, "admin down");
  assert.equal(read.interfaces[1].peer, "r2 eth1");

  const page = renderPage({ ...drawingModel(ring, status, live), svg: { light: "<svg/>", dark: "<svg/>" } });
  assert.match(page, /<section class="tab" id="devices"/);
  assert.match(page, /<span class="addr">192\.0\.2\.1\/24<\/span>/);
  assert.match(page, /class="down">admin down</);

  // Held back during an exercise: the page says so, and shows the plan.
  const held = drawingModel(ring, status, { held_back: "an exercise is active" });
  assert.ok(held.nodes.every((n) => n.addresses_from === "plan"));
  assert.match(renderPage({ ...held, svg: { light: "<svg/>", dark: "<svg/>" } }), /not read from the devices: an exercise is active/);
});

test("the web server serves saved drawings, GET only, and nothing outside its folder", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lab-dojo-drawings-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const topology = mlag();
  const drawing = { ...drawingModel(topology, running(topology)), svg: { light: "<svg>light</svg>", dark: "<svg>dark</svg>" } };
  saveDrawing(drawing, dir);
  fs.writeFileSync(path.join(dir, "secret.txt"), "not a drawing");
  assert.deepEqual(listDrawings(dir).map((d) => d.lab), ["mlag-lab"]);
  assert.throws(() => saveDrawing({ ...drawing, lab: "../escape" }, dir), /invalid lab name/);
  assert.equal(loadDrawing("../secret", dir), null);

  const server = createWebServer(dir);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const get = (url, init) => fetch(`http://127.0.0.1:${server.address().port}${url}`, init);

  const page = await get("/mlag-lab");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
  assert.match(await page.text(), /<h1>mlag-lab<\/h1>/);
  assert.match(await (await get("/")).text(), /href="\/mlag-lab"/);

  const svg = await get("/mlag-lab.svg?theme=dark");
  assert.equal(svg.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  // A drawing opened by itself must not be able to run script.
  assert.doesNotMatch(svg.headers.get("content-security-policy"), /script-src/);
  assert.equal(await svg.text(), "<svg>dark</svg>");
  assert.equal(await (await get("/mlag-lab.svg")).text(), "<svg>light</svg>");
  assert.equal(await (await get("/mlag-lab/version")).text(), drawing.drawn_at);

  for (const url of ["/nope", "/secret.txt", "/..%2Fsecret.txt", "/mlag-lab.json", "/MLAG-LAB"]) {
    assert.equal((await get(url)).status, 404, url);
  }
  assert.equal((await get("/mlag-lab", { method: "POST" })).status, 405);

  forgetDrawing("mlag-lab", dir);
  assert.equal((await get("/mlag-lab")).status, 404);
});

test("a host's interfaces come from ip -j addr, without lo, eth0 or link-local addresses", async () => {
  const { parseHostInterfaces } = await import("../server/src/drivers.mjs");
  const out = `$ ip -j addr\n${JSON.stringify([
    { ifname: "lo", flags: ["LOOPBACK", "UP"], operstate: "UNKNOWN", addr_info: [{ family: "inet", local: "127.0.0.1", prefixlen: 8, scope: "host" }] },
    { ifname: "eth0", flags: ["UP"], operstate: "UP", addr_info: [{ family: "inet", local: "172.20.20.4", prefixlen: 24, scope: "global" }] },
    { ifname: "eth1", flags: ["UP", "LOWER_UP"], operstate: "UP", mtu: 1500, addr_info: [
      { family: "inet", local: "10.4.8.2", prefixlen: 30, scope: "global" },
      { family: "inet6", local: "fe80::1", prefixlen: 64, scope: "link" }] },
  ])}\n`;
  assert.deepEqual(parseHostInterfaces(out), [{ name: "eth1", admin: "up", oper: "up", mtu: 1500, addresses: ["10.4.8.2/30"] }]);
});

test("action items are numbered, escaped, kept apart from the drawing and shown as their own tab", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lab-dojo-tasks-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const topology = mlag();
  const drawing = { ...drawingModel(topology, running(topology)), svg: { light: "<svg/>", dark: "<svg/>" } };
  // No action items: no tab for them.
  assert.doesNotMatch(renderPage(drawing), /id="tasks"/);

  const tasks = normaliseTasks("mlag-lab", {
    title: "Build MLAG",
    first_phase: 0,
    brief: ["Keep **srv1** reachable"],
    phases: [
      { title: "Baseline", steps: [{ text: "Record `show mlag`", details: ["on sw1"] }] },
      { title: "Peer link", goal: "Bring the peer up", steps: [{ text: "<script>x</script>" }, { text: "Two", checks: ["MLAG is active"] }], checks: ["ping works"] },
    ],
  });
  assert.deepEqual(tasks.phases.map((p) => p.label), ["Phase 0: Baseline", "Phase 1: Peer link"]);
  assert.deepEqual(tasks.phases[1].steps.map((s) => s.id), ["1.1", "1.2"]);
  assert.throws(() => normaliseTasks("mlag-lab", { phases: [] }), /1 to 20 phases/);
  assert.throws(() => normaliseTasks("mlag-lab", { phases: [{ title: "x", steps: [{ text: "" }] }] }), /step 1.1/);

  // Stored beside the drawing, never listed as one, and gone when the drawing is forgotten.
  saveDrawing(drawing, dir);
  saveTasks(tasks, dir);
  assert.equal(loadTasks("mlag-lab", dir).title, "Build MLAG");
  assert.deepEqual(listDrawings(dir).map((d) => d.lab), ["mlag-lab"]);

  const page = renderPage(drawing, { tasks });
  assert.match(page, /<a href="#tasks">Action items<span class="count" data-total>0 \/ 3<\/span><\/a>/);
  assert.match(page, /<input type="checkbox" data-step="1\.2" data-phase="1">/);
  assert.match(page, /Record <code>show mlag<\/code>/);
  assert.match(page, /Keep <b>srv1<\/b> reachable/);
  assert.match(page, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.doesNotMatch(page, /<script>x/);
  assert.match(page, /data-drawn="[^"]+ [^"]+"/);

  forgetDrawing("mlag-lab", dir);
  assert.equal(loadTasks("mlag-lab", dir), null);
});
