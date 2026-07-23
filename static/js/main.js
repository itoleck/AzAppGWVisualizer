"use strict";

/* =====================================================================
   Azure WAF & Application Gateway Visualizer
   Renders the node/edge graph produced by /api/upload | /api/sample on
   an HTML5 canvas: force-directed layout, pan/zoom, node drag, click
   for a detail panel, search, and a type legend.
   ===================================================================== */

/* ------------------------------- theme ------------------------------ */
/* Validated reference palette (light + dark). Node color = entity type:
   the first 8 types (core types first, then by node count) take the
   categorical slots in fixed order; every further type folds into gray
   "other". Identity never rides on color alone: every node carries a
   direct label, and the panel legend lists every type. */

const THEMES = {
    light: {
        surface: "#fcfcfb",
        ink: "#0b0b0b",
        secondary: "#52514e",
        muted: "#898781",
        grid: "#e1e0d9",
        baseline: "#c3c2b7",
        accent: "#2a78d6",
        other: "#898781",
        series: ["#2a78d6", "#1baf7a", "#eda100", "#008300",
                 "#4a3aa7", "#e34948", "#e87ba4", "#eb6834"],
    },
    dark: {
        surface: "#1a1a19",
        ink: "#ffffff",
        secondary: "#c3c2b7",
        muted: "#898781",
        grid: "#2c2c2a",
        baseline: "#383835",
        accent: "#3987e5",
        other: "#898781",
        series: ["#3987e5", "#199e70", "#c98500", "#008300",
                 "#9085e9", "#e66767", "#d55181", "#d95926"],
    },
};

/* Status colors for marks — fixed, never themed. */
const STATUS_CRITICAL = "#d03b3b";
const STATUS_WARNING = "#f0a800";

/* Connectors touching an error node are red: light when idle, brighter when
   the edge's endpoint is selected/hovered. */
const ERROR_EDGE_IDLE = "#ff9999";
const ERROR_EDGE_FOCUS = "#b30000";

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
let theme = darkQuery.matches ? THEMES.dark : THEMES.light;
darkQuery.addEventListener("change", (ev) => {
    theme = ev.matches ? THEMES.dark : THEMES.light;
    renderPanel();
});

/* ------------------------------ DOM refs ---------------------------- */

const viz = document.getElementById("viz");
const canvas = document.getElementById("graph");
const ctx = canvas.getContext("2d");
const tooltip = document.getElementById("tooltip");
const statsEl = document.getElementById("stats");
const toastEl = document.getElementById("toast");
const panelContent = document.getElementById("panel-content");
const fileInput = document.getElementById("file-input");
const sampleSelect = document.getElementById("sample-select");
const searchInput = document.getElementById("search");
const searchCount = document.getElementById("search-count");
const physicsBtn = document.getElementById("physics");

/* ------------------------------- state ------------------------------ */

let graph = null;             // {source, types, nodes, edges}
let nodesById = new Map();
let adjacency = new Map();    // node id -> [{edge, otherId}]
let typeInfo = new Map();     // type -> {count, external, order, slot}
let rankedTypes = [];
let crownType = null;         // type of the Application Gateway export root (👑), if any

let selectedId = null;
let hoveredId = null;
let searchMatches = new Set();

const cam = { x: 0, y: 0, scale: 1 };
let alpha = 0;
let physicsOn = true;
let autoFit = false;
let tickCounter = 0;

const pointer = {
    down: false,
    moved: false,
    dragNode: null,
    startX: 0,
    startY: 0,
    camStart: null,
};

/* ------------------------------- icons ------------------------------ */
/* The node icons are SVG assets (static/icons/*.svg) with {{COLOR}} /
   {{LIGHT}} / {{DARK}} / {{RING}} tokens. They are fetched once, tinted
   per entity type, and cached as images for canvas drawing. */

const ICON_SHAPES = [
    "circle", "diamond", "applicationgateway", "firewallpolicy", "publicip",
    "frontendip", "frontendport", "listener", "backendpool", "backendsetting",
    "routingrule", "urlpathmap", "probe", "certificate",
    "virtualnetwork", "resourcegroup", "storageaccount",
];
const iconSvgText = {};      // shape -> raw svg markup with tokens
const iconCache = new Map(); // shape|color|ring -> HTMLImageElement

async function loadIconShapes() {
    await Promise.all(
        ICON_SHAPES.map(async (shape) => {
            try {
                const res = await fetch(
                    window.APP_URLS.icons + shape + ".svg"
                );
                if (res.ok) iconSvgText[shape] = await res.text();
            } catch (err) {
                /* canvas falls back to flat vector shapes */
            }
        })
    );
}

function mixHex(hex, target, t) {
    const h = hex.replace("#", "");
    const g = target.replace("#", "");
    let out = "#";
    for (let i = 0; i < 3; i++) {
        const a = parseInt(h.slice(i * 2, i * 2 + 2), 16);
        const b = parseInt(g.slice(i * 2, i * 2 + 2), 16);
        out += Math.round(a + (b - a) * t)
            .toString(16)
            .padStart(2, "0");
    }
    return out;
}

function iconDataUri(shape, color) {
    const svg = iconSvgText[shape];
    if (!svg) return null;
    const text = svg
        .replaceAll("{{COLOR}}", color)
        .replaceAll("{{LIGHT}}", mixHex(color, "#ffffff", 0.45))
        .replaceAll("{{DARK}}", mixHex(color, "#000000", 0.22))
        .replaceAll("{{RING}}", theme.surface);
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(text);
}

function iconImage(shape, color) {
    const key = shape + "|" + color + "|" + theme.surface;
    let img = iconCache.get(key);
    if (!img) {
        const uri = iconDataUri(shape, color);
        if (!uri) return null;
        img = new Image();
        img.src = uri;
        iconCache.set(key, img);
    }
    return img.complete && img.naturalWidth ? img : null;
}

/* --------------------------- graph preparation ---------------------- */

// Nodes promoted from an error array are a failure, not a category — they
// render as a red exclamation mark rather than a colored ball. Matches a
// standalone "error"/"errors" and camelCase kinds like "healthError" or
// "innerHealthErrors" (capital E marks the word boundary, so "mirror" and
// "terror" don't match).
function isErrorType(type) {
    const t = String(type || "");
    return /^errors?$/i.test(t) || /[A-Za-z]Errors?$/.test(t);
}

function isProtectedItemType(type) {
    return /^protecteditems?$/i.test(String(type || ""));
}

function isMigrationItemType(type) {
    return /^migrationitems?$/i.test(String(type || ""));
}

function isMigrateProjectType(type) {
    return /^migrateprojects?$/i.test(String(type || ""));
}

function isMigrateVaultType(type) {
    return /^migratevaults?$/i.test(String(type || ""));
}

function isMigrateFabricType(type) {
    return /^migratefabrics?$/i.test(String(type || ""));
}

function isRunAsAccountType(type) {
    return /^runasaccounts?$/i.test(String(type || ""));
}

function isProtectionContainerType(type) {
    return /^protectioncontainers?$/i.test(String(type || ""));
}

function isReplicationApplianceType(type) {
    return /^replicationappliances?$/i.test(String(type || ""));
}

function isResourceGroupType(type) {
    return /^resourcegroups?$/i.test(String(type || ""));
}

function isStorageAccountType(type) {
    return /^storageaccounts?$/i.test(String(type || ""));
}

function isVirtualNetworkType(type) {
    return /^virtualnetworks?$/i.test(String(type || ""));
}

