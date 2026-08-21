const scenes = [
  {
    id: "valley", numeral: "I", title: "Source Valley", tag: "Overview",
    eyebrow: "Documentation that stays true to code",
    note: "Every change begins upstream. DriftGuard follows the current before code and documentation quietly part ways.",
    detail: "DriftGuard is a docs-to-agent sync engine. It watches the distance between the API your code exposes and the documentation people and agents rely on, then surfaces that drift where a team can act on it.",
    image: "./scenes/source-valley.webp", alt: "Hand-drawn mountain valley with a rushing river and a large riverside tree", portal: { x: 72, y: 38 }
  },
  {
    id: "canopy", numeral: "II", title: "Repository Canopy", tag: "Ingestion", eyebrow: "Every branch is observed",
    note: "Pushes and pull requests move through living branches—verified, scanned, and committed to memory.",
    detail: "The Express ingestion service verifies GitHub webhooks, maps installations and repositories, finds the OpenAPI specification, scans documentation, stores changed snapshots, and queues a drift check for the relevant commit.",
    image: "./scenes/repository-canopy.webp", alt: "Hand-drawn forest canopy with a small watcher bird perched on a branch", portal: { x: 66, y: 42 },
    code: "GitHub push / PR → verify webhook → scan\nOpenAPI + docs → snapshots → drift-check queue"
  },
  {
    id: "watcher", numeral: "III", title: "Watcher Bird", tag: "Detection", eyebrow: "Two checks, cheapest first",
    note: "The watcher notices when a documented branch no longer describes the living tree.",
    detail: "A free structural pass finds endpoints that are not documented, using method-aware and boundary-aware matching. For documented endpoints that changed, a semantic pass compares the exact specification fragment with the page using Claude or local Ollama.",
    image: "./scenes/watcher-bird.webp", alt: "Detailed hand-drawn naturalist study of a bird whose eye reflects snowy mountains", portal: { x: 60, y: 27 },
    code: "structural check → undocumented endpoint\nsemantic check   → stale or contradictory docs\nopen events      → deduplicated on every scan"
  },
  {
    id: "range", numeral: "IV", title: "Snapshot Range", tag: "Storage", eyebrow: "History held in layers",
    note: "Structured records and raw source snapshots preserve different layers of the same truth.",
    detail: "PostgreSQL holds users, repositories, endpoints, documentation pages, drift events, and API keys. MongoDB holds large versioned documentation and OpenAPI snapshots by commit. Redis carries work to the BullMQ detector.",
    image: "./scenes/snapshot-range.webp", alt: "Hand-drawn snowy mountain range and layered glacier feeding a narrow waterfall", portal: { x: 58, y: 69 },
    code: "PostgreSQL → relational state + ownership\nMongoDB    → raw docs + OpenAPI snapshots\nRedis      → BullMQ work queue"
  },
  {
    id: "river", numeral: "V", title: "Current River", tag: "Delivery", eyebrow: "Current knowledge, at the moment of use",
    note: "Verified knowledge travels downstream to APIs, agents, and the pull request where change began.",
    detail: "The REST API supports dashboards and automation. The authenticated MCP server gives agents three repository-scoped tools: retrieve current documentation, search it semantically, and report a problem discovered against reality.",
    image: "./scenes/current-river.webp", alt: "Hand-drawn forest river with an open field journal resting on a mossy rock", portal: { x: 73, y: 67 },
    code: "get_current_docs(owner, repo, path?)\nsearch_docs(owner, repo, query)\nreport_doc_issue(owner, repo, path, issue)"
  },
  {
    id: "field-atlas", numeral: "VI", title: "Field Atlas", tag: "Documentation", eyebrow: "The full system, ready for close reading",
    note: "The journey ends where practical work begins: searchable, linkable, copyable documentation.",
    detail: "The atlas gathers setup, architecture, ingestion, drift detection, MCP, REST authentication, verification evidence, and the project roadmap without making readers replay the visual journey.",
    image: "./scenes/field-atlas.webp", alt: "Open hand-drawn field journal containing sketches of the valley, tree, bird, glacier, and river",
    code: "npm run seed:demo\nnpm run smoke:db\nnpm run smoke:mcp\nnpm run smoke:api\nnpm test"
  }
];

