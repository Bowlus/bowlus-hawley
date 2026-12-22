// The CNC Parts page: look parts up; the parts editor (Jacob) can also change them. Saves go straight to Hawley.
(() => {
  const root = document.getElementById("root");
  const state = { parts: [], canEdit: false, user: "", query: "", base: "", detail: null, open: "", notice: "", loadError: "", picked: false };
  const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const $ = (selector, within = root) => within.querySelector(selector);
  const LIVE = ["released", "superseded"];
  const day = value => new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

  async function api(path, body) {
    const response = await fetch(path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.ok === false) throw Object.assign(new Error(payload.error || "Hawley didn't answer. Try again."), { status: response.status });
    return payload;
  }

  async function loadList() {
    const payload = await api("/api/parts");
    Object.assign(state, { parts: payload.parts, canEdit: payload.canEdit, user: payload.user });
  }

  async function openPart(base, keep = {}) {
    state.base = base;
    state.picked = Boolean(base);
    state.open = "";
    state.notice = keep.notice || "";
    state.loadError = "";
    state.detail = null;
    if (base) {
      try { state.detail = await api(`/api/parts?part=${encodeURIComponent(base)}`); }
      catch (error) { if (error.status === 401) return signIn(); state.loadError = error.message; }
      if (state.base !== base) return;
    }
    const hash = base ? `#${encodeURIComponent(base)}` : "";
    if (location.hash !== hash) history.replaceState(null, "", hash || location.pathname);
    drawResults();
    drawDetail();
  }

  // --- finding a part ---
  function matches() {
    const words = state.query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return state.parts;
    return state.parts.filter(p => {
      const hay = [p.part_base, p.part_name, ...p.revisions.flatMap(r => [r.number, r.name, r.material, ...r.sheets])].join(" ").toLowerCase();
      return words.every(word => hay.includes(word));
    });
  }
  const current = revisions => revisions.filter(r => r.status === "released").sort((a, b) => (b.vin || 0) - (a.vin || 0))[0];

  function drawResults() {
    const found = matches();
    $(".finder").classList.toggle("picked", state.picked);
    $("#count").textContent = state.query ? `${found.length} found` : `${found.length} parts`;
    $(".results").innerHTML = found.slice(0, 150).map(p => {
      const now = current(p.revisions);
      const draft = p.revisions.some(r => r.status === "draft");
      return `<button class="hit" data-base="${esc(p.part_base)}" aria-current="${p.part_base === state.base}"><span class="num">${esc(now?.number || p.revisions.at(-1)?.number || p.part_base)}</span>${draft ? ` <span class="tag">draft</span>` : ""}<small>${esc(p.part_name)}</small></button>`;
    }).join("") + (found.length > 150 ? `<p class="muted">Type more to narrow it down.</p>` : found.length ? "" : `<p class="muted">Nothing matches. Try the number without its last letter.</p>`);
  }

  // --- one part ---
  function usedOn(revision, all) {
    if (revision.status === "draft") return `<span class="tag">Draft, not in use</span>`;
    if (revision.status === "retired") return "No longer used";
    const next = all.filter(r => LIVE.includes(r.status)).sort((a, b) => (a.effective_from_vin || 0) - (b.effective_from_vin || 0) || a.revision.localeCompare(b.revision));
    const after = next[next.indexOf(revision) + 1];
    const from = revision.effective_from_vin;
    if (!after) return from ? `VIN ${from} and later` : "All VINs";
    if (!after.effective_from_vin) return `Before ${esc(after.part_number)}`;
    return from ? (from === after.effective_from_vin - 1 ? `VIN ${from} only` : `VIN ${from} to ${after.effective_from_vin - 1}`) : `Before VIN ${after.effective_from_vin}`;
  }

  function field(name, label, value = "", extra = "") {
    return `<label>${label}<input name="${name}" value="${esc(value)}" ${extra} autocomplete="off"></label>`;
  }

  function fixForm(r) {
    return `<form class="wide" data-form="fix" data-number="${esc(r.part_number)}"><p class="muted">Corrects ${esc(r.part_number)} as it is. No new revision is made, and the old values stay in the history.</p>
      <div class="fields">${field("new_part_number", "Part number", r.part_number)}${LIVE.includes(r.status) ? field("effective_from_vin", "First VIN", r.effective_from_vin, `inputmode="numeric"`) : ""}
      ${field("part_name", "Name", r.part_name)}${field("material_name", "Material", r.material_name)}${field("quantity_on_sheet", "Quantity per sheet", r.quantity_on_sheet, `inputmode="decimal"`)}</div>
      ${formEnd("Save the fix")}</form>`;
  }

  const formEnd = label => `<p class="error" role="alert"></p><div><button class="primary" type="submit">${label}</button> <button type="button" data-open="">Cancel</button></div>`;

  function revisionRow(r, all) {
    const facts = [r.material_name, r.quantity_on_sheet != null && `${r.quantity_on_sheet} per sheet`, r.sheets.length && `cut on ${r.sheets.join(", ")}`].filter(Boolean).join(" · ");
    const records = r.records.map(e => /^https:\/\//.test(e.asana_link || "") ? `<a href="${esc(e.asana_link)}" target="_blank" rel="noopener">${esc(e.number)} in Asana</a>` : esc(e.number)).join(", ");
    const key = action => `${action}:${r.part_number}`;
    const link = (action, label) => `<button class="link quiet" data-open="${esc(key(action))}">${label}</button>`;
    const edit = state.canEdit ? `<div class="acts">${link("fix", "Fix a mistake")}${r.status === "draft" ? link("delete", "Delete") : r.status === "released" ? link("retire", "Retire") : ""}</div>` : "<div></div>";
    return `<div class="rev ${r.status === "superseded" || r.status === "retired" ? "old" : ""}"><div class="num">${esc(r.part_number)}</div><div>${usedOn(r, all)}</div>
      <div class="what">${esc(r.change_reason || "")}<small class="muted">${esc(facts)}${facts && records ? " · " : ""}${records}</small></div>${edit}
      ${r.status === "draft" && state.canEdit ? `<form class="wide" data-form="release" data-number="${esc(r.part_number)}"><div class="release"><label>First VIN that gets ${esc(r.part_number)}<input name="first_vin" inputmode="numeric" autocomplete="off"></label><button class="primary" type="submit">Release</button></div><p class="muted" data-preview></p><p class="error" role="alert"></p></form>` : ""}
      ${state.open === key("fix") ? fixForm(r) : ""}
      ${state.open === key("delete") ? `<form class="wide" data-form="delete_draft" data-number="${esc(r.part_number)}"><p>Delete draft ${esc(r.part_number)}? The history keeps a copy.</p>${formEnd("Delete the draft")}</form>` : ""}
      ${state.open === key("retire") ? `<form class="wide" data-form="retire" data-number="${esc(r.part_number)}"><p>Retiring takes ${esc(r.part_number)} out of use for every VIN. If a new version replaces it, make a new revision instead.</p>${field("what", "Why it's no longer used")}${formEnd("Retire it")}</form>` : ""}</div>`;
  }

  function nextNumber(part) {
    const letters = part.revisions.map(r => r.revision).filter(r => /^[A-Z]$/.test(r)).sort();
    if (!letters.length) return /[A-Z]$/.test(part.part_base) ? "" : `${part.part_base}A`;
    return letters.at(-1) === "Z" ? "" : part.part_base + String.fromCharCode(letters.at(-1).charCodeAt(0) + 1);
  }

  function newRevisionForm(part) {
    const now = part.revisions.find(r => r.status === "released") || part.revisions[0] || {};
    return `<form class="card" data-form="new_revision"><h3>New revision of ${esc(part.part_base)}</h3>
      <div class="fields">${field("new_number", "New number", nextNumber(part))}${field("first_vin", "First VIN, if you know it", "", `inputmode="numeric"`)}</div>
      ${field("what", "What changed", "", `placeholder="Sky light opening added"`)}
      <details><summary>Material, quantity, name or Asana link</summary><div class="fields">${field("material_name", "Material", now.material_name)}${field("quantity_on_sheet", "Quantity per sheet", now.quantity_on_sheet, `inputmode="decimal"`)}${field("part_name", "Name", now.part_name || part.part_name)}${field("asana_link", "Asana link")}</div></details>
      <p class="preview" data-preview></p>${formEnd("Save as draft")}</form>`;
  }

  function newPartForm() {
    return `<form class="card" data-form="new_part"><h3>New part</h3>
      <div class="fields">${field("part_base", "Part number, without the revision letter", "", `placeholder="77001"`)}${field("part_name", "Name")}${field("first_vin", "First VIN, if you know it", "", `inputmode="numeric"`)}</div>
      ${field("what", "What it's for")}<div class="fields">${field("material_name", "Material")}${field("quantity_on_sheet", "Quantity per sheet", "", `inputmode="decimal"`)}</div>
      <p class="preview" data-preview></p>${formEnd("Save as draft")}</form>`;
  }

  function historyLine(h) {
    if (h.operation === "insert") return `${h.part_number} created`;
    if (h.operation === "delete") return `${h.part_number} deleted`;
    if (h.old_number && h.old_number !== h.part_number) return `${h.old_number} renamed ${h.part_number}`;
    if (h.new_status !== h.old_status) return h.new_status === "released" ? `${h.part_number} released${h.new_vin ? ` from VIN ${h.new_vin}` : ""}` : `${h.part_number} ${h.new_status}`;
    const names = { effective_from_vin: "first VIN", part_name: "name", material_name: "material", quantity_on_sheet: "quantity", change_reason: "what changed" };
    const changed = (h.changed_fields || []).map(f => names[f]).filter(Boolean);
    return `${h.part_number}: ${changed.join(", ") || "details"} updated`;
  }

  function startView() {
    const all = state.parts.flatMap(p => p.revisions.map(r => ({ ...r, base: p.part_base, part: p.part_name })));
    const drafts = all.filter(r => r.status === "draft");
    const row = (r, note) => `<li><button class="link" data-base="${esc(r.base)}">${esc(r.number)}</button> ${esc(r.part)}<small class="muted">${esc(note)}</small></li>`;
    const recent = all.filter(r => r.status === "released").sort((a, b) => String(b.updated).localeCompare(String(a.updated))).slice(0, 8);
    return `<h2>Find a part to start</h2>
      <section class="card"><h3>Drafts waiting for a VIN (${drafts.length})</h3><ul class="list">${drafts.map(r => row(r, r.what)).join("") || "<li class='muted'>None.</li>"}</ul></section>
      <section class="card"><h3>Latest releases</h3><ul class="list">${recent.map(r => row(r, `${day(r.updated)}${r.vin ? ` · from VIN ${r.vin}` : ""} · ${r.what}`)).join("")}</ul></section>`;
  }

  function drawDetail() {
    const box = $(".detail");
    const notice = state.notice ? `<p class="done" role="status">${esc(state.notice)}</p>` : "";
    if (state.open === "new_part") box.innerHTML = newPartForm();
    else if (state.loadError) box.innerHTML = `<p class="error" role="alert">${esc(state.loadError)}</p>`;
    else if (!state.base) box.innerHTML = notice + startView();
    else if (!state.detail) box.innerHTML = `<p class="muted">Loading…</p>`;
    else {
      const { part, history } = state.detail;
      const now = part.revisions.find(r => r.status === "released");
      box.innerHTML = `${notice}<div class="bar"><div><h2>${esc(part.part_base)} ${esc(part.part_name)}</h2><p class="muted">${now ? `Latest release: ${esc(now.part_number)}${now.effective_from_vin ? `, from VIN ${now.effective_from_vin}` : ""}` : "No released revision yet"}</p></div>
        ${state.canEdit && state.open !== "new_revision" ? `<button class="primary" data-open="new_revision">New revision</button>` : ""}</div>
        ${state.open === "new_revision" ? newRevisionForm(part) : ""}
        <section class="card">${part.revisions.map(r => revisionRow(r, part.revisions)).join("")}</section>
        <details><summary>History</summary><ul class="list">${history.map(h => `<li>${esc(historyLine(h))}<small class="muted">${esc(day(h.changed_at))} · ${esc(h.changed_by)}</small></li>`).join("") || "<li class='muted'>No changes since the import from Airtable.</li>"}</ul></details>`;
    }
    box.querySelectorAll("form").forEach(preview);
  }

  // Says in plain words what saving will do. Returns a problem to fix first, if there is one.
  function preview(form) {
    const spot = $("[data-preview]", form);
    if (!spot) return "";
    const kind = form.dataset.form;
    const vin = form.elements.first_vin.value.trim();
    const revisions = kind === "new_part" ? [] : state.detail.part.revisions;
    const now = revisions.find(r => r.status === "released");
    const number = kind === "release" ? form.dataset.number : kind === "new_part" ? (form.elements.part_base.value.trim().toUpperCase() || "The part") + (form.elements.part_base.value.trim() ? "A" : "") : form.elements.new_number.value.trim().toUpperCase() || "The new revision";
    const start = now?.effective_from_vin || 0;
    let problem = "";
    if (vin && (!/^\d+$/.test(vin) || Number(vin) < 1)) problem = "The VIN has to be a whole number, like 342.";
    else if (vin && now && Number(vin) <= start) problem = `${now.part_number} starts at VIN ${start}, so enter a later VIN.`;
    spot.textContent = problem || (!vin ? (kind === "release" ? "Leave it as a draft until you know the VIN." : `${number} will be saved as a draft. Nothing changes for production until you release it.`)
      : `${number} will be used from VIN ${Number(vin)} on.${now ? ` ${now.part_number} stays in use before that.` : ""}`);
    if (kind !== "release") $("button[type=submit]", form).textContent = vin && !problem ? `Release from VIN ${Number(vin)}` : "Save as draft";
    return problem;
  }

  async function submit(form) {
    const kind = form.dataset.form;
    const errorSpot = $(".error", form);
    const say = message => { errorSpot.textContent = message; };
    const values = Object.fromEntries([...new FormData(form)].map(([key, value]) => [key, value.trim()]));
    say("");
    const problem = preview(form);
    if (problem) return say(problem);
    if (kind === "release" && !values.first_vin) return say("Enter the first VIN.");
    if (["new_revision", "new_part", "retire"].includes(kind) && !values.what) return say(kind === "retire" ? "Say why it's no longer used." : kind === "new_part" ? "Say what the part is for." : "Say what changed.");
    if (kind === "fix") {
      for (const input of form.querySelectorAll("input")) {
        if (input.value.trim() === input.defaultValue.trim()) delete values[input.name];
        else if (!input.value.trim()) return say("A value can be changed here but not cleared.");
      }
      if (!Object.keys(values).length) return say("Nothing is different yet.");
    }
    const button = $("button[type=submit]", form);
    button.disabled = true;
    try {
      const result = await api("/api/parts/change", { action: kind, part_number: form.dataset.number, part_base: state.base, ...values });
      await loadList();
      await openPart(result.partBase, { notice: result.summary });
      $(".done")?.scrollIntoView({ block: "center" });
    } catch (error) {
      button.disabled = false;
      say(error.status === 401 ? "You've been signed out. Open Hawley in another tab, sign in, then save again." : error instanceof TypeError ? "No connection to Hawley. Check the part before you try again." : error.message);
    }
  }

  function frame() {
    root.innerHTML = `<header class="top"><h1>CNC Parts</h1><span class="muted">${state.canEdit ? "You can make changes" : "Look-up only"}</span><nav><a href="/">Hawley</a>${state.user ? `<span class="muted">${esc(state.user)}</span>` : ""}</nav></header>
      <div class="layout"><aside class="finder"><label>Find a part<input id="search" type="search" placeholder="Number, name or sheet" autocomplete="off"></label>
      <div class="bar"><span class="muted" id="count" role="status"></span>${state.canEdit ? `<button data-new-part>New part</button>` : ""}</div><div class="results"></div></aside><main class="detail"></main></div>`;
    $("#search").addEventListener("input", event => { state.query = event.target.value; state.picked = false; drawResults(); });
    if (matchMedia("(min-width:821px)").matches) $("#search").focus();
  }

  function signIn(message = "") {
    root.innerHTML = `<form class="card signin"><h1>CNC Parts</h1><p class="muted">Sign in with your Hawley account.</p>
      <label>Email<input type="email" name="username" autocomplete="username" required></label><label>Password<input type="password" name="password" autocomplete="current-password" required></label>
      <p class="error" role="alert">${esc(message)}</p><button class="primary" type="submit">Sign in</button></form>`;
  }

  root.addEventListener("click", event => {
    const target = event.target.closest("button");
    if (!target) return;
    if (target.dataset.base !== undefined) {
      if (!target.classList.contains("hit")) { state.query = ""; $("#search").value = ""; }
      openPart(target.dataset.base).then(() => { if (!matchMedia("(min-width:821px)").matches) $(".detail").scrollIntoView(); });
    } else if (target.dataset.open !== undefined || target.dataset.newPart !== undefined) {
      state.open = target.dataset.newPart !== undefined ? "new_part" : target.dataset.open;
      state.notice = "";
      drawDetail();
      $(`form[data-form="${state.open.split(":")[0].replace("delete", "delete_draft")}"] input[name=${state.open === "new_revision" ? "what" : "part_base"}]`)?.focus();
    }
  });
  root.addEventListener("input", event => { const form = event.target.closest("form[data-form]"); if (form) preview(form); });
  root.addEventListener("submit", async event => {
    event.preventDefault();
    if (event.target.dataset.form) return submit(event.target);
    const data = new FormData(event.target);
    try { await api("/api/auth/login", { username: data.get("username"), password: data.get("password") }); await start(); }
    catch (error) { $(".error").textContent = error.message; }
  });
  addEventListener("hashchange", () => { const base = decodeURIComponent(location.hash.slice(1)); if (base !== state.base) openPart(base); });

  async function start() {
    try { await loadList(); }
    catch (error) {
      if (error.status === 401) return signIn();
      root.innerHTML = `<p class="loading error" role="alert">${esc(error.message)}</p>`;
      return;
    }
    frame();
    await openPart(decodeURIComponent(location.hash.slice(1)));
  }
  start();
})();