/* ---- Application Gateway / WAF entity types ---- */
function isApplicationGatewayType(type) {
    return /^applicationgateways?$/i.test(String(type || ""));
}
function isFirewallPolicyType(type) {
    return /firewallpolic(y|ies)$/i.test(String(type || "")) ||
        /webapplicationfirewall/i.test(String(type || ""));
}
function isPublicIpType(type) {
    return /^publicip(address(es)?)?$/i.test(String(type || ""));
}
function isHttpListenerType(type) {
    return /listeners?$/i.test(String(type || ""));
}
function isFrontendIpType(type) {
    return /^frontendipconfigurations?$/i.test(String(type || ""));
}
function isFrontendPortType(type) {
    return /^frontendports?$/i.test(String(type || ""));
}
function isGatewayIpType(type) {
    return /^gatewayipconfigurations?$/i.test(String(type || ""));
}
function isBackendPoolType(type) {
    return /^backendaddresspools?$/i.test(String(type || ""));
}
function isBackendSettingType(type) {
    return /^backend(http)?settings?$/i.test(String(type || ""));
}
function isRoutingRuleType(type) {
    return /^(request)?routingrules?$/i.test(String(type || "")) ||
        /^pathrules?$/i.test(String(type || ""));
}
function isUrlPathMapType(type) {
    return /^urlpathmaps?$/i.test(String(type || ""));
}
function isProbeType(type) {
    return /^probes?$/i.test(String(type || ""));
}
function isCertificateType(type) {
    return /certificates?$/i.test(String(type || ""));
}
function isRedirectType(type) {
    return /^redirectconfigurations?$/i.test(String(type || ""));
}
function isRewriteType(type) {
    return /^rewriterulesets?$/i.test(String(type || ""));
}
function isSubnetType(type) {
    return /^subnets?$/i.test(String(type || ""));
}
function isNetworkInterfaceType(type) {
    return /^networkinterfaces?$/i.test(String(type || ""));
}
function isIpConfigurationType(type) {
    return /ipconfigurations?$/i.test(String(type || ""));
}

// SVG icon shape for a node. Application Gateway sub-resources get purpose-
// built icons; external references fall back to a diamond and anything else
// to a circle. (The Azure Migrate shapes remain as inert fallbacks.)
function shapeFor(type, external) {
    if (isApplicationGatewayType(type)) return "applicationgateway";
    if (isFirewallPolicyType(type)) return "firewallpolicy";
    if (isPublicIpType(type)) return "publicip";
    if (isFrontendIpType(type)) return "frontendip";
    if (isGatewayIpType(type)) return "frontendip";
    if (isFrontendPortType(type)) return "frontendport";
    if (isHttpListenerType(type)) return "listener";
    if (isBackendPoolType(type)) return "backendpool";
    if (isBackendSettingType(type)) return "backendsetting";
    if (isRoutingRuleType(type)) return "routingrule";
    if (isRedirectType(type)) return "routingrule";
    if (isRewriteType(type)) return "routingrule";
    if (isUrlPathMapType(type)) return "urlpathmap";
    if (isProbeType(type)) return "probe";
    if (isCertificateType(type)) return "certificate";
    if (isNetworkInterfaceType(type)) return "frontendip";
    if (isSubnetType(type)) return "virtualnetwork";
    if (isIpConfigurationType(type)) return "frontendip";
    if (isVirtualNetworkType(type)) return "virtualnetwork";
    if (isResourceGroupType(type)) return "resourcegroup";
    if (isStorageAccountType(type)) return "storageaccount";
    return external ? "diamond" : "circle";
}

function typeColor(type) {
    if (isErrorType(type)) return STATUS_CRITICAL;
    const info = typeInfo.get(type);
    return info && info.slot >= 0 ? theme.series[info.slot] : theme.other;
}

function detailValue(node, lowerKey) {
    if (!node.details || typeof node.details !== "object") return undefined;
    for (const [k, v] of Object.entries(node.details)) {
        if (k.toLowerCase() === lowerKey) return v;
    }
    return undefined;
}

// value of a nested properties.<key> (case-insensitive) on a node's details
function propValue(node, lowerKey) {
    const props = detailValue(node, "properties");
    if (props && typeof props === "object" && !Array.isArray(props)) {
        for (const [k, v] of Object.entries(props)) {
            if (k.toLowerCase() === lowerKey) return v;
        }
    }
    return undefined;
}

// A ProtectedItem's replicationHealth is nested at properties.replicationHealth.
function replicationHealthOf(node) {
    return propValue(node, "replicationhealth");
}

function prepareGraph(g) {
    graph = g;
    nodesById = new Map(g.nodes.map((n) => [n.id, n]));
    g.edges = g.edges.filter(
        (e) => nodesById.has(e.source) && nodesById.has(e.target)
    );
    adjacency = new Map(g.nodes.map((n) => [n.id, []]));
    for (const n of g.nodes) n.degree = 0;
    for (const e of g.edges) {
        nodesById.get(e.source).degree += 1;
        nodesById.get(e.target).degree += 1;
        adjacency.get(e.source).push({ edge: e, otherId: e.target });
        adjacency.get(e.target).push({ edge: e, otherId: e.source });
    }
    for (const n of g.nodes) n.radius = 9 + 2.4 * Math.sqrt(n.degree);

    crownType = null;
    for (const n of g.nodes) {
        // export root (applicationGatewayName) -> crown marks the top of the
        // hierarchy; ProtectedItem -> shield (inert for WAF data).
        n.emoji =
            detailValue(n, "applicationgatewayname") !== undefined
                ? "👑"
                : isProtectedItemType(n.type)
                ? "🛡️"
                : null;
        if (n.emoji === "👑") crownType = n.type;

        // ProtectedItem with any properties.healthErrors -> red ❗ overlay
        const healthErrors = propValue(n, "healtherrors");
        n.hasHealthErrors =
            isProtectedItemType(n.type) &&
            Array.isArray(healthErrors) &&
            healthErrors.length > 0;

        n.isError =
            isErrorType(n.type) ||
            (typeof detailValue(n, "severity") === "string" &&
                ["error", "critical"].includes(
                    detailValue(n, "severity").trim().toLowerCase()
                ));

        // Live backend health from the applicationGateways/backendhealth
        // API, attached by Dump-AzWAFInfo to backend networkInterface
        // items: any health other than "Healthy" renders as a red ❗
        // error mark in place of the node's icon.
        const backendHealth = detailValue(n, "health");
        n.backendHealth =
            typeof backendHealth === "string" ? backendHealth : undefined;
        n.backendUnhealthy =
            typeof backendHealth === "string" &&
            backendHealth.trim() !== "" &&
            backendHealth.trim().toLowerCase() !== "healthy";
        if (n.backendUnhealthy) n.isError = true;

        // errorLevel/severity of "Warning" tints the ❗ mark yellow, not red.
        const level =
            detailValue(n, "errorlevel") !== undefined
                ? detailValue(n, "errorlevel")
                : detailValue(n, "severity");
        n.isWarning =
            n.isError &&
            typeof level === "string" &&
            level.trim().toLowerCase() === "warning";

        const allow = detailValue(n, "allowamacmigration");
        n.migrationBlocked =
            allow === false ||
            (typeof allow === "string" &&
                allow.trim().toLowerCase() === "false");

        const health = replicationHealthOf(n);
        n.replicationHealth = health;
        // "unhealthy" = a real value that isn't Normal; empty/scrubbed
        // values are treated as "not evaluated", not as a problem.
        n.replicationUnhealthy =
            typeof health === "string" &&
            health.trim() !== "" &&
            health.trim().toLowerCase() !== "normal";
    }

    // Flag the ProtectedItem -> MigrateVault containment edge when the
    // ProtectedItem's replication is unhealthy, so it can be drawn red.
    for (const e of g.edges) {
        const a = nodesById.get(e.source);
        const b = nodesById.get(e.target);
        const pi = a.replicationUnhealthy ? a : b.replicationUnhealthy ? b : null;
        const other = pi === a ? b : pi === b ? a : null;
        e.unhealthy = !!(
            pi &&
            other &&
            pi.type === "ProtectedItem" &&
            other.type === "MigrateVault"
        );
    }

    typeInfo = new Map();
    g.types.forEach((t, i) =>
        typeInfo.set(t, { count: 0, external: true, order: i, slot: -1 })
    );
    for (const n of g.nodes) {
        const info = typeInfo.get(n.type);
        info.count += 1;
        if (!n.external) info.external = false;
    }
    rankedTypes = [...typeInfo.keys()].sort((a, b) => {
        const ia = typeInfo.get(a);
        const ib = typeInfo.get(b);
        return (
            (ia.external ? 1 : 0) - (ib.external ? 1 : 0) ||
            ib.count - ia.count ||
            ia.order - ib.order
        );
    });
    rankedTypes.slice(0, theme.series.length).forEach((t, i) => {
        typeInfo.get(t).slot = i;
    });
}