const atlasEntries = [
  ["Getting started", "Local setup, Docker, migrations, and a complete demo tenant.", "valley"],
  ["System architecture", "Ingestion, stores, worker, REST API, MCP, and GitHub feedback.", "range"],
  ["GitHub ingestion", "Webhook verification, OpenAPI parsing, doc scanning, and snapshot writes.", "canopy"],
  ["Drift detection", "Structural matching, semantic review, deduplication, and resolution.", "watcher"],
  ["MCP for agents", "Current docs, semantic search, issue reporting, and authentication.", "river"],
  ["REST API & auth", "API keys, ownership scoping, endpoints, and security boundaries.", "river"],
  ["Verification", "Unit tests, database smoke checks, MCP checks, and API smoke checks.", "field-atlas"],
  ["Project status", "Shipped phases, deliberate gaps, review findings, and next steps.", "field-atlas"]
];

const legacyAliases = { keeper: "valley", orchard: "canopy", clearing: "watcher", archive: "range", workshop: "river", grove: "field-atlas" };
const journey = document.querySelector("#zoom-journey");
const sceneLayersRoot = document.querySelector("#scene-layers");
const staticRoot = document.querySelector("#static-journey");
const navRoot = document.querySelector("#journey-nav");
const captionWrap = document.querySelector("#caption-wrap");
const counter = document.querySelector("#scene-counter");
const atlasGrid = document.querySelector("#atlas-grid");
const searchInput = document.querySelector("#atlas-search");
const emptyResults = document.querySelector("#empty-results");
const readerBackdrop = document.querySelector("#reader-backdrop");
const readerClose = document.querySelector("#reader-close");
const copyButton = document.querySelector("#copy-code");
const motionQuery = matchMedia("(prefers-reduced-motion: reduce)");
const compactQuery = matchMedia("(max-width: 720px)");
const transitionCount = scenes.length - 1;
let currentCaption = -1;
let currentReader = null;
let frame = 0;
let previousFocus = null;

const clamp = (value, min = 0, max = 1) => Math.min(max, Math.max(min, value));
const ease = (value) => { const t = clamp(value); return t * t * (3 - 2 * t); };
const sceneById = (id) => scenes.find((scene) => scene.id === id);

function captionMarkup(scene) {
  return `<section class="scene-caption" aria-labelledby="title-${scene.id}">
    <p class="scene-kicker">${scene.numeral} · ${scene.tag}</p>
    <p class="scene-eyebrow">${scene.eyebrow}</p>
    <h1 id="title-${scene.id}">${scene.title}</h1>
    <p class="scene-note">${scene.note}</p>
    <button class="read-chapter" data-reader="${scene.id}">Read this chapter <span>→</span></button>
  </section>`;
}

const sceneLayers = scenes.map((scene, index) => {
  const figure = document.createElement("figure");
  figure.className = "scene-layer";
  figure.innerHTML = `<img src="${scene.image}" alt="${scene.alt}" ${index > 1 ? 'loading="lazy"' : ''} decoding="async" />`;
  figure.querySelector("img").addEventListener("error", () => { figure.innerHTML = `<div class="image-fallback">Illustration unavailable · ${scene.title}</div>`; });
  sceneLayersRoot.append(figure);
  return figure;
});

scenes.forEach((scene) => {
  const section = document.createElement("section");
  section.className = "static-scene";
  section.id = `static-${scene.id}`;
  section.innerHTML = `<img src="${scene.image}" alt="${scene.alt}" loading="lazy" decoding="async" />${captionMarkup(scene)}`;
  staticRoot.append(section);
});

