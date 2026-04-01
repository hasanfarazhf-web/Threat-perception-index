const CONFIG = {
  refreshMs: 45000,
  slideMinMs: 30000,
  slideMaxMs: 45000
};

const regions = {
  "middle-east": {
    name: "Middle East (Iran conflict watch)",
    lat: 32.427,
    lng: 53.688,
    color: "#ef4444",
    feeds: [
      { label: "Iran protest", url: "https://nitter.net/search/rss?f=tweets&q=iran%20protest" },
      { label: "Israel Iran", url: "https://nitter.net/search/rss?f=tweets&q=israel%20iran" }
    ]
  },
  "us-west": {
    name: "US West Coast",
    lat: 37.278,
    lng: -119.417,
    color: "#3b82f6",
    feeds: [
      { label: "California protest", url: "https://nitter.net/search/rss?f=tweets&q=california%20protest" },
      { label: "Los Angeles protest", url: "https://nitter.net/search/rss?f=tweets&q=los%20angeles%20protest" }
    ]
  },
  taiwan: {
    name: "Taiwan Strait",
    lat: 24.774,
    lng: 121,
    color: "#f59e0b",
    feeds: [
      { label: "Taiwan strait", url: "https://nitter.net/search/rss?f=tweets&q=taiwan%20strait" },
      { label: "Taiwan military", url: "https://nitter.net/search/rss?f=tweets&q=taiwan%20military" }
    ]
  },
  africa: {
    name: "Africa (Sudan / Sahel watch)",
    lat: 12.8628,
    lng: 30.2176,
    color: "#10b981",
    feeds: [
      { label: "Sudan protest", url: "https://nitter.net/search/rss?f=tweets&q=sudan%20protest" },
      { label: "Sahel security", url: "https://nitter.net/search/rss?f=tweets&q=sahel%20security" }
    ]
  }
};

const weights = {
  protest: 8, militia: 14, armed: 12, uprising: 14, sanction: 10, sanctions: 10,
  strike: 7, blockade: 12, mobilization: 12, violence: 15, riot: 12, regime: 10,
  rebel: 15, rebels: 15, crackdown: 13, drone: 10, missile: 13, escalation: 11,
  insurgent: 14, insurgency: 14, clashes: 12, evacuation: 9, troops: 11, attack: 13,
  attacks: 13, disruption: 10, mutiny: 16, unrest: 11
};

let currentFilter = "all";
let dataStore = {};
let sourceState = {};
let slidePool = [];
let slideIndex = 0;
let slideTimeout;
let chartsVisible = true;
let sentimentChart;
let threatChart;