/* ------------------------------- layout ----------------------------- */

const SIM = {
    repulsion: 40000,
    springContains: 0.06,
    springRef: 0.012,
    restContains: 190,
    restRef: 330,
    gravity: 0.012,
    damping: 0.85,
    velocityCap: 60,
    alphaDecay: 0.99,
    minAlpha: 0.02,
};

function initLayout() {
    if (!graph) return;
    // BFS tiers from the root -> initial left-to-right column placement.
    const root = nodesById.get("__root__") || graph.nodes[0];
    const depth = new Map([[root.id, 0]]);
    const queue = [root.id];
    while (queue.length) {
        const id = queue.shift();
        for (const { otherId } of adjacency.get(id)) {
            if (!depth.has(otherId)) {
                depth.set(otherId, depth.get(id) + 1);
                queue.push(otherId);
            }
        }
    }
    let maxDepth = 0;
    for (const d of depth.values()) maxDepth = Math.max(maxDepth, d);
    const tiers = [];
    for (const n of graph.nodes) {
        const d = depth.has(n.id) ? depth.get(n.id) : maxDepth + 1;
        (tiers[d] = tiers[d] || []).push(n);
    }
    tiers.forEach((tier, d) => {
        tier.forEach((n, i) => {
            n.x = d * 300 + (Math.random() - 0.5) * 60;
            n.y = (i - (tier.length - 1) / 2) * 140 + (Math.random() - 0.5) * 40;
            n.vx = 0;
            n.vy = 0;
        });
    });
    alpha = 1;
    tickCounter = 0;
}

function stepSim() {
    const nodes = graph.nodes;
    for (let i = 0; i < nodes.length; i++) {
        const a = nodes[i];
        for (let j = i + 1; j < nodes.length; j++) {
            const b = nodes[j];
            let dx = b.x - a.x;
            let dy = b.y - a.y;
            let d2 = dx * dx + dy * dy;
            if (d2 < 1) {
                dx = Math.random() - 0.5;
                dy = Math.random() - 0.5;
                d2 = 1;
            }
            const d = Math.sqrt(d2);
            let f = SIM.repulsion / d2;
            const minDist = a.radius + b.radius + 30;
            if (d < minDist) f += (minDist - d) * 2.5;
            const fx = (dx / d) * f * alpha;
            const fy = (dy / d) * f * alpha;
            a.vx -= fx;
            a.vy -= fy;
            b.vx += fx;
            b.vy += fy;
        }
    }
    for (const e of graph.edges) {
        const a = nodesById.get(e.source);
        const b = nodesById.get(e.target);
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.max(Math.hypot(dx, dy), 1);
        const contains = e.kind === "contains";
        const rest = contains ? SIM.restContains : SIM.restRef;
        const k = contains ? SIM.springContains : SIM.springRef;
        const f = k * (d - rest) * alpha;
        const fx = (dx / d) * f;
        const fy = (dy / d) * f;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
    }
    for (const n of nodes) {
        if (n === pointer.dragNode) {
            n.vx = 0;
            n.vy = 0;
            continue;
        }
        n.vx -= n.x * SIM.gravity * alpha;
        n.vy -= n.y * SIM.gravity * alpha;
        n.vx *= SIM.damping;
        n.vy *= SIM.damping;
        n.vx = Math.max(-SIM.velocityCap, Math.min(SIM.velocityCap, n.vx));
        n.vy = Math.max(-SIM.velocityCap, Math.min(SIM.velocityCap, n.vy));
        n.x += n.vx;
        n.y += n.vy;
    }
    alpha *= SIM.alphaDecay;
    if (alpha < SIM.minAlpha) {
        alpha = 0;
        if (autoFit) {
            fitView();
            autoFit = false;
        }
    }
}

/* ------------------------------ camera ------------------------------ */

function toWorld(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    return {
        x: (x - rect.width / 2) / cam.scale + cam.x,
        y: (y - rect.height / 2) / cam.scale + cam.y,
    };
}

function fitView() {
    if (!graph || !graph.nodes.length) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of graph.nodes) {
        minX = Math.min(minX, n.x - n.radius);
        maxX = Math.max(maxX, n.x + n.radius);
        minY = Math.min(minY, n.y - n.radius);
        maxY = Math.max(maxY, n.y + n.radius);
    }
    const pad = 70;
    const w = viz.clientWidth;
    const h = viz.clientHeight;
    const scale = Math.min(
        w / (maxX - minX + pad * 2),
        h / (maxY - minY + pad * 2)
    );
    cam.scale = Math.min(2.5, Math.max(0.04, scale));
    cam.x = (minX + maxX) / 2;
    cam.y = (minY + maxY) / 2;
}

function centerOn(node) {
    cam.x = node.x;
    cam.y = node.y;
    cam.scale = Math.max(cam.scale, 1.1);
    autoFit = false;
}

/* ----------------------------- rendering ---------------------------- */

function resize() {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(viz.clientWidth * dpr));
    canvas.height = Math.max(1, Math.round(viz.clientHeight * dpr));
}