const navButtons = scenes.map((scene, index) => {
  const button = document.createElement("button");
  button.setAttribute("aria-label", `Go to ${scene.title}`);
  button.innerHTML = `<span>${scene.numeral}</span><i></i>`;
  button.addEventListener("click", () => goToScene(index));
  navRoot.append(button);
  return button;
});

function renderCaption(index, syncUrl = true) {
  if (index === currentCaption) return;
  currentCaption = index;
  captionWrap.innerHTML = captionMarkup(scenes[index]);
  counter.textContent = `${String(index + 1).padStart(2, "0")} / 06`;
  navButtons.forEach((button, buttonIndex) => button.classList.toggle("active", buttonIndex === index));
  if (syncUrl) {
    const url = new URL(location.href);
    url.searchParams.set("chapter", scenes[index].id);
    history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }
}

function updateJourney() {
  frame = 0;
  if (motionQuery.matches) return;
  const travel = Math.max(journey.offsetHeight - innerHeight, 1);
  const progress = clamp((scrollY - journey.offsetTop) / travel);
  const raw = progress * transitionCount;
  const segment = Math.min(Math.floor(raw), transitionCount - 1);
  const local = raw - segment;
  const lastScene = progress > .995;
  const captionIndex = lastScene ? scenes.length - 1 : Math.min(segment + (local > .62 ? 1 : 0), scenes.length - 1);
  const portal = scenes[segment].portal || { x: 50, y: 50 };
  const t = ease(local);

  sceneLayers.forEach((layer, index) => {
    if (index !== segment && index !== segment + 1) {
      layer.style.opacity = "0";
      layer.style.visibility = "hidden";
      return;
    }
    layer.style.visibility = "visible";
    layer.style.transformOrigin = `${portal.x}% ${portal.y}%`;
    if (index === segment) {
      const scale = 1 + t * (compactQuery.matches ? 2.9 : 4.5);
      layer.style.opacity = String(1 - ease((local - .58) / .26));
      layer.style.transform = `scale(${scale})`;
      layer.style.clipPath = "none";
      layer.style.zIndex = "1";
    } else {
      const reveal = ease((local - .4) / .6);
      layer.style.opacity = String(reveal);
      layer.style.clipPath = `circle(${reveal * 88}% at ${portal.x}% ${portal.y}%)`;
      layer.style.transform = `scale(${.84 + reveal * .16})`;
      layer.style.zIndex = "2";
    }
  });

  const captionFade = lastScene ? 1 : local < .34 ? 1 - ease(local / .34) : local > .62 ? ease((local - .62) / .28) : 0;
  captionWrap.style.opacity = String(captionFade);
  renderCaption(captionIndex);
}

function requestUpdate() {
  if (!frame) frame = requestAnimationFrame(updateJourney);
}

function goToScene(index, smooth = true, pushHistory = true) {
  const scene = scenes[index];
  if (!scene) return;
  if (pushHistory) {
    const url = new URL(location.href);
    url.searchParams.set("chapter", scene.id);
    history.pushState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }
  if (motionQuery.matches) {
    document.querySelector(`#static-${scene.id}`)?.scrollIntoView({ behavior: smooth ? "smooth" : "auto" });
    return;
  }
  const travel = journey.offsetHeight - innerHeight;
  const destination = journey.offsetTop + travel * (index / transitionCount);
  scrollTo({ top: destination, behavior: smooth ? "smooth" : "auto" });
}

function restoreChapter() {
  const value = new URLSearchParams(location.search).get("chapter");
  const requested = value ? (legacyAliases[value] || value) : null;
  const index = scenes.findIndex((scene) => scene.id === requested);
  if (index >= 0) goToScene(index, false, false);
}