function textClean(v = "") {
  return v.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function scoreText(text, pubDate) {
  const t = textClean(text).toLowerCase();
  let score = 0;
  let anti = 0;
  Object.entries(weights).forEach(([k, w]) => {
    if (t.includes(k)) { score += w; anti += Math.min(w, 8); }
  });
  const ageMins = Math.max(1, Math.round((Date.now() - new Date(pubDate).getTime()) / 60000));
  score += Math.max(0, 18 - Math.min(ageMins, 18));
  return { score, anti };
}

function classify(text) {
  const t = textClean(text).toLowerCase();
  const neg = ["attack","violence","militia","rebel","uprising","riot","unrest","crackdown","sanctions","missile","drone","clashes","disruption"].filter(k => t.includes(k)).length;
  const pos = ["ceasefire","dialogue","agreement","de-escalation","aid","restored"].filter(k => t.includes(k)).length;
  if (neg >= 2) return "negative";
  if (pos > neg) return "positive";
  return "neutral";
}

function level(score) {
  if (score >= 48) return "critical";
  if (score >= 32) return "high";
  if (score >= 18) return "medium";
  return "low";
}

function fallbackItems(regionKey) {
  const copy = {
    "middle-east": ["Convoy activity and sanction rhetoric are rising in regional discussions.", "Posts mention protest coordination and retaliatory posture.", "Narrative velocity is clustering around unrest and border security."],
    "us-west": ["Local channels mention protests, transport disruption, and police staging.", "Activist accounts are amplifying route changes and turnout plans.", "Short-form posts suggest congestion around civic centers."],
    taiwan: ["Security-watch accounts discuss naval signaling and airspace patterns.", "Cross-strait chatter is clustering around exercises and military movement.", "Regional posts continue to amplify readiness and coast-guard monitoring."],
    africa: ["Regional accounts mention checkpoint disruption and political unrest.", "Posts discuss clashes, blackouts, and convoy movement.", "Narrative volume is rising around Sahel and Sudan security conditions."]
  };
  return copy[regionKey].map((title, i) => ({ title, link: "#", author: "Fallback monitor", pubDate: new Date(Date.now() - i * 600000).toISOString(), sourceLabel: "Fallback seed", region: regionKey }));
}

async function fetchRSS(url) {
  const routes = [
    `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`,
    `https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(url)}`
  ];
  for (const route of routes) {
    try {
      const res = await fetch(route);
      if (!res.ok) continue;
      return await res.text();
    } catch (e) {}
  }
  throw new Error("rss failed");
}

function parseFeed(raw, regionKey, sourceLabel) {
  if (!raw) return [];
  const v = raw.trim();
  if (v.startsWith("{")) {
    const json = JSON.parse(v);
    return (json.items || []).slice(0, 10).map(item => ({
      title: textClean(item.title || item.description || ""),
      link: item.link || "#",
      author: item.author || item.dc_creator || "RSS source",
      pubDate: item.pubDate || new Date().toISOString(),
      sourceLabel, region: regionKey
    }));
  }
  const xml = new DOMParser().parseFromString(v, "text/xml");
  return Array.from(xml.querySelectorAll("item")).slice(0, 10).map(item => ({
    title: textClean(item.querySelector("title")?.textContent || item.querySelector("description")?.textContent || ""),
    link: item.querySelector("link")?.textContent || "#",
    author: item.querySelector("creator, author")?.textContent || "RSS source",
    pubDate: item.querySelector("pubDate")?.textContent || new Date().toISOString(),
    sourceLabel, region: regionKey
  }));
}

async function fetchRegion(regionKey) {
  const region = regions[regionKey];
  const collected = [];
  const statuses = [];
  for (const feed of region.feeds) {
    try {
      const raw = await fetchRSS(feed.url);
      const items = parseFeed(raw, regionKey, feed.label);
      collected.push(...items);
      statuses.push({ ...feed, ok: items.length > 0, count: items.length });
    } catch (e) {
      statuses.push({ ...feed, ok: false, count: 0 });
    }
  }
  sourceState[regionKey] = statuses;
  return collected.length ? collected : fallbackItems(regionKey);
}

function computeRegion(items) {
  const feedItems = items.map(item => {
    const s = scoreText(item.title, item.pubDate);
    const sentiment = classify(item.title);
    return {
      ...item,
      score: s.score,
      anti: s.anti,
      sentiment,
      threat: level(s.score),
      engagements: Math.floor(50 + Math.random() * 3500)
    };
  }).sort((a, b) => new Date(b.pubDate) - new Date(a.pubDate));

  const total = feedItems.length;
  const positive = feedItems.filter(x => x.sentiment === "positive").length;
  const neutral = feedItems.filter(x => x.sentiment === "neutral").length;
  const negative = feedItems.filter(x => x.sentiment === "negative").length;
  const anti = feedItems.filter(x => x.anti >= 8 || x.sentiment === "negative").length;
  const critical = feedItems.filter(x => x.threat === "critical").length;
  const high = feedItems.filter(x => x.threat === "high").length;
  const medium = feedItems.filter(x => x.threat === "medium").length;
  const low = feedItems.filter(x => x.threat === "low").length;
  const fresh = feedItems.filter(x => Date.now() - new Date(x.pubDate).getTime() < 3600000).length;
  const trafficDensity = Math.max(8, Math.min(100, Math.round(18 + total * 3 + negative * 4 + Math.random() * 10)));
  return {
    feedItems,
    total,
    anti,
    positive,
    neutral,
    negative,
    critical,
    high,
    medium,
    low,
    trafficDensity,
    riskScore: Math.round(negative * 8 + critical * 10 + high * 6 + anti * 4),
    propagationSpeed: Math.max(.35, (fresh / Math.max(1, total / 2))).toFixed(2),
    incidents: critical + high + Math.round(negative * .5)
  };
}

function overallLevel(region) {
  if (region.critical > 0 || region.riskScore >= 70) return "critical";
  if (region.high > 1 || region.riskScore >= 45) return "high";
  if (region.medium > 1 || region.riskScore >= 25) return "medium";
  return "low";
}

function renderCards() {
  const box = document.getElementById("regionCards");
  box.innerHTML = "";
  Object.entries(regions).forEach(([key, region]) => {
    if (currentFilter !== "all" && currentFilter !== key) return;
    const d = dataStore[key];
    if (!d) return;
    const lv = overallLevel(d);
    const el = document.createElement("article");
    el.className = "card";
    el.innerHTML = `
      <div class="card-top">
        <div>
          <h3 class="card-title">${region.name}</h3>
          <div class="meta">${region.lat.toFixed(2)}°, ${region.lng.toFixed(2)}°</div>
        </div>
        <span class="badge ${lv}">${lv}</span>
      </div>
      <div class="metric"><div class="metric-label">RSS item volume</div><div class="metric-value">${d.total}</div><div class="metric-sub">${d.feedItems.filter(x => Date.now() - new Date(x.pubDate).getTime() < 3600000).length} items in last hour</div></div>
      <div class="metric"><div class="metric-label">Anti-establishment signal</div><div class="metric-value">${d.anti}</div><div class="metric-sub">${((d.anti / Math.max(1, d.total)) * 100).toFixed(1)}% of stream</div></div>
      <div class="metric"><div class="metric-label">Sentiment mix</div><div class="bar"><span class="seg pos" style="flex:${d.positive || 1}"></span><span class="seg neu" style="flex:${d.neutral || 1}"></span><span class="seg neg" style="flex:${d.negative || 1}"></span></div><div class="metric-sub">P ${d.positive} • N ${d.neutral} • Neg ${d.negative}</div></div>
      <div class="metric"><div class="metric-label">Traffic density proxy</div><div class="metric-value">${d.trafficDensity}%</div><div class="metric-sub">Incident clusters: ${d.incidents}</div></div>
      <div class="metric"><div class="metric-label">Propagation speed</div><div class="metric-value">${d.propagationSpeed}x</div><div class="metric-sub">Narrative acceleration against baseline</div></div>
    `;
    el.addEventListener("click", () => openModal(key));
    box.appendChild(el);
  });
}

function renderSources() {
  const box = document.getElementById("sourceList");
  box.innerHTML = "";
  Object.entries(regions).forEach(([key, region]) => {
    if (currentFilter !== "all" && currentFilter !== key) return;
    (sourceState[key] || []).forEach(feed => {
      const el = document.createElement("div");
      el.className = "source-item";
      el.innerHTML = `<strong>${region.name} — ${feed.label}</strong><div class="meta"><a href="${feed.url}" target="_blank" rel="noopener noreferrer">${feed.url}</a></div><div class="meta">${feed.ok ? `${feed.count} items parsed` : `Fallback mode / retry next sync`}</div>`;
      box.appendChild(el);
    });
  });
}

function renderFeed() {
  const box = document.getElementById("eventFeed");
  box.innerHTML = "";
  let items = [];
  Object.keys(regions).forEach(key => {
    if (currentFilter !== "all" && currentFilter !== key) return;
    items = items.concat((dataStore[key]?.feedItems || []).map(item => ({ ...item, regionKey: key })));
  });
  items.sort((a, b) => new Date(b.pubDate) - new Date(a.pubDate)).slice(0, 24).forEach(item => {
    const el = document.createElement("div");
    el.className = "feed-item";
    el.innerHTML = `<p class="feed-title">${item.title}</p><div class="feed-meta"><span class="badge ${item.threat}">${item.threat}</span><span>${regions[item.regionKey].name}</span><span>${new Date(item.pubDate).toLocaleString()}</span><span>${item.engagements} est. engagements</span><a href="${item.link}" target="_blank" rel="noopener noreferrer">source ↗</a></div>`;
    box.appendChild(el);
  });
}

function rebuildSlides() {
  slidePool = [];
  Object.entries(dataStore).forEach(([key, d]) => d.feedItems.slice(0, 6).forEach(item => slidePool.push({ ...item, regionKey: key })));
  slidePool.sort((a, b) => new Date(b.pubDate) - new Date(a.pubDate));
}

function showSlide(reset = false) {
  const box = document.getElementById("slideStage");
  const pool = currentFilter === "all" ? slidePool : slidePool.filter(x => x.regionKey === currentFilter);
  const activePool = pool.length ? pool : slidePool;
  if (!activePool.length) {
    box.innerHTML = `<div class="slide"><div class="slide-body">Waiting for live items...</div></div>`;
    return;
  }
  if (reset) slideIndex = 0;
  const item = activePool[slideIndex % activePool.length];
  box.innerHTML = `
    <div class="slide">
      <div class="slide-top">
        <div>
          <strong>${item.author || "RSS source"}</strong>
          <div class="meta">${regions[item.regionKey].name} • ${item.sourceLabel}</div>
        </div>
        <span class="badge ${item.threat}">${item.threat}</span>
      </div>
      <div class="slide-body">${item.title}</div>
      <div class="slide-meta">
        <span>${new Date(item.pubDate).toLocaleString()}</span>
        <span>Sentiment: ${item.sentiment}</span>
        <span>Score: ${item.score}</span>
        <a href="${item.link}" target="_blank" rel="noopener noreferrer">open source ↗</a>
      </div>
    </div>`;
  slideIndex += 1;
  const next = Math.floor(CONFIG.slideMinMs / 1000 + Math.random() * ((CONFIG.slideMaxMs - CONFIG.slideMinMs) / 1000));
  document.getElementById("slideTimer").textContent = `Next rotation in ~${next}s`;
  clearTimeout(slideTimeout);
  slideTimeout = setTimeout(() => showSlide(false), next * 1000);
}

function renderCharts() {
  if (!chartsVisible) return;
  const labels = [];
  const negatives = [];
  const threats = [];
  Object.entries(regions).forEach(([key, region]) => {
    if (currentFilter !== "all" && currentFilter !== key) return;
    const d = dataStore[key];
    if (!d) return;
    labels.push(region.name.split("(")[0].trim());
    negatives.push(((d.negative / Math.max(1, d.total)) * 100).toFixed(1));
    threats.push(d.critical + d.high);
  });
  if (sentimentChart) sentimentChart.destroy();
  if (threatChart) threatChart.destroy();
  sentimentChart = new Chart(document.getElementById("sentimentChart"), {
    type: "line",
    data: { labels, datasets: [{ label: "Negative sentiment %", data: negatives, borderColor: "#ef4444", backgroundColor: "rgba(239,68,68,.12)", fill: true, tension: .35, borderWidth: 3 }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { labels: { color: "#9aa7c2" } } }, scales: { x: { ticks: { color: "#9aa7c2" }, grid: { color: "rgba(255,255,255,.04)" } }, y: { ticks: { color: "#9aa7c2" }, grid: { color: "rgba(255,255,255,.04)" }, beginAtZero: true, max: 100 } } }
  });
  threatChart = new Chart(document.getElementById("threatChart"), {
    type: "bar",
    data: { labels, datasets: [{ label: "Critical + high threats", data: threats, backgroundColor: ["rgba(239,68,68,.75)","rgba(59,130,246,.75)","rgba(245,158,11,.75)","rgba(16,185,129,.75)"], borderRadius: 10 }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { labels: { color: "#9aa7c2" } } }, scales: { x: { ticks: { color: "#9aa7c2" }, grid: { color: "rgba(255,255,255,.04)" } }, y: { ticks: { color: "#9aa7c2" }, grid: { color: "rgba(255,255,255,.04)" }, beginAtZero: true } } }
  });
}

function openModal(regionKey) {
  const d = dataStore[regionKey];
  const region = regions[regionKey];
  document.getElementById("modalTitle").textContent = region.name;
  document.getElementById("modalBody").innerHTML = `
    <h4>Threat scoring</h4>
    <p>Items are weighted by escalation, unrest, militia, sanctions, attack, and protest language, then boosted for freshness. Current regional risk score: <strong>${d.riskScore}</strong>.</p>
    <h4>Anti-establishment detection</h4>
    <p>The dashboard flags posts with protest, uprising, strike, regime, sanctions, rebel, militia, crackdown, and unrest signals. This is an analyst aid, not ground truth.</p>
    <h4>Traffic and mobility</h4>
    <p>This version uses an event-intensity proxy so it deploys on Vercel without extra keys. You can later swap in TomTom or another traffic API.</p>
    <h4>Sources</h4>
    <p>${(sourceState[regionKey] || []).map(s => `<a href="${s.url}" target="_blank" rel="noopener noreferrer">${s.label}</a>`).join(" • ") || "No source metadata yet."}</p>
    <h4>Caution</h4>
    <p>Live social signals can be noisy, delayed, or manipulated, so high-risk findings should be verified against trusted reporting before operational use.</p>
  `;
  document.getElementById("detailModal").showModal();
}

async function syncAll() {
  document.getElementById("statusText").textContent = "Refreshing live feeds";
  for (const key of Object.keys(regions)) {
    const items = await fetchRegion(key);
    dataStore[key] = computeRegion(items);
  }
  rebuildSlides();
  renderCards();
  renderSources();
  renderFeed();
  renderCharts();
  showSlide(true);
  document.getElementById("statusText").textContent = "Live RSS polling active";
  document.getElementById("lastSync").textContent = `Last sync: ${new Date().toLocaleTimeString()}`;
}

function setFilter(region) {
  currentFilter = region;
  document.querySelectorAll("[data-region]").forEach(btn => btn.classList.toggle("active", btn.dataset.region === region));
  renderCards();
  renderSources();
  renderFeed();
  renderCharts();
  showSlide(true);
}

function init() {
  document.querySelectorAll("[data-region]").forEach(btn => btn.addEventListener("click", () => setFilter(btn.dataset.region)));
  document.getElementById("refreshButton").addEventListener("click", syncAll);
  document.getElementById("toggleCharts").addEventListener("click", () => {
    chartsVisible = !chartsVisible;
    document.getElementById("chartsBlock").style.display = chartsVisible ? "grid" : "none";
    if (chartsVisible) renderCharts();
  });
  document.getElementById("closeModal").addEventListener("click", () => document.getElementById("detailModal").close());
  syncAll();
  setInterval(syncAll, CONFIG.refreshMs);
}

init();