function truncate(text, max) {
    return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function drawArrow(x, y, angle, size) {
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(
        x - size * Math.cos(angle - 0.42),
        y - size * Math.sin(angle - 0.42)
    );
    ctx.lineTo(
        x - size * Math.cos(angle + 0.42),
        y - size * Math.sin(angle + 0.42)
    );
    ctx.closePath();
    ctx.fill();
}

function drawEdge(e, focusId) {
    const a = nodesById.get(e.source);
    const b = nodesById.get(e.target);
    const s = cam.scale;
    const focused = focusId && (e.source === focusId || e.target === focusId);
    const dimmed = focusId && !focused;
    // an edge touching an error node is drawn red (light when idle, brighter
    // when its endpoint is selected/hovered).
    const errorEdge = a.isError || b.isError;
    const emphasize = errorEdge || e.unhealthy;
    // emphasized edges (error / unhealthy replication) stay visible even when
    // another node is focused and the rest dim away.
    ctx.globalAlpha = dimmed
        ? emphasize
            ? 0.5
            : 0.1
        : e.kind === "path"
        ? 0.55
        : 0.9;
    const color = errorEdge
        ? focused
            ? ERROR_EDGE_FOCUS
            : ERROR_EDGE_IDLE
        : e.unhealthy
        ? STATUS_CRITICAL
        : focused
        ? theme.accent
        : e.kind === "contains"
        ? theme.baseline
        : theme.muted;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth =
        (emphasize ? (focused ? 2.6 : 2.1) : focused ? 2.2 : e.kind === "contains" ? 1.6 : 1.1) /
        s;

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.max(Math.hypot(dx, dy), 1);
    const ux = dx / d;
    const uy = dy / d;
    let endX, endY, angle, midX, midY;

    ctx.beginPath();
    if (e.kind === "contains") {
        ctx.setLineDash([]);
        ctx.moveTo(a.x + ux * a.radius, a.y + uy * a.radius);
        endX = b.x - ux * (b.radius + 3 / s);
        endY = b.y - uy * (b.radius + 3 / s);
        ctx.lineTo(endX, endY);
        angle = Math.atan2(dy, dx);
        midX = (a.x + b.x) / 2;
        midY = (a.y + b.y) / 2;
    } else {
        ctx.setLineDash(e.kind === "path" ? [2 / s, 5 / s] : [7 / s, 5 / s]);
        const off = Math.min(0.18 * d, 60);
        const cx = (a.x + b.x) / 2 - uy * off;
        const cy = (a.y + b.y) / 2 + ux * off;
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(cx, cy, b.x, b.y);
        angle = Math.atan2(b.y - cy, b.x - cx);
        endX = b.x - Math.cos(angle) * (b.radius + 3 / s);
        endY = b.y - Math.sin(angle) * (b.radius + 3 / s);
        midX = 0.25 * a.x + 0.5 * cx + 0.25 * b.x;
        midY = 0.25 * a.y + 0.5 * cy + 0.25 * b.y;
    }
    ctx.stroke();
    ctx.setLineDash([]);
    drawArrow(endX, endY, angle, 8 / s);

    if (e.labels.length && e.kind !== "path" && (focused || s > 1.8)) {
        const text = truncate(e.labels.join(", "), 36);
        ctx.font = `${11 / s}px system-ui, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.lineWidth = 3.5 / s;
        ctx.strokeStyle = theme.surface;
        ctx.strokeText(text, midX, midY);
        ctx.fillStyle = emphasize ? color : focused ? theme.accent : theme.muted;
        ctx.fillText(text, midX, midY);
    }
    ctx.globalAlpha = 1;
}

function nodePath(n) {
    ctx.beginPath();
    if (n.external) {
        const r = n.radius * 1.2;
        ctx.moveTo(n.x, n.y - r);
        ctx.lineTo(n.x + r, n.y);
        ctx.lineTo(n.x, n.y + r);
        ctx.lineTo(n.x - r, n.y);
        ctx.closePath();
    } else {
        ctx.arc(n.x, n.y, n.radius, 0, Math.PI * 2);
    }
}

// person silhouette (👤) for Runasaccount nodes; grey unless selected
function drawPersonIcon(n, color) {
    const bust = (rr, fill) => {
        ctx.fillStyle = fill;
        ctx.beginPath();
        ctx.arc(n.x, n.y - rr * 0.3, rr * 0.4, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.ellipse(
            n.x, n.y + rr * 0.7, rr * 0.82, rr * 0.66, 0, Math.PI, 2 * Math.PI
        );
        ctx.closePath();
        ctx.fill();
    };
    const r = n.radius * 1.25;
    bust(r * 1.12, theme.surface); // surface halo separates it from the plane
    bust(r, color);
}

// draw an emoji glyph as the node icon (e.g. 👑 for the export root)
function drawEmojiIcon(n, emoji) {
    const size = n.radius * 2.1;
    ctx.font =
        `${size}px "Segoe UI Emoji", "Apple Color Emoji", ` +
        `"Noto Color Emoji", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(emoji, n.x, n.y);
}

// small red ❗ badge at the icon's top-right corner (health errors overlay)
function drawCornerExclamation(n) {
    const s = cam.scale;
    const br = n.radius * 0.6;
    const bx = n.x + n.radius * 0.82;
    const by = n.y - n.radius * 0.82;
    // surface backing so the badge reads over the shield
    ctx.beginPath();
    ctx.arc(bx, by, br + 1.5 / s, 0, Math.PI * 2);
    ctx.fillStyle = theme.surface;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(bx, by, br, 0, Math.PI * 2);
    ctx.fillStyle = STATUS_CRITICAL;
    ctx.fill();
    // white exclamation mark
    ctx.strokeStyle = "#ffffff";
    ctx.fillStyle = "#ffffff";
    ctx.lineCap = "round";
    ctx.lineWidth = br * 0.28;
    ctx.beginPath();
    ctx.moveTo(bx, by - br * 0.42);
    ctx.lineTo(bx, by + br * 0.08);
    ctx.stroke();
    ctx.lineCap = "butt";
    ctx.beginPath();
    ctx.arc(bx, by + br * 0.4, br * 0.15, 0, Math.PI * 2);
    ctx.fill();
}

// red exclamation-point (❗) marker for error nodes, in place of the ball
function drawErrorMark(n) {
    const s = cam.scale;
    nodePath(n);
    ctx.fillStyle = n.isWarning ? STATUS_WARNING : STATUS_CRITICAL;
    ctx.fill();
    ctx.lineWidth = 2 / s;
    ctx.strokeStyle = theme.surface;
    ctx.stroke();
    const r = n.radius;
    ctx.fillStyle = "#ffffff";
    ctx.strokeStyle = "#ffffff";
    ctx.lineCap = "round";
    ctx.lineWidth = r * 0.24;
    ctx.beginPath();
    ctx.moveTo(n.x, n.y - r * 0.46);
    ctx.lineTo(n.x, n.y + r * 0.1);
    ctx.stroke();
    ctx.lineCap = "butt";
    ctx.beginPath();
    ctx.arc(n.x, n.y + r * 0.42, r * 0.14, 0, Math.PI * 2);
    ctx.fill();
}

function drawNode(n, focusId, neighbors) {
    const s = cam.scale;
    const focused = n.id === focusId;
    const isNeighbor = neighbors && neighbors.has(n.id);
    const dimmed = focusId && !focused && !isNeighbor;
    ctx.globalAlpha = dimmed ? 0.25 : 1;

    const color = typeColor(n.type);
    const icon = iconImage(shapeFor(n.type, n.external), color);
    // the svg shapes sit inside a margin, so oversize the draw rect to
    // keep the visible mark the same size as the flat fallback shapes
    const size = n.radius * (n.external ? 2.65 : 2.2);

    // Runasaccount: a person, grey until selected (then coloured)
    const isPerson = isRunAsAccountType(n.type);
    const personColor = n.id === selectedId ? theme.accent : theme.muted;

    const drawIcon = () => {
        if (n.isError) {
            drawErrorMark(n);
        } else if (isPerson) {
            drawPersonIcon(n, personColor);
        } else if (n.emoji) {
            drawEmojiIcon(n, n.emoji);
        } else if (icon) {
            ctx.drawImage(icon, n.x - size / 2, n.y - size / 2, size, size);
        } else {
            nodePath(n);
            ctx.fillStyle = color;
            ctx.fill();
            ctx.lineWidth = 2 / s; // surface ring separates touching marks
            ctx.strokeStyle = theme.surface;
            ctx.stroke();
        }
    };

    if (n.id === selectedId) {
        // glow around the selected item's icon (blur is in screen space,
        // so the halo stays a constant visual size at any zoom)
        ctx.save();
        ctx.shadowColor = theme.accent;
        ctx.shadowBlur = 30;
        drawIcon();
        ctx.shadowBlur = 12;
        drawIcon();
        ctx.restore();
    }
    drawIcon();

    if (n.migrationBlocked) {
        // red circle-slash badge (🚫) at the icon's top-right corner,
        // smaller than the icon: AllowAMaCMigration is "false"
        const br = n.radius * 0.62;
        const bx = n.x + n.radius * 0.82;
        const by = n.y - n.radius * 0.82;
        // surface backing disc so the badge reads on any node color
        ctx.beginPath();
        ctx.arc(bx, by, br + 1.5 / s, 0, Math.PI * 2);
        ctx.fillStyle = theme.surface;
        ctx.fill();
        // red ring
        const ringR = br * 0.7;
        ctx.beginPath();
        ctx.arc(bx, by, ringR, 0, Math.PI * 2);
        ctx.lineWidth = br * 0.32;
        ctx.strokeStyle = STATUS_CRITICAL;
        ctx.stroke();
        // diagonal slash across the ring (top-left to bottom-right)
        const d = ringR * Math.SQRT1_2;
        ctx.beginPath();
        ctx.moveTo(bx - d, by - d);
        ctx.lineTo(bx + d, by + d);
        ctx.lineCap = "round";
        ctx.lineWidth = br * 0.32;
        ctx.stroke();
        ctx.lineCap = "butt";
    }

    if (n.hasHealthErrors) drawCornerExclamation(n);

    if (n.id === hoveredId && n.id !== selectedId) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius + 5 / s, 0, Math.PI * 2);
        ctx.lineWidth = 2.4 / s;
        ctx.strokeStyle = theme.accent;
        ctx.globalAlpha = 0.65;
        ctx.stroke();
    } else if (searchMatches.has(n.id)) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius + 6 / s, 0, Math.PI * 2);
        ctx.lineWidth = 2 / s;
        ctx.setLineDash([4 / s, 3 / s]);
        ctx.strokeStyle = theme.ink;
        ctx.stroke();
        ctx.setLineDash([]);
    }
    ctx.globalAlpha = 1;
}

