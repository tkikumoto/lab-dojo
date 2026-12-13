import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { remote, RemoteRefusal, sshTarget } from "./remote.mjs";
import {
  buildTopology, cliCommand, describeAccess, describeTopology, helperSpec, isRouter, KINDS, linkInterfaces, nodeByName,
  renderStartupConfig, ROUTING_MODES, TEMPLATES, toEth,
} from "./topology.mjs";
import {
  getBgpNeighborDetail, getBgpRoutes, getBgpSummary, getHostInterfaces, getInterfaces, getOspfInterfaces, getOspfNeighbors, getRoutes,
  parsePing, parseTraceroute, showText,
} from "./drivers.mjs";
import { collectSnapshot, evaluateHealth, formatChecklist, summariseSnapshot } from "./health.mjs";
import { describeFault, FAMILIES, FAULTS, FAULT_TYPES } from "./faults.mjs";
import {
  createExercise, DIFFICULTIES, exerciseStatus, getHint, injectFault, resetExercise, validateExercise,
} from "./exercises.mjs";
import { checkLabName, emptyState, inspectLab, loadState, loadTopology, saveState, sleep } from "./lab.mjs";
import { checkSetup } from "./setup.mjs";
import {
  drawbridgeUrl, drawLab, ensureWeb, forgetDrawing, forgetTasks, loadDrawing, normaliseTasks, resumeWeb, saveTasks,
} from "./drawing.mjs";
import { layoutSpec } from "./layout.mjs";

const server = new McpServer(
  { name: "lab-dojo", version: "0.2.0" },
  {
    instructions: [
      "Containerlab network lab server (FRR and Arista cEOS routers on a remote lab host).",
      "Layer 1 builds labs (create_topology -> deploy_topology), layer 2 inspects and changes routers, layer 3 runs troubleshooting exercises.",
      "If a tool fails because the lab host or its helper cannot be reached, or on first use, call check_setup: it reports what is missing and the command the user must run. Never install anything on the lab host yourself.",
      "Lab nodes run privileged, so you never add an image to the lab host: when one is missing, give the user the command from check_setup to run themselves, or say that it cannot be pulled (images behind a sign-in) or is not supported (router systems other than FRR and cEOS).",
      "Assume no lab is running: call list_labs first. Before create_topology, ask the user about anything the request leaves open (node count, how nodes connect, frr or ceos, what is pre-configured, lab name), show the plan and wait for their go-ahead; never guess silently. 'I will do the routing' or 'just the connections' means routing `bare`. Layer 2 topics such as STP need ceos nodes and `bare`.",
      "Exercises are in tutor mode: a human learner troubleshoots. Anything under `tutor_only` must not be revealed to the learner unless they give up.",
      "Ask for explicit confirmation before destroy_topology. You reach router CLIs only through these tools; shell access is not available to you by design. On host nodes, host_command runs allowlisted ip and ethtool commands (addresses, routes, bonds/LACP, VLAN subinterfaces, link state).",
      "FRR nodes create the Linux devices their configuration implies within a few seconds: a macvlan per `vrrp <vrid> ip|ipv6 <address>` line, 802.1Q subinterfaces named `<parent>.<vid>`, and `loopback<N>`/`dummy<N>` interfaces. So VRRP, router-on-a-stick and extra loopbacks need only FRR configuration. A link-local IPv6 VRRP address is not installed; use a global one. MPLS/LDP and GRE need kernel support the lab host may lack (an OrbStack VM has neither); say so if a lab using them fails.",
      "Whenever a lab is deployed, show the user the `access` section of the result as a table: every node's management IP, its cli command, and each link interface with the neighbour interface it connects to. list_nodes returns the same details later.",
      "deploy_topology, create_topology with deploy, and create_exercise draw the lab themselves (unless the user turned this off with LAB_DOJO_AUTO_DRAW=0): give the user the `drawing.page` link from their result. When the user asks to see, draw or diagram a lab, call draw_topology and give them the page link it returns; draw again after the lab is destroyed or rebuilt. Drawing sends the lab's node and port names to the Drawbridge service.",
      "create_topology and deploy_topology also arrange the lab's nodes in Containerlab's graph view (TopoViewer): pairs such as sw-1/sw-2 side by side, layers top to bottom, hosts beside the nodes they connect to. A deploy replaces a layout the user arranged by hand (the old one is kept as .annotations.json.bak) unless keep_layout is true.",
      "When you give the learner a multi-step plan or action items for a lab, also publish them with set_action_items so they appear on the lab page with tick boxes; keep tutor_only out of them.",
    ].join(" "),
  },
);

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };
const CHANGES_LAB = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
// Reaches a service outside the lab host.
const CALLS_OUT = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

const lab = z.string().describe("Lab name, e.g. 'lab1'. See list_labs.");
const nodeName = z.string().describe("Node name, e.g. 'r1'. See list_nodes.");
const ipOrNode = z.string().describe("A literal IP address, or a node name (resolves to that node's loopback).");