function openReader(scene) {
  if (!scene) return;
  currentReader = scene;
  previousFocus = document.activeElement;
  document.querySelector("#reader-kicker").textContent = `${scene.numeral} · ${scene.tag}`;
  document.querySelector("#reader-title").textContent = scene.title;
  document.querySelector("#reader-detail").textContent = scene.detail;
  const codeBlock = document.querySelector("#code-block");
  codeBlock.classList.toggle("hidden", !scene.code);
  document.querySelector("#reader-code").textContent = scene.code || "";
  copyButton.textContent = "Copy";
  readerBackdrop.classList.remove("hidden");
  readerBackdrop.setAttribute("aria-hidden", "false");
  document.body.classList.add("reader-open");
  readerClose.focus();
}

function closeReader() {
  currentReader = null;
  readerBackdrop.classList.add("hidden");
  readerBackdrop.setAttribute("aria-hidden", "true");
  document.body.classList.remove("reader-open");
  previousFocus?.focus();
}

function renderAtlas(query = "") {
  const normalized = query.trim().toLowerCase();
  const matches = atlasEntries.filter(([title, summary]) => `${title} ${summary}`.toLowerCase().includes(normalized));
  atlasGrid.innerHTML = "";
  matches.forEach(([title, summary, sceneId], index) => {
    const button = document.createElement("button");
    button.className = "atlas-card";
    button.innerHTML = `<span class="atlas-number">${String(index + 1).padStart(2, "0")}</span><strong>${title}</strong><span>${summary}</span><i>Read chapter ↗</i>`;
    button.addEventListener("click", () => openReader(sceneById(sceneId)));
    atlasGrid.append(button);
  });
  emptyResults.classList.toggle("hidden", matches.length > 0);
}

document.addEventListener("click", (event) => {
  const trigger = event.target.closest("[data-reader]");
  if (trigger) openReader(sceneById(trigger.dataset.reader));
});

document.querySelector("#brand-button").addEventListener("click", () => goToScene(0));
document.querySelector("#atlas-button").addEventListener("click", () => document.querySelector("#docs-atlas").scrollIntoView({ behavior: motionQuery.matches ? "auto" : "smooth" }));
document.querySelector("#backdrop-close").addEventListener("click", closeReader);
readerClose.addEventListener("click", closeReader);
document.querySelector("#reader-return").addEventListener("click", closeReader);
searchInput.addEventListener("input", () => renderAtlas(searchInput.value));
copyButton.addEventListener("click", async () => {
  if (!currentReader?.code) return;
  try {
    await navigator.clipboard.writeText(currentReader.code);
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = currentReader.code;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.append(textarea);
    textarea.select();
    document.execCommand("copy");
    textarea.remove();
  }
  copyButton.textContent = "Copied";
  setTimeout(() => { copyButton.textContent = "Copy"; }, 1500);
});

addEventListener("scroll", requestUpdate, { passive: true });
addEventListener("resize", requestUpdate);
addEventListener("popstate", restoreChapter);
addEventListener("keydown", (event) => {
  if (event.key === "Escape" && currentReader) closeReader();
  if (currentReader || /INPUT|TEXTAREA/.test(event.target.tagName)) return;
  if (event.key === "ArrowDown" || event.key === "PageDown") {
    event.preventDefault();
    goToScene(Math.min(currentCaption + 1, scenes.length - 1));
  }
  if (event.key === "ArrowUp" || event.key === "PageUp") {
    event.preventDefault();
    goToScene(Math.max(currentCaption - 1, 0));
  }
});

motionQuery.addEventListener("change", () => { restoreChapter(); requestUpdate(); });
compactQuery.addEventListener("change", requestUpdate);
const initialChapter = new URLSearchParams(location.search).get("chapter");
renderAtlas();
renderCaption(0, false);
updateJourney();
setTimeout(() => {
  if (!initialChapter) return;
  const requested = legacyAliases[initialChapter] || initialChapter;
  const index = scenes.findIndex((scene) => scene.id === requested);
  if (index >= 0) goToScene(index, false, false);
}, 80);