function drawLabel(n, focusId, neighbors) {
    const s = cam.scale;
    const focused = n.id === focusId;
    const isNeighbor = neighbors && neighbors.has(n.id);
    const show =
        s > 0.5 || focused || isNeighbor || searchMatches.has(n.id);
    if (!show) return;
    const dimmed = focusId && !focused && !isNeighbor;
    ctx.globalAlpha = dimmed ? 0.25 : 1;
    const text = truncate(String(n.label || ""), 28);
    ctx.font = `${12 / s}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const y = n.y + n.radius * (n.external ? 1.2 : 1) + 5 / s;
    ctx.lineWidth = 3.5 / s;
    ctx.strokeStyle = theme.surface;
    ctx.strokeText(text, n.x, y);
    ctx.fillStyle = focused ? theme.ink : theme.secondary;
    ctx.fillText(text, n.x, y);
    ctx.globalAlpha = 1;
}

function render() {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.width / dpr;
    const h = canvas.height / dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = theme.surface;
    ctx.fillRect(0, 0, w, h);

    if (!graph) {
        ctx.fillStyle = theme.muted;
        ctx.font = "14px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(
            "Upload an Application Gateway / WAF JSON export (or load a bundled file) to visualize it.",
            w / 2,
            h / 2
        );
        return;
    }

    ctx.setTransform(
        dpr * cam.scale, 0, 0, dpr * cam.scale,
        dpr * (w / 2 - cam.x * cam.scale),
        dpr * (h / 2 - cam.y * cam.scale)
    );

    const focusId = selectedId || hoveredId;
    let neighbors = null;
    if (focusId && adjacency.has(focusId)) {
        neighbors = new Set(adjacency.get(focusId).map((x) => x.otherId));
    }

    for (const e of graph.edges) drawEdge(e, focusId);
    for (const n of graph.nodes) drawNode(n, focusId, neighbors);
    for (const n of graph.nodes) drawLabel(n, focusId, neighbors);
}

/* --------------------------- interactions --------------------------- */

function nodeAt(wx, wy) {
    if (!graph) return null;
    for (let i = graph.nodes.length - 1; i >= 0; i--) {
        const n = graph.nodes[i];
        const dx = wx - n.x;
        const dy = wy - n.y;
        const r = n.radius * (n.external ? 1.2 : 1) + 3 / cam.scale;
        if (dx * dx + dy * dy <= r * r) return n;
    }
    return null;
}

function updateCursor() {
    canvas.style.cursor = pointer.down
        ? "grabbing"
        : hoveredId
        ? "pointer"
        : "grab";
}

function showTooltip(node, clientX, clientY) {
    const rect = viz.getBoundingClientRect();
    tooltip.replaceChildren();
    const name = document.createElement("div");
    name.textContent = node.label || "";
    name.style.fontWeight = "600";
    const type = document.createElement("div");
    type.className = "tt-type";
    type.textContent =
        node.type + (node.external ? " (external reference)" : "");
    const id = document.createElement("div");
    id.className = "tt-id";
    id.textContent = truncate(node.rawId, 140);
    tooltip.append(name, type);
    if (node.migrationBlocked) {
        const blocked = document.createElement("div");
        blocked.className = "tt-blocked";
        blocked.textContent = "🚫 Migration not allowed (AllowAMaCMigration: false)";
        tooltip.append(blocked);
    }
    if (node.backendUnhealthy) {
        const bh = document.createElement("div");
        bh.className = "tt-blocked";
        bh.textContent = "❗ Backend health: " + node.backendHealth;
        tooltip.append(bh);
    }
    tooltip.append(id);
    tooltip.hidden = false;
    const x = Math.min(clientX - rect.left + 14, rect.width - 360);
    const y = Math.min(clientY - rect.top + 14, rect.height - 90);
    tooltip.style.left = Math.max(0, x) + "px";
    tooltip.style.top = Math.max(0, y) + "px";
}

canvas.addEventListener("mousedown", (ev) => {
    if (ev.button !== 0) return;
    const world = toWorld(ev.clientX, ev.clientY);
    pointer.down = true;
    pointer.moved = false;
    pointer.startX = ev.clientX;
    pointer.startY = ev.clientY;
    pointer.dragNode = nodeAt(world.x, world.y);
    pointer.camStart = { x: cam.x, y: cam.y };
    if (pointer.dragNode && physicsOn) alpha = Math.max(alpha, 0.3);
    updateCursor();
});

window.addEventListener("mousemove", (ev) => {
    if (pointer.down) {
        const dx = ev.clientX - pointer.startX;
        const dy = ev.clientY - pointer.startY;
        if (Math.abs(dx) + Math.abs(dy) > 3) pointer.moved = true;
        if (pointer.dragNode) {
            const world = toWorld(ev.clientX, ev.clientY);
            pointer.dragNode.x = world.x;
            pointer.dragNode.y = world.y;
            pointer.dragNode.vx = 0;
            pointer.dragNode.vy = 0;
            if (physicsOn) alpha = Math.max(alpha, 0.3);
        } else {
            cam.x = pointer.camStart.x - dx / cam.scale;
            cam.y = pointer.camStart.y - dy / cam.scale;
            if (pointer.moved) autoFit = false;
        }
        tooltip.hidden = true;
        return;
    }
    if (ev.target !== canvas) return;
    const world = toWorld(ev.clientX, ev.clientY);
    const node = nodeAt(world.x, world.y);
    hoveredId = node ? node.id : null;
    if (node) showTooltip(node, ev.clientX, ev.clientY);
    else tooltip.hidden = true;
    updateCursor();
});

window.addEventListener("mouseup", (ev) => {
    if (!pointer.down) return;
    const wasDragNode = pointer.dragNode;
    const clicked = !pointer.moved;
    pointer.down = false;
    pointer.dragNode = null;
    if (clicked && ev.target === canvas) {
        selectNode(wasDragNode ? wasDragNode.id : null);
    }
    updateCursor();
});

canvas.addEventListener(
    "wheel",
    (ev) => {
        ev.preventDefault();
        if (!graph) return;
        const factor = Math.exp(-ev.deltaY * 0.0012);
        const before = toWorld(ev.clientX, ev.clientY);
        cam.scale = Math.min(8, Math.max(0.04, cam.scale * factor));
        const after = toWorld(ev.clientX, ev.clientY);
        cam.x += before.x - after.x;
        cam.y += before.y - after.y;
        autoFit = false;
    },
    { passive: false }
);

canvas.addEventListener("mouseleave", () => {
    hoveredId = null;
    tooltip.hidden = true;
});

document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && selectedId) {
        const tag = (ev.target.tagName || "").toLowerCase();
        if (tag !== "input" && tag !== "select" && tag !== "textarea") {
            selectNode(null);
        }
    }
});

/* drag & drop upload */
viz.addEventListener("dragover", (ev) => ev.preventDefault());
viz.addEventListener("drop", (ev) => {
    ev.preventDefault();
    const file = ev.dataTransfer.files && ev.dataTransfer.files[0];
    if (file) uploadFile(file);
});

function selectNode(id) {
    selectedId = id;
    renderPanel();
}

/* ------------------------------- panel ------------------------------ */

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function swatch(type, external) {
    const s = el("span", "swatch");
    if (isErrorType(type)) {
        s.classList.add("swatch-emoji");
        s.textContent = "❗";
        return s;
    }
    if (crownType && type === crownType) {
        s.classList.add("swatch-emoji");
        s.textContent = "👑";
        return s;
    }
    if (isProtectedItemType(type)) {
        s.classList.add("swatch-emoji");
        s.textContent = "🛡️";
        return s;
    }
    if (isRunAsAccountType(type)) {
        s.classList.add("swatch-emoji");
        s.textContent = "👤";
        return s;
    }
    const uri = iconDataUri(shapeFor(type, external), typeColor(type));
    if (uri) {
        s.style.backgroundImage = `url("${uri}")`;
    } else {
        s.style.background = typeColor(type);
        s.style.borderRadius = external ? "2px" : "50%";
        if (external) s.style.transform = "rotate(45deg) scale(0.88)";
    }
    return s;
}

function nodeChip(id) {
    const node = nodesById.get(id);
    const chip = el("button", "chip");
    chip.type = "button";
    if (!node) {
        chip.append(el("span", "chip-label", id));
        return chip;
    }
    chip.title = node.rawId;
    chip.append(
        swatch(node.type, node.external),
        el("span", "chip-label", String(node.label || node.id))
    );
    chip.addEventListener("click", () => {
        selectNode(node.id);
        centerOn(node);
    });
    return chip;
}

function normalizeIdText(value) {
    return value.trim().replace(/\/+$/, "").toLowerCase();
}

function valueElement(value) {
    const span = el("span", "val");
    if (value === null || value === undefined) {
        span.classList.add("null");
        span.textContent = "null";
    } else if (typeof value === "number") {
        span.classList.add("num");
        span.textContent = String(value);
    } else if (typeof value === "boolean") {
        span.classList.add("bool");
        span.textContent = String(value);
    } else {
        const norm = normalizeIdText(String(value));
        if (nodesById.has(norm) && norm !== selectedId) {
            return nodeChip(norm);
        }
        span.textContent = String(value);
    }
    return span;
}

function treeRow(key, valueNode) {
    const row = el("div", "row");
    row.append(el("span", "key", key));
    row.append(valueNode);
    return row;
}

function buildTree(key, value, depth, path) {
    path = path || [key];
    let result;
    if (value !== null && typeof value === "object") {
        if (
            !Array.isArray(value) &&
            typeof value.__node__ === "string" &&
            Object.keys(value).length === 1
        ) {
            result = treeRow(key, nodeChip(value.__node__));
        } else {
            const det = document.createElement("details");
            if (depth < 1) det.open = true;
            const sum = document.createElement("summary");
            sum.append(el("span", "key", key + " "));
            sum.append(
                el(
                    "span",
                    "meta",
                    Array.isArray(value)
                        ? `[${value.length}]`
                        : `{${Object.keys(value).length}}`
                )
            );
            det.append(sum);
            const body = document.createElement("div");
            if (Array.isArray(value)) {
                value.forEach((v, i) =>
                    body.append(
                        buildTree(String(i), v, depth + 1, path.concat(String(i)))
                    )
                );
            } else {
                for (const [k, v] of Object.entries(value)) {
                    body.append(buildTree(k, v, depth + 1, path.concat(k)));
                }
            }
            det.append(body);
            result = det;
        }
    } else {
        result = treeRow(key, valueElement(value));
    }
    // data-path lets the detail panel scroll/expand to a specific node
    // (e.g. the broken-chain error badge jumps here).
    result.dataset.path = path.join("/");
    return result;
}

function renderOverview() {
    if (!graph) {
        panelContent.append(
            el(
                "div",
                "empty-note",
                "Upload an Application Gateway / WAF JSON export to explore its " +
                    "entities and how they relate to each other."
            )
        );
        return;
    }
    panelContent.append(el("h3", null, "File"));
    panelContent.append(el("div", null, graph.source));
    panelContent.append(
        el(
            "div",
            "muted",
            `${graph.nodes.length} nodes · ${graph.edges.length} relations`
        )
    );

    panelContent.append(el("h3", null, "Node types"));
    for (const type of rankedTypes) {
        const info = typeInfo.get(type);
        const row = el("button", "legend-row");
        row.type = "button";
        row.append(swatch(type, info.external));
        row.append(el("span", null, type));
        row.append(el("span", "count", String(info.count)));
        panelContent.append(row);

        const list = el("div", "legend-nodes");
        list.hidden = true;
        for (const n of graph.nodes) {
            if (n.type !== type) continue;
            const link = el("button", "node-link");
            link.type = "button";
            link.title = n.rawId;
            link.append(el("span", null, String(n.label || n.id)));
            link.addEventListener("click", () => {
                selectNode(n.id);
                centerOn(n);
            });
            list.append(link);
        }
        panelContent.append(list);
        row.addEventListener("click", () => {
            list.hidden = !list.hidden;
        });
    }
    const note = el(
        "div",
        "empty-note",
        "Circles are entities described in the file; diamonds are external " +
            "Azure resources referenced by two or more entities. Click a type " +
            "to list its nodes; click a node for details."
    );
    panelContent.append(note);
    if (graph.nodes.some((n) => n.migrationBlocked)) {
        panelContent.append(
            el(
                "div",
                "empty-note",
                "A red 🚫 badge on an icon marks an item with AllowAMaCMigration = false."
            )
        );
    }
    if (graph.nodes.some((n) => n.backendUnhealthy)) {
        panelContent.append(
            el(
                "div",
                "empty-note",
                "A red ❗ node marks a backend whose health probe result is not Healthy."
            )
        );
    }
}

function connectionSection(title, entries) {
    if (!entries.length) return;
    panelContent.append(el("h3", null, `${title} (${entries.length})`));
    for (const { edge, other } of entries) {
        const link = el("button", "node-link");
        link.type = "button";
        link.title = other.rawId;
        link.append(swatch(other.type, other.external));
        link.append(el("span", null, String(other.label || other.id)));
        const keys = edge.labels.join(", ");
        if (keys) link.append(el("span", "edge-keys", keys));
        link.addEventListener("click", () => {
            selectNode(other.id);
            centerOn(other);
        });
        panelContent.append(link);
    }
}

/* A MigrationItem's discovery errors live inline at
   SourceResource.properties.errors: the SourceResource shares the item's
   id, so the graph builder keeps it as detail payload rather than a node.
   Keys are matched case-insensitively, and the real (original-case) key
   path is returned so the tree can be navigated to exactly. */
function findKeyEntry(obj, lowerKey) {
    if (!obj || typeof obj !== "object") return null;
    for (const [k, v] of Object.entries(obj)) {
        if (k.toLowerCase() === lowerKey) return { key: k, value: v };
    }
    return null;
}

function findItemErrors(node) {
    const src = findKeyEntry(node.details, "sourceresource");
    const props = src && findKeyEntry(src.value, "properties");
    const errs = props && findKeyEntry(props.value, "errors");
    if (!errs || !Array.isArray(errs.value)) return null;
    return {
        errors: errs.value,
        path: [src.key, props.key, errs.key].join("/"),
    };
}

function brokenChainIcon() {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "15");
    svg.setAttribute("height", "15");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    // "unlink" glyph: two link halves pulled apart with break marks.
    const paths = [
        "M18.84 12.25l1.72-1.71a5 5 0 0 0-7.07-7.07l-1.72 1.71",
        "M5.17 11.75l-1.71 1.71a5 5 0 0 0 7.07 7.07l1.71-1.71",
    ];
    for (const d of paths) {
        const p = document.createElementNS(NS, "path");
        p.setAttribute("d", d);
        svg.append(p);
    }
    const lines = [[8, 2, 8, 5], [2, 8, 5, 8], [16, 19, 16, 22], [19, 16, 22, 16]];
    for (const [x1, y1, x2, y2] of lines) {
        const ln = document.createElementNS(NS, "line");
        ln.setAttribute("x1", x1);
        ln.setAttribute("y1", y1);
        ln.setAttribute("x2", x2);
        ln.setAttribute("y2", y2);
        svg.append(ln);
    }
    return svg;
}

function revealTreePath(pathStr) {
    const selector = `[data-path="${pathStr.replace(/["\\]/g, "\\$&")}"]`;
    const target = panelContent.querySelector(selector);
    if (!target) return;
    // open every collapsed ancestor <details> so the target is visible
    let cur = target;
    while (cur && cur !== panelContent) {
        if (cur.tagName === "DETAILS") cur.open = true;
        cur = cur.parentElement;
    }
    if (target.tagName === "DETAILS") target.open = true;
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.classList.remove("tree-flash");
    void target.offsetWidth; // reflow so the flash animation restarts
    target.classList.add("tree-flash");
}