function json(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function text(value) {
  return { content: [{ type: "text", text: value || "(no output)" }] };
}

function tool(name, description, inputSchema, annotations, handler) {
  server.registerTool(name, { description, inputSchema, annotations }, handler);
}

async function context(labName, node) {
  checkLabName(labName);
  const topology = await loadTopology(labName);
  return { topology, node: node ? nodeByName(topology, node) : undefined };
}

function resolveAddress(topology, value) {
  if (/^[0-9a-fA-F:.]+$/.test(value) && /[.:]/.test(value)) return value;
  const { loopback } = nodeByName(topology, value);
  if (!loopback) throw new Error(`${value} has no generated address (a bare lab, or a host node); give a literal IP address instead`);
  return loopback;
}

async function waitReady(labName, topology, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const status = {};
  for (;;) {
    await Promise.all(topology.nodes.map(async (n) => {
      if (status[n.name] === "ready") return;
      status[n.name] = await remote("ready", [labName, n.name]).then((s) => s.trim(), (e) => `error: ${e.message}`);
    }));
    if (Object.values(status).every((s) => s === "ready") || Date.now() > deadline) return status;
    await sleep(5_000);
  }
}

const autoDraw = process.env.LAB_DOJO_AUTO_DRAW !== "0";

/** Arrange the nodes in Containerlab's graph view. Never fails the caller: a problem becomes a note. */
async function writeLayout(labName, topology) {
  try {
    await remote("put-layout", [labName], { input: layoutSpec(topology) });
    return { arranged: true, file: `${labName}.clab.yml.annotations.json`, note: "Reopen the lab in Containerlab's graph view to see the new layout." };
  } catch (error) {
    if (error instanceof RemoteRefusal && /invalid action/.test(error.message)) {
      return { arranged: false, error: "the helper on the lab host is too old for layouts: call check_setup and give the user its install command" };
    }
    return { arranged: false, error: error.message };
  }
}

/** Draw the lab for the web page after a deploy or a new exercise. Never fails the caller. */
async function autoDrawLab(labName, topology) {
  if (!autoDraw) return { skipped: "LAB_DOJO_AUTO_DRAW=0" };
  try {
    const status = await inspectLab(labName);
    const drawn = await drawLab(topology, status, await readAddresses(labName, topology, status));
    return { page: drawn.page, drawn_at: drawn.drawn_at, reachable_from: drawn.reachable_from };
  } catch (error) {
    return { error: `the drawing failed (${error.message}); the lab itself is fine. Retry with draw_topology.` };
  }
}

async function deployLab(labName, topology, { waitReady: wait = true, timeoutSeconds = 300, keepLayout = false } = {}) {
  const layout = keepLayout ? { arranged: false, kept: "keep_layout was set" } : await writeLayout(labName, topology);
  await remote("deploy", [labName], { timeout: 900_000 });
  await saveState(labName, emptyState());
  const result = { deployed: labName };
  if (wait) {
    result.readiness = await waitReady(labName, topology, timeoutSeconds * 1000);
    result.all_ready = Object.values(result.readiness).every((s) => s === "ready");
    result.note = result.all_ready
      ? "All routers have loaded their startup configuration. Routing converges within ~10-30 s."
      : "Some routers are still booting (cEOS can take a couple of minutes). Retry list_nodes or snapshot_state shortly.";
  }
  const status = await inspectLab(labName).catch(() => ({}));
  result.access = describeAccess(topology, status, sshTarget);
  result.layout = layout;
  result.drawing = await autoDrawLab(labName, topology);
  result.show_user = "Show the user the `access` section as a table: node, management IP, cli command, and every interface with the neighbour interface it connects to. Give the user the `drawing.page` link.";
  return result;
}

// ======================================================================= setup

tool(
  "check_setup",
  "Check that the lab host is ready: SSH, the helper and its version, Docker, Containerlab, lab storage, and which router images are present (FRR is required, Arista cEOS is optional). Read-only. Each failed check carries a `fix`: a command for the user to run. Show it to them; never run installs yourself.",
  {},
  READ_ONLY,
  async () => json(await checkSetup()),
);

// ======================================================= Layer 1: lab management

tool("list_labs", "List lab definitions on the lab host with node counts and how many containers are running.", {}, READ_ONLY,
  async () => json(JSON.parse(await remote("list-labs"))));

tool(
  "create_topology",
  [
    "Define a new lab from a template or an explicit node/link list. Addressing, OSPF/BGP configuration and Containerlab YAML are generated (raw YAML is not accepted, for safety).",
    "Before calling this, ask the user about anything the request leaves open (node count, how nodes connect, node kinds, what is pre-configured, lab name), show the plan and wait for their go-ahead.",
    `Templates: ${TEMPLATES.join(", ")}. Routing: ospf (area 0), ebgp (AS 65000+i per node), ibgp-ospf (OSPF underlay + iBGP full mesh AS 65000), none (addresses only, so the learner configures routing), bare (cabling only: no IP addresses at all; a bare cEOS link port is a default switchport, so use bare with ceos nodes for layer 2 labs such as STP or VLANs).`,
    "Addressing (not in bare): loopback 10.255.0.<i>/32; link between nodes i<j = 10.<i>.<j>.0/30; BGP modes add service prefix 172.16.<i>.0/24.",
    "Kinds: frr (light, ~50 MB; OSPFv2/v3, BGP, IS-IS, RIP, BFD, VRRP and static routing daemons run) or ceos (Arista cEOS, ~1.5 GB RAM each, max 6 per lab; optional: only when check_setup lists a cEOS image) or host (a Linux machine, Alpine with network tools: no router CLI, no generated addresses or routing, the user configures it by hand; router tools refuse it, ping and traceroute from it work). A host node may name another registered `image` (check_setup lists them); images are registered only by a person on the lab host.",
  ].join(" "),
  {
    name: z.string().describe("New lab name: lowercase letters, digits, '-', max 20 chars."),
    template: z.enum(TEMPLATES).optional().describe("Generate nodes and links from a template. Omit to use `nodes` and `links`."),
    size: z.number().int().min(1).max(16).optional().describe("Node count for line/ring/full-mesh/star (default 3). Nodes are named r1..rN."),
    spines: z.number().int().min(1).max(4).optional().describe("leaf-spine only (default 2)."),
    leaves: z.number().int().min(1).max(8).optional().describe("leaf-spine only (default 3)."),
    kind: z.enum(KINDS).optional().describe("Default node kind (default frr)."),
    node_kinds: z.record(z.string(), z.enum(KINDS)).optional().describe("Per-node kind override, e.g. {\"r2\": \"ceos\"} for a mixed-vendor lab."),
    nodes: z.array(z.object({
      name: z.string(),
      kind: z.enum(KINDS).optional(),
      image: z.string().optional().describe("host nodes only: the name of a registered extra image (see check_setup). Omit for the built-in Linux host."),
    })).optional().describe("Explicit nodes (instead of template)."),
    links: z.array(z.object({ a: z.string(), b: z.string() })).optional()
      .describe("Explicit links between node names; interfaces are assigned in order (eth1, eth2, ...)."),
    routing: z.enum(ROUTING_MODES).optional().describe("Routing design (default ospf)."),
    extra_config: z.record(z.string(), z.array(z.string())).optional()
      .describe("Extra startup-config lines per node, appended at the top level of that node's config (vendor syntax)."),
    replace: z.boolean().optional().describe("Replace an existing, non-deployed lab definition with the same name."),
    deploy: z.boolean().optional().describe("Also deploy it right away (default false). The result then includes the `access` section; always show it to the user, and the `drawing.page` link."),
  },
  CALLS_OUT,
  async (args) => {
    const topology = buildTopology(args);
    const existing = JSON.parse(await remote("list-labs")).find((l) => l.name === topology.name);
    if (existing) {
      if (!args.replace) throw new Error(`lab ${topology.name} already exists. Pass replace: true (after destroy_topology if it is deployed).`);
      if (existing.running_containers > 0) throw new Error(`lab ${topology.name} is deployed. Destroy it first.`);
      await remote("delete-lab", [topology.name]);
      forgetDrawing(topology.name);
    }
    await remote("create-lab", [topology.name], { input: helperSpec(topology) });
    try {
      for (const node of topology.nodes.filter(isRouter)) {
        await remote("put-config", [topology.name, node.name], { input: renderStartupConfig(topology, node) });
      }
      await remote("meta-put", [topology.name, "topology"], { input: JSON.stringify(topology) });
      await saveState(topology.name, emptyState());
    } catch (error) {
      await remote("delete-lab", [topology.name]).catch(() => {});
      throw error;
    }
    const result = { created: describeTopology(topology) };
    if (args.deploy) result.deployment = await deployLab(topology.name, topology);
    else {
      result.layout = await writeLayout(topology.name, topology);
      result.next_step = `deploy_topology with lab: "${topology.name}"`;
    }
    return json(result);
  },
);

tool(
  "deploy_topology",
  "Start a defined lab's containers and links, then wait until every router has loaded its startup configuration. FRR takes seconds; cEOS can take 1-3 minutes. The result's `access` section lists each node's management IP, CLI command and link interfaces; always show it to the user. It also arranges the nodes in Containerlab's graph view (`layout`) and draws the lab for the web page (`drawing.page`: give the user this link; the drawing sends node and port names to Drawbridge).",
  {
    lab,
    keep_layout: z.boolean().optional().describe("Keep the current Containerlab graph view layout instead of arranging the nodes again (default false)."),
    wait_ready: z.boolean().optional().describe("Wait for routers to finish booting (default true)."),
    timeout_seconds: z.number().int().min(10).max(900).optional().describe("Readiness wait limit (default 300)."),
  },
  CALLS_OUT,
  async ({ lab: labName, wait_ready: wait, timeout_seconds: timeoutSeconds, keep_layout: keepLayout }) => {
    const { topology } = await context(labName);
    return json(await deployLab(labName, topology, { waitReady: wait ?? true, timeoutSeconds: timeoutSeconds ?? 300, keepLayout: keepLayout ?? false }));
  },
);

tool(
  "destroy_topology",
  "Stop and remove a lab's containers and links. Optionally also delete its definition. Ask the user for explicit confirmation first.",
  {
    lab,
    delete_definition: z.boolean().optional().describe("Also delete the lab definition so the name can be reused (default false)."),
  },
  DESTRUCTIVE,
  async ({ lab: labName, delete_definition: del }) => {
    checkLabName(labName);
    await remote("destroy", [labName], { timeout: 300_000 });
    if (del) {
      await remote("delete-lab", [labName]);
      forgetDrawing(labName);
      return json({ destroyed: labName, definition_deleted: true });
    }
    await saveState(labName, emptyState()).catch(() => {});
    return json({ destroyed: labName, definition_kept: true });
  },
);

tool("get_topology", "Show a lab's design: nodes, kinds, loopbacks, ASNs, every link with its addresses, BGP sessions, and whether each node is running.",
  { lab }, READ_ONLY, async ({ lab: labName }) => {
    const { topology } = await context(labName);
    const status = await inspectLab(labName);
    const view = describeTopology(topology);
    view.nodes = view.nodes.map((n) => ({ ...n, state: status[n.name]?.state ?? "not deployed" }));
    return json(view);
  });

tool("list_nodes", "List a lab's nodes with container state, management IP, CLI access command, loopback and link interfaces with the neighbour interface each connects to (vendor names).",
  { lab }, READ_ONLY, async ({ lab: labName }) => {
    const { topology } = await context(labName);
    const status = await inspectLab(labName);
    return json(topology.nodes.map((n) => ({
      name: n.name,
      kind: n.kind,
      state: status[n.name]?.state ?? "not deployed",
      mgmt_ipv4: status[n.name]?.mgmt_ipv4,
      cli: cliCommand(topology, n),
      loopback: n.loopback,
      interfaces: linkInterfaces(topology, n).map((i) => `${i.interface}${i.ip ? ` ${i.ip}` : ""} -> ${i.peer} ${i.peer_interface}`),
    })));
  });

tool(
  "draw_topology",
  [
    "Draw a lab as a network diagram and return the link of a web page that shows it: the drawing, each node's state, management IP and CLI command, the cabling, and every interface's IP addresses as read from the running routers. Give the user the `page` link.",
    `The drawing is made by the Drawbridge service (${drawbridgeUrl}): this sends the lab's node names, node kinds and port names there. Nothing else leaves this machine (addresses stay on the page), and nothing an exercise broke is shown: while an exercise or injected fault is active, the page shows the addresses the lab was built with instead of reading the routers.`,
    "The page is served by a small web server lab-dojo runs on this machine (LAB_DOJO_WEB_HOST and LAB_DOJO_WEB_PORT; this machine only unless the user set a host). It shows the lab as of this call and reloads itself when you draw again, so call this again after the lab is deployed, destroyed or rebuilt.",
  ].join(" "),
  { lab },
  CALLS_OUT,
  async ({ lab: labName }) => {
    const { topology } = await context(labName);
    const status = await inspectLab(labName);
    return json(await drawLab(topology, status, await readAddresses(labName, topology, status)));
  },
);

const taskText = z.string().max(1000);
tool(
  "set_action_items",
  [
    "Put the learner's action items for a lab on its drawing page (the Action items tab), as numbered phases of steps they can tick off. Ticks are kept in the learner's browser.",
    "Use it whenever you give the learner a multi-step plan for a lab, with the same wording you show in chat, and again when the plan changes (it replaces the previous items; clear: true removes them).",
    "Text may use `code` and **bold**. Never put configuration answers or anything under tutor_only here unless the learner asked for them. The page needs a drawing: call draw_topology first if the lab has none.",
  ].join(" "),
  {
    lab,
    title: z.string().max(200).optional().describe("Heading, e.g. 'Exercise: fix the OSPF adjacency'."),
    brief: z.array(taskText).max(20).optional().describe("The task or change request, one line per item."),
    first_phase: z.union([z.literal(0), z.literal(1)]).optional().describe("Number of the first phase (0 when it is a baseline phase). Default 1."),
    phases: z.array(z.object({
      title: z.string().max(200),
      goal: taskText.optional().describe("One sentence: what this phase achieves."),
      steps: z.array(z.object({
        text: taskText,
        details: z.array(taskText).max(12).optional().describe("Sub-points of the step."),
        checks: z.array(taskText).max(12).optional().describe("How to tell this step worked."),
      })).min(1).max(30),
      checks: z.array(taskText).max(12).optional().describe("How to tell the whole phase worked."),
    })).min(1).max(20).optional(),
    notes: z.array(taskText).max(12).optional().describe("Tips shown after the phases."),
    clear: z.boolean().optional().describe("Remove the lab's action items instead."),
  },
  CHANGES_LAB,
  async ({ lab: labName, clear, ...items }) => {
    const { topology } = await context(labName);
    if (clear) {
      forgetTasks(topology.name);
      return json({ lab: topology.name, cleared: true });
    }
    if (!items.phases) throw new Error("give phases, or clear: true");
    const tasks = normaliseTasks(topology.name, items);
    saveTasks(tasks);
    const web = await ensureWeb();
    const steps = tasks.phases.reduce((sum, p) => sum + p.steps.length, 0);
    return json({
      lab: topology.name,
      page: `${web.url}/${topology.name}#tasks`,
      phases: tasks.phases.length,
      steps,
      ...(loadDrawing(topology.name) ? {} : { note: "This lab has no drawing yet, so the page does not exist: call draw_topology." }),
      show_user: "Give the user the `page` link. An open page reloads by itself.",
    });
  },
);

/**
 * The page's interface addresses, read from each running node. Not while an exercise or an
 * injected fault is active: a wrong address on the page would give the fault away.
 */
async function readAddresses(labName, topology, status) {
  const state = await loadState(labName);
  if (state.exercise?.status === "active" || state.faults.length) {
    return { held_back: "an exercise or injected fault is active on this lab" };
  }
  const up = topology.nodes.filter((n) => status[n.name]?.state === "running");
  const read = await Promise.all(up.map(async (n) => {
    try {
      return [n.name, await (isRouter(n) ? getInterfaces(labName, n) : getHostInterfaces(labName, n))];
    } catch {
      return null; // This node falls back to the addresses it was built with.
    }
  }));
  return { nodes: Object.fromEntries(read.filter(Boolean)) };
}

// ==================================================== Layer 2: device interaction

tool(
  "exec_cli",
  "Run a read-only 'show ...' command on one node or on all nodes (vtysh on FRR, EOS CLI on cEOS). Pipes, redirects and non-show commands are refused. Use `include` to filter output lines by regex.",
  {
    lab,
    node: z.string().describe("Node name, or 'all' to run on every node."),
    command: z.string().describe("A show command, e.g. 'show ip ospf neighbor'. Vendor syntax applies."),
    json: z.boolean().optional().describe("Request JSON output (appends 'json' on FRR, '| json' on EOS)."),
    include: z.string().optional().describe("Case-insensitive regex; only matching lines are returned (text output only)."),
  },
  READ_ONLY,
  async ({ lab: labName, node, command, json: asJson, include }) => {
    const { topology } = await context(labName);
    const cmd = command.trim().replace(/\s+/g, " ");
    if (!/^show( |$)/.test(cmd)) throw new Error("only 'show ...' commands are allowed; use configure_device for changes");
    if (/[|<>;`$]/.test(cmd)) throw new Error("pipes, redirects and special characters are not allowed; use the include parameter to filter");
    const filter = include ? new RegExp(include, "i") : null;
    const targets = node === "all" ? topology.nodes.filter(isRouter) : [nodeByName(topology, node)];
    const results = await Promise.all(targets.map(async (n) => {
      try {
        let out = await remote("show", [labName, n.name, asJson ? "json" : "text", cmd]);
        if (filter && !asJson) out = out.split("\n").filter((l) => filter.test(l)).join("\n");
        return [n.name, out.trimEnd()];
      } catch (error) {
        return [n.name, `ERROR: ${error.message}`];
      }
    }));
    if (targets.length === 1) return text(results[0][1]);
    return text(results.map(([n, out]) => `===== ${n} (${nodeByName(topology, n).kind}) =====\n${out}`).join("\n\n"));
  },
);

tool(
  "configure_device",
  "Apply configuration lines to one router, as if typed after 'configure terminal' (vendor syntax: FRR vtysh or Arista EOS). Do not include 'configure', 'end', 'exit' or 'do'. Top-level commands work from any sub-mode. Leaving config mode, shell access, writing/copying files and EOS event-handler/alias/schedule are refused by the lab host. Changes are not saved; reset_exercise restores the startup config. Returns the device output and the diff against the startup config.",
  {
    lab,
    node: nodeName,
    lines: z.array(z.string()).min(1).max(200).describe("Configuration lines in order, e.g. [\"interface eth1\", \"no shutdown\"]."),
  },
  CHANGES_LAB,
  async ({ lab: labName, node, lines }) => {
    const { node: n } = await context(labName, node);
    const input = lines.map((l) => l.replace(/\t/g, "  ")).join("\n");
    const output = await remote("configure", [labName, n.name], { input });
    const diff = await remote("config-diff", [labName, n.name]).catch((e) => `diff unavailable: ${e.message}`);
    return json({ node: n.name, kind: n.kind, device_output: output.trim() || "(accepted, no output)", diff_vs_startup: diff.trim() || "(no differences)" });
  },
);

tool(
  "host_command",
  [
    "Run network commands on a host node (Linux), one per line, in order; it stops at the first that fails. Only these forms are allowed, on link interfaces eth1+ and the bondN, dummyN and <parent>.<vid> devices built on them, never eth0:",
    "- read: ip [-br|-s|-d|-4|-6|-j|-p] link|addr|route|neigh [show] [[dev] <if>]; ethtool [-S|-i] <if>; cat /proc/net/bonding/bondN",
    "- bond: ip link add bondN type bond [mode 802.3ad|active-backup|balance-rr|...] [miimon N] [lacp_rate slow|fast] [xmit_hash_policy layer2|layer2+3|layer3+4] [min_links N]; ip link set [dev] bondN type bond <same options>",
    "- devices: ip link add link <if> name <if>.<vid> type vlan id <vid>; ip link add dummyN type dummy; ip link del [dev] <bond, vlan or dummy>",
    "- links: ip link set [dev] <if> [up|down|mtu N|master bondN|nomaster]...",
    "- addresses and routes: ip addr add|del <ip>/<len> dev <if>; ip addr flush dev <if>; ip route add|del|replace default|<prefix> [via <ip>] [dev <if>]; ip neigh flush dev <if>",
    "Anything else is refused by the lab host. Changes last until the lab is redeployed; reset_exercise does not touch hosts.",
  ].join("\n"),
  {
    lab,
    node: nodeName,
    commands: z.array(z.string()).min(1).max(50)
      .describe('e.g. ["ip link add bond0 type bond mode 802.3ad", "ip link set eth1 down", "ip link set eth1 master bond0"]'),
  },
  CHANGES_LAB,
  async ({ lab: labName, node, commands }) => {
    const { node: n } = await context(labName, node);
    if (n.kind !== "host") throw new Error(`${n.name} is a ${n.kind} router; use exec_cli and configure_device for it`);
    const bad = commands.find((c) => /[^A-Za-z0-9 ./:_+-]/.test(c));
    if (bad !== undefined) throw new Error(`forbidden character in: ${bad}`);
    return text(await remote("host-net", [labName, n.name], { input: commands.map((c) => c.trim()).join("\n") }));
  },
);

tool(
  "get_running_config",
  "Show a router's running configuration, optionally only the top-level sections whose header contains `section` (e.g. 'router ospf', 'interface eth1', 'router bgp').",
  { lab, node: nodeName, section: z.string().optional() },
  READ_ONLY,
  async ({ lab: labName, node, section }) => {
    const { node: n } = await context(labName, node);
    const config = await showText(labName, n, "show running-config");
    if (!section) return text(config);
    const wanted = section.toLowerCase();
    const out = [];
    let keep = false;
    for (const line of config.split("\n")) {
      if (/^\S/.test(line) && line !== "!") keep = line.toLowerCase().includes(wanted);
      if (keep) out.push(line);
    }
    return text(out.join("\n") || `(no section matching '${section}')`);
  },
);

tool("get_interfaces", "Interfaces of a router in a vendor-neutral shape: admin/oper state, MTU, IP addresses. Management interface omitted.",
  { lab, node: nodeName }, READ_ONLY, async ({ lab: labName, node }) => {
    const { node: n } = await context(labName, node);
    return json({ node: n.name, kind: n.kind, interfaces: await getInterfaces(labName, n) });
  });

tool(
  "get_routes",
  "Selected IPv4 routes of a router (vendor-neutral): prefix, protocol, distance, metric, next hops. Management routes omitted. Give `destination` for a longest-match lookup.",
  {
    lab,
    node: nodeName,
    destination: z.string().optional().describe("IP address or node name to look up (longest match)."),
    protocol: z.enum(["connected", "static", "ospf", "bgp"]).optional().describe("Only routes from this protocol."),
  },
  READ_ONLY,
  async ({ lab: labName, node, destination, protocol }) => {
    const { topology, node: n } = await context(labName, node);
    let routes = await getRoutes(labName, n, { destination: destination ? resolveAddress(topology, destination) : undefined });
    if (protocol) routes = routes.filter((r) => r.protocol === protocol);
    return json({ node: n.name, kind: n.kind, count: routes.length, routes });
  },
);

tool(
  "get_bgp",
  "BGP state of a router (vendor-neutral). view=summary (default): router id, local AS and each peer's state and prefix counts. view=routes: BGP table with paths. view=neighbor: full text detail for one peer.",
  {
    lab,
    node: nodeName,
    view: z.enum(["summary", "routes", "neighbor"]).optional(),
    peer: z.string().optional().describe("Peer IP or node name, required for view=neighbor."),
  },
  READ_ONLY,
  async ({ lab: labName, node, view = "summary", peer }) => {
    const { topology, node: n } = await context(labName, node);
    if (view === "routes") return json({ node: n.name, routes: await getBgpRoutes(labName, n) });
    if (view === "neighbor") {
      if (!peer) throw new Error("view=neighbor needs peer");
      let ip = peer;
      if (!/[.:]/.test(peer)) {
        const s = topology.bgp_sessions.find((x) => (x.a === n.name && x.b === peer) || (x.b === n.name && x.a === peer));
        if (!s) throw new Error(`${n.name} has no designed BGP session with ${peer}`);
        ip = s.a === n.name ? s.b_ip : s.a_ip;
      }
      return text(await getBgpNeighborDetail(labName, n, ip));
    }
    return json({ node: n.name, kind: n.kind, ...(await getBgpSummary(labName, n)) });
  },
);

tool(
  "get_ospf",
  "OSPF state of a router (vendor-neutral). view=neighbors (default): neighbor id, interface, state. view=interfaces: area, network type, hello/dead timers, cost, passive, MTU per interface. view=database: LSDB summary (text).",
  { lab, node: nodeName, view: z.enum(["neighbors", "interfaces", "database"]).optional() },
  READ_ONLY,
  async ({ lab: labName, node, view = "neighbors" }) => {
    const { node: n } = await context(labName, node);
    if (view === "database") return text(await showText(labName, n, "show ip ospf database"));
    if (view === "interfaces") return json({ node: n.name, kind: n.kind, interfaces: await getOspfInterfaces(labName, n) });
    return json({ node: n.name, kind: n.kind, neighbors: await getOspfNeighbors(labName, n) });
  },
);

tool(
  "ping",
  "Ping from a router. Destination and source may be IPs or node names (node name = its loopback). Returns parsed loss/RTT plus raw output.",
  {
    lab,
    node: nodeName,
    destination: ipOrNode,
    source: z.string().optional().describe("Source IP, a node name, or 'loopback' for this node's own loopback."),
    count: z.number().int().min(1).max(20).optional().describe("Packets to send (default 3)."),
  },
  READ_ONLY,
  async ({ lab: labName, node, destination, source, count = 3 }) => {
    const { topology, node: n } = await context(labName, node);
    const dest = resolveAddress(topology, destination);
    const src = source ? resolveAddress(topology, source === "loopback" ? n.name : source) : undefined;
    const out = await remote("ping", [labName, n.name, dest, count, ...(src ? [src] : [])], { timeout: 60_000 });
    return json({ from: n.name, destination: dest, ...(src ? { source: src } : {}), ...parsePing(out), raw: out.trim() });
  },
);

tool(
  "traceroute",
  "Traceroute from a router (numeric, 1 probe per hop, max 15 hops). Destination and source may be IPs or node names.",
  { lab, node: nodeName, destination: ipOrNode, source: z.string().optional().describe("Source IP, node name, or 'loopback'.") },
  READ_ONLY,
  async ({ lab: labName, node, destination, source }) => {
    const { topology, node: n } = await context(labName, node);
    const dest = resolveAddress(topology, destination);
    const src = source ? resolveAddress(topology, source === "loopback" ? n.name : source) : undefined;
    const out = await remote("traceroute", [labName, n.name, dest, ...(src ? [src] : [])], { timeout: 60_000 });
    const hops = parseTraceroute(out);
    return json({
      from: n.name,
      destination: dest,
      hops: hops.map((h) => {
        const owner = topology.nodes.find((x) => x.loopback === h.address || x.interfaces.some((i) => i.ip === h.address));
        return owner ? { ...h, node: owner.name } : h;
      }),
      raw: out.trim(),
    });
  },
);

tool(
  "snapshot_state",
  "One-call overview of a whole lab: per-node interface states, OSPF neighbors, BGP peers and route counts, plus outcome-based health checks against the design (links up, adjacencies full, sessions established, BGP routes present, loopback-to-loopback pings). Ideal first step when troubleshooting. `health.checklist` lists every check with ✅ or ❌; show it exactly as given, in a code block.",
  { lab, include_health: z.boolean().optional().describe("Run the health checks too (default true; adds a few seconds of pings).") },
  READ_ONLY,
  async ({ lab: labName, include_health: includeHealth = true }) => {
    const { topology } = await context(labName);
    if (!includeHealth) return json({ nodes: summariseSnapshot(topology, await collectSnapshot(labName, topology)) });
    const { snapshot, summary, checks } = await evaluateHealth(labName, topology);
    return json({ health: { ...summary, checklist: formatChecklist(checks) }, nodes: summariseSnapshot(topology, snapshot) });
  },
);

tool(
  "diff_config",
  "Show what changed in a router's running configuration compared with its startup configuration (FRR: frr-reload commands to restore; EOS: unified diff). node='all' checks every router.",
  { lab, node: z.string().describe("Node name or 'all'.") },
  READ_ONLY,
  async ({ lab: labName, node }) => {
    const { topology } = await context(labName);
    const targets = node === "all" ? topology.nodes.filter(isRouter) : [nodeByName(topology, node)];
    const results = await Promise.all(targets.map(async (n) => {
      const diff = await remote("config-diff", [labName, n.name]).catch((e) => `ERROR: ${e.message}`);
      return [n.name, diff.trim() || "(no differences)"];
    }));
    return text(results.map(([n, d]) => `===== ${n} =====\n${d}`).join("\n\n"));
  },
);

// ================================================ Layer 3: exercise management

const faultCatalog = FAULT_TYPES.map((t) => `${t} [${FAULTS[t].family}, level ${FAULTS[t].difficulty}]: ${FAULTS[t].summary}`).join("\n");

tool(
  "create_exercise",
  [
    "Start a troubleshooting exercise on a deployed, healthy lab (tutor mode: a human learner fixes it).",
    "Picks fault(s) by difficulty/focus (or uses fault_types), injects them, waits for symptoms, and returns a learner_briefing (show this) and tutor_only details (never reveal). Show `learner_briefing.checks_to_pass` exactly as given, in a code block.",
    "easy: 1 level-1 fault and all failing checks shown; medium: 1 level-2 fault, only end-to-end symptoms; hard: 2 faults, ticket text only. Takes up to ~1 minute.",
    "It also redraws the lab for the web page (`drawing.page`: give the learner this link). The page shows the as-built addresses while the exercise is active, so it never reveals a fault.",
  ].join(" "),
  {
    lab,
    difficulty: z.enum(Object.keys(DIFFICULTIES)).optional().describe("Default medium."),
    focus: z.enum(["any", ...FAMILIES]).optional().describe("Restrict to one fault family (default any)."),
    fault_types: z.array(z.enum(FAULT_TYPES)).max(3).optional().describe("Explicit fault types instead of a random choice; targets are still random."),
    seed: z.number().int().optional().describe("Random seed to reproduce an exercise."),
  },
  CALLS_OUT,
  async ({ lab: labName, ...opts }) => {
    const { topology } = await context(labName);
    const state = await loadState(labName);
    const exercise = await createExercise(labName, topology, state, opts);
    return json({ ...exercise, drawing: await autoDrawLab(labName, topology) });
  },
);

tool(
  "inject_fault",
  `Inject one specific fault into a deployed lab (instructor use, or to add a fault to the active exercise). Targets not given are picked at random. Returns tutor-only details including the fault id needed to revert it.\nFault types:\n${faultCatalog}`,
  {
    lab,
    type: z.enum(FAULT_TYPES),
    node: z.string().optional().describe("Router to break."),
    interface: z.string().optional().describe("Link interface on that router (eth1 / Ethernet1) for link faults."),
    peer: z.string().optional().describe("Peer node name, for BGP faults and static_blackhole (the unreachable target)."),
    add_to_exercise: z.boolean().optional().describe("Attach to the active exercise so validate_exercise covers it (default true when one is active)."),
  },
  CHANGES_LAB,
  async ({ lab: labName, type, node, interface: intf, peer, add_to_exercise: attach }) => {
    if (!node && (intf || peer)) throw new Error("give `node` together with `interface` or `peer`; without it the target is random");
    const { topology } = await context(labName);
    const state = await loadState(labName);
    const params = node ? { node, ...(intf ? { interface: toEth(intf) ?? intf } : {}), ...(peer ? { peer } : {}) } : undefined;
    const ex = state.exercise?.status === "active" && attach !== false ? state.exercise : null;
    const fault = await injectFault(labName, topology, state, { type, params, exerciseId: ex?.id });
    if (ex) ex.faults.push({ ...fault });
    await saveState(labName, state);
    return json({
      fault_id: fault.id,
      ...(ex ? { added_to_exercise: ex.id } : {}),
      symptoms_appear_within_seconds: fault.settle_seconds,
      tutor_only: describeFault(topology, fault),
    });
  },
);

tool(
  "validate_exercise",
  "Grade the active exercise: re-runs the design health checks plus fault-specific checks. Outcome-based, so any correct fix passes. Records the attempt and marks the exercise solved when everything passes. Show `checklist` to the learner exactly as given, in a code block: one ✅ or ❌ line per check, like test cases.",
  { lab },
  CHANGES_LAB,
  async ({ lab: labName }) => {
    const { topology } = await context(labName);
    return json(await validateExercise(labName, topology, await loadState(labName)));
  },
);

tool(
  "reset_exercise",
  "Restore routers. mode=baseline (default): every node back to its startup config, links up, impairments removed, exercise closed. mode=retry: same, then re-inject the same exercise faults for another attempt. fault_id: revert only that fault (e.g. a 'physical' fault the learner diagnosed); manual changes on that node are reverted too. Works on any lab, with or without an exercise.",
  {
    lab,
    mode: z.enum(["baseline", "retry"]).optional(),
    fault_id: z.string().optional().describe("Revert just this fault, e.g. 'f2'."),
  },
  DESTRUCTIVE,
  async ({ lab: labName, mode, fault_id: faultId }) => {
    const { topology } = await context(labName);
    return json(await resetExercise(labName, topology, await loadState(labName), { mode, fault_id: faultId }));
  },
);

tool(
  "get_exercise_status",
  "Current exercise of a lab: status, briefing, attempts, hints used, plus tutor_only fault details and solutions (never reveal tutor_only to the learner unless they give up). Also lists manually injected faults.",
  { lab },
  READ_ONLY,
  async ({ lab: labName }) => {
    const { topology } = await context(labName);
    return json(exerciseStatus(labName, topology, await loadState(labName)));
  },
);

tool(
  "get_hint",
  "Give the learner the next progressive hint (3 levels per fault, from 'where to look' to nearly the answer). Hint usage is recorded.",
  { lab, fault_id: z.string().optional().describe("Hint for a specific fault of a multi-fault exercise.") },
  CHANGES_LAB,
  async ({ lab: labName, fault_id: faultId }) => {
    const { topology } = await context(labName);
    return json(await getHint(labName, topology, await loadState(labName), faultId));
  },
);

// ========================================================================= prompts

// Each prompt takes one free-text request. The steps make Claude ask about gaps
// and show a plan before anything is built.
// Claude Code splits what is typed after a slash command on spaces, so an
// unquoted request arrives as its first word only. CUT_SHORT covers that case.
const CUT_SHORT = "If that request looks cut short (a single word), the client split it: the whole text I typed after the command is the request.";
const IMAGE_RULES = [
  "   - A node is frr, ceos or host. A host is a Linux machine (Alpine with network tools; no generated addresses: I configure it myself, or you do with host_command). `image` on a host node picks another registered image by name; check_setup lists them under extra_images.",
  "   - If the request needs an image the lab host does not have, never add it yourself; stop and tell me which of these applies. A public Linux image: give me the add_image_command from check_setup with the name and image reference filled in, to run on the lab host; when I say it ran, call check_setup again and continue. An image behind a sign-in (Arista cEOS, Cisco and the like): no command can pull it; give the manual steps from check_setup if it has them. A router system lab-dojo has no code for (anything but FRR and cEOS): it is not supported; offer the nearest lab that is.",
];
const BUILD_STEPS = [
  "a. Call list_labs and check_setup first. Assume nothing is running. Build only with what the lab host has (cEOS is optional and may be missing), within the limits: 16 nodes and 6 cEOS per lab, 8 cEOS running on the lab host, 6 lab definitions. If check_setup is not ready, show its fixes and stop.",
  "b. Before building, look for gaps in the request. These must all be known: how many nodes; how they connect (line, ring, full-mesh, star, leaf-spine, or explicit links); the kind of each node (frr, ceos or host); what is pre-configured (working routing: ospf, ebgp or ibgp-ospf; `none`: IP addresses only; `bare`: cabling only, no IP addresses); and the lab name. Ask me about everything that is missing or unclear in one message, and do not guess silently. If nothing is missing, skip the questions.",
  "   - 'I will do the routing' or 'just the connections' means `bare`.",
  "   - Layer 2 topics (STP, VLANs, switching) need ceos nodes and `bare`: a bare cEOS link port is a default switchport.",
  ...IMAGE_RULES,
  "   - If the request cannot be built with these tools, say so plainly and offer the nearest lab that can.",
  "c. Show the plan as a short table (nodes with kind, links, what is pre-configured, what is left for me, lab name) and wait for my go-ahead.",
  "d. create_topology with deploy: true, then show the access table.",
];

const request = (example) => z.string().describe(`What you want, in your own words, e.g. "${example}".`);

server.registerPrompt(
  "init",
  { description: "First-time setup: check the lab host and its images, and get the exact commands for anything missing." },
  () => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: [
          "Check that lab-dojo is ready to use.",
          "1. Call check_setup and show the result as a table: check, result.",
          "2. For every failed check, show its `fix` in a code block for me to run. Do not run installs or change the lab host yourself. After I say I ran them, call check_setup again.",
          "   Before showing a fix that runs install-remote.sh, ask me which folder on the lab host should hold my labs (topologies, configs, exercise state), suggesting ~/labs, the default. Put my answer at the end of the install command, e.g. `bash ./install-remote.sh ~/labs`. The install creates the folder; it must be new or empty, and existing labs move there, which it refuses while any of them is deployed.",
          "   When check_setup passes, say where my labs live (labs_dir) and that labs_dir_command moves them to another folder.",
          "3. Say plainly what I can build now and what is not available (from can_build and not_available), with the memory left on the lab host.",
          "4. If everything required passes, suggest a first command, e.g. /mcp__<server>__build_lab \"3 routers in a ring with OSPF\", with <server> replaced by the server name this init command ran under (lab-dojo unless I registered it under another name).",
        ].join("\n"),
      },
    }],
  }),
);

server.registerPrompt(
  "add_image",
  {
    description: "Find out how to make an image available to labs. Claude gives you the command to run on the lab host; it never adds an image itself.",
    argsSchema: { request: request("nginx as a web server") },
  },
  ({ request: wanted }) => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: [
          `I want this image available for lab-dojo labs: "${wanted}"`,
          CUT_SHORT,
          "Call check_setup, then follow these rules and stop after telling me what to do:",
          ...IMAGE_RULES,
          "If it is already there (built in, or under extra_images), say so and show how a lab uses it.",
        ].join("\n"),
      },
    }],
  }),
);

server.registerPrompt(
  "build_lab",
  {
    description: "Build a lab from a free-text description. Claude asks about anything unclear before building.",
    argsSchema: { request: request("4 routers in a full mesh, I will do the routing") },
  },
  ({ request: wanted }) => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: [
          `Build a network lab with the lab-dojo tools from this request: "${wanted}"`,
          CUT_SHORT,
          "Work in this order and do not skip a step:",
          ...BUILD_STEPS,
          "e. Finish with what is configured and what is left for me to do.",
        ].join("\n"),
      },
    }],
  }),
);

server.registerPrompt(
  "exercise",
  {
    description: "Run a guided troubleshooting exercise with Claude as the tutor, on an existing lab or one built from your description.",
    argsSchema: { request: request("eBGP lab with 4 routers, medium") },
  },
  ({ request: wanted }) => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: [
          `Act as my network troubleshooting tutor with the lab-dojo tools, from this request: "${wanted}"`,
          CUT_SHORT,
          "1. Get a lab. If the request names an existing lab (see list_labs), use it, and deploy it if it is not running. Otherwise treat the request as a lab description and follow these steps. An exercise needs working routing (ospf, ebgp or ibgp-ospf), never none or bare.",
          ...BUILD_STEPS,
          "2. The difficulty is the word easy, medium or hard in the request; use medium if there is none, and say which you used. A topic in the request (BGP, OSPF, ...) becomes the focus. Call create_exercise. Show me only learner_briefing; keep tutor_only to yourself. Quote tickets, observed_symptoms and task as given, with every interface name and IP address; do not shorten them to node names. Show checks_to_pass exactly as given, in a code block.",
          "3. Let me drive the investigation. When I ask you to run commands, run them and show the output. When I ask for help, use get_hint and Socratic questions; do not give the answer away.",
          "4. When I say I fixed it (or ask you to apply my fix with configure_device), call validate_exercise and show me its checklist exactly as given, in a code block, then the result.",
          "5. If I identify a physical/link-quality fault correctly, 'repair' it with reset_exercise fault_id.",
          "6. After it is solved, debrief: root cause, the fastest diagnostic path, and what to remember.",
        ].join("\n"),
      },
    }],
  }),
);

server.registerPrompt(
  "validate",
  {
    description: "Check your work on a lab: grades the active exercise, or runs the lab's health checks when there is none. Shows every check with ✅ or ❌.",
    argsSchema: { lab: z.string().optional().describe("Lab name. Optional when only one lab is running.") },
  },
  ({ lab: labName }) => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: [
          `Validate ${labName ? `lab "${labName}"` : "my lab"} with the lab-dojo tools.`,
          "1. If I named no lab, call list_labs and use the one with running containers. If several are running, ask me which; if none is, say so and stop.",
          "2. Call get_exercise_status. If the lab has an active exercise, call validate_exercise. Otherwise call snapshot_state, which runs the lab's health checks.",
          "3. Show the checklist from the result exactly as given, in a code block, then say in one line whether everything passed.",
          "4. If everything passed, debrief briefly: why it works and what to remember. If not, do not give the answer away: ask me a question that points at the first failing check, and offer get_hint if there is an exercise. Keep tutor_only to yourself.",
        ].join("\n"),
      },
    }],
  }),
);

server.registerPrompt(
  "troubleshoot_lab",
  {
    description: "Systematically diagnose a lab and explain the findings.",
    argsSchema: { lab: z.string().describe("Lab name.") },
  },
  ({ lab: labName }) => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: [
          `Troubleshoot lab "${labName}" bottom-up and explain your reasoning as you go:`,
          "1. snapshot_state for the overall picture and failing health checks.",
          "2. For each failure: layer 1 (get_interfaces), layer 3 addressing (get_running_config section interface), then the routing protocol (get_ospf interfaces/neighbors, get_bgp summary/routes), then forwarding (get_routes, traceroute).",
          "3. Use diff_config to see what changed from the startup configuration.",
          "4. Propose fixes and wait for my confirmation before using configure_device.",
        ].join("\n"),
      },
    }],
  }),
);

resumeWeb();
await server.connect(new StdioServerTransport());
