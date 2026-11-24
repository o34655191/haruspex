// Watchtower Mission Control: aim a satellite and send the move to its relay.
// The relay is the source of truth: GET /control/state says where the box is
// and what AWS allows, GET /control/servers which servers it may watch, and
// POST /control/move (with the operator key) moves it. The page only previews
// until the relay confirms.
(() => {
  "use strict";

  const W = window.Watchtower;
  const live = window.HeimdallLive;
  const $ = id => document.getElementById(id);
  const KEY_STORE = "watchtower.operatorKey";
  const POLL_MS = 3000;
  const POLL_MOVING_MS = 1000;
  const LOG_LIMIT = 12;
  const QUIPS = [
    "The Outer Space Treaty has opinions.",
    "Request logged. Request ignored.",
    "Article IV says no. We read it twice.",
  ];
  const MOVE_STEPS = ["Sent to the relay", "Relay saved the new box", "Pictures from the new box"];
  const PRESETS = [["Capitol", 500, 500], ["NW", 250, 750], ["NE", 750, 750], ["SW", 250, 250], ["SE", 750, 250]];
  const SERVERS_RETRY_MS = 60000;
  const FLEET_POLL_MS = 10000;
  // A season map is three warzones a side, read north-up; the middle has no server.
  const SEASON_GRID = ["NW", "N", "NE", "W", "", "E", "SW", "S", "SE"];
  const POSITION_NAMES = {
    NW: "north-west", N: "north", NE: "north-east", W: "west", E: "east", SW: "south-west", S: "south", SE: "south-east",
  };
  const NO_LAYOUT = { key: "", footprints: {}, structures: [] };

  // ?sat= picks the satellite to aim; the roster switches by reloading with it.
  const chosen = W.byId(new URLSearchParams(location.search).get("sat"));
  const sat = chosen?.live ? chosen : W.SATELLITES.find(s => s.live);
  const relay = W.relayHttp(sat);
  let state = null;        // the relay's last /control/state
  let fleet = new Map();   // other live satellites' last /control/state; null = unreachable
  let fleetAt = 0;         // when to read the other satellites next
  let stateError = "";     // why the last poll failed
  let cooldownUntil = 0;   // local deadline from the relay's cooldownLeftMs
  let draft = null;        // { server, left, bottom, right, top } previewed, not sent
  let pending = null;      // { index, area } while a move is on its way
  let picker = null;
  let layout = NO_LAYOUT;  // season structures of layout.key (a server id, or "s7")
  let layoutWanted = "";   // the layout key that is loading
  let servers = new Map(); // server id -> { server, map, position, zoneX, zoneY, season, group } from the relay
  let serversNote = "";    // why there is no server list
  let serversRetryAt = 0;
  let quip = 0;
  let log = [];
  let pollTimer = null;

  // ---- small helpers -------------------------------------------------------
  const cfg = () => ({ width: state.width, height: state.height, blockSize: state.blockSize, warzone: state.warzone });
  const sameSpot = (a, b) => Boolean(a && b) && a.server === b.server && W.sameArea(a, b);
  const isSame = () => Boolean(state && draft) && sameSpot(draft, state.area);
  const otherServer = () => Boolean(state && draft) && draft.server !== state.area.server;
  const cooldownLeft = () => Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000));
  const locked = () => !state || Boolean(pending);
  const fmtCountdown = seconds => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  const where = area => `S${area.server} ${W.fmtCentre(area)}`;
  const shownState = () => (stateError ? "offline" : state ? state.state : "connecting");

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function addLog(text, tone = "") {
    log = [{ at: Date.now(), text, tone }, ...log].slice(0, LOG_LIMIT);
    renderLog();
  }

  // The key is kept for this tab only (sessionStorage): every page on the
  // site's origin could read a localStorage copy. Storage can also be
  // blocked (private windows); the key then lives only in the field.
  function storedKey() {
    try { return sessionStorage.getItem(KEY_STORE) || ""; } catch { return ""; }
  }
  function storeKey(key) {
    try {
      if (key) sessionStorage.setItem(KEY_STORE, key);
      else sessionStorage.removeItem(KEY_STORE);
    } catch (error) {
      console.warn("Watchtower: cannot remember the key on this device", error);
    }
  }

  // ---- relay ---------------------------------------------------------------
  // pollFleet reads the other satellites' state, for the roster only.
  async function pollFleet() {
    const others = W.SATELLITES.filter(s => s.live && s !== sat);
    const states = await Promise.all(others.map(async s => {
      try {
        return await W.fetchJson(`${W.relayHttp(s)}/control/state`);
      } catch (error) {
        console.warn(`Watchtower: ${s.name}'s relay state unavailable`, error);
        return null;
      }
    }));
    fleet = new Map(others.map((s, i) => [s.id, states[i]]));
    renderRoster();
  }

  async function poll() {
    clearTimeout(pollTimer);
    if (!servers.size && Date.now() >= serversRetryAt) loadServers();
    if (Date.now() >= fleetAt) {
      fleetAt = Date.now() + FLEET_POLL_MS;
      pollFleet();
    }
    try {
      applyState(await W.fetchJson(`${relay}/control/state`));
      stateError = "";
    } catch (error) {
      console.warn("Watchtower: relay state unavailable", error);
      stateError = "The relay is not answering.";
    }
    render();
    pollTimer = setTimeout(poll, pending || state?.state === "moving" ? POLL_MOVING_MS : POLL_MS);
  }

  // parseServers keeps the well-formed entries of the relay's server list. A
  // Season 6 server has a map and position on the big map; a Season 7 one is
  // on its own map and names the lw_season group of its 8 servers.
  function parseServers(body) {
    const list = Array.isArray(body?.servers) ? body.servers : [];
    return list.filter(s => Number.isInteger(s?.server) && s.server > 0 && Number.isInteger(s.zoneX) && Number.isInteger(s.zoneY))
      .map(s => ({
        server: s.server, zoneX: s.zoneX, zoneY: s.zoneY,
        map: Number.isInteger(s.map) && s.map > 0 ? s.map : 0,
        position: Object.hasOwn(POSITION_NAMES, s.position) ? s.position : "",
        season: s.season === 7 ? 7 : 0,
        group: s.season === 7 && Number.isInteger(s.group) && s.group > 0 ? s.group : 0,
      }));
  }

  // layoutKeyFor is the structure layout of a server in the list (every
  // Season 7 server shares "s7"); the satellite's own area decides when the
  // list has no entry for it.
  function layoutKeyFor(server) {
    const s = servers.get(server);
    if (s) return live.layoutKey({ server, season: s.season });
    return live.layoutKey(state?.area.server === server ? state.area : { server });
  }

  // loadServers asks the relay which servers a move may name. A relay that
  // predates server moves has no list; the page then keeps the server fixed
  // and asks again a minute later.
  async function loadServers() {
    serversRetryAt = Date.now() + SERVERS_RETRY_MS;
    try {
      const list = parseServers(await W.fetchJson(`${relay}/control/servers`));
      if (!list.length) throw new Error("empty server list");
      servers = new Map(list.map(s => [s.server, s]));
      serversNote = "";
    } catch (error) {
      console.warn("Watchtower: server list unavailable", error);
      serversNote = "This relay offers no server list yet, so the server stays as set on AWS.";
    }
    render();
  }

  function applyState(next) {
    const first = !state;
    state = next;
    cooldownUntil = Date.now() + (next.cooldownLeftMs || 0);
    if (first || !draft) draft = { ...next.area };
    if (first) addLog(next.movedAt ? `Watching ${where(next.area)} since ${W.clock(next.movedAt)}` : `Watching ${where(next.area)}`, "ok");
    // A move is done once the relay reports pictures from the box we sent.
    if (pending && pending.index >= 2 && next.state !== "moving" && sameSpot(next.area, pending.area)) {
      pending = null;
      draft = { ...next.area };
      const name = state.name || sat.name;
      addLog(next.state === "live" ? `${name} is live over ${where(next.area)}` : `${name} will watch ${where(next.area)} once it reconnects`, next.state === "live" ? "ok" : "");
    }
  }

  async function applyMove() {
    const key = $("opKey").value.trim();
    if (!key || !draft || locked()) return;
    const area = { ...draft };
    // An older relay refuses the server field; it can only stay put anyway.
    const body = servers.size ? { left: area.left, bottom: area.bottom, server: area.server } : { left: area.left, bottom: area.bottom };
    pending = { index: 0, area };
    $("xyHint").textContent = "";
    render();
    let response;
    let reply = {};
    try {
      response = await fetch(`${relay}/control/move`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: W.relaySignal(),
      });
      reply = await response.json().catch(() => ({}));
    } catch (error) {
      console.warn("Watchtower: move request failed", error);
      pending = null;
      addLog("Move not sent: the relay is not answering", "bad");
      render();
      return;
    }
    if (!response.ok) {
      pending = null;
      const reason = reply.error || `HTTP ${response.status}`;
      addLog(`Move refused: ${reason}`, "bad");
      if (response.status === 401) {
        $("opKey").setAttribute("aria-invalid", "true");
        storeKey(""); // a rejected key is not worth keeping
      }
      render();
      poll();
      return;
    }
    $("opKey").removeAttribute("aria-invalid");
    if ($("rememberKey").checked) storeKey(key);
    pending = { index: 2, area };
    addLog(`Move accepted · ${where(area)}`);
    applyState(reply);
    render();
    poll();
  }

  // ---- picker map ------------------------------------------------------------
  // wantLayout loads a map's season structures once per layout key (all
  // Season 7 servers share one); the picker redraws when they arrive, unless
  // the operator has picked a server with another layout since.
  function wantLayout(key) {
    if (layoutWanted === key) return;
    layoutWanted = key; // a load for a layout since left is then ignored
    if (layout.key === key) return;
    W.loadLayout(key).then(loaded => {
      if (layoutWanted !== key) return;
      layout = { ...loaded, key };
      picker = null;
      render();
    });
  }

  function buildPicker() {
    const key = layoutKeyFor(draft.server);
    wantLayout(key);
    const shown = layout.key === key ? layout : NO_LAYOUT;
    const svg = W.warzoneSvg(shown, { detail: true, label: `Warzone S${draft.server} with ${sat.name}'s box` });
    const dim = W.dimOutside(svg, [draft], 0.45);
    const overlays = W.svgEl("g", {}, svg);
    const box = W.boxShape(svg, draft, { tone: "preview", fill: 0.1, width: 2 });
    box.group.classList.add("drag-box");
    box.group.setAttribute("tabindex", "0");
    box.group.setAttribute("aria-label", `${sat.name} preview box. Arrow keys move it by ${state.blockSize} tiles, Shift by 100.`);
    picker = { svg, dim, overlays, box, server: draft.server };
    $("picker").replaceChildren(svg);
    wirePicker();
  }

  function renderPicker() {
    if (!state) return;
    if (!picker || picker.server !== draft.server) buildPicker();
    picker.dim.setAttribute("d", W.dimPathData([draft]));
    picker.overlays.replaceChildren();
    const same = isSame();
    // The NOW box only belongs on the map of the server the satellite watches.
    if (!same && !otherServer()) W.boxShape(picker.overlays, state.area, { tone: shownState(), dashed: false, fill: 0.03, width: 1, text: "NOW" });
    picker.box.place(draft);
    picker.box.caption.textContent = same ? `${sat.code} · ${state.name || sat.name}`.toUpperCase() : `${sat.code} · PREVIEW`;
    const tone = pending || state.state === "moving" ? W.TONES.moving : W.TONES.preview;
    for (const node of [picker.box.rect, picker.box.crosshair]) node.setAttribute("stroke", tone);
    picker.box.rect.setAttribute("fill", tone);
    picker.box.caption.setAttribute("fill", tone);
    $("picker").classList.toggle("is-locked", locked());
    setText($("pickerTitle"), `S${draft.server}`);
    setText($("pickerSub"), otherServer() ? `box ${W.fmtArea(draft)} · satellite now over S${state.area.server}` : `box ${W.fmtArea(draft)}`);
    setText($("pickerHelp"), `Box is ${state.width}×${state.height}, snaps to ${state.blockSize}-tile blocks and stays inside the warzone. Click to place, drag to adjust, arrow keys nudge.`);
  }

  function worldAt(event) {
    const point = picker.svg.createSVGPoint();
    point.x = event.clientX;
    point.y = event.clientY;
    const p = point.matrixTransform(picker.svg.getScreenCTM().inverse());
    return { x: p.x, y: W.WARZONE - p.y };
  }

  // moveDraft previews a new centre; the X/Y hint belongs to typed input
  // only, so any other way of moving the box clears it.
  function moveDraft(cx, cy, typed = null) {
    if (!state || locked()) return;
    draft = { server: draft.server, ...W.boxAt(cx, cy, cfg()) };
    if (!typed) $("xyHint").textContent = "";
    render(typed);
  }

  // chooseServer previews the same box on another server's warzone.
  function chooseServer(server) {
    if (!state || locked() || !servers.has(server) || server === draft.server) return;
    draft = { ...draft, server };
    render();
  }

  function wirePicker() {
    const { svg, box } = picker;
    let drag = null;
    svg.addEventListener("pointerdown", event => {
      if (locked()) return;
      const p = worldAt(event);
      const c = W.centre(draft);
      drag = box.group.contains(event.target) ? { dx: p.x - c.x, dy: p.y - c.y } : { dx: 0, dy: 0 };
      svg.setPointerCapture(event.pointerId);
      $("picker").classList.add("dragging");
      moveDraft(p.x - drag.dx, p.y - drag.dy);
    });
    svg.addEventListener("pointermove", event => {
      if (!drag) return;
      const p = worldAt(event);
      moveDraft(p.x - drag.dx, p.y - drag.dy);
    });
    const end = () => { drag = null; $("picker").classList.remove("dragging"); };
    svg.addEventListener("pointerup", end);
    svg.addEventListener("pointercancel", end);
    box.group.addEventListener("keydown", event => {
      const step = event.shiftKey ? 100 : state.blockSize;
      const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
      if (!moves[event.key] || locked()) return;
      event.preventDefault();
      const c = W.centre(draft);
      moveDraft(c.x + moves[event.key][0], c.y + moves[event.key][1]);
    });
  }

  // ---- side panel ------------------------------------------------------------
  function renderRoster() {
    const roster = $("roster");
    if (!roster.children.length) {
      roster.append(...W.SATELLITES.map(s => {
        const button = Object.assign(document.createElement("button"), { type: "button", className: "roster-item", disabled: !s.live });
        button.append(
          Object.assign(document.createElement("span"), { className: "r-code", textContent: s.code }),
          Object.assign(document.createElement("span"), { className: "r-name", textContent: s.name }),
          document.createElement("span"),
          Object.assign(document.createElement("span"), { className: "r-where" }),
        );
        button.setAttribute("aria-pressed", String(s === sat));
        if (s.live && s !== sat) button.addEventListener("click", () => aimAt(s));
        return button;
      }));
    }
    W.SATELLITES.forEach((s, index) => {
      const [, name, pill, spot] = roster.children[index].children;
      const known = s === sat ? state : fleet.get(s.id);
      const st = s === sat ? shownState() : !s.live ? "pad" : known === undefined ? "connecting" : known === null ? "offline" : W.STATES[known.state] ? known.state : "connecting";
      if (typeof known?.name === "string" && known.name) setText(name, known.name);
      pill.className = `state-pill is-${st}`;
      setText(pill, W.STATES[st]);
      const area = known?.area && Number.isInteger(known.area.server) ? known.area : null;
      setText(spot, area ? `S${area.server} · ${W.fmtCentre(area)}` : s.live ? "" : "Not implemented");
      roster.children[index].setAttribute("aria-label", `${s.code} ${s.name}, ${W.STATES[st]}${s.live && s !== sat ? ", open to aim it" : ""}`);
    });
  }

  // aimAt opens Mission Control for another satellite. The page reloads, so
  // nothing of this one's preview carries over; the key stays if kept for the tab.
  function aimAt(other) {
    const url = new URL(location.href);
    url.searchParams.set("sat", other.id);
    location.assign(url);
  }

  function serverLabel(s) {
    if (s.season === 7) return `S${s.server} · S7`;
    return s.position ? `S${s.server} · ${s.position}` : `S${s.server}`;
  }

  // mapHint says where a server's map is: a Season 7 server's own map, or its
  // warzone on the Season 6 big map.
  function mapHint(s, fallback) {
    if (s?.season === 7) return `Season 7 group ${s.group} · own map`;
    if (!s && fallback?.area.season === 7) return "Season 7 · own map";
    const place = s?.map ? `Season map ${s.map}, ${POSITION_NAMES[s.position]} · ` : "";
    const zone = s ? `zone (${s.zoneX}, ${s.zoneY})` : `zone (${fallback.zoneX}, ${fallback.zoneY})`;
    return place + zone;
  }

  function renderServer() {
    if (!state) return;
    const select = $("server");
    const current = state.area.server;
    if (!servers.size) {
      if (select.value !== String(current)) select.replaceChildren(new Option(`S${current}`, String(current)));
      select.disabled = true;
      setText($("serverHint"), `${mapHint(null, state)} · ${serversNote || "loading the server list…"}`);
      renderSeasonGrid(null);
      return;
    }
    // Rebuild when the list changes, e.g. when a Season 7 group starts.
    const options = [...servers.values()].map(s => [serverLabel(s), String(s.server)]);
    const signature = options.map(([label]) => label).join("|");
    if (select.dataset.signature !== signature) {
      select.dataset.signature = signature;
      select.replaceChildren(...options.map(([label, value]) => new Option(label, value)));
    }
    select.value = String(draft.server);
    select.disabled = locked();
    const s = servers.get(draft.server);
    const here = draft.server === current ? "satellite is here" : `satellite is over S${current}`;
    setText($("serverHint"), `${mapHint(s, state)} · ${here}`);
    renderSeasonGrid(s);
  }

  // renderSeasonGrid shows the chosen server's neighbours, one click away: its
  // Season 6 map as a 3×3 of positions, or its Season 7 group of 8 servers by
  // id (each on its own map, so there are no positions).
  function renderSeasonGrid(entry) {
    const grid = $("seasonGrid");
    const s7 = entry?.season === 7;
    const mates = s7 ? [...servers.values()].filter(s => s.season === 7 && s.group === entry.group)
      : entry?.map ? [...servers.values()].filter(s => s.map === entry.map) : [];
    grid.hidden = mates.length === 0;
    if (!mates.length) return;
    const id = s7 ? `s7:${entry.group}` : `s6:${entry.map}`;
    if (grid.dataset.map !== id) {
      grid.dataset.map = id;
      grid.classList.toggle("is-group", s7);
      grid.setAttribute("aria-label", s7 ? `Season 7 group ${entry.group}` : `Season map ${entry.map}`);
      const button = (s, title) => {
        const node = Object.assign(document.createElement("button"), { type: "button", textContent: `S${s.server}`, title });
        node.dataset.server = String(s.server);
        node.addEventListener("click", () => chooseServer(s.server));
        return node;
      };
      grid.replaceChildren(...(s7
        ? mates.map(s => button(s, `S${s.server} · Season 7 group ${s.group}`))
        : SEASON_GRID.map(position => {
          const s = mates.find(m => m.position === position);
          if (!s) return Object.assign(document.createElement("span"), { className: "sg-centre", title: "Centre of the season map: no server" });
          return button(s, `S${s.server} · ${POSITION_NAMES[position]}`);
        })));
    }
    for (const button of grid.querySelectorAll("button")) {
      const id = Number(button.dataset.server);
      button.setAttribute("aria-pressed", String(id === draft.server));
      button.classList.toggle("is-now", id === state.area.server);
      button.disabled = locked();
    }
  }

  function renderCentre(typed) {
    if (!draft) return;
    const c = W.centre(draft);
    for (const [id, value] of [["cx", c.x], ["cy", c.y]]) {
      const input = $(id);
      input.disabled = locked();
      // Never overwrite a field the operator is typing in.
      if (typed !== id && document.activeElement !== input) {
        input.value = value;
        input.removeAttribute("aria-invalid");
      }
    }
  }

  function renderActions() {
    const wait = cooldownLeft();
    const same = isSame();
    const invalid = ["cx", "cy"].some(id => $(id).getAttribute("aria-invalid") === "true");
    const hasKey = $("opKey").value.trim() !== "";
    const confirm = $("confirm");
    setText(confirm, pending ? "Applying…" : wait ? `Cooldown ${fmtCountdown(wait)}` : otherServer() ? `Move to S${draft.server}` : "Apply position");
    confirm.disabled = locked() || same || wait > 0 || invalid || !hasKey || state?.control === false;
    $("reset").disabled = locked() || same;
    setText($("previewChip"), pending ? "Applying position…" : same ? "Current position" : otherServer() ? "Preview · other server" : "Preview · not sent");
    $("previewChip").classList.toggle("is-same", same && !pending);
    for (const button of $("presets").children) button.disabled = locked();

    const name = state?.name || sat.name;
    const [text, tone] =
      stateError ? [`${stateError} Moves can't be sent until it is back.`, "err"]
      : !state ? ["Contacting the relay…", ""]
      : state.control === false ? ["Moving is switched off on this relay: it has no operator key file.", "err"]
      : pending ? [`Repositioning. Controls unlock when ${name} reports pictures from the new box.`, "warn"]
      : state.state === "moving" ? [`${name} is still repositioning.`, "warn"]
      : state.state === "down" || state.state === "stale" ? [`${name} is ${W.STATES[state.state].toLowerCase()}. A move is saved and used once it reconnects.`, "warn"]
      : wait ? [`Moved recently. The next move is allowed in ${fmtCountdown(wait)}.`, ""]
      : !hasKey ? ["Paste the operator key to move the satellite.", ""]
      : otherServer() ? [`Applying moves ${name} from S${state.area.server} to S${draft.server}; the old picture is cleared.`, ""]
      : ["Dragging is a preview. Nothing moves until you apply.", ""];
    setText($("actionNote"), text);
    $("actionNote").className = `mc-note${tone ? ` ${tone}` : ""}`;

    const stepper = $("stepper");
    stepper.hidden = !pending;
    if (pending) {
      stepper.replaceChildren(...MOVE_STEPS.map((step, index) => {
        const item = document.createElement("li");
        item.textContent = step;
        if (index < pending.index) item.className = "done";
        if (index === pending.index) item.className = "now";
        return item;
      }));
    }
  }

  function renderConfig() {
    if (!state) return;
    const rows = [
      ["Box", `${state.width} × ${state.height} tiles`],
      ["Block size", `${state.blockSize} tiles`],
      ["Refresh", `every ${state.intervalMs} ms`],
      ["Requests per refresh", `${state.requests}`],
      ["Move cooldown", `${Math.round(state.cooldownMs / 1000)} s`],
      ["Server now", `S${state.area.server} · zone ${state.zoneX}, ${state.zoneY}`],
    ];
    $("cfg").replaceChildren(...rows.flatMap(([term, value]) => [
      Object.assign(document.createElement("dt"), { textContent: term }),
      Object.assign(document.createElement("dd"), { textContent: value }),
    ]));
    setText($("cfgNote"), `Change these in /etc/lwlive/${state.camera}.viewport.json on AWS, then restart lwlive@${state.camera}. The server is picked here.`);
  }

  function renderLog() {
    $("log").replaceChildren(...log.map(entry => {
      const item = document.createElement("li");
      const time = Object.assign(document.createElement("time"), { textContent: W.clock(entry.at), dateTime: new Date(entry.at).toISOString() });
      const who = Object.assign(document.createElement("span"), { className: "who", textContent: `${sat.code} ${state?.name || sat.name}` });
      const what = Object.assign(document.createElement("span"), { className: entry.tone, textContent: entry.text });
      item.append(time, who, what);
      return item;
    }));
  }

  function render(typed = null) {
    const st = shownState();
    setText($("aimTitle"), `Aim · ${sat.code} ${state?.name || sat.name}`);
    const planned = W.SATELLITES.filter(s => !s.live).length;
    setText($("fleetSummary"), `Aiming ${state?.name || sat.name}: ${W.STATES[st]}${planned ? ` · ${planned} not implemented` : ""}`);
    renderRoster();
    renderPicker();
    renderServer();
    renderCentre(typed);
    renderActions();
    renderConfig();
  }

  function onCentreInput(event) {
    if (locked()) return;
    const input = event.target;
    const value = Number(input.value);
    if (input.value.trim() === "" || !Number.isInteger(value) || value < 0 || value > 999) {
      input.setAttribute("aria-invalid", "true");
      $("xyHint").textContent = `${input.id === "cx" ? "X" : "Y"} must be a whole number from 0 to 999.`;
      renderActions();
      return;
    }
    input.removeAttribute("aria-invalid");
    const x = input.id === "cx" ? value : W.centre(draft).x;
    const y = input.id === "cy" ? value : W.centre(draft).y;
    moveDraft(x, y, input.id);
    const c = W.centre(draft);
    $("xyHint").textContent = c.x === x && c.y === y ? `Box ${W.fmtArea(draft)}` : `Snapped to centre ${c.x}, ${c.y}: whole blocks, inside the warzone.`;
  }

  // ---- wiring ------------------------------------------------------------
  $("presets").replaceChildren(...PRESETS.map(([name, x, y]) => {
    const button = Object.assign(document.createElement("button"), { type: "button", textContent: name, title: `Centre ${x}, ${y}` });
    button.addEventListener("click", () => moveDraft(x, y));
    return button;
  }));
  $("server").addEventListener("change", event => chooseServer(Number(event.target.value)));
  $("cx").addEventListener("input", onCentreInput);
  $("cy").addEventListener("input", onCentreInput);
  for (const id of ["cx", "cy"]) {
    $(id).addEventListener("change", () => {
      if ($(id).getAttribute("aria-invalid") === "true") $("xyHint").textContent = "";
      $(id).removeAttribute("aria-invalid");
      render();
    });
  }
  const saved = storedKey();
  $("opKey").value = saved;
  $("rememberKey").checked = Boolean(saved);
  $("opKey").addEventListener("input", () => { $("opKey").removeAttribute("aria-invalid"); renderActions(); });
  $("rememberKey").addEventListener("change", () => storeKey($("rememberKey").checked ? $("opKey").value.trim() : ""));
  $("confirm").addEventListener("click", applyMove);
  $("reset").addEventListener("click", () => {
    if (!state) return;
    draft = { ...state.area };
    $("xyHint").textContent = "";
    render();
  });
  $("strike").addEventListener("click", () => {
    $("strikeQuip").textContent = QUIPS[quip % QUIPS.length];
    quip++;
    addLog("Orbital strike requested · denied", "bad");
  });
  // The cooldown counts down between polls.
  setInterval(() => { if (state) renderActions(); }, 1000);

  render();
  poll();
})();