function renderDetails(node) {
    const actions = el("div", "panel-actions");
    const back = el("button", "btn", "← Overview");
    back.type = "button";
    back.addEventListener("click", () => selectNode(null));
    const center = el("button", "btn", "Center");
    center.type = "button";
    center.addEventListener("click", () => centerOn(node));
    actions.append(back, center);
    panelContent.append(actions);

    const typeLine = el("div", "type-line");
    typeLine.append(swatch(node.type, node.external));
    typeLine.append(
        el(
            "span",
            null,
            node.type + (node.external ? " · external reference" : "")
        )
    );
    panelContent.append(typeLine);
    panelContent.append(el("h2", null, String(node.label || node.id)));
    // the export root (applicationGatewayName) shows the loaded file's modify date
    if (detailValue(node, "applicationgatewayname") !== undefined && graph.modified) {
        const d = new Date(graph.modified);
        const text = isNaN(d.getTime()) ? String(graph.modified) : d.toLocaleString();
        panelContent.append(el("div", "modify-date", "Modify date: " + text));
    }
    panelContent.append(el("div", "node-id", node.rawId));

    const allow = detailValue(node, "allowamacmigration");
    const opUri = detailValue(node, "operationuri");
    const errorInfo = findItemErrors(node);
    const hasErrors = errorInfo && errorInfo.errors.length >= 1;
    if (allow !== undefined || opUri !== undefined || hasErrors) {
        panelContent.append(el("h3", null, "Migration"));
        if (node.migrationBlocked) {
            panelContent.append(
                el(
                    "div",
                    "badge-blocked",
                    "🚫 Migration not allowed — AllowAMaCMigration: false"
                )
            );
        }
        if (hasErrors) {
            const codes = [
                ...new Set(
                    errorInfo.errors
                        .map((e) => (e && typeof e === "object" ? e.code : null))
                        .filter(Boolean)
                ),
            ];
            const count = errorInfo.errors.length;
            const label =
                (codes.length ? codes.join(", ") : "Discovery error") +
                (count > 1 ? ` · ${count} errors` : "");
            const btn = el("button", "badge-error");
            btn.type = "button";
            btn.title =
                "Show the error details below (Properties → " +
                errorInfo.path.replace(/\//g, " → ") +
                ")";
            btn.append(brokenChainIcon(), el("span", null, label));
            btn.addEventListener("click", () => revealTreePath(errorInfo.path));
            panelContent.append(btn);
        }
        if (allow !== undefined || opUri !== undefined) {
            const rows = el("div", "tree");
            const migRow = (key, value) => {
                const span = el("span", "val");
                if (
                    value === undefined ||
                    value === null ||
                    String(value).trim() === ""
                ) {
                    span.classList.add("null");
                    span.textContent = "(not set)";
                } else {
                    span.textContent = String(value);
                    if (key === "AllowAMaCMigration" && node.migrationBlocked) {
                        span.classList.add("blocked");
                    }
                }
                return treeRow(key, span);
            };
            if (allow !== undefined) rows.append(migRow("AllowAMaCMigration", allow));
            if (opUri !== undefined) rows.append(migRow("OperationUri", opUri));
            panelContent.append(rows);
        }
    }

    const health = node.replicationHealth;
    if (health !== undefined) {
        panelContent.append(el("h3", null, "Replication"));
        if (node.replicationUnhealthy) {
            panelContent.append(
                el(
                    "div",
                    "badge-blocked",
                    `⚠ Replication unhealthy — replicationHealth: ${health}`
                )
            );
        }
        const rows = el("div", "tree");
        const span = el("span", "val");
        if (String(health).trim() === "") {
            span.classList.add("null");
            span.textContent = "(not set)";
        } else {
            span.textContent = String(health);
            if (node.replicationUnhealthy) span.classList.add("blocked");
        }
        rows.append(treeRow("replicationHealth", span));
        panelContent.append(rows);
    }

    // Backend health (backendhealth API result on networkInterface items)
    if (node.backendHealth !== undefined) {
        panelContent.append(el("h3", null, "Backend health"));
        if (node.backendUnhealthy) {
            panelContent.append(
                el(
                    "div",
                    "badge-blocked",
                    `❗ Backend unhealthy — health: ${node.backendHealth}`
                )
            );
        }
        const rows = el("div", "tree");
        const span = el("span", "val", String(node.backendHealth));
        if (node.backendUnhealthy) span.classList.add("blocked");
        rows.append(treeRow("health", span));
        const log = detailValue(node, "healthprobelog");
        if (typeof log === "string" && log.trim() !== "") {
            rows.append(treeRow("healthProbeLog", el("span", "val", log)));
        }
        panelContent.append(rows);
    }

    const groups = {
        contains: [],
        containedIn: [],
        refsOut: [],
        refsIn: [],
    };
    for (const { edge, otherId } of adjacency.get(node.id) || []) {
        const other = nodesById.get(otherId);
        const outgoing = edge.source === node.id;
        if (edge.kind === "contains") {
            groups[outgoing ? "contains" : "containedIn"].push({ edge, other });
        } else {
            groups[outgoing ? "refsOut" : "refsIn"].push({ edge, other });
        }
    }
    connectionSection("Contained in", groups.containedIn);
    connectionSection("Contains", groups.contains);
    connectionSection("References", groups.refsOut);
    connectionSection("Referenced by", groups.refsIn);

    panelContent.append(el("h3", null, "Properties"));
    if (node.details && Object.keys(node.details).length) {
        const tree = el("div", "tree");
        for (const [k, v] of Object.entries(node.details)) {
            tree.append(buildTree(k, v, 0));
        }
        panelContent.append(tree);
    } else {
        panelContent.append(
            el(
                "div",
                "empty-note",
                "This resource is referenced by id in the file but not " +
                    "described in it, so it has no properties here."
            )
        );
    }
}

function renderPanel() {
    panelContent.replaceChildren();
    const node = selectedId ? nodesById.get(selectedId) : null;
    if (node) renderDetails(node);
    else renderOverview();
}

/* ------------------------------- search ----------------------------- */

function updateSearch() {
    searchMatches = new Set();
    const q = searchInput.value.trim().toLowerCase();
    if (graph && q) {
        for (const n of graph.nodes) {
            if (
                String(n.label || "").toLowerCase().includes(q) ||
                n.type.toLowerCase().includes(q) ||
                n.rawId.toLowerCase().includes(q)
            ) {
                searchMatches.add(n.id);
            }
        }
    }
    searchCount.textContent = q
        ? `${searchMatches.size} match${searchMatches.size === 1 ? "" : "es"}`
        : "";
}

searchInput.addEventListener("input", updateSearch);
searchInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && graph) {
        for (const n of graph.nodes) {
            if (searchMatches.has(n.id)) {
                selectNode(n.id);
                centerOn(n);
                break;
            }
        }
    }
});

