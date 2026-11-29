// The lab page and the index, as HTML strings. Pure: the web server in
// drawing.mjs hands in what was saved, and nothing here reads a file or the network.
//
// The page is four tabs (Overview, Action items, Devices, Cabling). Without
// script every tab shows, one under another; page.js turns them into tabs,
// keeps the learner's ticks in this browser's localStorage, filters the device
// cards and copies CLI commands.

export const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Escaped text with `code` and **bold** only: action items are written by Claude, not HTML. */
export function inline(text) {
  return escapeHtml(text).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
}

// Containerlab's own web app (containerlab.app), when the user runs one: the page links to it. http(s) only.
export const clabWebUrl = /^https?:\/\/[^\s"'<>]+$/.test(process.env.LAB_DOJO_CLAB_WEB_URL ?? "") ? process.env.LAB_DOJO_CLAB_WEB_URL : "";

const ROUTING_TEXT = {
  bare: "cabling only, nothing configured at start",
  none: "addresses only, no routing at start",
  ospf: "OSPF",
  ebgp: "eBGP",
  "ibgp-ospf": "iBGP over OSPF",
};
const KIND_TEXT = { frr: "FRR router", ceos: "Arista cEOS", host: "Linux host" };

/** What /<lab>/version answers: the page reloads when the drawing or its action items change. */
export const pageVersion = (drawing, tasks) => (tasks ? `${drawing.drawn_at} ${tasks.updated_at}` : drawing.drawn_at);

const PAGE_CSS = `
:root {
  --bg: #f3f5f8; --surface: #fff; --sunken: #f7f8fa; --line: #dde2ea; --fg: #1c2333; --muted: #5f6b81;
  --accent: #2557d6; --accent-bg: #e8eefc; --ok: #1f7a55; --ok-bg: #e3f3ec; --off: #5f6b81; --off-bg: #e6e9ef; --warn: #b4460c;
  color-scheme: light dark;
}
@media (prefers-color-scheme: dark) { :root {
  --bg: #13151a; --surface: #1c1f25; --sunken: #171a1f; --line: #2c313a; --fg: #e7eaf1; --muted: #9aa3b5;
  --accent: #7ea2ff; --accent-bg: #1f2a45; --ok: #6fd3a6; --ok-bg: #173327; --off: #9aa3b5; --off-bg: #2c313a; --warn: #fb923c;
} }
* { box-sizing: border-box; }
html { scroll-padding-top: 120px; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
a { color: inherit; }
p { margin: 0; }
h1 { margin: 0; font-size: 22px; line-height: 1.2; }
h2 { margin: 0; font-size: 17px; }
h3 { margin: 0; font-size: 15px; }
code, .num { font: 13px ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
.num { white-space: nowrap; }

/* Header and tab bar stay on screen. */
.top { position: sticky; top: 0; z-index: 5; background: var(--surface); border-bottom: 1px solid var(--line); }
.bar-inner, .wrap { max-width: 1480px; margin: 0 auto; padding: 0 24px; }
.title { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding-top: 14px; }
.title.solo { padding-bottom: 14px; }
.title .links { margin-left: auto; display: flex; gap: 8px; }
.meta { display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: center; color: var(--muted); font-size: 13px; }
.pill { padding: 1px 10px; border-radius: 999px; font-size: 12.5px; font-weight: 500; white-space: nowrap; background: var(--off-bg); color: var(--off); }
.pill.ok { background: var(--ok-bg); color: var(--ok); }
.button { padding: 5px 14px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--fg); font-size: 14px; font-weight: 500; text-decoration: none; white-space: nowrap; }
.button:hover { border-color: var(--muted); }
nav.tabs { display: flex; gap: 4px; margin-top: 10px; overflow-x: auto; }
nav.tabs a { padding: 9px 14px; border-bottom: 2px solid transparent; color: var(--muted); font-weight: 500; text-decoration: none; white-space: nowrap; }
nav.tabs a:hover { color: var(--fg); }
nav.tabs a[aria-current="page"] { color: var(--accent); border-bottom-color: var(--accent); }
nav.tabs .count { margin-left: 6px; padding: 0 7px; border-radius: 999px; background: var(--off-bg); font-size: 12px; }

.wrap { padding-top: 24px; padding-bottom: 56px; }
.tab { display: grid; gap: 20px; }
.tab + .tab { margin-top: 40px; }
.js .tab:not(.active) { display: none; }
.js .tab + .tab { margin-top: 0; }
.head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px 16px; }
.head .note { margin: 0; }
.note { color: var(--muted); font-size: 13px; }
.panel { border: 1px solid var(--line); border-radius: 12px; background: var(--surface); }

/* Overview */
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; }
.tile { padding: 14px 16px; text-decoration: none; display: block; }
a.tile:hover { border-color: var(--muted); }
.tile b { display: block; font-size: 24px; line-height: 1.2; font-variant-numeric: tabular-nums; }
.tile span { color: var(--muted); font-size: 13px; }
figure { margin: 0; overflow: hidden; }
figure a { display: block; }
figure img { display: block; width: 100%; height: auto; max-height: calc(100vh - 260px); min-height: 420px; object-fit: contain; }

/* Tables */
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 14px; }
th, td { text-align: left; padding: 8px 14px; border-bottom: 1px solid var(--line); vertical-align: top; }
tr:last-child td { border-bottom: 0; }
th { font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); white-space: nowrap; background: var(--sunken); }
td code { white-space: nowrap; }

/* Devices */
.tools { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
input[type="search"] { flex: 1 1 280px; max-width: 420px; padding: 8px 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--fg); font: inherit; }
input[type="search"]:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(440px, 1fr)); gap: 16px; align-items: start; }
.card { overflow: hidden; }
.card header { padding: 12px 14px; border-bottom: 1px solid var(--line); display: grid; gap: 6px; }
.card .name { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.card .name .kind { color: var(--muted); font-size: 13px; }
.card .name .from { margin-left: auto; color: var(--muted); font-size: 12px; }
.card .access { display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: center; color: var(--muted); font-size: 13px; }
.card td, .card th { padding: 6px 14px; }
.addr { display: block; }
.down { color: var(--warn); font-weight: 500; }
.copy { padding: 2px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); color: var(--muted); font: 12px system-ui, sans-serif; cursor: pointer; }
.copy:hover { color: var(--fg); border-color: var(--muted); }
.cli { display: inline-flex; gap: 6px; align-items: center; }
.cli code { padding: 2px 6px; border-radius: 5px; background: var(--sunken); color: var(--fg); }
.hidden { display: none; }

/* Action items: a phase list on the left, the phases on the right. */
.tasks { display: grid; grid-template-columns: 250px minmax(0, 1fr); gap: 24px; align-items: start; }
.toc { position: sticky; top: 130px; padding: 8px; display: grid; gap: 2px; }
.toc a { display: grid; grid-template-columns: 1fr auto; gap: 2px 8px; padding: 8px 10px; border-radius: 8px; text-decoration: none; font-size: 14px; }
.toc a:hover { background: var(--sunken); }
.toc a .n { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.toc a.done { color: var(--ok); }
.meter { grid-column: 1 / -1; height: 4px; border-radius: 2px; background: var(--off-bg); overflow: hidden; }
.meter i { display: block; height: 100%; width: 0; background: var(--ok); transition: width .2s; }
.phases { display: grid; gap: 16px; }
.brief { padding: 16px 18px; border-left: 4px solid var(--accent); }
.brief h2 { margin-bottom: 8px; }
.brief ul, .notes ul { margin: 6px 0 0; padding-left: 20px; }
.brief li + li, .notes li + li { margin-top: 4px; }
details.phase > summary { list-style: none; cursor: pointer; padding: 14px 18px; display: grid; grid-template-columns: auto 1fr auto; gap: 4px 12px; align-items: center; }
details.phase > summary::-webkit-details-marker { display: none; }
details.phase > summary::before { content: "▸"; color: var(--muted); transition: transform .15s; }
details.phase[open] > summary::before { transform: rotate(90deg); }
details.phase > summary .n { color: var(--muted); font-size: 13px; font-variant-numeric: tabular-nums; }
details.phase > summary .meter { grid-column: 2 / -1; }
details.phase.done > summary h3 { color: var(--ok); }
.phase-body { padding: 0 18px 16px 44px; display: grid; gap: 12px; }
.goal { color: var(--muted); }
ol.steps { margin: 0; padding: 0; list-style: none; display: grid; gap: 10px; }
ol.steps > li { display: grid; grid-template-columns: auto 1fr; gap: 4px 10px; }
ol.steps label { display: contents; cursor: pointer; }
ol.steps input { margin: 4px 0 0; width: 16px; height: 16px; accent-color: var(--ok); cursor: pointer; }
ol.steps .id { font-weight: 600; margin-right: 6px; font-variant-numeric: tabular-nums; }
ol.steps input:checked + span { color: var(--muted); }
ol.steps input:checked + span .text { text-decoration: line-through; text-decoration-color: var(--muted); }
ul.sub { grid-column: 2; margin: 0; padding-left: 18px; color: var(--fg); font-size: 14px; }
ul.checks { margin: 0; padding: 10px 14px; list-style: none; display: grid; gap: 4px; border-radius: 8px; background: var(--ok-bg); font-size: 14px; }
ul.checks li::before { content: "✓"; color: var(--ok); font-weight: 700; margin-right: 8px; }
ul.checks.in-step { grid-column: 2; }
.ask { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; color: var(--muted); font-size: 13px; }
.notes { padding: 14px 18px; }

ul.labs { margin: 0; padding: 0; list-style: none; display: grid; gap: 8px; }
ul.labs a { display: block; padding: 12px 16px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); text-decoration: none; }
ul.labs span { color: var(--muted); font-size: 13px; margin-left: 10px; }

@media (max-width: 980px) { .tasks { grid-template-columns: minmax(0, 1fr); } .toc { position: static; } }
@media (max-width: 560px) { .cards { grid-template-columns: minmax(0, 1fr); } .bar-inner, .wrap { padding-left: 14px; padding-right: 14px; } }
`;

// Tabs, ticks, device filter, copy buttons, local times, and a reload when Claude draws again.
export const PAGE_JS = `
const root = document.documentElement;
root.classList.add("js");
for (const el of document.querySelectorAll("time[datetime]")) el.textContent = new Date(el.dateTime).toLocaleString();

// Tabs: the hash names the tab, so a reload or a shared link keeps it.
const tabs = [...document.querySelectorAll(".tab")];
function show() {
  const id = location.hash.slice(1);
  const tab = tabs.find((t) => t.id === id) ?? tabs.find((t) => t.contains(document.getElementById(id))) ?? tabs[0];
  if (!tab) return;
  for (const t of tabs) t.classList.toggle("active", t === tab);
  for (const a of document.querySelectorAll("nav.tabs a")) {
    if (a.hash === "#" + tab.id) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  }
  const target = document.getElementById(id);
  if (target && target !== tab) target.scrollIntoView();
  else window.scrollTo(0, 0);
}
addEventListener("hashchange", show);
show();

// Ticks live in this browser only, per lab and step.
const key = "lab-dojo:" + root.dataset.lab + ":done";
let done = {};
try { done = JSON.parse(localStorage.getItem(key) ?? "{}"); } catch {}
const boxes = [...document.querySelectorAll("input[data-step]")];
function progress() {
  const count = (list) => [list.filter((b) => b.checked).length, list.length];
  for (const phase of document.querySelectorAll("[data-phase]")) {
    const [d, n] = count(boxes.filter((b) => b.dataset.phase === phase.dataset.phase));
    for (const el of document.querySelectorAll('[data-progress="' + phase.dataset.phase + '"]')) {
      el.querySelector(".n").textContent = d + " / " + n;
      el.querySelector(".meter i").style.width = (n ? (100 * d) / n : 0) + "%";
      el.classList.toggle("done", n > 0 && d === n);
    }
    phase.classList.toggle("done", n > 0 && d === n);
  }
  const [d, n] = count(boxes);
  for (const el of document.querySelectorAll("[data-total]")) el.textContent = d + " / " + n;
}
for (const box of boxes) {
  box.checked = Boolean(done[box.dataset.step]);
  box.addEventListener("change", () => {
    if (box.checked) done[box.dataset.step] = true; else delete done[box.dataset.step];
    try { localStorage.setItem(key, JSON.stringify(done)); } catch {}
    progress();
  });
}
// A finished phase folds away on load; the first unfinished one stays open.
progress();
for (const phase of document.querySelectorAll("details.phase.done")) phase.open = false;
for (const button of document.querySelectorAll("[data-reset]")) button.addEventListener("click", () => {
  if (!confirm("Clear every tick on this lab?")) return;
  done = {};
  try { localStorage.removeItem(key); } catch {}
  for (const box of boxes) box.checked = false;
  for (const phase of document.querySelectorAll("details.phase")) phase.open = true;
  progress();
});

// Device filter: matches a node's name, kind, addresses or neighbours.
const search = document.querySelector("input[data-filter]");
if (search) search.addEventListener("input", () => {
  const q = search.value.trim().toLowerCase();
  let shown = 0;
  for (const card of document.querySelectorAll(".card[data-search]")) {
    const hit = !q || card.dataset.search.includes(q);
    card.classList.toggle("hidden", !hit);
    shown += hit;
  }
  document.querySelector("[data-shown]").textContent = q ? shown + " shown" : "";
});

// Copy: the clipboard API needs https or localhost; otherwise fall back to a selection.
for (const button of document.querySelectorAll("button[data-copy]")) button.addEventListener("click", async () => {
  const text = button.dataset.copy;
  try { await navigator.clipboard.writeText(text); }
  catch {
    const area = Object.assign(document.createElement("textarea"), { value: text });
    document.body.append(area); area.select(); document.execCommand("copy"); area.remove();
  }
  const label = button.textContent;
  button.textContent = "Copied";
  setTimeout(() => (button.textContent = label), 1200);
});

// The drawing opened on its own follows the theme the page shows, and changes with it.
const dark = matchMedia("(prefers-color-scheme: dark)");
const theme = () => {
  for (const a of document.querySelectorAll("a[data-themed]")) a.href = a.dataset.themed + "?theme=" + (dark.matches ? "dark" : "light");
};
dark.addEventListener("change", theme);
theme();

if (root.dataset.lab) {
  setInterval(async () => {
    try {
      const response = await fetch("/" + root.dataset.lab + "/version", { cache: "no-store" });
      if (response.ok && (await response.text()) !== root.dataset.drawn) location.reload();
    } catch {}
  }, 5000);
}
`;

function shell(title, attrs, body) {
  return `<!doctype html>
<html lang="en"${attrs}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${PAGE_CSS}</style>
<script src="/-/page.js" defer></script>
</head>
<body>
${body}
</body>
</html>
`;
}

const drawnAt = (drawing) => `<time datetime="${escapeHtml(drawing.drawn_at)}">${escapeHtml(drawing.drawn_at)}</time>`;
const copyButton = (text, label = "Copy") => `<button type="button" class="copy" data-copy="${escapeHtml(text)}">${label}</button>`;

function stateSummary(drawing) {
  if (!drawing.deployed) return '<span class="pill">Not deployed</span>';
  const running = drawing.nodes.filter((n) => n.state === "running").length;
  return `<span class="pill${running === drawing.nodes.length ? " ok" : ""}">${running} of ${drawing.nodes.length} nodes running</span>`;
}

const meter = '<span class="meter"><i></i></span>';

// ------------------------------------------------------------------ the tabs

function overviewTab(drawing, tasks) {
  const lab = escapeHtml(drawing.lab);
  const addresses = drawing.nodes.reduce((sum, n) => sum + (n.interfaces ?? []).reduce((s, i) => s + i.addresses.length, 0), 0);
  const running = drawing.nodes.filter((n) => n.state === "running").length;
  const steps = tasks ? tasks.phases.reduce((sum, p) => sum + p.steps.length, 0) : 0;
  const alt = `Topology of lab ${lab}: ${drawing.links.map((l) => `${escapeHtml(l.a)} to ${escapeHtml(l.b)}`).join("; ")}.`;
  return `<section class="tab" id="overview" aria-label="Overview">
<div class="tiles">
<a class="panel tile" href="#devices"><b>${drawing.deployed ? `${running} / ${drawing.nodes.length}` : drawing.nodes.length}</b><span>${drawing.deployed ? "nodes running" : "nodes, not deployed"}</span></a>
<a class="panel tile" href="#cabling"><b>${drawing.links.length}</b><span>cables</span></a>
<a class="panel tile" href="#devices"><b>${addresses}</b><span>interface addresses</span></a>
${tasks ? `<a class="panel tile" href="#tasks"><b data-total>0 / ${steps}</b><span>action items done</span></a>` : ""}
</div>
<figure class="panel">
<a href="/${lab}.svg?theme=light" data-themed="/${lab}.svg" target="_blank" rel="noopener" title="Open the drawing on its own, to zoom">
<picture>
<source srcset="/${lab}.svg?theme=dark" media="(prefers-color-scheme: dark)">
<img src="/${lab}.svg?theme=light" alt="${alt}">
</picture>
</a>
</figure>
<p class="note">Click the drawing to open it on its own and zoom. This is the lab as it was when it was drawn: ask Claude to draw it again after a change, and this page reloads by itself.</p>
</section>`;
}

function tasksTab(drawing, tasks) {
  const lab = drawing.lab;
  const toc = tasks.phases.map((p) => `<a href="#phase-${p.number}" data-progress="${p.number}"><span>${escapeHtml(p.label)}</span><span class="n"></span>${meter}</a>`).join("\n");
  const list = (items, cls) => (items?.length ? `<ul class="${cls}">${items.map((c) => `<li>${inline(c)}</li>`).join("")}</ul>` : "");
  const phases = tasks.phases.map((p) => {
    const steps = p.steps.map((s) => `<li><label><input type="checkbox" data-step="${escapeHtml(s.id)}" data-phase="${p.number}">`
      + `<span><span class="id">${escapeHtml(s.id)}</span><span class="text">${inline(s.text)}</span></span></label>`
      + `${list(s.details, "sub")}${list(s.checks, "checks in-step")}</li>`).join("\n");
    const ask = `Check phase ${p.number}`;
    return `<details class="phase panel" id="phase-${p.number}" data-phase="${p.number}" open>
<summary data-progress="${p.number}"><h3>${escapeHtml(p.label)}</h3><span class="n"></span>${meter}</summary>
<div class="phase-body">
${p.goal ? `<p class="goal">${inline(p.goal)}</p>` : ""}
<ol class="steps">
${steps}
</ol>
${list(p.checks, "checks")}
<p class="ask">Finished this phase? Ask Claude: <code>${escapeHtml(ask)}</code> ${copyButton(ask)}</p>
</div>
</details>`;
  }).join("\n");
  return `<section class="tab" id="tasks" aria-label="Action items">
<div class="head"><h2>${escapeHtml(tasks.title)}</h2><span class="note"><span data-total>0</span> done · ticks are saved in this browser only</span>
<button type="button" class="copy" data-reset>Clear ticks</button></div>
<div class="tasks">
<nav class="toc panel" aria-label="Phases">
${toc}
</nav>
<div class="phases">
${tasks.brief.length ? `<div class="brief panel"><h2>The brief</h2>${list(tasks.brief, "")}</div>` : ""}
${phases}
${tasks.notes.length ? `<div class="notes panel"><h3>Notes</h3>${list(tasks.notes, "")}</div>` : ""}
</div>
</div>
<p class="note">Action items set by Claude for lab ${escapeHtml(lab)}, updated <time datetime="${escapeHtml(tasks.updated_at)}">${escapeHtml(tasks.updated_at)}</time>.</p>
</section>`;
}

function devicesTab(drawing) {
  const cards = drawing.nodes.map((n) => {
    const rows = (n.interfaces ?? []).map((i) => `<tr><td><code>${escapeHtml(i.name)}</code></td>`
      + `<td class="num">${i.addresses.map((a) => `<span class="addr">${escapeHtml(a)}</span>`).join("") || "—"}</td>`
      + `<td${i.state && i.state !== "up" ? ' class="down"' : ""}>${escapeHtml(i.state ?? "")}</td>`
      + `<td><code>${escapeHtml(i.peer)}</code></td></tr>`).join("\n");
    const from = n.addresses_from === "device" ? "from the device" : "as built";
    const search = [n.name, n.kind, KIND_TEXT[n.kind], n.mgmt_ipv4, ...(n.interfaces ?? []).flatMap((i) => [i.name, i.peer, ...i.addresses])]
      .filter(Boolean).join(" ").toLowerCase();
    return `<article class="card panel" id="node-${escapeHtml(n.name)}" data-search="${escapeHtml(search)}">
<header>
<div class="name"><h3>${escapeHtml(n.name)}</h3><span class="kind">${escapeHtml(KIND_TEXT[n.kind] ?? n.kind)}</span><span class="pill${n.state === "running" ? " ok" : ""}">${escapeHtml(n.state)}</span><span class="from">${from}</span></div>
<div class="access">${n.mgmt_ipv4 ? `<span>mgmt <span class="num">${escapeHtml(n.mgmt_ipv4)}</span></span>` : ""}<span class="cli"><code>${escapeHtml(n.cli)}</code>${copyButton(n.cli)}</span></div>
</header>
<div class="scroll"><table>
<thead><tr><th>Interface</th><th>IP address</th><th>State</th><th>Connects to</th></tr></thead>
<tbody>
${rows || '<tr><td colspan="4">No interfaces.</td></tr>'}
</tbody>
</table></div>
</article>`;
  }).join("\n");
  const addressNote = drawing.addresses_held_back
    ? `Addresses are shown as the lab was built, not read from the devices: ${escapeHtml(drawing.addresses_held_back)}.`
    : "“From the device” means read from the node when the lab was drawn. “As built” means the addresses the lab was created with (a stopped node, or one that did not answer).";
  return `<section class="tab" id="devices" aria-label="Devices">
<div class="tools"><input type="search" data-filter placeholder="Filter by name, address or neighbour" aria-label="Filter devices"><span class="note" data-shown></span></div>
<div class="cards">
${cards}
</div>
<p class="note">${addressNote} Run the CLI commands on the lab host; management addresses are reachable from the lab host only.</p>
</section>`;
}

function cablingTab(drawing) {
  const links = drawing.links.map((l) => `<tr><td><code>${escapeHtml(l.a)}</code></td><td><code>${escapeHtml(l.b)}</code></td>`
    + `<td class="num">${escapeHtml(l.subnet ?? "")}</td></tr>`).join("\n");
  return `<section class="tab" id="cabling" aria-label="Cabling">
<div class="panel scroll"><table>
<thead><tr><th>From</th><th>To</th><th>Subnet</th></tr></thead>
<tbody>
${links}
</tbody>
</table></div>
<p class="note">Addresses here are the ones the lab was built with; the Devices tab shows what each node has now. The drawing uses EOS's short port names: Et1 is Ethernet1.</p>
</section>`;
}

// ------------------------------------------------------------------ the pages

export function renderPage(drawing, { clabWeb = clabWebUrl, tasks = null } = {}) {
  const lab = escapeHtml(drawing.lab);
  const steps = tasks ? tasks.phases.reduce((sum, p) => sum + p.steps.length, 0) : 0;
  const tab = (id, label, extra = "") => `<a href="#${id}">${label}${extra}</a>`;
  const nav = [
    tab("overview", "Overview"),
    tasks ? tab("tasks", "Action items", `<span class="count" data-total>0 / ${steps}</span>`) : "",
    tab("devices", "Devices", `<span class="count">${drawing.nodes.length}</span>`),
    tab("cabling", "Cabling", `<span class="count">${drawing.links.length}</span>`),
  ].filter(Boolean).join("");
  const clabLink = clabWeb ? `<a class="button" href="${escapeHtml(clabWeb)}" target="_blank" rel="noopener">Open in Containerlab ↗</a>` : "";
  return shell(`${drawing.lab} lab`, ` data-lab="${lab}" data-drawn="${escapeHtml(pageVersion(drawing, tasks))}"`, `<div class="top"><div class="bar-inner">
<div class="title"><h1>${lab}</h1>
<p class="meta">${stateSummary(drawing)}<span>${escapeHtml(ROUTING_TEXT[drawing.routing] ?? drawing.routing)}</span><span>Drawn ${drawnAt(drawing)}</span></p>
<span class="links"><a class="button" href="/">All labs</a>${clabLink}</span></div>
<nav class="tabs" aria-label="Sections">${nav}</nav>
</div></div>
<main class="wrap">
${overviewTab(drawing, tasks)}
${tasks ? tasksTab(drawing, tasks) : ""}
${devicesTab(drawing)}
${cablingTab(drawing)}
</main>`);
}

export function renderIndex(drawings) {
  const items = drawings.map((d) => `<li><a href="/${escapeHtml(d.lab)}"><b>${escapeHtml(d.lab)}</b><span>${d.nodes.length} nodes, drawn ${drawnAt(d)}</span></a></li>`).join("\n");
  return shell("lab-dojo drawings", "", `<div class="top"><div class="bar-inner"><div class="title solo"><h1>Lab drawings</h1></div></div></div>
<main class="wrap">
${items ? `<ul class="labs">\n${items}\n</ul>` : '<p class="note">No lab has been drawn yet. Ask Claude to draw one.</p>'}
</main>`);
}
