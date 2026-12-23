(function () {
  const PROJECT_ID = "1214157321063250";
  const ASSIGNMENT_AUTO_REFRESH_MS = 60 * 1000;
  const SYNC_STATUS_REFRESH_MS = 60 * 1000;
  const READ_REQUEST_TIMEOUT_MS = 20 * 1000;
  const STANDARD_DAILY_MINUTES = 460;
  let today = getTodayIso();
  const queryEmployee = getEmployeeFromUrl();
  const queryDate = queryEmployee ? "" : getDateFromUrl();
  const selectedDate = queryDate || today;
  let autoRefreshStarted = false;
  let assignmentRefreshTimer = null;
  let assignmentLoadPromise = null;
  let assignmentLoadController = null;
  let assignmentRevision = 0;
  let activeAssignmentRevision = 0;

  const state = {
    loading: true,
    assignmentsLoaded: false,
    assignmentLoadError: "",
    assignmentsRefreshedAt: "",
    actionTaskId: "",
    timers: loadLocalTimers(),
    trackerRefresh: {
      running: false,
      message: "",
      startedAt: "",
      step: "",
      outputTail: "",
    },
    authStatus: {
      writePinRequired: false,
      mode: "debug-open",
      workerWritesEnabled: false,
      writeWorkerIds: [],
      managerControlEnabled: false,
      accountAuth: {
        installed: false,
        active: false,
        authenticated: false,
        user: null,
      },
    },
    auth: {
      loaded: false,
      active: false,
      authenticated: false,
      user: null,
      loginPending: false,
      loginError: "",
    },
    alertStatus: {
      enabled: false,
      channel: "log",
      configuredRecipients: 0,
      thresholdMinutes: 15,
      workStart: "07:00",
      workEnd: "15:30",
      lunchStart: "11:00",
      lunchEnd: "11:30",
      pauses: [
        { label: "break", start: "09:00", end: "09:10" },
        { label: "lunch", start: "11:00", end: "11:30" },
        { label: "break", start: "13:30", end: "13:40" },
      ],
      timerAutoStopEnabled: true,
      timerScheduleEnforced: true,
      pending: [],
      history: [],
    },
    syncStatus: {
      watcher: {},
      latestRuns: {},
      refreshedAt: "",
    },
    source: "loading",
    date: selectedDate,
    project: {
      id: PROJECT_ID,
      name: "Hawley Worker App",
      url: "",
    },
    latestTrackerDate: "",
    latestRuns: {},
    refreshedAt: "",
    cycleDays: null,
    workerCyclePerformance: null,
    workerDayEvidence: null,
    cncMachine: {
      enabled: false,
      maxActiveRuns: 3,
      activeRuns: [],
      alerts: [],
    },
    workers: [],
    lineOverview: null,
    error: "",
  };

  const icons = {
    copy:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>',
    open:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path d="M15 3h6v6"></path><path d="M10 14 21 3"></path><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path></svg>',
    refresh:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path d="M21 12a9 9 0 0 1-15.5 6.2"></path><path d="M3 12A9 9 0 0 1 18.5 5.8"></path><path d="M18 2v4h4"></path><path d="M6 22v-4H2"></path></svg>',
  };

  const sampleAssignments = {
    source: "sample",
    date: selectedDate,
    project: {
      id: PROJECT_ID,
      name: "Hawley Worker App",
      url: "",
    },
    lineOverview: {
      cycle: "C10",
      status: "Assigned",
      assignedHours: 296.28,
      completedHours: 11.5,
      remainingHours: 284.78,
      taskCount: 277,
      completedTaskCount: 21,
      completionPercent: 3.88,
      capacityDeltaHours: 207.98,
    },
    workers: [
      {
        id: "asana-luisg-bowlusroadchief-com",
        name: "Luis Garcia",
        email: "asana+luisg@bowlusroadchief.com",
        cycle: "C10",
        phase: "Phase B",
        workBlock: "Auto Work Block 1",
        trackerStatus: "Assigned",
        trackerUrl:
          "https://app.asana.com/1/829365006370166/project/1214157321063250/task/1215677904390174",
        assignedHours: 4.27,
        completedHours: 0.75,
        remainingHours: 3.52,
        taskCount: 6,
        completedTaskCount: 1,
        tasks: [
          {
            id: "1214887589108815",
            title: "Tape Trailer Top Half Of Trailer",
            cycle: "C10",
            assignedHours: 1,
            targetHours: 7,
            completed: false,
            trackerUrl:
              "https://app.asana.com/1/829365006370166/project/1214157321063250/task/1215680314064588",
            sourceUrl:
              "https://app.asana.com/1/829365006370166/project/1214885291416399/task/1214887589108815",
            sopUrl: "https://example.com/sop/tape-trailer-top-half",
            actualTimeMinutes: 0,
            estimatedMinutes: 60,
          },
          {
            id: "1214885291891615",
            title: 'Fit Middle "C"',
            cycle: "C10",
            assignedHours: 0.25,
            targetHours: 7,
            completed: false,
            trackerUrl:
              "https://app.asana.com/1/829365006370166/project/1214157321063250/task/1215680315157242",
            sourceUrl:
              "https://app.asana.com/1/829365006370166/project/1214885291416399/task/1214885291891615",
            sopUrl: "",
            actualTimeMinutes: 0,
            estimatedMinutes: 15,
          },
          {
            id: "1214887589154232",
            title: 'SUPERVISOR QC AND APPROVAL REQUIRED FOR MIDDLE "C" PANEL',
            cycle: "C10",
            assignedHours: 0.02,
            targetHours: 7,
            completed: false,
            trackerUrl:
              "https://app.asana.com/1/829365006370166/project/1214157321063250/task/1215682916065255",
            sourceUrl:
              "https://app.asana.com/1/829365006370166/project/1214885291416399/task/1214887589154232",
            sopUrl: "",
            actualTimeMinutes: 0,
            estimatedMinutes: 1,
          },
          {
            id: "1214887589163822",
            title: 'Fit and Drill Middle "B" Port and Star',
            cycle: "C10",
            assignedHours: 1.5,
            targetHours: 7,
            completed: false,
            trackerUrl:
              "https://app.asana.com/1/829365006370166/project/1214157321063250/task/1215677904284633",
            sourceUrl:
              "https://app.asana.com/1/829365006370166/project/1214885291416399/task/1214887589163822",
            sopUrl: "",
            actualTimeMinutes: 0,
            estimatedMinutes: 90,
          },
          {
            id: "1214892207946081",
            title: "Cleco Tail H-C With Long & Short Spine",
            cycle: "C10",
            assignedHours: 0.75,
            targetHours: 7,
            completed: false,
            trackerUrl:
              "https://app.asana.com/1/829365006370166/project/1214157321063250/task/1215677904246487",
            sourceUrl:
              "https://app.asana.com/1/829365006370166/project/1214885291416399/task/1214892207946081",
            sopUrl: "",
            actualTimeMinutes: 0,
            estimatedMinutes: 45,
          },
          {
            id: "1214886361431848",
            title: "Tape & Roll Middle A Panels",
            cycle: "C10",
            assignedHours: 0.75,
            targetHours: 7,
            completed: true,
            trackerUrl:
              "https://app.asana.com/1/829365006370166/project/1214157321063250/task/1215682916065322",
            sourceUrl:
              "https://app.asana.com/1/829365006370166/project/1214885291416399/task/1214886361431848",
            sopUrl: "",
            actualTimeMinutes: 45,
            estimatedMinutes: 45,
          },
        ],
      },
      {
        id: "asana-mauricer-bowlusroadchief-com",
        name: "Maurice Ramirez",
        email: "asana+mauricer@bowlusroadchief.com",
        cycle: "C10",
        phase: "Phase B",
        workBlock: "Auto Work Block 1",
        trackerStatus: "Assigned",
        trackerUrl:
          "https://app.asana.com/1/829365006370166/project/1214157321063250/task/1215688096767883",
        assignedHours: 9.25,
        completedHours: 0,
        remainingHours: 9.25,
        taskCount: 5,
        completedTaskCount: 0,
        tasks: [
          {
            id: "1214891221128930",
            title: "Source task 1214891221128930",
            cycle: "C10",
            assignedHours: 7,
            targetHours: 7,
            completed: false,
            phase: "Phase B",
            order: 3,
            vin: 323,
            sourceUrl:
              "https://app.asana.com/1/829365006370166/project/1214885291416399/task/1214891221128930",
            sopUrl: "",
            actualTimeMinutes: 0,
            estimatedMinutes: 420,
          },
          {
            id: "1214892207673888",
            title: "Source task 1214892207673888",
            cycle: "C10",
            assignedHours: 0.75,
            targetHours: 7,
            completed: false,
            phase: "Phase B",
            order: 7,
            vin: 323,
            sourceUrl:
              "https://app.asana.com/1/829365006370166/project/1214885291416399/task/1214892207673888",
            sopUrl: "",
            actualTimeMinutes: 0,
            estimatedMinutes: 45,
          },
          {
            id: "1214885291935604",
            title: "Source task 1214885291935604",
            cycle: "C10",
            assignedHours: 0.75,
            targetHours: 7,
            completed: false,
            phase: "Phase B",
            order: 9,
            vin: 323,
            sourceUrl:
              "https://app.asana.com/1/829365006370166/project/1214885291416399/task/1214885291935604",
            sopUrl: "",
            actualTimeMinutes: 0,
            estimatedMinutes: 45,
          },
        ],
      },
    ],
  };

  render();
  initialize();

  async function initialize() {
    await loadAssignments();
    if (authLoginRequired()) return;
    loadAlertStatus();
    if (!workerPageLocked()) {
      loadRefreshStatus();
      loadSyncStatus();
    }
    startAutoRefresh();
  }

  function startAutoRefresh() {
    if (autoRefreshStarted) return;
    autoRefreshStarted = true;
    window.setInterval(() => {
      if (hasVisibleRunningTimer()) render();
    }, 30000);
    scheduleAssignmentRefresh();
    if (!workerPageLocked()) {
      const refreshSyncStatus = async () => {
        if (!authLoginRequired()) await loadSyncStatus({ silent: true });
        window.setTimeout(refreshSyncStatus, SYNC_STATUS_REFRESH_MS);
      };
      window.setTimeout(refreshSyncStatus, SYNC_STATUS_REFRESH_MS);
    }
  }

  function scheduleAssignmentRefresh() {
    window.clearTimeout(assignmentRefreshTimer);
    if (!autoRefreshStarted) return;
    assignmentRefreshTimer = window.setTimeout(async () => {
      if (!state.actionTaskId && !authLoginRequired()) await loadAssignments({ silent: true });
      scheduleAssignmentRefresh();
    }, ASSIGNMENT_AUTO_REFRESH_MS);
  }

  function invalidateAssignmentRead() {
    assignmentRevision += 1;
    assignmentLoadController?.abort();
  }

  function loadAssignments(options = {}) {
    if (state.actionTaskId && !options.afterAction) return Promise.resolve();
    if (assignmentLoadPromise) {
      // A write invalidates the previous snapshot. Its reload must wait for a
      // new read, rather than joining a read that started before the write.
      if (activeAssignmentRevision !== assignmentRevision) {
        return assignmentLoadPromise.then(() => loadAssignments(options));
      }
      return assignmentLoadPromise;
    }
    window.clearTimeout(assignmentRefreshTimer);
    const controller = new AbortController();
    assignmentLoadController = controller;
    activeAssignmentRevision = assignmentRevision;
    assignmentLoadPromise = readAssignments(options, controller, assignmentRevision).finally(() => {
      assignmentLoadPromise = null;
      assignmentLoadController = null;
      state.loading = false;
      render();
      scheduleAssignmentRefresh();
    });
    return assignmentLoadPromise;
  }

  async function readAssignments(options, controller, revision) {
    const silent = Boolean(options.silent);
    if (authLoginRequired()) {
      state.loading = false;
      render();
      return;
    }
    const freshToday = getTodayIso();
    if (freshToday !== today) {
      today = freshToday;
      if (queryEmployee || !queryDate) {
        window.location.reload();
        return;
      }
      render();
      return;
    }

    if (!silent && !state.assignmentsLoaded) {
      state.loading = true;
      render();
    }

    try {
      if (!state.auth.loaded && !await loadAuthStatus(controller)) {
        throw new Error("Could not connect to Hawley. Try loading assignments again.");
      }
      if (authLoginRequired() || revision !== assignmentRevision) return;
      const params = new URLSearchParams({ date: state.date, _: String(Date.now()) });
      params.set("includeNoWork", "true");
      if (queryEmployee) params.set("employee", queryEmployee);
      const { response, payload } = await readJsonWithTimeout(`/api/daily-assignments?${params.toString()}`, controller);
      if (revision !== assignmentRevision) return;
      if (response.status === 401) {
        state.assignmentsLoaded = false;
        state.assignmentsRefreshedAt = "";
        state.workers = [];
        state.auth.loaded = false;
        await loadAuthStatus();
        state.assignmentLoadError = "Your session needs to be checked. Reload assignments to continue.";
        return;
      }
      if (!response.ok) throw new Error(`Hawley returned ${response.status}`);
      applyAssignments(payload, "asana");
      state.assignmentsLoaded = true;
      state.assignmentLoadError = "";
      state.assignmentsRefreshedAt = new Date().toISOString();
      const selectedWorker = !workerPageLocked() ? getSelectedWorker() : null;
      if (selectedWorker) void loadWorkerCyclePerformance(selectedWorker, { force: !silent });
    } catch (error) {
      if (revision !== assignmentRevision) return;
      state.assignmentLoadError = state.assignmentsLoaded
        ? `Showing assignments last loaded at ${new Date(state.assignmentsRefreshedAt).toLocaleTimeString()}. Changes are disabled until the connection recovers. Retrying automatically; you can also reload now.`
        : "Could not connect to Hawley to load assignments. Retrying automatically; you can also reload now.";
      if (state.assignmentsLoaded) {
        return;
      }
      applyAssignments({
        source: "error",
        date: state.date,
        workers: [],
        error: workerPageLocked()
          ? "Could not load live worker assignments. Ask a manager to check the Hawley server."
          : "Could not load live manager assignments. Reload the page; Hawley will not display sample worker data."
      }, "error");
    }

    state.loading = false;
    render();
  }

  async function loadRefreshStatus() {
    try {
      const response = await fetch("/api/refresh-daily-tracker");
      if (!response.ok) return;
      const payload = await response.json();
      if (!payload.running && !payload.error) return;
      applyRefreshStatus(payload);
      render();
      if (payload.running) pollTrackerRefresh();
    } catch (error) {
      // Refresh status is helpful, but the assignment page can run without it.
    }
  }

  async function loadAlertStatus() {
    try {
      const response = await fetch("/api/alert-status");
      if (!response.ok) return;
      state.alertStatus = await response.json();
      render();
    } catch (error) {
      // Alerts are supplemental; the task page can run without this status.
    }
  }

  async function loadSyncStatus(options = {}) {
    try {
      const { response, payload } = await readJsonWithTimeout(`/api/sync-status?_=${Date.now()}`);
      if (!response.ok) return;
      state.syncStatus = payload;
      if (!options.silent || !state.actionTaskId) render();
    } catch (error) {
      // Freshness status is supplemental; assignments still carry last run info.
    }
  }

  async function loadAuthStatus(controller) {
    try {
      const { response, payload } = await readJsonWithTimeout("/api/auth-status", controller);
      if (!response.ok) return false;
      applyAuthStatus(payload);
      return true;
    } catch (error) {
      return false;
    }
  }

  async function readJsonWithTimeout(url, controller = new AbortController()) {
    const timeout = window.setTimeout(() => controller.abort(), READ_REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, { signal: controller.signal });
      // Keep the deadline active while the response body is downloading too.
      const payload = await response.json();
      return { response, payload };
    } finally {
      window.clearTimeout(timeout);
    }
  }

  function applyAuthStatus(payload) {
    state.authStatus = payload || state.authStatus;
    const account = state.authStatus.accountAuth || {};
    state.auth.loaded = true;
    state.auth.active = Boolean(account.active);
    state.auth.authenticated = !state.auth.active || Boolean(account.authenticated);
    state.auth.user = account.user || null;
    redirectManagerFromWorkerLink();
  }

  function redirectManagerFromWorkerLink() {
    const role = state.auth.user?.role || "";
    if (!queryEmployee || !state.auth.authenticated || !["manager", "admin"].includes(role)) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("employee");
    url.searchParams.delete("selected");
    window.location.replace(`${url.pathname}${url.search}`);
  }

  function applyAssignments(payload, source) {
    state.source = payload.source || source;
    state.date = payload.date || today;
    state.project = payload.project || state.project;
    state.lineOverview = payload.lineOverview || null;
    state.latestTrackerDate = payload.latestTrackerDate || "";
    state.latestRuns = payload.latestRuns || {};
    state.refreshedAt = payload.refreshedAt || "";
    state.cycleDays = payload.cycleDays || null;
    state.cncMachine = payload.cncMachine || state.cncMachine;
    const workers = Array.isArray(payload.workers) ? payload.workers : [];
    const lockedWorkerId = lockedWorkerIdForPage();
    state.workers = lockedWorkerId ? workers.filter((worker) => worker.id === lockedWorkerId) : workers;
    state.error = payload.error || "";
  }

  async function loadWorkerCyclePerformance(worker, options = {}) {
    if (!worker || workerPageLocked()) return;
    const key = `${worker.id}:${state.date}`;
    if (!options.force && state.workerCyclePerformance?.key === key) return;
    state.workerCyclePerformance = { key, loading: true, error: "", data: null };
    render();
    try {
      const params = new URLSearchParams({ worker: worker.id, date: state.date, _: String(Date.now()) });
      const response = await fetch(`/api/worker-cycle-performance?${params.toString()}`);
      if (!response.ok) throw new Error(`Performance history returned ${response.status}`);
      const data = await response.json();
      if (state.workerCyclePerformance?.key === key) {
        state.workerCyclePerformance = { key, loading: false, error: "", data };
      }
    } catch (error) {
      if (state.workerCyclePerformance?.key === key) {
        state.workerCyclePerformance = { key, loading: false, error: "Could not load cycle performance.", data: null };
      }
    }
    render();
  }

  async function loadWorkerDayEvidence(worker, date) {
    if (!worker || workerPageLocked() || !date) return;
    const key = `${worker.id}:${date}`;
    state.workerDayEvidence = { key, loading: true, error: "", data: null };
    render();
    try {
      const params = new URLSearchParams({ worker: worker.id, date, _: String(Date.now()) });
      const response = await fetch(`/api/worker-day-evidence?${params.toString()}`);
      if (!response.ok) throw new Error(`Daily evidence returned ${response.status}`);
      const data = await response.json();
      if (state.workerDayEvidence?.key === key) {
        state.workerDayEvidence = { key, loading: false, error: "", data };
      }
    } catch (error) {
      if (state.workerDayEvidence?.key === key) {
        state.workerDayEvidence = { key, loading: false, error: "Could not load the daily evidence.", data: null };
      }
    }
    render();
  }

  function render() {
    const app = document.getElementById("app");
    const selectedWorker = getSelectedWorker();
    const locked = workerPageLocked();

    if (authLoginRequired()) {
      app.innerHTML = renderLoginScreen();
      bindAuthEvents();
      return;
    }

    app.innerHTML = `
      <div class="app-shell ${locked ? "worker-shell" : "admin-shell"}">
        ${renderTopbar(selectedWorker, locked)}
        <div class="layout">
          ${locked ? renderEmployeeRail(selectedWorker) : renderAdminRail(selectedWorker)}
          <main class="main">
            ${renderToolbar(selectedWorker, locked)}
            ${state.loading ? renderLoading() : renderMain(selectedWorker, locked)}
          </main>
        </div>
        <div class="toast" id="toast" role="status"></div>
      </div>
    `;

    bindEvents();
  }

  function renderLoginScreen() {
    const account = state.authStatus.accountAuth || {};
    const statusText = account.active
      ? "Sign in with your Hawley account"
      : "Employee accounts are installed but inactive";
    return `
      <div class="app-shell auth-shell">
        <main class="auth-card" aria-label="Hawley sign in">
          <div class="brand auth-brand">
            <div class="brand-mark">HW</div>
            <div>
              <h1>Hawley Worker</h1>
              <p>${escapeHtml(statusText)}</p>
            </div>
          </div>
          <form class="auth-form" data-auth-form>
            <label class="field">
              <span>Email</span>
              <input type="email" name="username" autocomplete="username" required ${state.auth.loginPending ? "disabled" : ""} />
            </label>
            <label class="field">
              <span>Password</span>
              <input type="password" name="password" autocomplete="current-password" required ${state.auth.loginPending ? "disabled" : ""} />
            </label>
            ${state.auth.loginError ? `<div class="auth-error" role="alert">${escapeHtml(state.auth.loginError)}</div>` : ""}
            <button class="btn primary auth-submit" type="submit" ${state.auth.loginPending ? "disabled" : ""}>
              <span>${state.auth.loginPending ? "Signing in..." : "Sign in"}</span>
            </button>
          </form>
        </main>
      </div>
    `;
  }

  function bindAuthEvents() {
    document.querySelector("[data-auth-form]")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);
      await login(data.get("username"), data.get("password"));
    });
  }

  async function login(username, password) {
    state.auth.loginPending = true;
    state.auth.loginError = "";
    render();
    try {
      const response = await postJson("/api/auth/login", {
        username: String(username || "").trim(),
        password: String(password || ""),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Login failed with ${response.status}`);
      applyAuthStatus({ ...state.authStatus, accountAuth: payload.accountAuth });
      state.auth.loginPending = false;
      state.auth.loginError = "";
      await loadAssignments();
      loadAlertStatus();
      if (!workerPageLocked()) {
        loadRefreshStatus();
        loadSyncStatus();
      }
      startAutoRefresh();
      render();
    } catch (error) {
      state.auth.loginPending = false;
      state.auth.loginError = error.message || "Could not sign in.";
      render();
    }
  }

  async function logout() {
    try {
      await postJson("/api/auth/logout", {});
    } finally {
      state.auth.authenticated = false;
      state.auth.user = null;
      state.auth.loginError = "";
      state.workers = [];
      state.lineOverview = null;
      state.assignmentsLoaded = false;
      state.assignmentsRefreshedAt = "";
      state.assignmentLoadError = "";
      state.error = "";
      render();
    }
  }

  function renderTopbar(worker, locked) {
    const scope = locked ? worker ? worker.name : "Worker" : "Admin";
    const sourceLabel = ["hawley-brain", "hawley-read-model"].includes(state.source)
      ? "Live Hawley"
      : state.source === "asana" ? "Live Asana" : state.source === "sample" ? "Sample" : state.source === "error" ? "Error" : "Loading";
    const user = state.auth.user;
    const adminLink = !locked && (!state.auth.active || user?.role === "admin")
      ? `<a class="btn ghost" href="/admin">${icons.open}<span>Admin</span></a>`
      : "";
    const accountBadge = state.auth.active && user
      ? `<span class="account-badge">${escapeHtml(user.displayName || user.email || "Signed in")} - ${escapeHtml(user.role || "worker")}</span>
         <button class="btn ghost" type="button" data-action="logout"><span>Logout</span></button>`
      : "";

    return `
      <header class="topbar">
        <div class="brand">
          <div class="brand-mark">DA</div>
          <div>
            <h1>Daily Assignments</h1>
            <p>${escapeHtml(formatLongDate(state.date))} - ${escapeHtml(scope)} - ${escapeHtml(sourceLabel)}</p>
          </div>
        </div>
        <div class="top-actions">
          ${
            locked
              ? ""
              : `${adminLink}
                 <button class="btn ghost" type="button" data-action="refresh">${icons.refresh}<span>Reload</span></button>`
          }
          ${accountBadge}
        </div>
      </header>
    `;
  }

  function renderAdminRail(selectedWorker) {
    return `
      <aside class="sidebar">
        ${renderLineOverview()}
        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">Employees</h2>
          </div>
          <div class="panel-body">
            <div class="employee-list">
              <button class="employee-row${selectedWorker ? "" : " active"}" type="button" data-action="dashboard">
                <span>
                  <span class="employee-name">Manager dashboard</span>
                  <span class="employee-role">All worker timer status</span>
                </span>
                <span class="count-pill">${countActiveWorkers()} active</span>
              </button>
              ${state.workers.map((worker) => renderWorkerButton(worker, selectedWorker)).join("")}
            </div>
          </div>
        </section>
        <details class="panel link-drawer">
          <summary class="panel-header link-drawer-summary">
            <h2 class="panel-title">Configuration</h2>
            <span class="count-pill">${state.workers.length}</span>
          </summary>
          <div class="panel-body link-list">
            ${renderManagerLink()}
            ${state.workers.map(renderWorkerLink).join("") || `<div class="empty-state">No employee snapshots for today.</div>`}
          </div>
        </details>
      </aside>
    `;
  }

  function renderEmployeeRail(worker) {
    if (!worker) {
      const title = state.loading
        ? "Loading assignment"
        : state.error
          ? "Assignment unavailable"
          : "Employee link not found";
      const message = state.loading
        ? "Checking today's Daily Assignment snapshot."
        : state.error
          ? "Ask a manager to check the Daily Assignment app server."
          : "Ask a manager for your worker link.";

      return `
        <aside class="sidebar">
          <div class="notice">
            <div>
              <strong>${escapeHtml(title)}</strong>
              <div class="muted">${escapeHtml(message)}</div>
            </div>
          </div>
        </aside>
      `;
    }

    return `
      <aside class="sidebar">
        <div class="notice">
          <div>
            <strong>${escapeHtml(worker.name)}</strong>
            <div class="muted">${escapeHtml(worker.email || worker.phase || "Daily assignment")}</div>
          </div>
          <span class="count-pill">${openTasks(worker.tasks).length} open</span>
        </div>
        <button class="btn ghost worker-issue-button" type="button" data-action="report-app-issue">Report app issue</button>
        <p class="field-hint">Use this if a task is missing, a timer fails, or the page shows an error. It creates a manager review record; it does not change your time or task data.</p>
      </aside>
    `;
  }

  function renderLineOverview() {
    const line = state.lineOverview;
    if (!line) return "";
    const activeCycle = line.cycle || "Current";
    const cycles = Array.isArray(state.cycleDays?.cycles) ? state.cycleDays.cycles : [];
    const currentCycle = cycles.find((cycle) =>
      cycle.cycle
      && cycle.primaryDate
      && cycle.firstDate <= today
      && cycle.lastDate >= today
    );
    const currentCycleChoice = currentCycle && currentCycle.cycle !== activeCycle
      ? `
        <a class="cycle-shortcut-current" href="${escapeAttr(managerDateUrl(currentCycle.primaryDate))}">
          <strong>Current: ${escapeHtml(currentCycle.cycle)}</strong>
          <span>Return to ${escapeHtml(formatShortDate(currentCycle.primaryDate))}</span>
        </a>
      `
      : "";
    const cycleChoices = cycles
      .filter((cycle) => cycle.cycle && cycle.cycle !== activeCycle && cycle.cycle !== currentCycle?.cycle && cycle.primaryDate && cycle.primaryDate < state.date)
      .map((cycle) => `
        <a href="${escapeAttr(managerDateUrl(cycle.primaryDate))}">
          <strong>${escapeHtml(cycle.cycle)}</strong>
          <span>${escapeHtml(cycle.firstDate && cycle.lastDate ? `${formatShortDate(cycle.firstDate)} to ${formatShortDate(cycle.lastDate)}` : formatShortDate(cycle.primaryDate))}</span>
        </a>
      `)
      .join("");

    return `
      <section class="panel">
        <div class="panel-header">
          <h2 class="panel-title">Reporting overview</h2>
        </div>
        <div class="panel-body metric-grid">
          <details class="metric cycle-shortcut">
            <summary aria-label="Choose a current or past cycle">
              <span>Cycle<small>View current or past cycles</small></span>
              <strong>${escapeHtml(activeCycle)}</strong>
            </summary>
            <div class="cycle-shortcut-options">
              ${currentCycleChoice}${cycleChoices || (currentCycleChoice ? "" : "<span>No completed prior cycles are available.</span>")}
            </div>
          </details>
          ${renderMetric("Assigned", formatHours(line.assignedHours))}
          ${renderMetric("Remaining", formatHours(line.remainingHours))}
          ${renderMetric("Complete", `${formatNumber(line.completionPercent)}%`)}
        </div>
      </section>
    `;
  }

  function renderWorkerButton(worker, selectedWorker) {
    const active = selectedWorker && worker.id === selectedWorker.id ? " active" : "";
    return `
      <button class="employee-row${active}" type="button" data-worker="${escapeAttr(worker.id)}">
        <span>
          <span class="employee-name">${escapeHtml(worker.name)}</span>
          <span class="employee-role">${escapeHtml(worker.phase || worker.cycle || "Worker snapshot")}</span>
        </span>
        <span class="count-pill">${worker.taskCount || worker.tasks.length}</span>
      </button>
    `;
  }

  function renderManagerLink() {
    const url = managerUrl();
    return `
      <div class="link-item manager-link">
        <div>
          <strong>Manager page</strong>
          <div class="link-url">${escapeHtml(url)}</div>
        </div>
        <button class="btn icon-only" type="button" title="Copy manager link" data-action="copy" data-url="${escapeAttr(url)}">${icons.copy}</button>
      </div>
    `;
  }

  function renderWorkerLink(worker) {
    const url = employeeUrl(worker.id);
    return `
      <div class="link-item">
        <div>
          <strong>${escapeHtml(worker.name)}</strong>
          <div class="link-url">${escapeHtml(url)}</div>
        </div>
        <button class="btn icon-only" type="button" title="Copy ${escapeAttr(worker.name)} link" data-action="copy" data-url="${escapeAttr(url)}">${icons.copy}</button>
      </div>
    `;
  }

  function renderToolbar(worker, locked) {
    const title = locked ? "Today's assignments" : worker ? worker.name : "Manager dashboard";
    let summary = worker
      ? `${formatHours(worker.assignedHours)} assigned - ${formatHours(worker.remainingHours)} remaining - ${worker.trackerStatus || "Open"}`
      : `${state.workers.length} employee snapshots - ${formatLongDate(state.date)}`;

    if (!worker) {
      summary = locked
        ? state.loading
          ? "Loading worker assignment"
          : state.error
            ? "Assignment unavailable"
            : "No assignment snapshot matched this link"
        : `${state.workers.length} workers - ${countActiveWorkers()} active timers - ${countOpenTasks()} open tasks`;
    } else {
      summary = `${openTasks(worker.tasks).length} open tasks - ${formatHours(worker.assignedHours)} assigned - ${formatHours(worker.remainingHours)} remaining - ${displayWorkerStatus(worker)}`;
    }

    return `
      <section class="toolbar">
        <div>
          <h2 class="page-title">${escapeHtml(title)}</h2>
          <p class="summary-line">${escapeHtml(summary)}</p>
        </div>
        <div class="button-row">
          ${
            worker
              ? `${locked ? "" : `<button class="btn ghost" type="button" data-action="dashboard">${icons.open}<span>Dashboard</span></button>`}
                 <a class="btn ghost" href="${escapeAttr(worker.trackerUrl)}" target="_blank" rel="noreferrer">${icons.open}<span>Tracker task</span></a>
                 ${
                   locked
                     ? ""
                     : `<button class="btn primary" type="button" data-action="copy-selected">${icons.copy}<span>Copy link</span></button>`
                 }`
              : ""
          }
        </div>
      </section>
    `;
  }

  function renderMain(worker, locked) {
    const content = locked || worker ? renderWorkerSection(worker) : renderManagerDashboard();

    if (state.assignmentLoadError) {
      return `
        <div class="notice" role="status">
          <div>
            <strong>${state.assignmentsLoaded ? "Assignments may be out of date" : "Assignments unavailable"}</strong>
            <div class="muted">${escapeHtml(state.assignmentLoadError)}</div>
            <button class="btn ghost" type="button" data-action="refresh">Reload assignments</button>
          </div>
        </div>
        ${state.assignmentsLoaded ? content : ""}
      `;
    }

    if (state.error) {
      const notice = `
        <div class="notice">
          <div>
            <strong>${locked ? "Assignment data" : "Asana connection"}</strong>
            <div class="muted">${escapeHtml(state.error)}</div>
          </div>
        </div>
      `;

      if (locked) {
        return notice;
      }

      return `
        ${notice}
        ${content}
      `;
    }

    if (!locked && state.trackerRefresh.message) {
      return `
        ${renderRefreshNotice()}
        ${content}
      `;
    }

    return content;
  }

  function renderRefreshNotice() {
    const elapsed = state.trackerRefresh.running && state.trackerRefresh.startedAt
      ? `Elapsed ${formatElapsed(state.trackerRefresh.startedAt)}`
      : "";
    const step = refreshStepLabel(state.trackerRefresh.step);
    const details = [elapsed, step].filter(Boolean).join(" - ");

    return `
      <div class="notice refresh-notice">
        <div>
          <strong>Hawley sync</strong>
          <div class="muted">${escapeHtml(state.trackerRefresh.message)}</div>
          ${details ? `<div class="field-hint">${escapeHtml(details)}</div>` : ""}
        </div>
      </div>
    `;
  }

  function renderManagerDashboard() {
    const freshnessPanel = renderFreshnessPanel();
    if (!state.workers.length) {
      const latest = state.latestTrackerDate && state.latestTrackerDate !== state.date
        ? `<div class="field-hint">Latest available assignment date: ${escapeHtml(formatLongDate(state.latestTrackerDate))}. Wait for the Hawley sync before using today's worker pages.</div>`
        : "";
      return `
        ${freshnessPanel}
        <div class="empty-state">No worker assignment snapshots are available for ${escapeHtml(formatLongDate(state.date))}.${latest}</div>
      `;
    }

    return `
      <section class="manager-dashboard">
        ${renderCycleDayBar()}
        ${freshnessPanel}
        ${renderCncMachinePanel()}
        ${renderEfficiencyPanel()}
        ${renderAlertAttentionPanel()}
      </section>
    `;
  }

  function renderFreshnessPanel() {
    const syncStatus = state.syncStatus || {};
    const watcher = syncStatus.watcher || {};
    const nightlyRefresh = syncStatus.watchers?.nightlyRefresh || {};
    const nightlyBackfill = syncStatus.watchers?.nightlyAirtableBackfill || {};
    const latestRuns = syncStatus.latestRuns || state.latestRuns || {};
    const running = Boolean(watcher.running);
    const intervalMs = Number(watcher.intervalMs || 60000);
    const nightlyRunning = Boolean(nightlyRefresh.running);
    const backfillRunning = Boolean(nightlyBackfill.running);
    const watcherTone = running ? "good" : watcher.requested || watcher.enabled ? "warn" : "risk";
    const nightlyTone = nightlyRunning ? "good" : nightlyRefresh.enabled ? "warn" : "risk";
    const backfillTone = backfillRunning ? "good" : nightlyBackfill.enabled ? "warn" : "risk";
    const watcherDetail = running
      ? `Every ${formatMinutes(Math.round(intervalMs / 60000))}`
      : watcher.reason || "Not running";
    const nightlyDetail = nightlyRunning
      ? "Running now"
      : nightlyRefresh.nextRunAt ? `Next ${formatRelativeTime(nightlyRefresh.nextRunAt)}` : nightlyRefresh.reason || "Not scheduled";
    const backfillDetail = backfillRunning
      ? `${nightlyBackfill.apply ? "Writing" : "Dry run"} - ${nightlyBackfill.windowDays || 2}d window`
      : nightlyBackfill.reason || "Not scheduled";
    const refreshedAt = syncStatus.refreshedAt || state.refreshedAt;

    return `
      <section class="panel freshness-panel">
        <div class="panel-header dashboard-header">
          <div>
            <h2 class="panel-title">HB freshness</h2>
            <p class="summary-line">${escapeHtml(refreshedAt ? `Checked ${formatRelativeTime(refreshedAt)}` : "Waiting for sync status")}</p>
          </div>
          <span class="status-pill ${escapeAttr(watcherTone)}">${escapeHtml(running ? "Watching" : "Offline")}</span>
        </div>
        <div class="panel-body freshness-grid">
          ${renderFreshnessMetric("Asana watcher", running ? "Running" : "Off", watcherDetail, watcherTone)}
          ${renderFreshnessMetric("Nightly HB refresh", nightlyRunning ? "Running" : "Scheduled", nightlyDetail, nightlyTone)}
          ${renderFreshnessMetric("Airtable export job", backfillRunning ? "Running" : nightlyBackfill.enabled ? "Scheduled" : "Off", backfillDetail, backfillTone)}
          ${renderRunFreshness("Asana events", latestRuns.pull_asana_events, 5)}
          ${renderRunFreshness("Full Asana", latestRuns.pull_asana, 180)}
          ${renderRunFreshness("Airtable backfill", latestRuns.backfill_airtable_worker_actuals, 1440)}
        </div>
      </section>
    `;
  }

  function renderRunFreshness(label, run, freshMinutes) {
    const endedAt = run && run.ended_at;
    const ok = run && run.status === "success";
    const ageMinutes = endedAt ? (Date.now() - new Date(endedAt).getTime()) / 60000 : Infinity;
    const tone = ok && ageMinutes <= freshMinutes ? "good" : ok ? "warn" : "risk";
    const detailParts = [];
    if (run && run.status) detailParts.push(run.status === "success" ? "ok" : run.status);
    if (run && Number(run.records_written || 0)) detailParts.push(`${formatCompactNumber(run.records_written)} writes`);
    if (run && Number(run.error_count || 0)) detailParts.push(`${formatCompactNumber(run.error_count)} errors`);
    return renderFreshnessMetric(label, endedAt ? formatRelativeTime(endedAt) : "Never", detailParts.join(" - ") || "No run logged", tone);
  }

  function renderFreshnessMetric(label, value, detail, level) {
    return `
      <div class="freshness-metric ${escapeAttr(level || "")}">
        <span>${escapeHtml(label)}</span>
        <strong>${escapeHtml(value)}</strong>
        <small>${escapeHtml(detail)}</small>
      </div>
    `;
  }

  function renderAlertAttentionPanel() {
    const status = state.alertStatus || {};
    const pending = Array.isArray(status.pending)
    ? status.pending.filter((alert) => !alert.date || alert.date === state.date)
    : [];
    const attentionRows = workerAttentionSignals(state.workers);
    const issueCount = pending.length + attentionRows.length;
    const lanes = [
      {
        label: "Daily pacing",
        tone: "risk",
        rows: attentionRows.filter((row) => row.category === "pacing"),
        empty: "All tracked workers are at or above 75%.",
      },
      {
        label: "Log status",
        tone: "warn",
        rows: attentionRows.filter((row) => row.category === "log"),
        empty: "No open-work login gaps.",
      },
      {
        label: "Paused",
        tone: "paused",
        rows: attentionRows.filter((row) => row.category === "paused"),
        empty: "No paused timers.",
      },
      {
        label: "Task alerts",
        tone: "risk",
        rows: [
          ...pending.map((alert) => ({ type: "pending", alert })),
          ...attentionRows.filter((row) => row.category === "task"),
        ],
        empty: "No pending or over-estimate task alerts.",
      },
    ];

    return `
        <section class="panel alert-attention-panel">
          <div class="panel-header dashboard-header">
            <div>
              <h2 class="panel-title">Alert layer</h2>
              <p class="summary-line">${issueCount ? `${issueCount} current signal${issueCount === 1 ? "" : "s"}` : "No paused, not logged in, or over-estimate tasks right now."}</p>
            </div>
          </div>
          <div class="panel-body alert-lane-grid">
            ${lanes.map(renderAlertLane).join("")}
          </div>
        </section>
    `;
  }

  function renderAlertLane(lane) {
    const count = lane.rows.length;
    return `
      <section class="alert-lane ${escapeAttr(lane.tone)}">
        <div class="alert-lane-header">
          <span>${escapeHtml(lane.label)}</span>
          <strong>${count}</strong>
        </div>
        <div class="alert-lane-body">
          ${count ? lane.rows.map((row) => row.type === "pending" ? renderPendingAlertCard(row.alert) : renderAttentionCard(row)).join("") : `<div class="alert-lane-empty">${escapeHtml(lane.empty)}</div>`}
        </div>
      </section>
    `;
  }

  function renderPendingAlertCard(alert) {
    const worker = state.workers.find((item) => item.id === alert.employee || item.name === alert.workerName);
    return `
      <article class="attention-card warn">
        <div class="attention-card-main">
          <span class="attention-label">Pending alert</span>
          <strong>${escapeHtml(alert.workerName || alert.employee || "Worker")}</strong>
          <span>${escapeHtml(alert.completedTaskTitle || alert.taskTitle || "Needs follow-up")}</span>
        </div>
        ${worker ? `<button class="btn ghost" type="button" data-worker="${escapeAttr(worker.id)}">Details</button>` : ""}
      </article>
    `;
  }

  function renderAttentionCard(signal) {
    const level = signal.level === "risk" ? "risk" : signal.label === "Paused" ? "paused" : "warn";
    const releaseButton = managerControlEnabled() && signal.releaseTaskId
      ? `<button class="btn ghost" type="button" data-action="release-timer" data-worker-id="${escapeAttr(signal.id)}" data-task-id="${escapeAttr(signal.releaseTaskId)}">End session</button>`
      : "";
    return `
      <article class="attention-card ${escapeAttr(level)}">
        <div class="attention-card-main">
          <span class="attention-label">${escapeHtml(signal.label)}</span>
          <strong>${escapeHtml(signal.name)}</strong>
          <span>${escapeHtml(signal.detail)}</span>
        </div>
        ${releaseButton}
        <button class="btn ghost" type="button" data-worker="${escapeAttr(signal.id)}">Details</button>
      </article>
    `;
  }

  function renderEfficiencyPanel() {
    const efficiencyRows = workerDailyEfficiencyRows();
    const linePercent = efficiencyRows.length
      ? Math.round(efficiencyRows.reduce((sum, row) => sum + row.percent, 0) / efficiencyRows.length)
      : 0;
    const belowThresholdCount = efficiencyRows.filter((row) => row.percent < 75).length;
    const cycleDays = state.cycleDays || {};
    const days = Array.isArray(cycleDays.days) ? cycleDays.days : [];
    const selected = days.find((day) => day.selected) || days.find((day) => day.date === state.date) || {};
    const cyclePercentValue = selected.taskCompletionPercent ?? selected.completionPercent ?? 0;
    const cyclePercent = Math.round(Number(cyclePercentValue || 0));
    const lineBreakdown = totalActualBreakdown();
    const lineDetail = efficiencyRows.length
      ? `${efficiencyRows.length} worker average - ${belowThresholdCount} below 75% - ${actualBreakdownLabel(lineBreakdown)}`
      : "No worker time logged yet";

    return `
      <section class="panel efficiency-panel">
        <div class="panel-header">
          <h2 class="panel-title">Utilization signals</h2>
        </div>
        <div class="panel-body efficiency-grid">
          ${renderEfficiencySignal("Line utilization", efficiencyRows.length ? `${linePercent}%` : "--", lineDetail, linePercent, efficiencyLevel(linePercent, efficiencyRows.length))}
          ${renderEfficiencySignal(`${cycleDays.cycle || "Cycle"} day`, `${cyclePercent}%`, selected.completeTaskLabel ? `${selected.completeTaskLabel} tasks complete` : "selected day completion", cyclePercent, cyclePercent >= 65 ? "good" : cyclePercent >= 35 ? "warn" : "risk")}
        </div>
      </section>
    `;
  }

  function renderEfficiencySignal(label, value, detail, percent, level) {
    const score = Math.max(0, Math.min(100, Number(percent || 0)));
    const needle = -90 + (score * 1.8);
    return `
      <div class="efficiency-signal ${escapeAttr(level)}">
        <div class="efficiency-copy">
          <span>${escapeHtml(label)}</span>
          <strong>${escapeHtml(value)}</strong>
          <small>${escapeHtml(detail)}</small>
        </div>
        <div class="efficiency-gauge" aria-hidden="true">
          <svg viewBox="0 0 200 112" role="img" focusable="false">
            <path class="gauge-track" pathLength="100" d="M 18 94 A 82 82 0 0 1 182 94"></path>
            <path class="gauge-progress" pathLength="100" style="stroke-dasharray: ${score} 100;" d="M 18 94 A 82 82 0 0 1 182 94"></path>
            <g class="gauge-ticks">
              <line x1="18" y1="94" x2="30" y2="94"></line>
              <line x1="100" y1="12" x2="100" y2="26"></line>
              <line x1="182" y1="94" x2="170" y2="94"></line>
            </g>
            <line class="gauge-needle" x1="100" y1="94" x2="100" y2="34" style="transform: rotate(${needle}deg);"></line>
            <circle class="gauge-hub" cx="100" cy="94" r="7"></circle>
          </svg>
          <div class="gauge-scale">
            <span>0</span>
            <span>50</span>
            <span>100</span>
          </div>
        </div>
      </div>
    `;
  }

  function workerDailyEfficiencyRows() {
    const availableMinutes = elapsedScheduledWorkMinutesForDate(state.date);
    return state.workers
      .map((worker) => workerDailyEfficiency(worker, availableMinutes))
      .filter((row) => row.hasWork || row.totalMinutes > 0)
      .sort((a, b) => b.percent - a.percent || b.totalMinutes - a.totalMinutes || a.name.localeCompare(b.name));
  }

  function workerDailyEfficiency(worker, availableMinutes = elapsedScheduledWorkMinutesForDate(state.date)) {
    const scheduledAvailableMinutes = Math.max(0, Number(availableMinutes || 0));
    const actual = workerActualBreakdown(worker);
    const hasWork = Number(worker.assignedHours || 0) > 0 || openTasks(worker.tasks).length || Number(worker.completedTaskCount || 0) > 0;
    const percent = scheduledAvailableMinutes ? Math.round((actual.totalMinutes / scheduledAvailableMinutes) * 100) : 0;
    return {
      id: worker.id,
      name: worker.name,
      loggedMinutes: actual.loggedMinutes,
      wipMinutes: actual.wipMinutes,
      totalMinutes: actual.totalMinutes,
      availableMinutes: scheduledAvailableMinutes,
      hasWork,
      percent,
      level: efficiencyLevel(percent, scheduledAvailableMinutes),
    };
  }

  function efficiencyLevel(percent, denominatorMinutes) {
    if (!denominatorMinutes) return "warn";
    if (percent >= 100) return "good";
    if (percent >= 70) return "warn";
    return "risk";
  }

  function renderCycleDayBar() {
    const cycleDays = state.cycleDays || {};
    const days = Array.isArray(cycleDays.days) ? cycleDays.days : [];
    const cycles = Array.isArray(cycleDays.cycles) ? cycleDays.cycles : [];
    if (!days.length) return "";

    const currentCycle = cycleDays.cycle || "";
    const cycleLinks = cycles
      .filter((cycle) => cycle.cycle !== currentCycle && (Number(cycle.snapshotDays || 0) > 0 || cycle.primaryDate || cycle.firstDate))
      .map((cycle) => {
        const date = cycle.primaryDate || state.date;
        const rangeLabel = cycle.firstDate && cycle.lastDate
          ? `${formatShortDate(cycle.firstDate)} to ${formatShortDate(cycle.lastDate)}`
          : formatShortDate(date);
        const detail = cycle.snapshotDays
          ? `${cycle.snapshotDays}/${cycle.dayCount || cycle.snapshotDays} days`
          : rangeLabel;
        return `
          <a class="cycle-chip${cycle.status === "No Work" ? " empty" : ""}" href="${escapeAttr(managerDateUrl(date))}">
            <strong>${escapeHtml(cycle.cycle || "Cycle")}</strong>
            <span>${escapeHtml(detail)}</span>
          </a>
        `;
      })
      .join("");
    const dayLinks = days
      .map((day) => `
        <a class="cycle-day${day.date === state.date ? " active" : ""}${day.date === today ? " today" : ""}${day.hasSnapshot ? "" : " empty"}" href="${escapeAttr(reportingViewUrl(day.date))}">
          <span>${escapeHtml(day.label)}</span>
          <strong>${escapeHtml(formatShortDate(day.date))}</strong>
          <small>${escapeHtml(day.completeTaskLabel || "")}</small>
        </a>
      `)
      .join("");

    return `
      <section class="panel cycle-panel">
        <div class="panel-header dashboard-header cycle-history-header">
          <div class="cycle-history-copy">
            <h2 class="panel-title">${escapeHtml(cycleDays.cycle || "Cycle")} history</h2>
            <p class="summary-line">Select a cycle, then choose a day</p>
          </div>
          <div class="cycle-chip-strip" aria-label="Other cycles">
            ${cycleLinks || `<span class="cycle-chip-empty">Previous cycles will appear here</span>`}
          </div>
          <a class="btn ghost" href="${escapeAttr(managerDateUrl(today))}">${icons.refresh}<span>Today</span></a>
        </div>
        <div class="cycle-day-strip" aria-label="Cycle days">
          ${dayLinks}
        </div>
      </section>
    `;
  }

  function renderManagerSignals() {
    const signals = managerSignals();
    const pacingClass = signals.pacingDeltaMinutes >= 0 ? "good" : signals.pacingDeltaMinutes <= -60 ? "risk" : "warn";
    const workerRows = signals.workerSignals
      .slice(0, 6)
      .map((worker) => `
        <div class="signal-row">
          <div>
            <strong>${escapeHtml(worker.name)}</strong>
            <span>${escapeHtml(worker.detail)}</span>
          </div>
          <span class="signal-badge ${escapeAttr(worker.level)}">${escapeHtml(worker.label)}</span>
        </div>
      `)
      .join("");
    const outlierRows = signals.outliers
      .slice(0, 4)
      .map((item) => `
        <div class="signal-row compact">
          <div>
            <strong>${escapeHtml(item.workerName)}</strong>
            <span>${escapeHtml(item.taskTitle)}</span>
          </div>
          <span class="signal-badge risk">${escapeHtml(item.flag || "PLH")}</span>
        </div>
      `)
      .join("");

    return `
      <section class="panel manager-signals-panel">
        <div class="panel-header dashboard-header">
          <div>
            <h2 class="panel-title">Manager signals</h2>
            <p class="summary-line">Live worker-page signals from assignments, timers, actual time, and PLH flags.</p>
          </div>
          <span class="status-pill ${pacingClass}">${escapeHtml(signals.pacingLabel)}</span>
        </div>
        <div class="panel-body signal-grid">
      ${renderSignalMetric(actualTimeLabel(), signals.pacingValue, signals.pacingDetail, pacingClass)}
          ${renderSignalMetric("WIP", signals.wipValue, signals.wipDetail, signals.runningCount ? "good" : "warn")}
          ${renderSignalMetric("Open outliers", signals.outlierValue, signals.outlierDetail, signals.outliers.length ? "risk" : "good")}
          ${renderSignalMetric("Needs attention", signals.attentionValue, signals.attentionDetail, signals.workerSignals.length ? "warn" : "good")}
        </div>
        ${workerRows || outlierRows ? `
          <div class="panel-body signal-lists">
            <div>
              <span class="field-label">Worker attention</span>
              <div class="signal-list">${workerRows || `<div class="empty-mini">No current worker pacing flags.</div>`}</div>
            </div>
            <div>
              <span class="field-label">PLH / outlier flags</span>
              <div class="signal-list">${outlierRows || `<div class="empty-mini">No open outlier flags in visible work.</div>`}</div>
            </div>
          </div>
        ` : ""}
      </section>
    `;
  }

  function renderSignalMetric(label, value, detail, level) {
    return `
      <div class="signal-metric ${escapeAttr(level || "")}">
        <span>${escapeHtml(label)}</span>
        <strong>${escapeHtml(value)}</strong>
        <small>${escapeHtml(detail)}</small>
      </div>
    `;
  }

  function renderAlertPanel() {
    const status = state.alertStatus || {};
    const pending = Array.isArray(status.pending) ? status.pending : [];
    const history = Array.isArray(status.history) ? status.history : [];
    const mode = status.enabled ? `${status.channel || "log"} active` : "Dry run";
    const recipients = Number(status.configuredRecipients || 0);
    const deliveryTarget = status.channel === "slack"
      ? "Slack channel"
      : `${recipients} recipient${recipients === 1 ? "" : "s"}`;
    const idleThreshold = Number(status.thresholdMinutes || 15);
    const overEstimateThreshold = Number(status.overEstimateThresholdMinutes || 15);
    const pauses = Array.isArray(status.pauses) && status.pauses.length
      ? status.pauses
      : [{ label: "lunch", start: status.lunchStart || "11:00", end: status.lunchEnd || "11:30" }];
    const pauseText = pauses.map((pause) => `${pause.label || "pause"} ${formatClockRange(pause.start, pause.end)}`).join(", ");
    const schedule = `${formatClockRange(status.workStart || "07:00", status.workEnd || "15:30")}; ${pauseText}`;
    const timerPolicy = status.timerAutoStopEnabled ? "Timers auto-stop during pauses" : "Timer auto-stop off";
    const pendingRows = pending
      .slice(0, 3)
      .map((alert) => `
        <div class="alert-row">
          <strong>${escapeHtml(alert.workerName || alert.employee || "Worker")}</strong>
          <span>${escapeHtml(alert.completedTaskTitle || "Completed task")}</span>
        </div>
      `)
      .join("");
    const latest = history[0];

    return `
      <section class="panel alert-panel">
        <div class="panel-header dashboard-header">
          <div>
            <h2 class="panel-title">Alert layer</h2>
            <p class="summary-line">${escapeHtml(mode)} - ${escapeHtml(deliveryTarget)} - idle ${idleThreshold} min / estimate +${overEstimateThreshold} min</p>
          </div>
          <span class="status-pill${status.enabled ? "" : " paused"}">${status.enabled ? "Enabled" : "Dry run"}</span>
        </div>
        <div class="panel-body alert-grid">
          <div>
            <span class="field-label">Schedule</span>
            <strong>${escapeHtml(schedule)}</strong>
          </div>
          <div>
            <span class="field-label">Pending</span>
            <strong>${pending.length}</strong>
          </div>
          <div>
            <span class="field-label">Timer policy</span>
            <strong>${escapeHtml(timerPolicy)}</strong>
          </div>
        </div>
        ${pendingRows ? `<div class="panel-body alert-list">${pendingRows}</div>` : ""}
      </section>
    `;
  }

  function renderDashboardMetric(label, value) {
    return `
      <div class="dashboard-metric">
        <span>${escapeHtml(label)}</span>
        <strong>${escapeHtml(value)}</strong>
      </div>
    `;
  }

  function renderWorkerStatusRow(worker) {
    const activeTask = getWorkerActiveTask(worker);
    const pausedTask = getWorkerPausedTask(worker);
    const openCount = openTasks(worker.tasks).length;
    const workerStatus = activeTask ? "running" : pausedTask ? "paused" : "idle";
    const task = activeTask || pausedTask;
    const statusText = activeTask ? "Logged in" : pausedTask ? "Paused" : "Not logged in";
    const actual = workerActualBreakdown(worker);
    const detailText = task
      ? `${task.title} - ${formatTimerState(getTaskTimer(task))}`
      : `${openCount} open task${openCount === 1 ? "" : "s"}`;

    return `
      <div class="worker-status-row">
        <div class="worker-status-person">
          <strong>${escapeHtml(worker.name)}</strong>
          <span>${escapeHtml(worker.email || worker.phase || "Worker")}</span>
        </div>
        <div class="worker-status-task">
          <span class="status-dot ${workerStatus}" aria-hidden="true"></span>
          <div>
            <strong>${escapeHtml(statusText)}</strong>
            <span>${escapeHtml(detailText)}</span>
          </div>
        </div>
        <div class="worker-status-time">
          <span class="field-label">${escapeHtml(actualTimeLabel())}</span>
          <strong>${escapeHtml(formatMinutes(actual.totalMinutes))}</strong>
          <small>${escapeHtml(actualBreakdownLabel(actual))}</small>
        </div>
        <div class="worker-status-actions">
          <button class="btn ghost" type="button" data-worker="${escapeAttr(worker.id)}">Details</button>
          <button class="btn icon-only" type="button" title="Copy ${escapeAttr(worker.name)} worker link" data-action="copy" data-url="${escapeAttr(employeeUrl(worker.id))}">${icons.copy}</button>
        </div>
      </div>
    `;
  }

  function renderWorkerSection(worker) {
    if (!worker) {
      const latest = state.latestTrackerDate && state.latestTrackerDate !== state.date
        ? `<div class="field-hint">Latest available tracker date: ${escapeHtml(formatLongDate(state.latestTrackerDate))}. Ask a manager to refresh the tracker before using today's worker page.</div>`
        : "";
      return `<div class="empty-state">No worker assignment snapshot matched this link.${latest}</div>`;
    }

    if (workerPageLocked()) {
      return `
        <section class="worker-focus">
          ${renderDailyProgress(worker)}
          ${renderCncMachinePanel(worker)}
          <div class="task-list">
            ${renderTaskCards(worker.tasks, true, true)}
          </div>
        </section>
      `;
    }

    return `
      ${renderWorkerCyclePerformance(worker)}
      <div class="grid assignment-grid">
        <section class="task-list">
          ${renderCncMachinePanel(worker)}
          ${renderTaskCards(
            worker.tasks,
            false,
            managerControlEnabled(),
            `No tasks were assigned to ${escapeHtml(worker.name)} for ${escapeHtml(formatLongDate(state.date))}.`
          )}
        </section>
        <aside class="panel">
          <div class="panel-header">
            <h2 class="panel-title">Snapshot</h2>
          </div>
          <div class="panel-body">
            ${renderSnapshotLegend()}
            ${renderWorkerStats(worker)}
            <div class="snapshot-detail">
              ${renderDetail("Cycle", worker.cycle)}
              ${renderDetail("Phase", worker.phase)}
              ${renderDetail("Work block", worker.workBlock)}
              ${renderDetail("Status", displayWorkerStatus(worker))}
              ${renderDetail("Email", worker.email)}
            </div>
          </div>
        </aside>
      </div>
    `;
  }

  function performanceTone(day) {
    if (day?.confidence === "needs_review") return "review";
    if (day?.confidence === "partial") return "partial";
    if (!day?.hasData || !Number(day.scheduledMinutes || 0)) return "empty";
    const percent = Number(day.productiveUtilizationPercent || 0);
    if (percent >= 90) return "good";
    if (percent >= 70) return "warn";
    return "risk";
  }

  function renderWorkerCyclePerformance(worker) {
    const key = `${worker.id}:${state.date}`;
    const history = state.workerCyclePerformance;
    const payload = history?.key === key ? history : null;
    const heading = payload?.data?.cycle || worker.cycle || "Cycle";

    if (payload?.loading || !payload) {
      return `
        <section class="panel worker-cycle-performance" aria-label="Worker cycle performance">
          <div class="panel-header dashboard-header">
            <div>
              <h2 class="panel-title">${escapeHtml(heading)} daily performance</h2>
              <p class="summary-line">Loading cycle workdays</p>
            </div>
          </div>
          <div class="worker-performance-grid loading" aria-hidden="true">
            ${Array.from({ length: 5 }, () => `<div class="worker-performance-day"></div>`).join("")}
          </div>
        </section>
      `;
    }

    if (payload.error) {
      return `
        <section class="panel worker-cycle-performance">
          <div class="panel-header dashboard-header">
            <div>
              <h2 class="panel-title">${escapeHtml(heading)} daily performance</h2>
              <p class="summary-line">${escapeHtml(payload.error)}</p>
            </div>
          </div>
        </section>
      `;
    }

    const days = Array.isArray(payload.data?.days) ? payload.data.days : [];
    if (!days.length) {
      return `
        <section class="panel worker-cycle-performance">
          <div class="panel-header dashboard-header">
            <div>
              <h2 class="panel-title">${escapeHtml(heading)} daily performance</h2>
              <p class="summary-line">No completed workdays in this cycle yet.</p>
            </div>
          </div>
        </section>
      `;
    }

    return `
      <section class="panel worker-cycle-performance" aria-label="${escapeAttr(heading)} daily performance for ${escapeAttr(worker.name)}">
        <div class="panel-header dashboard-header">
          <div>
            <h2 class="panel-title">${escapeHtml(heading)} daily performance</h2>
            <p class="summary-line">${days.length} workday${days.length === 1 ? "" : "s"} in this cycle — logged time, time at work, and task completion</p>
          </div>
        </div>
        <div class="worker-performance-grid">
          ${days.map((day) => {
            const timeAtWork = day.productiveUtilizationPercent === null || day.productiveUtilizationPercent === undefined
              ? "--"
              : `${formatNumber(day.productiveUtilizationPercent)}%`;
            const completed = day.assignedTaskCount
              ? `${day.completedTaskCount}/${day.assignedTaskCount}`
              : "--";
            const logged = day.hasData ? formatMinutes(day.productiveMinutes) : "--";
            const needsReview = day.confidence === "needs_review";
            const partialCoverage = day.confidence === "partial";
            const timerCoverage = day.assignedTaskCount
              ? `${day.timerLinkedTaskCount || 0}/${day.assignedTaskCount} timer-linked`
              : "no assigned tasks";
            const coverageDetail = `${timerCoverage}${day.unmatchedTimerMinutes ? ` · ${formatMinutes(day.unmatchedTimerMinutes)} unmatched` : ""}${day.unmappedTaskCount ? ` · ${day.unmappedTaskCount} unmapped` : ""}`;
            return `
              <button class="worker-performance-day ${escapeAttr(performanceTone(day))}" type="button" data-action="view-day-evidence" data-day-date="${escapeAttr(day.date)}" title="View the records behind this day">
                <div class="worker-performance-date">
                  <span>Day ${escapeHtml(day.dayNumber)}</span>
                  <strong>${escapeHtml(formatShortDate(day.date))}</strong>
                </div>
                <div class="worker-performance-confidence ${needsReview ? "needs-review" : partialCoverage ? "partial" : ""}">${needsReview ? `Needs review · ${escapeHtml(day.openIssueCount)} app issue${day.openIssueCount === 1 ? "" : "s"}` : partialCoverage ? `Partial timer coverage · ${escapeHtml(coverageDetail)}` : "Recorded data"}</div>
                <div class="worker-performance-time">
                  <strong>${escapeHtml(logged)}</strong>
                  <span>${escapeHtml(day.hasData ? `logged / ${formatMinutes(day.scheduledMinutes)} capacity` : "no activity recorded")}</span>
                </div>
                <div class="worker-performance-metrics">
                  <span><small>Time at work</small><strong>${escapeHtml(timeAtWork)}</strong></span>
                  <span><small>Tasks complete</small><strong>${escapeHtml(completed)}</strong></span>
                </div>
              </button>
            `;
          }).join("")}
        </div>
        ${renderWorkerDayEvidence(worker)}
      </section>
    `;
  }

  function renderWorkerDayEvidence(worker) {
    const evidence = state.workerDayEvidence;
    if (!evidence || !evidence.key.startsWith(`${worker.id}:`)) return "";
    const selectedDate = evidence.key.split(":").slice(1).join(":");
    if (evidence.loading) {
      return `<div class="worker-day-evidence loading"><strong>Loading ${escapeHtml(formatShortDate(selectedDate))} evidence…</strong></div>`;
    }
    if (evidence.error) {
      return `<div class="worker-day-evidence error"><strong>${escapeHtml(evidence.error)}</strong></div>`;
    }
    const data = evidence.data || {};
    const timerBlocks = Array.isArray(data.timerBlocks) ? data.timerBlocks : [];
    const evidenceEntries = Array.isArray(data.evidenceEntries) ? data.evidenceEntries : timerBlocks.map((block) => ({ type: "timer", ...block }));
    const unloggedGaps = Array.isArray(data.unloggedGaps) ? data.unloggedGaps : [];
    const gapColorByWindow = new Map(unloggedGaps.map((gap, index) => [
      `${gap.startedAt}:${gap.stoppedAt}`,
      index % 4
    ]));
    const unloggedCompletions = unloggedGaps.flatMap((gap) => (
      (Array.isArray(gap.completedTasks) ? gap.completedTasks : []).map((task) => ({
        ...task,
        gapStartedAt: gap.startedAt,
        gapStoppedAt: gap.stoppedAt,
        gapColor: gapColorByWindow.get(`${gap.startedAt}:${gap.stoppedAt}`) || 0
      }))
    ));
    const needsReview = data.confidence === "needs_review";
    const partialCoverage = data.confidence === "partial";
    const loggedMinutes = timerBlocks.reduce((total, block) => total + Number(block.durationMinutes || 0), 0);
    return `
      <section class="worker-day-evidence ${needsReview ? "needs-review" : ""}" aria-label="Daily performance evidence">
        <div class="worker-day-evidence-header">
          <div>
            <strong>${escapeHtml(formatLongDate(data.date || selectedDate))} logged-time evidence</strong>
            <span>${needsReview ? `${escapeHtml(data.openIssueCount)} reported app issue${data.openIssueCount === 1 ? "" : "s"} — review before using this day as a performance discussion.` : partialCoverage ? "Recorded timer blocks are factual. Color-keyed gaps are not labor; they show only an absence of Hawley timer data and any matching Asana completion evidence." : "Recorded timer blocks are factual. Color-keyed gaps do not add or infer labor time."}</span>
          </div>
          <button class="btn ghost" type="button" data-action="close-day-evidence">Close</button>
        </div>
        <div class="worker-day-evidence-summary">
          <span><small>Logged time</small><strong>${escapeHtml(formatMinutes(loggedMinutes))}</strong></span>
          <span><small>Timer blocks</small><strong>${timerBlocks.length}</strong></span>
          <span><small>No-time gaps</small><strong>${unloggedGaps.length}</strong></span>
        </div>
        <div class="worker-day-evidence-body evidence-split">
          <div>
            <h3>Completed with no Hawley time</h3>
            <p class="evidence-panel-hint">Asana completion evidence only. These tasks did not have a matching Hawley timer block.</p>
            <ul class="worker-evidence-list completion-evidence">
              ${unloggedCompletions.length ? unloggedCompletions.map((task) => `<li class="unlogged completion gap-color-${task.gapColor}"><span><strong>${escapeHtml(task.taskName)}</strong><em>${escapeHtml(formatEvidenceRange(task.gapStartedAt, task.gapStoppedAt))} no-task-time block</em></span><small>Completed in Asana ${escapeHtml(formatEvidenceTime(task.completedAt))}</small></li>`).join("") : "<li class=\"empty\"><span>No Asana completions without a Hawley timer in the shown gaps.</span></li>"}
            </ul>
          </div>
          <div>
            <h3>Recorded time timeline</h3>
            <p class="evidence-panel-hint">Chronological Hawley timer blocks and scheduled work gaps. Colors link the two panels; they never add labor time.</p>
            <ul class="worker-evidence-list timeline">
              ${evidenceEntries.length ? evidenceEntries.map((entry) => {
                if (entry.type === "unlogged_gap") {
                  const gapColor = gapColorByWindow.get(`${entry.startedAt}:${entry.stoppedAt}`) || 0;
                  return `<li class="unlogged gap-color-${gapColor}"><span><strong>${escapeHtml(formatEvidenceRange(entry.startedAt, entry.stoppedAt))}</strong> No task time logged</span><small>${escapeHtml(formatMinutes(entry.durationMinutes || 0))} without a Hawley timer</small></li>`;
                }
                return `<li class="logged"><span><strong>${escapeHtml(formatEvidenceRange(entry.startedAt, entry.stoppedAt))}</strong> ${escapeHtml(entry.taskName)}</span><small>${escapeHtml(formatMinutes(entry.durationMinutes || 0))} logged · ${escapeHtml(entry.outcome)}${entry.matchedAssignment ? "" : " · recorded on a different task"}</small></li>`;
              }).join("") : "<li><span>No Hawley timer record for this day.</span></li>"}
            </ul>
          </div>
        </div>
      </section>
    `;
  }

  function renderWorkerStats(worker) {
    const efficiency = workerDailyEfficiency(worker);
    const actual = workerActualBreakdown(worker);
    return `
      <div class="metric-grid">
        ${renderEfficiencySplitMetric("Task Efficiency", efficiency)}
        ${renderMetric("Assigned", formatHours(worker.assignedHours))}
        ${renderTimeSplitMetric(actualTimeLabel(), actual)}
        ${renderMetric("Complete", formatHours(worker.completedHours))}
        ${renderMetric("Remaining", formatHours(worker.remainingHours))}
        ${renderMetric("Scheduled elapsed", formatMinutes(efficiency.availableMinutes))}
        ${renderMetric("Tasks", `${worker.completedTaskCount || 0}/${worker.taskCount || worker.tasks.length}`)}
      </div>
    `;
  }

  function renderSnapshotLegend() {
    return `
      <div class="snapshot-legend" aria-label="Snapshot value key">
        <span><i class="legend-dot logged" aria-hidden="true"></i>Logged</span>
        <span><i class="legend-dot wip" aria-hidden="true"></i>WIP</span>
      </div>
    `;
  }

  function renderDailyProgress(worker) {
    const targetMinutes = STANDARD_DAILY_MINUTES;
    const completedMinutes = completedEstimatedMinutes(worker.tasks);
    const percent = Math.min(100, Math.round((completedMinutes / targetMinutes) * 100));

    return `
      <section class="progress-panel" aria-label="Daily estimated time progress">
        <div class="progress-copy">
          <span>Estimated complete</span>
          <strong>${escapeHtml(formatMinutes(completedMinutes))} / ${escapeHtml(formatMinutes(targetMinutes))}</strong>
        </div>
        <div class="progress-track">
          <div class="progress-fill" style="width: ${percent}%"></div>
        </div>
        <div class="progress-percent">${percent}%</div>
      </section>
    `;
  }

  function renderTaskCards(tasks, locked, canControl = locked, emptyMessage = "") {
    const visibleTasks = locked ? openTasks(tasks) : tasks || [];

    if (!visibleTasks.length) {
      return `<div class="empty-state">${emptyMessage || (locked ? "All assigned tasks are complete." : "No assigned task breakdown rows in this snapshot.")}</div>`;
    }

    return visibleTasks
      .slice()
      .sort((a, b) => Number(a.order || 9999) - Number(b.order || 9999))
      .map((task) => renderTaskCard(task, locked, canControl))
      .join("");
  }

  function taskReferenceList(value) {
    return Array.isArray(value)
      ? value.map((item) => String(item || "").trim()).filter(Boolean)
      : [];
  }

  function renderTaskResourceGroup(label, items) {
    if (!items.length) return "";
    return `
      <div class="task-resource-group">
        <span>${escapeHtml(label)}</span>
        <div class="task-resource-items">
          ${items.map((item) => `<span class="task-resource-item">${escapeHtml(item)}</span>`).join("")}
        </div>
      </div>
    `;
  }

  function renderTaskResources(task) {
    const partNumbers = taskReferenceList(task.partNumbers);
    const partNames = taskReferenceList(task.partNames);
    const parts = partNumbers.map((number, index) => {
      const name = partNames[index] || "";
      return name ? `${number} — ${name}` : number;
    });
    const extraPartNames = partNames.slice(partNumbers.length);
    const sheets = taskReferenceList(task.cncSheetNames);
    const materials = taskReferenceList(task.materialNames);
    if (!parts.length && !extraPartNames.length && !sheets.length && !materials.length) return "";

    return `
      <section class="task-resources" aria-label="Parts and materials">
        <div class="task-resource-heading">Parts &amp; materials</div>
        <div class="task-resource-grid">
          ${renderTaskResourceGroup("Parts", [...parts, ...extraPartNames])}
          ${renderTaskResourceGroup("CNC sheets", sheets)}
          ${renderTaskResourceGroup("Materials", materials)}
        </div>
      </section>
    `;
  }

  // Fabrication quantities are sets to make. Elsewhere a quantity of 1 is the norm and says nothing.
  function renderQuantityChip(task) {
    const quantity = Number(task.quantity || 0);
    if (quantity <= 0 || (quantity === 1 && !task.isFabrication)) return "";
    const unit = task.isFabrication ? (quantity === 1 ? " set" : " sets") : "";
    return `<span class="chip quantity-chip">Qty ${escapeHtml(quantity)}${unit}</span>`;
  }

  function renderTaskComments(task) {
    const comments = Array.isArray(task.comments) ? task.comments : [];
    if (!comments.length) {
      return task.commentsUnavailable ? `<p class="task-note">Asana comments could not be loaded. Retrying automatically.</p>` : "";
    }
    return `
      <section class="task-comments" aria-label="Comments from Asana">
        <div class="task-resource-heading">Comments from Asana</div>
        ${comments.map((comment) => `
          <div class="task-comment">
            <div class="task-comment-meta"><strong>${escapeHtml(comment.author)}</strong> ${escapeHtml(formatCommentTime(comment.createdAt))}</div>
            <p>${escapeHtml(comment.text)}</p>
          </div>
        `).join("")}
      </section>
    `;
  }

  function formatCommentTime(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }

  function renderTaskCard(task, locked, canControl = locked) {
    const busy = state.actionTaskId === task.id;
    const sopUrl = safeExternalUrl(task.sopUrl);
    const sourceUrl = safeExternalUrl(task.sourceUrl);
    const trackerUrl = safeExternalUrl(task.trackerUrl);
    const hasSop = Boolean(sopUrl);
    const timer = getTaskTimer(task);
    const timerStartedAt = timer.startedAt;
    const timerMinutes = timerElapsedMinutes(timer);
    const timerRunning = Boolean(timerStartedAt) && !task.completed;
    const timerHasTime = timerMinutes > 0 && !task.completed;
    const timerSessionOpen = timerHasTime && (Boolean(timerStartedAt) || Number(task.timerAccumulatedMinutes || 0) > 0);
    const canEndSession = managerControlEnabled() && timerSessionOpen;
    const startLabel = timerHasTime ? "Resume timer" : "Start timer";
    const timeStudy = task.timeStudy || null;
    const studyLapRunning = Boolean(timeStudy?.activeLapStartedAt);
    const studyElapsedMinutes = studyLapRunning
      ? Math.max(0, Math.round((Date.now() - new Date(timeStudy.activeLapStartedAt).getTime()) / 60000))
      : 0;
    const studyChip = timeStudy
      ? `<span class="chip purple">Study: ${escapeHtml(timeStudy.label)}${studyLapRunning ? ` ${formatMinutes(studyElapsedMinutes)} running` : timeStudy.totalMinutes ? ` ${formatMinutes(timeStudy.totalMinutes)} logged` : " ready"}</span>`
      : "";
    const parallelAdminChip = task.trackingMode === "parallel_admin"
      ? `<span class="chip purple" title="Can run with other Engineering Changes tasks; follows the normal shop-day and break clock.">Engineering Changes · parallel</span>`
      : "";
    // Team tasks: a helper logs their own time on the assignee's task but does not complete it.
    const isHelper = task.assignmentRole === "helper";
    const helpingChip = isHelper
      ? `<span class="chip purple" title="You are helping on this task. Log your own time here; the assignee marks it complete.">Helping</span>`
      : "";
    const estimateChip = renderEstimateChip(task);
    const taskLoggedMinutes = taskActualLoggedMinutes(task);
    const taskWipMinutes = taskActualWipMinutes(task);
    const requiredSkillLevel = Number(task.requiredSkillLevel);
    const skillMarker = Number.isFinite(requiredSkillLevel) && requiredSkillLevel > 0
      ? `<span class="task-skill-marker skill-level-${escapeAttr(Math.min(3, Math.max(1, Math.round(requiredSkillLevel))))}" title="Task skill requirement" aria-label="Task skill requirement ${escapeAttr(requiredSkillLevel)}">${escapeHtml(requiredSkillLevel)}</span>`
      : "";
    const wipLabel = timerHasTime
      ? `${formatMinutes(taskWipMinutes || timerMinutes)} WIP ${timerStartedAt ? "running" : "paused"}`
      : `${formatMinutes(taskWipMinutes)} WIP`;
    const cncMachine = task.cncMachine || null;
    const cncRun = cncMachine?.activeRuns?.[0] || null;
    let cncChip = cncMachine
      ? `<span class="chip cnc-chip${cncRun?.overrun ? " risk" : ""}">${cncRun ? `${formatMinutes(cncRun.elapsedMinutes)} machine${cncRun.overrun ? " — check" : ""}` : `D&E ${formatMinutes(cncMachine.expectedMinutes)} median`}</span>`
      : "";
    if (cncMachine) {
      const cncLabel = cncRun
        ? `${formatMinutes(cncRun.elapsedMinutes)} cutting${cncRun.overrun ? " - check" : ""}`
        : cncMachine.latestStoppedRun
          ? `${formatMinutes(cncMachine.latestStoppedRun.derivedManualMinutes)} support logged`
          : `D&E ${formatMinutes(cncMachine.expectedMinutes)} expected`;
      cncChip = `<span class="chip cnc-chip${cncRun?.overrun ? " risk" : ""}">${cncLabel}</span>`;
    }
    return `
      <article class="task-card${task.completed ? " done" : ""}">
        ${skillMarker}
        ${locked ? "" : `<input class="task-check" type="checkbox" aria-label="${escapeAttr(task.title)} complete" ${task.completed ? "checked" : ""} disabled />`}
        <div>
          <h3 class="task-title">${escapeHtml(task.title)}</h3>
          <div class="task-meta">
            ${renderQuantityChip(task)}
            <span class="chip blue">${escapeHtml(task.cycle || "Cycle")}</span>
            ${task.carriedOver ? `<span class="chip yellow" title="Unfinished work assigned on an earlier day remains available today.">Carryover</span>` : ""}
            ${locked || isHelper ? "" : `<span class="chip">${formatHours(task.assignedHours)}</span>`}
            ${helpingChip}
            ${locked ? "" : estimateChip}
            ${!locked && task.workedTimeRecovered ? `<span class="chip yellow">Worked this day</span>` : ""}
            ${!locked && task.ledgerBackfilled ? `<span class="chip yellow">Ledger</span>` : ""}
            ${taskLoggedMinutes ? `<span class="chip green">${formatMinutes(taskLoggedMinutes)} logged</span>` : ""}
            ${taskWipMinutes ? `<span class="chip wip">${escapeHtml(wipLabel)}</span>` : ""}
            ${cncChip}
            ${parallelAdminChip}
            ${studyChip}
            ${canEndSession ? `<button class="chip action-chip" type="button" data-action="release-timer" data-task-id="${escapeAttr(task.id)}" ${busy ? "disabled" : ""}>End session</button>` : ""}
            ${task.phase ? `<span class="chip yellow">${escapeHtml(task.phase)}</span>` : ""}
            ${task.vin ? `<span class="chip">VIN ${escapeHtml(task.vin)}</span>` : ""}
            <span class="status-pill${task.completed ? " done" : ""}">${task.completed ? "Done" : "Open"}</span>
          </div>
          ${renderTaskComments(task)}
          ${renderTaskResources(task)}
          ${
            canControl
              ? `<div class="work-actions${cncMachine ? " cnc-actions" : ""}" data-task-id="${escapeAttr(task.id)}">
                  <a class="btn ${hasSop ? "ghost" : "disabled"}" ${hasSop ? `href="${escapeAttr(sopUrl)}" target="_blank" rel="noreferrer"` : ""} aria-disabled="${hasSop ? "false" : "true"}">${icons.open}<span>SOP</span></a>
                  ${task.completed && isHelper
                    ? ""
                    : task.completed
                    ? `<button class="btn ghost" type="button" data-action="reopen-task" data-task-id="${escapeAttr(task.id)}" ${busy ? "disabled" : ""}>${busy ? "Saving..." : "Mark incomplete"}</button>`
                    : cncMachine
                      ? `<button class="btn ${cncRun?.overrun ? "danger" : "primary"}" type="button" data-action="${cncRun ? "stop-cnc-run" : "start-cnc-run"}" data-task-id="${escapeAttr(task.id)}" ${cncRun ? `data-machine-run-id="${escapeAttr(cncRun.id)}"` : ""} ${busy ? "disabled" : ""}>${cncRun ? "Stop cut" : "Start cut"}</button>
                         <button class="btn ghost" type="button" data-action="complete-task" data-task-id="${escapeAttr(task.id)}" ${cncRun || !Number(cncMachine.stoppedRunCount || 0) || busy ? "disabled" : ""}>${busy ? "Saving..." : "Complete sheet"}</button>`
                      : `<button class="btn ghost" type="button" data-action="start-timer" data-task-id="${escapeAttr(task.id)}" ${timerRunning || busy ? "disabled" : ""}>${timerRunning ? "Running" : startLabel}</button>
                         ${timerRunning ? `<button class="btn ghost" type="button" data-action="stop-timer" data-task-id="${escapeAttr(task.id)}" ${busy ? "disabled" : ""}>Stop</button>` : ""}
                         ${isHelper ? "" : `<button class="btn primary" type="button" data-action="complete-task" data-task-id="${escapeAttr(task.id)}" ${!timerHasTime || busy ? "disabled" : ""}>${busy ? "Saving..." : "Complete"}</button>`}`}
                  ${timeStudy
                    ? `<button class="btn ${studyLapRunning ? "danger" : "ghost"}" type="button" data-action="${studyLapRunning ? "stop-time-study" : "start-time-study"}" data-task-id="${escapeAttr(task.id)}" data-study-key="${escapeAttr(timeStudy.id)}" ${(!studyLapRunning && !timerRunning) || busy ? "disabled" : ""}>${studyLapRunning ? `Stop ${escapeHtml(timeStudy.label)}` : `Start ${escapeHtml(timeStudy.label)}`}</button>
                       ${timeStudyAdminEnabled() ? `<button class="btn ghost" type="button" data-action="record-time-study" data-task-id="${escapeAttr(task.id)}" data-study-key="${escapeAttr(timeStudy.id)}" data-study-label="${escapeAttr(timeStudy.label)}" ${busy ? "disabled" : ""}>Record past time</button><button class="btn ghost" type="button" data-action="end-time-study" data-task-id="${escapeAttr(task.id)}" data-study-key="${escapeAttr(timeStudy.id)}" ${busy ? "disabled" : ""}>End study</button>` : ""}`
                    : timeStudyAdminEnabled()
                      ? `<button class="btn ghost" type="button" data-action="apply-time-study" data-task-id="${escapeAttr(task.id)}" ${busy ? "disabled" : ""}>Add custom study</button>`
                      : ""}
                </div>`
              : ""
          }
        </div>
        <div class="task-actions">
          ${
            locked
              ? ""
              : `${trackerUrl ? `<a class="btn icon-only" title="Open tracker subtask" href="${escapeAttr(trackerUrl)}" target="_blank" rel="noreferrer">${icons.open}</a>` : ""}
                 ${sourceUrl ? `<a class="btn icon-only" title="Open source task" href="${escapeAttr(sourceUrl)}" target="_blank" rel="noreferrer">${icons.open}</a>` : ""}`
          }
        </div>
      </article>
    `;
  }

  function renderEstimateChip(task) {
    const minutes = Number(task.estimatedMinutes || 0);
    if (minutes <= 0) return "";
    return `<span class="chip">Remaining estimate ${escapeHtml(formatMinutes(minutes))}</span>`;
  }

  function renderLoading() {
    return `<div class="empty-state">Loading daily assignments...</div>`;
  }

  function renderMetric(label, value, detail = "") {
    return `
      <div class="metric">
        <span>${escapeHtml(label)}</span>
        <strong>${escapeHtml(value || "0")}</strong>
        ${detail ? `<small>${escapeHtml(detail)}</small>` : ""}
      </div>
    `;
  }

  function renderTimeSplitMetric(label, actual) {
    return renderSplitMetric(label, [
      { tone: "logged", value: formatMinutes(Number(actual?.loggedMinutes || 0)), label: "Logged" },
      { tone: "wip", value: formatMinutes(Number(actual?.wipMinutes || 0)), label: "WIP" },
    ]);
  }

  function renderEfficiencySplitMetric(label, efficiency) {
    const availableMinutes = Number(efficiency?.availableMinutes || 0);
    const loggedPercent = availableMinutes ? Math.round((Number(efficiency?.loggedMinutes || 0) / availableMinutes) * 100) : null;
    const wipPercent = availableMinutes ? Math.round((Number(efficiency?.wipMinutes || 0) / availableMinutes) * 100) : null;
    return renderSplitMetric(label, [
      { tone: "logged", value: loggedPercent === null ? "--" : `${loggedPercent}%`, label: "Logged" },
      { tone: "wip", value: wipPercent === null ? "--" : `${wipPercent}%`, label: "WIP" },
    ]);
  }

  function renderSplitMetric(label, items) {
    return `
      <div class="metric split-metric">
        <span>${escapeHtml(label)}</span>
        <div class="split-values">
          ${items.map((item) => `
            <div class="split-value ${escapeAttr(item.tone)}">
              <strong>${escapeHtml(item.value)}</strong>
              <small>${escapeHtml(item.label)}</small>
            </div>
          `).join("")}
        </div>
      </div>
    `;
  }

  function renderDetail(label, value) {
    if (!value) return "";
    return `
      <div class="detail-row">
        <span>${escapeHtml(label)}</span>
        <strong>${escapeHtml(value)}</strong>
      </div>
    `;
  }

  function bindEvents() {
    if (state.assignmentLoadError || state.actionTaskId) {
      document.querySelectorAll("button[data-task-id]").forEach((button) => {
        button.disabled = true;
        if (state.assignmentLoadError) button.title = "Reload assignments before making changes.";
      });
    }
    document.querySelectorAll("[data-worker]").forEach((button) => {
      button.addEventListener("click", () => {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.set("selected", button.dataset.worker);
        history.replaceState(null, "", nextUrl);
        const worker = state.workers.find((item) => item.id === button.dataset.worker);
        if (worker) void loadWorkerCyclePerformance(worker, { force: true });
        render();
      });
    });

    document.querySelectorAll("[data-action='dashboard']").forEach((button) => {
      button.addEventListener("click", () => {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.delete("selected");
        history.replaceState(null, "", nextUrl);
        state.workerCyclePerformance = null;
        render();
      });
    });

    document.querySelectorAll("[data-action='refresh']").forEach((button) => {
      button.addEventListener("click", () => loadAssignments());
    });
    document.querySelector("[data-action='logout']")?.addEventListener("click", logout);

    document.querySelectorAll("[data-action='refresh-tracker']").forEach((button) => {
      button.addEventListener("click", () => startTrackerRefresh("fast", getSelectedWorker()));
    });
    document.querySelectorAll("[data-action='adopt-tasks']").forEach((button) => {
      button.addEventListener("click", () => startTrackerRefresh("adopt", getSelectedWorker()));
    });

    document.querySelectorAll("[data-action='copy']").forEach((button) => {
      button.addEventListener("click", () => {
        copyText(button.dataset.url);
      });
    });

    document.querySelector("[data-action='copy-selected']")?.addEventListener("click", () => {
      const worker = getSelectedWorker();
      if (worker) copyText(employeeUrl(worker.id));
    });

    document.querySelectorAll("[data-action='view-day-evidence']").forEach((button) => {
      button.addEventListener("click", () => {
        const worker = getSelectedWorker();
        if (worker && button.dataset.dayDate) void loadWorkerDayEvidence(worker, button.dataset.dayDate);
      });
    });
    document.querySelector("[data-action='close-day-evidence']")?.addEventListener("click", () => {
      state.workerDayEvidence = null;
      render();
    });
    document.querySelector("[data-action='report-app-issue']")?.addEventListener("click", async () => {
      const worker = getSelectedWorker();
      if (!worker) return;
      const detail = window.prompt("Briefly describe the Hawley problem (missing task, timer error, or screen error). This creates a manager review record.", "");
      if (detail === null || !detail.trim()) return;
      await reportWorkerAppIssue(worker.id, detail);
    });

    document.querySelectorAll("[data-action='start-timer']").forEach((button) => {
      button.addEventListener("click", async () => {
        const worker = getSelectedWorker();
        if (!worker) return;
        await startWorkerTimer(worker.id, button.dataset.taskId);
      });
    });

    document.querySelectorAll("[data-action='stop-timer']").forEach((button) => {
      button.addEventListener("click", async () => {
        const worker = getSelectedWorker();
        if (!worker) return;
        await stopWorkerTimer(worker.id, button.dataset.taskId);
      });
    });

    document.querySelectorAll("[data-action='apply-time-study']").forEach((button) => {
      button.addEventListener("click", async () => {
        const worker = getSelectedWorker();
        if (!worker) return;
        const label = window.prompt("What should this study measure?", "Bending");
        if (label === null) return;
        await applyTimeStudy(worker.id, button.dataset.taskId, label);
      });
    });

    document.querySelectorAll("[data-action='start-time-study'], [data-action='stop-time-study']").forEach((button) => {
      button.addEventListener("click", async () => {
        const worker = getSelectedWorker();
        if (!worker) return;
        await updateTimeStudyLap(
          worker.id,
          button.dataset.taskId,
          button.dataset.studyKey,
          button.dataset.action === "start-time-study" ? "start" : "stop"
        );
      });
    });

    document.querySelectorAll("[data-action='end-time-study']").forEach((button) => {
      button.addEventListener("click", async () => {
        const worker = getSelectedWorker();
        if (!worker || !button.dataset.studyKey) return;
        if (!window.confirm("End this time study? The worker will no longer see its lap control.")) return;
        await endTimeStudy(worker.id, button.dataset.taskId, button.dataset.studyKey);
      });
    });

    document.querySelectorAll("[data-action='record-time-study']").forEach((button) => {
      button.addEventListener("click", async () => {
        const worker = getSelectedWorker();
        if (!worker || !button.dataset.studyKey) return;
        const minutes = window.prompt(`Observed ${button.dataset.studyLabel || "study"} minutes for this task?`, "");
        if (minutes === null) return;
        const endTime = window.prompt("Observed end time today in 24-hour HH:MM (leave blank if unknown)", "");
        if (endTime === null) return;
        const notes = window.prompt("Optional observation note (part, batch, or context)", "");
        if (notes === null) return;
        await recordPastTimeStudy(worker.id, button.dataset.taskId, button.dataset.studyKey, minutes, endTime, notes);
      });
    });

    document.querySelectorAll("[data-action='complete-task']").forEach((button) => {
      button.addEventListener("click", async () => {
        const worker = getSelectedWorker();
        if (!worker) return;
        await completeWorkerTask(worker.id, button.dataset.taskId);
      });
    });

    document.querySelectorAll("[data-action='start-cnc-run'], [data-action='stop-cnc-run']").forEach((button) => {
      button.addEventListener("click", async () => {
        const worker = getSelectedWorker();
        if (!worker) return;
        await updateCncMachineRun(worker.id, button.dataset.taskId, button.dataset.machineRunId || "", button.dataset.action === "start-cnc-run" ? "start" : "stop");
      });
    });

    document.querySelectorAll("[data-action='reopen-task']").forEach((button) => {
      button.addEventListener("click", async () => {
        const worker = getSelectedWorker();
        if (!worker) return;
        await reopenWorkerTask(worker.id, button.dataset.taskId);
      });
    });

    document.querySelectorAll("[data-action='release-timer']").forEach((button) => {
      button.addEventListener("click", async () => {
        const worker = button.dataset.workerId
          ? state.workers.find((item) => item.id === button.dataset.workerId)
          : getSelectedWorker();
        if (!worker) return;
        await releaseWorkerTimer(worker.id, button.dataset.taskId);
      });
    });
  }

  async function startTrackerRefresh(mode = "fast", worker = null) {
    const workerFilter = refreshWorkerFilter(worker);
    state.trackerRefresh = {
      running: true,
      message:
        mode === "adopt"
          ? workerFilter
            ? `Adopting new tracked Asana tasks, then rebuilding ${worker.name}'s Hawley worker snapshot.`
            : "Adopting new tracked Asana tasks, then rebuilding Hawley worker snapshots."
          : workerFilter
            ? `Refreshing assignments from Asana, then rebuilding ${worker.name}'s worker snapshot.`
            : "Refreshing assignments from Asana, then rebuilding Hawley worker snapshots.",
      startedAt: new Date().toISOString(),
      step: "Starting",
      outputTail: "",
    };
    render();

    try {
      const response = await postJsonWithPin("/api/refresh-daily-tracker", { mode, workerFilter });
      const payload = await response.json();

      if (!response.ok && response.status !== 202) {
        throw new Error(payload.error || `Refresh failed with ${response.status}`);
      }

      applyRefreshStatus(payload);
      if (!payload.running && !state.trackerRefresh.message) {
        state.trackerRefresh.message = "Hawley sync started.";
      }
      render();
      pollTrackerRefresh();
    } catch (error) {
      state.trackerRefresh = {
        running: false,
        message: error.message || "Could not start Hawley sync.",
        startedAt: "",
        step: "",
        outputTail: "",
      };
      render();
    }
  }

  async function pollTrackerRefresh() {
    try {
      const response = await fetch("/api/refresh-daily-tracker");
      const payload = await response.json();

      if (!response.ok) {
        throw new Error(payload.error || `Refresh status failed with ${response.status}`);
      }

      if (payload.running) {
        applyRefreshStatus(payload);
        render();
        window.setTimeout(pollTrackerRefresh, 3000);
        return;
      }

      if (payload.error) {
        state.trackerRefresh = {
          running: false,
          message: payload.error,
          startedAt: payload.startedAt || "",
          step: payload.step || "",
          outputTail: payload.outputTail || "",
        };
        render();
        return;
      }

      state.trackerRefresh = {
        running: false,
        message: "Hawley sync completed. Reloaded worker pages from Asana.",
        startedAt: payload.startedAt || "",
        step: "",
        outputTail: payload.outputTail || "",
      };
      await loadAssignments();
      state.trackerRefresh.message = "Hawley sync completed. Worker pages are current.";
      render();
    } catch (error) {
      state.trackerRefresh = {
        running: false,
        message: error.message || "Could not check Hawley sync.",
        startedAt: "",
        step: "",
        outputTail: "",
      };
      render();
    }
  }

  function applyRefreshStatus(payload) {
    state.trackerRefresh = {
      running: Boolean(payload.running),
      message: payload.running
        ? formatRefreshMessage(payload)
        : payload.error || state.trackerRefresh.message || "",
      startedAt: payload.startedAt || state.trackerRefresh.startedAt || "",
      step: payload.step || "",
      outputTail: payload.outputTail || "",
    };
  }

  function formatRefreshMessage(payload) {
    const scoped = payload.workerFilter ? ` for ${payload.workerFilter}` : "";
    const fullRunHint = payload.workerFilter ? "" : " Full tracker rebuilds can take several minutes.";
    if (payload.step === "Asana poll") {
      return "Refreshing recent Asana assignment changes.";
    }
    if (payload.step === "Asana adoption") {
      return "Adopting new tracked Asana tasks into Airtable.";
    }
    if (payload.step === "Daily tracker rebuild") {
      return `Rebuilding Hawley worker snapshots${scoped}.${fullRunHint}`;
    }
    return `Hawley sync is running.${fullRunHint}`;
  }

  function refreshStepLabel(step) {
    if (step === "Asana adoption") return "Finding new tasks";
    if (step === "Asana poll") return "Checking Asana changes";
    if (step === "Daily tracker rebuild") return "Updating worker pages";
    return step ? "Working" : "";
  }

  function refreshWorkerFilter(worker) {
    if (!worker) return "";
    return worker.email || worker.name || worker.id || "";
  }

  function managerControlEnabled() {
    return Boolean(state.authStatus.managerControlEnabled && !workerPageLocked());
  }

  function timeStudyAdminEnabled() {
    const user = state.auth.user || state.authStatus?.accountAuth?.user || {};
    return Boolean(user && user.role === "admin");
  }

  function serverWritesEnabledFor(employee) {
    if (state.source === "asana") return true;
    const ids = Array.isArray(state.authStatus.writeWorkerIds) ? state.authStatus.writeWorkerIds : [];
    return Boolean(state.authStatus.workerWritesEnabled && (ids.includes("*") || ids.includes(employee)));
  }

  function authLoginRequired() {
    return Boolean(state.auth.active && !state.auth.authenticated);
  }

  function signedInWorkerKey() {
    const user = state.auth.user || {};
    if (!state.auth.active || ["manager", "admin"].includes(user.role)) return "";
    return user.workerKey || "";
  }

  function lockedWorkerIdForPage() {
    return queryEmployee || signedInWorkerKey();
  }

  function workerPageLocked() {
    return Boolean(lockedWorkerIdForPage());
  }

  async function updateCncMachineRun(employee, taskId, machineRunId, action) {
    if (!serverWritesEnabledFor(employee)) {
      showToast("CNC machine-run tracking requires the live Hawley service.");
      return;
    }
    state.actionTaskId = taskId;
    render();
    try {
      const response = await postJsonWithPin("/api/cnc-machine-run", {
        employee,
        taskId,
        machineRunId,
        date: state.date,
        action,
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error || `CNC machine run failed with ${response.status}`);
      }
      const payload = await response.json();
      const supportMinutes = Number(payload?.run?.derivedManualMinutes || 0);
      showToast(action === "start"
        ? "Cut started. You can start another sheet or a normal manual task."
        : supportMinutes > 0
          ? `Cut stopped. ${formatMinutes(supportMinutes)} support time was added once to this sheet.`
          : "Cut stopped. The cut was within its expected machine runtime, so no manual support time was added.");
      await reloadAfterTaskAction();
    } catch (error) {
      state.actionTaskId = "";
      render();
      showToastError(error.message || "Could not update CNC machine run");
    }
  }

  async function applyTimeStudy(employee, taskId, label) {
    if (!timeStudyAdminEnabled()) {
      showToast("Only an admin can apply a time study.");
      return;
    }
    state.actionTaskId = taskId;
    render();
    try {
      const response = await postJsonWithPin("/api/admin/time-studies", { employee, taskId, date: state.date, label });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Time study failed with ${response.status}`);
      showToast(payload.alreadyActive ? `${payload.label} is already active on this task.` : `${payload.label} study applied.`);
      await reloadAfterTaskAction();
    } catch (error) {
      state.actionTaskId = "";
      render();
      showToastError(error.message || "Could not apply time study");
    }
  }

  async function updateTimeStudyLap(employee, taskId, studyKey, action) {
    state.actionTaskId = taskId;
    render();
    try {
      const response = await postJsonWithPin("/api/time-study-lap", { employee, taskId, studyKey, date: state.date, action });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Time study failed with ${response.status}`);
      showToast(action === "start" ? "Study lap started." : "Study lap stopped.");
      await reloadAfterTaskAction();
    } catch (error) {
      state.actionTaskId = "";
      render();
      showToastError(error.message || "Could not update time study");
    }
  }

  async function recordPastTimeStudy(employee, taskId, studyKey, durationMinutes, observedEndTime, notes) {
    if (!timeStudyAdminEnabled()) {
      showToast("Only an admin can record past study time.");
      return;
    }
    state.actionTaskId = taskId;
    render();
    try {
      const response = await postJsonWithPin(`/api/admin/time-studies/${encodeURIComponent(studyKey)}/manual-lap`, {
        employee,
        taskId,
        date: state.date,
        durationMinutes,
        observedEndTime,
        notes
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Time study failed with ${response.status}`);
      showToast(`Recorded ${formatMinutes(payload.lap?.duration_minutes || durationMinutes)} as a manual observation.`);
      await reloadAfterTaskAction();
    } catch (error) {
      state.actionTaskId = "";
      render();
      showToastError(error.message || "Could not record past study time");
    }
  }

  async function endTimeStudy(employee, taskId, studyKey) {
    if (!timeStudyAdminEnabled()) {
      showToast("Only an admin can end a time study.");
      return;
    }
    state.actionTaskId = taskId;
    render();
    try {
      const response = await postJsonWithPin(`/api/admin/time-studies/${encodeURIComponent(studyKey)}/end`, { employee, taskId, date: state.date });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Time study failed with ${response.status}`);
      showToast("Time study ended.");
      await reloadAfterTaskAction();
    } catch (error) {
      state.actionTaskId = "";
      render();
      showToastError(error.message || "Could not end time study");
    }
  }

  async function reportWorkerAppIssue(employee, detail) {
    try {
      const response = await postJsonWithPin("/api/worker-app-issue", {
        employee,
        date: state.date,
        issueType: "app_issue",
        detail,
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Issue report failed with ${response.status}`);
      showToast(payload.message || "Issue recorded for manager review.", 5000);
    } catch (error) {
      showToastError(error.message || "Could not report the app issue");
    }
  }

  async function startWorkerTimer(employee, taskId) {
    const requestedTask = findTaskById(taskId);
    const activeTask = findActiveTimerTask(taskId, requestedTask?.trackingMode === "parallel_admin");
    if (activeTask) {
      showToast(requestedTask?.trackingMode === "parallel_admin"
        ? `Stop production task "${activeTask.title}" before starting parallel Engineering Changes tracking.`
        : `Stop "${activeTask.title}" or ask a manager to end that session before starting a production task.`);
      return;
    }

    if (!serverWritesEnabledFor(employee)) {
      const timer = startLocalTimer(state.timers[getTimerKey(taskId)], new Date());
      state.timers[getTimerKey(taskId)] = timer;
      applyTimerToTask(taskId, timer);
      saveLocalTimers();
      showToast("Timer started");
      render();
      return;
    }

    state.actionTaskId = taskId;
    render();

    try {
      const response = await postJsonWithPin("/api/worker-task-action", {
        employee,
        taskId,
        date: state.date,
        action: "start",
      });

      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error || `Save failed with ${response.status}`);
      }

      const payload = await response.json();
      applyTimerToTask(taskId, {
        startedAt: payload.startedAt,
        accumulatedMinutes: payload.accumulatedMinutes || 0,
      });
      showToast("Timer started");
      state.actionTaskId = "";
      render();
    } catch (error) {
      state.actionTaskId = "";
      render();
      showToastError(error.message || "Could not start timer");
    }
  }

  async function stopWorkerTimer(employee, taskId) {
    if (!serverWritesEnabledFor(employee)) {
      const timer = stopLocalTimer(getTaskTimerById(taskId), new Date());
      state.timers[getTimerKey(taskId)] = timer;
      applyTimerToTask(taskId, timer);
      saveLocalTimers();
      showToast("Timer stopped");
      render();
      return;
    }

    state.actionTaskId = taskId;
    render();

    try {
      const response = await postJsonWithPin("/api/worker-task-action", {
        employee,
        taskId,
        date: state.date,
        action: "stop",
      });

      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error || `Save failed with ${response.status}`);
      }

      const payload = await response.json();
      applyTimerToTask(taskId, {
        startedAt: "",
        accumulatedMinutes: payload.accumulatedMinutes || payload.elapsedMinutes || 0,
      });
      showToast("Timer stopped");
      state.actionTaskId = "";
      render();
    } catch (error) {
      state.actionTaskId = "";
      render();
      showToastError(error.message || "Could not stop timer");
    }
  }

  async function completeWorkerTask(employee, taskId) {
    if (!serverWritesEnabledFor(employee)) {
      updateSampleTask(taskId, getTaskTimerById(taskId));
      delete state.timers[getTimerKey(taskId)];
      saveLocalTimers();
      showToast("Sample task completed");
      render();
      return;
    }

    state.actionTaskId = taskId;
    render();

    try {
      const response = await postJsonWithPin("/api/worker-task-action", {
        employee,
        taskId,
        date: state.date,
        action: "complete",
      });

      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error || `Save failed with ${response.status}`);
      }

      showToast("Task completed");
      await reloadAfterTaskAction();
    } catch (error) {
      state.actionTaskId = "";
      render();
      showToastError(error.message || "Could not save task");
    }
  }

  function renderCncMachinePanel(worker = null) {
    const cnc = state.cncMachine || {};
    const allRuns = Array.isArray(cnc.activeRuns) ? cnc.activeRuns : [];
    const runs = worker ? allRuns.filter((run) => run.workerId === worker.id) : allRuns;
    const alerts = runs.filter((run) => run.overrun);
    const utilization = cnc.utilization || {};
    const hasAuthorizedMachineTask = Boolean(worker?.tasks?.some((task) => task?.cncMachine?.enabled));
    if (worker && !hasAuthorizedMachineTask && !runs.length) return "";
    if (!worker && !runs.length && !cnc.enabled) return "";
    const heading = worker ? "CNC machine runs" : "CNC machine watch";
    const detail = alerts.length
      ? `${alerts.length} run${alerts.length === 1 ? " is" : "s are"} past its alert limit.`
      : runs.length
        ? `${runs.length} active cut${runs.length === 1 ? "" : "s"}; only time beyond the program estimate becomes operator support labor.`
        : `Start up to ${Number(cnc.maxActiveRuns || 3)} cuts in parallel. Only time beyond the program estimate is added to operator labor.`;
    return `
      <section class="panel cnc-machine-panel${alerts.length ? " risk" : ""}">
        <div class="panel-header dashboard-header">
          <div>
            <h2 class="panel-title">${escapeHtml(heading)}</h2>
            <p class="summary-line">${escapeHtml(detail)}</p>
          </div>
          <span class="status-pill ${alerts.length ? "risk" : "good"}">${alerts.length ? `${alerts.length} alert${alerts.length === 1 ? "" : "s"}` : `${runs.length} running`}</span>
        </div>
        ${runs.length ? `<div class="panel-body cnc-machine-run-list">${runs.map((run) => `
          <div class="cnc-machine-run${run.overrun ? " overrun" : ""}">
            <strong>${escapeHtml(run.programName || run.taskName)}</strong>
            <span>${escapeHtml(run.workerName || "CNC operator")} - ${escapeHtml(formatMinutes(run.elapsedMinutes))} cutting</span>
            <small>${run.overrun ? `Over alert limit ${formatMinutes(run.alertAfterMinutes)} - check machine / stop if complete.` : `Historical expected ${formatMinutes(run.expectedMinutes)} - alert at ${formatMinutes(run.alertAfterMinutes)}`}</small>
          </div>
        `).join("")}</div>` : ""}
        ${Number(utilization.runCount || 0) ? `<div class="panel-body"><p class="summary-line">Machine utilization: <strong>${escapeHtml(String(utilization.percent || 0))}%</strong> (${escapeHtml(formatMinutes(utilization.creditedMachineMinutes || 0))} credited cutting across ${escapeHtml(String(utilization.machineCount || 2))} machines over ${escapeHtml(formatMinutes(utilization.elapsedSpanMinutes || 0))} elapsed).</p></div>` : ""}
      </section>
    `;
  }

  async function reopenWorkerTask(employee, taskId) {
    const task = findTaskById(taskId);
    const name = task && task.title ? `"${task.title}"` : "this task";
    if (!window.confirm(`Mark ${name} incomplete? Existing logged time will remain recorded, and only newly worked time will be added if the task is completed again.`)) {
      return;
    }

    state.actionTaskId = taskId;
    render();

    try {
      const response = await postJsonWithPin("/api/worker-task-action", {
        employee,
        taskId,
        date: state.date,
        action: "reopen",
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error || `Save failed with ${response.status}`);
      }

      showToast("Task marked incomplete; logged time was preserved");
      await reloadAfterTaskAction();
    } catch (error) {
      state.actionTaskId = "";
      render();
      showToastError(error.message || "Could not mark the task incomplete");
    }
  }

  async function releaseWorkerTimer(employee, taskId) {
    const task = findTaskById(taskId);
    const name = task && task.title ? `"${task.title}"` : "this task";
    if (!window.confirm(`End the timer session for ${name}? Logged time will stay on today's record, but the task will remain open.`)) {
      return;
    }

    state.actionTaskId = taskId;
    render();

    try {
      const response = await postJsonWithPin("/api/worker-task-action", {
        employee,
        taskId,
        date: state.date,
        action: "release",
      });

      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error || `Save failed with ${response.status}`);
      }

      const payload = await response.json().catch(() => ({}));
      const releasedResidualTimerCount = Number(payload.releasedResidualTimerCount || 0);
      showToast(
        releasedResidualTimerCount
          ? `Timer session ended and ${releasedResidualTimerCount} stale session${releasedResidualTimerCount === 1 ? " was" : "s were"} cleared`
          : "Timer session ended"
      );
      await reloadAfterTaskAction();
    } catch (error) {
      state.actionTaskId = "";
      render();
      showToastError(error.message || "Could not end timer session");
    }
  }

  function updateSampleTask(taskId, timer) {
    for (const worker of state.workers) {
      const task = worker.tasks.find((item) => item.id === taskId);
      if (!task) continue;
      task.completed = true;
      task.timerStartedAt = "";
      task.timerAccumulatedMinutes = 0;
      task.actualTimeMinutes = timerElapsedMinutes(timer);
      worker.completedTaskCount = worker.tasks.filter((item) => item.completed).length;
      worker.completedHours = worker.tasks
        .filter((item) => item.completed)
        .reduce((sum, item) => sum + Number(item.assignedHours || 0), 0);
      worker.remainingHours = Math.max(0, Number(worker.assignedHours || 0) - worker.completedHours);
      return;
    }
  }

  function openTasks(tasks) {
    return (tasks || []).filter((task) => !task.completed);
  }

  function completedEstimatedMinutes(tasks) {
    return (tasks || [])
      .filter((task) => task.completed)
      .reduce((sum, task) => {
        const minutes = Number(task.estimatedMinutes || 0);
        if (minutes) return sum + minutes;
        return sum + Number(task.assignedHours || 0) * 60;
      }, 0);
  }

  function countOpenTasks() {
    return state.workers.reduce((sum, worker) => sum + openTasks(worker.tasks).length, 0);
  }

  function totalTaskCount() {
    return state.workers.reduce((sum, worker) => sum + Number(worker.taskCount || worker.tasks.length || 0), 0);
  }

  function completedTaskCount() {
    return state.workers.reduce((sum, worker) => sum + Number(worker.completedTaskCount || 0), 0);
  }

  function countActiveWorkers() {
    return state.workers.filter(getWorkerActiveTask).length;
  }

  function totalAssignedHours() {
    return state.workers.reduce((sum, worker) => sum + Number(worker.assignedHours || 0), 0);
  }

  function totalRemainingHours() {
    return state.workers.reduce((sum, worker) => sum + Number(worker.remainingHours || 0), 0);
  }

  function totalActualBreakdown() {
    return state.workers.reduce((total, worker) => {
      const workerActual = workerActualBreakdown(worker);
      total.loggedMinutes += workerActual.loggedMinutes;
      total.wipMinutes += workerActual.wipMinutes;
      total.totalMinutes += workerActual.totalMinutes;
      return total;
    }, { loggedMinutes: 0, wipMinutes: 0, totalMinutes: 0 });
  }

  function managerSignals() {
    const workersWithWork = state.workers.filter((worker) => Number(worker.assignedHours || 0) > 0 || openTasks(worker.tasks).length);
    const runningCount = countActiveWorkers();
    const openTaskCount = countOpenTasks();
    const remainingHours = state.workers.reduce((sum, worker) => sum + Number(worker.remainingHours || 0), 0);
    const actual = totalActualBreakdown();
    const actualMinutes = actual.totalMinutes;
    const targetMinutes = workersWithWork.length * STANDARD_DAILY_MINUTES;
    const pacingDeltaMinutes = targetMinutes ? actualMinutes - targetMinutes : 0;
    const outliers = visibleOutlierTasks();
    const workerSignals = workerAttentionSignals(workersWithWork);

    return {
      runningCount,
      pacingDeltaMinutes,
      pacingLabel: pacingLabel(pacingDeltaMinutes, targetMinutes),
      pacingValue: `${formatMinutes(actualMinutes)} / ${formatMinutes(targetMinutes)}`,
      pacingDetail: targetMinutes ? `${formatSignedMinutes(pacingDeltaMinutes)} vs target - ${actualBreakdownLabel(actual)}` : "No assigned worker target for today",
      wipValue: `${openTaskCount} tasks`,
      wipDetail: `${formatHours(remainingHours)} remaining - ${runningCount} running now`,
      outlierValue: String(outliers.length),
      outlierDetail: outliers.length ? "Open tasks with PLH/outlier flags" : "No visible outlier flags",
      attentionValue: String(workerSignals.length),
      attentionDetail: workerSignals.length ? "Workers below pace, idle, or over task estimate" : "No current pacing flags",
      outliers,
      workerSignals,
    };
  }

  function workerAttentionSignals(workers) {
    return workers
      .flatMap((worker) => {
        const actualBreakdown = workerActualBreakdown(worker);
        const actual = actualBreakdown.totalMinutes;
        const open = openTasks(worker.tasks);
        const openCount = open.length;
        const runningTask = getWorkerActiveTask(worker);
        const pausedTask = getWorkerPausedTask(worker);
        const running = Boolean(runningTask);
        const paused = Boolean(pausedTask);
        const remaining = Math.round(Number(worker.remainingHours || 0) * 60);
        const efficiency = workerDailyEfficiency(worker);
        const overEstimateThreshold = Number((state.alertStatus || {}).overEstimateThresholdMinutes || 15);
        const signals = [];

        for (const task of worker.tasks || []) {
          const estimatedMinutes = taskEstimateMinutes(task);
          const taskActual = taskActualLoggedMinutes(task) + taskActualWipMinutes(task);
          if (!estimatedMinutes || taskActual <= estimatedMinutes + overEstimateThreshold) continue;
          signals.push({
            id: worker.id,
            name: worker.name,
            email: worker.email,
            category: "task",
            label: "Over estimate",
            level: "risk",
            score: 3,
            detail: `${task.title || "Untitled task"} - ${formatMinutes(taskActual)} actual vs ${formatMinutes(estimatedMinutes)} estimate`,
          });
        }
        if (!running && !paused && openCount) {
          signals.push({
            id: worker.id,
            name: worker.name,
            email: worker.email,
            category: "log",
            label: "Not logged in",
            level: "warn",
            score: 2,
            detail: `${openCount} open task${openCount === 1 ? "" : "s"} - ${formatMinutes(remaining)} remaining${openTaskSynopsis(open)}`,
          });
        }
        if (paused) {
          const hasConflict = Boolean(runningTask);
          signals.push({
            id: worker.id,
            name: worker.name,
            email: worker.email,
            category: "paused",
            label: hasConflict ? "Timer conflict" : "Paused",
            level: hasConflict ? "risk" : "warn",
            score: hasConflict ? 5 : 1,
            releaseTaskId: (pausedTask && pausedTask.id) || "",
            detail: hasConflict
              ? `Running ${runningTask.title || "a task"} while ${pausedTask.title || "another task"} is paused`
              : `${formatMinutes(actual)} ${actualTimeLabel().toLowerCase()} - ${actualBreakdownLabel(actualBreakdown)}`,
          });
        }
        if (efficiency.hasWork && efficiency.availableMinutes && efficiency.percent < 75) {
          signals.push({
            id: worker.id,
            name: worker.name,
            email: worker.email,
            category: "pacing",
            label: "Below 75%",
            level: "risk",
            score: 4,
            detail: `${efficiency.percent}% - ${formatMinutes(efficiency.totalMinutes)} productive / ${formatMinutes(efficiency.availableMinutes)} scheduled elapsed - ${actualBreakdownLabel(efficiency)}`,
          });
        }
        return signals;
      })
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  }

  function visibleOutlierTasks() {
    const outliers = [];
    for (const worker of state.workers) {
      for (const task of openTasks(worker.tasks)) {
        const flag = outlierFlag(task);
        if (!flag) continue;
        outliers.push({
          workerName: worker.name,
          taskTitle: task.title || "Untitled task",
          flag,
        });
      }
    }
    return outliers;
  }

  function openTaskSynopsis(tasks) {
    const open = (tasks || []).slice(0, 3);
    if (!open.length) return "";
    const synopsis = open
      .map((task) => {
        const minutes = Number(task.estimatedMinutes || 0) || Math.round(Number(task.assignedHours || 0) * 60);
        const details = [];
        if (minutes) details.push(formatMinutes(minutes));
        if (task.vin) details.push(`VIN ${task.vin}`);
        return `${task.title || "Untitled task"}${details.length ? ` (${details.join(", ")})` : ""}`;
      })
      .join("; ");
    const extra = (tasks || []).length - open.length;
    return `: ${synopsis}${extra > 0 ? `; +${extra} more` : ""}`;
  }

  function outlierFlag(task) {
    const text = String(task.outlierFlag || task.plhOutlierFlag || task.outlierStatus || "").trim();
    if (!text || text === "-" || /^none$/i.test(text)) return "";
    return text;
  }

  function pacingLabel(deltaMinutes, targetMinutes) {
    if (!targetMinutes) return "No target";
    if (deltaMinutes >= 0) return "On pace";
    if (deltaMinutes <= -60) return "Behind pace";
    return "Watch pace";
  }

  function workerActualBreakdown(worker) {
    return (worker.tasks || []).reduce((total, task) => {
      const loggedMinutes = taskActualLoggedMinutes(task);
      const wipMinutes = taskActualWipMinutes(task);
      total.loggedMinutes += loggedMinutes;
      total.wipMinutes += wipMinutes;
      total.totalMinutes += loggedMinutes + wipMinutes;
      return total;
    }, { loggedMinutes: 0, wipMinutes: 0, totalMinutes: 0 });
  }

  function workerActualLoggedMinutes(worker) {
    return workerActualBreakdown(worker).loggedMinutes;
  }

  function taskActualLoggedMinutes(task) {
    return task.completed ? Number(task.actualTimeOnDateMinutes || 0) : 0;
  }

  function taskActualWipMinutes(task) {
    if (task.completed) return 0;
    return Math.max(Number(task.actualTimeOnDateMinutes || 0), timerElapsedMinutes(getTaskTimer(task)));
  }

  function actualBreakdownLabel(actual) {
    const loggedMinutes = Number(actual?.loggedMinutes || 0);
    const wipMinutes = Number(actual?.wipMinutes || 0);
    if (wipMinutes <= 0) return `${formatMinutes(loggedMinutes)} logged`;
    return `${formatMinutes(loggedMinutes)} logged + ${formatMinutes(wipMinutes)} WIP`;
  }

  function getWorkerActiveTask(worker) {
    return (worker.tasks || []).find((task) => !task.completed && Boolean(getTaskTimer(task).startedAt)) || null;
  }

  function getWorkerPausedTask(worker) {
    return (worker.tasks || []).find((task) => {
      if (task.completed) return false;
      const timer = getTaskTimer(task);
      return !timer.startedAt && timer.accumulatedMinutes > 0;
    }) || null;
  }

  function displayWorkerStatus(worker) {
    const openCount = openTasks(worker.tasks).length;
    if (openCount) return "Open";
    return worker.trackerStatus || "Complete";
  }

  function hasVisibleRunningTimer() {
    if (workerPageLocked() && getSelectedWorker()) return true;
    return state.workers.some(getWorkerActiveTask);
  }

  function applyTimerToTask(taskId, timer) {
    const normalized = normalizeLocalTimer(timer);
    for (const worker of state.workers) {
      const task = worker.tasks.find((item) => item.id === taskId);
      if (!task) continue;
      task.timerStartedAt = normalized.startedAt;
      task.timerAccumulatedMinutes = normalized.accumulatedMinutes;
      return;
    }
  }

  function getTaskTimer(task) {
    const taskTimer = normalizeLocalTimer({
      startedAt: task.timerStartedAt,
      accumulatedMinutes: task.timerAccumulatedMinutes,
    });
    if (taskTimer.startedAt || taskTimer.accumulatedMinutes) return taskTimer;
    const worker = getSelectedWorker();
    if (state.source === "asana" || serverWritesEnabledFor(worker && worker.id)) return taskTimer;
    return normalizeLocalTimer(state.timers[getTimerKey(task.id)]);
  }

  function getTaskTimerById(taskId) {
    for (const worker of state.workers) {
      const task = worker.tasks.find((item) => item.id === taskId);
      if (task) return getTaskTimer(task);
    }

    return normalizeLocalTimer(state.timers[getTimerKey(taskId)]);
  }

  function findTaskById(taskId) {
    for (const worker of state.workers) {
      const task = (worker.tasks || []).find((item) => item.id === taskId);
      if (task) return task;
    }
    return null;
  }

  function findActiveTimerTask(exceptTaskId, allowParallelAdmin = false) {
    const worker = getSelectedWorker();
    if (!worker) return null;

    return (worker.tasks || []).find((task) => {
      if (task.id === exceptTaskId || task.completed) return false;
      const timer = getTaskTimer(task);
      // Accumulated minutes without a start time mean this task is paused.
      // Preserve that WIP for later resume, but do not treat it as the one
      // currently running manual labor timer.
      if (!timer.startedAt) return false;
      return !allowParallelAdmin || task.trackingMode !== "parallel_admin";
    });
  }

  function getSelectedWorker() {
    const selected = new URLSearchParams(window.location.search).get("selected");
    const desired = lockedWorkerIdForPage() || selected;
    if (!desired) return null;
    return state.workers.find((worker) => worker.id === desired) || null;
  }

  function getEmployeeFromUrl() {
    return new URLSearchParams(window.location.search).get("employee");
  }

  function getDateFromUrl() {
    const value = new URLSearchParams(window.location.search).get("date") || "";
    return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : "";
  }

  function employeeUrl(workerId) {
    return `${baseUrl()}?employee=${encodeURIComponent(workerId)}`;
  }

  function managerDateUrl(date) {
    // Retain the manager's selected worker when using a cycle shortcut. This
    // is intentionally different from the manager-dashboard action, which
    // explicitly clears `selected`.
    const url = new URL(window.location.href);
    url.searchParams.delete("employee");
    if (date && date !== today) {
      url.searchParams.set("date", date);
    } else {
      url.searchParams.delete("date");
    }
    return `${url.pathname}${url.search}`;
  }

  function reportingViewUrl(date = state.date) {
    const url = new URL("/beta.html", window.location.origin);
    url.searchParams.set("date", date || state.date);
    return `${url.pathname}${url.search}`;
  }

  function managerUrl() {
    return baseUrl();
  }

  function baseUrl() {
    return `${window.location.origin}${window.location.pathname}`;
  }

  async function reloadAfterTaskAction() {
    try {
      await loadAssignments({ afterAction: true });
    } finally {
      state.actionTaskId = "";
      render();
    }
  }

  async function postJsonWithPin(url, payload) {
    if (payload.taskId && state.assignmentLoadError) {
      throw new Error("Reload assignments before making changes; the displayed tasks may be out of date.");
    }
    let response = await postJson(url, payload, state.authStatus.writePinRequired ? getWritePin() : "");

    if (response.status === 401) {
      if (state.auth.active) {
        await loadAuthStatus();
        render();
        return response;
      }
      sessionStorage.removeItem("dailyAssignmentPin.v1");
      state.authStatus.writePinRequired = true;
      response = await postJson(url, payload, getWritePin());
    }

    return response;
  }

  async function postJson(url, payload, pin) {
    // Do not let a pre-action snapshot overwrite timer/completion results.
    invalidateAssignmentRead();
    const headers = {
      "Content-Type": "application/json",
    };
    if (pin) {
      headers["X-Daily-App-Pin"] = pin;
    }

    return fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
  }

  function getWritePin() {
    const stored = sessionStorage.getItem("dailyAssignmentPin.v1");
    if (stored) return stored;

    const entered = window.prompt("Enter Daily Assignment app PIN");
    const pin = String(entered || "").trim();
    if (pin) {
      sessionStorage.setItem("dailyAssignmentPin.v1", pin);
    }
    return pin;
  }

  function safeExternalUrl(value) {
    const text = String(value || "").trim();
    if (!text) return "";

    try {
      const url = new URL(text, window.location.origin);
      if (url.protocol === "http:" || url.protocol === "https:") {
        return url.href;
      }
    } catch (error) {
      return "";
    }

    return "";
  }

  async function copyText(value) {
    const text = String(value || "");
    if (!text) {
      showToast("Nothing to copy");
      return false;
    }

    if (copyTextFallback(text)) {
      showToast("Link copied");
      return true;
    }

    try {
      if (!navigator.clipboard || !navigator.clipboard.writeText) {
        throw new Error("Clipboard unavailable");
      }
      await navigator.clipboard.writeText(text);
      showToast("Link copied");
      return true;
    } catch (error) {
      showToast("Copy failed. Press and hold the link to copy.");
      return false;
    }
  }

  function copyTextFallback(value) {
    const textarea = document.createElement("textarea");
    textarea.value = value;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "0";
    textarea.style.left = "0";
    textarea.style.width = "1px";
    textarea.style.height = "1px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);

    try {
      return document.execCommand("copy");
    } catch (error) {
      return false;
    } finally {
      document.body.removeChild(textarea);
    }
  }

  function showToast(message, duration = 2200) {
    const toast = document.getElementById("toast");
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add("show");
    window.clearTimeout(showToast.timer);
    showToast.timer = window.setTimeout(() => toast.classList.remove("show"), duration);
  }

  function showToastError(message) {
    // Action failures often contain the only useful diagnostic. Keep them
    // visible long enough to read and relay, while successful confirmations
    // remain brief.
    showToast(message, 8000);
  }

  function getTodayIso() {
    const date = new Date();
    const local = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    return local.toISOString().slice(0, 10);
  }

  function formatRelativeTime(value) {
    const timestamp = new Date(value).getTime();
    if (!timestamp) return "unknown";
    const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
    if (seconds < 90) return "just now";
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours}h ago`;

    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(timestamp));
  }

  function formatLongDate(isoDate) {
    const date = new Date(`${isoDate}T00:00:00`);
    return new Intl.DateTimeFormat(undefined, {
      weekday: "long",
      month: "long",
      day: "numeric",
      year: "numeric",
    }).format(date);
  }

  function formatShortDate(isoDate) {
    const date = new Date(`${isoDate}T00:00:00`);
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
    }).format(date);
  }

  function formatEvidenceTime(value) {
    const date = new Date(value || "");
    if (Number.isNaN(date.getTime())) return "time not recorded";
    return new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
  }

  function formatEvidenceRange(startedAt, stoppedAt) {
    const start = formatEvidenceTime(startedAt);
    return stoppedAt ? `${start} – ${formatEvidenceTime(stoppedAt)}` : `${start} – running`;
  }

  function actualTimeLabel() {
    return state.date === today ? "Actual today" : "Actual logged";
  }

  function elapsedScheduledWorkMinutesForDate(isoDate) {
    const schedule = state.alertStatus || {};
    const day = new Date(`${isoDate || today}T00:00:00`);
    if (Number.isNaN(day.getTime())) return 0;

    const workEnd = dateAtClock(day, schedule.workEnd || "15:30");
    let cutoff = workEnd;
    if ((isoDate || today) === today) {
      const now = new Date();
      cutoff = new Date(Math.min(now.getTime(), workEnd.getTime()));
    } else if ((isoDate || today) > today) {
      cutoff = dateAtClock(day, schedule.workStart || "07:00");
    }

    return scheduledWorkMinutesBetween(
      dateAtClock(day, schedule.workStart || "07:00"),
      cutoff,
      schedule,
    );
  }

  function scheduledWorkMinutesBetween(startDate, endDate, schedule) {
    if (!(startDate instanceof Date) || !(endDate instanceof Date) || endDate <= startDate) return 0;

    let windows = [{ start: dateAtClock(startDate, schedule.workStart || "07:00"), end: dateAtClock(startDate, schedule.workEnd || "15:30") }];
    const pauses = Array.isArray(schedule.pauses) && schedule.pauses.length
      ? schedule.pauses
      : [{ label: "lunch", start: schedule.lunchStart || "11:00", end: schedule.lunchEnd || "11:30" }];

    for (const pause of pauses) {
      const pauseStart = dateAtClock(startDate, pause.start);
      const pauseEnd = dateAtClock(startDate, pause.end);
      const nextWindows = [];

      for (const window of windows) {
        if (pauseEnd <= window.start || pauseStart >= window.end) {
          nextWindows.push(window);
          continue;
        }
        if (pauseStart > window.start) nextWindows.push({ start: window.start, end: pauseStart });
        if (pauseEnd < window.end) nextWindows.push({ start: pauseEnd, end: window.end });
      }

      windows = nextWindows;
    }

    return windows.reduce((sum, window) => {
      const windowStart = new Date(Math.max(window.start.getTime(), startDate.getTime()));
      const windowEnd = new Date(Math.min(window.end.getTime(), endDate.getTime()));
      if (windowEnd <= windowStart) return sum;
      const minutes = (windowEnd.getTime() - windowStart.getTime()) / 60000;
      return sum + (minutes > 0 ? Math.max(1, Math.round(minutes)) : 0);
    }, 0);
  }

  function dateAtClock(day, clock) {
    const date = new Date(day);
    const minutes = clockToMinutes(clock);
    date.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
    return date;
  }

  function clockToMinutes(value) {
    const match = String(value || "").match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return 0;
    return Number(match[1]) * 60 + Number(match[2]);
  }

  function formatHours(value) {
    const numeric = Number(value || 0);
    return `${formatNumber(numeric)}h`;
  }

  function formatMinutes(value) {
    const minutes = Number(value || 0);
    if (!minutes) return "0m";
    const hours = Math.floor(minutes / 60);
    const remainder = Math.round(minutes % 60);
    if (!hours) return `${remainder}m`;
    if (!remainder) return `${hours}h`;
    return `${hours}h ${remainder}m`;
  }

  function formatSignedMinutes(value) {
    const minutes = Math.round(Number(value || 0));
    if (!minutes) return "on pace";
    return `${minutes > 0 ? "+" : "-"}${formatMinutes(Math.abs(minutes))}`;
  }

  function formatClockRange(start, end) {
    return `${formatClock(start)}-${formatClock(end)}`;
  }

  function formatClock(value) {
    const match = String(value || "").match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return String(value || "");

    const hour24 = Number(match[1]);
    const suffix = hour24 >= 12 ? "PM" : "AM";
    const hour12 = hour24 % 12 || 12;
    return `${hour12}:${match[2]} ${suffix}`;
  }

  function formatTimerState(timer) {
    const elapsed = timerElapsedMinutes(timer);
    return `${formatMinutes(elapsed)} ${timer.startedAt ? "running" : "logged"}`;
  }

  function formatElapsed(startedAt) {
    const start = new Date(startedAt).getTime();
    if (!start) return "0m";
    const seconds = Math.max(0, Math.round((Date.now() - start) / 1000));
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    if (!minutes) return `${remainder}s`;
    return `${minutes}m ${remainder.toString().padStart(2, "0")}s`;
  }

  function timerElapsedMinutes(timer) {
    const normalized = normalizeLocalTimer(timer);
    const accumulated = normalized.accumulatedMinutes;
    if (!normalized.startedAt) return accumulated;
    const startedAt = new Date(normalized.startedAt).getTime();
    if (!Number.isFinite(startedAt)) return accumulated;
    const running = scheduledWorkMinutesBetween(
      new Date(startedAt),
      new Date(),
      state.alertStatus || {},
    );
    return accumulated + running;
  }

  function taskEstimateMinutes(task) {
    const estimatedMinutes = Number(task.estimatedMinutes || 0);
    if (estimatedMinutes > 0) return estimatedMinutes;
    const estimatedHours = Number(task.estimatedHours || task.assignedHours || task.targetHours || 0);
    return estimatedHours > 0 ? Math.round(estimatedHours * 60) : 0;
  }

  function normalizeLocalTimer(timer) {
    if (!timer) return { startedAt: "", accumulatedMinutes: 0 };
    if (typeof timer === "string") return { startedAt: timer, accumulatedMinutes: 0 };
    return {
      startedAt: timer.startedAt || "",
      accumulatedMinutes: Number(timer.accumulatedMinutes || 0),
    };
  }

  function startLocalTimer(timer, now) {
    const normalized = normalizeLocalTimer(timer);
    if (!normalized.startedAt) normalized.startedAt = now.toISOString();
    return normalized;
  }

  function stopLocalTimer(timer, now) {
    const normalized = normalizeLocalTimer(timer);
    if (normalized.startedAt) {
      normalized.accumulatedMinutes = timerElapsedMinutes(normalized);
      normalized.startedAt = "";
    }
    return normalized;
  }

  function getTimerKey(taskId) {
    return `${state.date}::${lockedWorkerIdForPage() || "admin"}::${taskId}`;
  }

  function loadLocalTimers() {
    try {
      return JSON.parse(localStorage.getItem("dailyAssignmentTimers.v1") || "{}");
    } catch (error) {
      return {};
    }
  }

  function saveLocalTimers() {
    localStorage.setItem("dailyAssignmentTimers.v1", JSON.stringify(state.timers));
  }

  function formatNumber(value) {
    const numeric = Number(value || 0);
    return numeric.toLocaleString(undefined, {
      maximumFractionDigits: 2,
      minimumFractionDigits: Number.isInteger(numeric) ? 0 : 2,
    });
  }

  function formatCompactNumber(value) {
    const numeric = Number(value || 0);
    return new Intl.NumberFormat(undefined, {
      notation: "compact",
      maximumFractionDigits: numeric >= 10000 ? 1 : 0,
    }).format(numeric);
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function escapeAttr(value) {
    return escapeHtml(value);
  }
})();