/* ---------------------------- data loading -------------------------- */

let toastTimer = null;
function showToast(message) {
    toastEl.textContent = message;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        toastEl.hidden = true;
    }, 6000);
}

function setGraph(g) {
    selectedId = null;
    hoveredId = null;
    prepareGraph(g);
    initLayout();
    physicsOn = true;
    physicsBtn.textContent = "Pause physics";
    autoFit = true;
    updateSearch();
    renderPanel();
    statsEl.textContent =
        `${g.nodes.length} nodes · ${g.edges.length} relations · ${g.source}`;
    fitView();
}

async function fetchGraph(url, options, modifiedOverride) {
    let res;
    try {
        res = await fetch(url, options);
    } catch (err) {
        showToast("Request failed: " + err.message);
        return;
    }
    let body = null;
    try {
        body = await res.json();
    } catch (err) {
        /* fall through to the status check */
    }
    if (!res.ok || !body || !Array.isArray(body.nodes)) {
        showToast(
            (body && body.error) || `Request failed (HTTP ${res.status})`
        );
        return;
    }
    // uploads carry no server-side mtime; use the browser's File.lastModified
    if (modifiedOverride && !body.modified) body.modified = modifiedOverride;
    setGraph(body);
}

function uploadFile(file) {
    if (!file.name.toLowerCase().endsWith(".json")) {
        showToast("Only .json files are supported.");
        return;
    }
    const form = new FormData();
    form.append("file", file);
    const modified = file.lastModified
        ? new Date(file.lastModified).toISOString()
        : null;
    fetchGraph(window.APP_URLS.upload, { method: "POST", body: form }, modified);
}

