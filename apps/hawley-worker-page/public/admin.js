(() => {
  const root = document.getElementById("admin-root");
  const DASHBOARD_AUTO_REFRESH_MS = 60 * 1000;
  const DASHBOARD_TIMEOUT_RETRY_MS = 1200;
  const IDEAL_PRODUCTIVE_HOURS_PER_WORKER_DAY = 7 + (40 / 60);
  let dashboardRefreshInFlight = false;
  let dashboardLoadPromise = null;
  const state = {
    authStatus: null,
    activeView: "dashboard",
    dashboard: null,
    project: null,
    projectType: "VIN",
    selectedCycle: "",
    selectedCycleRecordId: "",
    selectedCycleYear: "",
    selectedCycleKey: "",
    selectedVin: "",
    projectName: "",
    projectNameDirty: false,
    loading: true,
    projectLoading: false,
    error: "",
    loginPending: false,
    loginError: "",
    createMessage: "",
    dashboardMessage: "",
    capacityPhase: "",
    capacityHours: "",
    capacityWorker: "",
    capacityPreview: null,
    capacityPlanIds: [],
    capacityStagedPlans: [],
    capacityPlanRemainingGapHours: null,
    capacitySelectedActionIds: [],
    capacityLoading: false,
    capacityMessage: "",
    configurationOpen: false,
    cyclePlanner: null,
    cyclePlanYear: String(new Date().getFullYear()),
    cyclePlanForm: null,
    cyclePlanPreview: null,
    cyclePlanLoading: false,
    cyclePlanMessage: "",
    cyclePlanNextForm: null,
    cyclePlanPushFailedVersion: "",
    cyclePlanShowYear: "",
    production: null,
    productionLoading: false,
    productionMessage: "",
    taskTimes: null,
    taskTimesLoading: false,
    taskTimesMessage: "",
    templates: null,
    templatesLoading: false,
    templatesMessage: "",
    templatesFilters: { phase: "", q: "", retired: false },
    templateEdit: null,
    templateDetail: null,
    teamTasks: null,
    teamTasksMessage: "",
    releases: null,
    releasesLoading: false,
    releasesMessage: "",
    releasesFold: {},
    handoffs: null,
    handoffsLoading: false,
    handoffsMessage: "",
    handoffsFilters: { cycle: "", type: "" },
    handoffDetail: null,
    people: null,
    peopleLoading: false,
    peopleSaving: false,
    peopleMessage: "",
    peopleError: false,
    peopleEdit: "",
    peopleShowOff: false,
    peopleDraft: {},
    taskMapping: null,
    taskMappingLoading: false,
    taskMappingMessage: "",
    taskMappingSearch: "",
    taskTimesFilters: { phase: "", q: "", mode: "vin", columns: "12" },
    productionFilters: { year: String(new Date().getFullYear()), cycle: "", phase: "", vin: "", vinsOnly: false, withTasks: false }
  };

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function escapeAttr(value) {
    return escapeHtml(value).replace(/`/g, "&#096;");
  }

  function formatNumber(value) {
    const number = Number(value || 0);
    return Number.isFinite(number) ? number.toLocaleString() : "0";
  }

  function formatHours(value) {
    const number = Number(value || 0);
    return `${Number.isFinite(number) ? number.toFixed(number >= 10 ? 1 : 2) : "0"}h`;
  }

  function formatHoursPrecise(value) {
    const number = Number(value);
    return Number.isFinite(number) ? `${number.toFixed(2)}h` : "--";
  }

  function formatPercent(value) {
    const number = Number(value);
    return Number.isFinite(number) ? `${number.toFixed(1)}%` : "n/a";
  }

  function formatSignedHours(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return "n/a";
    const sign = number > 0 ? "+" : "";
    return `${sign}${number.toFixed(Math.abs(number) >= 10 ? 1 : 2)}h`;
  }

  function formatSignedPercent(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return "n/a";
    const sign = number > 0 ? "+" : "";
    return `${sign}${number.toFixed(1)}%`;
  }

  function formatPaceIndex(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return "n/a";
    return `${(number / 100).toFixed(1)}x`;
  }

  function formatDate(value) {
    if (!value) return "";
    const date = new Date(`${value}T12:00:00`);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  function clamp(value, min, max) {
    const number = Number(value);
    if (!Number.isFinite(number)) return min;
    return Math.max(min, Math.min(max, number));
  }

  function formatWorkdays(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return "no pace";
    if (number < 1) return "<1d";
    return `${number.toFixed(number >= 10 ? 0 : 1)}d`;
  }

  function phaseShortName(value) {
    const raw = String(value || "Phase").replace(/\s+/g, " ").trim();
    const normalized = raw.toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
    if (normalized === "A" || /\bPHASE A\b/.test(normalized) || normalized.includes("FRAME")) return "Frames";
    return raw
      .replace(/^Phase\s+/i, "")
      .trim() || "Phase";
  }

  function sparklinePath(points, width, height, maxValue) {
    const safePoints = points.length ? points : [0];
    const safeMax = Math.max(Number(maxValue) || 0, 1);
    return safePoints.map((point, index) => {
      const x = safePoints.length === 1 ? width / 2 : (index / (safePoints.length - 1)) * width;
      const y = height - (clamp(point, 0, safeMax) / safeMax) * height;
      return `${index === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
    }).join(" ");
  }

  function capacityPhaseKey(value) {
    const key = String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
    if (key.includes("fabrication") || key === "fab") return "fab";
    if (key.includes("frame") || key === "phasea") return "frames";
    if (key.includes("cnc")) return "cnc";
    const phase = key.match(/phase([b-h])/);
    return phase ? `phase${phase[1]}` : key;
  }

  function phaseGroupLetter(row) {
    const label = String(row?.phaseName || row?.phase || "").toUpperCase();
    const normalized = label.replace(/[^A-Z0-9]+/g, " ").trim();
    if (!normalized) return "";
    if (normalized.includes("FRAME")) return "A";
    const fabMatch = normalized.match(/\bFAB\s*([A-H])\b/);
    if (fabMatch) return fabMatch[1];
    const phaseMatch = normalized.match(/\bPHASE\s*([A-H])\b/);
    if (phaseMatch) return phaseMatch[1];
    const bareMatch = normalized.match(/^([A-H])(?:\b|$)/);
    return bareMatch ? bareMatch[1] : "";
  }

  function phaseDepartment(row) {
    const label = String(row?.phaseName || row?.phase || "").toUpperCase();
    const normalized = label.replace(/[^A-Z0-9]+/g, " ").trim();
    const letter = phaseGroupLetter(row);
    if (normalized.includes("FRAME") || letter === "A") return "frames";
    if (normalized.includes("FAB")) return "fabrication";
    if (["B", "C", "D", "E", "F"].includes(letter)) return "installation";
    if (letter === "G" || normalized.includes("POLISH")) return "polishing";
    if (letter === "H" || normalized.includes("SOQS")) return "soqs";
    return "other";
  }

  function buildEfficiencyGauge(label, rows, cycleProgress, note) {
    const safeRows = rows.filter(row => Number(row?.totalLoadHours || row?.completedHours || row?.remainingHours || 0) > 0);
    const totalLoad = safeRows.reduce((sum, row) => {
      const explicitTotal = Number(row.totalLoadHours);
      return sum + (Number.isFinite(explicitTotal) && explicitTotal > 0
        ? explicitTotal
        : Number(row.completedHours || 0) + Number(row.remainingHours || 0));
    }, 0);
    let hasExplicitTarget = false;
    const expectedLoad = safeRows.reduce((sum, row) => {
      const explicitTotal = Number(row.totalLoadHours);
      const rowTotal = Number.isFinite(explicitTotal) && explicitTotal > 0
        ? explicitTotal
        : Number(row.completedHours || 0) + Number(row.remainingHours || 0);
      const target = Number(row.trueCycleProgressPct ?? row.cycleProgressPct ?? cycleProgress);
      if (Number.isFinite(target)) hasExplicitTarget = true;
      return sum + (Number.isFinite(target) ? rowTotal * (target / 100) : 0);
    }, 0);
    const completed = safeRows.reduce((sum, row) => sum + Number(row.completedHours || 0), 0);
    const remaining = safeRows.reduce((sum, row) => sum + Number(row.remainingHours || 0), 0);
    const capacity = safeRows.reduce((sum, row) => sum + Number(row.capacityHours || 0), 0);
    const completionPct = totalLoad > 0 ? (completed / totalLoad) * 100 : null;
    const targetPct = totalLoad > 0 && hasExplicitTarget ? (expectedLoad / totalLoad) * 100 : Number(cycleProgress);
    const efficiencyPct = completionPct !== null && Number.isFinite(targetPct) && targetPct > 0
      ? (completionPct / targetPct) * 100
      : null;
    const capacityDelta = capacity - remaining;
    const phaseNames = [...new Set(safeRows
      .map(row => phaseShortName(row.phaseName || row.phase))
      .filter(Boolean))];
    const tone = efficiencyPct === null
      ? "neutral"
      : efficiencyPct >= 98
        ? "good"
        : efficiencyPct >= 82
          ? "warn"
          : "risk";

    return {
      label,
      note,
      tone,
      rows: safeRows.length,
      phaseText: phaseNames.length ? phaseNames.join(", ") : "No matching phases",
      totalLoad,
      completed,
      remaining,
      capacity,
      capacityDelta,
      completionPct,
      targetPct: Number.isFinite(targetPct) ? targetPct : null,
      efficiencyPct
    };
  }

  function renderEfficiencyGauge(gauge) {
    const completion = Number(gauge.completionPct);
    const paceIndex = Number(gauge.efficiencyPct);
    const fill = Number.isFinite(completion) ? clamp(completion, 0, 100) : 0;
    const value = Number.isFinite(completion) ? `${completion.toFixed(0)}%` : "n/a";
    const deltaTone = Number(gauge.capacityDelta || 0) >= 0 ? "Cushion" : "Gap";
    const completionText = gauge.completionPct === null ? "n/a" : formatPercent(gauge.completionPct);
    const targetText = gauge.targetPct === null ? "n/a" : formatPercent(gauge.targetPct);
    const paceText = formatPaceIndex(paceIndex);
    return `
      <article class="efficiency-card ${escapeAttr(gauge.tone)}">
        <div class="efficiency-dial" style="--dial-fill: ${fill.toFixed(1)}%;">
          <div class="efficiency-dial-core">
            <strong>${escapeHtml(value)}</strong>
            <span>complete</span>
          </div>
        </div>
        <div class="efficiency-copy">
          <span>${escapeHtml(gauge.note)}</span>
          <h4>${escapeHtml(gauge.label)}</h4>
          <p>${escapeHtml(completionText)} complete vs ${escapeHtml(targetText)} cycle pace</p>
        </div>
        <div class="efficiency-details">
          <span><em>Remaining</em>${escapeHtml(formatHours(gauge.remaining))}</span>
          <span><em>${escapeHtml(deltaTone)}</em>${escapeHtml(formatHours(Math.abs(gauge.capacityDelta || 0)))}</span>
          <span title="Pace Index = actual completion percent divided by expected cycle completion percent. 1.0x is on pace; below 1.0x is behind; above 1.0x is ahead."><em>Pace Index ⓘ</em>${escapeHtml(paceText)}</span>
        </div>
      </article>
    `;
  }

  function renderCycleEfficiencyGauges(rows, cycleProgress) {
    const withDepartments = rows.map(row => ({ row, department: phaseDepartment(row) }));
    const frameRows = withDepartments
      .filter(item => item.department === "frames")
      .map(item => item.row);
    const fabricationRows = withDepartments
      .filter(item => item.department === "fabrication")
      .map(item => item.row);
    const installationRows = withDepartments
      .filter(item => item.department === "installation")
      .map(item => item.row);
    const gauges = [
      buildEfficiencyGauge("Frames", frameRows, cycleProgress, "Phase A / Frames"),
      buildEfficiencyGauge("Fabrication", fabricationRows, cycleProgress, "FAB only"),
      buildEfficiencyGauge("Installation", installationRows, cycleProgress, "Phases B-F line work"),
      buildEfficiencyGauge("Shop", rows, cycleProgress, "All current shop load")
    ];

    return `
      <section class="efficiency-strip" aria-label="Cycle efficiency gauges">
        ${gauges.map(renderEfficiencyGauge).join("")}
      </section>
    `;
  }

  function renderPaceSparkline({ totalLoad, completed, remaining, workerCount, currentDailyPace, totalWorkdays, elapsedWorkdays, truePace, dropDeadStart }) {
    const width = 222;
    const height = 96;
    const days = Math.max(2, Math.round(Number(totalWorkdays) || 10));
    const safeTotal = Math.max(Number(totalLoad) || (Number(completed) || 0) + (Number(remaining) || 0), 1);
    const safeCompleted = Math.max(Number(completed) || 0, 0);
    const elapsed = clamp(Number(elapsedWorkdays) || 0, 0, days);
    const startIndex = clamp(Number(truePace?.startWorkdayIndex || 0), 0, days - 1);
    const trueWindowDays = Math.max(1, days - startIndex);
    const trueElapsed = clamp(Number(truePace?.elapsedWorkdays ?? elapsed) || 0, 0, trueWindowDays);
    const safeCurrentDaily = Number(currentDailyPace) || (trueElapsed > 0 ? safeCompleted / trueElapsed : 0);
    const targetDaily = IDEAL_PRODUCTIVE_HOURS_PER_WORKER_DAY * Math.max(Number(workerCount) || 0, 0);
    const targetPoints = Array.from({ length: days + 1 }, (_, boundary) => {
      if (boundary <= startIndex) return safeTotal;
      return Math.max(safeTotal - targetDaily * (boundary - startIndex), 0);
    });
    const pacePoints = Array.from({ length: days + 1 }, (_, boundary) => {
      if (boundary <= startIndex) return safeTotal;
      if (!safeCurrentDaily) return safeTotal;
      return Math.max(safeTotal - safeCurrentDaily * (boundary - startIndex), 0);
    });
    const currentRemaining = Math.max(Number(remaining) || safeTotal - safeCompleted, 0);
    const currentBoundary = clamp(Math.round(elapsed) - 1, 0, days);
    const markerX = (currentBoundary / days) * width;
    const maxValue = Math.max(safeTotal, ...targetPoints, ...pacePoints, 1);
    const markerY = height - (currentRemaining / maxValue) * height;
    const projectedRemainingAtEnd = pacePoints[pacePoints.length - 1] || 0;
    const currentDayLabel = `D${Math.max(1, Math.min(days, Math.round(elapsed) || 1))}/${days}`;
    const trueStartX = (startIndex / days) * width;
    const trueStartLabel = truePace?.hasOverride ? `start ${formatDate(truePace.trueStartDate)}` : "cycle start";
    const preStartWidth = truePace?.hasOverride ? Math.max(0, trueStartX) : 0;
    const dropDead = dropDeadStart || truePace?.dropDeadStart || {};
    const dropDeadIndex = Number(dropDead.workdayIndex);
    const hasDropDeadIndex = Number.isFinite(dropDeadIndex);
    const dropDeadX = hasDropDeadIndex ? (clamp(dropDeadIndex, 0, days) / days) * width : 0;
    const dropDeadOverdue = !dropDead.feasible || (hasDropDeadIndex && currentBoundary > dropDeadIndex);
    const dropDeadTone = dropDeadOverdue ? "var(--accent)" : "var(--blue)";
    const dropDeadLabel = dropDead.feasible && dropDead.date
      ? `last start ${formatDate(dropDead.date)}`
      : "start before cycle";

    return `
      <div class="pace-spark" title="Green is ideal productive capacity at 7h 40m per worker per workday. Yellow is current pace. The vertical marker is the last workday this load can start and still finish within the cycle.">
        <svg viewBox="0 0 ${width} ${height}" aria-hidden="true">
          ${preStartWidth ? `<rect x="0" y="0" width="${preStartWidth.toFixed(1)}" height="${height}" fill="rgba(115,199,242,0.08)" rx="3"></rect>` : ""}
          <line x1="0" y1="0" x2="${width}" y2="0" stroke="rgba(240,245,233,0.08)" stroke-width="1"></line>
          <line x1="0" y1="${(height / 2).toFixed(1)}" x2="${width}" y2="${(height / 2).toFixed(1)}" stroke="rgba(240,245,233,0.08)" stroke-width="1"></line>
          <line x1="0" y1="${height}" x2="${width}" y2="${height}" stroke="rgba(240,245,233,0.16)" stroke-width="1"></line>
          ${truePace?.hasOverride ? `<line x1="${trueStartX.toFixed(1)}" y1="0" x2="${trueStartX.toFixed(1)}" y2="${height}" stroke="var(--blue)" stroke-width="2" stroke-dasharray="4 3"></line>` : ""}
          <line x1="${markerX.toFixed(1)}" y1="0" x2="${markerX.toFixed(1)}" y2="${height}" stroke="rgba(240,245,233,0.16)" stroke-width="1" stroke-dasharray="3 4"></line>
          <rect x="${dropDeadX.toFixed(1)}" y="0" width="${Math.max(0, width - dropDeadX).toFixed(1)}" height="${height}" fill="${dropDeadTone}" opacity="0.08"></rect>
          <line x1="${dropDeadX.toFixed(1)}" y1="0" x2="${dropDeadX.toFixed(1)}" y2="${height}" stroke="${dropDeadTone}" stroke-width="3"></line>
          <path d="M${(dropDeadX - 5).toFixed(1)} 0 L${(dropDeadX + 5).toFixed(1)} 0 L${dropDeadX.toFixed(1)} 8 Z" fill="${dropDeadTone}"></path>
          <path d="${sparklinePath(targetPoints, width, height, maxValue)}" fill="none" stroke="var(--primary)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"></path>
          <path d="${sparklinePath(pacePoints, width, height, maxValue)}" fill="none" stroke="var(--warn)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"></path>
          ${truePace?.hasOverride ? `<circle cx="${trueStartX.toFixed(1)}" cy="7" r="4" fill="var(--blue)" stroke="rgba(16,20,15,0.92)" stroke-width="2"></circle>` : ""}
          <circle cx="${markerX.toFixed(1)}" cy="${markerY.toFixed(1)}" r="4.6" fill="var(--ink)" stroke="rgba(16,20,15,0.92)" stroke-width="2"></circle>
        </svg>
        <div class="pace-spark-meta">
          <span>ideal</span>
          <span>pace</span>
          <span>${escapeHtml(currentDayLabel)}</span>
          <span style="color: ${dropDeadTone}">${escapeHtml(dropDeadLabel)}</span>
        </div>
        <div class="pace-spark-note">${escapeHtml(trueStartLabel)} · current pace leaves ${escapeHtml(formatHours(projectedRemainingAtEnd))} open</div>
      </div>
    `;
  }

  function accountAuth() {
    return state.authStatus?.accountAuth || {};
  }

  function currentUser() {
    return accountAuth().user || null;
  }

  function adminAllowed() {
    const account = accountAuth();
    if (!account.active) return true;
    return Boolean(account.authenticated && account.user?.role === "admin");
  }

  async function fetchJson(url, options = {}) {
    const response = await fetch(url, {
      headers: { Accept: "application/json", ...(options.headers || {}) },
      ...options
    });
    const text = await response.text();
    let payload = {};
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { message: text };
    }
    if (!response.ok) {
      const error = new Error(payload.message || payload.error || `Request failed ${response.status}`);
      error.status = response.status;
      error.payload = payload;
      throw error;
    }
    return payload;
  }

  async function postJson(url, body) {
    return fetchJson(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify(body || {})
    });
  }

  function isTransientDatabaseTimeout(error) {
    return error?.payload?.code === "57014"
      || /statement timeout|canceling statement/i.test(String(error?.message || ""));
  }

  function wait(milliseconds) {
    return new Promise(resolve => window.setTimeout(resolve, milliseconds));
  }

  async function loadAuth() {
    state.authStatus = await fetchJson(`/api/auth-status?_=${Date.now()}`);
  }

  async function loadDashboard() {
    if (!dashboardLoadPromise) {
      dashboardLoadPromise = (async () => {
        try {
          state.dashboard = await fetchJson(`/api/admin/dashboard?_=${Date.now()}`);
        } catch (error) {
          if (!isTransientDatabaseTimeout(error)) throw error;
          await wait(DASHBOARD_TIMEOUT_RETRY_MS);
          state.dashboard = await fetchJson(`/api/admin/dashboard?_=${Date.now()}`);
        }
      })();
    }
    const activeLoad = dashboardLoadPromise;
    try {
      await activeLoad;
    } finally {
      if (dashboardLoadPromise === activeLoad) dashboardLoadPromise = null;
    }
  }

  async function refreshDashboardSilently() {
    if (dashboardRefreshInFlight || document.hidden || !adminAllowed()) return;
    dashboardRefreshInFlight = true;
    try {
      await loadDashboard();
      state.dashboardMessage = "";
      if (state.activeView === "dashboard") render();
    } catch (error) {
      state.dashboardMessage = error.message || "Could not automatically refresh the dashboard.";
      if (state.activeView === "dashboard") render();
    } finally {
      dashboardRefreshInFlight = false;
    }
  }

  function startDashboardAutoRefresh() {
    window.setInterval(refreshDashboardSilently, DASHBOARD_AUTO_REFRESH_MS);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refreshDashboardSilently();
    });
  }

  async function loadProjectCreator(options = {}) {
    const params = new URLSearchParams();
    const projectType = options.projectType || state.projectType || "VIN";
    const cycle = options.cycle !== undefined ? options.cycle : state.selectedCycle;
    const cycleRecordId = options.cycleRecordId !== undefined ? options.cycleRecordId : state.selectedCycleRecordId;
    const cycleYear = options.cycleYear !== undefined ? options.cycleYear : state.selectedCycleYear;
    const cycleKey = options.cycleKey !== undefined ? options.cycleKey : state.selectedCycleKey;
    const vin = options.vin !== undefined ? options.vin : state.selectedVin;
    params.set("projectType", projectType);
    if (cycle) params.set("cycle", cycle);
    if (cycleRecordId) params.set("cycleRecordId", cycleRecordId);
    if (cycleYear) params.set("cycleYear", cycleYear);
    if (cycleKey) params.set("cycleKey", cycleKey);
    if (vin) params.set("vin", vin);
    if (state.projectNameDirty && state.projectName) params.set("projectName", state.projectName);
    params.set("_", Date.now());
    state.projectLoading = true;
    render();
    try {
      state.project = await fetchJson(`/api/admin/project-creator?${params.toString()}`);
      state.projectType = state.project.projectType || projectType;
      state.selectedCycle = String(state.project.selectedCycleNumber || state.selectedCycle || "");
      state.selectedCycleRecordId = String(state.project.selectedCycleRecordId || "");
      state.selectedCycleYear = String(state.project.selectedCycleYear || "");
      state.selectedCycleKey = String(state.project.selectedCycleKey || "");
      state.selectedVin = state.project.selectedVin ? String(state.project.selectedVin) : "";
      if (!state.projectNameDirty) state.projectName = state.project.preview?.projectName || "";
      state.createMessage = "";
    } finally {
      state.projectLoading = false;
      render();
    }
  }

  async function loadAll() {
    state.loading = true;
    state.error = "";
    render();
    try {
      await loadAuth();
      if (adminAllowed()) {
        try {
          if (state.activeView === "project") {
            await loadProjectCreator();
          } else {
            await loadDashboard();
            state.dashboardMessage = "";
          }
        } catch (error) {
          if (state.activeView === "project") {
            state.createMessage = error.message || "Could not load Project Creator.";
          } else {
            state.dashboardMessage = error.message || "Could not load the dashboard. Hawley will retry automatically.";
          }
        }
      }
    } catch (error) {
      state.error = error.message || "Could not load Hawley Admin.";
    } finally {
      state.loading = false;
      render();
    }
  }

  async function handleLogin(form) {
    state.loginPending = true;
    state.loginError = "";
    render();
    try {
      const data = new FormData(form);
      const payload = await postJson("/api/auth/login", {
        username: data.get("username"),
        password: data.get("password")
      });
      state.authStatus = { ...(state.authStatus || {}), accountAuth: payload.accountAuth };
      state.loginPending = false;
      await loadAll();
    } catch (error) {
      state.loginError = error.message || "Could not sign in.";
      state.loginPending = false;
      render();
    }
  }

  async function logout() {
    await postJson("/api/auth/logout", {});
    state.authStatus = { ...(state.authStatus || {}), accountAuth: { ...accountAuth(), authenticated: false, user: null } };
    state.dashboard = null;
    state.project = null;
    state.people = null;
    state.peopleDraft = {};
    state.loginPending = false;
    state.loginError = "";
    render();
  }

  function metric(label, value, detail = "") {
    return `
      <div class="metric">
        <span>${escapeHtml(label)}</span>
        <strong>${escapeHtml(value)}</strong>
        ${detail ? `<small>${escapeHtml(detail)}</small>` : ""}
      </div>
    `;
  }

  function pill(label, tone = "") {
    return `<span class="pill ${escapeAttr(tone)}">${escapeHtml(label)}</span>`;
  }

  function renderLogin() {
    return `
      <div class="auth-shell">
        <main class="auth-card">
          <div class="brand">
            <div class="brand-mark">HA</div>
            <div>
              <h1>Hawley Admin</h1>
              <p>Admin account required</p>
            </div>
          </div>
          <form class="auth-form" data-auth-form>
            <label class="field">
              <span>Email</span>
              <input type="email" name="username" autocomplete="username" required ${state.loginPending ? "disabled" : ""} />
            </label>
            <label class="field">
              <span>Password</span>
              <input type="password" name="password" autocomplete="current-password" required ${state.loginPending ? "disabled" : ""} />
            </label>
            ${state.loginError ? `<div class="error">${escapeHtml(state.loginError)}</div>` : ""}
            <button class="btn primary" type="submit" ${state.loginPending ? "disabled" : ""}>${state.loginPending ? "Signing in..." : "Sign in"}</button>
          </form>
        </main>
      </div>
    `;
  }

  function renderDenied() {
    const user = currentUser();
    return `
      <div class="auth-shell">
        <main class="auth-card">
          <div class="brand">
            <div class="brand-mark">HA</div>
            <div>
              <h1>Hawley Admin</h1>
              <p>${escapeHtml(user?.displayName || user?.email || "Signed in")}</p>
            </div>
          </div>
          <div class="notice risk" style="margin-top: 18px;">Admin access is required.</div>
          <div class="inline-actions" style="margin-top: 18px;">
            <a class="btn ghost" href="/">Live app</a>
            <button class="btn" type="button" data-action="logout">Logout</button>
          </div>
        </main>
      </div>
    `;
  }

  function renderTopbar() {
    const user = currentUser();
    const accountBadge = accountAuth().active && user
      ? `<span class="pill">${escapeHtml(user.displayName || user.email)} - ${escapeHtml(user.role || "admin")}</span>
         <button class="btn ghost" type="button" data-action="logout">Logout</button>`
      : "";
    return `
      <header class="admin-topbar">
        <div class="brand">
          <div class="brand-mark">HA</div>
          <div>
            <h1>Hawley Admin</h1>
            <p>Operations control layer</p>
          </div>
        </div>
        <nav class="nav-tabs" aria-label="Admin views">
          <button class="nav-tab ${state.activeView === "dashboard" ? "active" : ""}" type="button" data-view="dashboard">Dashboard</button>
          <button class="nav-tab ${state.activeView === "cycles" ? "active" : ""}" type="button" data-view="cycles">Cycles</button>
          <button class="nav-tab ${state.activeView === "production" ? "active" : ""}" type="button" data-view="production">Production</button>
          <button class="nav-tab ${state.activeView === "task-times" ? "active" : ""}" type="button" data-view="task-times">Task Times</button>
          <button class="nav-tab ${state.activeView === "task-mapping" ? "active" : ""}" type="button" data-view="task-mapping">Task Review</button>
          <button class="nav-tab ${state.activeView === "templates" ? "active" : ""}" type="button" data-view="templates">Templates</button>
          <button class="nav-tab ${state.activeView === "releases" ? "active" : ""}" type="button" data-view="releases">Releases</button>
          <button class="nav-tab ${state.activeView === "handoffs" ? "active" : ""}" type="button" data-view="handoffs">Handoffs</button>
          <button class="nav-tab ${state.activeView === "people" ? "active" : ""}" type="button" data-view="people">People</button>
          <button class="nav-tab ${state.activeView === "project" ? "active" : ""}" type="button" data-view="project" title="Full-copy project creation. Still needed for VINs outside the release pilot until the new system is approved.">Project Creator (old)</button>
        </nav>
        <div class="top-actions">
          <a class="btn ghost" href="/">Live app</a>
          <a class="btn ghost" href="/beta.html">Reporting</a>
          <a class="btn ghost" href="/parts">CNC Parts</a>
          <button class="btn primary" type="button" data-action="reload">Reload</button>
          ${accountBadge}
        </div>
      </header>
    `;
  }

  function toneForPacingStatus(status) {
    const normalized = String(status || "").toLowerCase();
    if (normalized.includes("behind") || normalized.includes("off") || normalized.includes("no capacity")) return "risk";
    if (normalized.includes("watch") || normalized.includes("risk")) return "warn";
    return "good";
  }

  function surfaceTone(status) {
    const normalized = String(status || "").toLowerCase();
    if (normalized.includes("off") || normalized.includes("no capacity")) return "high";
    if (normalized.includes("risk") || normalized.includes("watch")) return "med";
    return "low";
  }

  function numberOrNull(value) {
    if (value === null || value === undefined || value === "") return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function computedPhaseStatus(phase, fallbackCycleProgress = null) {
    if (phase?.truePace?.status === "queued") return "Queued";
    const remaining = numberOrNull(phase?.remainingHours);
    const capacity = numberOrNull(phase?.capacityHours);

    if (remaining !== null && remaining <= 0.05) return "Complete";
    if (capacity !== null && capacity <= 0.05) return "Off Track";
    if (remaining !== null && capacity !== null && remaining > capacity + 0.05) return "Off Track";
    return "On Track";
  }

  function phasePaceSignal(phase, fallbackCycleProgress = null) {
    if (phase?.truePace?.status === "queued") return "Queued";
    const completion = numberOrNull(phase?.completionPct);
    const cycle = numberOrNull(phase?.trueCycleProgressPct) ?? numberOrNull(phase?.cyclePct) ?? numberOrNull(phase?.cycleProgressPct) ?? numberOrNull(fallbackCycleProgress);
    if (completion === null || cycle === null) return "No pace signal";
    return completion + 0.01 < cycle ? "Behind Pace" : "On Pace";
  }

  function truePaceChip(row) {
    const truePace = row?.truePace || {};
    if (!truePace.hasOverride) return "";
    if (truePace.status === "queued") return `Starts ${formatDate(truePace.trueStartDate)}`;
    const shift = Number(truePace.shiftWorkdays || 0);
    return shift > 0 ? `Shifted +${formatNumber(shift)}d` : `True start ${formatDate(truePace.trueStartDate)}`;
  }

  function matrixCell(value) {
    const number = Number(value || 0);
    const className = number > 0.05 ? "" : "zero";
    return `<td class="${className}">${escapeHtml(number > 0.05 ? formatHoursPrecise(number) : "-")}</td>`;
  }

  function progressBar(label, value, tone = "good") {
    const number = Number(value);
    const width = Number.isFinite(number) ? Math.max(0, Math.min(100, number)) : 0;
    return `
      <div class="progress-row">
        <div>
          <span>${escapeHtml(label)}</span>
          <strong>${escapeHtml(formatPercent(number))}</strong>
        </div>
        <div class="progress-track" aria-hidden="true">
          <span class="${escapeAttr(tone)}" style="width: ${width}%"></span>
        </div>
      </div>
    `;
  }

  function renderDebtBars(recovery) {
    const total = Math.max(Number(recovery?.totalPressureHours || 0), 0);
    const rows = [
      { label: "Current work", value: recovery?.currentHours, tone: "blue" },
      { label: "Carryover debt", value: recovery?.carryoverHours, tone: "warn" },
      { label: "Original debt", value: recovery?.originalDebtHours, tone: "risk" }
    ];
    return `
      <div class="debt-bars">
        ${rows.map(row => {
          const value = Math.max(Number(row.value || 0), 0);
          const width = total ? Math.max(2, Math.min(100, value / total * 100)) : 0;
          return `
            <div class="debt-bar-row">
              <span>${escapeHtml(row.label)}</span>
              <strong>${escapeHtml(formatHours(value))}</strong>
              <div class="progress-track" aria-hidden="true">
                <span class="${escapeAttr(row.tone)}" style="width: ${width}%"></span>
              </div>
            </div>
          `;
        }).join("")}
      </div>
    `;
  }

  function renderPlhSnapshot(plh) {
    const cycle = plh?.cycleStatus || {};
    const pacing = plh?.pacing || {};
    const recovery = plh?.recovery || {};
    const daily = plh?.daily || {};
    const pacingTone = toneForPacingStatus(pacing.status);
    return `
      <section class="plh-dashboard-panel">
        <div class="plh-header">
          <div>
            <h3 class="panel-title">Shop Pacing</h3>
            <p class="muted">${escapeHtml(cycle.label || "Current cycle")} - ${escapeHtml(formatDate(cycle.startDate))} to ${escapeHtml(formatDate(cycle.endDate))}</p>
          </div>
          <div class="chip-row">
            ${pill(pacing.status || "No signal", pacingTone)}
            ${pill(plh?.source || "Postgres", "blue")}
          </div>
        </div>
        <div class="plh-grid">
          <article class="plh-card pacing-card">
            <span>Cycle pacing</span>
            <strong>${escapeHtml(formatSignedHours(pacing.paceDeltaHours))}</strong>
            <small>${escapeHtml(formatSignedPercent(pacing.paceDeltaPct))} vs cycle progress</small>
            <div class="progress-stack">
              ${progressBar("Complete", pacing.completionPct, pacingTone)}
              ${progressBar("Cycle", pacing.cycleProgressPct, "blue")}
            </div>
          </article>
          <article class="plh-card">
            <span>Current load</span>
            <strong>${escapeHtml(formatHours(pacing.currentTotalLoadHours))}</strong>
            <small>${escapeHtml(formatHours(pacing.currentCompletedHours))} complete - ${escapeHtml(formatHours(pacing.currentRemainingHours))} remaining</small>
          </article>
          <article class="plh-card">
            <span>Cycle workdays</span>
            <strong>${escapeHtml(formatNumber(cycle.elapsedWorkday || 0))}/${escapeHtml(formatNumber(cycle.totalWorkdays || 0))}</strong>
            <small>${escapeHtml(formatNumber(cycle.remainingWorkdays || 0))} remaining</small>
          </article>
          <article class="plh-card">
            <span>Today</span>
            <strong>${escapeHtml(formatHours(daily.productiveHours))}</strong>
            <small>${escapeHtml(formatNumber(daily.workerCount))} workers - ${escapeHtml(formatNumber(daily.reviewRequiredCount))} reviews</small>
          </article>
        </div>
        <div class="debt-panel">
          <div>
            <h3 class="panel-title">Cycle Debt Hour Breakdown</h3>
            <p class="muted">${escapeHtml(formatHours(recovery.totalRecoveryDebtHours))} recovery debt - ${escapeHtml(formatHours(recovery.totalPressureHours))} total pressure</p>
          </div>
          ${renderDebtBars(recovery)}
        </div>
      </section>
    `;
  }

  function renderPhaseCycleBurnDown(plh) {
    const debt = plh?.debtTiers || {};
    const recovery = plh?.recovery || {};
    const diagnostics = plh?.diagnostics || {};
    const sourceLabel = diagnostics.phaseCycleLoadSource || debt.source || plh?.source || "missing PLH payload";
    const rows = debt.matrix || plh?.debtMatrix || [];
    const tiers = debt.tiers || recovery.tiers || {};
    const tierOrder = debt.tierOrder || ["current", "carryover", "original"];
    const visibleTiers = tierOrder
      .map(key => ({ key, ...(tiers[key] || {}) }))
      .filter(tier => tier.key && tiers[tier.key]);
    const visibleRows = rows.slice(0, 10);
    const hiddenCount = Math.max(rows.length - visibleRows.length, 0);
    const recoveryDebt = debt.totalRecoveryDebt ?? recovery.totalRecoveryDebtHours;
    const totalPressure = debt.totalPressure ?? recovery.totalPressureHours;
    return `
      <article class="panel visual-panel plh-reference-panel burn-panel">
        <div class="visual-head">
          <div>
            <h3 class="panel-title">Phase-Cycle Burn-Down</h3>
            <p class="muted">Phase work split by current cycle pressure, carryover cycle, and original recovery debt.</p>
          </div>
          <span class="section-tag">Phase Matrix</span>
        </div>
        <div class="burn-matrix-wrap">
          <table class="burn-matrix">
            <thead>
              <tr>
                <th>Phase</th>
                ${visibleTiers.map(tier => `<th>${escapeHtml(tier.shortLabel || tier.label || tier.key)}</th>`).join("")}
                <th>Total</th>
              </tr>
            </thead>
            <tbody>
              ${visibleRows.map(row => `
                <tr>
                  <td>${escapeHtml(phaseShortName(row.phaseName || row.phase))}</td>
                  ${visibleTiers.map(tier => matrixCell(row.tiers?.[tier.key] ?? row[tier.key])).join("")}
                  ${matrixCell(row.total ?? row.totalPressureHours)}
                </tr>
              `).join("") || `<tr><td colspan="${visibleTiers.length + 2}">No phase-cycle burn-down rows found yet. Source: ${escapeHtml(sourceLabel)}; PCL groups: ${escapeHtml(formatNumber(diagnostics.phaseCycleLoadGroupCount || 0))}; raw rows parsed: ${escapeHtml(formatNumber(diagnostics.rawPhaseCycleLoadParsedRowCount || 0))}/${escapeHtml(formatNumber(diagnostics.rawPhaseCycleLoadRowCount || 0))}; raw positive: ${escapeHtml(formatNumber(diagnostics.rawPhaseCycleLoadPositiveRowCount || 0))}.</td></tr>`}
            </tbody>
          </table>
        </div>
        <p class="matrix-meta">Recovery debt ${escapeHtml(formatHours(recoveryDebt))} excludes current-cycle work. Total pressure including current work is ${escapeHtml(formatHours(totalPressure))}.${hiddenCount ? ` ${escapeHtml(formatNumber(hiddenCount))} lower-pressure phase rows hidden.` : ""}</p>
      </article>
    `;
  }

  function renderScheduleAlignment(plh) {
    const alignment = plh?.scheduleAlignment || {};
    const currentCycleNumber = Number(alignment.currentCycleNumber || plh?.cycleStatus?.cycleNumber || 0);
    const rows = (alignment.rows || []).filter(row => Number(row.cycleNumber || 0) === currentCycleNumber);
    const phaseTotals = alignment.phaseTotals || [];
    const positionsByPhase = new Map();

    for (const row of rows) {
      const key = row.presentationPhaseName || row.phaseName || "Unassigned";
      const position = row.vin ? `VIN ${row.vin}` : (row.scheduleName || key);
      const prior = row.priorPhaseName
        ? `${row.priorCycleLabel || `C${Number(row.cycleNumber || 0) - 1}`} ${phaseShortName(row.priorPhaseName)} -> `
        : "";
      const label = `${position} (${prior}${row.cycleLabel || ""} ${phaseShortName(row.phaseName)})`;
      if (!positionsByPhase.has(key)) positionsByPhase.set(key, []);
      positionsByPhase.get(key).push(label);
    }

    return `
      <article class="panel visual-panel schedule-alignment-panel">
        <div class="visual-head">
          <div>
            <h3 class="panel-title">Production / Asana Mirror Check</h3>
            <p class="muted">Current schedule positions from Postgres, summed against linked Rev1 task instances and mirrored Asana rows.</p>
          </div>
          <span class="section-tag">Schedule Proof</span>
        </div>
        <div class="alignment-table-wrap">
          <table class="alignment-table">
            <thead>
              <tr>
                <th>Phase</th>
                <th>Current Position</th>
                <th>Tasks</th>
                <th>Mirror Hours</th>
                <th>Pace Bucket</th>
                <th>Off-Schedule Load</th>
                <th>Delta</th>
              </tr>
            </thead>
            <tbody>
              ${phaseTotals.map(row => {
                const totalDelta = Number(row.mirrorVsPhaseCycleTotalDeltaHours || 0);
                const doneDelta = Number(row.mirrorVsPhaseCycleCompletedDeltaHours || 0);
                const deltaClass = Math.abs(totalDelta) > 0.05 || Math.abs(doneDelta) > 0.05 ? "warn" : "ok";
                const positions = positionsByPhase.get(row.phaseName) || row.vins?.map(vin => `VIN ${vin}`) || [];
                const extraSamples = (row.extraTaskSamples || [])
                  .slice(0, 3)
                  .map(task => task?.name || task?.gid || "")
                  .filter(Boolean)
                  .join("; ");
                return `
                  <tr>
                    <td><strong>${escapeHtml(phaseShortName(row.phaseName))}</strong></td>
                    <td>${escapeHtml(positions.join(", ") || "No VIN position")}</td>
                    <td>${escapeHtml(formatNumber(row.rev1TaskCount))}/${escapeHtml(formatNumber(row.linkedTaskCount))} linked<br><small>${escapeHtml(formatNumber(row.asanaMirrorCount))} mirrored</small></td>
                    <td>${escapeHtml(formatHours(row.mirrorCompletedHours))} done<br><small>${escapeHtml(formatHours(row.mirrorTotalHours))} total</small></td>
                    <td>${escapeHtml(formatHours(row.phaseCycleCompletedHours))} done<br><small>${escapeHtml(formatHours(row.phaseCycleTotalHours))} total</small></td>
                    <td>${escapeHtml(formatHours(row.extraCompletedHours))} done<br><small>${escapeHtml(formatNumber(row.extraTaskCount))} tasks${extraSamples ? ` - ${escapeHtml(extraSamples)}` : ""}</small></td>
                    <td class="${escapeAttr(deltaClass)}">${escapeHtml(formatSignedHours(totalDelta))} total<br><small>${escapeHtml(formatSignedHours(doneDelta))} done</small></td>
                  </tr>
                `;
              }).join("") || `<tr><td colspan="7">No current-cycle production alignment rows found.</td></tr>`}
            </tbody>
          </table>
        </div>
      </article>
    `;
  }

  function renderPhasePaceProjection(plh) {
    const diagnostics = plh?.diagnostics || {};
    const sourceLabel = diagnostics.currentCyclePacingSource || diagnostics.phaseCycleLoadSource || plh?.debtTiers?.source || plh?.source || "missing PLH payload";
    const rows = plh?.phasePacing || [];
    const cycle = plh?.cycleStatus || {};
    const debt = plh?.debtTiers || {};
    const cycleProgress = Number(debt.cycleProgressPct ?? cycle.progressPct);
    const totalWorkdays = Number(debt.totalWorkdays ?? cycle.totalWorkdays);
    const remainingWorkdays = Number(debt.remainingWorkdays ?? cycle.remainingWorkdays);
    const elapsedWorkdays = Number.isFinite(cycleProgress) && cycleProgress > 0 && Number.isFinite(totalWorkdays)
      ? totalWorkdays * (cycleProgress / 100)
      : Number(cycle.elapsedWorkday || 0);
    const cycleLabel = debt.currentCycle || cycle.label || "Current";
    const cycleDates = [cycle.startDate, cycle.endDate].filter(Boolean).map(formatDate).join(" - ");
    const elapsedDay = Number(cycle.elapsedWorkday || elapsedWorkdays || 0);
    const cycleDays = Number.isFinite(totalWorkdays) && totalWorkdays > 0 ? Math.round(totalWorkdays) : 10;
    const cycleMeta = [
      { label: "Cycle", value: cycleLabel },
      { label: "Day", value: Number.isFinite(totalWorkdays) && totalWorkdays > 0 ? `${formatNumber(Math.round(elapsedDay))}/${formatNumber(cycleDays)}` : "n/a" },
      { label: "Cycle Days", value: Number.isFinite(totalWorkdays) && totalWorkdays > 0 ? `${formatNumber(cycleDays)} workdays` : "n/a" },
      { label: "Remaining", value: Number.isFinite(remainingWorkdays) ? `${formatNumber(remainingWorkdays)} days` : "n/a" },
      { label: "Progress", value: formatPercent(cycleProgress) }
    ];
    return `
      <article class="panel visual-panel plh-reference-panel pace-panel">
        <div class="visual-head">
          <div>
            <h3 class="panel-title">Phase Pace Projection</h3>
            <p class="muted">${escapeHtml(cycleLabel)}${cycleDates ? ` - ${escapeHtml(cycleDates)}` : ""}. Pace is projected against the current cycle's workday count.</p>
          </div>
          <span class="section-tag">Shop Pace</span>
        </div>
        <div class="pace-context" aria-label="Cycle pace context">
          ${cycleMeta.map(item => `
            <div class="pace-context-item">
              <span>${escapeHtml(item.label)}</span>
              <strong>${escapeHtml(item.value)}</strong>
            </div>
          `).join("")}
        </div>
        ${rows.length ? renderCycleEfficiencyGauges(rows, cycleProgress) : ""}
        <div class="phase-pace-list">
          ${rows.map(row => {
            const truePace = row.truePace || {};
            const targetProgress = Number(row.trueCycleProgressPct ?? row.cycleProgressPct ?? cycleProgress);
            const status = computedPhaseStatus(row, cycleProgress);
            const paceSignal = phasePaceSignal(row, cycleProgress);
            const paceSignalTone = paceSignal === "Behind Pace" ? "warn" : "good";
            const showPaceSignal = status !== "Queued" && status !== "Complete";
            const tone = toneForPacingStatus(status);
            const completed = Number(row.completedHours || 0);
            const remaining = Number(row.remainingHours || 0);
            const totalLoad = Number(row.totalLoadHours || completed + remaining || 0);
            const workerCount = Number(row.workerCount || 0);
            const hoursPerWorker = workerCount > 0 ? remaining / workerCount : null;
            const capacityHours = Number(row.capacityHours || 0);
            const trueRemainingWorkdays = Number(truePace.remainingWorkdays ?? remainingWorkdays);
            const trueElapsedWorkdays = Number(truePace.elapsedWorkdays ?? elapsedWorkdays);
            const trueTotalWorkdays = Number(truePace.totalWorkdays || cycleDays);
            const idealDailyCapacity = Number.isFinite(trueRemainingWorkdays) && trueRemainingWorkdays > 0
              ? capacityHours / trueRemainingWorkdays
              : null;
            const idealWorkdays = idealDailyCapacity && idealDailyCapacity > 0 ? remaining / idealDailyCapacity : null;
            const dailyPace = trueElapsedWorkdays && completed > 0 ? completed / trueElapsedWorkdays : null;
            const projectedWorkdays = dailyPace && dailyPace > 0 ? remaining / dailyPace : null;
            const progress = clamp(row.completionPct, 0, 100).toFixed(1);
            const expectedDone = Number(row.expectedCompletedHours);
            const paceDelta = Number(row.paceDeltaHours);
            const capacityDelta = Number(row.capacityDeltaSignedHours ?? row.capacityDeltaHours);
            const capacityLabel = row.capacityLabel || (Number.isFinite(capacityDelta) ? (capacityDelta >= 0 ? "Cushion" : "Gap") : "Capacity");
            const capacityDeltaText = Number.isFinite(capacityDelta) ? formatHours(Math.abs(capacityDelta)) : "n/a";
            const shiftChip = truePaceChip(row);
            const detailItems = [
              ["Load", formatHours(totalLoad)],
              ["Done", formatHours(completed)],
              ["Open", formatHours(remaining)],
              ["Capacity", formatHours(capacityHours)],
              ["Expected", Number.isFinite(expectedDone) ? formatHours(expectedDone) : "n/a"],
              ["Delta", Number.isFinite(paceDelta) ? formatSignedHours(paceDelta) : "n/a"],
              ["True target", Number.isFinite(targetProgress) ? formatPercent(targetProgress) : "n/a"],
              ["Cycle target", formatPercent(cycleProgress)]
            ];
            return `
              <div class="pace-row ${tone}">
                <div class="pace-phase">${escapeHtml(phaseShortName(row.phaseName || row.phase))}</div>
                <div class="pace-copy">
                  <div class="pace-status-line">
                    <strong>${escapeHtml(status)}</strong>
                    ${showPaceSignal ? `<span class="pace-signal-chip ${escapeAttr(paceSignalTone)}">${escapeHtml(paceSignal)}</span>` : ""}
                    ${shiftChip ? `<span class="pace-shift-chip">${escapeHtml(shiftChip)}</span>` : ""}
                  </div>
                  <small>${escapeHtml(formatHours(remaining))} remaining / ${escapeHtml(formatNumber(workerCount))} worker${workerCount === 1 ? "" : "s"} = ${escapeHtml(hoursPerWorker === null ? "--" : formatHours(hoursPerWorker))} per worker</small>
                  <small>ideal ${escapeHtml(formatWorkdays(idealWorkdays))} | current pace ${escapeHtml(formatWorkdays(projectedWorkdays))}${truePace.hasOverride ? ` | true window ${escapeHtml(formatNumber(trueElapsedWorkdays))}/${escapeHtml(formatNumber(trueTotalWorkdays))} days` : ""}</small>
                  <div class="pace-detail-grid">
                    ${detailItems.map(([label, value]) => `
                      <span><em>${escapeHtml(label)}</em>${escapeHtml(value)}</span>
                    `).join("")}
                  </div>
                </div>
                <div class="pace-meter">
                  <div class="pace-meter-track">
                    <span class="pace-meter-fill ${escapeAttr(tone)}" style="width: ${progress}%"></span>
                  </div>
                  <small>${escapeHtml(formatPercent(row.completionPct))} / ${escapeHtml(formatPercent(targetProgress))}</small>
                  <small>${escapeHtml(capacityLabel)}: ${escapeHtml(capacityDeltaText)}</small>
                </div>
                ${renderPaceSparkline({
                  totalLoad,
                  completed,
                  remaining,
                  workerCount,
                  currentDailyPace: dailyPace,
                  totalWorkdays: cycleDays,
                  elapsedWorkdays,
                  truePace,
                  dropDeadStart: row.dropDeadStart || truePace.dropDeadStart
                })}
              </div>
            `;
          }).join("") || `<div class="notice visual-empty">No Hawley current-cycle phase load rows found yet. Current-cycle load rows: ${escapeHtml(formatNumber(diagnostics.currentCycleLoadRowCount || 0))}; source: ${escapeHtml(sourceLabel)}.</div>`}
        </div>
      </article>
    `;
  }

  function renderLiveCapacitySurface(plh) {
    const diagnostics = plh?.diagnostics || {};
    const rows = plh?.phasePacing || [];
    const cycleProgress = plh?.debtTiers?.cycleProgressPct ?? plh?.cycleStatus?.progressPct;
    const headers = ["Phase", "Status", "Remaining", "Capacity", "Gap / Cushion", "Complete", "Cycle"];
    return `
      <article class="panel visual-panel plh-reference-panel capacity-panel">
        <div class="visual-head">
          <div>
            <h3 class="panel-title">Live Capacity Surface</h3>
            <p class="muted">Current phase capacity and remaining-work signal from Hawley's Postgres read model.</p>
          </div>
          <span class="section-tag">Tracker Surface</span>
        </div>
        <div class="surface-grid">
          ${headers.map(label => `<div class="surface-head">${escapeHtml(label)}</div>`).join("")}
          ${rows.flatMap(row => {
            const status = computedPhaseStatus(row, cycleProgress);
            const tone = surfaceTone(status);
            return [
              `<div class="surface-label">${escapeHtml(phaseShortName(row.phaseName || row.phase))}</div>`,
              `<div class="surface-cell ${tone}"><span class="surface-value">${escapeHtml(status)}</span></div>`,
              `<div class="surface-cell ${tone}"><span class="surface-value">${escapeHtml(formatHoursPrecise(row.remainingHours))}</span></div>`,
              `<div class="surface-cell ${tone}"><span class="surface-value">${escapeHtml(formatHoursPrecise(row.capacityHours))}</span></div>`,
              `<div class="surface-cell ${tone}"><span class="surface-value">${escapeHtml(row.capacityLabel || "Gap")}: ${escapeHtml(formatHoursPrecise(row.capacityDeltaHours))}</span></div>`,
              `<div class="surface-cell ${tone}"><span class="surface-value">${escapeHtml(formatPercent(row.completionPct))}</span></div>`,
              `<div class="surface-cell ${tone}"><span class="surface-value">${escapeHtml(formatPercent(row.cyclePct ?? row.cycleProgressPct ?? cycleProgress))}</span><span class="surface-note">${escapeHtml(formatNumber(row.workerCount || 0))} worker${Number(row.workerCount || 0) === 1 ? "" : "s"}</span></div>`
            ];
          }).join("") || `<div class="notice surface-empty visual-empty">No live capacity rows found from Hawley current-cycle phase load yet. Capacity phase groups: ${escapeHtml(formatNumber(diagnostics.capacityPresentationPhaseCount || 0))}; current-cycle load rows: ${escapeHtml(formatNumber(diagnostics.currentCycleLoadRowCount || 0))}.</div>`}
        </div>
      </article>
    `;
  }

  function renderPlhVisuals(plh) {
    return `
      <section class="plh-visual-grid">
        ${renderPhasePaceProjection(plh)}
        ${renderPhaseCycleBurnDown(plh)}
      </section>
    `;
  }

  function renderSourceRuns(latestRuns) {
    return `
      <div class="panel-body table-wrap">
        <table class="table">
          <thead><tr><th>Job</th><th>Status</th><th>Ended</th><th>Read</th><th>Written</th><th>Errors</th></tr></thead>
          <tbody>
            ${latestRuns.map(row => `
              <tr>
                <td>${escapeHtml(row.job_name)}</td>
                <td>${pill(row.status || "unknown", row.status === "success" ? "good" : "warn")}</td>
                <td>${escapeHtml(row.ended_at ? new Date(row.ended_at).toLocaleString() : "")}</td>
                <td>${formatNumber(row.records_read)}</td>
                <td>${formatNumber(row.records_written)}</td>
                <td>${formatNumber(row.error_count)}</td>
              </tr>
            `).join("") || `<tr><td colspan="6">No runs.</td></tr>`}
          </tbody>
        </table>
      </div>
    `;
  }

  function renderTruePaceControls(plh) {
    const truePace = plh?.truePace || {};
    const phases = truePace.phases || [];
    const cycleNumber = truePace.cycleNumber || plh?.cycleStatus?.cycleNumber || "";
    const minDate = truePace.cycleStartDate || plh?.cycleStatus?.startDate || "";
    const maxDate = truePace.cycleEndDate || plh?.cycleStatus?.endDate || "";
    return `
      <article class="panel config-inner-panel true-pace-panel">
        <div class="panel-header">
          <div>
            <h3 class="panel-title">True Pace Starts</h3>
            <p class="muted">Admin pacing overlay by dashboard phase label. This changes pace math only; task data stays untouched.</p>
          </div>
          <span class="pill ${Number(truePace.overrideCount || 0) ? "warn" : "good"}">${formatNumber(truePace.overrideCount || 0)} shifted</span>
        </div>
        <div class="panel-body table-wrap">
          <table class="table true-pace-table">
            <thead>
              <tr>
                <th>Phase Label</th>
                <th>Default</th>
                <th>Last Safe Start</th>
                <th>True Start</th>
                <th>Mode</th>
                <th>Shift</th>
                <th>Note</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              ${phases.map(row => {
                const trueStart = row.trueStartDate || row.defaultStartDate || minDate;
                const dropDead = row.dropDeadStart || {};
                const isJustInTime = row.startMode === "just_in_time";
                const shiftText = row.hasOverride
                  ? `${row.shiftWorkdays > 0 ? "+" : ""}${formatNumber(row.shiftWorkdays || 0)} workdays`
                  : "Default";
                return `
                  <tr data-true-pace-row data-cycle-number="${escapeAttr(cycleNumber)}" data-phase-label="${escapeAttr(row.phaseLabel)}" data-drop-dead-date="${escapeAttr(dropDead.date || "")}">
                    <td>
                      <strong>${escapeHtml(row.phaseLabel)}</strong>
                      ${row.hasOverride ? `<br><small>${escapeHtml(truePaceChip({ truePace: row }))}</small>` : ""}
                    </td>
                    <td>${escapeHtml(formatDate(row.defaultStartDate))}</td>
                    <td>
                      <strong>${escapeHtml(dropDead.feasible ? formatDate(dropDead.date) : "Before cycle")}</strong>
                      <br><small>${escapeHtml(dropDead.requiredWorkdays ? `${formatNumber(dropDead.requiredWorkdays)} workdays required` : dropDead.reason || "No signal")}</small>
                    </td>
                    <td>
                      <input class="table-input" type="date" data-true-pace-date min="${escapeAttr(minDate)}" max="${escapeAttr(maxDate)}" value="${escapeAttr(trueStart)}" />
                    </td>
                    <td>
                      <button class="btn ${isJustInTime ? "primary" : "ghost"} compact" type="button" data-action="true-pace-jit" ${dropDead.feasible && dropDead.date ? "" : "disabled"}>${isJustInTime ? "JIT on" : "Use JIT"}</button>
                    </td>
                    <td>${escapeHtml(shiftText)}</td>
                    <td>
                      <input class="table-input" type="text" data-true-pace-note value="${escapeAttr(row.note || "")}" placeholder="Reason" />
                    </td>
                    <td class="true-pace-actions">
                      <button class="btn primary compact" type="button" data-action="true-pace-save">Save</button>
                      <button class="btn ghost compact" type="button" data-action="true-pace-reset" ${row.hasOverride ? "" : "disabled"}>Reset</button>
                    </td>
                  </tr>
                `;
              }).join("") || `<tr><td colspan="8">No current phase labels available for this cycle.</td></tr>`}
            </tbody>
          </table>
        </div>
      </article>
    `;
  }

  function renderConfigurationDrawer(plh, latestRuns) {
    const diagnostics = plh?.diagnostics || {};
    return `
      <details class="config-drawer" ${state.configurationOpen ? "open" : ""}>
        <summary>
          <span>
            <strong>Configuration</strong>
            <small>${escapeHtml(diagnostics.currentCyclePacingSource || "source checks")}</small>
          </span>
          <span class="section-tag">Open</span>
        </summary>
        <div class="config-drawer-body">
          ${renderCapacityRecommendationControls(plh)}
          ${renderTimeStudyReportControl()}
          ${renderTruePaceControls(plh)}
          ${renderScheduleAlignment(plh)}
          <article class="panel config-inner-panel">
            <div class="panel-header">
              <h3 class="panel-title">Source Runs</h3>
            </div>
            ${renderSourceRuns(latestRuns)}
          </article>
        </div>
      </details>
    `;
  }

  function renderTimeStudyReportControl() {
    return `
      <article class="panel config-inner-panel">
        <div class="panel-header">
          <div>
            <h3 class="panel-title">Task Time Studies</h3>
            <p class="muted">Download observed study laps from the last 90 days. Manual entries are labeled separately from live worker laps.</p>
          </div>
          <a class="btn ghost" href="/api/admin/time-studies/report">Download CSV</a>
        </div>
      </article>`;
  }

  function renderCapacityRecommendationControls(plh) {
    const phases = plh?.phasePacing || [];
    const workers = state.dashboard?.capacityWorkers || [];
    const preview = state.capacityPreview;
    const pace = preview?.pacePreview;
    const stagedWorkers = state.capacityPlanIds.length;
    const selectedPhase = state.capacityPhase || phases[0]?.phaseName || "";
    const selectedPhaseKey = capacityPhaseKey(selectedPhase);
    const eligibleWorkers = workers.map(worker => {
      const sourcePhase = phases.find(row => capacityPhaseKey(row.phaseName) === capacityPhaseKey(worker.home_section_column));
      const bankHours = Math.max(0, Number(worker.capacity_bank_remaining_hours || 0));
      const sourceCushion = Math.max(0, Number(sourcePhase?.capacityDeltaSignedHours || 0));
      return { ...worker, sourcePhase, bankHours, sourceCushion, transferableHours: Math.min(bankHours, sourceCushion) };
    }).filter(worker => capacityPhaseKey(worker.home_section_column) !== selectedPhaseKey && worker.transferableHours >= 0.25);
    if (state.capacityWorker && !eligibleWorkers.some(worker => worker.workforce_record_id === state.capacityWorker)) state.capacityWorker = "";
    return `
      <article class="panel config-inner-panel capacity-planner">
        <div class="panel-header">
          <div><h3 class="panel-title">Capacity Recommendation</h3><p class="muted">Preview qualified task moves before changing the live Asana schedule.</p></div>
          ${preview ? pill(preview.status === "committed" ? "Committed" : "Read-only preview", preview.status === "committed" ? "good" : "warn") : ""}
        </div>
        <div class="panel-body">
          <div class="capacity-controls">
            <label class="field"><span>Phase</span><select data-capacity-phase>${phases.map(row => `<option value="${escapeAttr(row.phaseName)}" ${row.phaseName === selectedPhase ? "selected" : ""}>${escapeHtml(row.phaseName)} · ${escapeHtml(row.capacityLabel)} ${formatHours(row.capacityDeltaHours)}</option>`).join("")}</select></label>
            <label class="field"><span>Worker</span><select data-capacity-worker><option value="">Automatic recommendation</option>${eligibleWorkers.map(worker => `<option value="${escapeAttr(worker.workforce_record_id)}" ${state.capacityWorker === worker.workforce_record_id ? "selected" : ""}>${escapeHtml(worker.worker_name)} · ${escapeHtml(worker.home_section_column || "No home phase")} · ${formatHours(worker.transferableHours)} safe</option>`).join("")}</select><small>${eligibleWorkers.length ? `${formatNumber(eligibleWorkers.length)} workers have bank and source-phase cushion.` : "No workers currently have safe transferable capacity."}</small></label>
            <label class="field"><span>Hours to ease</span><input data-capacity-hours type="number" min="0.25" max="80" step="0.25" value="${escapeAttr(state.capacityHours)}" placeholder="Auto from remaining gap" /><small>Approximate task hours to move. Blank uses the current unstaged gap.</small></label>
            <button class="btn primary" type="button" data-action="capacity-preview" ${state.capacityLoading || !phases.length || !eligibleWorkers.length ? "disabled" : ""}>${state.capacityLoading ? "Building preview…" : "Generate preview"}</button>
          </div>
          ${stagedWorkers ? `<div class="notice good"><strong>Plan in progress:</strong> ${formatNumber(stagedWorkers)} worker${stagedWorkers === 1 ? "" : "s"} staged${state.capacityPlanRemainingGapHours !== null ? ` · ${formatHours(state.capacityPlanRemainingGapHours)} still to ease` : ""}. The next worker is capped at that remainder. <button class="btn ghost" type="button" data-action="capacity-clear-plan">Clear staged plan</button></div>` : ""}
          ${renderStagedCapacitySchedule()}
          ${state.capacityMessage ? `<div class="notice ${state.capacityMessage.toLowerCase().includes("could") || state.capacityMessage.toLowerCase().includes("stale") ? "risk" : ""}">${escapeHtml(state.capacityMessage)}</div>` : ""}
          ${preview ? `
            ${preview.selectionMode === "manager_selected" && !(preview.actions || []).some(action => Number(action.completionCount || 0) > 0) ? `<div class="notice risk"><strong>Manager override:</strong> ${escapeHtml(preview.targetWorker?.name || "Selected worker")} has no prior completion evidence for these tasks. Review the declared skill and task list before committing.</div>` : ""}
            ${renderCapacityFlowStory(preview)}
            ${renderCapacityPreviewSparkline(pace, plh?.cycleStatus, preview)}
            <div class="table-scroll"><table class="data-table capacity-task-table"><thead><tr><th>Keep</th><th>Task</th><th>Current</th><th>Proposed</th><th>Hours</th><th>Skill evidence</th></tr></thead><tbody>
              ${(preview.actions || []).map(action => `<tr><td><input type="checkbox" data-capacity-task-select data-action-id="${escapeAttr(action.actionId)}" ${state.capacitySelectedActionIds.includes(action.actionId) ? "checked" : ""} aria-label="Keep ${escapeAttr(action.taskName)} in plan" /></td><td><strong>${escapeHtml(action.taskName)}</strong></td><td>${escapeHtml(action.previousWorkerName || action.previousWorkerEmail || "Unassigned")}</td><td>${escapeHtml(action.targetWorkerName)}</td><td>${formatHours(action.estimatedHours)}</td><td><span class="skill-dot">${escapeHtml(action.requiredSkillLevel ?? "—")}</span> ${escapeHtml(action.capabilityReason)}</td></tr>`).join("")}
            </tbody></table></div>
            <div class="capacity-commit-row"><small>Preview expires ${escapeHtml(new Date(preview.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))}. Commit rechecks every live assignee first.</small><div class="inline-actions"><button class="btn ghost" type="button" data-action="capacity-discard">Discard current preview</button><button class="btn ghost" type="button" data-action="capacity-add-worker" ${state.capacityLoading || !state.capacitySelectedActionIds.length ? "disabled" : ""}>Keep tasks &amp; add worker</button><button class="btn primary" type="button" data-action="capacity-commit" ${state.capacityLoading || preview.status !== "preview" || !state.capacitySelectedActionIds.length ? "disabled" : ""}>Commit ${stagedWorkers ? "combined " : ""}plan</button></div></div>
          ` : `<div class="notice">Choose a phase to generate a deterministic pace and task reassignment preview. Nothing changes until Commit is selected.${stagedWorkers ? " Select the next worker and generate their task list for the remaining gap." : ""}</div>`}
        </div>
      </article>`;
  }

  function renderStagedCapacitySchedule() {
    const plans = state.capacityStagedPlans || [];
    if (!plans.length) return "";
    const tasks = plans.flatMap(plan => plan.actions || []);
    const hours = tasks.reduce((sum, action) => sum + Number(action.estimatedHours || 0), 0);
    return `
      <details class="capacity-staged-schedule">
        <summary><strong>Staged schedule</strong><span>${formatNumber(plans.length)} worker${plans.length === 1 ? "" : "s"} · ${formatNumber(tasks.length)} task${tasks.length === 1 ? "" : "s"} · ${formatHours(hours)}</span></summary>
        <p class="muted">These are staged only. They are not reassigned in Asana until the combined plan is committed.</p>
        ${plans.map(plan => {
          const planHours = (plan.actions || []).reduce((sum, action) => sum + Number(action.estimatedHours || 0), 0);
          return `<section class="capacity-staged-worker"><header><strong>${escapeHtml(plan.workerName || "Worker")}</strong><span>${escapeHtml(plan.homePhase || "No home phase")} → ${escapeHtml(plan.phaseLabel || "Destination")} · ${formatHours(planHours)}</span></header><ul>${(plan.actions || []).map(action => `<li><strong>${escapeHtml(action.taskName)}</strong><span>${escapeHtml(action.previousWorkerName || action.previousWorkerEmail || "Unassigned")} → ${escapeHtml(action.targetWorkerName || plan.workerName || "Worker")} · ${formatHours(action.estimatedHours)}</span></li>`).join("")}</ul></section>`;
        }).join("")}
      </details>`;
  }

  function renderCapacityFlowStory(preview) {
    const pace = preview?.pacePreview || {};
    const target = preview?.targetWorker || {};
    const source = pace.sourcePhase;
    const priorOwners = [...new Set((preview.actions || []).map(action => action.previousWorkerName || action.previousWorkerEmail || "Unassigned"))];
    const ownerText = priorOwners.length > 2 ? `${priorOwners.slice(0, 2).join(", ")} +${priorOwners.length - 2}` : priorOwners.join(", ");
    const sourceLabel = source?.phaseLabel || target.homePhase || preview.phaseLabel;
    const sourceBefore = source ? formatSignedHours(source.beforeDeltaHours) : "same phase";
    const sourceAfter = source ? formatSignedHours(source.afterDeltaHours) : "unchanged";
    const sourceState = source && Number(source.beforeDeltaHours) >= 0 ? "cushion" : "gap";
    const destinationState = Number(pace.afterDeltaHours) >= 0 ? "cushion" : "gap";
    return `
      <div class="capacity-flow-story" aria-label="Capacity transfer story">
        <div class="capacity-flow-node source">
          <span>Capacity comes from</span>
          <strong>${escapeHtml(sourceLabel || "Worker bank")}</strong>
          <div class="capacity-flow-metrics">
            <span><em>Open load</em><b>${source ? formatHours(source.remainingHours) : "—"}</b></span>
            <span><em>Capacity before</em><b>${source ? formatHours(source.beforeCapacityHours) : "—"}</b></span>
            <span><em>${escapeHtml(sourceState)}</em><b>${sourceBefore}</b></span>
          </div>
          <small>After transfer: ${source ? `${formatHours(source.afterCapacityHours)} capacity · ${sourceAfter} ${sourceAfter.startsWith("-") ? "gap" : "cushion"}` : "capacity unchanged"}</small>
        </div>
        <div class="capacity-flow-person">
          <span>Float</span>
          <strong>${escapeHtml(target.name || "—")}</strong>
          <small>${formatHours(target.availableHours)} bank</small>
        </div>
        <div class="capacity-flow-arrow">
          <span>${formatHours(preview.recommendedHours)}</span>
          <i></i>
          <small class="capacity-task-count"><i aria-hidden="true"><b></b><b></b><b></b></i>${formatNumber(preview.actions?.length)} task${Number(preview.actions?.length) === 1 ? "" : "s"}</small>
        </div>
        <div class="capacity-flow-node destination">
          <span>Capacity goes to</span>
          <strong>${escapeHtml(preview.phaseLabel)}</strong>
          <div class="capacity-flow-metrics">
            <span><em>Open load</em><b>${formatHours(pace.remainingHours)}</b></span>
            <span><em>Capacity before</em><b>${formatHours(pace.beforeCapacityHours)}</b></span>
            <span><em>${escapeHtml(destinationState)}</em><b>${formatSignedHours(pace.afterDeltaHours)}</b></span>
          </div>
          <small>After transfer: ${formatHours(pace.afterCapacityHours)} capacity · ${formatSignedHours(pace.beforeDeltaHours)} → ${formatSignedHours(pace.afterDeltaHours)}</small>
        </div>
        <div class="capacity-flow-assignment"><span>Task ownership</span><strong>${escapeHtml(ownerText || "Unassigned")} → ${escapeHtml(target.name || "—")}</strong></div>
      </div>`;
  }

  function renderCapacityPreviewSparkline(pace, cycleStatus, preview = {}) {
    if (!pace) return "";
    const days = Math.max(1, Number(cycleStatus?.remainingWorkdays || 1));
    const load = Math.max(0, Number(pace.remainingHours || 0));
    const beforeCapacity = Math.max(0, Number(pace.beforeCapacityHours || 0));
    const afterCapacity = Math.max(0, Number(pace.afterCapacityHours || 0));
    const stagedTaskCount = Number(preview.lockedTaskCount || 0);
    const beforeLabel = stagedTaskCount ? "After staged work" : "Current";
    const afterLabel = stagedTaskCount ? "After this preview" : "Projected";
    const scale = Math.max(load, beforeCapacity, afterCapacity, 1);
    const loadPct = clamp(load / scale * 100, 0, 100);
    const bar = (label, capacity, delta, tone) => {
      const capacityPct = clamp(Math.min(capacity, load) / scale * 100, 0, 100);
      const cushionPct = clamp(Math.max(capacity - load, 0) / scale * 100, 0, 100);
      const gapPct = clamp(Math.max(load - capacity, 0) / scale * 100, 0, 100);
      const result = delta >= 0 ? `${formatHours(delta)} cushion` : `${formatHours(Math.abs(delta))} gap`;
      return `<div class="capacity-balance-row ${tone}">
        <div class="capacity-balance-label"><strong>${escapeHtml(label)}</strong><span>${formatHours(capacity)} capacity</span></div>
        <div class="capacity-balance-track">
          <div class="capacity-balance-load" style="width:${loadPct.toFixed(2)}%"></div>
          <div class="capacity-balance-fill" style="width:${capacityPct.toFixed(2)}%"></div>
          ${gapPct ? `<div class="capacity-balance-gap" style="left:${capacityPct.toFixed(2)}%;width:${gapPct.toFixed(2)}%"></div>` : ""}
          ${cushionPct ? `<div class="capacity-balance-cushion" style="left:${loadPct.toFixed(2)}%;width:${cushionPct.toFixed(2)}%"></div>` : ""}
          <i class="capacity-load-marker" style="left:${loadPct.toFixed(2)}%"></i>
        </div>
        <div class="capacity-balance-result ${delta >= 0 ? "good" : "risk-text"}">${escapeHtml(result)}</div>
      </div>`;
    };
    return `
      <div class="capacity-preview-spark" title="Compares required open load with capacity before and after the proposed reassignment.">
        <div class="capacity-spark-heading"><strong>${escapeHtml(pace.phaseLabel)} load versus capacity</strong><span>${formatHours(load)} open load · ${formatNumber(days)} workdays remaining</span></div>
        <div class="capacity-balance-scale"><span>0h</span><span class="load-key">Required load ${formatHours(load)}</span><span>${formatHours(scale)}</span></div>
        ${bar(beforeLabel, beforeCapacity, Number(pace.beforeDeltaHours || 0), "current")}
        ${bar(afterLabel, afterCapacity, Number(pace.afterDeltaHours || 0), "projected")}
        <div class="capacity-balance-legend"><span><i class="key capacity"></i>Covered by capacity</span><span><i class="key gap"></i>Uncovered gap</span><span><i class="key cushion"></i>Extra cushion</span></div>
        ${pace.sourcePhase ? `<div class="capacity-source-impact"><strong>Tradeoff</strong><span>${escapeHtml(pace.sourcePhase.phaseLabel)} moves from ${formatSignedHours(pace.sourcePhase.beforeDeltaHours)} to ${formatSignedHours(pace.sourcePhase.afterDeltaHours)} gap/cushion.</span></div>` : `<div class="capacity-source-impact"><strong>Internal rebalance</strong><span>Total phase capacity stays the same; the task load is redistributed between workers.</span></div>`}
      </div>`;
  }

  function renderDashboard() {
    const latestRuns = state.dashboard?.latestRuns || [];
    const plh = state.dashboard?.plh || {};
    const build = state.dashboard?.build || {};
    const buildLabel = build.label
      ? ` - ${build.label}${build.commit ? ` (${String(build.commit).slice(0, 7)})` : ""}`
      : "";
    return `
      <div class="content-stack">
        <section>
          <h2 class="section-title">Dashboard</h2>
          <p class="muted">Checked ${escapeHtml(new Date(state.dashboard?.checkedAt || Date.now()).toLocaleString())}${escapeHtml(buildLabel)}</p>
        </section>
        ${state.dashboard && !state.dashboard.plh ? `<div class="notice risk">The admin API response did not include the PLH payload. Server build: ${escapeHtml(build.label || "unknown")}.</div>` : ""}
        ${state.dashboardMessage ? `<div class="notice">${escapeHtml(state.dashboardMessage)}</div>` : ""}
        ${renderPlhVisuals(plh)}
        ${renderConfigurationDrawer(plh, latestRuns)}
      </div>
    `;
  }

  function renderProjectCreator() {
    const project = state.project || {};
    const cycles = project.cycles || [];
    const scheduleRows = project.scheduleRows || [];
    const vinChoices = project.vinChoices || [];
    const preview = project.preview || null;
    const projectType = project.projectType || state.projectType || "VIN";
    const isVinProject = projectType === "VIN";
    const selectedVin = String(project.selectedVin || state.selectedVin || "");
    const projectName = state.projectName || preview?.projectName || "";
    const latestRun = (project.creationRuns || [])[0] || null;
    return `
      <div class="content-stack" id="project-creator">
        <section>
          <h2 class="section-title">Project Creator</h2>
          <div class="chip-row">
            ${pill(project.projectCreateEnabled ? "Write enabled" : "Preview mode", project.projectCreateEnabled ? "good" : "warn")}
            ${pill(projectType, "good")}
            ${project.selectedCycleKey || project.selectedCycleNumber ? pill(project.selectedCycleKey || `C${project.selectedCycleNumber}`, "good") : ""}
            ${selectedVin ? pill(`VIN ${selectedVin}`, "blue") : ""}
            ${state.projectLoading ? pill("Loading", "warn") : ""}
          </div>
          ${state.createMessage && !preview ? `<div class="notice risk" style="margin-top: 12px;">${escapeHtml(state.createMessage)}</div>` : ""}
          ${latestRun?.status === "failed" ? `<div class="notice risk-text" style="margin-top: 12px;"><strong>Latest create failed: ${escapeHtml(latestRun.project_name || "Unnamed project")}</strong><br>${escapeHtml(latestRun.error_message || "No failure detail was recorded.")}<div class="inline-actions" style="margin-top: 10px;"><button class="btn" type="button" data-action="cleanup-project-run" data-delete-asana="${latestRun.asana_project_gid ? "true" : "false"}" data-run-id="${escapeAttr(latestRun.project_creation_run_id)}">${latestRun.asana_project_gid ? "Delete failed Asana project and reset" : "Remove failed Hawley run"}</button></div></div>` : ""}
        </section>
        <section class="panel">
          <div class="panel-header">
            <h3 class="panel-title">Project Setup</h3>
            <span class="pill">${isVinProject ? "VIN portfolio" : "Fabrication portfolio"}</span>
          </div>
          <div class="panel-body project-setup-grid">
            <div>
              <span class="setup-label">Project type</span>
              <div class="segmented-control" role="group" aria-label="Project type">
                <button class="${isVinProject ? "active" : ""}" type="button" data-project-type="VIN">VIN Project</button>
                <button class="${!isVinProject ? "active" : ""}" type="button" data-project-type="Fabrication">Fabrication Project</button>
              </div>
            </div>
            <label class="field project-name-field">
              <span>Project name</span>
              <input type="text" data-project-name value="${escapeAttr(projectName)}" placeholder="${isVinProject ? "VIN 324" : "C12 - Fabrication"}" />
            </label>
          </div>
        </section>
        <section class="panel">
          <div class="panel-header">
            <h3 class="panel-title">${isVinProject ? "Cycle Context" : "Fabrication Cycle"}</h3>
          </div>
          <div class="panel-body cycle-strip">
            ${cycles.map(row => `
              <button class="cycle-button ${String(row.cycle_key || "") === String(project.selectedCycleKey || "") ? "active" : ""}" type="button" data-cycle="${escapeAttr(row.cycle_number)}" data-cycle-record-id="${escapeAttr(row.cycle_record_id || "")}" data-cycle-year="${escapeAttr(row.cycle_year || "")}" data-cycle-key="${escapeAttr(row.cycle_key || "")}">
                <strong>${escapeHtml(row.cycle_label || `C${row.cycle_number}`)}</strong>
                <span>${escapeHtml(formatDate(row.start_date))} - ${escapeHtml(formatDate(row.end_date))}</span>
                <span>${formatNumber(row.schedule_rows)} rows - ${formatNumber(row.vin_count)} VINs</span>
              </button>
            `).join("") || `<div class="notice">No production cycles.</div>`}
          </div>
        </section>
        <section class="creator-grid">
          <article class="panel">
            <div class="panel-header">
              <h3 class="panel-title">${isVinProject ? "VINs" : "Fabrication Support Rows"}</h3>
              <span class="pill">${formatNumber(isVinProject ? vinChoices.length : scheduleRows.length)}</span>
            </div>
            <div class="panel-body schedule-list">
              ${isVinProject ? vinChoices.map(row => `
                <button class="schedule-row ${String(row.vin) === selectedVin ? "active" : ""}" type="button" data-vin-choice="${escapeAttr(row.vin)}">
                  <span>
                    <strong>VIN ${escapeHtml(row.vin)}</strong>
                    <span>${escapeHtml(row.firstCycleLabel || "")} start - ${escapeHtml(formatDate(row.firstStartDate))}</span>
                    <span>${formatNumber(row.scheduleRows)} schedule rows - ${escapeHtml((row.phases || []).slice(0, 8).join(", ") || "No phases")}</span>
                  </span>
                  <span class="pill">${escapeHtml(formatDate(row.lastEndDate))}</span>
                </button>
              `).join("") : scheduleRows.map(row => `
                <div class="schedule-row readonly">
                  <span>
                    <strong>${escapeHtml(row.schedule_name || row.phase_name || row.production_record_id)}</strong>
                    <span>${escapeHtml(row.phase_name || row.section_column || "No phase")} - ${escapeHtml(row.asana_section || "No section")}</span>
                    <span>${escapeHtml(formatDate(row.start_date))} - ${escapeHtml(formatDate(row.end_date))}</span>
                  </span>
                  <span class="pill">${formatNumber(row.existing_rev1_task_instance_links)}</span>
                </div>
              `).join("")}
              ${(isVinProject ? vinChoices : scheduleRows).length ? "" : `<div class="notice">${isVinProject ? "No VINs found in the production schedule." : "No fabrication support rows for this cycle."}</div>`}
            </div>
          </article>
          <article class="panel">
            <div class="panel-header">
              <h3 class="panel-title">Preview</h3>
              <div class="panel-actions">
                ${preview ? pill(`${formatNumber(preview.taskCount)} generated`, preview.taskCount ? "good" : "warn") : ""}
                ${preview ? pill(`${formatNumber(preview.creatableTaskCount)} creatable`, preview.creatableTaskCount ? "good" : "warn") : ""}
                ${preview ? pill(formatHours(preview.estimatedHours), "good") : ""}
              </div>
            </div>
            <div class="panel-body">
              ${preview ? renderPreview(preview) : `<div class="notice">No preview available.</div>`}
            </div>
          </article>
        </section>
      </div>
    `;
  }

  function renderPreview(preview) {
    const tasks = preview.tasks || [];
    const skipped = preview.skipped || {};
    const sourceCounts = preview.sourceCounts || {};
    const createBlocked = !preview.writeEnabled || !preview.creatableTaskCount || preview.existingLinkedScheduleRows || preview.existingSyncedTasks || preview.existingLegacyTasks || preview.existingNativePendingTasks;
    const projectName = state.projectName || preview.projectName;
    const scopeRows = preview.scheduleRows?.length ? preview.scheduleRows : (preview.schedule ? [preview.schedule] : []);
    const startDates = scopeRows.map(row => row.start_date).filter(Boolean).sort();
    const endDates = scopeRows.map(row => row.end_date).filter(Boolean).sort();
    const firstDate = startDates[0] || preview.schedule?.start_date || "";
    const lastDate = endDates[endDates.length - 1] || preview.schedule?.end_date || "";
    const cycleLabels = [...new Set(scopeRows.map(row => row.short_cycle_label || row.cycle_label).filter(Boolean))];
    const phaseLabels = [...new Set(scopeRows.map(row => row.phase_name || row.section_column || row.asana_section).filter(Boolean))];
    const scopeLabel = preview.projectType === "VIN"
      ? `VIN ${preview.selectedVin || ""}`.trim()
      : (cycleLabels.join(", ") || `C${preview.selectedCycleNumber || ""}`.trim());
    return `
      <div class="content-stack">
        <div>
          <h3 class="section-title" style="font-size: 1.22rem;">${escapeHtml(projectName)}</h3>
          <div class="chip-row" style="margin-top: 10px;">
            ${pill(preview.mode, preview.writeEnabled ? "good" : "warn")}
            ${preview.creationStrategy === "direct" ? pill("Direct Asana project", "blue") : ""}
            ${pill(preview.projectType || "Project", "good")}
            ${preview.selectedVin ? pill(`VIN ${preview.selectedVin}`, "blue") : ""}
            ${preview.selectedCycleKey || preview.selectedCycleNumber ? pill(preview.selectedCycleKey || `C${preview.selectedCycleNumber}`, "blue") : ""}
            ${preview.missingEstimates ? pill(`${formatNumber(preview.missingEstimates)} missing estimates`, "risk") : pill("Estimates ready", "good")}
            ${preview.existingSyncedTasks ? pill(`${formatNumber(preview.existingSyncedTasks)} already in Asana`, "risk") : ""}
            ${preview.existingLegacyTasks ? pill(`${formatNumber(preview.existingLegacyTasks)} legacy rows exist`, "risk") : ""}
            ${preview.existingNativePendingTasks ? pill(`${formatNumber(preview.existingNativePendingTasks)} Hawley pending`, "warn") : ""}
            ${preview.existingLinkedScheduleRows ? pill(`${formatNumber(preview.existingLinkedScheduleRows)} Production rows already instantiated`, "risk") : ""}
            ${phaseLabels.length ? pill(`${phaseLabels.length} phases`) : ""}
          </div>
        </div>
        <div class="metric-grid">
          ${metric("Tasks", formatNumber(preview.taskCount), `${formatNumber(scopeRows.length)} schedule rows`)}
          ${metric("Creatable", formatNumber(preview.creatableTaskCount), "not Asana-linked")}
          ${metric("Estimated", formatHours(preview.estimatedHours), "batch time")}
          ${metric("Scope", scopeLabel || "No scope", phaseLabels.slice(0, 3).join(", "))}
          ${metric("Dates", `${formatDate(firstDate)} - ${formatDate(lastDate)}`, cycleLabels.slice(0, 3).join(", "))}
        </div>
        <div class="metric-grid small-metrics">
          ${metric("Source tasks", formatNumber(sourceCounts.taskTemplates), "active templates")}
          ${metric("VIN records", formatNumber(sourceCounts.vins), "model/frame rules")}
          ${metric("Models", formatNumber(sourceCounts.models), "lookup names")}
          ${metric("VIN anchors", formatNumber(sourceCounts.vinAnchors), "A-H schedule anchors")}
          ${metric("Existing", formatNumber(sourceCounts.existingForSchedule), "in scope")}
        </div>
        <div class="chip-row">
          ${skipped.missingVinAnchor ? pill(`${formatNumber(skipped.missingVinAnchor)} no VIN anchor`, "warn") : ""}
          ${skipped.missingProductionVin ? pill(`${formatNumber(skipped.missingProductionVin)} no production VIN`, "warn") : ""}
          ${skipped.missingVinRecord ? pill(`${formatNumber(skipped.missingVinRecord)} VINs missing`, "risk") : ""}
          ${skipped.modelFrameMismatch ? pill(`${formatNumber(skipped.modelFrameMismatch)} model/frame filtered`, "warn") : ""}
          ${skipped.outsideProjectScope ? pill(`${formatNumber(skipped.outsideProjectScope)} outside scope`, "warn") : ""}
        </div>
        <div class="inline-actions">
          <button class="btn primary" type="button" data-action="create-project" ${createBlocked ? "disabled" : ""}>Create Project</button>
          ${state.createMessage ? `<span class="muted">${escapeHtml(state.createMessage)}</span>` : ""}
        </div>
        <div class="task-list">
          ${tasks.map(row => `
            <div class="task-row">
              <span class="pill">${escapeHtml(row.task_order ?? "")}</span>
              <span>
                <strong>${escapeHtml(row.task_name)}</strong>
                <small>${escapeHtml([row.parent_task_name || row.tasks_key || "", row.phaseLabel || "", row.schedule?.short_cycle_label || row.schedule?.cycle_label || "", row.vin ? `VIN ${row.vin}` : "", row.vinSource ? `source ${row.vinSource}` : ""].filter(Boolean).join(" - "))}</small>
              </span>
              <span>
                ${formatHours(row.estimatedHours)}
                ${row.existingAsanaTaskGid ? `<small class="risk-text">Asana-linked</small>` : ""}
                ${row.existingTaskInstanceId && !row.existingAsanaTaskGid && row.existingSourceSystem !== "hawley_project_creator" ? `<small class="risk-text">legacy row exists</small>` : ""}
              </span>
            </div>
          `).join("") || `<div class="notice">No matching task templates for this project scope.</div>`}
        </div>
      </div>
    `;
  }

  function defaultCyclePlanForm(planner) {
    const published = planner?.published || [];
    return {
      startDate: published[0]?.startDate || `${planner?.year || state.cyclePlanYear}-01-01`,
      cycleCount: String(published.length || 25),
      firstCycleNumber: String(published[0]?.cycle || 1),
      lengthRules: "",
      note: "",
      startVin: "",
      startParity: "odd"
    };
  }

  function defaultNextYearForm(planner) {
    const next = planner?.nextYear || {};
    const published = next.published || [];
    return {
      startDate: published[0]?.startDate || `${next.year || Number(state.cyclePlanYear) + 1}-01-01`,
      cycleCount: String(published.length || 25),
      lengthRules: ""
    };
  }

  async function loadCyclePlanner() {
    state.cyclePlanLoading = true;
    state.cyclePlanMessage = "";
    render();
    try {
      state.cyclePlanner = await fetchJson(`/api/admin/cycle-planner?year=${encodeURIComponent(state.cyclePlanYear)}`);
      state.cyclePlanForm = defaultCyclePlanForm(state.cyclePlanner);
      state.cyclePlanNextForm = defaultNextYearForm(state.cyclePlanner);
      state.cyclePlanPreview = null;
    } catch (error) {
      state.cyclePlanMessage = error.message || "Could not load cycles.";
    } finally {
      state.cyclePlanLoading = false;
      render();
    }
  }

  function readCyclePlanForm() {
    const value = (attr, name) => root.querySelector(`[${attr}="${name}"]`)?.value ?? "";
    state.cyclePlanForm = {
      startDate: value("data-cycle-plan", "startDate"),
      cycleCount: value("data-cycle-plan", "cycleCount"),
      firstCycleNumber: value("data-cycle-plan", "firstCycleNumber"),
      lengthRules: value("data-cycle-plan", "lengthRules"),
      note: value("data-cycle-plan", "note"),
      startVin: value("data-cycle-plan", "startVin"),
      startParity: value("data-cycle-plan", "startParity") || "odd"
    };
    state.cyclePlanNextForm = {
      startDate: value("data-cycle-plan-next", "startDate"),
      cycleCount: value("data-cycle-plan-next", "cycleCount"),
      lengthRules: value("data-cycle-plan-next", "lengthRules")
    };
    return {
      year: Number(state.cyclePlanYear),
      startDate: state.cyclePlanForm.startDate,
      cycleCount: Number(state.cyclePlanForm.cycleCount),
      firstCycleNumber: Number(state.cyclePlanForm.firstCycleNumber),
      lengthRules: state.cyclePlanForm.lengthRules,
      startVin: state.cyclePlanForm.startVin ? Number(state.cyclePlanForm.startVin) : undefined,
      startParity: state.cyclePlanForm.startParity,
      nextYear: {
        startDate: state.cyclePlanNextForm.startDate,
        cycleCount: Number(state.cyclePlanNextForm.cycleCount),
        lengthRules: state.cyclePlanNextForm.lengthRules
      }
    };
  }

  function cycleRangeText(row) {
    return row ? `${formatDate(row.startDate)} - ${formatDate(row.endDate)} (${formatNumber(row.days)}d)` : "";
  }

  // "A 339/340 · B337 C336 D335 E334 F333 G332 H331" for one cycle's VIN plan.
  function vinPlanText(production) {
    const rows = production?.rows || [];
    if (!rows.length) return production?.status === "kept" ? "As published" : "";
    const pair = rows.filter(r => r.phase === "A1" || r.phase === "A2").map(r => r.vin).join("/");
    const install = rows.filter(r => /^[B-H]$/.test(r.phase)).map(r => `${r.phase}${r.vin}`).join(" ");
    const moved = rows.filter(r => r.action === "move").length;
    const created = rows.filter(r => r.action === "create").length;
    const notes = [moved ? `${moved} moved here` : "", created && created < rows.length ? `${created} new` : ""].filter(Boolean).join(", ");
    return `${rows[0]?.phase?.endsWith("A") ? "Set 1" : "Set 2"} · A ${pair} · ${install}${notes ? ` (${notes})` : ""}`;
  }

  function cycleRowsHtml(rows, year) {
    return rows.map(row => `
      <tr class="${row.status === "changed" || row.status === "new" ? "cycle-plan-changed" : row.status === "removed" ? "cycle-plan-removed" : ""}">
        <td><strong>${escapeHtml(row.cycleLabel || `C${row.cycle}`)}</strong></td>
        <td>${escapeHtml(`${formatDate(row.startDate)} - ${formatDate(row.endDate)}`)}</td>
        <td>${row.source === "locked" || row.source === "removed"
          ? escapeHtml(formatNumber(row.days))
          : `<input class="table-input cycle-days-input" type="number" min="1" max="99" step="1" data-cycle-days="${escapeAttr(row.cycle)}" data-cycle-year="${escapeAttr(year)}" value="${escapeAttr(row.days)}" aria-label="Working days for ${escapeAttr(row.cycleLabel || `C${row.cycle}`)} ${escapeAttr(year)}" />`}</td>
        <td>${escapeHtml(row.source)}${row.status === "new" ? " · new" : ""}</td>
        <td class="cycle-vin-plan">${escapeHtml(row.status === "removed" ? "Moves to the next cycle" : vinPlanText(row.production))}</td>
        <td>${escapeHtml(row.status === "changed" ? cycleRangeText(row.published) : row.status === "new" ? "Not published" : row.status === "removed" ? "Will be removed" : "Same")}</td>
        <td>${escapeHtml(row.impact ? `${formatNumber(row.impact.vins)} VINs · ${formatNumber(row.impact.taskInstances)} tasks` : "")}</td>
        <td>${escapeHtml((row.holidays || []).map(h => h.name).join(", "))}</td>
      </tr>
    `).join("");
  }

  function renderCyclePlanner() {
    const planner = state.cyclePlanner;
    const form = state.cyclePlanForm || defaultCyclePlanForm(planner);
    const nextForm = state.cyclePlanNextForm || defaultNextYearForm(planner);
    const preview = state.cyclePlanPreview;
    const year = Number(state.cyclePlanYear);
    const years = preview?.years || [
      { year, cycles: (planner?.published || []).map(row => ({ ...row, source: row.locked ? "locked" : "published", status: "unchanged" })), removedCycles: [] },
      { year: year + 1, cycles: (planner?.nextYear?.published || []).map(row => ({ ...row, source: "published", status: "unchanged" })), removedCycles: [] }
    ];
    const production = preview?.production;
    const changeCount = preview?.changeCount || 0;
    const canPublish = preview?.ok && changeCount > 0 && !state.cyclePlanLoading;
    const needsStartVin = (preview?.conflicts || []).some(c => c.code === "production_start_unknown") || form.startVin;
    const disabled = state.cyclePlanLoading || !planner ? "disabled" : "";
    // The plan always covers both years; the table shows one at a time unless "Both years" is picked.
    const shownYear = state.cyclePlanShowYear || String(year);
    return `
      <section class="panel">
        <div class="panel-header">
          <h3 class="panel-title">Cycles &amp; Production</h3>
          <span class="pill">${escapeHtml(planner ? `${formatNumber(planner.published.length)} cycles in ${planner.year} · ${formatNumber(planner.nextYear?.published?.length || 0)} in ${planner.year + 1}` : "Loading")}</span>
        </div>
        <div class="panel-body cycle-plan-form">
          <label class="field"><span>Year</span><input type="number" min="2020" max="2100" data-cycle-plan-year value="${escapeAttr(state.cyclePlanYear)}" /></label>
          <label class="field"><span>First cycle starts</span><input type="date" data-cycle-plan="startDate" value="${escapeAttr(form.startDate)}" /></label>
          <label class="field"><span>First cycle number</span><input type="number" min="1" data-cycle-plan="firstCycleNumber" value="${escapeAttr(form.firstCycleNumber)}" /></label>
          <label class="field"><span>Cycles in ${escapeHtml(year)}</span><input type="number" min="1" max="60" data-cycle-plan="cycleCount" value="${escapeAttr(form.cycleCount)}" /></label>
          <label class="field cycle-plan-rules"><span>${escapeHtml(year)} fixed lengths</span><input type="text" data-cycle-plan="lengthRules" value="${escapeAttr(form.lengthRules)}" placeholder="22-25=8, 20+4" /></label>
        </div>
        <div class="panel-body cycle-plan-form">
          <label class="field"><span>${escapeHtml(year + 1)} first cycle starts</span><input type="date" data-cycle-plan-next="startDate" value="${escapeAttr(nextForm.startDate)}" /></label>
          <label class="field"><span>Cycles in ${escapeHtml(year + 1)}</span><input type="number" min="1" max="60" data-cycle-plan-next="cycleCount" value="${escapeAttr(nextForm.cycleCount)}" /></label>
          <label class="field cycle-plan-rules"><span>${escapeHtml(year + 1)} fixed lengths</span><input type="text" data-cycle-plan-next="lengthRules" value="${escapeAttr(nextForm.lengthRules)}" placeholder="1-4=10" /></label>
          ${needsStartVin ? `
            <label class="field"><span>Starting VIN</span><input type="number" min="1" data-cycle-plan="startVin" value="${escapeAttr(form.startVin)}" /></label>
            <label class="field"><span>Starting set</span><select data-cycle-plan="startParity"><option value="odd" ${form.startParity !== "even" ? "selected" : ""}>Set 1 (A1, -A)</option><option value="even" ${form.startParity === "even" ? "selected" : ""}>Set 2 (A2, -B)</option></select></label>
          ` : ""}
        </div>
        <div class="panel-body">
          <div class="inline-actions cycle-plan-actions">
            <button class="btn" type="button" data-action="cycle-plan-load" ${state.cyclePlanLoading ? "disabled" : ""}>Load year</button>
            <button class="btn primary" type="button" data-action="cycle-plan-preview" ${disabled}>Preview</button>
            <button class="btn" type="button" data-action="cycle-plan-balance" title="Keep the lengths you typed and spread the remaining working days over the other cycles" ${disabled}>Balance remaining</button>
            <button class="btn ghost" type="button" data-action="cycle-plan-reset" title="Clear typed lengths and return to the published cycles" ${disabled}>Reset</button>
          </div>
        </div>
        <div class="panel-body">
          <p class="muted">Type a number in Days to fix that cycle's length, then Balance remaining spreads the other cycles (longest first). Reset clears your numbers. Rules: <strong>22-25=8</strong> fixes cycles 22-25 at 8 working days, <strong>20+4</strong> extends cycle 20 by 4 days. Past cycles are locked; the current cycle keeps its start date. The VIN plan for every future cycle in both years is regenerated with the cycles: odd/even sets, A pair, B-H stepping back from the pair. Fewer cycles push VINs into the next year.</p>
          ${planner?.scheduleDateMismatches ? `<div class="notice risk">${escapeHtml(`${formatNumber(planner.scheduleDateMismatches)} production schedule rows have dates that differ from their cycle.`)}</div>` : ""}
          ${state.cyclePlanMessage ? `<div class="notice ${preview && !preview.ok ? "risk" : ""}">${escapeHtml(state.cyclePlanMessage)}</div>` : ""}
          ${planner?.asanaMissingCycleOptions?.length ? `<div class="notice">${escapeHtml(`Asana's Cycle field is missing ${planner.asanaMissingCycleOptions.length} published cycles (${planner.asanaMissingCycleOptions[0]}${planner.asanaMissingCycleOptions.length > 1 ? ` - ${planner.asanaMissingCycleOptions.at(-1)}` : ""}).`)} <button class="btn compact" type="button" data-action="cycle-plan-asana-options">Add them to Asana</button></div>` : ""}
          ${state.cyclePlanPushFailedVersion ? `<div class="notice risk">Some Asana tasks were not updated. <button class="btn compact" type="button" data-action="cycle-plan-retry-push">Retry Asana push</button></div>` : ""}
          ${(preview?.conflicts || []).map(c => `<div class="notice risk">${escapeHtml(c.message)}</div>`).join("")}
          ${(preview?.warnings || []).map(w => `<div class="notice">${escapeHtml(w.message)}</div>`).join("")}
        </div>
      </section>
      ${production ? `
        <section class="panel">
          <div class="panel-header"><h3 class="panel-title">Production changes</h3></div>
          <div class="panel-body">
            <p>${escapeHtml(`${formatNumber(production.moves)} schedule rows move · ${formatNumber(production.creates)} new · ${formatNumber(production.updates)} updated · ${formatNumber(production.deletes)} removed · ${formatNumber(production.relinkCount)} Asana tasks change cycle`)}</p>
            ${production.asanaOptionsToAdd?.length ? `<p>${escapeHtml(`Asana "Cycle" options to add: ${production.asanaOptionsToAdd.length} (${production.asanaOptionsToAdd[0]}${production.asanaOptionsToAdd.length > 1 ? ` - ${production.asanaOptionsToAdd.at(-1)}` : ""})`)}</p>` : ""}
            ${production.relinkCount ? `
              <details><summary>Tasks that change cycle${production.relinkCount > production.relinks.length ? ` (first ${production.relinks.length})` : ""}</summary>
                <ul>${production.relinks.map(r => `<li>${escapeHtml(`VIN ${r.vin ?? "-"} · ${r.taskName || "task"}: ${r.from || "?"} → ${r.to}`)}</li>`).join("")}</ul>
              </details>` : ""}
          </div>
        </section>` : ""}
      <section class="panel">
        <div class="panel-header">
          <h3 class="panel-title">${preview ? `Preview - ${formatNumber(changeCount)} changes` : "Published cycles"}</h3>
          <label class="cycle-year-filter"><span>Show</span>
            <select data-cycle-show-year>
              ${years.map(y => `<option value="${escapeAttr(y.year)}" ${String(shownYear) === String(y.year) ? "selected" : ""}>${escapeHtml(y.year)}</option>`).join("")}
              <option value="all" ${shownYear === "all" ? "selected" : ""}>Both years</option>
            </select>
          </label>
        </div>
        <div class="panel-body table-wrap">
          <table class="table">
            <thead><tr><th>Cycle</th><th>Dates</th><th>Days</th><th>Type</th><th>VIN plan</th><th>Published now</th><th>Affected</th><th>Holidays</th></tr></thead>
            <tbody>
              ${years.filter(y => shownYear === "all" || String(y.year) === String(shownYear)).map(y => `
                <tr class="cycle-year-row"><td colspan="8"><strong>${escapeHtml(y.year)}</strong>${y.workingDayCount ? ` · ${escapeHtml(formatNumber(y.workingDayCount))} working days` : ""}${y.closures ? ` · Closures: ${escapeHtml(y.closures.map(c => `${c.name} ${formatDate(c.date)}`).join(", "))}` : ""}</td></tr>
                ${cycleRowsHtml([...y.cycles, ...(y.removedCycles || [])], y.year) || `<tr><td colspan="8">No cycles published for ${escapeHtml(y.year)}. Preview to plan them.</td></tr>`}
              `).join("")}
            </tbody>
          </table>
        </div>
        ${preview ? `
          <div class="panel-body cycle-plan-publish">
            <label class="field"><span>Reason for this change</span><input type="text" data-cycle-plan="note" value="${escapeAttr(form.note)}" placeholder="e.g. 2026 drops to 24 cycles" /></label>
            <button class="btn primary" type="button" data-action="cycle-plan-publish" ${canPublish ? "" : "disabled"}>${production?.relinkCount || production?.asanaOptionsToAdd?.length ? `Publish and update Asana` : `Publish ${formatNumber(changeCount)} changes`}</button>
          </div>
          <div class="panel-body"><p class="muted">Publishing saves cycles and the VIN schedule for both years in one step. Tasks on moved schedule rows get their Asana Cycle field updated once; after that, Asana drives day-to-day changes. Asana due dates are not changed.</p></div>
        ` : ""}
      </section>
      <section class="panel">
        <div class="panel-header"><h3 class="panel-title">Published versions</h3></div>
        <div class="panel-body">
          ${(planner?.versions || []).map(v => `<p>${escapeHtml(new Date(v.published_at).toLocaleString())} - ${escapeHtml(v.published_by || "admin")} - ${escapeHtml(v.plan_year)} cycles ${escapeHtml((v.changed_cycle_numbers || []).join(", "))}${v.note ? ` - ${escapeHtml(v.note)}` : ""}${v.asana_pending ? ` <button class="btn compact" type="button" data-action="cycle-plan-retry-push" data-version="${escapeAttr(v.cycle_plan_version_id)}">Retry Asana update (${formatNumber(v.asana_pending)} tasks)</button>` : ""}</p>`).join("") || `<p class="muted">No calendar versions published from Hawley yet.</p>`}
        </div>
      </section>
    `;
  }

  async function loadProductionTable() {
    state.productionLoading = true;
    state.productionMessage = "";
    render();
    try {
      state.production = await fetchJson(`/api/admin/production-schedule?year=${encodeURIComponent(state.productionFilters.year)}`);
    } catch (error) {
      state.productionMessage = error.message || "Could not load the production schedule.";
    } finally {
      state.productionLoading = false;
      render();
    }
  }

  function filteredProductionRows() {
    const f = state.productionFilters;
    const vinTerms = String(f.vin || "").split(/[\s,]+/).filter(Boolean);
    const phase = String(f.phase || "").trim().toLowerCase();
    return (state.production?.rows || []).filter(row =>
      (!f.cycle || String(row.cycle) === String(f.cycle) || `${row.cycle}.${String(row.year).slice(-2)}` === String(f.cycle).replace(/^c/i, "")) &&
      (!phase || String(row.phase_name || "").toLowerCase() === phase || String(row.section_column || "").toLowerCase().includes(phase)) &&
      (!vinTerms.length || vinTerms.includes(String(row.vin || ""))) &&
      (!f.vinsOnly || row.vin) &&
      (!f.withTasks || row.tasks > 0)
    );
  }

  function renderProductionTable() {
    const data = state.production;
    const f = state.productionFilters;
    const rows = filteredProductionRows();
    const all = data?.rows || [];
    const phases = [...new Set(all.map(row => row.phase_name).filter(Boolean))];
    const cycles = [...new Map(all.map(row => [`${row.year}-${row.cycle}`, row])).values()];
    const shown = rows.slice(0, 1500);
    return `
      <section class="panel">
        <div class="panel-header">
          <h3 class="panel-title">Production Schedule</h3>
          <span class="pill">${escapeHtml(data ? `${formatNumber(rows.length)} of ${formatNumber(all.length)} rows · ${data.year}-${data.year + 1}` : "Loading")}</span>
        </div>
        <div class="panel-body cycle-plan-form">
          <label class="field"><span>Year (shows it and the next)</span><input type="number" min="2020" max="2100" data-production-filter="year" value="${escapeAttr(f.year)}" /></label>
          <label class="field"><span>Cycle</span><select data-production-filter="cycle"><option value="">All cycles</option>${cycles.map(c => `<option value="${escapeAttr(`${c.cycle}.${String(c.year).slice(-2)}`)}" ${f.cycle === `${c.cycle}.${String(c.year).slice(-2)}` ? "selected" : ""}>${escapeHtml(`C${c.cycle}.${String(c.year).slice(-2)} (${formatDate(c.start_date)})`)}</option>`).join("")}</select></label>
          <label class="field"><span>Phase</span><select data-production-filter="phase"><option value="">All phases</option>${phases.map(p => `<option value="${escapeAttr(p)}" ${f.phase === p ? "selected" : ""}>${escapeHtml(p)}</option>`).join("")}</select></label>
          <label class="field"><span>VIN(s)</span><input type="text" data-production-filter="vin" value="${escapeAttr(f.vin)}" placeholder="e.g. 332 or 332, 340" /></label>
          <label class="field production-checks"><span>Show</span>
            <span><input type="checkbox" data-production-filter="vinsOnly" ${f.vinsOnly ? "checked" : ""} /> VIN rows only</span>
            <span><input type="checkbox" data-production-filter="withTasks" ${f.withTasks ? "checked" : ""} /> With tasks</span>
          </label>
        </div>
        <div class="panel-body">
          <div class="inline-actions">
            <button class="btn" type="button" data-action="production-load" ${state.productionLoading ? "disabled" : ""}>Load</button>
            <button class="btn ghost" type="button" data-action="production-clear">Clear filters</button>
          </div>
          ${state.productionMessage ? `<div class="notice risk" style="margin-top: 12px;">${escapeHtml(state.productionMessage)}</div>` : ""}
        </div>
        <div class="panel-body table-wrap">
          <table class="table">
            <thead><tr><th>Cycle</th><th>Dates</th><th>Phase</th><th>Section</th><th>VIN</th><th>Model</th><th>Tasks</th><th>Source</th></tr></thead>
            <tbody>
              ${shown.map(row => `
                <tr>
                  <td><strong>${escapeHtml(`C${row.cycle}.${String(row.year).slice(-2)}`)}</strong></td>
                  <td>${escapeHtml(`${formatDate(row.start_date)} - ${formatDate(row.end_date)}`)}</td>
                  <td>${escapeHtml(row.phase_name || "")}</td>
                  <td>${escapeHtml(row.section_column || "")}</td>
                  <td>${row.vin ? `<button class="btn ghost compact" type="button" data-production-vin="${escapeAttr(row.vin)}">${escapeHtml(row.vin)}</button>` : "-"}</td>
                  <td>${escapeHtml(row.model_name || "")}</td>
                  <td>${escapeHtml(row.tasks ? `${formatNumber(row.tasksDone)}/${formatNumber(row.tasks)} done` : "")}</td>
                  <td>${escapeHtml(row.source_system === "hawley_production_generator" ? "Hawley plan" : row.source_system === "airtable_production" ? "Airtable" : row.source_system || "")}</td>
                </tr>
              `).join("") || `<tr><td colspan="8">${state.productionLoading ? "Loading…" : "No rows match these filters."}</td></tr>`}
            </tbody>
          </table>
          ${rows.length > shown.length ? `<p class="muted">Showing the first ${formatNumber(shown.length)} rows; narrow the filters to see the rest.</p>` : ""}
        </div>
      </section>
    `;
  }

  async function loadTaskTimes() {
    const f = state.taskTimesFilters;
    state.taskTimesLoading = true;
    state.taskTimesMessage = "";
    render();
    try {
      const params = new URLSearchParams({ phase: f.phase, q: f.q, mode: f.mode, columns: f.columns });
      state.taskTimes = await fetchJson(`/api/admin/task-times?${params}`);
    } catch (error) {
      state.taskTimesMessage = error.message || "Could not load task times.";
    } finally {
      state.taskTimesLoading = false;
      render();
    }
  }

  // Seconds as h:mm.
  function formatDuration(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value <= 0) return "";
    const minutes = Math.round(value / 60);
    return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
  }

  // One VIN/cycle cell: crew hours, with each person's share in the tooltip when more than one person worked it.
  function taskTimeCell(seconds, people) {
    const names = Object.entries(people || {}).filter(([, value]) => value > 0);
    if (names.length < 2) return `<td>${escapeHtml(formatDuration(seconds))}</td>`;
    const title = names.map(([who, value]) => `${who.split("@")[0]} ${formatDuration(value)}`).join(", ");
    return `<td title="${escapeHtml(title)}">${escapeHtml(formatDuration(seconds))} <span class="muted">· ${names.length}</span></td>`;
  }

  function renderTaskTimes() {
    const data = state.taskTimes;
    const f = state.taskTimesFilters;
    const coverage = data?.coverage || {};
    const phases = coverage.phases || [];
    const columns = data?.columns || [];
    const rows = data?.rows || [];
    return `
      <section class="panel">
        <div class="panel-header">
          <h3 class="panel-title">Task Times</h3>
          <span class="pill">${escapeHtml(data ? `${formatNumber(rows.length)} tasks · ${formatNumber(coverage.timed_linked || 0)} of ${formatNumber(coverage.timed_tasks || 0)} timed tasks included` : "Loading")}</span>
        </div>
        <div class="panel-body cycle-plan-form">
          <label class="field"><span>Phase</span><select data-task-times-filter="phase"><option value="">All phases</option>${phases.map(p => `<option value="${escapeAttr(p)}" ${f.phase === p ? "selected" : ""}>${escapeHtml(p)}</option>`).join("")}</select></label>
          <label class="field"><span>Task contains</span><input type="text" data-task-times-filter="q" value="${escapeAttr(f.q)}" placeholder="e.g. shower" /></label>
          <label class="field"><span>Columns</span><select data-task-times-filter="mode"><option value="vin" ${f.mode !== "cycle" ? "selected" : ""}>By VIN</option><option value="cycle" ${f.mode === "cycle" ? "selected" : ""}>By cycle</option></select></label>
          <label class="field"><span>How many columns</span><input type="number" min="1" max="40" data-task-times-filter="columns" value="${escapeAttr(f.columns)}" /></label>
        </div>
        <div class="panel-body">
          <div class="inline-actions"><button class="btn primary" type="button" data-action="task-times-load" ${state.taskTimesLoading ? "disabled" : ""}>Show</button></div>
          <p class="muted">Crew hours per task (h:mm), from completed tasks; team tasks add every person's time, and hovering a cell shows who logged what. Average and Last 5 use the same rule as the template averages: above zero and no more than 5 hours over the estimate. ${coverage.unlinked_tasks ? escapeHtml(`${formatNumber(coverage.unlinked_tasks)} older or one-off tasks are not linked to a template yet; the review step will add them.`) : ""}</p>
          ${state.taskTimesMessage ? `<div class="notice risk">${escapeHtml(state.taskTimesMessage)}</div>` : ""}
        </div>
        <div class="panel-body table-wrap">
          <table class="table task-times-table">
            <thead><tr><th>Task</th><th>Phase</th><th>Est.</th><th>Avg (n)</th><th>Crew</th><th>Last 5</th>${columns.map(c => `<th>${escapeHtml(f.mode === "cycle" ? c : `VIN ${c}`)}</th>`).join("")}</tr></thead>
            <tbody>
              ${rows.map(row => `
                <tr>
                  <td><strong>${escapeHtml(row.taskName)}</strong></td>
                  <td>${escapeHtml(row.phaseName || "")}</td>
                  <td>${escapeHtml(formatDuration(row.estimateSeconds))}</td>
                  <td>${escapeHtml(row.averageSeconds ? `${formatDuration(row.averageSeconds)} (${row.count})` : "")}</td>
                  <td>${escapeHtml(row.averageCrew ? String(row.averageCrew) : "")}</td>
                  <td>${escapeHtml(formatDuration(row.recentAverageSeconds))}</td>
                  ${columns.map(c => taskTimeCell(row.cells[c], row.cellPeople?.[c])).join("")}
                </tr>
              `).join("") || `<tr><td colspan="${6 + columns.length}">${state.taskTimesLoading ? "Loading…" : "No timed tasks match these filters."}</td></tr>`}
            </tbody>
          </table>
        </div>
      </section>
    `;
  }

  async function loadTaskMapping() {
    state.taskMappingLoading = true;
    render();
    try {
      fetchJson("/api/admin/team-tasks").then(result => { state.teamTasks = result; render(); }).catch(() => {});
      state.taskMapping = await fetchJson(`/api/admin/task-mapping?q=${encodeURIComponent(state.taskMappingSearch)}&limit=200`);
    } catch (error) {
      state.taskMappingMessage = error.message || "Could not load unmapped tasks.";
    } finally {
      state.taskMappingLoading = false;
      render();
    }
  }

  async function saveTaskMapping(rules, label) {
    state.taskMappingLoading = true;
    render();
    try {
      const result = await postJson("/api/admin/task-mapping/rules", { rules });
      state.taskMappingMessage = `${label}: ${formatNumber(result.linked)} tasks linked to templates.`;
      state.taskTimes = null;
      await loadTaskMapping();
    } catch (error) {
      state.taskMappingMessage = error.message || "Could not save.";
      state.taskMappingLoading = false;
      render();
    }
  }

  // The suggestion an admin can accept: a single template with the same name in the same phase.
  function exactSuggestion(group) {
    const same = (group.suggestions || []).filter(s => s.samePhase);
    return same.length === 1 ? same[0] : null;
  }

  function renderTeamTasks() {
    const t = state.teamTasks;
    if (!t) return "";
    return `
      <section class="panel">
        <div class="panel-header">
          <h3 class="panel-title">Team tasks (Asana Helpers field)</h3>
          <span class="pill">${escapeHtml(t.helpersFieldGid ? `${formatNumber(t.tasksWithHelpers)} tasks with helpers` : "Not set up")}</span>
        </div>
        <div class="panel-body">
          <p class="muted">Instead of duplicating a task for a second person, the lead keeps one assignee and adds teammates to the task's <strong>Helpers</strong> field in Asana. Helpers see the task on their worker page and log their own time; only the assignee completes it. Helper tasks appear only for the trial workers below until enabled for everyone.</p>
          <div class="inline-actions">
            <button class="btn" type="button" data-action="team-tasks-setup">${t.helpersFieldGid ? "Add Helpers field to open VIN, Fabrication, Frames and CNC projects" : "Create Helpers field in Asana"}</button>
          </div>
          <label class="field" style="margin-top: 12px;"><span>Trial workers (emails, comma separated)</span><input type="text" class="table-input" data-team-trial value="${escapeAttr((t.trialWorkerEmails || []).join(", "))}" /></label>
          <label class="field production-checks"><span>Rollout</span><span><input type="checkbox" data-team-all ${t.enabledForAll ? "checked" : ""} /> Enabled for everyone</span></label>
          <div class="inline-actions"><button class="btn primary" type="button" data-action="team-tasks-save">Save team task settings</button></div>
          ${state.teamTasksMessage ? `<div class="notice" style="margin-top: 12px;">${escapeHtml(state.teamTasksMessage)}</div>` : ""}
        </div>
      </section>
    `;
  }

  function renderTaskMapping() {
    const data = state.taskMapping;
    const groups = data?.groups || [];
    const definitions = data?.definitions || [];
    const exactCount = groups.filter(exactSuggestion).length;
    const optionsFor = group => {
      const preferred = (group.suggestions || []).map(s => s.taskDefinitionId);
      const samePhase = definitions.filter(d => d.phaseName === group.phase && !preferred.includes(d.taskDefinitionId));
      const pick = [...(group.suggestions || []), ...samePhase].slice(0, 120);
      return pick.map(d => `<option value="${escapeAttr(d.taskDefinitionId)}">${escapeHtml(`${d.taskName} · ${d.phaseName || "no phase"}`)}</option>`).join("");
    };
    return `
      ${renderTeamTasks()}
      <section class="panel">
        <div class="panel-header">
          <h3 class="panel-title">Task Review</h3>
          <span class="pill">${escapeHtml(data ? `${formatNumber(data.unlinked)} tasks not linked · ${formatNumber(data.unlinked_timed)} with time` : "Loading")}</span>
        </div>
        <div class="panel-body">
          <p class="muted">Older and one-off tasks without a template key, grouped by name and phase (most timed history first). Map a group to a template to bring its history into Task Times, or ignore one-off work. Every decision becomes a rule the nightly rebuild also applies to future tasks.</p>
          <div class="inline-actions">
            <input class="table-input" style="max-width: 280px;" type="text" data-task-mapping-search value="${escapeAttr(state.taskMappingSearch)}" placeholder="Search name or phase" />
            <button class="btn" type="button" data-action="task-mapping-search" ${state.taskMappingLoading ? "disabled" : ""}>Search</button>
            <button class="btn primary" type="button" data-action="task-mapping-accept-exact" ${exactCount && !state.taskMappingLoading ? "" : "disabled"}>Accept ${formatNumber(exactCount)} exact name + phase matches</button>
          </div>
          ${state.taskMappingMessage ? `<div class="notice" style="margin-top: 12px;">${escapeHtml(state.taskMappingMessage)}</div>` : ""}
        </div>
        <div class="panel-body table-wrap">
          <table class="table">
            <thead><tr><th>Task name</th><th>Phase</th><th>Tasks</th><th>With time</th><th>Where</th><th>Map to template</th><th></th></tr></thead>
            <tbody>
              ${groups.map((g, i) => `
                <tr data-mapping-row="${i}">
                  <td><strong>${escapeHtml(g.task_name)}</strong></td>
                  <td>${escapeHtml(g.phase || "-")}</td>
                  <td>${escapeHtml(formatNumber(g.tasks))}</td>
                  <td>${escapeHtml(formatNumber(g.timed_tasks))}</td>
                  <td><small>${escapeHtml((g.portfolios || []).filter(Boolean).join(", "))}<br>${escapeHtml((g.projects || []).filter(Boolean).join(", "))}</small></td>
                  <td><select class="table-input" data-mapping-choice="${i}"><option value="">${g.suggestions?.length ? "Choose…" : "No name match: choose…"}</option>${optionsFor(g)}</select>
                    ${exactSuggestion(g) ? `<br><small>Suggested: same name and phase</small>` : ""}</td>
                  <td class="true-pace-actions">
                    <button class="btn primary compact" type="button" data-action="task-mapping-map" data-index="${i}">Map</button>
                    <button class="btn ghost compact" type="button" data-action="task-mapping-ignore" data-index="${i}">Ignore</button>
                  </td>
                </tr>
              `).join("") || `<tr><td colspan="7">${state.taskMappingLoading ? "Loading…" : "Nothing left to review."}</td></tr>`}
            </tbody>
          </table>
        </div>
      </section>
    `;
  }

  async function loadPeople() {
    state.peopleLoading = true;
    render();
    try {
      state.people = await fetchJson("/api/admin/people");
    } catch (error) {
      state.peopleMessage = error.message || "Could not load people.";
      state.peopleError = true;
    } finally {
      state.peopleLoading = false;
      render();
    }
  }

  const PEOPLE_STATUS = { active: ["good", "Can sign in"], no_sign_in: ["warn", "No password yet"], off: ["", "Access off"] };
  const PEOPLE_ROLES = { worker: "Worker", manager: "Manager", admin: "Admin" };

  function peopleValue(field, fallback = "") {
    return state.peopleDraft[field] ?? fallback;
  }

  function peopleInput(label, field, fallback, attributes = "") {
    return `<label class="field"><span>${escapeHtml(label)}</span><input class="table-input" type="text" autocomplete="off" data-people-field="${escapeAttr(field)}" value="${escapeAttr(peopleValue(field, fallback))}" ${attributes} /></label>`;
  }

  function peopleSelect(label, field, fallback, options, attributes = "") {
    const selected = peopleValue(field, fallback);
    return `<label class="field"><span>${escapeHtml(label)}</span><select class="table-input" data-people-field="${escapeAttr(field)}" ${attributes}>${options.map(([value, name]) => `<option value="${escapeAttr(value)}" ${value === selected ? "selected" : ""}>${escapeHtml(name)}</option>`).join("")}</select></label>`;
  }

  function renderPeople() {
    const data = state.people;
    const message = state.peopleMessage ? `<div class="notice ${state.peopleError ? "risk" : ""}" role="status" style="margin-bottom: 12px;">${escapeHtml(state.peopleMessage)}</div>` : "";
    if (!data) return `<section class="panel"><div class="panel-body">${message}${state.peopleLoading ? "Loading…" : "No people data."}</div></section>`;
    const busy = state.peopleSaving ? "disabled" : "";
    const departments = [["", "Pick one"], ...data.departments.map(name => [name, name])];
    const roles = Object.entries(PEOPLE_ROLES);
    const shopWork = peopleValue("add.shopWork", true);
    const person = data.people.find(row => row.email === state.peopleEdit);
    const shown = data.people.filter(row => state.peopleShowOff || row.status !== "off");
    const offCount = data.people.filter(row => row.status === "off").length;
    const list = `
      <section class="panel">
        <div class="panel-header"><h3 class="panel-title">People</h3><span class="pill">${escapeHtml(`${shown.length} shown`)}</span></div>
        <div class="panel-body table-wrap">
          <table class="table">
            <thead><tr><th>Name</th><th>Email</th><th>Department</th><th>Hours</th><th>Role</th><th>Status</th><th>Last sign-in</th><th></th></tr></thead>
            <tbody>${shown.map(row => `
              <tr>
                <td>${escapeHtml(row.name)}</td>
                <td>${escapeHtml(row.email)}</td>
                <td>${escapeHtml(row.onWorkerList ? row.department || "None" : "Sign-in only")}</td>
                <td>${escapeHtml(row.hoursPerDay ?? (row.onWorkerList ? "Standard" : ""))}</td>
                <td>${escapeHtml(PEOPLE_ROLES[row.role] || row.role)}</td>
                <td><span class="chip ${PEOPLE_STATUS[row.status][0]}">${escapeHtml(PEOPLE_STATUS[row.status][1])}</span></td>
                <td>${row.lastLoginAt ? escapeHtml(new Date(row.lastLoginAt).toLocaleDateString()) : "Never"}</td>
                <td><button class="btn compact" type="button" data-action="people-edit" data-email="${escapeAttr(row.email)}" aria-label="${escapeAttr(`Change ${row.name}`)}" ${busy}>Change</button></td>
              </tr>`).join("")}
            </tbody>
          </table>
          ${offCount ? `<div class="inline-actions" style="margin-top: 12px;"><button class="btn" type="button" data-action="people-toggle-off">${state.peopleShowOff ? "Hide" : "Show"} people with access off (${offCount})</button></div>` : ""}
        </div>
      </section>`;
    const add = `
      <section class="panel">
        <div class="panel-header"><h3 class="panel-title">Add someone</h3></div>
        <div class="panel-body">
          <p class="muted">Use the same email as their Asana account, or their Asana tasks won't show in Hawley.</p>
          <div class="cycle-plan-form">
            ${peopleInput("Name", "add.name", "")}
            ${peopleInput("Asana email", "add.email", "", 'inputmode="email" autocapitalize="none" spellcheck="false"')}
            ${peopleSelect("Role", "add.role", "worker", roles)}
            ${shopWork ? peopleSelect("Department", "add.department", "", departments) : ""}
            ${shopWork ? peopleInput("Hours per day (blank = standard)", "add.hoursPerDay", "", 'inputmode="decimal"') : ""}
            ${peopleInput(shopWork ? "Temporary password (can be set later)" : "Temporary password", "add.password", "", 'autocapitalize="none" spellcheck="false"')}
          </div>
          <label class="muted" style="display: block; margin: 12px 0;"><input type="checkbox" data-people-field="add.shopWork" ${shopWork ? "checked" : ""} /> Does shop work (gets a worker page and counts in shop capacity)</label>
          <div class="inline-actions"><button class="btn primary" type="button" data-action="people-add" ${busy}>Add person</button></div>
        </div>
      </section>`;
    return message + (person ? renderPersonEdit(person, departments, roles, busy) : "") + list + add;
  }

  function renderPersonEdit(person, departments, roles, busy) {
    const self = person.email === String(currentUser()?.username || "").toLowerCase();
    const roleNote = self ? "You can't change your own role." : person.roleLocked ? "This role is fixed in the server settings." : "";
    const button = (action, label, style = "") => `<div class="inline-actions"><button class="btn ${style}" type="button" data-action="${action}" data-email="${escapeAttr(person.email)}" ${busy}>${escapeHtml(label)}</button></div>`;
    return `
      <section class="panel">
        <div class="panel-header"><h3 class="panel-title">${escapeHtml(person.name)}</h3><button class="btn ghost" type="button" data-action="people-close">Close</button></div>
        <div class="panel-body">
          ${person.status === "off" ? `<p class="muted">Access is off. Their history is kept.</p>${button("people-on", "Turn access back on", "primary")}` : `
          ${person.onWorkerList ? `<div class="cycle-plan-form" style="margin-bottom: 16px;">
            ${peopleInput("Name", "edit.name", person.name)}
            ${peopleSelect("Department", "edit.department", person.department, person.department ? departments : [["", "None"], ...departments.slice(1)])}
            ${peopleInput("Hours per day (blank = standard)", "edit.hoursPerDay", person.hoursPerDay ?? "", 'inputmode="decimal"')}
            ${button("people-details", "Save details")}
          </div>` : ""}
          <div class="cycle-plan-form" style="margin-bottom: 16px;">
            ${peopleSelect("Role", "edit.role", person.role, roles, roleNote ? "disabled" : "")}
            ${roleNote ? `<p class="muted">${escapeHtml(roleNote)}</p>` : button("people-role", "Save role")}
          </div>
          <div class="cycle-plan-form" style="margin-bottom: 16px;">
            ${peopleInput("New temporary password", "edit.password", "", 'autocapitalize="none" spellcheck="false"')}
            ${button("people-password", "Set password")}
          </div>
          ${self ? "" : button("people-off", "Turn off access")}`}
        </div>
      </section>`;
  }

  function clearPeopleDraft(prefix) {
    for (const key of Object.keys(state.peopleDraft)) if (key.startsWith(prefix)) delete state.peopleDraft[key];
  }

  async function handlePeopleAction(action, email) {
    if (action === "people-toggle-off") {
      state.peopleShowOff = !state.peopleShowOff;
      return render();
    }
    if (action === "people-edit" || action === "people-close") {
      state.peopleEdit = action === "people-edit" ? email : "";
      state.peopleMessage = "";
      clearPeopleDraft("edit.");
      render();
      if (action === "people-edit") window.scrollTo({ top: 0 });
      return;
    }
    if (state.peopleSaving) return;
    const adding = action === "people-add";
    const prefix = adding ? "add." : "edit.";
    const body = { action: action.replace("people-", ""), email };
    for (const input of root.querySelectorAll("[data-people-field]")) {
      const field = input.dataset.peopleField;
      if (field.startsWith(prefix)) body[field.slice(prefix.length)] = input.type === "checkbox" ? input.checked : input.value;
    }
    if (body.action !== "password" && !adding) delete body.password;
    const person = state.people?.people.find(row => row.email === email);
    const name = adding ? body.name : person?.name;
    if (["add", "role"].includes(body.action) && body.role === "admin" && person?.role !== "admin"
      && !window.confirm(`Make ${name || "this person"} an admin? Admins can release work, change plans and manage people.`)) return;
    if (body.action === "off" && !window.confirm(`Turn off ${name}'s access? They are signed out everywhere and leave the worker list. Their history is kept.`)) return;
    state.peopleSaving = true;
    render();
    try {
      const result = await postJson("/api/admin/people", body);
      state.peopleMessage = result.message;
      state.peopleError = false;
      if (adding) clearPeopleDraft("add.");
      else if (body.action === "password") delete state.peopleDraft["edit.password"];
      else clearPeopleDraft("edit.");
      if (["off", "on"].includes(body.action)) state.peopleEdit = "";
      // Setting your own password signs you out too, so go back to the sign-in form.
      if (body.action === "password" && email === String(currentUser()?.username || "").toLowerCase()) await loadAuth();
    } catch (error) {
      state.peopleMessage = error.message || "Could not save the change.";
      state.peopleError = true;
    } finally {
      state.peopleSaving = false;
    }
    if (adminAllowed()) await loadPeople();
    else render();
    window.scrollTo({ top: 0 });
  }

  async function loadHandoffs() {
    state.handoffsLoading = true;
    render();
    try {
      const f = state.handoffsFilters;
      state.handoffs = await fetchJson(`/api/admin/handoffs?${new URLSearchParams({ cycle: f.cycle, type: f.type })}`);
      if (state.handoffDetail) state.handoffDetail = await fetchJson(`/api/admin/handoffs/detail?id=${state.handoffDetail.handoff.handoff_id}`);
    } catch (error) {
      state.handoffsMessage = error.message || "Could not load handoffs.";
    } finally {
      state.handoffsLoading = false;
      render();
    }
  }

  const HANDOFF_STATUS_TEXT = { open: "Open", packing: "Packing", delivered: "Delivered", received: "Received", short: "Short" };
  const HANDOFF_ISSUE_TEXT = { "": "", missing: "Missing", damaged: "Damaged", wrong: "Wrong part", remake: "Remake", taken: "Taken off cart" };
  const qtyText = value => (value === null || value === undefined ? "" : formatNumber(Number(value)));

  // Handoffs between departments (issue 49): pack at the source, deliver, receive at the destination (the gate).
  function renderHandoffs() {
    const data = state.handoffs;
    const message = state.handoffsMessage ? `<div class="notice" style="margin-top: 12px;">${escapeHtml(state.handoffsMessage)}</div>` : "";
    if (!data) return `<section class="panel"><div class="panel-body">${state.handoffsLoading ? "Loading…" : "No handoff data."}${message}</div></section>`;
    const f = state.handoffsFilters;
    const activeTypes = data.types.filter(type => type.active);
    const typeName = key => data.types.find(type => type.type_key === key)?.name || key;
    const types = `
      <section class="panel">
        <div class="panel-header"><h3 class="panel-title">Handoff types</h3><span class="pill">${escapeHtml(`${activeTypes.length} of ${data.types.length} on`)}</span></div>
        <div class="panel-body">
          <p class="muted">A handoff is a cart, box or frame moving between departments with a list of what should be on it. The source packs it, it is delivered, and the receiving department counts it and ticks the checks: that is the gate. Anything missing, damaged, wrong, taken off the cart or needing a remake is recorded with who and when. Contents are typed in for now; CNC carts will fill from the parts list next.</p>
          ${data.types.map(type => `
            <div class="cycle-plan-form" style="margin-bottom: 12px;">
              <div class="field"><span>${escapeHtml(type.name)}</span><div class="muted">${escapeHtml(`${type.from_stage} → ${type.to_stage} · per ${type.scope === "cycle_phase" ? "cycle and phase" : type.scope === "vin" ? "VIN" : "cycle"} · ${type.notes}`)}</div></div>
              <label class="field"><span>Receiving checks (one per line)</span><textarea class="table-input" rows="2" data-handoff-type-checklist="${escapeAttr(type.type_key)}">${escapeHtml((type.checklist || []).join("\n"))}</textarea></label>
              <label class="field production-checks"><span>State</span><span><input type="checkbox" data-handoff-type-active="${escapeAttr(type.type_key)}" ${type.active ? "checked" : ""} /> On</span></label>
              <div class="inline-actions"><button class="btn" type="button" data-action="handoff-type-save" data-type="${escapeAttr(type.type_key)}">Save</button></div>
            </div>`).join("")}
        </div>
      </section>`;
    const create = `
      <section class="panel">
        <div class="panel-header"><h3 class="panel-title">New handoff</h3></div>
        <div class="panel-body">
          ${activeTypes.length ? `
          <div class="cycle-plan-form">
            <label class="field"><span>Type</span><select data-handoff-new="type">${activeTypes.map(type => `<option value="${escapeAttr(type.type_key)}">${escapeHtml(type.name)}</option>`).join("")}</select></label>
            <label class="field"><span>Cycle</span><select data-handoff-new="cycle"><option value="">—</option>${data.cycles.map(c => `<option value="${escapeAttr(c.cycle_label)}">${escapeHtml(`${c.cycle_label} (${formatDate(c.start_date)})`)}</option>`).join("")}</select></label>
            <label class="field"><span>Phase (phase carts)</span><input type="text" data-handoff-new="phase" placeholder="B" /></label>
            <label class="field"><span>VIN (frames)</span><input type="text" data-handoff-new="vin" placeholder="337" /></label>
          </div>
          <label class="field"><span>Contents: one item per line, "name, quantity"</span><textarea class="table-input" rows="5" data-handoff-new="lines" placeholder="Rib 12 - Frontier, 4&#10;Skin panel L, 2"></textarea></label>
          <div class="inline-actions"><button class="btn primary" type="button" data-action="handoff-create">Create handoff</button></div>` : `<p class="muted">Turn on a handoff type above to start.</p>`}
          ${message}
        </div>
      </section>`;
    const list = `
      <section class="panel">
        <div class="panel-header"><h3 class="panel-title">Handoffs</h3><span class="pill">${escapeHtml(`${data.handoffs.length} shown`)}</span></div>
        <div class="panel-body cycle-plan-form">
          <label class="field"><span>Type</span><select data-handoff-filter="type"><option value="">All types</option>${data.types.map(type => `<option value="${escapeAttr(type.type_key)}" ${f.type === type.type_key ? "selected" : ""}>${escapeHtml(type.name)}</option>`).join("")}</select></label>
          <label class="field"><span>Cycle</span><select data-handoff-filter="cycle"><option value="">All cycles</option>${data.cycles.map(c => `<option value="${escapeAttr(c.cycle_label)}" ${f.cycle === c.cycle_label ? "selected" : ""}>${escapeHtml(c.cycle_label)}</option>`).join("")}</select></label>
          <div class="inline-actions"><button class="btn" type="button" data-action="handoff-filter">Show</button></div>
        </div>
        <div class="panel-body table-wrap">
          <table class="table">
            <thead><tr><th>Handoff</th><th>Type</th><th>Status</th><th>Lines</th><th>Expected</th><th>Packed</th><th>Received</th><th>Short</th><th>Created</th></tr></thead>
            <tbody>
              ${data.handoffs.map(h => `
                <tr>
                  <td><button class="btn" type="button" data-action="handoff-open" data-id="${escapeAttr(h.handoff_id)}">${escapeHtml(h.label)}</button></td>
                  <td>${escapeHtml(typeName(h.type_key))}</td>
                  <td>${escapeHtml(HANDOFF_STATUS_TEXT[h.status] || h.status)}</td>
                  <td>${escapeHtml(formatNumber(h.line_count))}</td>
                  <td>${escapeHtml(qtyText(h.expected_qty))}</td>
                  <td>${escapeHtml(qtyText(h.packed_qty))}</td>
                  <td>${escapeHtml(qtyText(h.received_qty))}</td>
                  <td>${h.short_lines ? `<strong>${escapeHtml(formatNumber(h.short_lines))}</strong>` : ""}</td>
                  <td>${escapeHtml(new Date(h.created_at).toLocaleDateString())}</td>
                </tr>`).join("") || `<tr><td colspan="9">${state.handoffsLoading ? "Loading…" : "No handoffs yet."}</td></tr>`}
            </tbody>
          </table>
        </div>
      </section>`;
    return types + create + (state.handoffDetail ? renderHandoffDetail(state.handoffDetail) : "") + list;
  }

  function renderHandoffDetail(detail) {
    const h = detail.handoff;
    const packing = ["open", "packing"].includes(h.status);
    const receiving = h.status === "delivered";
    const issueSelect = (line, field) => `<select data-handoff-issue="${escapeAttr(line.line_id)}" ${packing || receiving ? "" : "disabled"}>${Object.entries(HANDOFF_ISSUE_TEXT).map(([key, text]) => `<option value="${key}" ${line.issue === key ? "selected" : ""}>${escapeHtml(text || "No issue")}</option>`).join("")}</select>`;
    const checklist = detail.type?.checklist || [];
    return `
      <section class="panel">
        <div class="panel-header">
          <h3 class="panel-title">${escapeHtml(h.label)}</h3>
          <span class="pill">${escapeHtml(HANDOFF_STATUS_TEXT[h.status] || h.status)}</span>
        </div>
        <div class="panel-body">
          <p class="muted">${escapeHtml(`${formatNumber(detail.summary.expected)} expected · ${formatNumber(detail.summary.packed)} packed · ${formatNumber(detail.summary.received)} received · ${detail.summary.shortLines} short line(s)`)}${h.delivered_at ? escapeHtml(` · delivered ${new Date(h.delivered_at).toLocaleString()} by ${h.delivered_by}`) : ""}${h.received_at ? escapeHtml(` · received ${new Date(h.received_at).toLocaleString()} by ${h.received_by}`) : ""}</p>
        </div>
        <div class="panel-body table-wrap">
          <table class="table">
            <thead><tr><th>Item</th><th>Expected</th><th>Packed</th><th>Received</th><th>Issue</th><th>Note</th>${packing ? "<th></th>" : ""}</tr></thead>
            <tbody>
              ${detail.lines.map(line => `
                <tr>
                  <td>${escapeHtml(line.item_name)}</td>
                  <td>${escapeHtml(qtyText(line.expected_qty))}</td>
                  <td>${packing ? `<input type="number" min="0" step="any" class="table-input" style="width: 6em;" data-handoff-packed="${escapeAttr(line.line_id)}" value="${escapeAttr(line.packed_qty ?? line.expected_qty)}" />` : escapeHtml(qtyText(line.packed_qty))}</td>
                  <td>${receiving ? `<input type="number" min="0" step="any" class="table-input" style="width: 6em;" data-handoff-received="${escapeAttr(line.line_id)}" value="${escapeAttr(line.received_qty ?? line.packed_qty ?? "")}" />` : escapeHtml(qtyText(line.received_qty))}</td>
                  <td>${issueSelect(line)}</td>
                  <td>${packing || receiving ? `<input type="text" class="table-input" data-handoff-note="${escapeAttr(line.line_id)}" value="${escapeAttr(line.issue_note)}" />` : escapeHtml(line.issue_note)}</td>
                  ${packing ? `<td><button class="btn" type="button" data-action="handoff-line-remove" data-line="${escapeAttr(line.line_id)}">Remove</button></td>` : ""}
                </tr>`).join("") || `<tr><td colspan="7">No contents yet.</td></tr>`}
            </tbody>
          </table>
        </div>
        <div class="panel-body">
          ${packing ? `
            <label class="field"><span>Add contents ("name, quantity" per line)</span><textarea class="table-input" rows="2" data-handoff-add></textarea></label>
            <div class="inline-actions">
              <button class="btn" type="button" data-action="handoff-lines-add">Add</button>
              <button class="btn" type="button" data-action="handoff-pack">Save packing</button>
              <button class="btn primary" type="button" data-action="handoff-deliver">Mark delivered</button>
            </div>` : ""}
          ${receiving ? `
            ${checklist.map((item, index) => `<label class="production-checks" style="display: block;"><input type="checkbox" data-handoff-check="${index}" /> ${escapeHtml(item)}</label>`).join("")}
            <div class="inline-actions" style="margin-top: 8px;"><button class="btn primary" type="button" data-action="handoff-receive">Receive (gate)</button></div>` : ""}
          <h4 style="margin-top: 16px;">History</h4>
          <ul class="muted">${detail.events.map(event => `<li>${escapeHtml(`${new Date(event.at).toLocaleString()} · ${event.event} · ${event.actor || "system"}`)}</li>`).join("")}</ul>
        </div>
      </section>`;
  }

  function handoffLineInputs(field) {
    const detail = state.handoffDetail;
    return (detail?.lines || []).map(line => ({
      lineId: line.line_id,
      [field]: root.querySelector(`[data-handoff-${field === "packedQty" ? "packed" : "received"}="${line.line_id}"]`)?.value ?? "",
      issue: root.querySelector(`[data-handoff-issue="${line.line_id}"]`)?.value || "",
      issueNote: root.querySelector(`[data-handoff-note="${line.line_id}"]`)?.value || ""
    }));
  }

  async function handoffAction(path, body, done) {
    try {
      state.handoffDetail = await postJson(path, body);
      state.handoffsMessage = done;
    } catch (error) {
      state.handoffsMessage = error.message || "Could not save the handoff.";
    }
    await loadHandoffs();
  }

  async function loadReleases() {
    state.releasesLoading = true;
    render();
    try {
      state.releases = await fetchJson("/api/admin/releases");
    } catch (error) {
      state.releasesMessage = error.message || "Could not load releases.";
    } finally {
      state.releasesLoading = false;
      render();
    }
  }

  const RELEASE_STATUS_TEXT = {
    released: "Released",
    releasing: "Releasing…",
    failed: "Failed",
    due: "Due now",
    upcoming: "Upcoming",
    waiting: "Waits for previous phase",
    gate: "Waits for Frames gate",
    exists: "Already in Asana"
  };

  const FRAMES_GATE_TEXT = {
    open: "Open: A1/A2 work in progress",
    ready: "Ready to pass",
    passing: "Passing…",
    passed: "Passed",
    failed: "Failed; pass again to retry"
  };

  // Frames gate: A1/A2 tasks complete in the Frames project -> Pass releases Phase B into the VIN project and
  // moves the A1/A2 tasks there.
  function renderFramesGate(pilot, createEnabled) {
    const g = pilot.framesGate;
    const result = g.result || {};
    return `
      <div class="notice" style="margin-top: 12px;">
        <strong>Frames gate:</strong> ${escapeHtml(FRAMES_GATE_TEXT[g.status] || g.status)}
        · ${escapeHtml(`${formatNumber(g.complete)} of ${formatNumber(g.total)} A1/A2 tasks complete`)}
        ${g.status === "passed" && result.moved != null ? escapeHtml(` · moved ${result.moved} tasks into the VIN project`) : ""}
        ${g.status === "passed" && result.automatic ? escapeHtml(" · passed automatically") : ""}
        ${g.status === "passed" && result.override ? `<div class="muted">${escapeHtml(`Passed anyway with ${result.openTasks} task(s) open: ${result.reason}`)}</div>` : ""}
        ${g.status === "ready" && g.autoPass ? `<div class="muted">Passes automatically within about 10 minutes, or pass it now.</div>` : ""}
        ${g.status === "open" && g.released && g.autoPass ? `<div class="muted">Passes automatically once every A1/A2 task is complete.</div>` : ""}
        ${result.error ? `<div class="muted">${escapeHtml(result.error)}</div>` : ""}
        ${g.canPass && g.checklist.length ? `<div style="margin-top: 8px;">${g.checklist.map((item, index) => `<label class="production-checks" style="display: block;"><input type="checkbox" data-gate-check="${escapeAttr(pilot.vin)}" data-gate-item="${index}" /> ${escapeHtml(item)}</label>`).join("")}</div>` : ""}
        ${g.status === "passed" && result.checklist?.length ? `<div class="muted">Checked: ${escapeHtml(result.checklist.join("; "))}</div>` : ""}
        ${(g.canPass || g.canOverride) && g.checklist.length && !g.canPass ? `<div style="margin-top: 8px;">${g.checklist.map((item, index) => `<label class="production-checks" style="display: block;"><input type="checkbox" data-gate-check="${escapeAttr(pilot.vin)}" data-gate-item="${index}" /> ${escapeHtml(item)}</label>`).join("")}</div>` : ""}
        ${(g.canPass || g.canOverride) && createEnabled ? `<div class="inline-actions" style="margin-top: 8px;">
          ${g.canPass ? `<button class="btn primary" type="button" data-action="release-frames-gate" data-vin="${escapeAttr(pilot.vin)}">${g.status === "failed" ? "Pass again" : "Pass Frames gate"}</button>` : ""}
          ${g.canOverride ? `<button class="btn" type="button" data-action="release-frames-gate" data-override="1" data-vin="${escapeAttr(pilot.vin)}">Pass anyway…</button>` : ""}
        </div>` : ""}
      </div>`;
  }

  // Collapsible Releases panels: a section's header becomes a summary line. Sections with something to act on open by
  // default; what you open or close is kept while the page refreshes.
  function foldPanel(key, html, summary, defaultOpen) {
    const open = state.releasesFold[key] ?? defaultOpen;
    let out = html.replace('<section class="panel">', `<details class="panel" data-fold="${escapeAttr(key)}" ${open ? "open" : ""}>`);
    const header = out.indexOf('<div class="panel-header">');
    const headerEnd = out.indexOf("</div>", header);
    out = `${out.slice(0, header)}<summary class="panel-header" style="cursor: pointer;">${out.slice(header + '<div class="panel-header">'.length, headerEnd)}${summary ? `<span class="muted" style="margin-left: auto; padding: 0 12px;">${escapeHtml(summary)}</span>` : ""}</summary>${out.slice(headerEnd + "</div>".length)}`;
    const last = out.lastIndexOf("</section>");
    return `${out.slice(0, last)}</details>${out.slice(last + "</section>".length)}`;
  }

  const ACT_ON = new Set(["due", "failed", "releasing"]);
  function nextReleaseText(plan, nameOf) {
    const next = (plan || []).find(p => ["due", "upcoming", "failed", "releasing", "gate", "waiting"].includes(p.status));
    if (!next) return (plan || []).length ? "All released" : "";
    if (next.status === "gate" || next.status === "waiting") return `next: ${nameOf(next)} after the Frames gate`;
    return `next: ${nameOf(next)} ${next.status === "upcoming" ? `due ${formatDate(next.releaseDue)}` : (RELEASE_STATUS_TEXT[next.status] || next.status).toLowerCase()}`;
  }

  // Phase release pilot: a pilot VIN's Asana project starts with Phase A1 and each next phase is released into it
  // a few working days before its cycle. Manual for the pilot; Fabrication projects are not part of this.
  function renderReleases() {
    const data = state.releases;
    const message = state.releasesMessage ? `<div class="notice" style="margin-top: 12px;">${escapeHtml(state.releasesMessage)}</div>` : "";
    if (!data) {
      return `<section class="panel"><div class="panel-body">${state.releasesLoading ? "Loading…" : "No release data."}${message}</div></section>`;
    }
    const intro = `
      <section class="panel">
        <div class="panel-header">
          <h3 class="panel-title">Phase release pilot</h3>
          <span class="pill">${escapeHtml(`${data.pilots.length} pilot VIN${data.pilots.length === 1 ? "" : "s"}`)}</span>
        </div>
        <div class="panel-body">
          <p class="muted">Pilot VINs use the Frames stage: Phase A1 and A2 are released into that cycle's Frames project (FR22.26, a section per VIN). When all of them are complete, passing the Frames gate releases Phase B into the VIN project and moves the A1/A2 tasks there; later phases follow into the VIN project a few working days before each cycle, using the current templates. Releases are manual during the pilot: nothing goes to Asana until you click Release. Existing VIN projects and Fabrication projects are not affected, and Project Creator will refuse full copies for pilot VINs.</p>
          ${data.createEnabled ? "" : `<div class="notice risk">Project creation is in preview mode on this server (HAWLEY_ADMIN_PROJECT_CREATE_ENABLED), so releases are disabled.</div>`}
          <div class="cycle-plan-form" style="margin-top: 12px;">
            <label class="field"><span>VIN (no project yet)</span>
              <select data-release-candidate>
                ${data.candidates.map(c => `<option value="${escapeAttr(c.vin)}">${escapeHtml(`VIN ${c.vin}: ${c.firstPhase} in ${c.firstCycle}${c.firstCycleStart ? ` (starts ${formatDate(c.firstCycleStart)})` : ""}`)}</option>`).join("") || `<option value="">No eligible VINs</option>`}
              </select>
            </label>
            <label class="field"><span>Release lead time (working days)</span><input type="number" min="0" max="20" value="2" data-release-lead-new /></label>
          </div>
          <div class="inline-actions"><button class="btn primary" type="button" data-action="release-enroll" ${data.candidates.length ? "" : "disabled"}>Add to pilot</button></div>
          ${message}
        </div>
      </section>`;
    const pilots = data.pilots.map(pilot => {
      const hasProject = Boolean(pilot.asanaProjectGid);
      const anyReleased = pilot.plan.some(p => p.runId);
      const gate = pilot.framesGate;
      const gateText = gate ? (gate.status === "passed" ? "Frames gate passed" : `Frames gate ${gate.complete} of ${gate.total} done`) : "";
      const summary = [nextReleaseText(pilot.plan, p => p.phase), gateText].filter(Boolean).join(" · ");
      const actOn = pilot.plan.some(p => ACT_ON.has(p.status)) || ["ready", "failed", "passing"].includes(gate?.status);
      return foldPanel(`vin-${pilot.vin}`, `
      <section class="panel">
        <div class="panel-header">
          <h3 class="panel-title">VIN ${escapeHtml(pilot.vin)}</h3>
          ${hasProject ? `<a class="pill" href="https://app.asana.com/0/${escapeAttr(pilot.asanaProjectGid)}" target="_blank" rel="noopener">Open in Asana</a>` : `<span class="pill">No Asana project yet</span>`}
        </div>
        <div class="panel-body">
          <div class="cycle-plan-form">
            <label class="field"><span>Lead time (working days)</span><input type="number" min="0" max="20" value="${escapeAttr(pilot.leadWorkingDays)}" data-release-lead="${escapeAttr(pilot.vin)}" /></label>
            ${hasProject ? "" : `<label class="field"><span>Asana project name (first release creates it)</span><input type="text" value="${escapeAttr(pilot.suggestedProjectName)}" data-release-project-name="${escapeAttr(pilot.vin)}" /></label>`}
          </div>
          <div class="inline-actions">
            <button class="btn" type="button" data-action="release-lead" data-vin="${escapeAttr(pilot.vin)}">Save lead time</button>
            ${anyReleased ? "" : `<button class="btn" type="button" data-action="release-remove" data-vin="${escapeAttr(pilot.vin)}">Remove from pilot</button>`}
          </div>
          ${pilot.lastError ? `<div class="notice risk" style="margin-top: 12px;">Last failure: ${escapeHtml(pilot.lastError)}</div>` : ""}
          ${pilot.framesGate ? renderFramesGate(pilot, data.createEnabled) : ""}
        </div>
        <div class="panel-body table-wrap">
          <table class="table">
            <thead><tr><th>Phase</th><th>Goes to</th><th>Cycle</th><th>Cycle starts</th><th>Release due</th><th>Status</th><th>Tasks</th><th></th></tr></thead>
            <tbody>
              ${pilot.plan.map(p => `
                <tr>
                  <td><strong>${escapeHtml(p.phase)}</strong></td>
                  <td>${p.projectGid ? `<a href="https://app.asana.com/0/${escapeAttr(p.projectGid)}" target="_blank" rel="noopener">${escapeHtml(p.target === "frames" ? p.projectName : "VIN project")}</a>` : escapeHtml(p.target === "frames" ? `Frames: ${p.projectName}` : "VIN project")}</td>
                  <td>${escapeHtml(p.cycleLabel)}</td>
                  <td>${escapeHtml(formatDate(p.cycleStart))}</td>
                  <td>${escapeHtml(formatDate(p.releaseDue))}${p.late ? ` <span class="pill" title="The cycle started without this release. Release it now.">Late</span>` : ""}</td>
                  <td>${escapeHtml(RELEASE_STATUS_TEXT[p.status] || p.status)}${p.releasedAt ? `<div class="muted">${escapeHtml(new Date(p.releasedAt).toLocaleString())}</div>` : ""}</td>
                  <td>${p.taskCount == null ? "" : escapeHtml(formatNumber(p.taskCount))}</td>
                  <td>${p.canRelease && data.createEnabled ? `<button class="btn ${p.status === "due" ? "primary" : ""}" type="button" data-action="release-now" data-vin="${escapeAttr(pilot.vin)}" data-phase="${escapeAttr(p.phase)}">${p.status === "failed" ? "Retry" : "Release now"}</button>` : ""}</td>
                </tr>`).join("") || `<tr><td colspan="8">No production rows for this VIN.</td></tr>`}
            </tbody>
          </table>
        </div>
      </section>`, summary, actOn);
    }).join("");
    const settings = data.settings || {};
    const auto = data.autoRelease || {};
    const automatic = `
      <section class="panel">
        <div class="panel-header">
          <h3 class="panel-title">Automatic release</h3>
          <span class="pill">${escapeHtml(settings.autoVinPhases || settings.autoFabrication ? "On" : "Off")}</span>
        </div>
        <div class="panel-body">
          <p class="muted">When on, Hawley checks every ${escapeHtml(auto.intervalMinutes || 10)} minutes and releases whatever is due: the next phase of each pilot VIN, and the next cycle's Frames, CNC and Fabrication work. A Fabrication project that already exists in Asana (made here or by hand) is never created again.</p>
          <label class="field production-checks"><span>Pilot VIN phases</span><span><input type="checkbox" data-release-auto-vin ${settings.autoVinPhases ? "checked" : ""} /> Release automatically on the due date</span></label>
          <label class="field production-checks"><span>Fabrication projects</span><span><input type="checkbox" data-release-auto-fab ${settings.autoFabrication ? "checked" : ""} /> Create each cycle's Fabrication project and release its Frames and CNC work automatically on the due date</span></label>
          <label class="field"><span>Fabrication lead time (working days)</span><input type="number" min="0" max="20" value="${escapeAttr(settings.fabricationLeadWorkingDays ?? 2)}" data-release-fab-lead /></label>
          <div class="inline-actions"><button class="btn primary" type="button" data-action="release-settings-save">Save automatic release</button></div>
          <p class="muted">${escapeHtml(auto.lastRunAt ? `Last check ${new Date(auto.lastRunAt).toLocaleString()}${auto.lastReleased?.length ? `: released ${auto.lastReleased.join(", ")}` : ": nothing due"}` : "Not run since the last restart.")}</p>
          ${auto.lastError ? `<div class="notice risk">Last automatic release error: ${escapeHtml(auto.lastError)}</div>` : ""}
        </div>
      </section>`;
    const fab = data.fabrication || { plan: [] };
    const fabrication = `
      <section class="panel">
        <div class="panel-header">
          <h3 class="panel-title">Fabrication projects</h3>
          <span class="pill">Full project each cycle</span>
        </div>
        ${fab.lastError ? `<div class="panel-body"><div class="notice risk">${escapeHtml(fab.lastError)}</div></div>` : ""}
        <div class="panel-body table-wrap">
          <table class="table">
            <thead><tr><th>Project</th><th>Cycle</th><th>Cycle starts</th><th>Release due</th><th>Status</th><th>Tasks</th><th></th></tr></thead>
            <tbody>
              ${fab.plan.map(p => `
                <tr>
                  <td><strong>${escapeHtml(p.projectName)}</strong></td>
                  <td>${escapeHtml(p.cycleLabel)}</td>
                  <td>${escapeHtml(formatDate(p.cycleStart))}</td>
                  <td>${escapeHtml(formatDate(p.releaseDue))}${p.late ? ` <span class="pill" title="The cycle started without this release. Release it now.">Late</span>` : ""}</td>
                  <td>${escapeHtml(RELEASE_STATUS_TEXT[p.status] || p.status)}${p.releasedAt ? `<div class="muted">${escapeHtml(new Date(p.releasedAt).toLocaleString())}</div>` : ""}</td>
                  <td>${p.taskCount == null ? "" : escapeHtml(formatNumber(p.taskCount))}</td>
                  <td>${p.canRelease && data.createEnabled ? `<button class="btn ${p.status === "due" ? "primary" : ""}" type="button" data-action="release-fab-now" data-cycle-key="${escapeAttr(p.cycleKey)}" data-project="${escapeAttr(p.projectName)}">${p.status === "failed" ? "Retry" : "Create now"}</button>` : ""}</td>
                </tr>`).join("") || `<tr><td colspan="7">No upcoming Fabrication cycles in the production schedule.</td></tr>`}
            </tbody>
          </table>
        </div>
      </section>`;
    const stageWork = data.stageWork || {};
    const stagePanels = ["frames", "cnc"].map(stageKey => {
      const sw = stageWork[stageKey] || { plan: [], workAreas: [] };
      const areas = (sw.workAreas || []).join("/") || stageKey;
      const about = stageKey === "frames"
        ? "The cycle's Frame-A/B work goes into its Frames project (FR21.26) instead of the Fabrication project. The same FR project holds the pilot VINs' A1/A2 sections."
        : "The cycle's CNC-A/B work goes into its CNC project (CNC21.26) in the CNC portfolio instead of the Fabrication project.";
      const off = !sw.active || !sw.startsFromCycle
        ? `Off: switch ${sw.name || stageKey} on and set its start cycle in Workflow settings. Until then this work stays in the Fabrication project.`
        : `From ${sw.startsFromCycle}.`;
      const html = `
      <section class="panel">
        <div class="panel-header">
          <h3 class="panel-title">${escapeHtml(sw.name || stageKey)} projects</h3>
          <span class="pill">${escapeHtml(`${areas} each cycle`)}</span>
        </div>
        <div class="panel-body"><p class="muted">${escapeHtml(`${about} ${off} Released like Fabrication: by hand here, or automatically with the Fabrication switch.`)}</p></div>
        ${sw.lastError ? `<div class="panel-body"><div class="notice risk">${escapeHtml(sw.lastError)}</div></div>` : ""}
        <div class="panel-body table-wrap">
          <table class="table">
            <thead><tr><th>Project</th><th>Cycle</th><th>Cycle starts</th><th>Release due</th><th>${escapeHtml(areas)} work</th><th>Tasks</th><th></th></tr></thead>
            <tbody>
              ${(sw.plan || []).map(p => `
                <tr>
                  <td>${p.projectGid ? `<a href="https://app.asana.com/0/${escapeAttr(p.projectGid)}" target="_blank" rel="noopener"><strong>${escapeHtml(p.projectName)}</strong></a>` : `<strong>${escapeHtml(p.projectName)}</strong>`}</td>
                  <td>${escapeHtml(p.cycleLabel)}</td>
                  <td>${escapeHtml(formatDate(p.cycleStart))}</td>
                  <td>${escapeHtml(formatDate(p.releaseDue))}${p.late ? ` <span class="pill" title="The cycle started without this release. Release it now.">Late</span>` : ""}</td>
                  <td>${escapeHtml(RELEASE_STATUS_TEXT[p.status] || p.status)}${p.releasedAt ? `<div class="muted">${escapeHtml(new Date(p.releasedAt).toLocaleString())}</div>` : ""}</td>
                  <td>${p.taskCount == null ? "" : escapeHtml(formatNumber(p.taskCount))}</td>
                  <td>${p.canRelease && data.createEnabled ? `<button class="btn ${p.status === "due" ? "primary" : ""}" type="button" data-action="release-stage-work-now" data-stage="${escapeAttr(stageKey)}" data-cycle-key="${escapeAttr(p.cycleKey)}" data-project="${escapeAttr(p.projectName)}">${p.status === "failed" ? "Retry" : "Release now"}</button>` : ""}</td>
                </tr>`).join("") || `<tr><td colspan="7">${escapeHtml(!sw.active || !sw.startsFromCycle ? "Not switched on yet." : `No upcoming cycles with ${areas} work.`)}</td></tr>`}
            </tbody>
          </table>
        </div>
      </section>`;
      const plan = sw.plan || [];
      return foldPanel(`${stageKey}-work`, html, !sw.active || !sw.startsFromCycle ? "Off" : nextReleaseText(plan, p => p.projectName), plan.some(p => ACT_ON.has(p.status)));
    }).join("");
    const autoSummary = settings.autoVinPhases || settings.autoFabrication
      ? [settings.autoVinPhases ? "VIN phases on" : "", settings.autoFabrication ? "Fabrication, Frames and CNC work on" : ""].filter(Boolean).join(" · ")
      : "Off";
    const fabPlan = (data.fabrication || {}).plan || [];
    return intro + renderWorkflow(data.workflow)
      + foldPanel("automatic", automatic, autoSummary, false)
      + pilots
      + stagePanels
      + foldPanel("fabrication", fabrication, nextReleaseText(fabPlan, p => p.projectName), fabPlan.some(p => ACT_ON.has(p.status)));
  }

  // Stages and gates (hb.workflow_stages / hb.workflow_gates). Only the parts already wired into releases are editable;
  // the rest are shown as planned until the handoff engine uses them (issue 49).
  const WIRED_STAGES = new Set(["frames", "cnc"]);
  function renderWorkflow(workflow) {
    if (!workflow) return "";
    const list = value => (value || []).join(", ");
    return `
      <details class="panel">
        <summary class="panel-header" style="cursor: pointer;">
          <h3 class="panel-title">Workflow settings</h3>
          <span class="pill">Departments and hand-off checks</span>
        </summary>
        <div class="panel-body">
          <p class="muted">The map the new system follows: each department, the Asana portfolio its projects go in and how they are named, and the checks before work moves on. Frames is on the new system (pilot VINs and Frame work); CNC can be switched on with a start cycle; "Running today" departments still work the current way and "Not on yet" ones are switched off. Nothing here needs changing for the pilot.</p>
        </div>
        <div class="panel-body table-wrap">
          <table class="table">
            <thead><tr><th>Department</th><th>Asana portfolio</th><th>Project name</th><th>Phases</th><th>Work areas</th><th>Moves into VIN project</th><th>Status</th><th></th></tr></thead>
            <tbody>
              ${workflow.stages.map(stage => WIRED_STAGES.has(stage.stage_key) ? `
                <tr>
                  <td><strong>${escapeHtml(stage.name)}</strong><div class="muted">${escapeHtml(stage.notes)}</div></td>
                  <td>${escapeHtml(stage.portfolio)}</td>
                  <td><input type="text" class="table-input" value="${escapeAttr(stage.project_name_pattern)}" data-stage-pattern="${escapeAttr(stage.stage_key)}" /></td>
                  <td><input type="text" class="table-input" value="${escapeAttr(list(stage.phases))}" data-stage-phases="${escapeAttr(stage.stage_key)}" /></td>
                  <td>${escapeHtml(list(stage.work_areas))}<label class="field" style="margin-top: 6px;"><span>From cycle</span><input type="text" class="table-input" style="width: 7em;" placeholder="C21.26" value="${escapeAttr(stage.starts_from_cycle || "")}" data-stage-start="${escapeAttr(stage.stage_key)}" /></label></td>
                  <td>${stage.moves_to_vin ? "Its phases, at the gate" : ""}</td>
                  <td><label class="production-checks"><input type="checkbox" data-stage-active="${escapeAttr(stage.stage_key)}" ${stage.active ? "checked" : ""} /> On</label></td>
                  <td><button class="btn" type="button" data-action="workflow-stage-save" data-stage="${escapeAttr(stage.stage_key)}">Save</button></td>
                </tr>` : `
                <tr>
                  <td><strong>${escapeHtml(stage.name)}</strong><div class="muted">${escapeHtml(stage.notes)}</div></td>
                  <td>${escapeHtml(stage.portfolio)}</td>
                  <td>${escapeHtml(stage.project_name_pattern)}</td>
                  <td>${escapeHtml(list(stage.phases))}</td>
                  <td>${escapeHtml(list(stage.work_areas))}</td>
                  <td>${stage.moves_to_vin ? "Yes" : ""}</td>
                  <td>${escapeHtml(stage.stage_key === "fabrication" || stage.stage_key === "installation" ? "Running today" : "Not on yet")}</td>
                  <td></td>
                </tr>`).join("")}
            </tbody>
          </table>
          <p class="muted">In project names, {cycle} becomes the cycle number (FR{cycle} → FR22.26), {vin} the VIN and {model} its model. "From cycle" is the first cycle whose Frame work goes into the Frames project instead of the Fabrication project; set it before that cycle's projects are created. Turning Frames off sends pilot VINs' A1/A2 back to the VIN project.</p>
        </div>
        <div class="panel-body">
          ${workflow.gates.map(gate => `
            <div class="cycle-plan-form" style="margin-bottom: 12px;">
              <div class="field"><span>Hand-off check</span><strong>${escapeHtml(gate.name)}</strong><div class="muted">${escapeHtml(`Before a VIN's frame goes to Installation: all its A1/A2 tasks complete. It then passes automatically (if switched on and there are no checks) or an admin passes it on the Releases tab; "Pass anyway" overrides with a reason.`)}</div></div>
              <label class="field"><span>Checks to tick before passing (one per line; leave empty for none)</span><textarea class="table-input" rows="3" data-gate-checklist="${escapeAttr(gate.gate_key)}">${escapeHtml((gate.checklist || []).join("\n"))}</textarea></label>
              <label class="field production-checks"><span>State</span><span><input type="checkbox" data-gate-active="${escapeAttr(gate.gate_key)}" ${gate.active ? "checked" : ""} /> On</span></label>
              <label class="field production-checks"><span>Automatic</span><span><input type="checkbox" data-gate-auto="${escapeAttr(gate.gate_key)}" ${gate.auto_pass ? "checked" : ""} /> Pass automatically when all tasks are complete (only while there are no checks)</span></label>
              <div class="inline-actions"><button class="btn" type="button" data-action="workflow-gate-save" data-gate="${escapeAttr(gate.gate_key)}">Save gate</button></div>
            </div>`).join("")}
        </div>
      </details>`;
  }

  async function loadTemplates() {
    const f = state.templatesFilters;
    state.templatesLoading = true;
    render();
    try {
      state.templates = await fetchJson(`/api/admin/templates?${new URLSearchParams({ phase: f.phase, q: f.q, retired: f.retired ? "1" : "0" })}`);
    } catch (error) {
      state.templatesMessage = error.message || "Could not load templates.";
    } finally {
      state.templatesLoading = false;
      render();
    }
  }

  function minutesText(seconds) {
    return seconds == null ? "" : String(Math.round(Number(seconds) / 6) / 10);
  }

  // Editing state is a plain copy of the version being edited (or a blank new task).
  function startTemplateEdit(row) {
    state.templateEdit = row ? {
      taskDefinitionId: row.task_definition_id,
      taskName: row.task_name || "",
      phaseRecordId: row.phase_record_id || "",
      modelTypeRecordIds: [...(row.model_type_record_ids || [])],
      estimateMinutes: minutesText(row.estimated_task_time_seconds),
      batchEstimateMinutes: minutesText(row.estimated_batch_task_time_seconds),
      quantity: row.quantity ?? "",
      taskOrder: row.task_order ?? "",
      requiredSkillLevel: row.required_skill_level ?? "",
      sopLink: row.sop_link || "",
      taskDescription: row.task_description || "",
      attachmentFiles: [...(row.attachment_files_json || [])],
      retired: Boolean(row.retired),
      appliesFrom: "",
      note: ""
    } : { taskDefinitionId: "", taskName: "", phaseRecordId: "", modelTypeRecordIds: [], estimateMinutes: "", batchEstimateMinutes: "", quantity: "", taskOrder: "", requiredSkillLevel: "", sopLink: "", taskDescription: "", attachmentFiles: [], retired: false, appliesFrom: "", note: "" };
    state.templateDetail = null;
    state.templatesMessage = "";
  }

  // Sends the picked file as the raw request body; the stored record joins this template's attachments.
  async function uploadTemplateFile(file) {
    if (!file || !state.templateEdit) return;
    if (file.size > 50 * 1024 * 1024) {
      state.templateUploadMessage = `${file.name} is over 50 MB.`;
      render();
      return;
    }
    const e = readTemplateEdit();
    state.templateUploading = true;
    state.templateUploadMessage = "";
    render();
    try {
      const result = await fetchJson(`/api/admin/templates/upload?filename=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: { "Content-Type": file.type || "application/octet-stream", Accept: "application/json" },
        body: file
      });
      if (!e.attachmentFiles.some(a => a.sha256 === result.file.sha256)) e.attachmentFiles.push(result.file);
      const files = state.templates?.options?.files;
      if (files && !files.some(x => x.sha256 === result.file.sha256)) files.push(result.file);
      state.templateUploadMessage = `Uploaded ${result.file.filename}. Save the task to keep it.`;
    } catch (error) {
      state.templateUploadMessage = error.message || "Upload failed.";
    } finally {
      state.templateUploading = false;
      render();
    }
  }

  function readTemplateEdit() {
    const e = state.templateEdit;
    const value = name => root.querySelector(`[data-template-field="${name}"]`);
    for (const name of ["taskName", "phaseRecordId", "estimateMinutes", "batchEstimateMinutes", "quantity", "taskOrder", "requiredSkillLevel", "sopLink", "taskDescription", "appliesFrom", "note"]) {
      if (value(name)) e[name] = value(name).value;
    }
    e.retired = Boolean(value("retired")?.checked);
    e.modelTypeRecordIds = [...root.querySelectorAll("[data-template-model]:checked")].map(input => input.value);
    return e;
  }

  function renderTemplateEditor() {
    const e = state.templateEdit;
    if (!e) return "";
    const options = state.templates?.options || {};
    const fileLabel = file => file.filename || file.name || file.key?.split("/").at(-2) || "file";
    const available = (options.files || []).filter(file => !e.attachmentFiles.some(a => a.sha256 === file.sha256));
    const detail = state.templateDetail;
    return `
      <section class="panel">
        <div class="panel-header">
          <h3 class="panel-title">${escapeHtml(e.taskDefinitionId ? `Edit: ${e.taskName}` : "New task template")}</h3>
          <span class="pill">${escapeHtml(e.taskDefinitionId ? "Saving creates a new version" : "Creates version 1")}</span>
        </div>
        <div class="panel-body cycle-plan-form">
          <label class="field cycle-plan-rules"><span>Task name</span><input type="text" data-template-field="taskName" value="${escapeAttr(e.taskName)}" /></label>
          <label class="field"><span>Phase</span><select data-template-field="phaseRecordId"><option value="">Choose…</option>${(options.phases || []).map(p => `<option value="${escapeAttr(p.phase_record_id)}" ${p.phase_record_id === e.phaseRecordId ? "selected" : ""}>${escapeHtml(p.phase_name)}</option>`).join("")}</select></label>
          <label class="field"><span>Estimate (min)</span><input type="number" min="0" step="0.1" data-template-field="estimateMinutes" value="${escapeAttr(e.estimateMinutes)}" /></label>
          <label class="field"><span>Batch estimate (min)</span><input type="number" min="0" step="0.1" data-template-field="batchEstimateMinutes" value="${escapeAttr(e.batchEstimateMinutes)}" /></label>
          <label class="field"><span>Quantity</span><input type="number" min="0" step="any" data-template-field="quantity" value="${escapeAttr(e.quantity)}" /></label>
          <label class="field"><span>Order</span><input type="number" step="any" data-template-field="taskOrder" value="${escapeAttr(e.taskOrder)}" /></label>
          <label class="field"><span>Required skill level</span><input type="number" step="any" data-template-field="requiredSkillLevel" value="${escapeAttr(e.requiredSkillLevel)}" /></label>
          <label class="field cycle-plan-rules"><span>SOP link</span><input type="url" data-template-field="sopLink" value="${escapeAttr(e.sopLink)}" placeholder="https://…" /></label>
          <label class="field production-checks"><span>Models</span>${(options.models || []).map(m => `<span><input type="checkbox" data-template-model value="${escapeAttr(m.model_record_id)}" ${e.modelTypeRecordIds.includes(m.model_record_id) ? "checked" : ""} /> ${escapeHtml(m.model_name)}</span>`).join("")}</label>
        </div>
        <div class="panel-body">
          <label class="field"><span>Description</span><textarea class="table-input" rows="3" data-template-field="taskDescription">${escapeHtml(e.taskDescription)}</textarea></label>
          <div class="field" style="margin-top: 12px;"><span>Attachments</span>
            ${e.attachmentFiles.map((file, i) => `<div class="inline-actions"><span>${escapeHtml(fileLabel(file))}</span><button class="btn ghost compact" type="button" data-action="template-remove-file" data-index="${i}">Remove</button></div>`).join("") || `<span class="muted">None</span>`}
            <div class="inline-actions"><select class="table-input" style="max-width: 360px;" data-template-add-file><option value="">Add a stored file…</option>${available.map(file => `<option value="${escapeAttr(file.sha256)}">${escapeHtml(fileLabel(file))}</option>`).join("")}</select>
            <button class="btn compact" type="button" data-action="template-add-file">Add</button></div>
            ${options.uploadEnabled
              ? `<div class="inline-actions"><label class="btn compact" style="cursor: pointer;">${state.templateUploading ? "Uploading…" : "Upload file…"}<input type="file" data-template-upload hidden ${state.templateUploading ? "disabled" : ""} /></label><span class="muted">Up to 50 MB. It's attached here and goes to Asana with the task once you save.</span></div>`
              : `<span class="muted">Uploading new files isn't set up yet (the app needs a storage write key). Files already stored can be added above.</span>`}
            ${state.templateUploadMessage ? `<div class="notice" style="margin-top: 8px;">${escapeHtml(state.templateUploadMessage)}</div>` : ""}
          </div>
        </div>
        <div class="panel-body cycle-plan-publish">
          <label class="field"><span>Applies from</span><select data-template-field="appliesFrom"><option value="">Now</option>${(options.cycles || []).map(c => { const key = `${c.year}:${c.cycle}`; return `<option value="${escapeAttr(key)}" ${e.appliesFrom === key ? "selected" : ""}>${escapeHtml(`C${c.cycle}.${String(c.year).slice(-2)} (${formatDate(c.start_date)})`)}</option>`; }).join("")}</select></label>
          <label class="field"><span>Reason</span><input type="text" data-template-field="note" value="${escapeAttr(e.note)}" placeholder="What changed and why" /></label>
          ${e.taskDefinitionId ? `<label class="field production-checks"><span>Retire</span><span><input type="checkbox" data-template-field="retired" ${e.retired ? "checked" : ""} /> No longer used</span></label>` : ""}
          <button class="btn primary" type="button" data-action="template-save" ${state.templatesLoading ? "disabled" : ""}>Save</button>
          <button class="btn ghost" type="button" data-action="template-cancel">Cancel</button>
        </div>
        ${detail ? `
          <div class="panel-body">
            <p class="muted">${escapeHtml(`Used by ${formatNumber(detail.usage?.occurrences || 0)} work occurrences (${formatNumber(detail.usage?.completed || 0)} completed). Current version: ${detail.currentVersionNumber}.`)}</p>
            ${detail.versions.map(v => `<p><strong>v${v.version_number}</strong> · ${escapeHtml(v.effective_from_year ? `applies from C${v.effective_from_cycle}.${String(v.effective_from_year).slice(-2)}` : "applies immediately")} · ${escapeHtml(v.task_name)} · ${escapeHtml(formatDuration(v.estimated_task_time_seconds) || "no estimate")}${v.retired ? " · retired" : ""} · ${escapeHtml(v.created_by || "import")} ${escapeHtml(v.note ? `· ${v.note}` : "")}</p>`).join("")}
          </div>` : ""}
      </section>
    `;
  }

  function renderTemplates() {
    const data = state.templates;
    const f = state.templatesFilters;
    const rows = data?.rows || [];
    const phases = data?.options?.phases || [];
    return `
      ${renderTemplateEditor()}
      <section class="panel">
        <div class="panel-header">
          <h3 class="panel-title">Task Templates</h3>
          <span class="pill">${escapeHtml(data ? `${formatNumber(rows.length)} templates` : "Loading")}</span>
        </div>
        <div class="panel-body cycle-plan-form">
          <label class="field"><span>Phase</span><select data-templates-filter="phase"><option value="">All phases</option>${phases.map(p => `<option value="${escapeAttr(p.phase_name)}" ${f.phase === p.phase_name ? "selected" : ""}>${escapeHtml(p.phase_name)}</option>`).join("")}</select></label>
          <label class="field"><span>Name contains</span><input type="text" data-templates-filter="q" value="${escapeAttr(f.q)}" /></label>
          <label class="field production-checks"><span>Show</span><span><input type="checkbox" data-templates-filter="retired" ${f.retired ? "checked" : ""} /> Retired too</span></label>
        </div>
        <div class="panel-body">
          <div class="inline-actions">
            <button class="btn" type="button" data-action="templates-load" ${state.templatesLoading ? "disabled" : ""}>Search</button>
            <button class="btn primary" type="button" data-action="template-new">New task</button>
          </div>
          <p class="muted">Edits are saved as new versions. "Applies from" a future cycle keeps the current version live until that cycle starts; released work keeps the version it was released with. Project Creator uses the current version.</p>
          ${state.templatesMessage ? `<div class="notice">${escapeHtml(state.templatesMessage)}</div>` : ""}
        </div>
        <div class="panel-body table-wrap">
          <table class="table task-times-table">
            <thead><tr><th>Task</th><th>Phase</th><th>Estimate</th><th>Avg actual</th><th>Version</th><th>SOP / files</th><th></th></tr></thead>
            <tbody>
              ${rows.map((row, i) => `
                <tr>
                  <td style="text-align: left;"><strong>${escapeHtml(row.task_name)}</strong>${row.retired ? " <small>(retired)</small>" : ""}</td>
                  <td>${escapeHtml(row.phase_name || "")}</td>
                  <td>${escapeHtml(formatDuration(row.estimated_task_time_seconds))}</td>
                  <td>${escapeHtml(row.avg_time_seconds ? `${formatDuration(row.avg_time_seconds)} (${row.avg_time_input_count || 0})` : "")}</td>
                  <td>${escapeHtml(`v${row.version_number}${row.latest_version_number > row.version_number ? ` (v${row.latest_version_number} scheduled)` : ""}`)}</td>
                  <td>${row.sop_link ? `<a href="${escapeAttr(row.sop_link)}" target="_blank" rel="noopener">SOP</a>` : ""} ${escapeHtml((row.attachment_files_json || []).length ? `${row.attachment_files_json.length} file(s)` : "")}</td>
                  <td><button class="btn ghost compact" type="button" data-action="template-edit" data-index="${i}">Edit</button></td>
                </tr>
              `).join("") || `<tr><td colspan="7">${state.templatesLoading ? "Loading…" : "No templates match."}</td></tr>`}
            </tbody>
          </table>
        </div>
      </section>
    `;
  }

  function renderApp() {
    if (state.loading) {
      return `
        <div class="admin-shell">
          ${renderTopbar()}
          <main class="admin-main"><div class="notice">Loading Hawley Admin.</div></main>
        </div>
      `;
    }
    if (state.error) {
      return `
        <div class="admin-shell">
          ${renderTopbar()}
          <main class="admin-main"><div class="notice risk">${escapeHtml(state.error)}</div></main>
        </div>
      `;
    }
    return `
      <div class="admin-shell">
        ${renderTopbar()}
        <main class="admin-main">
          ${state.activeView === "project" ? renderProjectCreator() : state.activeView === "cycles" ? renderCyclePlanner() : state.activeView === "production" ? renderProductionTable() : state.activeView === "task-times" ? renderTaskTimes() : state.activeView === "task-mapping" ? renderTaskMapping() : state.activeView === "templates" ? renderTemplates() : state.activeView === "releases" ? renderReleases() : state.activeView === "handoffs" ? renderHandoffs() : state.activeView === "people" ? renderPeople() : renderDashboard()}
        </main>
      </div>
    `;
  }

  function render() {
    const account = accountAuth();
    if (account.active && !account.authenticated) {
      root.innerHTML = renderLogin();
      return;
    }
    if (!adminAllowed()) {
      root.innerHTML = renderDenied();
      return;
    }
    root.innerHTML = renderApp();
  }

  root.addEventListener("toggle", event => {
    const key = event.target?.dataset?.fold;
    if (key) state.releasesFold[key] = event.target.open;
  }, true);

  root.addEventListener("click", async event => {
    const viewButton = event.target.closest("[data-view]");
    if (viewButton) {
      state.activeView = ["project", "cycles", "production", "task-times", "task-mapping", "templates", "releases", "handoffs", "people"].includes(viewButton.dataset.view) ? viewButton.dataset.view : "dashboard";
      render();
      if (state.activeView === "cycles") {
        if (!state.cyclePlanner) await loadCyclePlanner();
      } else if (state.activeView === "production") {
        if (!state.production) await loadProductionTable();
      } else if (state.activeView === "task-times") {
        if (!state.taskTimes) await loadTaskTimes();
      } else if (state.activeView === "task-mapping") {
        if (!state.taskMapping) await loadTaskMapping();
      } else if (state.activeView === "templates") {
        if (!state.templates) await loadTemplates();
      } else if (state.activeView === "releases") {
        if (!state.releases) await loadReleases();
      } else if (state.activeView === "handoffs") {
        if (!state.handoffs) await loadHandoffs();
      } else if (state.activeView === "people") {
        if (!state.people) await loadPeople();
      } else if (state.activeView === "project" && !state.project && !state.projectLoading) {
        try {
          await loadProjectCreator();
        } catch (error) {
          state.createMessage = error.message || "Could not load Project Creator.";
          render();
        }
      } else if (state.activeView === "dashboard" && !state.dashboard && !dashboardRefreshInFlight) {
        await refreshDashboardSilently();
      }
      return;
    }

    const cycleButton = event.target.closest("[data-cycle]");
    if (cycleButton) {
      state.selectedCycle = cycleButton.dataset.cycle || "";
      state.selectedCycleRecordId = cycleButton.dataset.cycleRecordId || "";
      state.selectedCycleYear = cycleButton.dataset.cycleYear || "";
      state.selectedCycleKey = cycleButton.dataset.cycleKey || "";
      state.projectName = "";
      state.projectNameDirty = false;
      if (state.projectType === "VIN") state.selectedVin = "";
      await loadProjectCreator({
        cycle: state.selectedCycle,
        cycleRecordId: state.selectedCycleRecordId,
        cycleYear: state.selectedCycleYear,
        cycleKey: state.selectedCycleKey,
        vin: state.selectedVin
      });
      return;
    }

    const typeButton = event.target.closest("[data-project-type]");
    if (typeButton) {
      state.projectType = typeButton.dataset.projectType === "Fabrication" ? "Fabrication" : "VIN";
      state.projectName = "";
      state.projectNameDirty = false;
      if (state.projectType === "Fabrication") state.selectedVin = "";
      await loadProjectCreator({ projectType: state.projectType, vin: state.selectedVin });
      return;
    }

    const vinButton = event.target.closest("[data-vin-choice]");
    if (vinButton) {
      state.selectedVin = vinButton.dataset.vinChoice || "";
      state.projectName = "";
      state.projectNameDirty = false;
      await loadProjectCreator({ vin: state.selectedVin });
      return;
    }

    const vinLink = event.target.closest("[data-production-vin]");
    if (vinLink) {
      state.productionFilters = { ...state.productionFilters, vin: vinLink.dataset.productionVin, cycle: "", phase: "" };
      render();
      return;
    }

    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "reload") {
      await loadAll();
      if (state.activeView === "people") await loadPeople();
    } else if (action === "logout") {
      await logout();
    } else if (action === "templates-load") {
      for (const input of root.querySelectorAll("[data-templates-filter]")) state.templatesFilters[input.dataset.templatesFilter] = input.type === "checkbox" ? input.checked : input.value;
      await loadTemplates();
    } else if (action === "template-new") {
      startTemplateEdit(null);
      render();
    } else if (action === "template-edit") {
      const row = state.templates?.rows?.[Number(event.target.closest("[data-index]")?.dataset.index)];
      if (!row) return;
      startTemplateEdit(row);
      render();
      window.scrollTo({ top: 0, behavior: "smooth" });
      try {
        const detail = await fetchJson(`/api/admin/templates/detail?id=${encodeURIComponent(row.task_definition_id)}`);
        // Start from the newest version so a scheduled change is not silently undone by the next save.
        const latest = detail.versions[0];
        if (latest && latest.version_number !== row.version_number) {
          startTemplateEdit(latest);
          state.templatesMessage = `Editing from scheduled version v${latest.version_number}; v${row.version_number} is live until it takes effect.`;
        }
        state.templateDetail = detail;
        render();
      } catch {}
    } else if (action === "template-cancel") {
      state.templateEdit = null;
        state.templateUploadMessage = "";
      state.templateDetail = null;
      render();
    } else if (action === "template-add-file" || action === "template-remove-file") {
      const e = readTemplateEdit();
      if (action === "template-add-file") {
        const sha = root.querySelector("[data-template-add-file]")?.value;
        const file = (state.templates?.options?.files || []).find(x => x.sha256 === sha);
        if (file) e.attachmentFiles.push(file);
        state.templateUploadMessage = file ? "" : "Pick a stored file in the list first, or use Upload file for a new one.";
      } else {
        e.attachmentFiles.splice(Number(event.target.closest("[data-index]")?.dataset.index), 1);
      }
      render();
    } else if (action === "template-save") {
      const e = readTemplateEdit();
      const [year, cycle] = String(e.appliesFrom || "").split(":");
      state.templatesLoading = true;
      render();
      try {
        const result = await postJson("/api/admin/templates/save", { ...e, appliesFrom: year ? { year: Number(year), cycle: Number(cycle) } : null });
        state.templatesMessage = `Saved version ${result.versionNumber} of "${e.taskName}"${result.inEffect ? " - in effect now" : ` - takes effect C${result.effectiveFrom.cycle}.${String(result.effectiveFrom.year).slice(-2)}`}.`;
        state.templateEdit = null;
        state.templateUploadMessage = "";
        state.templateDetail = null;
        state.templatesLoading = false;
        await loadTemplates();
      } catch (error) {
        state.templatesMessage = error.message || "Could not save the template.";
        state.templatesLoading = false;
        render();
      }
    } else if (action === "release-settings-save") {
      const autoVinPhases = Boolean(root.querySelector("[data-release-auto-vin]")?.checked);
      const autoFabrication = Boolean(root.querySelector("[data-release-auto-fab]")?.checked);
      if ((autoVinPhases || autoFabrication) && !window.confirm("Turn on automatic release? Hawley will create Asana projects and tasks on their due dates without a click.")) return;
      try {
        await postJson("/api/admin/releases/settings", {
          autoVinPhases,
          autoFabrication,
          fabricationLeadWorkingDays: Number(root.querySelector("[data-release-fab-lead]")?.value || 2)
        });
        state.releasesMessage = "Automatic release saved.";
      } catch (error) {
        state.releasesMessage = error.message || "Could not save automatic release.";
      }
      await loadReleases();
    } else if (action === "release-stage-work-now") {
      const { stage, cycleKey, project } = event.target.closest("[data-action]").dataset;
      if (!window.confirm(`Release ${cycleKey}'s ${stage === "cnc" ? "CNC" : "Frame"} work into ${project} now? Its tasks become visible to leads and workers.`)) return;
      state.releasesMessage = "Releasing…";
      render();
      try {
        const result = await postJson("/api/admin/releases/stage-work", { stageKey: stage, cycleKey });
        state.releasesMessage = result.message;
      } catch (error) {
        state.releasesMessage = error.message || "Could not release the Frame work.";
      }
      await loadReleases();
    } else if (action === "release-fab-now") {
      const { cycleKey, project } = event.target.closest("[data-action]").dataset;
      if (!window.confirm(`Create ${project} in Asana now? Its tasks become visible to leads and workers.`)) return;
      state.releasesMessage = "Creating…";
      render();
      try {
        const result = await postJson("/api/admin/releases/fabrication", { cycleKey });
        state.releasesMessage = result.message;
      } catch (error) {
        state.releasesMessage = error.message || "Could not create the Fabrication project.";
      }
      await loadReleases();
    } else if (action?.startsWith("people-")) {
      await handlePeopleAction(action, event.target.closest("[data-action]").dataset.email || "");
    } else if (action === "handoff-type-save") {
      const key = event.target.closest("[data-action]").dataset.type;
      try {
        await postJson("/api/admin/handoffs/type", {
          typeKey: key,
          checklist: root.querySelector(`[data-handoff-type-checklist="${key}"]`)?.value || "",
          active: Boolean(root.querySelector(`[data-handoff-type-active="${key}"]`)?.checked)
        });
        state.handoffsMessage = "Handoff type saved.";
      } catch (error) {
        state.handoffsMessage = error.message || "Could not save the handoff type.";
      }
      await loadHandoffs();
    } else if (action === "handoff-create") {
      const value = name => root.querySelector(`[data-handoff-new="${name}"]`)?.value || "";
      await handoffAction("/api/admin/handoffs/create", { typeKey: value("type"), cycleLabel: value("cycle"), phase: value("phase"), vin: value("vin"), lines: value("lines") }, "Handoff created.");
    } else if (action === "handoff-filter") {
      for (const input of root.querySelectorAll("[data-handoff-filter]")) state.handoffsFilters[input.dataset.handoffFilter] = input.value;
      await loadHandoffs();
    } else if (action === "handoff-open") {
      try {
        state.handoffDetail = await fetchJson(`/api/admin/handoffs/detail?id=${event.target.closest("[data-action]").dataset.id}`);
        state.handoffsMessage = "";
      } catch (error) {
        state.handoffsMessage = error.message || "Could not open the handoff.";
      }
      render();
    } else if (action === "handoff-lines-add") {
      await handoffAction("/api/admin/handoffs/lines", { id: state.handoffDetail.handoff.handoff_id, add: root.querySelector("[data-handoff-add]")?.value || "" }, "Contents added.");
    } else if (action === "handoff-line-remove") {
      await handoffAction("/api/admin/handoffs/lines", { id: state.handoffDetail.handoff.handoff_id, remove: [event.target.closest("[data-action]").dataset.line] }, "Line removed.");
    } else if (action === "handoff-pack") {
      await handoffAction("/api/admin/handoffs/pack", { id: state.handoffDetail.handoff.handoff_id, lines: handoffLineInputs("packedQty") }, "Packing saved.");
    } else if (action === "handoff-deliver") {
      const id = state.handoffDetail.handoff.handoff_id;
      try {
        await postJson("/api/admin/handoffs/pack", { id, lines: handoffLineInputs("packedQty") });
      } catch (error) {
        state.handoffsMessage = error.message || "Could not save packing.";
        render();
        return;
      }
      if (!window.confirm("Mark this handoff delivered? Its contents are fixed from here; the receiving department counts it next.")) return;
      await handoffAction("/api/admin/handoffs/deliver", { id }, "Delivered. The receiving department counts it next.");
    } else if (action === "handoff-receive") {
      const detail = state.handoffDetail;
      const checklist = detail.type?.checklist || [];
      const checked = [...root.querySelectorAll("[data-handoff-check]")].filter(input => input.checked).map(input => checklist[Number(input.dataset.handoffCheck)]);
      await handoffAction("/api/admin/handoffs/receive", { id: detail.handoff.handoff_id, lines: handoffLineInputs("receivedQty"), checked }, "Received.");
    } else if (action === "workflow-stage-save") {
      const key = event.target.closest("[data-action]").dataset.stage;
      try {
        await postJson("/api/admin/workflow/stage", {
          stageKey: key,
          phases: root.querySelector(`[data-stage-phases="${key}"]`)?.value || "",
          projectNamePattern: root.querySelector(`[data-stage-pattern="${key}"]`)?.value || "",
          startsFromCycle: root.querySelector(`[data-stage-start="${key}"]`)?.value || "",
          active: Boolean(root.querySelector(`[data-stage-active="${key}"]`)?.checked)
        });
        state.releasesMessage = "Stage saved.";
      } catch (error) {
        state.releasesMessage = error.message || "Could not save the stage.";
      }
      await loadReleases();
    } else if (action === "workflow-gate-save") {
      const key = event.target.closest("[data-action]").dataset.gate;
      try {
        await postJson("/api/admin/workflow/gate", {
          gateKey: key,
          checklist: root.querySelector(`[data-gate-checklist="${key}"]`)?.value || "",
          active: Boolean(root.querySelector(`[data-gate-active="${key}"]`)?.checked),
          autoPass: Boolean(root.querySelector(`[data-gate-auto="${key}"]`)?.checked)
        });
        state.releasesMessage = "Gate saved.";
      } catch (error) {
        state.releasesMessage = error.message || "Could not save the gate.";
      }
      await loadReleases();
    } else if (action === "release-frames-gate") {
      const button = event.target.closest("[data-action]");
      const vin = button.dataset.vin;
      const override = button.dataset.override === "1";
      const pilot = (state.releases?.pilots || []).find(p => String(p.vin) === String(vin));
      const checklist = pilot?.framesGate?.checklist || [];
      const ticked = [...root.querySelectorAll(`[data-gate-check="${vin}"]`)].filter(input => input.checked).map(input => checklist[Number(input.dataset.gateItem)]);
      if (ticked.length < checklist.length) {
        state.releasesMessage = "Tick every gate check before passing the Frames gate.";
        render();
        return;
      }
      let reason = "";
      if (override) {
        const open = (pilot?.framesGate?.total || 0) - (pilot?.framesGate?.complete || 0);
        reason = (window.prompt(`Pass the Frames gate for VIN ${vin} with ${open} A1/A2 task(s) still open? The open tasks move into the VIN project too. Reason:`) || "").trim();
        if (!reason) return;
      } else if (!window.confirm(`Pass the Frames gate for VIN ${vin}? Hawley releases the next phase into the VIN project and moves the A1/A2 tasks there.`)) return;
      try {
        const result = await postJson("/api/admin/releases/frames-gate", { vin, checked: ticked, override, reason });
        state.releasesMessage = result.message;
      } catch (error) {
        state.releasesMessage = error.message || "Could not pass the Frames gate.";
      }
      await loadReleases();
    } else if (action === "release-enroll") {
      const vin = root.querySelector("[data-release-candidate]")?.value || "";
      const leadWorkingDays = Number(root.querySelector("[data-release-lead-new]")?.value || 2);
      if (!vin || !window.confirm(`Add VIN ${vin} to the phase release pilot? Nothing is sent to Asana until you release a phase.`)) return;
      try {
        await postJson("/api/admin/releases/pilot", { vin, leadWorkingDays });
        state.releasesMessage = `VIN ${vin} added to the pilot.`;
      } catch (error) {
        state.releasesMessage = error.message || "Could not add the VIN.";
      }
      await loadReleases();
    } else if (action === "release-lead") {
      const vin = event.target.closest("[data-action]").dataset.vin;
      try {
        await postJson("/api/admin/releases/pilot", { vin, leadWorkingDays: Number(root.querySelector(`[data-release-lead="${vin}"]`)?.value || 2) });
        state.releasesMessage = `Lead time saved for VIN ${vin}.`;
      } catch (error) {
        state.releasesMessage = error.message || "Could not save the lead time.";
      }
      await loadReleases();
    } else if (action === "release-remove") {
      const vin = event.target.closest("[data-action]").dataset.vin;
      if (!window.confirm(`Remove VIN ${vin} from the pilot? It can then be created the old way in Project Creator.`)) return;
      try {
        await postJson("/api/admin/releases/pilot", { vin, remove: true });
        state.releasesMessage = `VIN ${vin} removed from the pilot.`;
      } catch (error) {
        state.releasesMessage = error.message || "Could not remove the VIN.";
      }
      await loadReleases();
    } else if (action === "release-now") {
      const { vin, phase } = event.target.closest("[data-action]").dataset;
      const projectName = root.querySelector(`[data-release-project-name="${vin}"]`)?.value || "";
      if (!window.confirm(`Release VIN ${vin} Phase ${phase} to Asana now?${projectName ? ` This creates the Asana project "${projectName}".` : ""} Its tasks become visible to leads and workers.`)) return;
      state.releasesMessage = "Releasing…";
      render();
      try {
        const result = await postJson("/api/admin/releases/release", { vin, phase, projectName });
        state.releasesMessage = result.message;
      } catch (error) {
        state.releasesMessage = error.message || "Could not release the phase.";
      }
      await loadReleases();
    } else if (action === "team-tasks-setup") {
      if (!window.confirm("Create (if needed) the Asana Helpers field and add it to every VIN project with open work?")) return;
      state.teamTasksMessage = "Working…";
      render();
      try {
        const result = await postJson("/api/admin/team-tasks/setup", {});
        state.teamTasksMessage = `Helpers field ready; added to ${result.attached} of ${result.projects} open VIN, Fabrication, Frames and CNC projects${result.failed.length ? ` (${result.failed.length} failed)` : ""}.`;
        state.teamTasks = await fetchJson("/api/admin/team-tasks");
      } catch (error) {
        state.teamTasksMessage = error.message || "Could not set up the Helpers field.";
      }
      render();
    } else if (action === "team-tasks-save") {
      try {
        state.teamTasks = await postJson("/api/admin/team-tasks/settings", {
          trialWorkerEmails: root.querySelector("[data-team-trial]")?.value || "",
          enabledForAll: Boolean(root.querySelector("[data-team-all]")?.checked)
        });
        state.teamTasksMessage = state.teamTasks.enabledForAll ? "Team tasks enabled for everyone." : `Trial workers: ${state.teamTasks.trialWorkerEmails.join(", ") || "none"}.`;
      } catch (error) {
        state.teamTasksMessage = error.message || "Could not save.";
      }
      render();
    } else if (action === "task-mapping-search") {
      state.taskMappingSearch = root.querySelector("[data-task-mapping-search]")?.value || "";
      await loadTaskMapping();
    } else if (action === "task-mapping-accept-exact") {
      const rules = (state.taskMapping?.groups || []).map(g => ({ g, s: exactSuggestion(g) })).filter(x => x.s)
        .map(({ g, s }) => ({ name: g.norm_name, phase: g.phase, action: "map", taskDefinitionId: s.taskDefinitionId }));
      if (!rules.length || !window.confirm(`Map ${rules.length} task groups to the template with the same name and phase?`)) return;
      await saveTaskMapping(rules, `Accepted ${rules.length} exact matches`);
    } else if (action === "task-mapping-map" || action === "task-mapping-ignore") {
      const index = Number(event.target.closest("[data-index]")?.dataset.index);
      const group = state.taskMapping?.groups?.[index];
      if (!group) return;
      if (action === "task-mapping-ignore") {
        await saveTaskMapping([{ name: group.norm_name, phase: group.phase, action: "ignore" }], `Ignored "${group.task_name}"`);
      } else {
        const choice = root.querySelector(`[data-mapping-choice="${index}"]`)?.value || exactSuggestion(group)?.taskDefinitionId || "";
        if (!choice) { state.taskMappingMessage = "Choose a template first."; render(); return; }
        await saveTaskMapping([{ name: group.norm_name, phase: group.phase, action: "map", taskDefinitionId: choice }], `Mapped "${group.task_name}"`);
      }
    } else if (action === "task-times-load") {
      for (const input of root.querySelectorAll("[data-task-times-filter]")) state.taskTimesFilters[input.dataset.taskTimesFilter] = input.value;
      await loadTaskTimes();
    } else if (action === "production-load") {
      state.productionFilters.year = root.querySelector('[data-production-filter="year"]')?.value || state.productionFilters.year;
      state.productionFilters.cycle = "";
      await loadProductionTable();
    } else if (action === "production-clear") {
      state.productionFilters = { ...state.productionFilters, cycle: "", phase: "", vin: "", vinsOnly: false, withTasks: false };
      render();
    } else if (action === "cycle-plan-load") {
      state.cyclePlanYear = root.querySelector("[data-cycle-plan-year]")?.value || state.cyclePlanYear;
      state.cyclePlanShowYear = "";
      await loadCyclePlanner();
    } else if (action === "cycle-plan-balance") {
      // Typed lengths stay fixed; every other future cycle shares the remaining working days, longest first.
      root.querySelector('[data-action="cycle-plan-preview"]')?.click();
    } else if (action === "cycle-plan-reset") {
      root.querySelectorAll('[data-cycle-plan="lengthRules"], [data-cycle-plan-next="lengthRules"]').forEach(input => { input.value = ""; });
      root.querySelector('[data-action="cycle-plan-preview"]')?.click();
    } else if (action === "cycle-plan-asana-options") {
      state.cyclePlanLoading = true;
      render();
      try {
        const result = await postJson("/api/admin/cycle-planner/asana-options", { year: Number(state.cyclePlanYear) });
        await loadCyclePlanner();
        state.cyclePlanMessage = `Added ${result.added.length} Cycle options to Asana${result.failed.length ? `; could not add ${result.failed.join(", ")}` : ""}.`;
      } catch (error) {
        state.cyclePlanMessage = error.message || "Could not add Asana options.";
      } finally {
        state.cyclePlanLoading = false;
        render();
      }
    } else if (action === "cycle-plan-retry-push") {
      state.cyclePlanLoading = true;
      render();
      try {
        const versionId = event.target.closest("[data-version]")?.dataset.version || state.cyclePlanPushFailedVersion;
        const result = await postJson("/api/admin/cycle-planner/push", { cyclePlanVersionId: versionId });
        state.cyclePlanPushFailedVersion = result.asanaPush.failed ? result.cyclePlanVersionId : "";
        state.cyclePlanMessage = `Asana: ${result.asanaPush.optionsAdded ? `${result.asanaPush.optionsAdded} Cycle options added; ` : ""}${result.asanaPush.pushed} of ${result.asanaPush.total} tasks updated${result.asanaPush.optionsFailed?.length ? `; could not add ${result.asanaPush.optionsFailed.join(", ")}` : ""}.`;
        await loadCyclePlanner();
      } catch (error) {
        state.cyclePlanMessage = error.message || "Could not push to Asana.";
      } finally {
        state.cyclePlanLoading = false;
        render();
      }
    } else if (action === "cycle-plan-preview") {
      const body = readCyclePlanForm();
      state.cyclePlanLoading = true;
      state.cyclePlanMessage = "";
      render();
      try {
        state.cyclePlanPreview = await postJson("/api/admin/cycle-planner/preview", body);
        const count = state.cyclePlanPreview.changeCount;
        state.cyclePlanMessage = state.cyclePlanPreview.ok
          ? (count ? `${count} changes. Review, then publish.` : "This plan matches what is published.")
          : "Fix the problems below before publishing.";
      } catch (error) {
        state.cyclePlanPreview = null;
        state.cyclePlanMessage = error.message || "Could not preview the plan.";
      } finally {
        state.cyclePlanLoading = false;
        render();
      }
    } else if (action === "cycle-plan-publish") {
      const preview = state.cyclePlanPreview;
      const body = readCyclePlanForm();
      const pushCount = preview?.production?.relinkCount || 0;
      const optionCount = preview?.production?.asanaOptionsToAdd?.length || 0;
      const question = pushCount || optionCount
        ? `Publish ${preview.changeCount} changes for ${state.cyclePlanYear}-${Number(state.cyclePlanYear) + 1}, add ${optionCount} Asana Cycle options and update ${pushCount} Asana tasks?`
        : `Publish ${preview?.changeCount} changes for ${state.cyclePlanYear}-${Number(state.cyclePlanYear) + 1}?`;
      if (!preview || !window.confirm(question)) return;
      state.cyclePlanLoading = true;
      render();
      try {
        const result = await postJson("/api/admin/cycle-planner/publish", { ...body, planHash: preview.planHash, note: state.cyclePlanForm.note, pushToAsana: pushCount > 0 || optionCount > 0 });
        await loadCyclePlanner();
        const push = result.asanaPush || { total: 0, pushed: 0, failed: 0 };
        state.cyclePlanPushFailedVersion = push.failed ? result.cyclePlanVersionId : "";
        state.cyclePlanMessage = `Published. ${result.production?.moves || 0} schedule rows moved, ${result.production?.creates || 0} created${push.optionsAdded ? `; ${push.optionsAdded} Asana Cycle options added` : ""}${push.total ? `; Asana: ${push.pushed} of ${push.total} tasks updated` : ""}${push.optionsFailed?.length ? `; could not add options ${push.optionsFailed.join(", ")}` : ""}.`;
      } catch (error) {
        state.cyclePlanMessage = error.message || "Could not publish the plan.";
      } finally {
        state.cyclePlanLoading = false;
        render();
      }
    } else if (action === "capacity-preview") {
      state.capacityLoading = true;
      state.capacityMessage = "";
      render();
      try {
        state.capacityPreview = await postJson("/api/admin/capacity-recommendations/preview", {
          phaseLabel: state.capacityPhase || state.dashboard?.plh?.phasePacing?.[0]?.phaseName || "",
          hours: state.capacityHours || undefined,
          targetWorkerRecordId: state.capacityWorker || undefined,
          priorRecommendationIds: state.capacityPlanIds
        });
        state.capacitySelectedActionIds = (state.capacityPreview.actions || []).map(action => action.actionId);
        const previewRemainder = Number(state.capacityPreview.projectedRemainingGapHours || 0);
        state.capacityMessage = `Preview ready: ${state.capacityPreview.actions?.length || 0} task moves${state.capacityPlanIds.length ? ` · ${formatHours(previewRemainder)} would remain after these moves` : ""}.`;
      } catch (error) {
        state.capacityPreview = null;
        state.capacitySelectedActionIds = [];
        state.capacityMessage = error.message || "Could not build a recommendation preview.";
      } finally {
        state.capacityLoading = false;
        render();
      }
    } else if (action === "capacity-clear-plan") {
      const planIds = [...new Set([...state.capacityPlanIds, state.capacityPreview?.recommendationId].filter(Boolean))];
      state.capacityLoading = true;
      render();
      try {
        await Promise.all(planIds.map(id => postJson(`/api/admin/capacity-recommendations/${id}/selection`, { actionIds: [] })));
        state.capacityPlanIds = [];
        state.capacityStagedPlans = [];
        state.capacityPlanRemainingGapHours = null;
        state.capacityPreview = null;
        state.capacitySelectedActionIds = [];
        state.capacityMessage = "Staged plan cleared. No schedule changes were made.";
      } catch (error) {
        state.capacityMessage = error.message || "Could not clear the staged plan.";
      } finally {
        state.capacityLoading = false;
        render();
      }
    } else if (action === "capacity-discard") {
      const preview = state.capacityPreview;
      if (!preview) return;
      state.capacityLoading = true;
      render();
      try {
        await postJson(`/api/admin/capacity-recommendations/${preview.recommendationId}/selection`, { actionIds: [] });
        state.capacityPreview = null;
        state.capacitySelectedActionIds = [];
        state.capacityMessage = "Preview discarded. No schedule changes were made.";
      } catch (error) {
        state.capacityMessage = error.message || "Could not discard the preview.";
      } finally {
        state.capacityLoading = false;
        render();
      }
    } else if (action === "capacity-add-worker") {
      const preview = state.capacityPreview;
      if (!preview || !state.capacitySelectedActionIds.length) return;
      state.capacityLoading = true;
      render();
      try {
        await postJson(`/api/admin/capacity-recommendations/${preview.recommendationId}/selection`, { actionIds: state.capacitySelectedActionIds });
        const selectedActions = (preview.actions || []).filter(action => state.capacitySelectedActionIds.includes(action.actionId));
        const selectedHours = selectedActions.reduce((sum, action) => sum + Number(action.estimatedHours || 0), 0);
        state.capacityPlanIds = [...new Set([...state.capacityPlanIds, preview.recommendationId])];
        state.capacityStagedPlans = [...state.capacityStagedPlans, {
          recommendationId: preview.recommendationId,
          workerName: preview.targetWorker?.name || "Worker",
          homePhase: preview.targetWorker?.homePhase || "",
          phaseLabel: preview.phaseLabel || "",
          actions: selectedActions
        }];
        state.capacityPreview = null;
        state.capacitySelectedActionIds = [];
        state.capacityWorker = "";
        state.capacityHours = "";
        state.capacityPlanRemainingGapHours = Math.max(0, Number(preview.remainingGapHours || 0) - selectedHours);
        state.capacityMessage = `Selected tasks are staged. ${formatHours(state.capacityPlanRemainingGapHours)} remains to ease; the next preview will use only that remainder.`;
      } catch (error) {
        state.capacityMessage = error.message || "Could not stage the selected tasks.";
      } finally {
        state.capacityLoading = false;
        render();
      }
    } else if (action === "capacity-commit") {
      const preview = state.capacityPreview;
      if (!preview || !state.capacitySelectedActionIds.length) return;
      const planIds = [...new Set([...state.capacityPlanIds, preview.recommendationId])];
      if (!window.confirm(`Commit the selected task assignment changes for ${planIds.length} worker${planIds.length === 1 ? "" : "s"} to the live Asana schedule?`)) return;
      state.capacityLoading = true;
      render();
      try {
        await postJson(`/api/admin/capacity-recommendations/${preview.recommendationId}/selection`, { actionIds: state.capacitySelectedActionIds });
        const result = await postJson(`/api/admin/capacity-recommendations/${preview.recommendationId}/commit`, { recommendationIds: state.capacityPlanIds });
        state.capacityPreview = { ...preview, status: result.status };
        state.capacityPlanIds = [];
        state.capacityStagedPlans = [];
        state.capacityPlanRemainingGapHours = null;
        state.capacitySelectedActionIds = [];
        state.capacityMessage = result.ok ? `Committed ${result.changedTasks} live schedule changes. Hawley will reflect them on the next one-minute refresh.` : `Committed ${result.changedTasks} changes with ${result.failures?.length || 0} failures.`;
        await loadDashboard();
      } catch (error) {
        state.capacityMessage = error.message || "Could not commit the schedule changes.";
      } finally {
        state.capacityLoading = false;
        render();
      }
    } else if (action === "true-pace-save" || action === "true-pace-reset" || action === "true-pace-jit") {
      const row = event.target.closest("[data-true-pace-row]");
      if (!row) return;
      const phaseLabel = row.dataset.phaseLabel || "";
      const cycleNumber = row.dataset.cycleNumber || "";
      const dateInput = row.querySelector("[data-true-pace-date]");
      const noteInput = row.querySelector("[data-true-pace-note]");
      try {
        const reset = action === "true-pace-reset";
        const justInTime = action === "true-pace-jit";
        const selectedStartDate = justInTime ? row.dataset.dropDeadDate || "" : dateInput?.value || "";
        await postJson("/api/admin/phase-cycle-pacing", {
          cycleNumber,
          phaseLabel,
          trueStartDate: reset ? "" : selectedStartDate,
          startMode: justInTime ? "just_in_time" : "manual",
          note: reset ? "" : noteInput?.value || "",
          reset
        });
        state.dashboardMessage = reset
          ? `Reset true pace start for ${phaseLabel}.`
          : justInTime
            ? `Enabled just-in-time pacing for ${phaseLabel}.`
            : `Saved true pace start for ${phaseLabel}.`;
        await loadDashboard();
      } catch (error) {
        state.dashboardMessage = error.message || "Could not save true pace start.";
      }
      render();
    } else if (action === "create-project") {
      try {
        const payload = await postJson("/api/admin/project-creator/create", {
          projectType: state.projectType,
          cycle: state.selectedCycle,
          cycleRecordId: state.selectedCycleRecordId,
          cycleYear: state.selectedCycleYear,
          cycleKey: state.selectedCycleKey,
          vin: state.selectedVin,
          projectName: state.projectName || state.project?.preview?.projectName || ""
        });
        state.createMessage = payload.message || "Project created.";
      } catch (error) {
        state.createMessage = error.message || "Project creation is not available.";
      }
      render();
    } else if (action === "cleanup-project-run") {
      const cleanupButton = event.target.closest("[data-run-id]");
      const runId = cleanupButton?.dataset.runId || "";
      const deleteAsanaProject = cleanupButton?.dataset.deleteAsana === "true";
      if (deleteAsanaProject && !window.confirm("Delete the failed Asana project and all tasks in it, then reset this Hawley run?")) return;
      try {
        const payload = await postJson("/api/admin/project-creator/cleanup", { runId, deleteAsanaProject });
        state.createMessage = `Removed failed Hawley run for ${payload.projectName || runId}.`;
        await loadProjectCreator();
      } catch (error) {
        state.createMessage = error.message || "Could not remove the failed Hawley run.";
        render();
      }
    }
  });

  root.addEventListener("input", event => {
    const phaseInput = event.target.closest("[data-capacity-phase]");
    if (phaseInput) {
      state.capacityPhase = phaseInput.value;
      state.capacityPreview = null;
      return;
    }
    const hoursInput = event.target.closest("[data-capacity-hours]");
    if (hoursInput) {
      state.capacityHours = hoursInput.value;
      state.capacityPreview = null;
      return;
    }
    const nameInput = event.target.closest("[data-project-name]");
    if (!nameInput) return;
    state.projectName = nameInput.value;
    state.projectNameDirty = true;
  });

  const applyProductionFilter = input => {
    const key = input.dataset.productionFilter;
    if (key === "year") return;
    state.productionFilters = { ...state.productionFilters, [key]: input.type === "checkbox" ? input.checked : input.value };
    render();
    if (key === "vin") {
      const next = root.querySelector('[data-production-filter="vin"]');
      next?.focus();
      next?.setSelectionRange(next.value.length, next.value.length);
    }
  };
  // Keeps what was typed on the People page when it redraws, for example after an error.
  root.addEventListener("input", event => {
    const input = event.target.closest("[data-people-field]");
    if (input) state.peopleDraft[input.dataset.peopleField] = input.type === "checkbox" ? input.checked : input.value;
    if (input?.dataset.peopleField === "add.shopWork") render();
  });

  root.addEventListener("input", event => {
    const input = event.target.closest('[data-production-filter="vin"]');
    if (input) applyProductionFilter(input);
  });

  root.addEventListener("change", event => {
    const upload = event.target.closest("[data-template-upload]");
    if (upload) {
      uploadTemplateFile(upload.files?.[0]);
      return;
    }
    const showYear = event.target.closest("[data-cycle-show-year]");
    if (showYear) {
      state.cyclePlanShowYear = showYear.value;
      render();
      return;
    }
    const productionInput = event.target.closest("[data-production-filter]");
    if (productionInput && productionInput.dataset.productionFilter !== "vin") {
      applyProductionFilter(productionInput);
      return;
    }
    // Typing a cycle's days writes a "cycle=days" rule (replacing that cycle's single-cycle rules)
    // and re-previews, so the other cycles rebalance around it.
    const daysInput = event.target.closest("[data-cycle-days]");
    if (daysInput) {
      const cycle = Number(daysInput.dataset.cycleDays);
      const days = Number(daysInput.value);
      const isNextYear = Number(daysInput.dataset.cycleYear) === Number(state.cyclePlanYear) + 1;
      const rulesInput = root.querySelector(isNextYear ? '[data-cycle-plan-next="lengthRules"]' : '[data-cycle-plan="lengthRules"]');
      if (!Number.isInteger(days) || days < 1 || !rulesInput) return;
      const ownRule = new RegExp(`^c?${cycle}\\s*[=+]`, "i");
      const rules = rulesInput.value.split(",").map(rule => rule.trim()).filter(rule => rule && !ownRule.test(rule));
      rulesInput.value = [...rules, `${cycle}=${days}`].join(", ");
      root.querySelector('[data-action="cycle-plan-preview"]')?.click();
      return;
    }
    const taskSelect = event.target.closest("[data-capacity-task-select]");
    if (taskSelect) {
      const actionId = taskSelect.dataset.actionId || "";
      state.capacitySelectedActionIds = taskSelect.checked
        ? [...new Set([...state.capacitySelectedActionIds, actionId])]
        : state.capacitySelectedActionIds.filter(value => value !== actionId);
      render();
      return;
    }
    const workerInput = event.target.closest("[data-capacity-worker]");
    if (!workerInput) return;
    const hadPreview = Boolean(state.capacityPreview);
    state.capacityWorker = workerInput.value;
    state.capacityPreview = null;
    state.capacityMessage = hadPreview ? "Rebuilding preview for the selected worker…" : "";
    if (hadPreview) setTimeout(() => root.querySelector('[data-action="capacity-preview"]')?.click(), 0);
  });

  root.addEventListener("toggle", event => {
    const drawer = event.target.closest?.(".config-drawer");
    if (drawer) state.configurationOpen = drawer.open;
  }, true);

  root.addEventListener("submit", event => {
    const form = event.target.closest("[data-auth-form]");
    if (!form) return;
    event.preventDefault();
    handleLogin(form);
  });

  loadAll();
  startDashboardAutoRefresh();
})();