fileInput.addEventListener("change", () => {
    if (fileInput.files && fileInput.files[0]) {
        uploadFile(fileInput.files[0]);
        fileInput.value = "";
    }
});

function sampleUrl(name) {
    return window.APP_URLS.sample.replace(
        "__NAME__",
        encodeURIComponent(name)
    );
}

document.getElementById("load-sample").addEventListener("click", () => {
    if (sampleSelect.value) fetchGraph(sampleUrl(sampleSelect.value));
});

async function loadSampleList() {
    try {
        const res = await fetch(window.APP_URLS.samples);
        const body = await res.json();
        const files = (body && body.files) || [];
        sampleSelect.replaceChildren();
        if (!files.length) {
            const opt = el("option", null, "(no .json files in data/)");
            opt.disabled = true;
            sampleSelect.append(opt);
            return;
        }
        for (const f of files) {
            const opt = el("option", null, f);
            opt.value = f;
            sampleSelect.append(opt);
        }
        fetchGraph(sampleUrl(files[0]));
    } catch (err) {
        showToast("Could not list bundled files: " + err.message);
    }
}

/* ----------------------------- toolbar ------------------------------ */

document.getElementById("fit").addEventListener("click", () => fitView());

document.getElementById("relayout").addEventListener("click", () => {
    if (!graph) return;
    initLayout();
    physicsOn = true;
    physicsBtn.textContent = "Pause physics";
    autoFit = true;
    fitView();
});

physicsBtn.addEventListener("click", () => {
    physicsOn = !physicsOn;
    physicsBtn.textContent = physicsOn ? "Pause physics" : "Resume physics";
    if (physicsOn && alpha === 0) alpha = 0.3;
});

/* ---------------------------- panel resize --------------------------- */

const panelEl = document.getElementById("panel");
const panelResizer = document.getElementById("panel-resizer");

function clampPanelWidth(width) {
    return Math.min(Math.max(240, width), window.innerWidth * 0.7);
}

const savedPanelWidth = Number(localStorage.getItem("panelWidth"));
if (savedPanelWidth >= 240) {
    panelEl.style.width = clampPanelWidth(savedPanelWidth) + "px";
}

let resizingPanel = false;

panelResizer.addEventListener("mousedown", (ev) => {
    ev.preventDefault();
    resizingPanel = true;
    panelResizer.classList.add("dragging");
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
});

window.addEventListener("mousemove", (ev) => {
    if (!resizingPanel) return;
    const width = clampPanelWidth(window.innerWidth - ev.clientX - 3);
    panelEl.style.width = width + "px";
    resize(); // the canvas fills the remaining space
});

window.addEventListener("mouseup", () => {
    if (!resizingPanel) return;
    resizingPanel = false;
    panelResizer.classList.remove("dragging");
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
    localStorage.setItem("panelWidth", parseInt(panelEl.style.width, 10));
});

/* ------------------------------- loop ------------------------------- */

function frame() {
    if (graph && physicsOn && alpha > 0) {
        stepSim();
        tickCounter += 1;
        if (autoFit && tickCounter % 15 === 0) fitView();
    }
    render();
    requestAnimationFrame(frame);
}

window.addEventListener("resize", resize);
resize();
renderPanel();
loadIconShapes().then(renderPanel); // re-render swatches once icons exist
loadSampleList();
requestAnimationFrame(frame);
