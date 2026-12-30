import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { promisify } from "node:util";
import pg from "pg";
import { taskAttachmentsFromStorage, createAttachmentUrlProvider, storeUploadedAttachment, uploadsConfigured, MAX_UPLOAD_BYTES } from "./attachment-storage.js";
import { buildTaskTimeTable, saveTaskMappingRules, taskMappingGroups, taskTimeCoverage, taskTimeObservations } from "../postgres-sync/src/task-occurrences.js";
import { HB_BUILD_LOCK_KEY, HB_BUILD_LOCK_NAMESPACE } from "../postgres-sync/src/hb-build-transaction.js";
import { listTemplates, saveTemplateVersion, templateDetail, templateEditorOptions } from "../postgres-sync/src/template-editor.js";
import { parseTrialEmails } from "../postgres-sync/src/team-tasks.js";
import { cycleOrder, fabricationReleasePlan, framesGateStatus, releasePlan, stageProjectName } from "./phase-release.js";
import { applyPeopleChange, peoplePayload } from "./people.js";
import { applyPartsChange, isPartsEditor, partDetailPayload, partsListPayload } from "./parts-desk.js";
import { HANDOFF_ISSUES, checkDeliver, checkPack, checkReceive, handoffLabel, summarizeLines } from "./handoffs.js";
import { createTaskCommentCache } from "./task-comments.js";
import { taskVin } from "./task-vin.js";
import { ASANA_CYCLE_FIELD_GID, addCycleOptions, pushCycleField } from "./asana-cycle-push.js";
import { buildCyclePreview, cyclePlannerOverview, pendingAsanaPushes, productionScheduleRows, publishCyclePlan, recordAsanaPushResults } from "./cycle-planner.js";
import { getDatabaseConfig } from "../postgres-sync/src/config.js";

const { Pool } = pg;
const attachmentDownloadUrl = createAttachmentUrlProvider();
const scryptAsync = promisify(crypto.scrypt);

const __filename = fileURLToPath(import.meta.url);
const appDir = path.dirname(__filename);
const repoRoot = path.resolve(appDir, "..", "..");
const staticDir = path.join(appDir, "public");

const HOST = process.env.HAWLEY_WORKER_HOST || (process.env.PORT ? "0.0.0.0" : "127.0.0.1");
const PORT = Number(process.env.PORT || process.env.HAWLEY_WORKER_PORT || 5273);
const APP_BUILD_LABEL = "hawley-worker-loading-v2";
const APP_BUILD_COMMIT = process.env.SOURCE_COMMIT ||
  process.env.COMMIT_SHA ||
  process.env.GIT_SHA ||
  process.env.GITHUB_SHA ||
  "";
const APP_DEPLOYMENT_ID = process.env.APP_PLATFORM_DEPLOYMENT_ID ||
  process.env.DIGITALOCEAN_DEPLOYMENT_ID ||
  "";
const DAILY_TRACKER_PROJECT_ID = process.env.HAWLEY_DAILY_TRACKER_PROJECT_GID || "1214157321063250";
const USE_DAT_SNAPSHOTS = process.env.HAWLEY_WORKER_USE_DAT_SNAPSHOTS === "true";
const INCLUDE_NO_WORK_WORKERS = process.env.HAWLEY_WORKER_INCLUDE_NO_WORK === "true";
const ASANA_EVENT_WATCH_INTERVAL_MS = Number(process.env.HAWLEY_ASANA_EVENT_INTERVAL_MS || 60000);
const ASANA_EVENT_WATCH_RESTART_MS = Number(process.env.HAWLEY_ASANA_EVENT_WATCH_RESTART_MS || 30000);
const WORKER_ACTUALS_WATCH_INTERVAL_MS = Number(process.env.HAWLEY_WORKER_ACTUALS_INTERVAL_MS || 60000);
const WORKER_ACTUALS_WATCH_RESTART_MS = Number(process.env.HAWLEY_WORKER_ACTUALS_WATCH_RESTART_MS || 30000);
const AIRTABLE_TASK_TIME_WRITEBACK_INTERVAL_MS = Number(process.env.HAWLEY_AIRTABLE_TASK_TIME_WRITEBACK_INTERVAL_MS || 60000);
const AIRTABLE_TASK_TIME_WRITEBACK_RESTART_MS = Number(process.env.HAWLEY_AIRTABLE_TASK_TIME_WRITEBACK_RESTART_MS || 30000);
const AIRTABLE_CURRENT_ASSIGNMENTS_INTERVAL_MS = Number(process.env.HAWLEY_AIRTABLE_CURRENT_ASSIGNMENTS_INTERVAL_MS || 60000);
// Bending is a focused study, not labor time.  Keep its readiness in sync
// independently of browser traffic so a worker does not need a manager to
// visit their page before the lap control appears.
const AUTOMATIC_BENDING_STUDY_WATCH_INTERVAL_MS = Number(process.env.HAWLEY_AUTOMATIC_BENDING_STUDY_INTERVAL_MS || 60000);
const AUTOMATIC_BENDING_TEMPLATE_REFRESH_INTERVAL_MS = Number(process.env.HAWLEY_AUTOMATIC_BENDING_TEMPLATE_REFRESH_INTERVAL_MS || 300000);
const NIGHTLY_REFRESH_TIME = process.env.HAWLEY_NIGHTLY_REFRESH_TIME || "01:00";
const NIGHTLY_REFRESH_TIME_ZONE = process.env.HAWLEY_NIGHTLY_REFRESH_TIME_ZONE || "America/Los_Angeles";
const NIGHTLY_REFRESH_SCRIPT = "pg:refresh-hawley-read-model"; // Fixed native pipeline; ignore legacy overrides.
const NIGHTLY_AIRTABLE_BACKFILL_SCRIPT = process.env.HAWLEY_NIGHTLY_AIRTABLE_BACKFILL_SCRIPT || "pg:backfill:airtable-worker-actuals";
const NIGHTLY_AIRTABLE_BACKFILL_WINDOW_DAYS = Number(process.env.HAWLEY_NIGHTLY_AIRTABLE_BACKFILL_WINDOW_DAYS || process.env.HAWLEY_AIRTABLE_BACKFILL_WINDOW_DAYS || 2);
const APPLY_MIGRATIONS_ON_START = booleanEnv("HAWLEY_APPLY_MIGRATIONS_ON_START", process.env.NODE_ENV === "production");
const JACOB_R_WORKER_ID = process.env.HAWLEY_JACOB_R_WORKER_ID || "asana-asana-bowlus-com";
const JACOB_R_WORKER_NAME = process.env.HAWLEY_JACOB_R_NAME || "Jacob R";
const JACOB_R_WORKER_EMAIL = process.env.HAWLEY_JACOB_R_EMAIL || "asana@bowlus.com";
const JACOB_R_WORKER_PHASE = process.env.HAWLEY_JACOB_R_PHASE || "Management";
const WORKER_WRITES_ENABLED = booleanEnv("HAWLEY_WORKER_WRITES_ENABLED", true);
const WORKER_WRITES_ALL = booleanEnv("HAWLEY_WORKER_WRITES_ALL", true) || String(process.env.HAWLEY_WORKER_WRITE_IDS || "").trim() === "*";
const WORKER_WRITE_IDS = new Set(
  envList(process.env.HAWLEY_WORKER_WRITE_IDS || (WORKER_WRITES_ALL ? "" : JACOB_R_WORKER_ID))
    .map(canonicalWorkerIdForWrites)
    .filter(Boolean)
);
const TRANSITION_REVIEWS_ENABLED = booleanEnv("HAWLEY_TRANSITION_REVIEWS_ENABLED", true);
const ADMIN_PROJECT_CREATE_ENABLED = booleanEnv("HAWLEY_ADMIN_PROJECT_CREATE_ENABLED", false);
const ADMIN_ASANA_WORKSPACE_GID = process.env.HAWLEY_ASANA_WORKSPACE_GID || process.env.ASANA_WORKSPACE || "829365006370166";
const ADMIN_ASANA_TEAM_GID = process.env.HAWLEY_ASANA_TEAM_GID || "1199106825647568";
const ADMIN_PROJECT_SHARED_CUSTOM_FIELDS = Object.freeze([
  { name: "Estimated time", gid: "1208345165206058" },
  { name: "Estimated Time (w/ Qty)", gid: "1208854525971252" },
  { name: "Quantity", gid: "1208345982510557" },
  { name: "Task Order", gid: "1208563286024683" },
  { name: "VIN", gid: "1208346878390176" },
  { name: "Cycle", gid: "1203060130064229" },
  { name: "Phase / Section", gid: "1207105939484341" },
  { name: "Model", gid: "1208702088573486" },
  { name: "Est Time Remaining (Project)", gid: "1208347136544342" },
  { name: "SOP Link", gid: "1211295831856206" },
  { name: "TasksKey", gid: "1211631396593040" },
  { name: "Assigned On", gid: "1215603865689876" }
]);
const ADMIN_PROJECT_LOCAL_CUSTOM_FIELDS = Object.freeze([
  { name: "Days in Cycle", resource_subtype: "number", precision: 0 },
  { name: "Attachment summary", resource_subtype: "text" },
  { name: "AirTableKey", resource_subtype: "text" }
]);
const ADMIN_PROJECT_PORTFOLIOS = Object.freeze({
  Fabrication: process.env.HAWLEY_ASANA_FABRICATION_PORTFOLIO_GID || "1212620750946278",
  Cycle: process.env.HAWLEY_ASANA_FABRICATION_PORTFOLIO_GID || "1212620750946278",
  VIN: process.env.HAWLEY_ASANA_VIN_PORTFOLIO_GID || "1212620750946276",
  Frames: process.env.HAWLEY_ASANA_FRAMES_PORTFOLIO_GID || "1220139579883873",
  CNC: process.env.HAWLEY_ASANA_CNC_PORTFOLIO_GID || "1220139579883877"
});
const ADMIN_PROJECT_PORTFOLIO_NAMES = Object.freeze({
  Fabrication: process.env.HAWLEY_ASANA_FABRICATION_PORTFOLIO_NAME || "Fabrication - 2026",
  Cycle: process.env.HAWLEY_ASANA_FABRICATION_PORTFOLIO_NAME || "Fabrication - 2026",
  VIN: process.env.HAWLEY_ASANA_VIN_PORTFOLIO_NAME || "VIN - 2026"
});
const ADMIN_AIRTABLE_API_BASE = "https://api.airtable.com/v0";
const ADMIN_AIRTABLE_TASKS_TABLE = process.env.HAWLEY_AIRTABLE_TASKS_TABLE || "Tasks";
const ADMIN_FABRICATION_PHASES = new Set(["FAB-A", "FAB-B", "FRAME-A", "FRAME-B", "CNC-A", "CNC-B"]);
const ADMIN_PLH_BASELINE_CYCLE = process.env.HAWLEY_ADMIN_PLH_BASELINE_CYCLE || "C5";
const ADMIN_PLH_PHASES = new Set(
  envList(process.env.HAWLEY_ADMIN_PLH_PHASES || "")
    .map(formatPhaseName)
    .filter(Boolean)
);
const ADMIN_PHASE_ACTIVE_WORKER_CAPS = new Map([
  ["Phase F", 1]
]);
const LIVE_WORKER_SOURCE = "hawley_worker_live_pilot";
// David is the sole parallel CNC operator.  Machine-run records are never
// written to worker_daily_task_actuals, because a running sheet is machine
// time rather than additional labor time for the operator.
const CNC_PARALLEL_OPERATOR_EMAILS = new Set(
  envList(process.env.HAWLEY_CNC_PARALLEL_OPERATOR_EMAILS || "cnc@bowlusroadchief.com")
    .map(normalizeEmail)
    .filter(Boolean)
);
const CNC_PARALLEL_MAX_ACTIVE_RUNS = Math.max(1, Number(process.env.HAWLEY_CNC_PARALLEL_MAX_ACTIVE_RUNS || 3));
const ADMIN_PARALLEL_MAX_ACTIVE_TIMERS = Math.max(1, Number(process.env.HAWLEY_ADMIN_PARALLEL_MAX_ACTIVE_TIMERS || 3));
const CNC_MACHINE_COUNT = Math.max(1, Number(process.env.HAWLEY_CNC_MACHINE_COUNT || 2));
const CNC_MACHINE_OVERRUN_MINUTES = Math.max(5, Number(process.env.HAWLEY_CNC_MACHINE_OVERRUN_MINUTES || 10));
const CNC_MACHINE_OVERRUN_RATIO = Math.max(1, Number(process.env.HAWLEY_CNC_MACHINE_OVERRUN_RATIO || 1.35));
const APP_AUTH_ACTIVE = booleanEnv("HAWLEY_AUTH_ACTIVE", false);
const APP_AUTH_SEED_ROSTER_ON_START = booleanEnv("HAWLEY_AUTH_SEED_ROSTER_ON_START", true);
const APP_AUTH_BOOTSTRAP_ENABLED = booleanEnv("HAWLEY_AUTH_BOOTSTRAP_ENABLED", false);
const APP_AUTH_BOOTSTRAP_EMAIL = String(process.env.HAWLEY_AUTH_BOOTSTRAP_EMAIL || "").trim().toLowerCase();
const APP_AUTH_BOOTSTRAP_PASSWORD = String(process.env.HAWLEY_AUTH_BOOTSTRAP_PASSWORD || "");
const APP_AUTH_COOKIE_NAME = process.env.HAWLEY_AUTH_COOKIE_NAME || "hawley_session";
const APP_AUTH_SESSION_TTL_HOURS = Number(process.env.HAWLEY_AUTH_SESSION_TTL_HOURS || 12);
const APP_AUTH_PERSISTENT_SESSIONS = booleanEnv("HAWLEY_AUTH_PERSISTENT_SESSIONS", true);
const APP_AUTH_PERSISTENT_SESSION_DAYS = Math.max(1, Number(process.env.HAWLEY_AUTH_PERSISTENT_SESSION_DAYS || 400));
const APP_AUTH_MANAGER_EMAILS = new Set(envList(process.env.HAWLEY_AUTH_MANAGER_EMAILS).map(normalizeEmail).filter(Boolean));
const APP_AUTH_ADMIN_EMAILS = new Set(envList(process.env.HAWLEY_AUTH_ADMIN_EMAILS).map(normalizeEmail).filter(Boolean));
// Who can change CNC parts on /parts. Everyone else signed in can only look; being an admin isn't enough.
const PARTS_EDITOR_EMAILS = new Set(envList(process.env.HAWLEY_PARTS_EDITOR_EMAILS || JACOB_R_WORKER_EMAIL).map(normalizeEmail).filter(Boolean));
const SHOP_TIME_ZONE = "America/Los_Angeles";
const SHOP_WORK_START = "07:00";
const SHOP_WORK_END = "15:30";
const SHOP_PAUSES = Object.freeze([
  { label: "break", start: "09:00", end: "09:10" },
  { label: "lunch", start: "11:00", end: "11:30" },
  { label: "break", start: "13:30", end: "13:40" }
]);
const SHOP_WORK_WINDOWS = Object.freeze([
  { start: "07:00", end: "09:00" },
  { start: "09:10", end: "11:00" },
  { start: "11:30", end: "13:30" },
  { start: "13:40", end: "15:30" }
]);
const SHOP_DAILY_AVAILABLE_MINUTES = 460;
const SHOP_DAILY_AVAILABLE_HOURS = SHOP_DAILY_AVAILABLE_MINUTES / 60;
const SHOP_SCHEDULE_CORRECTION_SOURCE = "7:00-15:30 America/Los_Angeles minus 09:00-09:10, 11:00-11:30, 13:30-13:40";
const OVER_CAPACITY_FLAG = "over_daily_capacity";
const AUTOMATIC_BENDING_STUDY_LABEL = "Bending";
const AUTOMATIC_BENDING_STUDY_RULE_KEY = "airtable_has_bending_v1";

const runtimeDatabaseConfig = getDatabaseConfig({ useSyncUrl: true });
// Interactive reads must release capacity even if the browser has given up.
// Keep write transactions on their existing pool and timeout policy.
const pool = new Pool({
  ...runtimeDatabaseConfig,
  connectionTimeoutMillis: 5000,
  statement_timeout: 15000
});
const writePool = new Pool(runtimeDatabaseConfig);
// Diagnostics: log failed or slow (>3 s) statements with the first line of SQL, so timeouts name their query.
for (const [label, target] of [["read", pool], ["write", writePool]]) {
  const query = target.query.bind(target);
  target.query = (...args) => {
    if (typeof args[args.length - 1] === "function") return query(...args);
    const started = Date.now();
    const text = String(typeof args[0] === "string" ? args[0] : args[0]?.text || "").replace(/\s+/g, " ").trim().slice(0, 240);
    return query(...args).then(result => {
      const ms = Date.now() - started;
      if (ms > 3000) console.warn("[hawley-slow-query]", JSON.stringify({ pool: label, ms, sql: text }));
      return result;
    }, error => {
      console.error("[hawley-query-error]", JSON.stringify({ pool: label, ms: Date.now() - started, error: error.message, sql: text }));
      throw error;
    });
  };
}
const migrationsDir = path.join(repoRoot, "db", "migrations");
const viewsDir = path.join(repoRoot, "db", "views");

const scheduleCorrectionState = {
  enabled: true,
  lastDate: "",
  lastStartedAt: "",
  lastFinishedAt: "",
  lastCandidateRows: 0,
  lastCandidateSessions: 0,
  lastCorrectedRows: 0,
  lastCorrectedSessions: 0,
  lastSkippedRows: 0,
  lastError: "",
  lastReason: "",
  lastSamples: []
};

// A Reporting View load makes two parallel requests. Keep each live-day timer
// reconciliation single-flight so those requests never compete to correct the
// same ledger rows. Past dates are historical evidence and must stay read-only.
const liveScheduleReconciliationState = {
  date: "",
  promise: null
};

const authRuntimeState = {
  lastLoginAt: "",
  lastLoginStep: "",
  lastLoginError: "",
  lastLoginStatus: "",
  lastSessionCheckAt: "",
  lastSessionCheckStep: "",
  lastSessionCheckError: ""
};

const asanaEventWatcherState = {
  enabled: false,
  requested: false,
  running: false,
  pid: null,
  startedAt: "",
  lastOutputAt: "",
  lastExit: null,
  lastError: "",
  intervalMs: ASANA_EVENT_WATCH_INTERVAL_MS,
  restartMs: ASANA_EVENT_WATCH_RESTART_MS,
  mode: "web-service-sidecar",
  reason: ""
};
let asanaEventWatcherProcess = null;
let asanaEventWatcherRestartTimer = null;
let asanaEventWatcherStopping = false;

// VINs - 2025 was added after the original Hawley portfolio bootstrap. Keep
// this visible in health so an initial mirror is auditable without exposing
// credentials or requiring a worker-page request.
const vin2025InitialMirrorState = {
  enabled: true,
  running: false,
  startedAt: "",
  finishedAt: "",
  projectCount: 0,
  requiredProjectCount: 20,
  lastError: "",
  reason: "pending"
};

const workerActualsWatcherState = {
  enabled: false,
  requested: false,
  running: false,
  pid: null,
  startedAt: "",
  lastOutputAt: "",
  lastExit: null,
  lastError: "",
  intervalMs: WORKER_ACTUALS_WATCH_INTERVAL_MS,
  restartMs: WORKER_ACTUALS_WATCH_RESTART_MS,
  mode: "web-service-sidecar",
  reason: ""
};
let workerActualsWatcherProcess = null;
let workerActualsWatcherRestartTimer = null;
let workerActualsWatcherStopping = false;

const airtableTaskTimeWritebackState = {
  enabled: false,
  requested: false,
  running: false,
  pid: null,
  startedAt: "",
  lastOutputAt: "",
  lastExit: null,
  lastError: "",
  intervalMs: AIRTABLE_TASK_TIME_WRITEBACK_INTERVAL_MS,
  restartMs: AIRTABLE_TASK_TIME_WRITEBACK_RESTART_MS,
  mode: "web-service-sidecar",
  reason: ""
};
let airtableTaskTimeWritebackProcess = null;
let airtableTaskTimeWritebackRestartTimer = null;
let airtableTaskTimeWritebackStopping = false;

const airtableCurrentAssignmentsState = {
  enabled: false,
  requested: false,
  running: false,
  pid: null,
  startedAt: "",
  lastOutputAt: "",
  lastExit: null,
  lastError: "",
  intervalMs: AIRTABLE_CURRENT_ASSIGNMENTS_INTERVAL_MS,
  mode: "web-service-sidecar",
  reason: ""
};
let airtableCurrentAssignmentsProcess = null;
let airtableCurrentAssignmentsTimer = null;
let airtableCurrentAssignmentsStopping = false;

const automaticBendingStudyState = {
  enabled: false,
  running: false,
  lastStartedAt: "",
  lastFinishedAt: "",
  lastInserted: 0,
  lastTemplateRefreshAt: "",
  lastTemplateRefreshChanged: 0,
  lastError: "",
  intervalMs: AUTOMATIC_BENDING_STUDY_WATCH_INTERVAL_MS,
  templateRefreshIntervalMs: AUTOMATIC_BENDING_TEMPLATE_REFRESH_INTERVAL_MS,
  reason: ""
};
let automaticBendingStudyTimer = null;
let automaticBendingStudyStopping = false;

const nightlyRefreshState = {
  enabled: false,
  requested: false,
  running: false,
  pid: null,
  scheduleTime: NIGHTLY_REFRESH_TIME,
  timeZone: NIGHTLY_REFRESH_TIME_ZONE,
  script: NIGHTLY_REFRESH_SCRIPT,
  nextRunAt: "",
  startedAt: "",
  lastOutputAt: "",
  lastExit: null,
  lastError: "",
  mode: "web-service-sidecar",
  reason: ""
};
let nightlyRefreshProcess = null;
let nightlyRefreshTimer = null;
let nightlyRefreshStopping = false;

const nightlyAirtableBackfillState = {
  enabled: false,
  requested: false,
  running: false,
  pid: null,
  script: NIGHTLY_AIRTABLE_BACKFILL_SCRIPT,
  apply: false,
  windowDays: NIGHTLY_AIRTABLE_BACKFILL_WINDOW_DAYS,
  startedAt: "",
  lastOutputAt: "",
  lastExit: null,
  lastError: "",
  mode: "web-service-sidecar",
  reason: ""
};
let nightlyAirtableBackfillProcess = null;

const CONTENT_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml"
});

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers
  });
  res.end(body);
}

function sendError(res, status, message, details = {}) {
  sendJson(res, status, {
    ok: false,
    error: message,
    ...details
  });
}

function publicErrorMessage(error) {
  const message = error.message || "";
  if (/hawley_worker_page_assignments|hawley_cycle_calendar|hawley_reporting_day_summary|worker_daily_utilization|phase_cycle_load_rev1|phase_cycle_pace_overrides|task_work_area_inference|work_force_capability_levels|airtable_worker_daily_actuals|task_templates|production_schedule|airtable_tasks|airtable_production|airtable_vins|airtable_models|airtable_cnc_sheets|cnc_parts_master|cnc_sheets|task_template_(part_links|cnc_sheet_links|materials|bom)|hb\.vins|hb\.models|project_creation_runs|jsonb_display_text|task_transition_events|time_sessions|task_time_studies|task_time_study_laps|worker_app_issue_reports|transition_category_catalog|app_users|app_sessions|app_auth_events/.test(message)) {
    return {
      status: 503,
      message: "Hawley worker read model is not migrated yet. Run npm run pg:migrate."
    };
  }

  if (error.code === "ECONNREFUSED" || /connect ECONNREFUSED/i.test(message)) {
    return {
      status: 503,
      message: "Hawley Postgres is not reachable from this machine."
    };
  }

  if (error.code === "28P01" || /\b(?:SCRAM|SASL)\b|password must be a string|password authentication failed/i.test(message)) {
    return {
      status: 503,
      message: "Hawley Postgres credentials were rejected."
    };
  }

  if (error.code === "3D000") {
    return {
      status: 503,
      message: "Hawley Postgres database was not found."
    };
  }

  if (error.code === "57014" || /statement timeout|canceling statement/i.test(message)) {
    return {
      status: 503,
      message: "Hawley is temporarily busy. Please retry in a moment."
    };
  }

  return {
    status: error.statusCode || 500,
    message: message || "Unexpected server error."
  };
}

function booleanEnv(name, defaultValue = false) {
  const value = process.env[name];
  if (value === undefined || value === "") return defaultValue;
  return ["1", "true", "yes", "y", "on"].includes(String(value).trim().toLowerCase());
}

function envList(value) {
  return String(value || "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function sendCsv(res, status, filename, rows) {
  const escape = value => `"${String(value ?? "").replace(/"/g, '""')}"`;
  const body = rows.map(row => row.map(escape).join(",")).join("\r\n");
  res.writeHead(status, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store"
  });
  res.end(`\uFEFF${body}`);
}

function cncProgramKey(value) {
  return String(value || "")
    .trim()
    .replace(/\.nc$/i, "")
    .toLowerCase()
    .replace(/[\s_-]+/g, " ");
}

function isCncParallelOperator(worker) {
  return CNC_PARALLEL_OPERATOR_EMAILS.has(normalizeEmail(worker?.email));
}

function isCncProgramTask(task) {
  // Being assigned to CNC does not make every task a machine cut. David also
  // receives normal assembly/deburr work in the CNC work block. Runtime
  // profiles are keyed to the sheet/program convention (for example
  // `14-A032_A_Endless`), so use that convention to keep manual labor tasks
  // on the normal timer path.
  const title = String(task?.title || "").trim();
  return /\bcnc\b/i.test(String(task?.phase || task?.workArea || ""))
    && /^\d{1,3}-[a-z]\d{2,5}(?:[_ -][a-z0-9]+)+(?:\.nc)?$/i.test(title);
}

function isParallelAdminTask(task) {
  // Engineering Changes is administrative execution work. It may be tracked
  // concurrently with other Engineering Changes tasks, but never with a
  // standard production task. The classification comes from the server read
  // model, so a browser cannot opt a production task into parallel time.
  return task?.trackingMode === "parallel_admin";
}

function isParallelAdminLedgerRow(row) {
  const fields = row?.fields_json || {};
  // Older Engineering Changes timer rows predate the explicit tracking-mode
  // field.  Their cycle is still authoritative, so never let one of those
  // legacy rows block another Engineering Changes timer.
  return String(fields["Tracking Mode"] || "").trim() === "parallel_admin"
    || String(fields.Cycle || row?.cycle_label || "").trim().toLowerCase() === "engineering changes";
}

function cncMachineAlertAfterMinutes(expectedMinutes) {
  const expected = Math.max(1, Number(expectedMinutes || 0));
  return Math.ceil(Math.max(expected + CNC_MACHINE_OVERRUN_MINUTES, expected * CNC_MACHINE_OVERRUN_RATIO));
}

function requestIp(req) {
  return String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "")
    .split(",")[0]
    .trim();
}

function parseCookies(req) {
  return Object.fromEntries(
    String(req.headers.cookie || "")
      .split(";")
      .map(part => part.trim())
      .filter(Boolean)
      .map(part => {
        const index = part.indexOf("=");
        if (index === -1) return [part, ""];
        return [decodeURIComponent(part.slice(0, index)), decodeURIComponent(part.slice(index + 1))];
      })
  );
}

function cookieHeader(name, value, options = {}) {
  const parts = [
    `${encodeURIComponent(name)}=${encodeURIComponent(value || "")}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax"
  ];
  if (process.env.NODE_ENV === "production") parts.push("Secure");
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Number(options.maxAge || 0))}`);
  if (options.expires) parts.push(`Expires=${options.expires.toUTCString()}`);
  return parts.join("; ");
}

function canonicalWorkerIdForWrites(value) {
  const id = String(value || "").trim();
  if (["hawley-jacob-r", "jacob-r", "jacob-rhodes", JACOB_R_WORKER_EMAIL].includes(id.toLowerCase())) {
    return JACOB_R_WORKER_ID;
  }
  return id;
}

function isJacobRWorker(worker) {
  return Boolean(
    canonicalWorkerIdForWrites(worker?.id) === JACOB_R_WORKER_ID ||
    String(worker?.email || "").trim().toLowerCase() === JACOB_R_WORKER_EMAIL.toLowerCase()
  );
}

function workerWritesAllowed(workerId) {
  const id = canonicalWorkerIdForWrites(workerId);
  if (!WORKER_WRITES_ENABLED || !id || id === "worker-unknown") return false;
  if (WORKER_WRITES_ALL) return true;
  return WORKER_WRITE_IDS.has(id);
}

function workerWriteIds() {
  return WORKER_WRITES_ALL ? ["*"] : Array.from(WORKER_WRITE_IDS);
}

function shouldStartAsanaEventWatcher() {
  if (process.env.HAWLEY_ASANA_EVENT_WATCH_IN_WEB !== undefined) {
    return booleanEnv("HAWLEY_ASANA_EVENT_WATCH_IN_WEB", false);
  }
  return process.env.NODE_ENV === "production";
}

function shouldStartWorkerActualsWatcher() {
  return false; // Retired: Hawley owns live time records.
}

function shouldStartAirtableTaskTimeWriteback() {
  return false; // Retired: Hawley owns live time records.
}

function shouldStartAirtableCurrentAssignmentsWatcher() {
  // Retired: live assignments arrive through the direct Asana event watcher.
  // Ignore legacy deployment flags so they cannot restart the Airtable bridge.
  return false;
}

function shouldStartNightlyRefreshScheduler() {
  if (process.env.HAWLEY_NIGHTLY_REFRESH_ENABLED !== undefined) {
    return booleanEnv("HAWLEY_NIGHTLY_REFRESH_ENABLED", false);
  }
  return process.env.NODE_ENV === "production";
}

function shouldRunNightlyAirtableBackfill() {
  return false; // Retired: Hawley owns live time records.
}

function shouldApplyNightlyAirtableBackfill() {
  if (process.env.HAWLEY_NIGHTLY_AIRTABLE_BACKFILL_APPLY !== undefined) {
    return booleanEnv("HAWLEY_NIGHTLY_AIRTABLE_BACKFILL_APPLY", false);
  }
  return process.env.NODE_ENV === "production";
}

function syncDatabaseConfigured() {
  return Boolean(process.env.HAWLEY_SYNC_DATABASE_URL || process.env.HAWLEY_MIGRATION_DATABASE_URL);
}

function scheduleCorrectionStatus() {
  return { ...scheduleCorrectionState, lastSamples: [...scheduleCorrectionState.lastSamples] };
}

function asanaEventWatcherStatus() {
  return { ...asanaEventWatcherState };
}

function vin2025InitialMirrorStatus() {
  return { ...vin2025InitialMirrorState };
}

function workerActualsWatcherStatus() {
  return { ...workerActualsWatcherState };
}

function airtableTaskTimeWritebackStatus() {
  return { ...airtableTaskTimeWritebackState };
}

function airtableCurrentAssignmentsStatus() {
  return { ...airtableCurrentAssignmentsState };
}

function nightlyRefreshStatus() {
  return { ...nightlyRefreshState };
}

function nightlyAirtableBackfillStatus() {
  return { ...nightlyAirtableBackfillState };
}

function watcherStatuses() {
  return {
    asanaEvents: asanaEventWatcherStatus(),
    vin2025InitialMirror: vin2025InitialMirrorStatus(),
    workerDailyActuals: workerActualsWatcherStatus(),
    airtableTaskTimeWriteback: airtableTaskTimeWritebackStatus(),
    airtableCurrentAssignments: airtableCurrentAssignmentsStatus(),
    automaticBendingStudies: automaticBendingStudyStatus(),
    nightlyRefresh: nightlyRefreshStatus(),
    nightlyAirtableBackfill: nightlyAirtableBackfillStatus()
  };
}

function logWatcherStream(streamName, chunk) {
  const lines = String(chunk)
    .split(/\r?\n/)
    .filter(Boolean);
  for (const line of lines) {
    asanaEventWatcherState.lastOutputAt = new Date().toISOString();
    if (streamName === "stderr") {
      asanaEventWatcherState.lastError = line.slice(0, 1000);
      console.error(`[hawley-asana-events] ${line}`);
    } else {
      console.log(`[hawley-asana-events] ${line}`);
    }
  }
}

function logWorkerActualsWatcherStream(streamName, chunk) {
  const lines = String(chunk)
    .split(/\r?\n/)
    .filter(Boolean);
  for (const line of lines) {
    workerActualsWatcherState.lastOutputAt = new Date().toISOString();
    if (streamName === "stderr") {
      workerActualsWatcherState.lastError = line.slice(0, 1000);
      console.error(`[hawley-worker-actuals] ${line}`);
    } else {
      console.log(`[hawley-worker-actuals] ${line}`);
    }
  }
}

function startAsanaEventWatcher() {
  asanaEventWatcherState.requested = shouldStartAsanaEventWatcher();
  asanaEventWatcherState.enabled = false;
  asanaEventWatcherState.reason = "";

  if (!asanaEventWatcherState.requested) {
    asanaEventWatcherState.reason = "disabled";
    return;
  }

  if (!process.env.ASANA_PAT) {
    asanaEventWatcherState.reason = "missing ASANA_PAT";
    console.warn("Hawley Asana event watcher disabled: missing ASANA_PAT.");
    return;
  }

  if (!syncDatabaseConfigured()) {
    asanaEventWatcherState.reason = "missing HAWLEY_SYNC_DATABASE_URL or HAWLEY_MIGRATION_DATABASE_URL";
    console.warn("Hawley Asana event watcher disabled: missing sync database URL.");
    return;
  }

  if (!Number.isFinite(ASANA_EVENT_WATCH_INTERVAL_MS) || ASANA_EVENT_WATCH_INTERVAL_MS < 15000) {
    asanaEventWatcherState.reason = "invalid HAWLEY_ASANA_EVENT_INTERVAL_MS";
    console.warn("Hawley Asana event watcher disabled: interval must be at least 15000 ms.");
    return;
  }

  asanaEventWatcherState.enabled = true;
  asanaEventWatcherState.reason = "running";
  spawnAsanaEventWatcher();
}

function spawnAsanaEventWatcher() {
  if (asanaEventWatcherStopping || asanaEventWatcherProcess) return;

  const args = [
    "./apps/postgres-sync/src/pull-asana-events.js",
    "--loop",
    "--interval-ms",
    String(ASANA_EVENT_WATCH_INTERVAL_MS)
  ];

  const child = spawn(process.execPath, args, {
    cwd: repoRoot,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });

  asanaEventWatcherProcess = child;
  asanaEventWatcherState.running = true;
  asanaEventWatcherState.pid = child.pid || null;
  asanaEventWatcherState.startedAt = new Date().toISOString();
  asanaEventWatcherState.lastExit = null;
  asanaEventWatcherState.lastError = "";
  asanaEventWatcherState.reason = "running";

  child.stdout.on("data", chunk => logWatcherStream("stdout", chunk));
  child.stderr.on("data", chunk => logWatcherStream("stderr", chunk));
  child.on("error", error => {
    asanaEventWatcherState.lastError = error.message;
    asanaEventWatcherState.reason = "spawn failed";
    console.error(`Hawley Asana event watcher failed to start: ${error.message}`);
  });
  child.on("exit", (code, signal) => {
    asanaEventWatcherProcess = null;
    asanaEventWatcherState.running = false;
    asanaEventWatcherState.pid = null;
    asanaEventWatcherState.lastExit = {
      code,
      signal,
      at: new Date().toISOString()
    };

    if (asanaEventWatcherStopping || !asanaEventWatcherState.enabled) {
      asanaEventWatcherState.reason = "stopped";
      return;
    }

    asanaEventWatcherState.reason = "restarting";
    const restartMs = Number.isFinite(ASANA_EVENT_WATCH_RESTART_MS) && ASANA_EVENT_WATCH_RESTART_MS >= 0
      ? ASANA_EVENT_WATCH_RESTART_MS
      : 30000;
    console.warn(`Hawley Asana event watcher exited; restarting in ${restartMs} ms.`);
    asanaEventWatcherRestartTimer = setTimeout(() => {
      asanaEventWatcherRestartTimer = null;
      spawnAsanaEventWatcher();
    }, restartMs);
    asanaEventWatcherRestartTimer.unref?.();
  });
}

function stopAsanaEventWatcher(signal = "SIGTERM") {
  asanaEventWatcherStopping = true;
  if (asanaEventWatcherRestartTimer) {
    clearTimeout(asanaEventWatcherRestartTimer);
    asanaEventWatcherRestartTimer = null;
  }
  if (asanaEventWatcherProcess && !asanaEventWatcherProcess.killed) {
    asanaEventWatcherProcess.kill(signal);
  }
}

function startWorkerActualsWatcher() {
  workerActualsWatcherState.requested = shouldStartWorkerActualsWatcher();
  workerActualsWatcherState.enabled = false;
  workerActualsWatcherState.reason = "";

  if (!workerActualsWatcherState.requested) {
    workerActualsWatcherState.reason = "disabled";
    return;
  }

  if (!process.env.AIRTABLE_PAT || !process.env.AIRTABLE_BASE) {
    workerActualsWatcherState.reason = "missing AIRTABLE_PAT or AIRTABLE_BASE";
    console.warn("Hawley Worker Daily Task Actuals watcher disabled: missing Airtable configuration.");
    return;
  }

  if (!syncDatabaseConfigured()) {
    workerActualsWatcherState.reason = "missing HAWLEY_SYNC_DATABASE_URL or HAWLEY_MIGRATION_DATABASE_URL";
    console.warn("Hawley Worker Daily Task Actuals watcher disabled: missing sync database URL.");
    return;
  }

  if (!Number.isFinite(WORKER_ACTUALS_WATCH_INTERVAL_MS) || WORKER_ACTUALS_WATCH_INTERVAL_MS < 15000) {
    workerActualsWatcherState.reason = "invalid HAWLEY_WORKER_ACTUALS_INTERVAL_MS";
    console.warn("Hawley Worker Daily Task Actuals watcher disabled: interval must be at least 15000 ms.");
    return;
  }

  workerActualsWatcherState.enabled = true;
  workerActualsWatcherState.reason = "running";
  spawnWorkerActualsWatcher();
}

function spawnWorkerActualsWatcher() {
  if (workerActualsWatcherStopping || workerActualsWatcherProcess) return;

  const args = [
    "./apps/postgres-sync/src/pull-worker-daily-actuals.js",
    "--loop",
    "--interval-ms",
    String(WORKER_ACTUALS_WATCH_INTERVAL_MS)
  ];

  const child = spawn(process.execPath, args, {
    cwd: repoRoot,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });

  workerActualsWatcherProcess = child;
  workerActualsWatcherState.running = true;
  workerActualsWatcherState.pid = child.pid || null;
  workerActualsWatcherState.startedAt = new Date().toISOString();
  workerActualsWatcherState.lastExit = null;
  workerActualsWatcherState.lastError = "";
  workerActualsWatcherState.reason = "running";

  child.stdout.on("data", chunk => logWorkerActualsWatcherStream("stdout", chunk));
  child.stderr.on("data", chunk => logWorkerActualsWatcherStream("stderr", chunk));
  child.on("error", error => {
    workerActualsWatcherState.lastError = error.message;
    workerActualsWatcherState.reason = "spawn failed";
    console.error(`Hawley Worker Daily Task Actuals watcher failed to start: ${error.message}`);
  });
  child.on("exit", (code, signal) => {
    workerActualsWatcherProcess = null;
    workerActualsWatcherState.running = false;
    workerActualsWatcherState.pid = null;
    workerActualsWatcherState.lastExit = {
      code,
      signal,
      at: new Date().toISOString()
    };

    if (workerActualsWatcherStopping || !workerActualsWatcherState.enabled) {
      workerActualsWatcherState.reason = "stopped";
      return;
    }

    workerActualsWatcherState.reason = "restarting";
    const restartMs = Number.isFinite(WORKER_ACTUALS_WATCH_RESTART_MS) && WORKER_ACTUALS_WATCH_RESTART_MS >= 0
      ? WORKER_ACTUALS_WATCH_RESTART_MS
      : 30000;
    console.warn(`Hawley Worker Daily Task Actuals watcher exited; restarting in ${restartMs} ms.`);
    workerActualsWatcherRestartTimer = setTimeout(() => {
      workerActualsWatcherRestartTimer = null;
      spawnWorkerActualsWatcher();
    }, restartMs);
    workerActualsWatcherRestartTimer.unref?.();
  });
}

function stopWorkerActualsWatcher(signal = "SIGTERM") {
  workerActualsWatcherStopping = true;
  if (workerActualsWatcherRestartTimer) {
    clearTimeout(workerActualsWatcherRestartTimer);
    workerActualsWatcherRestartTimer = null;
  }
  if (workerActualsWatcherProcess && !workerActualsWatcherProcess.killed) {
    workerActualsWatcherProcess.kill(signal);
  }
}

function startAirtableTaskTimeWriteback() {
  airtableTaskTimeWritebackState.requested = shouldStartAirtableTaskTimeWriteback();
  airtableTaskTimeWritebackState.enabled = false;
  airtableTaskTimeWritebackState.reason = "";

  if (!airtableTaskTimeWritebackState.requested) {
    airtableTaskTimeWritebackState.reason = "disabled";
    return;
  }
  if (!process.env.AIRTABLE_PAT || !process.env.AIRTABLE_BASE) {
    airtableTaskTimeWritebackState.reason = "missing AIRTABLE_PAT or AIRTABLE_BASE";
    console.warn("Hawley Airtable task-time writeback disabled: missing Airtable configuration.");
    return;
  }
  if (!syncDatabaseConfigured()) {
    airtableTaskTimeWritebackState.reason = "missing HAWLEY_SYNC_DATABASE_URL or HAWLEY_MIGRATION_DATABASE_URL";
    console.warn("Hawley Airtable task-time writeback disabled: missing sync database URL.");
    return;
  }
  if (!Number.isFinite(AIRTABLE_TASK_TIME_WRITEBACK_INTERVAL_MS) || AIRTABLE_TASK_TIME_WRITEBACK_INTERVAL_MS < 15000) {
    airtableTaskTimeWritebackState.reason = "invalid HAWLEY_AIRTABLE_TASK_TIME_WRITEBACK_INTERVAL_MS";
    console.warn("Hawley Airtable task-time writeback disabled: interval must be at least 15000 ms.");
    return;
  }

  airtableTaskTimeWritebackState.enabled = true;
  airtableTaskTimeWritebackState.reason = "running";
  spawnAirtableTaskTimeWriteback();
}

function spawnAirtableTaskTimeWriteback() {
  if (airtableTaskTimeWritebackStopping || airtableTaskTimeWritebackProcess) return;
  const child = spawn(process.execPath, [
    "./apps/postgres-sync/src/writeback-airtable-task-times.js",
    "--loop",
    "--interval-ms",
    String(AIRTABLE_TASK_TIME_WRITEBACK_INTERVAL_MS),
    "--apply"
  ], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HAWLEY_ALLOW_SOURCE_WRITES: "true",
      HAWLEY_DRY_RUN: "false"
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });

  airtableTaskTimeWritebackProcess = child;
  airtableTaskTimeWritebackState.running = true;
  airtableTaskTimeWritebackState.pid = child.pid || null;
  airtableTaskTimeWritebackState.startedAt = new Date().toISOString();
  airtableTaskTimeWritebackState.lastExit = null;
  airtableTaskTimeWritebackState.lastError = "";
  airtableTaskTimeWritebackState.reason = "running";
  child.stdout.on("data", chunk => logAirtableTaskTimeWritebackStream("stdout", chunk));
  child.stderr.on("data", chunk => logAirtableTaskTimeWritebackStream("stderr", chunk));
  child.on("error", error => {
    airtableTaskTimeWritebackState.lastError = error.message;
    airtableTaskTimeWritebackState.reason = "spawn failed";
    console.error(`Hawley Airtable task-time writeback failed to start: ${error.message}`);
  });
  child.on("exit", (code, signal) => {
    airtableTaskTimeWritebackProcess = null;
    airtableTaskTimeWritebackState.running = false;
    airtableTaskTimeWritebackState.pid = null;
    airtableTaskTimeWritebackState.lastExit = { code, signal, at: new Date().toISOString() };
    if (airtableTaskTimeWritebackStopping || !airtableTaskTimeWritebackState.enabled) {
      airtableTaskTimeWritebackState.reason = "stopped";
      return;
    }
    airtableTaskTimeWritebackState.reason = "restarting";
    const restartMs = Number.isFinite(AIRTABLE_TASK_TIME_WRITEBACK_RESTART_MS) && AIRTABLE_TASK_TIME_WRITEBACK_RESTART_MS >= 0
      ? AIRTABLE_TASK_TIME_WRITEBACK_RESTART_MS
      : 30000;
    console.warn(`Hawley Airtable task-time writeback exited; restarting in ${restartMs} ms.`);
    airtableTaskTimeWritebackRestartTimer = setTimeout(() => {
      airtableTaskTimeWritebackRestartTimer = null;
      spawnAirtableTaskTimeWriteback();
    }, restartMs);
    airtableTaskTimeWritebackRestartTimer.unref?.();
  });
}

function stopAirtableTaskTimeWriteback(signal = "SIGTERM") {
  airtableTaskTimeWritebackStopping = true;
  if (airtableTaskTimeWritebackRestartTimer) {
    clearTimeout(airtableTaskTimeWritebackRestartTimer);
    airtableTaskTimeWritebackRestartTimer = null;
  }
  if (airtableTaskTimeWritebackProcess && !airtableTaskTimeWritebackProcess.killed) {
    airtableTaskTimeWritebackProcess.kill(signal);
  }
}

function logAirtableCurrentAssignmentsStream(streamName, chunk) {
  const lines = String(chunk).split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    airtableCurrentAssignmentsState.lastOutputAt = new Date().toISOString();
    if (streamName === "stderr") {
      airtableCurrentAssignmentsState.lastError = line.slice(0, 1000);
      console.error(`[hawley-airtable-current-assignments] ${line}`);
    } else {
      console.log(`[hawley-airtable-current-assignments] ${line}`);
    }
  }
}

function startAirtableCurrentAssignmentsWatcher() {
  airtableCurrentAssignmentsState.requested = shouldStartAirtableCurrentAssignmentsWatcher();
  airtableCurrentAssignmentsState.enabled = false;
  airtableCurrentAssignmentsState.reason = "";
  if (!airtableCurrentAssignmentsState.requested) {
    airtableCurrentAssignmentsState.reason = "disabled";
    return;
  }
  if (!process.env.AIRTABLE_PAT || !process.env.AIRTABLE_BASE) {
    airtableCurrentAssignmentsState.reason = "missing AIRTABLE_PAT or AIRTABLE_BASE";
    console.warn("Hawley current Airtable assignment watcher disabled: missing Airtable configuration.");
    return;
  }
  if (!syncDatabaseConfigured()) {
    airtableCurrentAssignmentsState.reason = "missing HAWLEY_SYNC_DATABASE_URL or HAWLEY_MIGRATION_DATABASE_URL";
    console.warn("Hawley current Airtable assignment watcher disabled: missing sync database URL.");
    return;
  }
  if (!Number.isFinite(AIRTABLE_CURRENT_ASSIGNMENTS_INTERVAL_MS) || AIRTABLE_CURRENT_ASSIGNMENTS_INTERVAL_MS < 15000) {
    airtableCurrentAssignmentsState.reason = "invalid HAWLEY_AIRTABLE_CURRENT_ASSIGNMENTS_INTERVAL_MS";
    console.warn("Hawley current Airtable assignment watcher disabled: interval must be at least 15000 ms.");
    return;
  }

  airtableCurrentAssignmentsState.enabled = true;
  airtableCurrentAssignmentsState.reason = "running";
  refreshAirtableCurrentAssignments();
  airtableCurrentAssignmentsTimer = setInterval(
    refreshAirtableCurrentAssignments,
    AIRTABLE_CURRENT_ASSIGNMENTS_INTERVAL_MS
  );
  airtableCurrentAssignmentsTimer.unref?.();
}

function refreshAirtableCurrentAssignments() {
  if (
    airtableCurrentAssignmentsStopping ||
    !airtableCurrentAssignmentsState.enabled ||
    airtableCurrentAssignmentsProcess ||
    nightlyRefreshProcess
  ) return;

  const child = spawn(npmCommand(), ["run", "pg:refresh:current-assignments"], {
    cwd: repoRoot,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  airtableCurrentAssignmentsProcess = child;
  airtableCurrentAssignmentsState.running = true;
  airtableCurrentAssignmentsState.pid = child.pid || null;
  airtableCurrentAssignmentsState.startedAt = new Date().toISOString();
  airtableCurrentAssignmentsState.lastExit = null;
  airtableCurrentAssignmentsState.lastError = "";
  airtableCurrentAssignmentsState.reason = "running";
  child.stdout.on("data", chunk => logAirtableCurrentAssignmentsStream("stdout", chunk));
  child.stderr.on("data", chunk => logAirtableCurrentAssignmentsStream("stderr", chunk));
  child.on("error", error => {
    airtableCurrentAssignmentsState.lastError = error.message;
    airtableCurrentAssignmentsState.reason = "spawn failed";
    console.error(`Hawley current Airtable assignment refresh failed to start: ${error.message}`);
  });
  child.on("exit", (code, signal) => {
    airtableCurrentAssignmentsProcess = null;
    airtableCurrentAssignmentsState.running = false;
    airtableCurrentAssignmentsState.pid = null;
    airtableCurrentAssignmentsState.lastExit = { code, signal, at: new Date().toISOString() };
    if (airtableCurrentAssignmentsStopping || !airtableCurrentAssignmentsState.enabled) {
      airtableCurrentAssignmentsState.reason = "stopped";
      return;
    }
    airtableCurrentAssignmentsState.reason = code === 0 ? "waiting" : "failed";
  });
}

function stopAirtableCurrentAssignmentsWatcher(signal = "SIGTERM") {
  airtableCurrentAssignmentsStopping = true;
  if (airtableCurrentAssignmentsTimer) {
    clearInterval(airtableCurrentAssignmentsTimer);
    airtableCurrentAssignmentsTimer = null;
  }
  if (airtableCurrentAssignmentsProcess && !airtableCurrentAssignmentsProcess.killed) {
    airtableCurrentAssignmentsProcess.kill(signal);
  }
}

function automaticBendingStudyStatus() {
  return { ...automaticBendingStudyState };
}

function automaticBendingTemplateRefreshDue(now = Date.now()) {
  const lastRefresh = Date.parse(automaticBendingStudyState.lastTemplateRefreshAt || "");
  return !Number.isFinite(lastRefresh) || now - lastRefresh >= AUTOMATIC_BENDING_TEMPLATE_REFRESH_INTERVAL_MS;
}

async function reconcileAutomaticBendingStudies() {
  const date = todayIso();
  const [rows, configuredRows] = await Promise.all([
    sharedWorkerAssignmentRows(date),
    configuredWorkers()
  ]);
  const workers = ensureLivePilotWorkers(
    mergeConfiguredWorkers(buildWorkers(rows), configuredRows)
  );
  return ensureAutomaticBendingStudies(workers, date);
}

async function refreshAutomaticBendingStudies() {
  if (automaticBendingStudyStopping || automaticBendingStudyState.running) return;
  automaticBendingStudyState.running = true;
  automaticBendingStudyState.lastStartedAt = new Date().toISOString();
  automaticBendingStudyState.lastError = "";
  try {
    if (automaticBendingTemplateRefreshDue()) {
      const templateRefresh = await refreshBendingTemplateFlagsFromAirtable();
      automaticBendingStudyState.lastTemplateRefreshAt = new Date().toISOString();
      automaticBendingStudyState.lastTemplateRefreshChanged = Number(templateRefresh?.changed || 0);
    }
    automaticBendingStudyState.lastInserted = await reconcileAutomaticBendingStudies();
    automaticBendingStudyState.reason = "waiting";
  } catch (error) {
    automaticBendingStudyState.lastError = error.message || String(error);
    automaticBendingStudyState.reason = "failed";
    console.error(`[hawley-bending-study] automatic reconciliation failed: ${automaticBendingStudyState.lastError}`);
  } finally {
    automaticBendingStudyState.running = false;
    automaticBendingStudyState.lastFinishedAt = new Date().toISOString();
  }
}

function startAutomaticBendingStudyWatcher() {
  automaticBendingStudyState.enabled = false;
  automaticBendingStudyState.reason = "";
  if (!Number.isFinite(AUTOMATIC_BENDING_STUDY_WATCH_INTERVAL_MS) || AUTOMATIC_BENDING_STUDY_WATCH_INTERVAL_MS < 15000) {
    automaticBendingStudyState.reason = "invalid HAWLEY_AUTOMATIC_BENDING_STUDY_INTERVAL_MS";
    console.warn("Hawley automatic Bending study watcher disabled: interval must be at least 15000 ms.");
    return;
  }
  if (!Number.isFinite(AUTOMATIC_BENDING_TEMPLATE_REFRESH_INTERVAL_MS) || AUTOMATIC_BENDING_TEMPLATE_REFRESH_INTERVAL_MS < AUTOMATIC_BENDING_STUDY_WATCH_INTERVAL_MS) {
    automaticBendingStudyState.reason = "invalid HAWLEY_AUTOMATIC_BENDING_TEMPLATE_REFRESH_INTERVAL_MS";
    console.warn("Hawley automatic Bending template refresh disabled: interval must be at least the study interval.");
    return;
  }

  automaticBendingStudyState.enabled = true;
  automaticBendingStudyState.reason = "starting";
  void refreshAutomaticBendingStudies();
  automaticBendingStudyTimer = setInterval(() => {
    void refreshAutomaticBendingStudies();
  }, AUTOMATIC_BENDING_STUDY_WATCH_INTERVAL_MS);
  automaticBendingStudyTimer.unref?.();
}

function stopAutomaticBendingStudyWatcher() {
  automaticBendingStudyStopping = true;
  if (automaticBendingStudyTimer) {
    clearInterval(automaticBendingStudyTimer);
    automaticBendingStudyTimer = null;
  }
  automaticBendingStudyState.enabled = false;
  automaticBendingStudyState.reason = "stopped";
}

function parseNightlyRefreshTime(value) {
  const match = String(value || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

function localDateTimeParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map(part => [part.type, part.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second)
  };
}

function addLocalCalendarDays(parts, days) {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate()
  };
}

function timeZoneOffsetMs(timeZone, date) {
  const parts = localDateTimeParts(date, timeZone);
  const localAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return localAsUtc - Math.floor(date.getTime() / 1000) * 1000;
}

function localTimeToUtc(parts, timeZone) {
  const localAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second || 0);
  const firstOffset = timeZoneOffsetMs(timeZone, new Date(localAsUtc));
  let candidate = new Date(localAsUtc - firstOffset);
  const secondOffset = timeZoneOffsetMs(timeZone, candidate);
  if (secondOffset !== firstOffset) {
    candidate = new Date(localAsUtc - secondOffset);
  }
  return candidate;
}

function nextNightlyRefreshAt(now = new Date()) {
  const schedule = parseNightlyRefreshTime(NIGHTLY_REFRESH_TIME);
  if (!schedule) return null;

  const localNow = localDateTimeParts(now, NIGHTLY_REFRESH_TIME_ZONE);
  let localDate = {
    year: localNow.year,
    month: localNow.month,
    day: localNow.day
  };
  let next = localTimeToUtc({
    ...localDate,
    hour: schedule.hour,
    minute: schedule.minute,
    second: 0
  }, NIGHTLY_REFRESH_TIME_ZONE);

  if (next.getTime() <= now.getTime() + 1000) {
    localDate = addLocalCalendarDays(localDate, 1);
    next = localTimeToUtc({
      ...localDate,
      hour: schedule.hour,
      minute: schedule.minute,
      second: 0
    }, NIGHTLY_REFRESH_TIME_ZONE);
  }

  return next;
}

function npmCommand() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function logNightlyRefreshStream(streamName, chunk) {
  const lines = String(chunk)
    .split(/\r?\n/)
    .filter(Boolean);
  for (const line of lines) {
    nightlyRefreshState.lastOutputAt = new Date().toISOString();
    if (streamName === "stderr") {
      nightlyRefreshState.lastError = line.slice(0, 1000);
      console.error(`[hawley-nightly-refresh] ${line}`);
    } else {
      console.log(`[hawley-nightly-refresh] ${line}`);
    }
  }
}

function logNightlyAirtableBackfillStream(streamName, chunk) {
  const lines = String(chunk)
    .split(/\r?\n/)
    .filter(Boolean);
  for (const line of lines) {
    nightlyAirtableBackfillState.lastOutputAt = new Date().toISOString();
    if (streamName === "stderr") {
      nightlyAirtableBackfillState.lastError = line.slice(0, 1000);
      console.error(`[hawley-airtable-backfill] ${line}`);
    } else {
      console.log(`[hawley-airtable-backfill] ${line}`);
    }
  }
}

function scheduleNextNightlyRefresh() {
  if (nightlyRefreshStopping || !nightlyRefreshState.enabled) return;
  if (nightlyRefreshTimer) {
    clearTimeout(nightlyRefreshTimer);
    nightlyRefreshTimer = null;
  }

  const nextRunAt = nextNightlyRefreshAt();
  if (!nextRunAt) {
    nightlyRefreshState.enabled = false;
    nightlyRefreshState.reason = "invalid HAWLEY_NIGHTLY_REFRESH_TIME";
    nightlyRefreshState.nextRunAt = "";
    console.warn("Hawley nightly refresh disabled: invalid HAWLEY_NIGHTLY_REFRESH_TIME.");
    return;
  }

  nightlyRefreshState.nextRunAt = nextRunAt.toISOString();
  const delayMs = Math.max(1000, Math.min(nextRunAt.getTime() - Date.now(), 2147483647));
  nightlyRefreshTimer = setTimeout(() => {
    nightlyRefreshTimer = null;
    runNightlyRefresh();
  }, delayMs);
  nightlyRefreshTimer.unref?.();
}

function runNightlyRefresh() {
  if (nightlyRefreshStopping || !nightlyRefreshState.enabled) return;
  if (nightlyRefreshProcess) {
    nightlyRefreshState.reason = "already running";
    scheduleNextNightlyRefresh();
    return;
  }

  const child = spawn(npmCommand(), ["run", NIGHTLY_REFRESH_SCRIPT], {
    cwd: repoRoot,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });

  nightlyRefreshProcess = child;
  nightlyRefreshState.running = true;
  nightlyRefreshState.pid = child.pid || null;
  nightlyRefreshState.startedAt = new Date().toISOString();
  nightlyRefreshState.lastExit = null;
  nightlyRefreshState.lastError = "";
  nightlyRefreshState.reason = "running";

  child.stdout.on("data", chunk => logNightlyRefreshStream("stdout", chunk));
  child.stderr.on("data", chunk => logNightlyRefreshStream("stderr", chunk));
  child.on("error", error => {
    nightlyRefreshState.lastError = error.message;
    nightlyRefreshState.reason = "spawn failed";
    console.error(`Hawley nightly refresh failed to start: ${error.message}`);
  });
  child.on("exit", (code, signal) => {
    nightlyRefreshProcess = null;
    nightlyRefreshState.running = false;
    nightlyRefreshState.pid = null;
    nightlyRefreshState.lastExit = {
      code,
      signal,
      at: new Date().toISOString()
    };

    if (nightlyRefreshStopping || !nightlyRefreshState.enabled) {
      nightlyRefreshState.reason = "stopped";
      return;
    }

    nightlyRefreshState.reason = code === 0 ? "scheduled" : "failed";
    if (code === 0 && nightlyAirtableBackfillState.enabled) {
      runNightlyAirtableBackfill(() => scheduleNextNightlyRefresh());
      return;
    }
    scheduleNextNightlyRefresh();
  });
}

function nightlyRefreshNeedsAirtable() {
  return false;
}

function configureNightlyAirtableBackfill() {
  nightlyAirtableBackfillState.requested = shouldRunNightlyAirtableBackfill();
  nightlyAirtableBackfillState.enabled = false;
  nightlyAirtableBackfillState.apply = shouldApplyNightlyAirtableBackfill();
  nightlyAirtableBackfillState.windowDays = NIGHTLY_AIRTABLE_BACKFILL_WINDOW_DAYS;
  nightlyAirtableBackfillState.reason = "";

  if (!nightlyAirtableBackfillState.requested) {
    nightlyAirtableBackfillState.reason = "disabled";
    return;
  }

  if (!process.env.AIRTABLE_PAT || !process.env.AIRTABLE_BASE) {
    nightlyAirtableBackfillState.reason = "missing AIRTABLE_PAT or AIRTABLE_BASE";
    console.warn("Hawley nightly Airtable backfill disabled: missing Airtable configuration.");
    return;
  }

  if (!syncDatabaseConfigured()) {
    nightlyAirtableBackfillState.reason = "missing HAWLEY_SYNC_DATABASE_URL or HAWLEY_MIGRATION_DATABASE_URL";
    console.warn("Hawley nightly Airtable backfill disabled: missing sync database URL.");
    return;
  }

  if (!Number.isFinite(NIGHTLY_AIRTABLE_BACKFILL_WINDOW_DAYS) || NIGHTLY_AIRTABLE_BACKFILL_WINDOW_DAYS < 1) {
    nightlyAirtableBackfillState.reason = "invalid HAWLEY_NIGHTLY_AIRTABLE_BACKFILL_WINDOW_DAYS";
    console.warn("Hawley nightly Airtable backfill disabled: window days must be at least 1.");
    return;
  }

  nightlyAirtableBackfillState.enabled = true;
  nightlyAirtableBackfillState.reason = "scheduled after nightly refresh";
}

function runNightlyAirtableBackfill(onComplete = () => {}) {
  if (nightlyRefreshStopping || !nightlyAirtableBackfillState.enabled) {
    onComplete();
    return;
  }
  if (nightlyAirtableBackfillProcess) {
    nightlyAirtableBackfillState.reason = "already running";
    onComplete();
    return;
  }

  const args = [
    "run",
    NIGHTLY_AIRTABLE_BACKFILL_SCRIPT,
    "--",
    "--window-days",
    String(Math.trunc(NIGHTLY_AIRTABLE_BACKFILL_WINDOW_DAYS))
  ];
  if (nightlyAirtableBackfillState.apply) args.push("--apply");

  const backfillEnv = { ...process.env };
  if (nightlyAirtableBackfillState.apply) {
    backfillEnv.HAWLEY_ALLOW_SOURCE_WRITES = "true";
    backfillEnv.HAWLEY_DRY_RUN = "false";
  }

  const child = spawn(npmCommand(), args, {
    cwd: repoRoot,
    env: backfillEnv,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });

  nightlyAirtableBackfillProcess = child;
  nightlyAirtableBackfillState.running = true;
  nightlyAirtableBackfillState.pid = child.pid || null;
  nightlyAirtableBackfillState.startedAt = new Date().toISOString();
  nightlyAirtableBackfillState.lastExit = null;
  nightlyAirtableBackfillState.lastError = "";
  nightlyAirtableBackfillState.reason = nightlyAirtableBackfillState.apply ? "running apply" : "running dry run";

  child.stdout.on("data", chunk => logNightlyAirtableBackfillStream("stdout", chunk));
  child.stderr.on("data", chunk => logNightlyAirtableBackfillStream("stderr", chunk));
  child.on("error", error => {
    nightlyAirtableBackfillState.lastError = error.message;
    nightlyAirtableBackfillState.reason = "spawn failed";
    console.error(`Hawley nightly Airtable backfill failed to start: ${error.message}`);
  });
  child.on("exit", (code, signal) => {
    nightlyAirtableBackfillProcess = null;
    nightlyAirtableBackfillState.running = false;
    nightlyAirtableBackfillState.pid = null;
    nightlyAirtableBackfillState.lastExit = {
      code,
      signal,
      at: new Date().toISOString()
    };
    nightlyAirtableBackfillState.reason = code === 0 ? "scheduled after nightly refresh" : "failed";
    onComplete();
  });
}

function startNightlyRefreshScheduler() {
  nightlyRefreshState.requested = shouldStartNightlyRefreshScheduler();
  nightlyRefreshState.enabled = false;
  nightlyRefreshState.reason = "";
  configureNightlyAirtableBackfill();

  if (!nightlyRefreshState.requested) {
    nightlyRefreshState.reason = "disabled";
    if (nightlyAirtableBackfillState.enabled) {
      nightlyAirtableBackfillState.reason = "waiting for nightly refresh scheduler";
    }
    return;
  }

  if (!process.env.ASANA_PAT) {
    nightlyRefreshState.reason = "missing ASANA_PAT";
    console.warn("Hawley nightly refresh disabled: missing ASANA_PAT.");
    return;
  }

  if (nightlyRefreshNeedsAirtable() && (!process.env.AIRTABLE_PAT || !process.env.AIRTABLE_BASE)) {
    nightlyRefreshState.reason = "missing AIRTABLE_PAT or AIRTABLE_BASE";
    console.warn("Hawley nightly refresh disabled: missing Airtable configuration.");
    return;
  }

  if (!syncDatabaseConfigured()) {
    nightlyRefreshState.reason = "missing HAWLEY_SYNC_DATABASE_URL or HAWLEY_MIGRATION_DATABASE_URL";
    console.warn("Hawley nightly refresh disabled: missing sync database URL.");
    return;
  }

  try {
    if (!nextNightlyRefreshAt()) {
      nightlyRefreshState.reason = "invalid HAWLEY_NIGHTLY_REFRESH_TIME";
      console.warn("Hawley nightly refresh disabled: invalid HAWLEY_NIGHTLY_REFRESH_TIME.");
      return;
    }
  } catch (error) {
    nightlyRefreshState.reason = "invalid HAWLEY_NIGHTLY_REFRESH_TIME_ZONE";
    nightlyRefreshState.lastError = error.message;
    console.warn(`Hawley nightly refresh disabled: ${error.message}`);
    return;
  }

  nightlyRefreshState.enabled = true;
  nightlyRefreshState.reason = "scheduled";
  scheduleNextNightlyRefresh();
}

function stopNightlyRefreshScheduler(signal = "SIGTERM") {
  nightlyRefreshStopping = true;
  if (nightlyRefreshTimer) {
    clearTimeout(nightlyRefreshTimer);
    nightlyRefreshTimer = null;
  }
  if (nightlyRefreshProcess && !nightlyRefreshProcess.killed) {
    nightlyRefreshProcess.kill(signal);
  }
  if (nightlyAirtableBackfillProcess && !nightlyAirtableBackfillProcess.killed) {
    nightlyAirtableBackfillProcess.kill(signal);
  }
}

async function applyRuntimeReadGrants() {
  if (!process.env.HAWLEY_SYNC_DATABASE_URL && !process.env.HAWLEY_MIGRATION_DATABASE_URL) return;

  const client = new pg.Client(getDatabaseConfig({ useSyncUrl: true }));
  await client.connect();
  try {
    const grantStatements = [
      "grant usage on schema raw, core, calc, reporting, sync, hb, ops to bowlus_app",
      "grant select on all tables in schema raw, sync, hb, ops, calc, reporting to bowlus_app",
      "grant select on all tables in schema hb, ops, calc, reporting to bowlus_readonly",
      "alter default privileges in schema raw, sync, hb, ops, calc, reporting grant select on tables to bowlus_app",
      "alter default privileges in schema hb, ops, calc, reporting grant select on tables to bowlus_readonly"
    ];

    for (const statement of grantStatements) {
      await client.query(statement);
    }
    console.log("Hawley runtime read grants verified.");
  } finally {
    await client.end();
  }
}

async function ensureMigrationTable(client) {
  await client.query(`
    create table if not exists sync.schema_migrations (
      filename text primary key,
      applied_at timestamptz not null default now()
    )
  `);
}

async function applyStartupMigrations() {
  if (!APPLY_MIGRATIONS_ON_START) return;
  if (!syncDatabaseConfigured()) {
    console.warn("Hawley startup migrations skipped: missing sync database URL.");
    return;
  }

  const client = new pg.Client(getDatabaseConfig({ useSyncUrl: true }));
  await client.connect();
  await client.query("begin");
  try {
    await client.query("create schema if not exists sync");
    await ensureMigrationTable(client);

    const migrationFiles = (await fs.readdir(migrationsDir))
      .filter(file => file.endsWith(".sql"))
      .sort();

    for (const file of migrationFiles) {
      const alreadyApplied = await client.query(
        "select 1 from sync.schema_migrations where filename = $1",
        [file]
      );
      if (alreadyApplied.rowCount) continue;

      const sql = await fs.readFile(path.join(migrationsDir, file), "utf8");
      console.log(`Applying Hawley migration ${file}`);
      await client.query(sql);
      await client.query(
        "insert into sync.schema_migrations (filename) values ($1)",
        [file]
      );
    }

    const viewFiles = (await fs.readdir(viewsDir))
      .filter(file => file.endsWith(".sql"))
      .sort();

    for (const file of viewFiles) {
      const sql = await fs.readFile(path.join(viewsDir, file), "utf8");
      console.log(`Applying Hawley view ${file}`);
      await client.query(sql);
    }

    await client.query("commit");
    console.log("Hawley startup migrations verified.");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    await client.end();
  }
}

async function applyAuthSchemaMigrationIfNeeded() {
  if (!APP_AUTH_ACTIVE && !APP_AUTH_SEED_ROSTER_ON_START && !APP_AUTH_BOOTSTRAP_ENABLED) return;
  if (!syncDatabaseConfigured()) {
    console.warn("Hawley auth schema migration skipped: missing sync database URL.");
    return;
  }

  const client = new pg.Client(getDatabaseConfig({ useSyncUrl: true }));
  await client.connect();
  try {
    const exists = await client.query("select to_regclass('core.app_users') as table_name");
    if (exists.rows[0]?.table_name) return;

    await client.query("begin");
    await client.query("create schema if not exists sync");
    await ensureMigrationTable(client);
    const migrationFile = "014_app_user_auth.sql";
    const sql = await fs.readFile(path.join(migrationsDir, migrationFile), "utf8");
    console.log(`Applying Hawley auth migration ${migrationFile}`);
    await client.query(sql);
    await client.query(
      `
        insert into sync.schema_migrations (filename)
        values ($1)
        on conflict (filename) do update set applied_at = now()
      `,
      [migrationFile]
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

function todayIso() {
  const parts = timeZoneParts(new Date(), SHOP_TIME_ZONE);
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function logAirtableTaskTimeWritebackStream(streamName, chunk) {
  const lines = String(chunk)
    .split(/\r?\n/)
    .filter(Boolean);
  for (const line of lines) {
    airtableTaskTimeWritebackState.lastOutputAt = new Date().toISOString();
    if (streamName === "stderr") {
      airtableTaskTimeWritebackState.lastError = line.slice(0, 1000);
      console.error(`[hawley-airtable-task-times] ${line}`);
    } else {
      console.log(`[hawley-airtable-task-times] ${line}`);
    }
  }
}

function isIsoDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ""));
}

function clockToMinutes(value) {
  const match = String(value || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return 0;
  return Number(match[1]) * 60 + Number(match[2]);
}

function timeZoneParts(date, timeZone = SHOP_TIME_ZONE) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  });
  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  return parts;
}

function isoDateInTimeZone(date, timeZone = SHOP_TIME_ZONE) {
  const parsed = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(parsed.getTime())) return todayIso();
  const parts = timeZoneParts(parsed, timeZone);
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function timeZoneOffsetMinutes(date, timeZone = SHOP_TIME_ZONE) {
  const parts = timeZoneParts(date, timeZone);
  const localAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second || 0);
  return (localAsUtc - date.getTime()) / 60000;
}

function dateAtZonedClock(isoDate, clock, timeZone = SHOP_TIME_ZONE) {
  const dateMatch = String(isoDate || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!dateMatch) return null;
  const minutes = clockToMinutes(clock);
  const localAsUtc = Date.UTC(
    Number(dateMatch[1]),
    Number(dateMatch[2]) - 1,
    Number(dateMatch[3]),
    Math.floor(minutes / 60),
    minutes % 60,
    0,
    0
  );
  let utcMs = localAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const offsetMinutes = timeZoneOffsetMinutes(new Date(utcMs), timeZone);
    const nextUtcMs = localAsUtc - offsetMinutes * 60000;
    if (Math.abs(nextUtcMs - utcMs) < 1000) break;
    utcMs = nextUtcMs;
  }
  return new Date(utcMs);
}

function scheduledWorkWindowsForDate(workDate) {
  if (!isIsoDate(workDate)) return [];
  return SHOP_WORK_WINDOWS
    .map(window => ({
      start: dateAtZonedClock(workDate, window.start),
      end: dateAtZonedClock(workDate, window.end)
    }))
    .filter(window => window.start && window.end && window.end > window.start);
}

// Evidence gaps are a manager-facing cue, not labor.  Keep short gaps out of
// the ledger so a normal transition between timer sessions is not presented as
// a missing-time incident.
const EVIDENCE_MIN_UNLOGGED_GAP_MINUTES = 15;

function unloggedScheduledEvidenceGaps(workDate, timerBlocks) {
  const currentWorkDate = todayIso();
  // Do not present an in-progress or future day as missing time.  This review
  // is deliberately a completed-day evidence aid.
  if (workDate >= currentWorkDate) return [];
  const now = new Date();
  const intervals = (Array.isArray(timerBlocks) ? timerBlocks : [])
    .map(block => {
      const start = new Date(block.startedAt);
      const end = block.stoppedAt ? new Date(block.stoppedAt) : now;
      return Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start ? null : { start, end };
    })
    .filter(Boolean);

  const gaps = [];
  for (const window of scheduledWorkWindowsForDate(workDate)) {
    const windowEnd = window.end;
    const overlapping = intervals
      .map(interval => ({
        start: new Date(Math.max(interval.start.getTime(), window.start.getTime())),
        end: new Date(Math.min(interval.end.getTime(), windowEnd.getTime()))
      }))
      .filter(interval => interval.end > interval.start)
      .sort((left, right) => left.start - right.start);
    let cursor = window.start;
    for (const interval of overlapping) {
      if ((interval.start.getTime() - cursor.getTime()) / 60000 >= EVIDENCE_MIN_UNLOGGED_GAP_MINUTES) {
        gaps.push({ start: cursor, end: interval.start });
      }
      if (interval.end > cursor) cursor = interval.end;
    }
    if ((windowEnd.getTime() - cursor.getTime()) / 60000 >= EVIDENCE_MIN_UNLOGGED_GAP_MINUTES) {
      gaps.push({ start: cursor, end: windowEnd });
    }
  }
  return gaps;
}

function scheduledWorkMinutesBetween(startValue, endValue, workDate = "") {
  const startedAt = startValue instanceof Date ? startValue : new Date(startValue);
  const stoppedAt = endValue instanceof Date ? endValue : new Date(endValue);
  if (Number.isNaN(startedAt.getTime()) || Number.isNaN(stoppedAt.getTime()) || stoppedAt <= startedAt) return 0;
  const date = isIsoDate(workDate) ? workDate : isoDateInTimeZone(startedAt);
  let minutes = 0;
  for (const window of scheduledWorkWindowsForDate(date)) {
    const overlapStart = Math.max(startedAt.getTime(), window.start.getTime());
    const overlapEnd = Math.min(stoppedAt.getTime(), window.end.getTime());
    if (overlapEnd > overlapStart) minutes += (overlapEnd - overlapStart) / 60000;
  }
  return minutes > 0 ? Math.max(1, Math.round(minutes)) : 0;
}

function isWithinScheduledWorkWindow(value, workDate = "") {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  const dateKey = isIsoDate(workDate) ? workDate : isoDateInTimeZone(date);
  return scheduledWorkWindowsForDate(dateKey).some(window => date >= window.start && date < window.end);
}

function effectiveScheduledStopDate(value, workDate = "") {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const dateKey = isIsoDate(workDate) ? workDate : isoDateInTimeZone(date);
  const windows = scheduledWorkWindowsForDate(dateKey);
  let latestBoundary = null;
  for (const window of windows) {
    if (date >= window.start && date < window.end) return date;
    if (date >= window.end) latestBoundary = window.end;
    if (date < window.start) break;
  }
  return latestBoundary || null;
}

function scheduledWindowEndForStart(value, workDate = "") {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const dateKey = isIsoDate(workDate) ? workDate : isoDateInTimeZone(date);
  return scheduledWorkWindowsForDate(dateKey).find(window => date < window.end)?.end || null;
}

function scheduledAutoStopReason(stopAt, workDate = "") {
  const date = stopAt instanceof Date ? stopAt : new Date(stopAt);
  if (Number.isNaN(date.getTime())) return "scheduled_pause";
  const dateKey = isIsoDate(workDate) ? workDate : isoDateInTimeZone(date);
  const windows = scheduledWorkWindowsForDate(dateKey);
  const matchingWindow = windows.find(window => Math.abs(window.end.getTime() - date.getTime()) < 1000);
  if (!matchingWindow) return "scheduled_pause";
  const lastWindow = windows[windows.length - 1];
  return lastWindow && Math.abs(lastWindow.end.getTime() - date.getTime()) < 1000 ? "end_of_day" : "scheduled_pause";
}

function booleanQuery(value) {
  return ["1", "true", "yes", "y"].includes(String(value || "").trim().toLowerCase());
}

function dateFromIso(value) {
  if (!isIsoDate(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function isoDateFromDate(date) {
  return date.toISOString().slice(0, 10);
}

function addUtcDays(date, days) {
  const next = new Date(date.getTime());
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function cycleNumberFromName(value) {
  const match = String(value || "").match(/\d+/);
  return match ? Number(match[0]) : null;
}

function cycleYearFromValues(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === "") continue;
    if (value instanceof Date && !Number.isNaN(value.getTime())) return value.getUTCFullYear();

    const numeric = typeof value === "number" ? value : Number.NaN;
    if (Number.isInteger(numeric) && numeric >= 1900 && numeric <= 2999) return numeric;

    const text = String(value).trim();
    if (/^(?:19|20)\d{2}$/.test(text)) return Number(text);
    const isoYear = text.match(/^((?:19|20)\d{2})-\d{1,2}-\d{1,2}/)?.[1];
    if (isoYear) return Number(isoYear);

    const qualifiedYear = text.match(/\.((?:19|20)\d{2}|\d{2})(?:\b|$)/)?.[1];
    if (qualifiedYear) {
      const parsed = Number(qualifiedYear);
      return qualifiedYear.length === 2 ? 2000 + parsed : parsed;
    }
  }
  return null;
}

function cycleIdentity(values = {}) {
  const cycleRecordId = String(values.cycleRecordId || values.cycle_record_id || "").trim() || null;
  const rawCycleNumber = values.cycleNumber ?? values.cycle_number;
  const parsedCycleNumber = rawCycleNumber === null || rawCycleNumber === undefined || rawCycleNumber === ""
    ? cycleNumberFromName(values.cycleLabel || values.cycle_label)
    : Number(rawCycleNumber);
  const cycleNumber = Number.isInteger(parsedCycleNumber) ? parsedCycleNumber : null;
  const cycleLabel = String(values.cycleLabel || values.cycle_label || (cycleNumber ? `C${cycleNumber}` : "")).trim();
  const explicitCycleYear = values.cycleYear ?? values.cycle_year;
  const cycleYear = cycleYearFromValues(
    explicitCycleYear,
    values.cycleStartDate,
    values.cycle_start_date,
    values.cycleEndDate,
    values.cycle_end_date,
    cycleLabel
  );
  const cycleKey = cycleNumber && cycleYear
    ? `C${cycleNumber}.${String(cycleYear).slice(-2)}`
    : cycleRecordId || cycleLabel || (cycleNumber ? `C${cycleNumber}` : "");

  return { cycleRecordId, cycleYear, cycleNumber, cycleLabel, cycleKey };
}

function withCycleIdentityColumns(row = {}) {
  const identity = cycleIdentity(row);
  return {
    ...row,
    cycle_record_id: identity.cycleRecordId,
    cycle_year: identity.cycleYear,
    cycle_key: identity.cycleKey,
    cycle_number: identity.cycleNumber,
    cycle_label: identity.cycleLabel
  };
}

function normalizedIsoDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return "";
  return isoDateFromDate(date);
}

function holidayDatesFromField(value, fallbackYear) {
  const holidays = new Set();
  const year = Number(String(fallbackYear || "").slice(0, 4)) || new Date().getFullYear();

  const addFromText = (text) => {
    const source = String(text || "");
    for (const match of source.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g)) {
      const iso = normalizedIsoDate(Number(match[1]), Number(match[2]), Number(match[3]));
      if (iso) holidays.add(iso);
    }
    for (const match of source.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)) {
      const parsedYear = match[3]
        ? Number(match[3].length === 2 ? `20${match[3]}` : match[3])
        : year;
      const iso = normalizedIsoDate(parsedYear, Number(match[1]), Number(match[2]));
      if (iso) holidays.add(iso);
    }
  };

  const visit = (item) => {
    if (Array.isArray(item)) {
      item.forEach(visit);
    } else if (item && typeof item === "object") {
      Object.values(item).forEach(visit);
    } else {
      addFromText(item);
    }
  };

  visit(value);
  return holidays;
}

function cycleWorkdays(startDate, endDate, holidays, daysInCycle) {
  const start = dateFromIso(startDate);
  if (!start) return [];

  const end = dateFromIso(endDate);
  const limit = Number(daysInCycle || 0);
  const dates = [];
  let cursor = start;
  let guard = 0;

  while (guard < 400 && (end ? cursor <= end : !limit || dates.length < limit)) {
    const iso = isoDateFromDate(cursor);
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6 && !holidays.has(iso)) {
      dates.push(iso);
    }
    cursor = addUtcDays(cursor, 1);
    guard += 1;
  }

  return limit ? dates.slice(0, limit) : dates;
}

function slugifyWorker({ workerEmail, workerName }) {
  const email = String(workerEmail || "").trim().toLowerCase();
  const emailForSlug = email.replace(/^asana\+/, "");
  if (emailForSlug) return `asana-${emailForSlug.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`;
  return `worker-${String(workerName || "unknown").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`;
}

function round(value, places = 2) {
  const num = Number(value || 0);
  const factor = 10 ** places;
  return Math.round(num * factor) / factor;
}

function minutesFromHours(hours) {
  return Math.round(Number(hours || 0) * 60);
}

function taskId(row) {
  return row.asana_task_gid || row.airtable_record_id || String(row.task_instance_id);
}

function publicLink(value) {
  const text = String(value || "").trim();
  if (!/^https?:\/\//i.test(text)) return "";
  return text;
}

function cleanDisplayList(value) {
  const seen = new Set();
  return String(value || "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean)
    .filter(item => {
      const key = item.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join(", ");
}

function taskReferenceItems(value) {
  const values = Array.isArray(value)
    ? value
    : String(value || "").split(",");
  const seen = new Set();
  return values
    .map(item => String(item || "").trim())
    .filter(Boolean)
    .filter(item => {
      const key = item.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function slugify(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function formatCycleName(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (/^c\d+$/i.test(text)) return `C${text.replace(/^c/i, "")}`;
  if (/^\d+$/.test(text)) return `C${text}`;
  return text;
}

function cycleSummaryKey(value) {
  const cycleNumber = cycleNumberFromName(value);
  return cycleNumber ? `cycle-${cycleNumber}` : slugify(formatCycleName(value) || "current");
}

function formatPhaseName(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (/^phase\s+[a-z]$/i.test(text)) return `Phase ${text.slice(-1).toUpperCase()}`;
  if (/^[a-z]$/i.test(text)) return `Phase ${text.toUpperCase()}`;
  return text;
}

function adminPhaseFamilyName(value) {
  const phase = formatPhaseName(value);
  const clean = phase.replace(/^Phase\s+/i, "").trim();
  if (/^A[12]$/i.test(clean)) return "Phase A";
  if (/^FAB[-\s]?[AB]?$/i.test(clean)) return "FAB";
  if (/^CNC[-\s]?[AB]?$/i.test(clean)) return "CNC";
  if (/^Frame[-\s]?[AB]?$/i.test(clean) || /^Frames?$/i.test(clean)) return "Frames";
  return phase || "Unassigned";
}

function formatPhaseList(value) {
  return cleanDisplayList(value)
    .split(",")
    .map(item => formatPhaseName(item))
    .filter(Boolean)
    .join(", ");
}

function taskFromRow(row) {
  const estimatedHours = Number(row.estimated_hours || 0);
  const phase = formatPhaseName(row.phase_name || row.inferred_work_area_name);
  const workArea = formatPhaseName(row.inferred_work_area_name || row.phase_name || row.section_column || "Unspecified");
  const isEngineeringChange = String(row.asana_portfolio_name || "").trim().toLowerCase() === "engineering changes"
    || String(row.asana_project_name || "").trim().toLowerCase() === "engineering changes"
    || String(row.task_type || "").trim().toLowerCase() === "engineering change";
  return {
    id: taskId(row),
    taskInstanceId: row.task_instance_id,
    airtableRecordId: row.airtable_record_id,
    asanaTaskGid: row.asana_task_gid,
    title: row.task_name || "(Untitled task)",
    projectName: row.asana_project_name || "",
    trackingMode: isEngineeringChange ? "parallel_admin" : "standard",
    // Team tasks: helpers log their own time; only the assignee completes the task.
    assignmentRole: row.assignment_role === "helper" ? "helper" : "assignee",
    completed: Boolean(row.completed),
    status: row.completed ? "Done" : "Open",
    phase,
    workArea,
    workAreaKey: row.inferred_work_area_key || "",
    cycle: formatCycleName(row.cycle_name),
    vin: taskVin(row),
    quantity: Number(row.quantity) || null,
    isFabrication: /^fabrication\b/i.test(String(row.asana_portfolio_name || "").trim()),
    assignedHours: round(estimatedHours),
    targetHours: round(estimatedHours),
    estimatedHours: round(estimatedHours),
    estimatedMinutes: minutesFromHours(estimatedHours),
    averageTimeMinutes: row.avg_time_seconds === null || row.avg_time_seconds === undefined
      ? null
      : Math.round(Number(row.avg_time_seconds) / 60),
    averageTimeInputCount: row.avg_time_input_count === null || row.avg_time_input_count === undefined
      ? null
      : Number(row.avg_time_input_count),
    averageTimeQuality: row.avg_time_quality || "No Data",
    requiredSkillLevel: row.resolved_required_skill_level === null || row.resolved_required_skill_level === undefined
      ? null
      : Number(row.resolved_required_skill_level),
    hasBending: Boolean(row.has_bending),
    // A helper's own minutes come from their timer ledger; the task's Asana total belongs to the crew.
    actualTimeMinutes: row.assignment_role === "helper" ? 0 : Number(row.actual_time_minutes || 0),
    actualTimeOnDateMinutes: 0,
    sourceUrl: publicLink(row.asana_permalink_url),
    trackerUrl: "",
    sopUrl: publicLink(row.sop_link || row.document_link),
    partNumbers: taskReferenceItems(row.part_numbers),
    partNames: taskReferenceItems(row.part_names),
    cncSheetNames: taskReferenceItems(row.cnc_sheet_names),
    materialNames: taskReferenceItems(row.material_names),
    sourceSyncedAt: row.source_synced_at,
    asanaModifiedAt: row.asana_modified_at || row.source_synced_at || "",
    inferenceSource: row.inference_source || "",
    carriedOver: Boolean(row.is_carryover)
  };
}

function emptyWorkerFromRow(row) {
  const id = slugifyWorker({
    workerEmail: row.worker_email,
    workerName: row.worker_name
  });

  return {
    id,
    name: row.worker_name || row.worker_email || "Unassigned",
    email: row.worker_email || "",
    phase: formatPhaseList(row.home_section_column || row.work_area_name),
    cycle: "",
    workBlock: "",
    trackerStatus: "No Work",
    trackerUrl: "",
    targetHours: Number(row.hours_per_day || SHOP_DAILY_AVAILABLE_HOURS),
    tasks: [],
    assignedHours: 0,
    completedHours: 0,
    remainingHours: 0,
    actualTimeMinutes: 0,
    actualTimeLoggedMinutes: 0,
    actualTimeCompletedMinutes: 0,
    actualTimeWipMinutes: 0,
    actualTimeTotalMinutes: 0,
    completedTaskCount: 0,
    taskCount: 0,
    lastSyncedAt: null,
    status: "No Work"
  };
}

function buildWorkers(rows) {
  const byWorker = new Map();

  for (const row of rows) {
    const id = slugifyWorker({
      workerEmail: row.worker_email,
      workerName: row.worker_name
    });
    if (!byWorker.has(id)) {
      byWorker.set(id, {
        id,
        name: row.worker_name || row.worker_email || "Unassigned",
        email: row.worker_email || "",
        phase: formatPhaseName(row.inferred_work_area_name || row.phase_name),
        cycle: formatCycleName(row.cycle_name),
        workBlock: formatPhaseName(row.inferred_work_area_name || row.phase_name),
        trackerStatus: "No Work",
        trackerUrl: "",
        targetHours: SHOP_DAILY_AVAILABLE_HOURS,
        tasks: [],
        assignedHours: 0,
        completedHours: 0,
        remainingHours: 0,
        actualTimeMinutes: 0,
        actualTimeLoggedMinutes: 0,
        actualTimeCompletedMinutes: 0,
        actualTimeWipMinutes: 0,
        actualTimeTotalMinutes: 0,
        completedTaskCount: 0,
        taskCount: 0,
        lastSyncedAt: row.source_synced_at || null
      });
    }

    const worker = byWorker.get(id);
    const task = taskFromRow(row);
    worker.tasks.push(task);
    worker.assignedHours += task.estimatedHours;
    worker.actualTimeMinutes += task.actualTimeMinutes;
    worker.taskCount += 1;
    if (task.completed) {
      worker.completedTaskCount += 1;
      worker.completedHours += task.estimatedHours;
    } else {
      worker.remainingHours += task.estimatedHours;
    }
    if (row.source_synced_at && (!worker.lastSyncedAt || new Date(row.source_synced_at) > new Date(worker.lastSyncedAt))) {
      worker.lastSyncedAt = row.source_synced_at;
    }
  }

  return Array.from(byWorker.values())
    .map(worker => ({
      ...worker,
      assignedHours: round(worker.assignedHours),
      completedHours: round(worker.completedHours),
      remainingHours: round(worker.remainingHours),
      status: worker.taskCount === 0 ? "No Work" : worker.remainingHours > 0 ? "Open" : "Complete",
      trackerStatus: worker.taskCount === 0 ? "No Work" : worker.remainingHours > 0 ? "Assigned" : "Complete",
      actualTimeLoggedMinutes: 0,
      actualTimeCompletedMinutes: 0,
      actualTimeWipMinutes: 0,
      actualTimeTotalMinutes: 0,
      actualTimeLoggedHours: 0,
      tasks: worker.tasks.sort((a, b) => Number(a.completed) - Number(b.completed) || a.workArea.localeCompare(b.workArea) || a.title.localeCompare(b.title))
    }))
    .sort((a, b) => {
      const openDelta = Number(b.remainingHours > 0) - Number(a.remainingHours > 0);
      if (openDelta) return openDelta;
      return a.name.localeCompare(b.name);
    });
}

function mergeConfiguredWorkers(workers, configuredRows) {
  const assignedById = new Map(workers.map(worker => [worker.id, { ...worker }]));
  const byId = new Map();

  for (const row of configuredRows) {
    const configured = emptyWorkerFromRow(row);
    if (!configured.id || configured.id === "worker-unknown") continue;

    const assigned = assignedById.get(configured.id);
    const worker = assigned ? { ...assigned } : configured;

    worker.name = worker.name || configured.name;
    worker.email = worker.email || configured.email;
    worker.phase = worker.phase || configured.phase;
    worker.targetHours = configured.targetHours || worker.targetHours;
    byId.set(configured.id, worker);
  }

  return Array.from(byId.values()).sort((a, b) => {
    const openDelta = Number(b.remainingHours > 0) - Number(a.remainingHours > 0);
    if (openDelta) return openDelta;
    const workDelta = Number(b.taskCount > 0) - Number(a.taskCount > 0);
    if (workDelta) return workDelta;
    return a.name.localeCompare(b.name);
  });
}

function workerHasVisibleWork(worker) {
  return Boolean(
    isJacobRWorker(worker) ||
    Number(worker.assignedHours || 0) > 0 ||
    Number(worker.remainingHours || 0) > 0 ||
    Number(worker.completedHours || 0) > 0 ||
    Number(worker.taskCount || 0) > 0 ||
    (worker.tasks || []).length > 0 ||
    Number(worker.actualTimeLoggedMinutes || 0) > 0 ||
    (worker.dailyEfficiency && Number(worker.dailyEfficiency.loggedMinutes || 0) > 0)
  );
}

function visibleWorkersForRequest(workers, employee, includeNoWork) {
  return (workers || []).filter(worker => {
    if (employee) return worker.id === employee;
    if (includeNoWork) return true;
    return workerHasVisibleWork(worker);
  });
}

function buildLineOverview(workers, date, latestRuns) {
  const assignedHours = workers.reduce((sum, worker) => sum + Number(worker.assignedHours || 0), 0);
  const completedHours = workers.reduce((sum, worker) => sum + Number(worker.completedHours || 0), 0);
  const remainingHours = workers.reduce((sum, worker) => sum + Number(worker.remainingHours || 0), 0);
  const taskCount = workers.reduce((sum, worker) => sum + Number(worker.taskCount || 0), 0);
  const completedTaskCount = workers.reduce((sum, worker) => sum + Number(worker.completedTaskCount || 0), 0);

  return {
    date,
    cycle: workers.find(worker => worker.cycle)?.cycle || "Current",
    assignedHours: round(assignedHours),
    completedHours: round(completedHours),
    remainingHours: round(remainingHours),
    taskCount,
    completedTaskCount,
    completionPercent: assignedHours ? round((completedHours / assignedHours) * 100, 1) : 0,
    latestRuns
  };
}

function buildManagerSignals(workers) {
  const workerList = Array.isArray(workers) ? workers : [];
  const workersWithWork = workerList.filter(worker => Number(worker.assignedHours || 0) > 0 || worker.tasks.some(task => !task.completed));
  const openWorkers = workerList.filter(worker => worker.remainingHours > 0);
  const noWorkWorkers = workerList.filter(worker => worker.taskCount === 0);
  const openTasks = workers.reduce((sum, worker) => sum + worker.tasks.filter(task => !task.completed).length, 0);
  const actualTimeCompletedMinutes = workerList.reduce((sum, worker) => (
    sum + Number(worker.actualTimeCompletedMinutes || 0)
  ), 0);
  const actualTimeWipMinutes = workerList.reduce((sum, worker) => (
    sum + Number(worker.actualTimeWipMinutes || 0)
  ), 0);
  const actualTimeLoggedMinutes = actualTimeCompletedMinutes + actualTimeWipMinutes;
  const targetMinutes = workersWithWork.length * SHOP_DAILY_AVAILABLE_MINUTES;
  const dataQualityFlags = dataQualityFlagsForWorkers(workerList);

  return {
    workerCount: workerList.length,
    workersWithWork: workersWithWork.length,
    openWorkers: openWorkers.length,
    completeWorkers: workerList.filter(worker => worker.taskCount > 0 && worker.remainingHours <= 0).length,
    noWorkWorkers: noWorkWorkers.length,
    openTasks,
    openTaskCount: openTasks,
    runningCount: 0,
    remainingHours: round(workerList.reduce((sum, worker) => sum + Number(worker.remainingHours || 0), 0)),
    actualTimeLoggedMinutes,
    actualTimeCompletedMinutes,
    actualTimeWipMinutes,
    actualTimeTotalMinutes: actualTimeLoggedMinutes,
    actualTimeLoggedHours: round(actualTimeLoggedMinutes / 60),
    targetMinutes,
    targetHours: round(targetMinutes / 60),
    pacingDeltaMinutes: actualTimeLoggedMinutes - targetMinutes,
    dataQualityFlags,
    overCapacityCount: dataQualityFlags.length,
    overCapacityWorkers: dataQualityFlags,
    outlierCount: 0,
    outliers: [],
    totalWorkers: workerList.length
  };
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function fieldsByName(fields) {
  return asArray(fields).reduce((result, field) => {
    if (field?.name) result[field.name] = field;
    return result;
  }, {});
}

function textValue(field) {
  if (!field) return "";
  if (field.enum_value?.name) return field.enum_value.name;
  if (field.text_value !== undefined && field.text_value !== null) return field.text_value;
  return field.display_value || "";
}

function numberValue(field) {
  if (!field || field.number_value === null || field.number_value === undefined) return 0;
  return Number(field.number_value);
}

function dateValue(field) {
  if (!field) return "";
  if (field.date_value?.date) return field.date_value.date;
  return field.display_value ? String(field.display_value).slice(0, 10) : "";
}

function numberFromField(value) {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number") return value;
  const cleaned = String(value).replace(/[^0-9.\-]+/g, "");
  return cleaned ? Number(cleaned) : 0;
}

function booleanFromField(value) {
  if (value === true) return true;
  if (value === false || value === null || value === undefined) return false;
  return /^(true|1|yes|y|checked)$/i.test(String(value).trim());
}

function displayPhaseLabel(phaseLabel, phaseBucket) {
  const explicit = String(phaseLabel || "").trim();
  const bucket = String(phaseBucket || "").trim();
  if (explicit && !/^rec[A-Za-z0-9]{14,}$/i.test(explicit)) return formatPhaseName(explicit);

  const bucketPhase = bucket
    .split("-")
    .slice(1)
    .join("-")
    .trim();
  return formatPhaseName(bucketPhase) || explicit;
}

function sourceTaskUrl(taskId) {
  return `https://app.asana.com/1/829365006370166/task/${taskId}`;
}

function taskIdFromUrl(value) {
  const match = String(value || "").match(/task\/(\d+)/);
  return match ? match[1] : "";
}

function parseSnapshotPayload(value) {
  const text = String(value || "").trim();
  if (!text.startsWith("[")) return [];

  try {
    return JSON.parse(text).map(item => ({
      id: item.gid,
      title: item.taskName || `Source task ${item.gid}`,
      assignedHours: Number(item.estimatedHours || 0),
      targetHours: Number(item.estimatedHours || 0),
      cycle: Array.isArray(item.taskCycleLabels) ? item.taskCycleLabels.map(formatCycleName).join(", ") : "",
      phase: displayPhaseLabel(item.phaseLabel, item.phaseBucketKey),
      phaseBucket: item.phaseBucketKey || "",
      order: item.taskOrder,
      vin: item.vin,
      sourceUrl: item.gid ? sourceTaskUrl(item.gid) : "",
      trackerUrl: "",
      completed: false
    }));
  } catch (error) {
    return [];
  }
}

function parseAssignedTaskBreakdown(notes) {
  const lines = String(notes || "").split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === "Assigned Task Breakdown");
  if (start === -1) return [];

  const rows = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    if (/^[A-Z][A-Za-z ]+$/.test(line) && !line.startsWith("- ")) break;
    if (!line.startsWith("- [")) continue;

    const columns = line.replace(/^- /, "").split(" | ");
    const completed = columns[0].includes("[x]");
    const hasOutlier = columns.length >= 8;
    const cycleIndex = hasOutlier ? 2 : 1;
    const hoursIndex = hasOutlier ? 3 : 2;
    const targetIndex = hasOutlier ? 4 : 3;
    const titleIndex = hasOutlier ? 5 : 4;
    const trackerIndex = hasOutlier ? 6 : 5;
    const sourceIndex = hasOutlier ? 7 : 6;
    const sourceUrl = columns[sourceIndex] || columns[trackerIndex] || "";

    rows.push({
      id: taskIdFromUrl(sourceUrl) || taskIdFromUrl(columns[trackerIndex]) || slugify(columns[titleIndex] || ""),
      completed,
      outlierFlag: hasOutlier ? columns[1] : "",
      cycle: formatCycleName(columns[cycleIndex] || ""),
      assignedHours: Number(String(columns[hoursIndex] || 0).replace(/[^0-9.\-]+/g, "")),
      targetHours: Number(String(columns[targetIndex] || 0).replace(/[^0-9.\-]+/g, "")),
      title: columns[titleIndex] || "Untitled task",
      trackerUrl: publicLink(columns[trackerIndex]),
      sourceUrl: publicLink(sourceUrl)
    });
  }

  return rows;
}

function chooseTaskTitle(noteTask, payloadTask) {
  const noteTitle = String(noteTask?.title || "").trim();
  const payloadTitle = String(payloadTask?.title || "").trim();
  const noteIsFallback = /^Source task \d+$/i.test(noteTitle);
  const payloadIsFallback = /^Source task \d+$/i.test(payloadTitle);

  if (noteTitle && !noteIsFallback) return noteTitle;
  if (payloadTitle && !payloadIsFallback) return payloadTitle;
  return noteTitle || payloadTitle || "Untitled task";
}

function mergeTaskRows(noteTasks, payloadTasks) {
  if (!noteTasks.length) return payloadTasks;
  const payloadById = new Map(payloadTasks.map(task => [task.id, task]));

  return noteTasks.map(task => ({
    ...(payloadById.get(task.id) || {}),
    ...task,
    title: chooseTaskTitle(task, payloadById.get(task.id))
  }));
}

function normalizeTrackerSnapshot(row) {
  const raw = row.raw_json || {};
  const fields = fieldsByName(asArray(row.custom_fields_json).length ? row.custom_fields_json : raw.custom_fields);
  const sectionNames = asArray(raw.memberships)
    .map(membership => membership.section?.name)
    .filter(Boolean);

  return {
    gid: row.gid,
    name: row.name,
    notes: raw.notes || "",
    dueOn: row.due_on || "",
    completed: Boolean(row.completed),
    url: publicLink(row.permalink_url),
    sectionNames,
    archivedSection: sectionNames.some(name => /\barchive\b/i.test(name)),
    trackerDate: dateValue(fields["Tracker Date"]) || row.due_on || "",
    trackerType: textValue(fields["Tracker Type"]) || textValue(fields["Tracker Model"]),
    trackerStatus: textValue(fields["Tracker Status"]),
    cycle: formatCycleName(textValue(fields["Cycle Label"])),
    primaryWorker: textValue(fields["Primary Worker"]),
    workerEmail: textValue(fields["Worker Email"]),
    workerCycleKey: textValue(fields["Worker Cycle Key"]),
    phase: formatPhaseName(textValue(fields["Primary Phase"])),
    phaseBucket: textValue(fields["Phase Bucket"]),
    workBlock: formatPhaseName(textValue(fields["Work Block Label"])),
    snapshotPayload: textValue(fields["Snapshot Payload"]),
    assignedHours: numberValue(fields["Assigned Hours"]),
    completedHours: numberValue(fields["Completed Assigned Hours"]),
    actualHours: numberValue(fields["Actual Hours Logged"]),
    remainingHours: numberValue(fields["Remaining Assigned Hours"]),
    taskCount: numberValue(fields["Snapshot Task Count"]) || numberValue(fields["Task Link Count"]),
    completedTaskCount: numberValue(fields["Completed Task Count"]),
    targetHours: numberValue(fields["Target Hours"]),
    capacityHours: numberValue(fields["Capacity Hours"]),
    capacityDeltaHours: numberValue(fields["Capacity Delta Hours"]),
    completionPercent: numberValue(fields["Completion %"]),
    cycleProgressPercent: numberValue(fields["Cycle Progress %"]),
    loadCapacityPercent: numberValue(fields["Load / Capacity %"]),
    taskOrderRange: textValue(fields["Task Order Range"]),
    vinRange: textValue(fields["VIN Range"]),
    supportWorkers: textValue(fields["Support Workers"]),
    syncedAt: row.synced_at || null
  };
}

function latestActiveTrackerDate(snapshots) {
  const dates = snapshots
    .map(snapshot => snapshot.trackerDate)
    .filter(value => /^\d{4}-\d{2}-\d{2}$/.test(String(value || "")));
  return dates.length ? dates.sort().at(-1) : "";
}

function snapshotWorkerId(snapshot) {
  const email = snapshot.workerEmail && snapshot.workerEmail !== "Unmapped" ? snapshot.workerEmail : "";
  if (email) return slugifyWorker({ workerEmail: email, workerName: snapshot.primaryWorker });
  return slugify(snapshot.workerCycleKey || snapshot.primaryWorker || snapshot.gid);
}

function snapshotToWorker(snapshot) {
  const payloadTasks = parseSnapshotPayload(snapshot.snapshotPayload);
  const noteTasks = parseAssignedTaskBreakdown(snapshot.notes);
  const tasks = mergeTaskRows(noteTasks, payloadTasks);
  const email = snapshot.workerEmail && snapshot.workerEmail !== "Unmapped" ? snapshot.workerEmail : "";

  return {
    id: snapshotWorkerId(snapshot),
    name: snapshot.primaryWorker || workerNameFromTitle(snapshot.name),
    email,
    cycle: snapshot.cycle,
    phase: snapshot.phase,
    phaseBucket: snapshot.phaseBucket,
    phases: snapshot.phase ? [snapshot.phase] : [],
    workBlock: snapshot.workBlock,
    workBlocks: snapshot.workBlock ? [snapshot.workBlock] : [],
    trackerStatus: snapshot.trackerStatus,
    trackerUrl: snapshot.url,
    trackerUrls: snapshot.url ? [snapshot.url] : [],
    assignedHours: snapshot.assignedHours,
    completedHours: snapshot.completedHours,
    remainingHours: snapshot.remainingHours,
    actualHours: 0,
    snapshotActualHours: snapshot.actualHours,
    actualTimeLoggedHours: 0,
    actualTimeLoggedMinutes: 0,
    actualTimeCompletedMinutes: 0,
    actualTimeWipMinutes: 0,
    actualTimeTotalMinutes: 0,
    targetHours: snapshot.targetHours,
    taskCount: snapshot.taskCount || tasks.length,
    completedTaskCount: snapshot.completedTaskCount || tasks.filter(task => task.completed).length,
    taskOrderRange: snapshot.taskOrderRange,
    vinRange: snapshot.vinRange,
    vinRanges: snapshot.vinRange ? [snapshot.vinRange] : [],
    supportWorkers: snapshot.supportWorkers,
    tasks,
    lastSyncedAt: snapshot.syncedAt
  };
}

function workerNameFromTitle(title) {
  const parts = String(title || "").split("|").map(part => part.trim());
  return parts.at(-1) || "Worker";
}

function mergeUnique(existing, incoming) {
  return Array.from(new Set([...(existing || []), ...(incoming || [])].filter(Boolean)));
}

function splitMultiValue(value) {
  if (!value) return [];
  return String(value).split(",").map(item => item.trim()).filter(Boolean);
}

function formatMergedValue(values) {
  const unique = mergeUnique([], values);
  if (!unique.length) return "";
  if (unique.length <= 3) return unique.join(", ");
  return `${unique.length} values`;
}

function mergeStatus(left, right) {
  if (left === right) return left;
  if (left === "Assigned" || right === "Assigned") return "Assigned";
  if (left === "Alert" || right === "Alert") return "Alert";
  return left || right || "";
}

function taskEstimateHours(task) {
  const estimatedMinutes = Number(task?.estimatedMinutes || 0);
  if (estimatedMinutes > 0) return round(estimatedMinutes / 60);
  const estimatedHours = Number(task?.estimatedHours || 0);
  if (estimatedHours > 0) return round(estimatedHours);
  return round(Number(task?.assignedHours || task?.targetHours || 0));
}

function normalizeTaskEstimate(task) {
  if (!task) return task;
  const estimateHours = taskEstimateHours(task);
  if (estimateHours > 0) {
    task.assignedHours = estimateHours;
    task.targetHours = estimateHours;
    task.estimatedHours = estimateHours;
    task.estimatedMinutes = Number(task.estimatedMinutes || 0) || minutesFromHours(estimateHours);
  }
  return task;
}

function mergeTaskLists(existingTasks, nextTasks) {
  const tasksById = new Map();

  for (const task of [...(existingTasks || []), ...(nextTasks || [])]) {
    const key = task.id || `${task.title}-${task.cycle}-${task.vin}-${task.order}`;
    if (!tasksById.has(key)) tasksById.set(key, normalizeTaskEstimate(task));
  }

  return Array.from(tasksById.values());
}

function mergeWorkerSnapshot(workers, nextWorker) {
  const existing = workers.find(worker => worker.id === nextWorker.id);
  if (!existing) {
    workers.push(nextWorker);
    return workers;
  }

  existing.assignedHours += Number(nextWorker.assignedHours || 0);
  existing.completedHours += Number(nextWorker.completedHours || 0);
  existing.remainingHours += Number(nextWorker.remainingHours || 0);
  existing.actualHours += Number(nextWorker.actualHours || 0);
  existing.targetHours = Math.max(Number(existing.targetHours || 0), Number(nextWorker.targetHours || 0));
  existing.completedTaskCount += Number(nextWorker.completedTaskCount || 0);
  existing.tasks = mergeTaskLists(existing.tasks, nextWorker.tasks);
  existing.taskCount = existing.tasks.length;
  existing.phases = mergeUnique(existing.phases, splitMultiValue(nextWorker.phase));
  existing.workBlocks = mergeUnique(existing.workBlocks, splitMultiValue(nextWorker.workBlock));
  existing.vinRanges = mergeUnique(existing.vinRanges, splitMultiValue(nextWorker.vinRange));
  existing.trackerUrls = mergeUnique(existing.trackerUrls, nextWorker.trackerUrl ? [nextWorker.trackerUrl] : []);
  existing.phase = formatMergedValue(existing.phases);
  existing.workBlock = formatMergedValue(existing.workBlocks);
  existing.vinRange = formatMergedValue(existing.vinRanges);
  existing.trackerStatus = mergeStatus(existing.trackerStatus, nextWorker.trackerStatus);
  existing.trackerUrl = existing.trackerUrls[0] || existing.trackerUrl;
  existing.lastSyncedAt = [existing.lastSyncedAt, nextWorker.lastSyncedAt].filter(Boolean).sort().at(-1) || null;

  return workers;
}

function createEmptySnapshotWorker(row) {
  const id = slugifyWorker({
    workerEmail: row.worker_email,
    workerName: row.worker_name
  });

  return {
    id,
    name: row.worker_name || row.worker_email || "Unassigned",
    email: row.worker_email || "",
    cycle: "",
    phase: formatPhaseList(row.home_section_column || row.work_area_name),
    phaseBucket: "",
    phases: [],
    workBlock: "",
    workBlocks: [],
    trackerStatus: "No Work",
    trackerUrl: "",
    trackerUrls: [],
    assignedHours: 0,
    completedHours: 0,
    remainingHours: 0,
    actualHours: 0,
    actualTimeLoggedHours: 0,
    actualTimeLoggedMinutes: 0,
    actualTimeCompletedMinutes: 0,
    actualTimeWipMinutes: 0,
    actualTimeTotalMinutes: 0,
    targetHours: Number(row.hours_per_day || SHOP_DAILY_AVAILABLE_HOURS),
    taskCount: 0,
    completedTaskCount: 0,
    taskOrderRange: "",
    vinRange: "",
    vinRanges: [],
    supportWorkers: "",
    tasks: [],
    lastSyncedAt: null,
    status: "No Work"
  };
}

function ensureConfiguredSnapshotWorkers(workers, configuredRows) {
  const merged = [...workers];
  const workerIds = new Set(merged.map(worker => worker.id));

  for (const row of configuredRows) {
    const worker = createEmptySnapshotWorker(row);
    if (!worker.id || worker.id === "worker-unknown" || workerIds.has(worker.id)) continue;
    workerIds.add(worker.id);
    merged.push(worker);
  }

  return merged.sort((a, b) => a.name.localeCompare(b.name));
}

function emptyJacobRWorker() {
  return {
    id: JACOB_R_WORKER_ID,
    name: JACOB_R_WORKER_NAME,
    email: JACOB_R_WORKER_EMAIL,
    cycle: "",
    phase: JACOB_R_WORKER_PHASE,
    phaseBucket: "",
    phases: [],
    workBlock: JACOB_R_WORKER_PHASE,
    workBlocks: [],
    trackerStatus: "No Work",
    trackerUrl: "",
    trackerUrls: [],
    assignedHours: 0,
    completedHours: 0,
    remainingHours: 0,
    actualHours: 0,
    actualTimeLoggedHours: 0,
    actualTimeLoggedMinutes: 0,
    actualTimeCompletedMinutes: 0,
    actualTimeWipMinutes: 0,
    actualTimeTotalMinutes: 0,
    targetHours: SHOP_DAILY_AVAILABLE_HOURS,
    taskCount: 0,
    completedTaskCount: 0,
    taskOrderRange: "",
    vinRange: "",
    vinRanges: [],
    supportWorkers: "",
    tasks: [],
    lastSyncedAt: null,
    status: "No Work"
  };
}

function applyLivePilotWorkerFlags(worker) {
  if (!worker) return worker;
  if (isJacobRWorker(worker)) {
    worker.id = JACOB_R_WORKER_ID;
    worker.name = JACOB_R_WORKER_NAME;
    worker.email = worker.email || JACOB_R_WORKER_EMAIL;
    worker.phase = worker.phase || JACOB_R_WORKER_PHASE;
    worker.workBlock = worker.workBlock || JACOB_R_WORKER_PHASE;
  }
  worker.liveWriteEnabled = workerWritesAllowed(worker.id);
  worker.writeMode = worker.liveWriteEnabled ? "hawley-live-asana-pilot" : "";
  return worker;
}

function ensureLivePilotWorkers(workers) {
  const mergedById = new Map();
  for (const worker of workers || []) {
    const next = applyLivePilotWorkerFlags({ ...worker, tasks: [...(worker.tasks || [])] });
    const existing = mergedById.get(next.id);
    if (!existing) {
      mergedById.set(next.id, next);
      continue;
    }

    existing.tasks = mergeTaskLists(existing.tasks, next.tasks);
    existing.assignedHours = round(Number(existing.assignedHours || 0) + Number(next.assignedHours || 0));
    existing.completedHours = round(Number(existing.completedHours || 0) + Number(next.completedHours || 0));
    existing.remainingHours = round(Number(existing.remainingHours || 0) + Number(next.remainingHours || 0));
    existing.actualTimeLoggedMinutes = Math.max(Number(existing.actualTimeLoggedMinutes || 0), Number(next.actualTimeLoggedMinutes || 0));
    existing.taskCount = existing.tasks.length;
    existing.completedTaskCount = existing.tasks.filter(task => task.completed).length;
    existing.lastSyncedAt = [existing.lastSyncedAt, next.lastSyncedAt].filter(Boolean).sort().at(-1) || null;
    applyLivePilotWorkerFlags(existing);
  }

  if (!mergedById.has(JACOB_R_WORKER_ID)) {
    mergedById.set(JACOB_R_WORKER_ID, applyLivePilotWorkerFlags(emptyJacobRWorker()));
  }

  const mergedWorkers = Array.from(mergedById.values());
  for (const worker of mergedWorkers) {
    recalculateSnapshotWorkerCompletion(worker);
  }

  return mergedWorkers.sort((a, b) => {
    const liveDelta = Number(b.liveWriteEnabled) - Number(a.liveWriteEnabled);
    if (liveDelta) return liveDelta;
    const openDelta = Number(b.remainingHours > 0) - Number(a.remainingHours > 0);
    if (openDelta) return openDelta;
    const workDelta = Number(b.taskCount > 0) - Number(a.taskCount > 0);
    if (workDelta) return workDelta;
    return a.name.localeCompare(b.name);
  });
}

function recalculateSnapshotWorkerCompletion(worker) {
  const tasks = (worker.tasks || []).map(normalizeTaskEstimate);
  worker.tasks = tasks;
  const completedTasks = tasks.filter(task => task.completed);
  const assignedHours = tasks.reduce((sum, task) => sum + taskEstimateHours(task), 0);
  const actualTimeCompletedMinutes = (worker.tasks || []).reduce((sum, task) => (
    sum + (task.completed ? Number(task.actualTimeOnDateMinutes || 0) : 0)
  ), 0);
  const actualTimeWipMinutes = (worker.tasks || []).reduce((sum, task) => (
    sum + (!task.completed ? Number(task.actualTimeOnDateMinutes || 0) : 0)
  ), 0);
  const actualTimeTotalMinutes = actualTimeCompletedMinutes + actualTimeWipMinutes;
  worker.taskCount = (worker.tasks || []).length;
  worker.completedTaskCount = completedTasks.length;
  worker.assignedHours = round(assignedHours);
  worker.completedHours = round(completedTasks.reduce((sum, task) => sum + taskEstimateHours(task), 0));
  worker.remainingHours = round(Math.max(0, assignedHours - worker.completedHours));
  worker.actualTimeCompletedMinutes = actualTimeCompletedMinutes;
  worker.actualTimeWipMinutes = actualTimeWipMinutes;
  worker.actualTimeTotalMinutes = actualTimeTotalMinutes;
  worker.actualTimeLoggedMinutes = actualTimeTotalMinutes;
  worker.actualTimeLoggedHours = round(actualTimeTotalMinutes / 60);
  worker.actualHours = worker.actualTimeLoggedHours;
  worker.status = worker.taskCount === 0 ? "No Work" : worker.remainingHours > 0 ? "Open" : "Complete";
  worker.trackerStatus = worker.taskCount === 0 ? "No Work" : worker.remainingHours > 0 ? "Assigned" : "Complete";
}

async function enrichSnapshotWorkersFromRaw(workers) {
  const taskIds = Array.from(new Set(
    workers.flatMap(worker => (worker.tasks || []).map(task => String(task.id || ""))).filter(id => /^\d+$/.test(id))
  ));
  if (!taskIds.length) return;

  const result = await pool.query(
    `
      select
        asana_task.gid,
        asana_task.name,
        asana_task.completed,
        asana_task.actual_time_minutes,
        asana_task.permalink_url,
        asana_task.custom_fields_json,
        coalesce(template.has_bending, false) as has_bending
      from raw.asana_tasks asana_task
      left join lateral (
        select instance.*
        from hb.rev1_task_instances instance
        where instance.asana_task_gid = asana_task.gid
        order by instance.normalized_at desc nulls last, instance.rev1_task_instance_id desc
        limit 1
      ) task_instance on true
      left join lateral (
        select candidate.task_record_id
        from (
          select direct_template.task_record_id, 1 as match_rank
          from hb.task_templates direct_template
          where direct_template.task_record_id = task_instance.tasks_record_id

          union all

          select keyed_template.task_record_id, 2 as match_rank
          from hb.task_templates keyed_template
          where nullif(task_instance.tasks_key, '') is not null
            and keyed_template.tasks_key = task_instance.tasks_key

          union all

          select named_template.task_record_id, 3 as match_rank
          from hb.task_templates named_template
          where named_template.task_name = asana_task.name
            and 1 = (
              select count(*)
              from hb.task_templates same_name
              where same_name.task_name = asana_task.name
            )
        ) candidate
        order by candidate.match_rank, candidate.task_record_id
        limit 1
      ) resolved_template on true
      left join hb.task_templates template on template.task_record_id = resolved_template.task_record_id
      where asana_task.gid = any($1::text[])
    `,
    [taskIds]
  );
  const byId = new Map(result.rows.map(row => [row.gid, row]));

  for (const worker of workers) {
    for (const task of worker.tasks || []) {
      const row = byId.get(String(task.id || ""));
      if (!row) continue;
      const fields = fieldsByName(row.custom_fields_json);
      const estimatedMinutes =
        numberValue(fields["Estimated time"]) ||
        numberValue(fields["Estimated Time (w/ Qty)"]) ||
        numberValue(fields["Est Time Remaining (Project)"]);

      task.title = row.name || task.title;
      task.completed = Boolean(row.completed);
      task.sourceUrl = publicLink(row.permalink_url) || task.sourceUrl;
      task.actualTimeMinutes = Number(row.actual_time_minutes || 0);
      task.actualTimeOnDateMinutes = Number(task.actualTimeOnDateMinutes || 0);
      task.hasBending = Boolean(row.has_bending);
      task.sopUrl = publicLink(textValue(fields["SOP Link"]) || task.sopUrl);
      task.estimatedMinutes = estimatedMinutes || task.estimatedMinutes || minutesFromHours(task.assignedHours);
      if (estimatedMinutes) {
        const estimateHours = round(estimatedMinutes / 60);
        task.assignedHours = estimateHours;
        task.targetHours = estimateHours;
        task.estimatedHours = estimateHours;
      } else {
        task.targetHours = Number(task.targetHours || task.assignedHours || 0);
      }
      task.phase = formatPhaseName(task.phase);
      task.cycle = formatCycleName(task.cycle);
    }
    worker.tasks = (worker.tasks || []).sort((a, b) => Number(a.completed) - Number(b.completed) || String(a.phase || "").localeCompare(String(b.phase || "")) || a.title.localeCompare(b.title));
    recalculateSnapshotWorkerCompletion(worker);
  }
}

function normalizeWorkerDailyActual(row) {
  const fields = row.fields_json || {};
  const actualMinutes = numberFromField(fields["Actual Minutes"]);
  const timerMinutes = numberFromField(fields["Timer Minutes"]);
  const asanaPostedMinutes = numberFromField(fields["Asana Posted Minutes"]);

  return {
    id: row.record_id,
    date: fields["Work Date"] || "",
    workerId: fields["Worker Key"] || "",
    workerName: fields["Worker Name"] || "",
    workerEmail: fields["Worker Email"] || "",
    taskId: fields["Asana Task GID"] || "",
    taskName: fields["Task Name"] || "",
    taskUrl: publicLink(fields["Task URL"]),
    vin: fields.VIN || "",
    cycle: formatCycleName(fields.Cycle),
    phase: formatPhaseName(fields.Phase),
    assignedHours: numberFromField(fields["Assigned Hours"]),
    allocatedHours: numberFromField(fields["Allocated Hours"]),
    actualMinutes,
    timerMinutes,
    timerStartedAt: fields["Timer Started At"] || "",
    asanaPostedMinutes,
    loggedMinutes: Math.max(actualMinutes, timerMinutes),
    dailyLoggedMinutes: numberFromField(fields["Daily Logged Minutes"]),
    dailyAvailableMinutes: numberFromField(fields["Daily Available Minutes"]),
    dailyEfficiencyPercent: numberFromField(fields["Daily Efficiency Percent"]),
    completed: booleanFromField(fields["Completed?"]),
    completionPending: booleanFromField(fields["Completion Pending?"]),
    timeEntryCreated: booleanFromField(fields["Time Entry Created?"]),
    dailySummary: booleanFromField(fields["Daily Summary?"]),
    source: fields.Source || "",
    syncedAt: row.source_synced_at || ""
  };
}

function workerIdForDailyActual(row) {
  if (row.workerId) return row.workerId;
  return slugifyWorker({
    workerEmail: row.workerEmail,
    workerName: row.workerName
  });
}

function applyWorkerDailyActualRows(workers, actualRows) {
  const workerById = new Map((workers || []).map(worker => [worker.id, worker]));
  const workerByName = new Map((workers || []).map(worker => [slugify(worker.name), worker]));

  for (const row of actualRows || []) {
    const workerId = workerIdForDailyActual(row);
    const worker = workerById.get(workerId) || workerByName.get(slugify(row.workerName));
    if (!worker) continue;

    if (row.dailySummary || row.taskId === "__daily__") {
      continue;
    }

    const taskIdValue = String(row.taskId || "");
    const hasTimerState = Boolean(row.timerStartedAt) || row.timerMinutes > 0 || row.completed || row.completionPending;
    if (!taskIdValue || (row.loggedMinutes <= 0 && !hasTimerState)) continue;

    const existingTask = (worker.tasks || []).find(task => String(task.id || "") === taskIdValue);
    if (existingTask) {
      existingTask.actualTimeOnDateMinutes = Math.max(Number(existingTask.actualTimeOnDateMinutes || 0), row.loggedMinutes);
      existingTask.actualTimeMinutes = Math.max(Number(existingTask.actualTimeMinutes || 0), row.asanaPostedMinutes);
      existingTask.timerAccumulatedMinutes = Math.max(Number(existingTask.timerAccumulatedMinutes || 0), row.timerMinutes);
      existingTask.timerStartedAt = row.timerStartedAt || existingTask.timerStartedAt || "";
      existingTask.ledgerBackfilled = true;
      existingTask.ledgerSource = row.source || "Worker Daily Task Actuals";
      existingTask.ledgerSyncedAt = row.syncedAt || "";
      // Hawley completions render as Done immediately. A later source-system
      // reopen wins, so a manager can safely resume the task without losing
      // its already-recorded minutes.
      const sourceChangedAt = Date.parse(existingTask.asanaModifiedAt || "");
      const ledgerCompletedAt = Date.parse(row.syncedAt || "");
      const sourceReopenedLater = !existingTask.completed
        && Number.isFinite(sourceChangedAt)
        && Number.isFinite(ledgerCompletedAt)
        && sourceChangedAt > ledgerCompletedAt;
      if (row.completed && row.source === "Hawley task completed" && !sourceReopenedLater) {
        existingTask.completed = true;
        existingTask.status = "Done";
      }
      // A manager override is written only after Hawley successfully reopens
      // the source Asana task, and bridges the short mirror-refresh delay.
      if (row.source === "Hawley manager completion override") {
        existingTask.completed = false;
        existingTask.status = "Open";
      }
      if (!existingTask.title && row.taskName) existingTask.title = row.taskName;
      if (!existingTask.vin && row.vin) existingTask.vin = row.vin;
      if (!existingTask.cycle && row.cycle) existingTask.cycle = row.cycle;
      if (!existingTask.phase && row.phase) existingTask.phase = row.phase;
      continue;
    }

    // Do not synthesize an assignment from a historical ledger row. If the
    // task is absent from the current Asana assignment payload, it has been
    // unassigned or reassigned and should no longer appear on this worker's
    // active page. The ledger remains available for reporting and audit.
  }

  for (const worker of workers || []) {
    recalculateSnapshotWorkerCompletion(worker);
  }
}

function snapshotToLineOverview(snapshot) {
  return {
    cycle: snapshot.cycle,
    status: snapshot.trackerStatus,
    assignedHours: snapshot.assignedHours,
    completedHours: snapshot.completedHours,
    remainingHours: snapshot.remainingHours,
    taskCount: snapshot.taskCount,
    completedTaskCount: snapshot.completedTaskCount,
    completionPercent: snapshot.completionPercent,
    capacityHours: snapshot.capacityHours,
    capacityDeltaHours: snapshot.capacityDeltaHours,
    loadCapacityPercent: snapshot.loadCapacityPercent,
    trackerUrl: snapshot.url
  };
}

function selectedCycleFromTrackerSnapshots(activeSnapshots, selectedDate) {
  const selectedSnapshots = activeSnapshots.filter(snapshot => snapshot.trackerDate === selectedDate);
  return (
    selectedSnapshots.find(snapshot => snapshot.trackerType === "Line Overview" && snapshot.cycle)?.cycle ||
    selectedSnapshots.find(snapshot => snapshot.cycle)?.cycle ||
    activeSnapshots
      .filter(snapshot => snapshot.trackerDate && snapshot.cycle)
      .sort((a, b) => String(b.trackerDate).localeCompare(String(a.trackerDate)))[0]?.cycle ||
    ""
  );
}

function cycleDayDateList(byDate, calendar, selectedDate) {
  const hasCalendarDates = Boolean(calendar?.dates?.length);
  const dates = hasCalendarDates
    ? [...calendar.dates]
    : Array.from(byDate.keys()).sort((a, b) => a.localeCompare(b));

  if (!hasCalendarDates && isIsoDate(selectedDate) && !dates.includes(selectedDate)) {
    dates.push(selectedDate);
  }

  return Array.from(new Set(dates)).sort((a, b) => a.localeCompare(b));
}

function cycleDayPayloadFromDateMap(byDate, selectedDate, selectedCycle, calendar, source) {
  const cycle = calendar?.cycle || selectedCycle || "Current";
  return {
    cycle,
    selectedDate,
    source,
    days: cycleDayDateList(byDate, calendar, selectedDate).map((date, index) => {
      const day = byDate.get(date);
      const assignedHours = Number(day?.assignedHours || 0);
      const completedHours = Number(day?.completedHours || 0);
      const taskCount = Number(day?.taskCount || 0);
      const completedTaskCount = Number(day?.completedTaskCount || 0);
      const hoursCompletionPercent = day?.completionPercent !== null && day?.completionPercent !== undefined
        ? Number(day.completionPercent || 0)
        : assignedHours
          ? round((completedHours / assignedHours) * 100, 1)
          : 0;
      const taskCompletionPercent = taskCount
        ? round((completedTaskCount / taskCount) * 100, 1)
        : 0;
      return {
        date,
        cycle: day?.cycle || cycle,
        label: `Day ${index + 1}`,
        dayNumber: index + 1,
        selected: date === selectedDate,
        hasSnapshot: Boolean(day),
        workerCount: Number(day?.workerCount || 0),
        assignedHours: round(assignedHours),
        completedHours: round(completedHours),
        remainingHours: round(day?.remainingHours || 0),
        taskCount,
        completedTaskCount,
        completeTaskLabel: `${completedTaskCount}/${taskCount}`,
        status: day?.status || (day ? "Assigned" : "No Work"),
        completionPercent: taskCompletionPercent,
        taskCompletionPercent,
        hoursCompletionPercent
      };
    })
  };
}

function buildCycleDaysFromTrackerSnapshots(activeSnapshots, selectedDate, calendar = null) {
  const selectedCycle = selectedCycleFromTrackerSnapshots(activeSnapshots, selectedDate);

  const cycleSnapshots = selectedCycle
    ? activeSnapshots.filter(snapshot => snapshot.cycle === selectedCycle)
    : activeSnapshots;
  const byDate = new Map();

  for (const snapshot of cycleSnapshots) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(snapshot.trackerDate || ""))) continue;
    if (!byDate.has(snapshot.trackerDate)) {
      byDate.set(snapshot.trackerDate, {
        date: snapshot.trackerDate,
        cycle: snapshot.cycle || selectedCycle,
        workerCount: 0,
        assignedHours: 0,
        completedHours: 0,
        remainingHours: 0,
        taskCount: 0,
        completedTaskCount: 0,
        alertCount: 0,
        noWorkCount: 0,
        status: "",
        completionPercent: null
      });
    }

    const day = byDate.get(snapshot.trackerDate);
    if (snapshot.trackerType === "Line Overview") {
      day.status = snapshot.trackerStatus || day.status;
      if (snapshot.completionPercent !== null && snapshot.completionPercent !== undefined) {
        day.completionPercent = snapshot.completionPercent;
      }
      continue;
    }

    if (snapshot.trackerType !== "Worker") continue;
    day.workerCount += 1;
    day.assignedHours = round(day.assignedHours + Number(snapshot.assignedHours || 0));
    day.completedHours = round(day.completedHours + Number(snapshot.completedHours || 0));
    day.remainingHours = round(day.remainingHours + Number(snapshot.remainingHours || 0));
    day.taskCount += Number(snapshot.taskCount || 0);
    day.completedTaskCount += Number(snapshot.completedTaskCount || 0);
    if (snapshot.trackerStatus === "Alert") day.alertCount += 1;
    if (snapshot.trackerStatus === "No Work") day.noWorkCount += 1;
  }

  return cycleDayPayloadFromDateMap(byDate, selectedDate, selectedCycle, calendar, "dat-snapshots");
}

function buildCycleDaysFromRows(dayRows, selectedDate, calendar = null) {
  const selectedRow = dayRows.find(row => row.assigned_on === selectedDate) || {};
  const selectedCycle = formatCycleName(selectedRow.cycle_name || dayRows.find(row => row.cycle_name)?.cycle_name) || calendar?.cycle || "Current";
  const byDate = new Map();

  for (const row of dayRows) {
    const assignedHours = Number(row.assigned_hours || 0);
    const completedHours = Number(row.completed_hours || 0);
    const completionPercent = assignedHours ? round((completedHours / assignedHours) * 100, 1) : 0;
    byDate.set(row.assigned_on, {
      date: row.assigned_on,
      cycle: formatCycleName(row.cycle_name) || selectedCycle,
      workerCount: Number(row.worker_count || 0),
      assignedHours: round(assignedHours),
      completedHours: round(completedHours),
      remainingHours: round(row.remaining_hours || 0),
      taskCount: Number(row.task_count || 0),
      completedTaskCount: Number(row.completed_task_count || 0),
      completeTaskLabel: `${Number(row.completed_task_count || 0)}/${Number(row.task_count || 0)}`,
      status: row.open_task_count > 0 ? "Assigned" : "Complete",
      completionPercent
    });
  }

  return cycleDayPayloadFromDateMap(byDate, selectedDate, selectedCycle, calendar, "hawley-read-model");
}

async function reportingCycleSummaries(selectedDate, selectedCycleName = "") {
  const calendarResult = await pool.query(`
    select
      cycle_number,
      cycle_label,
      start_date::text,
      end_date::text,
      days_in_cycle,
      holidays
    from reporting.hawley_cycle_calendar
    where start_date is not null
    order by cycle_number nulls last, start_date
  `);

  const selectedKey = cycleSummaryKey(selectedCycleName);
  const currentDate = todayIso();
  return calendarResult.rows
    .map(row => {
      const cycle = formatCycleName(row.cycle_label || row.cycle_number);
      const key = cycleSummaryKey(cycle);
      const holidays = holidayDatesFromField(row.holidays, row.start_date);
      const dates = cycleWorkdays(row.start_date, row.end_date, holidays, row.days_in_cycle);
      const dayCount = dates.length || Number(row.days_in_cycle || 0);
      // For an active cycle, the final scheduled workday can still be in the
      // future. Navigation must open the most recent available workday, not a
      // future blank assignment canvas.
      const availableDates = dates.filter(date => date <= currentDate);
      const primaryDate = availableDates[availableDates.length - 1]
        || dates[dates.length - 1]
        || row.end_date
        || row.start_date
        || selectedDate;
      return {
        key,
        cycle,
        cycleNumber: Number(row.cycle_number || cycleNumberFromName(cycle) || 0),
        startDate: row.start_date || "",
        endDate: row.end_date || "",
        dayCount,
        firstDate: dates[0] || row.start_date || "",
        lastDate: dates[dates.length - 1] || row.end_date || "",
        primaryDate,
        snapshotDays: 0,
        workerCount: 0,
        assignedHours: 0,
        completedHours: 0,
        remainingHours: 0,
        taskCount: 0,
        completedTaskCount: 0,
        openTaskCount: 0,
        completionPercent: 0,
        completeTaskLabel: "",
        selected: key === selectedKey,
        status: row.end_date && row.end_date < currentDate ? "Complete" : "Assigned",
      };
    })
    .map(row => ({
      ...row,
      primaryDate: row.primaryDate || row.lastDate || row.firstDate || selectedDate
    }))
    .filter(row => row.selected || !row.startDate || row.startDate <= currentDate)
    .sort((a, b) =>
      (b.cycleNumber || 0) - (a.cycleNumber || 0) ||
      String(b.startDate || b.firstDate || "").localeCompare(String(a.startDate || a.firstDate || "")) ||
      a.cycle.localeCompare(b.cycle)
    );
}

async function reportingNavigation(date) {
  const selectedDate = isIsoDate(date) ? date : todayIso();
  const dayPayload = await cycleDays(selectedDate);
  const cycles = await reportingCycleSummaries(selectedDate, dayPayload?.cycle || "");
  return {
    ...dayPayload,
    source: "hawley-reporting-navigation",
    cycles,
  };
}

async function latestImportRuns() {
  const result = await pool.query(`
    select run.*
    from unnest(array['pull_airtable', 'pull_worker_daily_actuals', 'pull_asana', 'pull_asana_events', 'pull_daily_tracker', 'backfill_airtable_worker_actuals']) as job(job_name)
    cross join lateral (
      -- Newest run per job straight from run_log_job_name_id_idx; distinct on read every row of busy jobs.
      select run_log.job_name, status, ended_at, records_read, records_written, error_count
      from sync.run_log
      where run_log.job_name = job.job_name
      order by id desc
      limit 1
    ) run
  `);

  return Object.fromEntries(result.rows.map(row => [row.job_name, row]));
}

// Every open worker page polls assignments and the bending-study check reads them too; under load those
// overlapping copies of the same query timed each other out. Requests for the same date share one query for
// up to 15 s, and any write request clears the cache so changes show immediately.
const WORKER_ASSIGNMENTS_SHARE_MS = 15000;
const sharedWorkerAssignments = new Map();

function clearSharedWorkerAssignments() {
  sharedWorkerAssignments.clear();
}

async function sharedWorkerAssignmentRows(date) {
  const hit = sharedWorkerAssignments.get(date);
  if (hit && Date.now() - hit.at < WORKER_ASSIGNMENTS_SHARE_MS) return (await hit.promise).map(row => ({ ...row }));
  const entry = { at: Date.now(), promise: workerAssignments(date) };
  entry.promise.catch(() => {
    if (sharedWorkerAssignments.get(date) === entry) sharedWorkerAssignments.delete(date);
  });
  sharedWorkerAssignments.set(date, entry);
  return (await entry.promise).map(row => ({ ...row }));
}

async function workerAssignments(date) {
  // The live shop view must retain unfinished work after its originally
  // assigned day.  Historical dates intentionally remain an exact snapshot.
  const includeOpenCarryover = date === todayIso();
  const params = [date, includeOpenCarryover];

  const result = await pool.query(
    `
      -- Select the small dated task-instance set before any enrichment.  The
      -- reporting view includes per-row inference joins and becomes too slow
      -- when live carryover work is included for every worker.
      with scoped_instances as (
        select distinct on (coalesce(task_instance.asana_task_gid, task_instance.rev1_task_instance_id::text))
          task_instance.*,
          source_task.completed as asana_completed,
          source_task.permalink_url as asana_permalink_url,
          source_task.modified_at as asana_modified_at,
          source_task.synced_at as asana_synced_at,
          (task_instance.assigned_on < $1::date) as is_carryover
        from hb.rev1_task_instances task_instance
        left join raw.asana_tasks source_task
          on source_task.gid = task_instance.asana_task_gid
        where task_instance.assigned_on = $1::date
          or (
            $2::boolean
            and task_instance.assigned_on < $1::date
            and not coalesce(
              source_task.completed,
              lower(coalesce(task_instance.task_status, '')) = any(array['true', 'complete', 'completed', 'done', 'yes'])
            )
          )
        order by
          coalesce(task_instance.asana_task_gid, task_instance.rev1_task_instance_id::text),
          task_instance.assigned_on desc
      ), crew as (
        -- Team tasks: the assignee's row plus one row per helper from the Asana Helpers field (trial
        -- workers only until enabled for everyone). Helper rows carry no estimate. scoped_instances is
        -- referenced once (lateral roles) so the planner keeps the pre-team-tasks plan.
        select si.*, roles.crew_worker_name, roles.crew_worker_email, roles.assignment_role
          from scoped_instances si
          cross join lateral (
            select si.worker_name, si.worker_email, 'assignee'::text
            union all
            select coalesce(helper.helper_name, helper.helper_email), helper.helper_email, 'helper'::text
              from hb.task_helpers helper
              cross join hb.team_task_settings settings
             where helper.asana_task_gid = si.asana_task_gid
               and lower(helper.helper_email) <> lower(coalesce(si.worker_email, ''))
               and (settings.enabled_for_all or lower(helper.helper_email) = any(settings.trial_worker_emails))
          ) roles(crew_worker_name, crew_worker_email, assignment_role)
      )
      select
        task_instance.rev1_task_instance_id as task_instance_id,
        task_instance.airtable_record_id,
        task_instance.asana_task_gid,
        task_instance.crew_worker_name as worker_name,
        task_instance.crew_worker_email as worker_email,
        task_instance.assignment_role,
        task_instance.assigned_on,
        task_instance.task_name,
        coalesce(
          task_instance.asana_completed,
          lower(coalesce(task_instance.task_status, '')) = any(array['true', 'complete', 'completed', 'done', 'yes'])
        ) as completed,
        task_instance.task_status,
        coalesce(task_instance.phase_label, task_instance.section_column) as phase_name,
        task_instance.cycle_label as cycle_name,
        coalesce(task_instance.vin_text, task_instance.vin::text) as vin,
        case when task_instance.assignment_role = 'helper' then 0::numeric(10,2)
             else round(coalesce(task_instance.estimated_batch_task_time_seconds, task_instance.estimated_task_time_seconds, 0)::numeric / 3600.0, 2)::numeric(10,2) end as estimated_hours,
        task_instance.actual_time_minutes,
        task_instance.asana_permalink_url,
        ops.jsonb_display_text(task_instance.fields_json -> 'SOP Link') as sop_link,
        coalesce(task_instance.document_link, ops.jsonb_display_text(task_instance.fields_json -> 'Document Link')) as document_link,
        coalesce(task_instance.section_column, ops.jsonb_display_text(task_instance.fields_json -> 'Section/Column')) as section_column,
        regexp_replace(lower(coalesce(nullif(coalesce(task_instance.phase_label, task_instance.section_column), ''), 'unspecified')), '[^a-z0-9]+', '_', 'g') as inferred_work_area_key,
        coalesce(nullif(coalesce(task_instance.phase_label, task_instance.section_column), ''), 'Unspecified') as inferred_work_area_name,
        case when nullif(coalesce(task_instance.phase_label, task_instance.section_column), '') is not null then 'hb_phase' else 'unknown' end as inference_source,
        task_instance.normalized_at,
        greatest(
          coalesce(task_instance.normalized_at, '-infinity'::timestamptz),
          coalesce(task_instance.asana_synced_at, '-infinity'::timestamptz),
          coalesce(task_instance.source_synced_at, '-infinity'::timestamptz),
          coalesce(template.source_synced_at, '-infinity'::timestamptz)
        ) as source_synced_at,
        task_instance.asana_modified_at,
        task_instance.asana_portfolio_name,
        task_instance.asana_project_name,
        task_instance.task_type,
        task_instance.quantity,
        task_instance.is_carryover,
        template.required_skill_level as resolved_required_skill_level,
        coalesce(template.has_bending, false) as has_bending,
        template.avg_time_seconds,
        template.avg_time_input_count,
        template.avg_time_quality,
        coalesce(bom.part_numbers, '{}'::text[]) as part_numbers,
        coalesce(bom.part_names, '{}'::text[]) as part_names,
        coalesce(bom.sheet_names, '{}'::text[]) as cnc_sheet_names,
        coalesce(bom.material_names, '{}'::text[]) as material_names
      from crew task_instance
      left join hb.task_templates template
        on template.task_record_id = task_instance.tasks_record_id
      left join reporting.task_template_bom bom
        on bom.task_record_id = template.task_record_id
      order by
        task_instance.crew_worker_name nulls last,
        coalesce(
          task_instance.asana_completed,
          lower(coalesce(task_instance.task_status, '')) = any(array['true', 'complete', 'completed', 'done', 'yes'])
        ),
        coalesce(task_instance.phase_label, task_instance.section_column, ''),
        task_instance.task_name
    `,
    params
  );

  return result.rows;
}

async function configuredWorkers() {
  const result = await pool.query(`
    select
      worker_name,
      worker_email,
      hours_per_day,
      home_section_column,
      null::text as work_area_name
    from hb.work_force
    where actively_employed
      and nullif(coalesce(worker_email, worker_name, ''), '') is not null
    order by worker_name nulls last, worker_email nulls last
  `);

  return result.rows;
}

async function configuredWorkerForId(workerId) {
  const requestedWorkerId = canonicalWorkerIdForWrites(workerId || "");
  if (!requestedWorkerId) return null;
  const configured = await configuredWorkers();
  return configured.find(row => canonicalWorkerIdForWrites(slugifyWorker({
    workerEmail: row.worker_email,
    workerName: row.worker_name
  })) === requestedWorkerId) || null;
}

async function latestAssignmentDate() {
  const result = await pool.query(`
    -- Presentation joins (especially work-area inference) do not change dates.
    -- Avoid evaluating them across the entire task history for every page load.
    select max(assigned_on)::text as latest_assignment_date
    from hb.rev1_task_instances
    where assigned_on is not null
  `);

  return result.rows[0]?.latest_assignment_date || "";
}

async function cycleCalendar(cycleName, selectedDate) {
  const cycleNumber = cycleNumberFromName(cycleName);
  const result = await pool.query(
    `
      select
        cycle_number,
        cycle_label,
        start_date::text,
        end_date::text,
        days_in_cycle,
        holidays
      from reporting.hawley_cycle_calendar
      where start_date is not null
        and (
          ($2::int is not null and cycle_number = $2::int)
          or ($2::int is null and $1::date between start_date and coalesce(end_date, start_date))
        )
      order by
        case when $2::int is not null and cycle_number = $2::int then 0 else 1 end,
        start_date desc
      limit 1
    `,
    [selectedDate, cycleNumber]
  );

  const row = result.rows[0];
  if (!row) return null;

  const holidays = holidayDatesFromField(row.holidays, row.start_date);
  const dates = cycleWorkdays(row.start_date, row.end_date, holidays, row.days_in_cycle);
  if (!dates.length) return null;

  return {
    cycle: formatCycleName(row.cycle_label || row.cycle_number),
    startDate: row.start_date,
    endDate: row.end_date,
    daysInCycle: dates.length,
    holidays: Array.from(holidays).sort(),
    dates
  };
}

async function workerCyclePerformancePayload(url, authActor = null) {
  requireManagerActor(authActor);
  const date = url.searchParams.get("date") || todayIso();
  const requestedWorkerId = canonicalWorkerIdForWrites(url.searchParams.get("worker") || "");
  if (!isIsoDate(date)) throw actionError("Date must be YYYY-MM-DD.", 400);
  if (!requestedWorkerId) throw actionError("worker is required.", 400);

  const worker = await configuredWorkerForId(requestedWorkerId);
  if (!worker) throw actionError("Worker was not found in the active Work Force roster.", 404);

  const calendar = await cycleCalendar("", date);
  const cycleDates = calendar?.dates || [];
  // Preserve the live current-day split: the Snapshot owns today's in-progress
  // values, while the cards show the full completed portion of the selected
  // cycle. A manager reviewing a closed historical cycle also sees its final
  // selected day, rather than losing it to the live-day exclusion.
  const historicalSelection = date < todayIso();
  const historyDates = cycleDates.filter(workDate => workDate < date || (historicalSelection && workDate === date));
  const standardDailyHours = Number(worker.hours_per_day || SHOP_DAILY_AVAILABLE_HOURS);
  const defaultScheduledMinutes = Math.round(standardDailyHours * 60);
  if (!historyDates.length) {
    return {
      cycle: calendar?.cycle || "Current",
      selectedDate: date,
      worker: { id: requestedWorkerId, name: worker.worker_name || "Worker", email: worker.worker_email || "" },
      days: []
    };
  }

  const result = await pool.query(
    `
      -- Keep this manager-detail query independent from the broad utilization
      -- view. That view is intentionally rich, but can be rebuilding during
      -- the one-minute Airtable assignment refresh. The completed cycle cards
      -- only need the live timer ledger plus the dated task instances below.
      with requested_days as (
        select unnest($1::date[])::date as work_date
      ),
      daily_actual_tasks as (
        select
          actuals.work_date,
          actuals.asana_task_gid as task_id,
          greatest(
            coalesce(actuals.actual_minutes, 0),
            coalesce(actuals.timer_minutes, 0),
            coalesce(actuals.asana_posted_minutes, 0)
          )::integer as productive_minutes
        from hb.worker_daily_task_actuals actuals
        where actuals.work_date = any($1::date[])
          and actuals.source_system = $5
          and not actuals.daily_summary
          and (
            actuals.worker_key = $2
            or lower(coalesce(actuals.worker_email, '')) = lower($3)
            or lower(coalesce(actuals.worker_name, '')) = lower($4)
          )
      ),
      daily_actuals as (
        select work_date, sum(productive_minutes)::integer as productive_task_minutes
        from daily_actual_tasks
        group by work_date
      ),
      assignment_tasks as (
        select
          task_instance.assigned_on as work_date,
          coalesce(task_instance.asana_task_gid, task_instance.rev1_task_instance_id::text) as task_id,
          coalesce(task_instance.allocated_hours, 0) * 60 as estimated_minutes,
          task_instance.task_completed,
          task_instance.tasks_record_id is null as unmapped_task
        from hb.rev1_task_instances task_instance
        where task_instance.assigned_on = any($1::date[])
          and (
            lower(coalesce(task_instance.worker_email, '')) = lower($3)
            or lower(coalesce(task_instance.assignee_email, '')) = lower($3)
            or lower(coalesce(task_instance.worker_name, '')) = lower($4)
          )
      ),
      daily_assignments as (
        select
          assignments.work_date,
          count(distinct assignments.task_id)::integer as assigned_task_count,
          count(distinct assignments.task_id) filter (where assignments.task_completed)::integer as completed_task_count,
          count(distinct assignments.task_id) filter (where assignments.unmapped_task)::integer as unmapped_task_count
        from assignment_tasks assignments
        group by assignments.work_date
      ),
      task_pace as (
        select
          assignments.work_date,
          count(distinct assignments.task_id) filter (where actuals.task_id is not null and actuals.productive_minutes > 0)::integer as timer_linked_task_count,
          sum(assignments.estimated_minutes) filter (where actuals.task_id is not null and actuals.productive_minutes > 0)::integer as timer_linked_estimated_minutes,
          sum(actuals.productive_minutes) filter (where actuals.task_id is not null and actuals.productive_minutes > 0)::integer as timer_linked_actual_minutes
        from assignment_tasks assignments
        left join daily_actual_tasks actuals
          on actuals.work_date = assignments.work_date
         and actuals.task_id = assignments.task_id
        group by assignments.work_date
      ),
      unmatched_timer_time as (
        select
          actuals.work_date,
          count(*) filter (where actuals.productive_minutes > 0)::integer as unmatched_timer_task_count,
          sum(actuals.productive_minutes) filter (where actuals.productive_minutes > 0)::integer as unmatched_timer_minutes
        from daily_actual_tasks actuals
        left join assignment_tasks assignments
          on assignments.work_date = actuals.work_date
         and assignments.task_id = actuals.task_id
        where assignments.task_id is null
        group by actuals.work_date
      ),
      daily_issues as (
        select
          issues.work_date,
          count(*) filter (where issues.status in ('open', 'reviewed'))::integer as open_issue_count,
          count(*)::integer as issue_count
        from core.worker_app_issue_reports issues
        where issues.work_date = any($1::date[])
          and issues.worker_key = $2
        group by issues.work_date
      )
      select
        requested_days.work_date::text,
        daily_actuals.productive_task_minutes,
        daily_assignments.assigned_task_count,
        daily_assignments.completed_task_count,
        daily_assignments.unmapped_task_count,
        task_pace.timer_linked_task_count,
        task_pace.timer_linked_estimated_minutes,
        task_pace.timer_linked_actual_minutes,
        unmatched_timer_time.unmatched_timer_task_count,
        unmatched_timer_time.unmatched_timer_minutes,
        daily_issues.open_issue_count,
        daily_issues.issue_count
      from requested_days
      left join daily_actuals using (work_date)
      left join daily_assignments using (work_date)
      left join task_pace using (work_date)
      left join unmatched_timer_time using (work_date)
      left join daily_issues using (work_date)
      order by requested_days.work_date
    `,
    [historyDates, requestedWorkerId, worker.worker_email || "", worker.worker_name || "", LIVE_WORKER_SOURCE]
  );
  const byDate = new Map(result.rows.map(row => [String(row.work_date).slice(0, 10), row]));

  return {
    cycle: calendar?.cycle || "Current",
    selectedDate: date,
    worker: { id: requestedWorkerId, name: worker.worker_name || "Worker", email: worker.worker_email || "" },
    days: historyDates.map((workDate) => {
      const row = byDate.get(workDate);
      const scheduledMinutes = row
        ? Math.round(Number(row.scheduled_hours || standardDailyHours) * 60)
        : defaultScheduledMinutes;
      const productiveMinutes = Math.round(Number(row?.productive_task_minutes || 0));
      const timerLinkedMinutes = Math.round(Number(row?.timer_linked_actual_minutes || 0));
      const timerLinkedEstimatedMinutes = Math.round(Number(row?.timer_linked_estimated_minutes || 0));
      const timerLinkedTaskCount = Number(row?.timer_linked_task_count || 0);
      const assignedTaskCount = Number(row?.assigned_task_count || 0);
      const taskEfficiencyPercent = timerLinkedMinutes > 0 && timerLinkedEstimatedMinutes > 0
        ? round((timerLinkedEstimatedMinutes / timerLinkedMinutes) * 100, 1)
        : null;
      const openIssueCount = Number(row?.open_issue_count || 0);
      const unmatchedTimerMinutes = Math.round(Number(row?.unmatched_timer_minutes || 0));
      const unmappedTaskCount = Number(row?.unmapped_task_count || 0);
      const partialTimerCoverage = assignedTaskCount > 0 && (
        timerLinkedTaskCount < assignedTaskCount || unmatchedTimerMinutes > 0 || unmappedTaskCount > 0
      );
      return {
        date: workDate,
        dayNumber: cycleDates.indexOf(workDate) + 1,
        hasData: Boolean(row && (productiveMinutes > 0 || Number(row.assigned_task_count || 0) > 0)),
        scheduledMinutes,
        productiveMinutes,
        timerLinkedMinutes,
        timerLinkedEstimatedMinutes,
        timerLinkedTaskCount,
        unmatchedTimerMinutes,
        unmatchedTimerTaskCount: Number(row?.unmatched_timer_task_count || 0),
        unmappedTaskCount,
        productiveUtilizationPercent: scheduledMinutes ? round((productiveMinutes / scheduledMinutes) * 100, 1) : 0,
        taskEfficiencyPercent,
        issueCount: Number(row?.issue_count || 0),
        openIssueCount,
        confidence: openIssueCount > 0 ? "needs_review" : (partialTimerCoverage ? "partial" : (row ? "recorded" : "no_data")),
        assignedTaskCount,
        completedTaskCount: Number(row?.completed_task_count || 0),
        completionPercent: Number(row?.assigned_task_count || 0)
          ? round((Number(row.completed_task_count || 0) / Number(row.assigned_task_count || 0)) * 100, 1)
          : null
      };
    })
  };
}

async function workerDayEvidencePayload(url, authActor = null) {
  requireManagerActor(authActor);
  const date = url.searchParams.get("date") || todayIso();
  const workerId = canonicalWorkerIdForWrites(url.searchParams.get("worker") || "");
  if (!isIsoDate(date)) throw actionError("Date must be YYYY-MM-DD.", 400);
  if (!workerId) throw actionError("worker is required.", 400);

  const worker = await configuredWorkerForId(workerId);
  if (!worker) throw actionError("Worker was not found in the active Work Force roster.", 404);
  const workerEmail = worker.worker_email || "";
  const workerName = worker.worker_name || "";

  const [assignmentsResult, sessionsResult, eventsResult, issuesResult, freshnessResult] = await Promise.all([
    pool.query(
      `
        select
          coalesce(task_instance.asana_task_gid, task_instance.rev1_task_instance_id::text) as task_id,
          task_instance.task_name,
          task_instance.task_completed,
          task_instance.allocated_hours,
          task_instance.tasks_record_id,
          task_instance.source_system,
          task_instance.source_synced_at::text,
          source_task.completed_at::text as asana_completed_at
        from hb.rev1_task_instances task_instance
        left join raw.asana_tasks source_task
          on source_task.gid = task_instance.asana_task_gid
        where task_instance.assigned_on = $1::date
          and (
            lower(coalesce(task_instance.worker_email, '')) = lower($2)
            or lower(coalesce(task_instance.assignee_email, '')) = lower($2)
            or lower(coalesce(task_instance.worker_name, '')) = lower($3)
          )
        order by task_instance.task_completed, task_instance.task_name
      `,
      [date, workerEmail, workerName]
    ),
    pool.query(
      `
        select
          time_session_id::text as id, task_name, asana_task_gid as task_id,
          started_at::text, stopped_at::text, duration_minutes, stop_reason, source
        from core.time_sessions
        where work_date = $1::date and worker_key = $2
        order by started_at
      `,
      [date, workerId]
    ),
    pool.query(
      `
        select
          worker_task_event_id::text as id, task_name, asana_task_gid as task_id,
          event_type, event_timestamp::text, duration_minutes, sync_status, notes
        from core.worker_task_events
        where work_date = $1::date and worker_key = $2
        order by event_timestamp
      `,
      [date, workerId]
    ),
    pool.query(
      `
        select
          worker_app_issue_report_id::text as id, issue_type, detail, status,
          task_name, asana_task_gid as task_id, reported_at::text,
          reported_by_email, resolution_note, resolved_at::text
        from core.worker_app_issue_reports
        where work_date = $1::date and worker_key = $2
        order by reported_at
      `,
      [date, workerId]
    ),
    pool.query(
      `
        select max(source_synced_at)::text as assignment_read_at,
               max(normalized_at)::text as assignment_normalized_at
        from hb.rev1_task_instances
        where assigned_on = $1::date
          and (
            lower(coalesce(worker_email, '')) = lower($2)
            or lower(coalesce(assignee_email, '')) = lower($2)
            or lower(coalesce(worker_name, '')) = lower($3)
          )
      `,
      [date, workerEmail, workerName]
    )
  ]);

  const assignmentIds = new Set(assignmentsResult.rows.map(row => String(row.task_id || "")).filter(Boolean));
  const eventsByTask = new Map();
  for (const row of eventsResult.rows) {
    const taskId = String(row.task_id || "");
    const entries = eventsByTask.get(taskId) || [];
    entries.push(row);
    eventsByTask.set(taskId, entries);
  }
  const timerBlocks = sessionsResult.rows.map(row => {
    const taskId = String(row.task_id || "");
    const taskEvents = eventsByTask.get(taskId) || [];
    const completion = taskEvents.find(event => event.event_type === "complete" && (!row.stopped_at || Date.parse(event.event_timestamp) >= Date.parse(row.stopped_at)));
    const scheduledStop = row.stop_reason === "scheduled_pause";
    return {
      taskId,
      taskName: row.task_name || "Timer session",
      startedAt: row.started_at,
      stoppedAt: row.stopped_at || "",
      durationMinutes: Number(row.duration_minutes || 0),
      matchedAssignment: assignmentIds.has(taskId),
      outcome: completion
        ? "Task completed"
        : scheduledStop
          ? "Stopped automatically for the shop schedule"
          : row.stopped_at
            ? "Timer stopped"
            : "Timer running"
    };
  });
  const timerBlocksByTask = new Map();
  for (const block of timerBlocks) {
    const entries = timerBlocksByTask.get(block.taskId) || [];
    entries.push(block);
    timerBlocksByTask.set(block.taskId, entries);
  }
  const assignments = assignmentsResult.rows.map(row => {
    const taskId = String(row.task_id || "");
    const timerBlocksForTask = timerBlocksByTask.get(taskId) || [];
    const timerMinutes = timerBlocksForTask.reduce((total, block) => total + Number(block.durationMinutes || 0), 0);
    return {
      taskId,
      taskName: row.task_name || "Untitled task",
      completed: Boolean(row.task_completed),
      estimatedMinutes: Math.round(Number(row.allocated_hours || 0) * 60),
      timerMinutes,
      timerBlockCount: timerBlocksForTask.length,
      completedAt: row.asana_completed_at || "",
      unmappedTask: !row.tasks_record_id,
      sourceSystem: row.source_system || "",
      sourceSyncedAt: row.source_synced_at || ""
    };
  });
  const issues = issuesResult.rows.map(row => ({
    type: "issue",
    at: row.reported_at,
    title: row.task_name || "Hawley app issue reported",
    detail: row.detail || row.issue_type,
    status: row.status,
    taskId: row.task_id || "",
    resolvedAt: row.resolved_at || "",
    resolutionNote: row.resolution_note || ""
  }));
  const openIssueCount = issues.filter(issue => ["open", "reviewed"].includes(issue.status)).length;
  const linkedTimerTaskCount = assignments.filter(task => task.timerMinutes > 0).length;
  const unmatchedTimerBlocks = timerBlocks.filter(block => !block.matchedAssignment);
  const unloggedGaps = unloggedScheduledEvidenceGaps(date, timerBlocks).map(gap => ({
    type: "unlogged_gap",
    startedAt: gap.start.toISOString(),
    stoppedAt: gap.end.toISOString(),
    durationMinutes: Math.round((gap.end.getTime() - gap.start.getTime()) / 60000),
    // Completion is shown here only when Hawley has no timer for that task.
    // It is timestamp evidence from Asana, never a substituted time entry.
    completedTasks: assignments
      .filter(task => task.completedAt && task.timerMinutes <= 0)
      .filter(task => {
        const completedAt = new Date(task.completedAt);
        return !Number.isNaN(completedAt.getTime())
          && isoDateInTimeZone(completedAt) === date
          && completedAt >= gap.start
          && completedAt < gap.end;
      })
      .map(task => ({
        taskId: task.taskId,
        taskName: task.taskName,
        completedAt: task.completedAt
      }))
  }));
  const evidenceEntries = [
    ...timerBlocks.map(block => ({ type: "timer", ...block })),
    ...unloggedGaps
  ].sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt));

  return {
    worker: { id: workerId, name: workerName || "Worker", email: workerEmail },
    date,
    confidence: openIssueCount > 0 ? "needs_review" : (assignments.length && linkedTimerTaskCount < assignments.length ? "partial" : (timerBlocks.length ? "recorded" : "no_data")),
    openIssueCount,
    linkedTimerTaskCount,
    assignments,
    sessions: sessionsResult.rows,
    events: eventsResult.rows,
    issues: issuesResult.rows,
    timerBlocks,
    unloggedGaps,
    evidenceEntries,
    unmatchedTimerBlocks,
    freshness: freshnessResult.rows[0] || {}
  };
}

async function cycleDays(date) {
  const dateCalendar = await cycleCalendar("", date);
  const calendarCycle = dateCalendar?.cycle || null;
  const result = await pool.query(
    `
      with selected as (
        select coalesce(
          $2::text,
          (select cycle_name from reporting.hawley_worker_page_assignments where assigned_on = $1::date and cycle_name is not null limit 1),
          (select cycle_name from reporting.hawley_worker_page_assignments where cycle_name is not null order by assigned_on desc limit 1)
        ) as cycle_name
      )
        select
          assigned_on::text,
          coalesce(cycle_name, (select cycle_name from selected), 'Current') as cycle_name,
          count(distinct coalesce(worker_email, worker_name))::int as worker_count,
          count(*)::int as task_count,
          count(*) filter (where completed)::int as completed_task_count,
          count(*) filter (where not completed)::int as open_task_count,
          coalesce(sum(estimated_hours), 0)::numeric as assigned_hours,
          coalesce(sum(estimated_hours) filter (where completed), 0)::numeric as completed_hours,
          coalesce(sum(estimated_hours) filter (where not completed), 0)::numeric as remaining_hours
        from reporting.hawley_worker_page_assignments
        where assigned_on is not null
          and assignment_role = 'assignee'
          and (
            cycle_name = (select cycle_name from selected)
            or (select cycle_name from selected) is null
          )
        group by assigned_on, cycle_name
        order by assigned_on
      `,
    [date, calendarCycle]
  );

  const selectedRow = result.rows.find(row => row.assigned_on === date) || result.rows.find(row => row.cycle_name);
  const calendar = dateCalendar || await cycleCalendar(formatCycleName(selectedRow?.cycle_name), date);
  return buildCycleDaysFromRows(result.rows, date, calendar);
}

async function dailyTrackerSnapshots() {
  const result = await pool.query(
    `
      select
        gid,
        name,
        completed,
        due_on::text,
        permalink_url,
        custom_fields_json,
        raw_json,
        synced_at::text
      from raw.asana_tasks
      where project_gid = $1
      order by due_on desc nulls last, name
    `,
    [DAILY_TRACKER_PROJECT_ID]
  );

  return result.rows
    .map(normalizeTrackerSnapshot)
    .filter(snapshot => !snapshot.archivedSection);
}

async function workerDailyActualRows(date) {
  const result = await pool.query(
    `
      select
        worker_daily_actual_id::text as record_id,
        source_synced_at::text,
        jsonb_build_object(
          'Work Date', work_date::text,
          'Worker Key', worker_key,
          'Worker Name', worker_name,
          'Worker Email', worker_email,
          'Asana Task GID', asana_task_gid,
          'Task Name', task_name,
          'Task URL', task_url,
          'VIN', vin,
          'Cycle', cycle_label,
          'Phase', phase_label,
          'Assigned Hours', assigned_hours,
          'Allocated Hours', allocated_hours,
          'Actual Minutes', actual_minutes,
          'Timer Minutes', timer_minutes,
          'Timer Started At', fields_json ->> 'Timer Started At',
          'Asana Posted Minutes', asana_posted_minutes,
          'Source', source_label,
          'Completed?', completed,
          'Completion Pending?', fields_json ->> 'Completion Pending?',
          'Time Entry Created?', fields_json ->> 'Time Entry Created?',
          'Daily Summary?', daily_summary,
          'Daily Available Minutes', daily_available_minutes,
          'Daily Logged Minutes', daily_logged_minutes,
          'Daily Efficiency Percent', daily_efficiency_percent
        ) as fields_json
      from hb.worker_daily_task_actuals
      where work_date = $1::date
        and source_system = $2
      order by
        worker_name nulls last,
        task_name nulls last
    `,
    [date, LIVE_WORKER_SOURCE]
  );

  return result.rows.map(normalizeWorkerDailyActual);
}

function actualLoggedMinutesFromRaw(row) {
  return Math.max(Number(row.actual_minutes || 0), Number(row.timer_minutes || 0));
}

function summarizeTaskActualHistory(rows) {
  const byDate = new Map();
  const workerIds = new Set();
  let totalMinutes = 0;

  for (const row of rows || []) {
    const loggedMinutes = actualLoggedMinutesFromRaw(row);
    if (loggedMinutes <= 0) continue;
    const date = row.work_date || "";
    const workerId = row.worker_key || slugifyWorker({
      workerEmail: row.worker_email,
      workerName: row.worker_name
    });
    if (workerId) workerIds.add(workerId);
    totalMinutes += loggedMinutes;
    byDate.set(date, (byDate.get(date) || 0) + loggedMinutes);
  }

  const dates = Array.from(byDate.entries())
    .map(([date, minutes]) => ({ date, minutes }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    totalMinutes,
    totalHours: round(totalMinutes / 60),
    dateCount: dates.length,
    workerCount: workerIds.size,
    firstDate: dates[0]?.date || "",
    lastDate: dates[dates.length - 1]?.date || "",
    dates
  };
}

async function attachWorkerTaskActualHistory(workers) {
  const taskIds = Array.from(new Set(
    (workers || [])
      .flatMap(worker => (worker.tasks || []).map(task => String(task.id || task.asanaTaskGid || "")))
      .filter(id => /^\d+$/.test(id))
  ));
  if (!taskIds.length) return;

  const result = await pool.query(
    `
      select
        worker_key,
        worker_name,
        worker_email,
        asana_task_gid,
        task_name,
        work_date::text,
        actual_minutes,
        timer_minutes,
        asana_posted_minutes,
        completed,
        source_label,
        source_synced_at::text
      from hb.worker_daily_task_actuals
      where asana_task_gid = any($1::text[])
        and not daily_summary
        and source_system = $2
      order by
        asana_task_gid,
        work_date,
        worker_name nulls last
    `,
    [taskIds, LIVE_WORKER_SOURCE]
  );

  const byTask = new Map();
  const byTaskWorker = new Map();
  for (const row of result.rows) {
    const taskId = String(row.asana_task_gid || "");
    if (!taskId) continue;
    const workerId = row.worker_key || slugifyWorker({
      workerEmail: row.worker_email,
      workerName: row.worker_name
    });
    if (!byTask.has(taskId)) byTask.set(taskId, []);
    byTask.get(taskId).push(row);
    const taskWorkerKey = `${taskId}::${workerId}`;
    if (!byTaskWorker.has(taskWorkerKey)) byTaskWorker.set(taskWorkerKey, []);
    byTaskWorker.get(taskWorkerKey).push(row);
  }

  for (const worker of workers || []) {
    for (const task of worker.tasks || []) {
      const taskId = String(task.id || task.asanaTaskGid || "");
      if (!taskId) continue;
      const workerHistory = summarizeTaskActualHistory(byTaskWorker.get(`${taskId}::${worker.id}`) || []);
      const teamHistory = summarizeTaskActualHistory(byTask.get(taskId) || []);
      task.actualHistory = workerHistory;
      task.teamActualHistory = teamHistory;
      task.actualTimeAllDatesMinutes = workerHistory.totalMinutes;
      task.teamActualTimeAllDatesMinutes = teamHistory.totalMinutes;
      task.actualHistoryDateCount = workerHistory.dateCount;
      task.teamActualHistoryDateCount = teamHistory.dateCount;
      task.teamActualWorkerCount = teamHistory.workerCount;
      task.actualHistoryCoverage = workerHistory.dateCount
        ? `${workerHistory.firstDate}${workerHistory.lastDate && workerHistory.lastDate !== workerHistory.firstDate ? ` to ${workerHistory.lastDate}` : ""}`
        : "";
      task.teamActualHistoryCoverage = teamHistory.dateCount
        ? `${teamHistory.firstDate}${teamHistory.lastDate && teamHistory.lastDate !== teamHistory.firstDate ? ` to ${teamHistory.lastDate}` : ""}`
        : "";
    }
  }
}

function cncMachineRunPayload(row, now = new Date()) {
  const startedAt = new Date(row.started_at);
  const stoppedAt = row.stopped_at ? new Date(row.stopped_at) : null;
  const elapsedMinutes = stoppedAt
    ? Math.max(0, (stoppedAt.getTime() - startedAt.getTime()) / 60000)
    : Math.max(0, (now.getTime() - startedAt.getTime()) / 60000);
  const expectedMinutes = Number(row.expected_runtime_minutes || 0);
  const alertAfterMinutes = Number(row.alert_after_minutes || 0);
  const running = row.status === "running";
  const overrun = running && elapsedMinutes >= alertAfterMinutes;
  return {
    id: row.machine_run_key,
    workerId: row.worker_key,
    workerName: row.worker_name || "",
    taskId: row.asana_task_gid,
    taskName: row.task_name,
    programKey: row.program_key,
    programName: row.program_name,
    machineKey: row.machine_key,
    expectedMinutes,
    alertAfterMinutes,
    startedAt: row.started_at,
    stoppedAt: row.stopped_at || "",
    elapsedMinutes: Math.round(elapsedMinutes),
    actualWindowMinutes: Number(row.actual_window_minutes ?? row.machine_runtime_minutes ?? elapsedMinutes) || 0,
    creditedMachineMinutes: Number(row.credited_machine_minutes ?? Math.min(elapsedMinutes, expectedMinutes)) || 0,
    derivedManualMinutes: Number(row.derived_manual_minutes || 0),
    status: row.status,
    overrun
  };
}

async function attachCncMachineRunData(workers, date) {
  const enabledWorkers = (workers || []).filter(isCncParallelOperator);
  if (!enabledWorkers.length) {
    return { enabled: false, maxActiveRuns: CNC_PARALLEL_MAX_ACTIVE_RUNS, machineCount: CNC_MACHINE_COUNT, activeRuns: [], alerts: [] };
  }

  const [profilesResult, activeRunsResult, todayRunsResult] = await Promise.all([
    pool.query(`
      select
        program_key,
        program_name,
        completed_run_count,
        estimated_runtime_minutes,
        confidence
      from hb.cnc_program_runtime_profiles
      where estimated_runtime_minutes is not null
      order by program_name
    `),
    pool.query(`
      select
        machine_run_key,
        worker_key,
        worker_name,
        asana_task_gid,
        task_name,
        program_key,
        program_name,
        machine_key,
        expected_runtime_minutes,
        alert_after_minutes,
        started_at,
        stopped_at,
        machine_runtime_minutes,
        actual_window_minutes,
        credited_machine_minutes,
        derived_manual_minutes,
        status
      from core.cnc_machine_runs
      where work_date = $1::date
        and status = 'running'
      order by started_at
    `, [date]),
    pool.query(`
      select
        machine_run_key,
        worker_key,
        worker_name,
        asana_task_gid,
        task_name,
        program_key,
        program_name,
        machine_key,
        expected_runtime_minutes,
        alert_after_minutes,
        started_at,
        stopped_at,
        machine_runtime_minutes,
        actual_window_minutes,
        credited_machine_minutes,
        derived_manual_minutes,
        status
      from core.cnc_machine_runs
      where work_date = $1::date
      order by started_at
    `, [date])
  ]);
  const profilesByKey = new Map(profilesResult.rows.map(row => [row.program_key, {
    programKey: row.program_key,
    programName: row.program_name,
    completedRunCount: Number(row.completed_run_count || 0),
    estimatedMinutes: Number(row.estimated_runtime_minutes || 0),
    confidence: row.confidence || ""
  }]));
  const activeRuns = activeRunsResult.rows.map(row => cncMachineRunPayload(row));
  const todayRuns = todayRunsResult.rows.map(row => cncMachineRunPayload(row));
  const activeRunsByTask = new Map();
  const stoppedRunsByTask = new Map();
  for (const run of activeRuns) {
    const key = `${run.workerId}::${run.taskId}`;
    if (!activeRunsByTask.has(key)) activeRunsByTask.set(key, []);
    activeRunsByTask.get(key).push(run);
  }
  for (const run of todayRuns) {
    if (run.status === "running") continue;
    const key = `${run.workerId}::${run.taskId}`;
    if (!stoppedRunsByTask.has(key)) stoppedRunsByTask.set(key, []);
    stoppedRunsByTask.get(key).push(run);
  }

  for (const worker of enabledWorkers) {
    for (const task of worker.tasks || []) {
      if (!isCncProgramTask(task)) continue;
      const profile = profilesByKey.get(cncProgramKey(task.title));
      if (!profile) continue;
      const taskRuns = activeRunsByTask.get(`${worker.id}::${task.id}`) || [];
      const stoppedRuns = stoppedRunsByTask.get(`${worker.id}::${task.id}`) || [];
      task.cncMachine = {
        enabled: true,
        programKey: profile.programKey,
        programName: profile.programName,
        expectedMinutes: profile.estimatedMinutes,
        completedRunCount: profile.completedRunCount,
        confidence: profile.confidence,
        activeRuns: taskRuns,
        stoppedRunCount: stoppedRuns.length,
        latestStoppedRun: stoppedRuns[stoppedRuns.length - 1] || null,
        canStart: !task.completed && !taskRuns.length
      };
    }
  }

  const alerts = activeRuns.filter(run => run.overrun);
  const closedRuns = todayRuns.filter(run => run.status !== "running");
  const firstStartedAt = todayRuns.length ? Math.min(...todayRuns.map(run => new Date(run.startedAt).getTime())) : 0;
  const latestEndpointAt = todayRuns.length ? Math.max(...todayRuns.map(run => new Date(run.stoppedAt || new Date()).getTime())) : 0;
  const elapsedSpanMinutes = firstStartedAt && latestEndpointAt
    ? Math.max(0, Math.round((latestEndpointAt - firstStartedAt) / 60000))
    : 0;
  const creditedMachineMinutes = Math.round(todayRuns.reduce((sum, run) => sum + Number(run.creditedMachineMinutes || 0), 0));
  const observedWindowMinutes = Math.round(todayRuns.reduce((sum, run) => sum + Number(run.actualWindowMinutes || run.elapsedMinutes || 0), 0));
  const machineAvailableMinutes = elapsedSpanMinutes * CNC_MACHINE_COUNT;
  return {
    enabled: true,
    maxActiveRuns: CNC_PARALLEL_MAX_ACTIVE_RUNS,
    machineCount: CNC_MACHINE_COUNT,
    activeRuns,
    alerts,
    utilization: {
      runCount: todayRuns.length,
      completedRunCount: closedRuns.length,
      creditedMachineMinutes,
      observedWindowMinutes,
      elapsedSpanMinutes,
      machineAvailableMinutes,
      machineEquivalentMinutes: Math.round(creditedMachineMinutes / CNC_MACHINE_COUNT),
      percent: machineAvailableMinutes ? Math.round((creditedMachineMinutes / machineAvailableMinutes) * 100) : 0
    }
  };
}

async function dailyAssignmentsPayload(url, authActor = null) {
  const date = url.searchParams.get("date") || todayIso();
  let requestedEmployee = url.searchParams.get("employee") || "";
  if (APP_AUTH_ACTIVE) {
    if (!authActor) throw actionError("Sign in to Hawley to load assignments.", 401, { code: "AUTH_REQUIRED" });
    if (!actorIsManager(authActor)) {
      const requestedWorker = requestedEmployee ? canonicalWorkerIdForWrites(requestedEmployee) : authActor.workerKey;
      if (requestedWorker && requestedWorker !== authActor.workerKey) {
        throw actionError("This login is not allowed to load that worker page.", 403, { code: "WORKER_ACCESS_DENIED" });
      }
      requestedEmployee = authActor.workerKey;
    }
  }
  const employee = requestedEmployee ? canonicalWorkerIdForWrites(requestedEmployee) : "";
  const includeNoWork = INCLUDE_NO_WORK_WORKERS || booleanQuery(url.searchParams.get("includeNoWork"));
  if (!isIsoDate(date)) {
    const error = new Error("Date must be YYYY-MM-DD.");
    error.statusCode = 400;
    throw error;
  }

  await reconcileLiveScheduleForCurrentDate(date);

  const [rows, configuredRows, latestRuns, latestDate, trackerSnapshots, actualRows] = await Promise.all([
    sharedWorkerAssignmentRows(date),
    configuredWorkers(),
    latestImportRuns(),
    latestAssignmentDate(),
    USE_DAT_SNAPSHOTS ? dailyTrackerSnapshots() : Promise.resolve([]),
    workerDailyActualRows(date)
  ]);
  const selectedTrackerSnapshots = trackerSnapshots.filter(snapshot => snapshot.trackerDate === date);
  const hasTrackerSnapshot = selectedTrackerSnapshots.some(snapshot => snapshot.trackerType === "Worker" || snapshot.trackerType === "Line Overview");
  const useTrackerSnapshot = USE_DAT_SNAPSHOTS && hasTrackerSnapshot;
  const latestTrackerSnapshotDate = latestActiveTrackerDate(trackerSnapshots);

  let allWorkers;
  let lineOverview;
  let cycleDayPayload;

  if (useTrackerSnapshot) {
    allWorkers = ensureConfiguredSnapshotWorkers(
      selectedTrackerSnapshots
        .filter(snapshot => snapshot.trackerType === "Worker")
        .map(snapshotToWorker)
        .reduce(mergeWorkerSnapshot, []),
      configuredRows
    );
    await enrichSnapshotWorkersFromRaw(allWorkers);
    allWorkers = ensureLivePilotWorkers(allWorkers);
    applyWorkerDailyActualRows(allWorkers, actualRows);
    allWorkers = ensureLivePilotWorkers(allWorkers);
    if (!employee) {
      const calendar = await cycleCalendar(selectedCycleFromTrackerSnapshots(trackerSnapshots, date), date);
      cycleDayPayload = buildCycleDaysFromTrackerSnapshots(trackerSnapshots, date, calendar);
    }
    lineOverview = selectedTrackerSnapshots.find(snapshot => snapshot.trackerType === "Line Overview");
  } else {
    allWorkers = mergeConfiguredWorkers(buildWorkers(rows), configuredRows);
    allWorkers = ensureLivePilotWorkers(allWorkers);
    applyWorkerDailyActualRows(allWorkers, actualRows);
    allWorkers = ensureLivePilotWorkers(allWorkers);
    cycleDayPayload = employee ? null : await reportingNavigation(date);
  }

  const workers = visibleWorkersForRequest(allWorkers, employee, includeNoWork);
  await attachWorkerTaskActualHistory(workers);
  // This is also reconciled by the server-side watcher.  Using the unfiltered
  // set here keeps an employee-detail visit from limiting automatic studies to
  // only the worker currently on screen.
  await ensureAutomaticBendingStudies(allWorkers, date);
  await attachWorkerTaskTimeStudies(workers, date);
  const cncMachine = await attachCncMachineRunData(workers, date);
  await attachTaskComments(workers, { refresh: Boolean(employee) && date === todayIso() });
  const managerLineOverview = employee
    ? null
    : lineOverview
      ? snapshotToLineOverview(lineOverview)
      : buildLineOverview(workers, date, latestRuns);

  if (managerLineOverview && cycleDayPayload?.cycle) {
    managerLineOverview.cycle = cycleDayPayload.cycle;
  }

  const dataQualityFlags = dataQualityFlagsForWorkers(workers);

  return {
    ok: true,
    source: "hawley-brain",
    mode: useTrackerSnapshot ? "hawley-dat-snapshot-fallback" : "hawley-read-model",
    date,
    employee: employee || null,
    includeNoWork,
    project: {
      id: DAILY_TRACKER_PROJECT_ID,
      name: "Hawley Worker App",
      url: ""
    },
    lineOverview: managerLineOverview,
    managerSignals: employee ? null : buildManagerSignals(workers),
    cncMachine,
    dataQuality: {
      maxProductiveMinutes: SHOP_DAILY_AVAILABLE_MINUTES,
      overCapacityCount: dataQualityFlags.length,
      flags: dataQualityFlags
    },
    cycleDays: cycleDayPayload,
    latestTrackerDate: useTrackerSnapshot ? latestTrackerSnapshotDate || latestDate : latestDate,
    workers,
    latestRuns,
    refreshedAt: new Date().toISOString()
  };
}

function actionError(message, statusCode = 400, details = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  Object.assign(error, details);
  return error;
}

function isFabPhase(value) {
  const phase = String(value || "")
    .trim()
    .replace(/[–—]/g, "-")
    .replace(/s+/g, " ")
    .toUpperCase();
  return /^FAB(?:\s*-?\s*(?:A|B|1|2|3|1-3))?$/.test(phase);
}

function isFabBendingTask(task) {
  return isFabPhase(task?.phase) || (!task?.phase && isFabPhase(task?.workArea));
}

async function ensureAutomaticBendingStudies(workers, date) {
  // Automatic studies are readiness controls for the active workday.  They
  // must never manufacture historical observations, nor pre-stage a future
  // day before the assignment is live.
  if (!isIsoDate(date) || date !== todayIso()) return 0;
  const candidates = (workers || []).flatMap(worker => (worker.tasks || [])
    .filter(task => task.hasBending && isFabBendingTask(task) && !task.completed && task.id)
    .map(task => ({ worker, task })));
  if (!candidates.length) return 0;

  const client = await writePool.connect();
  try {
    const inserted = await client.query(
      `
        insert into core.task_time_studies (
          study_key, worker_key, worker_name, worker_email, asana_task_gid,
          task_instance_id, task_name, phase_key, phase_name, work_date, label,
          auto_rule_key, source_payload
        )
        select
          candidate.study_key,
          candidate.worker_key,
          candidate.worker_name,
          candidate.worker_email,
          candidate.asana_task_gid,
          candidate.task_instance_id,
          candidate.task_name,
          candidate.phase_key,
          candidate.phase_name,
          $1::date,
          $2,
          $3,
          candidate.source_payload::jsonb
        from unnest(
          $4::text[], $5::text[], $6::text[], $7::text[], $8::text[],
          $9::bigint[], $10::text[], $11::text[], $12::text[], $13::text[]
        ) as candidate(
          study_key, worker_key, worker_name, worker_email, asana_task_gid,
          task_instance_id, task_name, phase_key, phase_name, source_payload
        )
        where not exists (
          select 1
          from core.task_time_studies active_study
          where active_study.worker_key = candidate.worker_key
            and active_study.asana_task_gid = candidate.asana_task_gid
            and active_study.work_date = $1::date
            and active_study.is_active
        )
          and not exists (
            select 1
            from core.task_time_studies prior_automatic_study
            where prior_automatic_study.worker_key = candidate.worker_key
              and prior_automatic_study.asana_task_gid = candidate.asana_task_gid
              and prior_automatic_study.work_date = $1::date
              and prior_automatic_study.auto_rule_key = $3
        )
        on conflict (worker_key, work_date, asana_task_gid) where is_active do nothing
        returning task_time_study_id
      `,
      [
        date,
        AUTOMATIC_BENDING_STUDY_LABEL,
        AUTOMATIC_BENDING_STUDY_RULE_KEY,
        candidates.map(({ worker, task }) => `study:${crypto.randomUUID()}`),
        candidates.map(({ worker }) => worker.id),
        candidates.map(({ worker }) => worker.name || ""),
        candidates.map(({ worker }) => worker.email || ""),
        candidates.map(({ task }) => String(task.id)),
        candidates.map(({ task }) => {
          const taskInstanceId = Number(task.taskInstanceId);
          return Number.isInteger(taskInstanceId) && taskInstanceId > 0 ? taskInstanceId : null;
        }),
        candidates.map(({ task }) => task.title || ""),
        candidates.map(({ task }) => phaseKeyForTask(task) || ""),
        candidates.map(({ task }) => phaseNameForTask(task) || ""),
        candidates.map(({ worker, task }) => JSON.stringify({
          createdFrom: "airtable_task_template_flag",
          ruleKey: AUTOMATIC_BENDING_STUDY_RULE_KEY,
          sourceField: "Has Bending?",
          sourceValue: true,
          workerKey: worker.id,
          asanaTaskGid: String(task.id)
        }))
      ]
    );
    return inserted.rowCount || 0;
  } finally {
    client.release();
  }
}

async function deactivateNonFabAutomaticBendingStudies() {
  const client = await writePool.connect();
  try {
    const result = await client.query(
      `
        select task_time_study_id, worker_key, asana_task_gid, work_date::text as work_date,
               coalesce(phase_key, '') as phase_key, coalesce(phase_name, '') as phase_name
        from core.task_time_studies
        where is_active
          and auto_rule_key = $1
      `,
      [AUTOMATIC_BENDING_STUDY_RULE_KEY]
    );
    const incorrect = result.rows.filter(study => !isFabPhase(study.phase_key) && !isFabPhase(study.phase_name));
    for (const study of incorrect) {
      await client.query("begin");
      try {
        const stoppedAt = effectiveScheduledStopDate(new Date(), study.work_date) || new Date();
        await closeActiveTimeStudyLaps(
          client,
          study.worker_key,
          study.asana_task_gid,
          study.work_date,
          stoppedAt,
          "template_rule_scope_corrected_non_fab",
          null
        );
        await client.query(
          `
            update core.task_time_studies
            set is_active = false,
                ended_at = $2::timestamptz,
                ended_reason = 'template_rule_scope_corrected_non_fab',
                updated_at = now()
            where task_time_study_id = $1
              and is_active
          `,
          [study.task_time_study_id, stoppedAt.toISOString()]
        );
        await client.query("commit");
      } catch (error) {
        await client.query("rollback").catch(() => {});
        throw error;
      }
    }
    return { deactivated: incorrect.length };
  } finally {
    client.release();
  }
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      throw actionError("Request body is too large.", 413);
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw actionError("Request body must be valid JSON.", 400);
  }
}

function accountRoleForEmail(email, fallback = "worker") {
  const normalized = normalizeEmail(email);
  if (APP_AUTH_ADMIN_EMAILS.has(normalized)) return "admin";
  if (APP_AUTH_MANAGER_EMAILS.has(normalized)) return "manager";
  return fallback;
}

function appAuthBaseStatus(user = null) {
  return {
    installed: true,
    active: APP_AUTH_ACTIVE,
    sessionRequired: APP_AUTH_ACTIVE,
    authenticated: Boolean(user),
    user,
    cookieName: APP_AUTH_COOKIE_NAME,
    persistentSessions: APP_AUTH_PERSISTENT_SESSIONS,
    sessionTtlHours: authSessionTtlSeconds() / 3600,
    rosterSeedOnStart: APP_AUTH_SEED_ROSTER_ON_START,
    bootstrapEnabled: APP_AUTH_BOOTSTRAP_ENABLED,
    managerEmailsConfigured: APP_AUTH_MANAGER_EMAILS.size,
    adminEmailsConfigured: APP_AUTH_ADMIN_EMAILS.size,
    runtime: { ...authRuntimeState }
  };
}

function authStatusPayload(user = null) {
  return {
    writePinRequired: false,
    mode: WORKER_WRITES_ENABLED ? "hawley-live-worker-writes" : "hawley-read-only-pilot",
    workerWritesEnabled: WORKER_WRITES_ENABLED,
    workerWritesAll: WORKER_WRITES_ALL,
    managerControlEnabled: WORKER_WRITES_ENABLED,
    transitionReviewsEnabled: TRANSITION_REVIEWS_ENABLED,
    writeWorkerIds: workerWriteIds(),
    writeWorkerNames: WORKER_WRITES_ENABLED && !WORKER_WRITES_ALL ? [JACOB_R_WORKER_NAME] : [],
    liveWriteScope: WORKER_WRITES_ALL
      ? "timer rows in Hawley plus Asana completion for assigned worker tasks"
      : "timer rows in Hawley plus Asana completion for approved pilot workers only",
    accountAuth: appAuthBaseStatus(user)
  };
}

function authSessionTtlSeconds() {
  if (APP_AUTH_PERSISTENT_SESSIONS) return Math.round(APP_AUTH_PERSISTENT_SESSION_DAYS * 24 * 60 * 60);
  const hours = Number.isFinite(APP_AUTH_SESSION_TTL_HOURS) && APP_AUTH_SESSION_TTL_HOURS > 0
    ? APP_AUTH_SESSION_TTL_HOURS
    : 12;
  return Math.round(hours * 60 * 60);
}

async function attachWorkerTaskTimeStudies(workers, date) {
  const workerKeys = [...new Set((workers || []).map(worker => String(worker.id || "")).filter(Boolean))];
  const taskIds = [...new Set((workers || []).flatMap(worker => (worker.tasks || []).map(task => String(task.id || "")).filter(Boolean)))];
  if (!workerKeys.length || !taskIds.length || !isIsoDate(date)) return;

  const result = await pool.query(
    `
      select
        studies.task_time_study_id,
        studies.study_key,
        studies.worker_key,
        studies.asana_task_gid,
        studies.label,
        studies.created_at,
        laps.started_at as active_lap_started_at,
        coalesce(summary.total_minutes, 0)::integer as total_minutes
      from core.task_time_studies studies
      left join lateral (
        select started_at
        from core.task_time_study_laps
        where task_time_study_id = studies.task_time_study_id
          and stopped_at is null
        limit 1
      ) laps on true
      left join lateral (
        select sum(coalesce(duration_minutes, 0))::integer as total_minutes
        from core.task_time_study_laps
        where task_time_study_id = studies.task_time_study_id
      ) summary on true
      where studies.is_active
        and studies.work_date = $1::date
        and studies.worker_key = any($2::text[])
        and studies.asana_task_gid = any($3::text[])
    `,
    [date, workerKeys, taskIds]
  );
  const byTask = new Map(result.rows.map(row => [`${row.worker_key}::${row.asana_task_gid}`, row]));
  for (const worker of workers || []) {
    for (const task of worker.tasks || []) {
      const row = byTask.get(`${worker.id}::${task.id}`);
      task.timeStudy = row ? {
        id: row.study_key,
        label: row.label,
        totalMinutes: Number(row.total_minutes || 0),
        activeLapStartedAt: row.active_lap_started_at || "",
        createdAt: row.created_at || ""
      } : null;
    }
  }
}

function shopWorkdayFractions(now = new Date()) {
  const parts = timeZoneParts(now, SHOP_TIME_ZONE);
  const currentMinute = (parts.hour * 60) + parts.minute + ((parts.second || 0) / 60);
  const elapsedMinutes = SHOP_WORK_WINDOWS.reduce((sum, window) => {
    const start = clockToMinutes(window.start);
    const end = clockToMinutes(window.end);
    return sum + Math.max(0, Math.min(currentMinute, end) - start);
  }, 0);
  const elapsed = Math.max(0, Math.min(1, elapsedMinutes / SHOP_DAILY_AVAILABLE_MINUTES));
  return { elapsed, remaining: 1 - elapsed };
}

async function refreshWorkerTaskCapabilities() {
  if (!syncDatabaseConfigured()) return null;
  const client = new pg.Client(getDatabaseConfig({ useSyncUrl: true }));
  await client.connect();
  try {
    const result = await client.query("select core.refresh_worker_task_capabilities() as summary");
    const summary = result.rows[0]?.summary || {};
    console.log("[hawley-capabilities]", JSON.stringify(summary));
    return summary;
  } finally {
    await client.end();
  }
}

function refreshedAuthCookieHeaders(req, user) {
  if (!APP_AUTH_PERSISTENT_SESSIONS || !user) return {};
  const token = parseCookies(req)[APP_AUTH_COOKIE_NAME];
  if (!token) return {};
  return {
    "Set-Cookie": cookieHeader(APP_AUTH_COOKIE_NAME, token, { maxAge: authSessionTtlSeconds() })
  };
}

function sessionTokenHash(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const key = await scryptAsync(String(password || ""), salt, 64);
  return `scrypt$1$${salt}$${Buffer.from(key).toString("hex")}`;
}

async function verifyPassword(password, storedHash) {
  const [scheme, version, salt, keyHex] = String(storedHash || "").split("$");
  if (scheme !== "scrypt" || version !== "1" || !salt || !keyHex) return false;
  const expected = Buffer.from(keyHex, "hex");
  const actual = Buffer.from(await scryptAsync(String(password || ""), salt, expected.length));
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function authUserPayload(row) {
  if (!row) return null;
  return {
    id: Number(row.app_user_id || 0),
    username: row.username || "",
    displayName: row.display_name || row.worker_name || row.username || "",
    email: row.email || row.worker_email || "",
    role: row.role || "worker",
    active: Boolean(row.active),
    workerKey: row.worker_key || "",
    workerName: row.worker_name || "",
    workerEmail: row.worker_email || "",
    temporaryPassword: Boolean(row.temporary_password)
  };
}

function actorIsManager(actor) {
  return Boolean(actor && ["manager", "admin"].includes(actor.role));
}

function actorIsAdmin(actor) {
  return Boolean(actor && actor.role === "admin");
}

function authActorSummary(actor) {
  if (!actor) return null;
  return {
    appUserId: actor.id,
    username: actor.username,
    displayName: actor.displayName,
    email: actor.email,
    role: actor.role,
    workerKey: actor.workerKey,
    workerName: actor.workerName,
    workerEmail: actor.workerEmail
  };
}

function actorAuditPayload(actor, actingForWorkerKey = "") {
  const summary = authActorSummary(actor);
  if (!summary) return {};
  return {
    authActor: summary,
    authActingForWorkerKey: actingForWorkerKey || "",
    authActingForAnotherWorker: Boolean(actingForWorkerKey && actingForWorkerKey !== summary.workerKey)
  };
}

async function recordAuthEvent(client, eventType, details = {}) {
  await client.query(
    `
      insert into core.app_auth_events (
        event_type,
        app_user_id,
        username,
        worker_key,
        role,
        success,
        reason,
        ip_address,
        user_agent,
        payload
      )
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
    `,
    [
      eventType,
      details.user?.id || details.appUserId || null,
      details.username || details.user?.username || null,
      details.user?.workerKey || null,
      details.user?.role || null,
      Boolean(details.success),
      details.reason || null,
      details.ipAddress || null,
      details.userAgent || null,
      JSON.stringify(details.payload || {})
    ]
  );
}

async function prepareAuthClient(client) {
  await client.query("set statement_timeout = 5000");
}

async function releaseAuthClient(client) {
  try {
    await client.query("reset statement_timeout");
    client.release();
  } catch (error) {
    // A pooled connection with auth-only session settings must never be reused.
    client.release(error);
  }
}

async function seedInactiveAuthUsersFromWorkForce() {
  if (!APP_AUTH_SEED_ROSTER_ON_START || !syncDatabaseConfigured()) return;
  const client = new pg.Client(getDatabaseConfig({ useSyncUrl: true }));
  await client.connect();
  try {
    await client.query(
      `
        insert into core.app_users (
          username,
          display_name,
          email,
          worker_key,
          worker_name,
          worker_email,
          role,
          active,
          source_system,
          source_synced_at
        )
        select
          lower(nullif(worker_email, '')) as username,
          worker_name,
          lower(nullif(worker_email, '')) as email,
          'asana-' || trim(both '-' from regexp_replace(
            case
              when lower(nullif(worker_email, '')) like 'asana+%' then substring(lower(nullif(worker_email, '')) from 7)
              else lower(nullif(worker_email, ''))
            end,
            '[^a-z0-9]+',
            '-',
            'g'
          )) as worker_key,
          worker_name,
          lower(nullif(worker_email, '')) as worker_email,
          'worker',
          false,
          'hawley_work_force',
          source_synced_at
        from (
          select distinct on (lower(nullif(worker_email, ''))) *
          from hb.work_force
          where actively_employed
            and nullif(worker_email, '') is not null
          order by lower(nullif(worker_email, '')), source_synced_at desc nulls last, worker_name
        ) workforce
        on conflict (username) do update set
          display_name = excluded.display_name,
          email = excluded.email,
          worker_key = excluded.worker_key,
          worker_name = excluded.worker_name,
          worker_email = excluded.worker_email,
          source_system = excluded.source_system,
          source_synced_at = excluded.source_synced_at,
          updated_at = now()
      `
    );

    for (const email of new Set([...APP_AUTH_MANAGER_EMAILS, ...APP_AUTH_ADMIN_EMAILS])) {
      await client.query(
        `
          update core.app_users
          set role = $2, updated_at = now()
          where username = $1
        `,
        [email, accountRoleForEmail(email)]
      );
    }
  } catch (error) {
    console.warn(`Hawley auth roster seed skipped: ${error.message}`);
  } finally {
    await client.end();
  }
}

async function applyBootstrapAdminUser() {
  if (!APP_AUTH_BOOTSTRAP_ENABLED) return;
  if (!APP_AUTH_BOOTSTRAP_EMAIL || !APP_AUTH_BOOTSTRAP_PASSWORD) {
    console.warn("Hawley auth bootstrap skipped: missing HAWLEY_AUTH_BOOTSTRAP_EMAIL or HAWLEY_AUTH_BOOTSTRAP_PASSWORD.");
    return;
  }

  const client = new pg.Client(getDatabaseConfig({ useSyncUrl: true }));
  await client.connect();
  try {
    const passwordHash = await hashPassword(APP_AUTH_BOOTSTRAP_PASSWORD);
    await client.query(
      `
        insert into core.app_users (
          username,
          display_name,
          email,
          worker_key,
          worker_name,
          worker_email,
          role,
          active,
          password_hash,
          password_set_at,
          temporary_password,
          source_system
        )
        select
          $1,
          coalesce(worker_name, $1),
          $1,
          coalesce('asana-' || trim(both '-' from regexp_replace(
            case
              when lower(nullif(worker_email, '')) like 'asana+%' then substring(lower(nullif(worker_email, '')) from 7)
              else lower(nullif(worker_email, ''))
            end,
            '[^a-z0-9]+',
            '-',
            'g'
          )), ''),
          worker_name,
          lower(worker_email),
          'admin',
          true,
          $2,
          now(),
          true,
          'hawley_auth_bootstrap'
        from (select * from hb.work_force where lower(worker_email) = $1 limit 1) wf
        right join (select 1) one on true
        on conflict (username) do update set
          role = 'admin',
          active = true,
          password_hash = excluded.password_hash,
          password_set_at = now(),
          temporary_password = true,
          updated_at = now()
      `,
      [APP_AUTH_BOOTSTRAP_EMAIL, passwordHash]
    );
    console.log("Hawley auth bootstrap admin user verified.");
  } catch (error) {
    console.warn(`Hawley auth bootstrap skipped: ${error.message}`);
  } finally {
    await client.end();
  }
}

async function authActorFromRequest(req) {
  if (!APP_AUTH_ACTIVE) return null;
  const token = parseCookies(req)[APP_AUTH_COOKIE_NAME];
  if (!token) return null;
  const tokenHash = sessionTokenHash(token);
  authRuntimeState.lastSessionCheckAt = new Date().toISOString();
  authRuntimeState.lastSessionCheckStep = "connect";
  authRuntimeState.lastSessionCheckError = "";
  const client = await pool.connect();
  try {
    await prepareAuthClient(client);
    authRuntimeState.lastSessionCheckStep = "select_session";
    const result = await client.query(
      `
        select
          users.*
        from core.app_sessions sessions
        join core.app_users users on users.app_user_id = sessions.app_user_id
        where sessions.session_token_hash = $1
          and sessions.revoked_at is null
          and sessions.expires_at > now()
          and users.active
        limit 1
      `,
      [tokenHash]
    );
    if (!result.rows[0]) return null;
    authRuntimeState.lastSessionCheckStep = "touch_session";
    await client.query(
      `
        update core.app_sessions
        set last_seen_at = now(),
            expires_at = case
              when $2::boolean then now() + ($3::int * interval '1 second')
              else expires_at
            end
        where session_token_hash = $1
      `,
      [tokenHash, APP_AUTH_PERSISTENT_SESSIONS, authSessionTtlSeconds()]
    );
    authRuntimeState.lastSessionCheckStep = "ok";
    return authUserPayload(result.rows[0]);
  } catch (error) {
    authRuntimeState.lastSessionCheckError = error.message || String(error);
    throw error;
  } finally {
    await releaseAuthClient(client);
  }
}

async function requireAuthActor(req) {
  const actor = await authActorFromRequest(req);
  if (!actor) throw actionError("Sign in to Hawley to continue.", 401, { code: "AUTH_REQUIRED" });
  return actor;
}

function requireManagerActor(actor) {
  if (!APP_AUTH_ACTIVE) return;
  if (!actorIsManager(actor)) throw actionError("Manager access is required.", 403, { code: "MANAGER_REQUIRED" });
}

function requireAdminActor(actor) {
  if (!APP_AUTH_ACTIVE) return;
  if (!actorIsAdmin(actor)) throw actionError("Admin access is required.", 403, { code: "ADMIN_REQUIRED" });
}

function requireWorkerAccess(actor, workerKey) {
  if (!APP_AUTH_ACTIVE) return;
  if (actorIsManager(actor)) return;
  if (actor?.workerKey && workerKey && actor.workerKey === workerKey) return;
  throw actionError("This login is not allowed to use that worker page.", 403, { code: "WORKER_ACCESS_DENIED" });
}

function ledgerKeyForWorkerTask(workerId, date, taskId) {
  return `${workerId}::${date}::${taskId}`;
}

function liveTimerFromRow(row) {
  if (!row) return null;
  const fields = row.fields_json || {};
  return {
    ledgerKey: row.ledger_key || "",
    taskId: row.asana_task_gid || fields["Asana Task GID"] || "",
    taskName: row.task_name || fields["Task Name"] || "",
    startedAt: fields["Timer Started At"] || "",
    accumulatedMinutes: Number(row.timer_minutes || fields["Timer Minutes"] || 0),
    actualMinutes: Number(row.actual_minutes || fields["Actual Minutes"] || 0),
    asanaPostedMinutes: Number(row.asana_posted_minutes || fields["Asana Posted Minutes"] || 0),
    completed: Boolean(row.completed) || booleanFromField(fields["Completed?"]),
    completionPending: booleanFromField(fields["Completion Pending?"]),
    timeEntryCreated: booleanFromField(fields["Time Entry Created?"])
  };
}

function sourceReopenedAfterLedger(task, record) {
  if (!task || task.completed || !record) return false;
  const sourceChangedAt = Date.parse(task.asanaModifiedAt || "");
  const ledgerUpdatedAt = Date.parse(record.last_seen_at || record.source_synced_at || "");
  return Number.isFinite(sourceChangedAt)
    && Number.isFinite(ledgerUpdatedAt)
    && sourceChangedAt > ledgerUpdatedAt;
}

function liveTimerElapsedMinutes(timer, now, workDate = "") {
  const accumulated = Number(timer?.accumulatedMinutes || 0);
  if (!timer?.startedAt) return accumulated;
  const startedAt = new Date(timer.startedAt);
  if (Number.isNaN(startedAt.getTime())) return accumulated;
  return accumulated + scheduledWorkMinutesBetween(startedAt, now, workDate);
}

function liveTimerBaseActualMinutes(timer) {
  const actual = Number(timer?.actualMinutes || 0);
  const accumulated = Number(timer?.accumulatedMinutes || 0);
  return Math.max(0, actual - accumulated);
}

function liveTimerTotalActualMinutes(timer, now, workDate = "") {
  return liveTimerBaseActualMinutes(timer) + liveTimerElapsedMinutes(timer, now, workDate);
}

async function assignedWorkerTaskForWrite(employee, date, taskId, authActor = null) {
  // Timer actions need only one current assignment.  Do not make a start,
  // stop, or completion depend on the full dashboard payload, which also
  // performs reporting enrichment and automatic-study maintenance.
  const assignmentResult = await pool.query(
    `
      with scoped_assignments as (
        select distinct on (coalesce(assignment.asana_task_gid, assignment.task_instance_id::text), lower(coalesce(assignment.worker_email, '')))
          assignment.*,
          (assignment.assigned_on < $1::date) as is_carryover
        from reporting.hawley_worker_page_assignments assignment
        where assignment.asana_task_gid = $2
          and (
            assignment.assigned_on = $1::date
            or (
              $3::boolean
              and assignment.assigned_on < $1::date
              and not assignment.completed
            )
          )
        order by
          coalesce(assignment.asana_task_gid, assignment.task_instance_id::text),
          lower(coalesce(assignment.worker_email, '')),
          assignment.assigned_on desc
      )
      select
        assignment.*,
        task_instance.asana_portfolio_name,
        task_instance.asana_project_name,
        task_instance.task_type,
        source_task.modified_at as asana_modified_at
      from scoped_assignments assignment
      left join hb.rev1_task_instances task_instance
        on task_instance.rev1_task_instance_id = assignment.task_instance_id
      left join raw.asana_tasks source_task
        on source_task.gid = assignment.asana_task_gid
      limit 20
    `,
    [date, String(taskId), date === todayIso()]
  );
  const row = assignmentResult.rows.find(candidate => (
    canonicalWorkerIdForWrites(slugifyWorker({
      workerEmail: candidate.worker_email,
      workerName: candidate.worker_name
    })) === employee
      && String(candidate.asana_task_gid || "") === String(taskId)
  ));
  if (!row) {
    throw actionError("Task is not assigned to this employee for the selected day in Hawley.", 404);
  }

  const worker = applyLivePilotWorkerFlags({
    id: canonicalWorkerIdForWrites(slugifyWorker({
      workerEmail: row.worker_email,
      workerName: row.worker_name
    })),
    name: row.worker_name || row.worker_email || "Unassigned",
    email: row.worker_email || "",
    phase: formatPhaseName(row.inferred_work_area_name || row.phase_name),
    workBlock: formatPhaseName(row.inferred_work_area_name || row.phase_name),
    tasks: []
  });
  const task = taskFromRow(row);
  return { worker, task };
}

async function readLiveActualRow(client, ledgerKey) {
  const row = await readLiveActualRecord(client, ledgerKey);
  return liveTimerFromRow(row);
}

async function readLiveActualRecord(client, ledgerKey) {
  const result = await client.query(
    `
      select
        ledger_key,
        work_date,
        worker_key,
        worker_name,
        worker_email,
        asana_task_gid,
        task_name,
        task_url,
        vin,
        cycle_label,
        phase_label,
        assigned_hours,
        allocated_hours,
        actual_minutes,
        timer_minutes,
        asana_posted_minutes,
        completed,
        last_seen_at,
        source_synced_at,
        fields_json
      from hb.worker_daily_task_actuals
      where ledger_key = $1
      limit 1
    `,
    [ledgerKey]
  );
  return result.rows[0] || null;
}

async function blockingLiveTimerForWorker(client, workerId, date, exceptTaskId = "", options = {}) {
  const result = await client.query(
    `
      select
        ledger_key,
        asana_task_gid,
        task_name,
        actual_minutes,
        timer_minutes,
        asana_posted_minutes,
        completed,
        fields_json
      from hb.worker_daily_task_actuals
      where worker_key = $1
        and work_date = $2::date
        and coalesce(asana_task_gid, '') <> $3
        and coalesce(completed, false) = false
        and source_system = $4
        -- A paused task retains accumulated minutes. It is resumable work, not
        -- a concurrent labor session, so it must not prevent David from
        -- starting his one active manual task while CNC cuts are running.
        and coalesce(fields_json ->> 'Timer Started At', '') <> ''
      order by
        source_synced_at desc nulls last,
        worker_daily_actual_id desc
    `,
    [workerId, date, String(exceptTaskId || ""), LIVE_WORKER_SOURCE]
  );
  const allowParallelAdmin = Boolean(options.allowParallelAdmin);
  const blockingRow = result.rows.find(row => {
    if (!allowParallelAdmin) return true;
    return !isParallelAdminLedgerRow(row);
  });
  return liveTimerFromRow(blockingRow);
}

async function runningLiveTimerForWorker(client, workerId, date) {
  const result = await client.query(
    `
      select ledger_key, asana_task_gid, task_name, actual_minutes, timer_minutes,
        asana_posted_minutes, completed, fields_json
      from hb.worker_daily_task_actuals
      where worker_key = $1
        and work_date = $2::date
        and coalesce(completed, false) = false
        and source_system = $3
        and coalesce(fields_json ->> 'Timer Started At', '') <> ''
      order by source_synced_at desc nulls last, worker_daily_actual_id desc
      limit 1
    `,
    [workerId, date, LIVE_WORKER_SOURCE]
  );
  return liveTimerFromRow(result.rows[0]);
}

async function releaseResidualWorkerTimerBlockers(client, worker, date, excludedLedgerKey, eventAt, authActor = null) {
  const result = await client.query(
    `
      select
        ledger_key,
        asana_task_gid,
        task_name,
        phase_label,
        assigned_hours,
        actual_minutes,
        timer_minutes,
        asana_posted_minutes,
        fields_json
      from hb.worker_daily_task_actuals
      where worker_key = $1
        and work_date = $2::date
        and source_system = $3
        and coalesce(completed, false) = false
        and ledger_key <> $4
        and (
          coalesce(fields_json ->> 'Timer Started At', '') <> ''
          or coalesce(timer_minutes, 0) > 0
        )
      for update
    `,
    [worker.id, date, LIVE_WORKER_SOURCE, excludedLedgerKey]
  );

  const released = [];
  const eventIso = eventAt.toISOString();
  const authAudit = actorAuditPayload(authActor, worker.id);

  for (const row of result.rows) {
    const timer = liveTimerFromRow(row);
    const elapsedMinutes = liveTimerElapsedMinutes(timer, eventAt, date);
    const actualMinutes = liveTimerTotalActualMinutes(timer, eventAt, date);
    const segmentMinutes = runningSegmentMinutes(timer, eventAt, date);
    const task = {
      id: timer.taskId,
      title: timer.taskName,
      phase: row.phase_label || "",
      assignedHours: Number(row.assigned_hours || 0),
      estimatedHours: Number(row.assigned_hours || 0)
    };

    await client.query(
      `
        update hb.worker_daily_task_actuals
        set
          actual_minutes = $2,
          timer_minutes = 0,
          source_label = 'Hawley manager session cleanup',
          last_seen_at = $3::timestamptz,
          source_synced_at = $3::timestamptz,
          fields_json = coalesce(fields_json, '{}'::jsonb)
            || jsonb_build_object(
              'Actual Minutes', $2,
              'Timer Minutes', 0,
              'Timer Started At', '',
              'Last Seen At', $3::text,
              'Session Released At', $3::text,
              'Session Released By', $4::text,
              'Session Release Reason', 'manager_end_session_cleanup'
            ),
          normalized_at = now()
        where ledger_key = $1
      `,
      [row.ledger_key, actualMinutes, eventIso, authActor?.email || "manager"]
    );

    await closeTimeSession(client, worker, task, date, timer.startedAt, eventIso, "manager_release_cleanup", segmentMinutes, {
      action: "manager-release-cleanup",
      ...authAudit,
      ledgerKey: row.ledger_key,
      elapsedMinutes,
      actualMinutes
    });
    await recordWorkerTaskEvent(client, worker, task, date, "release", eventIso, {
      authActor,
      durationMinutes: segmentMinutes || elapsedMinutes,
      payload: {
        ...authAudit,
        cleanup: true,
        elapsedMinutes,
        actualMinutes,
        ledgerKey: row.ledger_key
      }
    });
    released.push({ taskId: timer.taskId, taskName: timer.taskName });
  }

  return released;
}

async function acquireWorkerDayTimerLock(client, workerId, date) {
  const key = `hawley-worker-timer::${workerId}::${date}`;
  await client.query("select pg_advisory_lock(hashtext($1))", [key]);
  return key;
}

async function releaseWorkerDayTimerLock(client, key) {
  if (!key) return;
  try {
    await client.query("select pg_advisory_unlock(hashtext($1))", [key]);
  } catch (error) {
    console.warn(`Could not release worker timer lock ${key}: ${error.message}`);
  }
}

function liveActualFields(worker, task, date, timer, options = {}) {
  const actualMinutes = Number(options.actualMinutes ?? timer.actualMinutes ?? timer.accumulatedMinutes ?? 0);
  const timerMinutes = Number(options.timerMinutes ?? timer.accumulatedMinutes ?? 0);
  const asanaPostedMinutes = Number(options.asanaPostedMinutes ?? timer.asanaPostedMinutes ?? 0);
  const completed = Boolean(options.completed);
  const authAudit = actorAuditPayload(options.authActor, worker.id);
  return {
    "Work Date": date,
    "Worker Key": worker.id,
    "Worker Name": worker.name,
    "Worker Email": worker.email || "",
    "Asana Task GID": String(task.id || ""),
    "Task Name": task.title || "",
    "Task URL": publicLink(task.sourceUrl) || sourceTaskUrl(task.id),
    "VIN": task.vin || "",
    "Cycle": formatCycleName(task.cycle),
    "Phase": formatPhaseName(task.phase || task.workArea),
    "Tracking Mode": task.trackingMode || "standard",
    "Assigned Hours": Number(task.assignedHours || task.estimatedHours || 0),
    "Allocated Hours": Number(task.targetHours || task.assignedHours || task.estimatedHours || 0),
    "Actual Minutes": actualMinutes,
    "Timer Minutes": timerMinutes,
    "Timer Started At": timer.startedAt || "",
    "Asana Posted Minutes": asanaPostedMinutes,
    "Source": options.sourceLabel || "Hawley live worker pilot",
    "Completed?": completed,
    "Completion Pending?": Boolean(options.completionPending),
    "Time Entry Created?": Boolean(options.timeEntryCreated),
    "Last Seen At": options.seenAt || new Date().toISOString(),
    "Was Assigned In DAT?": true,
    ...(authAudit.authActor ? {
      "Auth Actor User ID": authAudit.authActor.appUserId,
      "Auth Actor Email": authAudit.authActor.email,
      "Auth Actor Role": authAudit.authActor.role,
      "Auth Acting For Worker Key": authAudit.authActingForWorkerKey,
      "Auth Acting For Another Worker?": authAudit.authActingForAnotherWorker
    } : {})
  };
}

async function upsertLiveWorkerActual(client, worker, task, date, timer, options = {}) {
  const nowIso = options.seenAt || new Date().toISOString();
  const ledgerKey = ledgerKeyForWorkerTask(worker.id, date, task.id);
  const fields = liveActualFields(worker, task, date, timer, { ...options, seenAt: nowIso });
  const result = await client.query(
    `
      insert into hb.worker_daily_task_actuals (
        ledger_key,
        work_date,
        worker_key,
        worker_name,
        worker_email,
        asana_task_gid,
        task_name,
        task_url,
        vin,
        cycle_label,
        phase_label,
        assigned_hours,
        allocated_hours,
        actual_minutes,
        timer_minutes,
        asana_posted_minutes,
        source_label,
        was_assigned_in_dat,
        completed,
        last_seen_at,
        fields_json,
        source_system,
        source_synced_at,
        normalized_at
      )
      values (
        $1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10,
        $11, $12, $13, $14, $15, $16, $17, true, $18, $19,
        $20::jsonb, $21, $19, now()
      )
      on conflict (ledger_key) do update set
        work_date = excluded.work_date,
        worker_key = excluded.worker_key,
        worker_name = excluded.worker_name,
        worker_email = excluded.worker_email,
        asana_task_gid = excluded.asana_task_gid,
        task_name = excluded.task_name,
        task_url = excluded.task_url,
        vin = excluded.vin,
        cycle_label = excluded.cycle_label,
        phase_label = excluded.phase_label,
        assigned_hours = excluded.assigned_hours,
        allocated_hours = excluded.allocated_hours,
        actual_minutes = excluded.actual_minutes,
        timer_minutes = excluded.timer_minutes,
        asana_posted_minutes = excluded.asana_posted_minutes,
        source_label = excluded.source_label,
        was_assigned_in_dat = true,
        completed = excluded.completed,
        last_seen_at = excluded.last_seen_at,
        fields_json = coalesce(hb.worker_daily_task_actuals.fields_json, '{}'::jsonb) || excluded.fields_json,
        source_system = excluded.source_system,
        source_synced_at = excluded.source_synced_at,
        normalized_at = now()
      returning
        ledger_key,
        asana_task_gid,
        actual_minutes,
        timer_minutes,
        asana_posted_minutes,
        completed,
        fields_json
    `,
    [
      ledgerKey,
      date,
      worker.id,
      worker.name,
      worker.email || "",
      String(task.id || ""),
      task.title || "",
      publicLink(task.sourceUrl) || sourceTaskUrl(task.id),
      task.vin || "",
      formatCycleName(task.cycle),
      formatPhaseName(task.phase || task.workArea),
      Number(task.assignedHours || task.estimatedHours || 0),
      Number(task.targetHours || task.assignedHours || task.estimatedHours || 0),
      Number(options.actualMinutes ?? timer.actualMinutes ?? timer.accumulatedMinutes ?? 0),
      Number(options.timerMinutes ?? timer.accumulatedMinutes ?? 0),
      Number(options.asanaPostedMinutes ?? timer.asanaPostedMinutes ?? 0),
      options.sourceLabel || "Hawley live worker pilot",
      Boolean(options.completed),
      nowIso,
      JSON.stringify(fields),
      LIVE_WORKER_SOURCE
    ]
  );
  return liveTimerFromRow(result.rows[0]);
}

async function asanaJson(token, url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  if (!response.ok) {
    const text = await response.text();
    throw actionError(`Asana API returned ${response.status}: ${text}`, response.status);
  }

  return response.json();
}

async function createTimeTrackingEntry(token, taskId, durationMinutes, enteredOn) {
  const url = new URL(`https://app.asana.com/api/1.0/tasks/${taskId}/time_tracking_entries`);
  await asanaJson(token, url, {
    method: "POST",
    body: JSON.stringify({
      data: {
        duration_minutes: durationMinutes,
        entered_on: enteredOn
      }
    })
  });
}

async function updateAsanaTask(token, taskId, data) {
  const url = new URL(`https://app.asana.com/api/1.0/tasks/${taskId}`);
  await asanaJson(token, url, {
    method: "PUT",
    body: JSON.stringify({ data })
  });
}

async function createAsanaStory(token, taskId, text) {
  const url = new URL(`https://app.asana.com/api/1.0/tasks/${taskId}/stories`);
  await asanaJson(token, url, {
    method: "POST",
    body: JSON.stringify({ data: { text } })
  });
}

async function asanaTaskStories(taskGid) {
  const stories = [];
  let offset = "";
  do {
    const url = new URL(`https://app.asana.com/api/1.0/tasks/${taskGid}/stories`);
    url.searchParams.set("opt_fields", "resource_subtype,text,html_text,created_at,created_by.name");
    url.searchParams.set("limit", "100");
    if (offset) url.searchParams.set("offset", offset);
    const page = await asanaJson(process.env.ASANA_PAT, url, { signal: AbortSignal.timeout(10000) });
    stories.push(...(page.data || []));
    offset = page.next_page?.offset || "";
  } while (offset);
  return stories;
}

const taskComments = createTaskCommentCache({
  fetchStories: asanaTaskStories,
  onError: (error, taskGid) => console.warn(`Asana comments for task ${taskGid} could not be read: ${error.message}`)
});

// Only a worker's own page asks Asana for comments. The all-worker manager page shows what is already cached.
async function attachTaskComments(workers, { refresh }) {
  const tasks = workers.flatMap(worker => worker.tasks || []).filter(task => task.asanaTaskGid && !task.completed);
  if (refresh && process.env.ASANA_PAT) await taskComments.refresh(tasks.map(task => String(task.asanaTaskGid)), 1500);
  for (const task of tasks) {
    const { comments, unavailable } = taskComments.read(String(task.asanaTaskGid));
    task.comments = comments;
    task.commentsUnavailable = unavailable;
  }
}

function formatTimerMinutes(minutes) {
  const total = Math.max(0, Math.round(Number(minutes || 0)));
  const hours = Math.floor(total / 60);
  const remainder = total % 60;
  if (hours && remainder) return `${hours}h ${remainder}m`;
  if (hours) return `${hours}h`;
  return `${remainder}m`;
}

function eventKey(prefix) {
  return `${prefix}:${crypto.randomUUID()}`;
}

function phaseKeyFromLabel(value) {
  return String(value || "unspecified")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "unspecified";
}

function phaseKeyForTask(task) {
  return task.workAreaKey || phaseKeyFromLabel(task.workArea || task.phase || "Unspecified");
}

function phaseNameForTask(task) {
  return formatPhaseName(task.workArea || task.phase || "Unspecified") || "Unspecified";
}

function estimatedMinutesForTask(task) {
  return Number(task.estimatedMinutes || 0) || minutesFromHours(task.targetHours || task.assignedHours || task.estimatedHours || 0);
}

function sessionKeyForWorkerTask(workerId, date, taskId, startedAt) {
  const timestamp = new Date(startedAt);
  const safeStartedAt = Number.isNaN(timestamp.getTime()) ? String(startedAt || "") : timestamp.toISOString();
  return `${workerId}::${date}::${taskId}::${safeStartedAt}`;
}

function runningSegmentMinutes(timer, now, workDate = "") {
  if (!timer?.startedAt) return 0;
  const startedAt = new Date(timer.startedAt);
  if (Number.isNaN(startedAt.getTime())) return 0;
  return scheduledWorkMinutesBetween(startedAt, now, workDate);
}

async function recordWorkerTaskEvent(client, worker, task, date, eventType, eventTimestamp, options = {}) {
  const phaseKey = phaseKeyForTask(task);
  const phaseName = phaseNameForTask(task);
  const payload = {
    ...actorAuditPayload(options.authActor, worker.id),
    ...(options.payload || {})
  };
  const result = await client.query(
    `
      insert into core.worker_task_events (
        event_key,
        worker_key,
        worker_name,
        worker_email,
        asana_task_gid,
        task_instance_id,
        task_name,
        phase_key,
        phase_name,
        work_date,
        event_type,
        event_timestamp,
        duration_minutes,
        source,
        sync_status,
        payload,
        notes
      )
      values (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::date,
        $11, $12::timestamptz, $13, 'hawley_worker_app', $14, $15::jsonb, $16
      )
      returning worker_task_event_id
    `,
    [
      eventKey(`worker-task-${eventType}`),
      worker.id,
      worker.name,
      worker.email || "",
      String(task.id || ""),
      task.taskInstanceId || null,
      task.title || "",
      phaseKey,
      phaseName,
      date,
      eventType,
      eventTimestamp,
      options.durationMinutes ?? null,
      options.syncStatus || "not_ready",
      JSON.stringify(payload),
      options.notes || null
    ]
  );
  return result.rows[0];
}

async function startTimeSession(client, worker, task, date, startedAt, payload = {}) {
  const phaseKey = phaseKeyForTask(task);
  const phaseName = phaseNameForTask(task);
  const result = await client.query(
    `
      insert into core.time_sessions (
        session_key,
        worker_key,
        worker_name,
        worker_email,
        asana_task_gid,
        task_instance_id,
        task_name,
        phase_key,
        phase_name,
        reporting_phase_key,
        reporting_phase_name,
        work_date,
        started_at,
        estimated_minutes,
        source,
        source_payload
      )
      values (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $8, $9,
        $10::date, $11::timestamptz, $12, 'hawley_worker_app', $13::jsonb
      )
      on conflict (session_key) do update set
        worker_name = excluded.worker_name,
        worker_email = excluded.worker_email,
        task_name = excluded.task_name,
        phase_key = excluded.phase_key,
        phase_name = excluded.phase_name,
        reporting_phase_key = excluded.reporting_phase_key,
        reporting_phase_name = excluded.reporting_phase_name,
        estimated_minutes = excluded.estimated_minutes,
        source_payload = core.time_sessions.source_payload || excluded.source_payload,
        updated_at = now()
      returning *
    `,
    [
      sessionKeyForWorkerTask(worker.id, date, task.id, startedAt),
      worker.id,
      worker.name,
      worker.email || "",
      String(task.id || ""),
      task.taskInstanceId || null,
      task.title || "",
      phaseKey,
      phaseName,
      date,
      startedAt,
      estimatedMinutesForTask(task),
      JSON.stringify(payload)
    ]
  );
  return result.rows[0];
}

async function closeTimeSession(client, worker, task, date, startedAt, stoppedAt, stopReason, durationMinutes, payload = {}) {
  if (!startedAt) return null;
  const sessionKey = sessionKeyForWorkerTask(worker.id, date, task.id, startedAt);
  const phaseKey = phaseKeyForTask(task);
  const phaseName = phaseNameForTask(task);
  const update = await client.query(
    `
      update core.time_sessions
      set
        stopped_at = $2::timestamptz,
        duration_minutes = $3,
        stop_reason = $4,
        source_payload = source_payload || $5::jsonb,
        updated_at = now()
      where session_key = $1
      returning *
    `,
    [sessionKey, stoppedAt, durationMinutes, stopReason, JSON.stringify(payload)]
  );
  if (update.rows[0]) return update.rows[0];

  const insert = await client.query(
    `
      insert into core.time_sessions (
        session_key,
        worker_key,
        worker_name,
        worker_email,
        asana_task_gid,
        task_instance_id,
        task_name,
        phase_key,
        phase_name,
        reporting_phase_key,
        reporting_phase_name,
        work_date,
        started_at,
        stopped_at,
        duration_minutes,
        estimated_minutes,
        stop_reason,
        source,
        source_payload
      )
      values (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $8, $9,
        $10::date, $11::timestamptz, $12::timestamptz, $13, $14, $15,
        'hawley_worker_app', $16::jsonb
      )
      on conflict (session_key) do update set
        stopped_at = excluded.stopped_at,
        duration_minutes = excluded.duration_minutes,
        stop_reason = excluded.stop_reason,
        source_payload = core.time_sessions.source_payload || excluded.source_payload,
        updated_at = now()
      returning *
    `,
    [
      sessionKey,
      worker.id,
      worker.name,
      worker.email || "",
      String(task.id || ""),
      task.taskInstanceId || null,
      task.title || "",
      phaseKey,
      phaseName,
      date,
      startedAt,
      stoppedAt,
      durationMinutes,
      estimatedMinutesForTask(task),
      stopReason,
      JSON.stringify(payload)
    ]
  );
  return insert.rows[0];
}

async function recordCncDerivedSupportSession(client, worker, task, date, machineRunKey, stoppedAt, durationMinutes, payload = {}) {
  if (durationMinutes <= 0) return null;
  const phaseKey = phaseKeyForTask(task);
  const phaseName = phaseNameForTask(task);
  const stopped = new Date(stoppedAt);
  const startedAt = new Date(stopped.getTime() - durationMinutes * 60000).toISOString();
  const sessionKey = `cnc-support:${machineRunKey}`;
  const result = await client.query(
    `
      insert into core.time_sessions (
        session_key, worker_key, worker_name, worker_email, asana_task_gid,
        task_instance_id, task_name, phase_key, phase_name,
        reporting_phase_key, reporting_phase_name, work_date, started_at,
        stopped_at, duration_minutes, estimated_minutes, stop_reason, source,
        source_payload
      ) values (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $8, $9, $10::date,
        $11::timestamptz, $12::timestamptz, $13, $14, 'cnc_cut_support',
        'hawley_cnc_derived_support', $15::jsonb
      )
      on conflict (session_key) do nothing
      returning *
    `,
    [
      sessionKey,
      worker.id,
      worker.name,
      worker.email || "",
      String(task.id || ""),
      task.taskInstanceId || null,
      task.title || "",
      phaseKey,
      phaseName,
      date,
      startedAt,
      stoppedAt,
      durationMinutes,
      estimatedMinutesForTask(task),
      JSON.stringify(payload)
    ]
  );
  return { sessionKey, inserted: result.rows[0] || null };
}

function workerFromActualRow(row) {
  return {
    id: row.worker_key || "",
    name: row.worker_name || "",
    email: row.worker_email || ""
  };
}

function taskFromActualRow(row) {
  const fields = row?.fields_json || {};
  return {
    id: row.asana_task_gid || "",
    title: row.task_name || "",
    phase: row.phase_label || "",
    workArea: row.phase_label || "",
    vin: row.vin || "",
    cycle: row.cycle_label || "",
    assignedHours: Number(row.assigned_hours || 0),
    targetHours: Number(row.allocated_hours || row.assigned_hours || 0),
    estimatedMinutes: minutesFromHours(row.allocated_hours || row.assigned_hours || 0),
    sourceUrl: row.task_url || "",
    trackingMode: isParallelAdminLedgerRow(row) ? "parallel_admin" : "standard"
  };
}

async function autoCloseScheduledTimersForDate(date) {
  if (!WORKER_WRITES_ENABLED || !isIsoDate(date)) return 0;
  const now = new Date();
  if (date > isoDateInTimeZone(now)) return 0;
  const client = await writePool.connect();
  let closedCount = 0;

  try {
    await client.query("begin");
    const result = await client.query(
      `
        select
          ledger_key,
          work_date::text,
          worker_key,
          worker_name,
          worker_email,
          asana_task_gid,
          task_name,
          task_url,
          vin,
          cycle_label,
          phase_label,
          assigned_hours,
          allocated_hours,
          actual_minutes,
          timer_minutes,
          asana_posted_minutes,
          completed,
          fields_json
        from hb.worker_daily_task_actuals
        where work_date = $1::date
          and source_system = $2
          and not daily_summary
          and not completed
          and nullif(fields_json ->> 'Timer Started At', '') is not null
      `,
      [date, LIVE_WORKER_SOURCE]
    );

    for (const row of result.rows) {
      const timer = liveTimerFromRow(row);
      if (!timer?.startedAt) continue;
      const autoStopAt = scheduledWindowEndForStart(timer.startedAt, date);
      if (!autoStopAt || now < autoStopAt) continue;

      const eventIso = autoStopAt.toISOString();
      const reason = scheduledAutoStopReason(autoStopAt, date);
      const elapsedMinutes = liveTimerElapsedMinutes(timer, autoStopAt, date);
      const actualMinutes = liveTimerTotalActualMinutes(timer, autoStopAt, date);
      const segmentMinutes = runningSegmentMinutes(timer, autoStopAt, date);
      const worker = workerFromActualRow(row);
      const task = taskFromActualRow(row);

      await client.query(
        `
          update hb.worker_daily_task_actuals
          set
            actual_minutes = $2::integer,
            timer_minutes = $3::integer,
            last_seen_at = $4::timestamptz,
            source_synced_at = $4::timestamptz,
            source_label = $5::text,
            fields_json = coalesce(fields_json, '{}'::jsonb)
              || jsonb_build_object(
                'Timer Started At', '',
                'Timer Minutes', $3::integer,
                'Actual Minutes', $2::integer,
                'Schedule Auto Stopped?', true,
                'Schedule Auto Stop Reason', $6::text,
                'Schedule Auto Stopped At', $4
              ),
            normalized_at = now()
          where ledger_key = $1
            and source_system = $7
        `,
        [
          row.ledger_key,
          actualMinutes,
          elapsedMinutes,
          eventIso,
          reason === "end_of_day" ? "Hawley timer auto-stopped at end of day" : "Hawley timer auto-stopped for scheduled break/lunch",
          reason,
          LIVE_WORKER_SOURCE
        ]
      );
      await closeActiveTimeStudyLaps(client, worker.id, task.id, date, autoStopAt, reason, null);

      await closeTimeSession(client, worker, task, date, timer.startedAt, eventIso, reason, segmentMinutes, {
        action: "schedule-auto-stop",
        ledgerKey: row.ledger_key,
        elapsedMinutes,
        actualMinutes,
        reason
      });
      await recordWorkerTaskEvent(client, worker, task, date, "stop", eventIso, {
        durationMinutes: segmentMinutes || elapsedMinutes,
        notes: "Timer auto-stopped by Hawley shop schedule.",
        payload: {
          action: "schedule-auto-stop",
          ledgerKey: row.ledger_key,
          elapsedMinutes,
          actualMinutes,
          reason
        }
      });
      closedCount += 1;
    }

    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    console.warn(`Hawley schedule auto-stop skipped: ${error.message}`);
  } finally {
    client.release();
  }

  return closedCount;
}

function scheduleCorrectionForActualRow(row, workDate) {
  const actualMinutes = Number(row.actual_minutes || 0);
  const timerMinutes = Number(row.timer_minutes || 0);
  const asanaPostedMinutes = Number(row.asana_posted_minutes || 0);
  const rawMinutes = Math.max(actualMinutes, timerMinutes, asanaPostedMinutes);
  const rawStopAt = new Date(row.last_seen_at || row.source_synced_at || row.normalized_at || "");
  if (!rawMinutes || Number.isNaN(rawStopAt.getTime())) return null;

  const rawStartAt = new Date(rawStopAt.getTime() - rawMinutes * 60000);
  const scheduledMinutes = scheduledWorkMinutesBetween(rawStartAt, rawStopAt, workDate);
  const correctedMinutes = Math.min(rawMinutes, scheduledMinutes);
  if (correctedMinutes >= rawMinutes) return null;

  const effectiveStopAt = effectiveScheduledStopDate(rawStopAt, workDate) || rawStopAt;
  return {
    rawMinutes,
    scheduledMinutes,
    correctedMinutes,
    rawStopAt: rawStopAt.toISOString(),
    effectiveStopAt: effectiveStopAt.toISOString(),
    newActualMinutes: actualMinutes > 0 ? correctedMinutes : actualMinutes,
    newTimerMinutes: timerMinutes > 0 ? Math.min(timerMinutes, correctedMinutes) : timerMinutes,
    newAsanaPostedMinutes: asanaPostedMinutes > 0 ? Math.min(asanaPostedMinutes, correctedMinutes) : asanaPostedMinutes
  };
}

function scheduleCorrectionForSession(row, workDate) {
  const rawMinutes = Number(row.duration_minutes || 0);
  const startedAt = new Date(row.started_at || "");
  const stoppedAt = new Date(row.stopped_at || "");
  if (!rawMinutes || Number.isNaN(startedAt.getTime()) || Number.isNaN(stoppedAt.getTime())) return null;

  const scheduledMinutes = scheduledWorkMinutesBetween(startedAt, stoppedAt, workDate);
  const correctedMinutes = Math.min(rawMinutes, scheduledMinutes);
  if (correctedMinutes >= rawMinutes) return null;

  const effectiveStopAt = effectiveScheduledStopDate(stoppedAt, workDate) || stoppedAt;
  return {
    rawMinutes,
    scheduledMinutes,
    correctedMinutes,
    rawStopAt: stoppedAt.toISOString(),
    effectiveStopAt: effectiveStopAt.toISOString()
  };
}

async function enforceScheduledActualsForDate(date) {
  scheduleCorrectionState.lastDate = date;
  scheduleCorrectionState.lastStartedAt = new Date().toISOString();
  scheduleCorrectionState.lastFinishedAt = "";
  scheduleCorrectionState.lastCandidateRows = 0;
  scheduleCorrectionState.lastCandidateSessions = 0;
  scheduleCorrectionState.lastCorrectedRows = 0;
  scheduleCorrectionState.lastCorrectedSessions = 0;
  scheduleCorrectionState.lastSkippedRows = 0;
  scheduleCorrectionState.lastError = "";
  scheduleCorrectionState.lastReason = "";
  scheduleCorrectionState.lastSamples = [];

  if (!isIsoDate(date)) {
    scheduleCorrectionState.lastReason = "invalid_date";
    scheduleCorrectionState.lastFinishedAt = new Date().toISOString();
    return { actualRows: 0, sessions: 0 };
  }
  if (!syncDatabaseConfigured()) {
    scheduleCorrectionState.lastReason = "missing_sync_database_url";
    scheduleCorrectionState.lastFinishedAt = new Date().toISOString();
    return { actualRows: 0, sessions: 0 };
  }

  const client = await writePool.connect();
  const counts = { actualRows: 0, sessions: 0 };

  try {
    await client.query("begin");
    const actualRows = await client.query(
      `
        select
          worker_daily_actual_id,
          actual_minutes,
          timer_minutes,
          asana_posted_minutes,
          last_seen_at,
          source_synced_at,
          normalized_at
        from hb.worker_daily_task_actuals
        where work_date = $1::date
          and source_system = $2
          and not daily_summary
          and greatest(
            coalesce(actual_minutes, 0),
            coalesce(timer_minutes, 0),
            coalesce(asana_posted_minutes, 0)
          ) > 0
          and not (coalesce(fields_json, '{}'::jsonb) ? 'Schedule Corrected At')
      `,
      [date, LIVE_WORKER_SOURCE]
    );
    scheduleCorrectionState.lastCandidateRows = actualRows.rowCount;

    for (const row of actualRows.rows) {
      const correction = scheduleCorrectionForActualRow(row, date);
      if (!correction) {
        scheduleCorrectionState.lastSkippedRows += 1;
        continue;
      }
      if (scheduleCorrectionState.lastSamples.length < 8) {
        scheduleCorrectionState.lastSamples.push({
          type: "actual",
          id: String(row.worker_daily_actual_id || ""),
          rawMinutes: correction.rawMinutes,
          scheduledMinutes: correction.scheduledMinutes,
          correctedMinutes: correction.correctedMinutes,
          rawStopAt: correction.rawStopAt,
          effectiveStopAt: correction.effectiveStopAt
        });
      }

      await client.query(
        `
          update hb.worker_daily_task_actuals
          set
            actual_minutes = $2::integer,
            timer_minutes = $3::integer,
            asana_posted_minutes = $4::integer,
            last_seen_at = $5::timestamptz,
            source_synced_at = $5::timestamptz,
            fields_json = coalesce(fields_json, '{}'::jsonb)
              || jsonb_build_object(
                'Schedule Raw Actual Minutes', actual_minutes,
                'Schedule Raw Timer Minutes', timer_minutes,
                'Schedule Raw Asana Posted Minutes', asana_posted_minutes,
                'Schedule Raw Logged Minutes', $6::integer,
                'Schedule Raw Stop At', $7::text,
                'Schedule Effective Stop At', $5,
                'Schedule Corrected At', now()::text,
                'Schedule Correction Source', $8::text,
                'Actual Minutes', $2::integer,
                'Timer Minutes', $3::integer,
                'Asana Posted Minutes', $4::integer
              ),
            normalized_at = now()
          where worker_daily_actual_id = $1
            and not (coalesce(fields_json, '{}'::jsonb) ? 'Schedule Corrected At')
        `,
        [
          row.worker_daily_actual_id,
          correction.newActualMinutes,
          correction.newTimerMinutes,
          correction.newAsanaPostedMinutes,
          correction.effectiveStopAt,
          correction.rawMinutes,
          correction.rawStopAt,
          SHOP_SCHEDULE_CORRECTION_SOURCE
        ]
      );
      counts.actualRows += 1;
    }

    const sessions = await client.query(
      `
        select
          time_session_id,
          started_at,
          stopped_at,
          duration_minutes
        from core.time_sessions
        where work_date = $1::date
          and source = 'hawley_worker_app'
          and started_at is not null
          and stopped_at is not null
          and coalesce(duration_minutes, 0) > 0
          and not (coalesce(source_payload, '{}'::jsonb) ? 'scheduleCorrectedAt')
      `,
      [date]
    );
    scheduleCorrectionState.lastCandidateSessions = sessions.rowCount;

    for (const row of sessions.rows) {
      const correction = scheduleCorrectionForSession(row, date);
      if (!correction) continue;
      if (scheduleCorrectionState.lastSamples.length < 8) {
        scheduleCorrectionState.lastSamples.push({
          type: "session",
          id: String(row.time_session_id || ""),
          rawMinutes: correction.rawMinutes,
          scheduledMinutes: correction.scheduledMinutes,
          correctedMinutes: correction.correctedMinutes,
          rawStopAt: correction.rawStopAt,
          effectiveStopAt: correction.effectiveStopAt
        });
      }

      await client.query(
        `
          update core.time_sessions
          set
            duration_minutes = $2::integer,
            stopped_at = $3::timestamptz,
            source_payload = coalesce(source_payload, '{}'::jsonb)
              || jsonb_build_object(
                'scheduleRawDurationMinutes', $4::integer,
                'scheduleCorrectedDurationMinutes', $2::integer,
                'scheduleRawStoppedAt', $5::text,
                'scheduleEffectiveStoppedAt', $3,
                'scheduleCorrectedAt', now()::text,
                'scheduleCorrectionSource', $6::text
              ),
            updated_at = now()
          where time_session_id = $1
            and not (coalesce(source_payload, '{}'::jsonb) ? 'scheduleCorrectedAt')
        `,
        [
          row.time_session_id,
          correction.correctedMinutes,
          correction.effectiveStopAt,
          correction.rawMinutes,
          correction.rawStopAt,
          SHOP_SCHEDULE_CORRECTION_SOURCE
        ]
      );
      counts.sessions += 1;
    }

    if (counts.actualRows || counts.sessions) {
      await client.query(
        `
          with daily_rollups as (
            select
              worker_key,
              work_date,
              sum(greatest(
                coalesce(actual_minutes, 0),
                coalesce(timer_minutes, 0),
                coalesce(asana_posted_minutes, 0)
              ))::integer as logged_minutes
            from hb.worker_daily_task_actuals
            where source_system = $1
              and work_date = $2::date
              and not daily_summary
            group by worker_key, work_date
          )
          update hb.worker_daily_task_actuals summaries
          set
            actual_minutes = rollups.logged_minutes,
            timer_minutes = case when coalesce(summaries.timer_minutes, 0) > 0 then rollups.logged_minutes else summaries.timer_minutes end,
            source_synced_at = now(),
            last_seen_at = now(),
            daily_available_minutes = $3::integer,
            daily_logged_minutes = rollups.logged_minutes,
            daily_efficiency_percent = round((rollups.logged_minutes / $3::numeric * 100)::numeric, 2),
            daily_efficiency_under_75 = rollups.logged_minutes < round(($3 * 0.75)::numeric, 0),
            efficiency_snapshot_at = now(),
            fields_json = coalesce(summaries.fields_json, '{}'::jsonb)
              || jsonb_build_object(
                'Actual Minutes', rollups.logged_minutes,
                'Daily Available Minutes', $3::integer,
                'Daily Logged Minutes', rollups.logged_minutes,
                'Daily Efficiency Percent', round((rollups.logged_minutes / $3::numeric * 100)::numeric, 2),
                'Daily Efficiency Under 75?', rollups.logged_minutes < round(($3 * 0.75)::numeric, 0),
                'Efficiency Snapshot At', now()::text,
                'Schedule Corrected At', now()::text,
                'Schedule Correction Source', 'daily summary recomputed from schedule-corrected task actuals'
              ),
            normalized_at = now()
          from daily_rollups rollups
          where summaries.source_system = $1
            and summaries.daily_summary
            and summaries.worker_key = rollups.worker_key
            and summaries.work_date = rollups.work_date
        `,
        [LIVE_WORKER_SOURCE, date, SHOP_DAILY_AVAILABLE_MINUTES]
      );
    }

    await client.query("commit");
    scheduleCorrectionState.lastCorrectedRows = counts.actualRows;
    scheduleCorrectionState.lastCorrectedSessions = counts.sessions;
    scheduleCorrectionState.lastReason = counts.actualRows || counts.sessions ? "corrected" : "no_corrections_needed";
  } catch (error) {
    await client.query("rollback").catch(() => {});
    scheduleCorrectionState.lastError = error.message;
    scheduleCorrectionState.lastReason = "error";
    console.warn(`Hawley schedule correction skipped: ${error.message}`);
  } finally {
    scheduleCorrectionState.lastFinishedAt = new Date().toISOString();
    client.release();
  }

  return counts;
}

function transitionBucketKey(minutes) {
  const value = Number(minutes || 0);
  if (value < 2) return "micro_transition";
  if (value < 5) return "normal_transition";
  if (value < 10) return "extended_transition";
  if (value < 20) return "alert_transition";
  if (value < 45) return "material_utilization_gap";
  return "major_gap";
}

function transitionAutoCategory(minutes) {
  return Number(minutes || 0) <= 5 ? "normal_transition" : "unknown_needs_review";
}

function numericMinutesBetween(start, end) {
  const startMs = new Date(start).getTime();
  const endMs = new Date(end).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 0;
  return round(Math.max(0, (endMs - startMs) / 60000), 2);
}

async function assignmentChangedDuringGap(client, worker, previousEndedAt, nextStartedAt) {
  if (!worker?.email && !worker?.name) return false;
  const result = await client.query(
    `
      select 1
      from core.assignment_events
      where detected_at >= $1::timestamptz
        and detected_at <= $2::timestamptz
        and (
          lower(coalesce(new_assignee_email, '')) = lower($3)
          or lower(coalesce(previous_assignee_email, '')) = lower($3)
          or lower(coalesce(new_assignee_name, '')) = lower($4)
          or lower(coalesce(previous_assignee_name, '')) = lower($4)
        )
      limit 1
    `,
    [previousEndedAt, nextStartedAt, worker.email || "", worker.name || ""]
  );
  return Boolean(result.rowCount);
}

async function createTransitionForNewSession(client, worker, newSession) {
  if (!newSession?.started_at) return null;
  const previousResult = await client.query(
    `
      select *
      from core.time_sessions
      where worker_key = $1
        and work_date = $2::date
        and stopped_at is not null
        and started_at < $3::timestamptz
        and time_session_id <> $4
      order by stopped_at desc, time_session_id desc
      limit 1
    `,
    [newSession.worker_key, newSession.work_date, newSession.started_at, newSession.time_session_id]
  );
  const previous = previousResult.rows[0];
  if (!previous) return null;

  const rawGapMinutes = numericMinutesBetween(previous.stopped_at, newSession.started_at);
  const allowedTransitionMinutes = 5;
  const excessGapMinutes = round(Math.max(0, rawGapMinutes - allowedTransitionMinutes), 2);
  const gapBucket = transitionBucketKey(rawGapMinutes);
  const assignmentChanged = await assignmentChangedDuringGap(client, worker, previous.stopped_at, newSession.started_at);
  const previousEstimated = Number(previous.estimated_minutes || 0);
  const previousActual = Number(previous.duration_minutes || 0);
  const overEstimate = Boolean(previousEstimated > 0 && previousActual > previousEstimated + 15);
  const reviewRequired = rawGapMinutes >= 10 || excessGapMinutes > 0 || assignmentChanged || overEstimate;
  const autoCategory = transitionAutoCategory(rawGapMinutes);

  const result = await client.query(
    `
      insert into core.task_transition_events (
        transition_key,
        worker_key,
        worker_name,
        worker_email,
        work_date,
        previous_task_gid,
        previous_task_name,
        next_task_gid,
        next_task_name,
        previous_phase_key,
        previous_phase_name,
        next_phase_key,
        next_phase_name,
        reporting_phase_key,
        reporting_phase_name,
        previous_task_ended_at,
        next_task_started_at,
        raw_gap_minutes,
        gap_bucket,
        allowed_transition_minutes,
        excess_gap_minutes,
        previous_task_completed,
        previous_task_estimated_minutes,
        previous_task_actual_minutes,
        previous_task_over_estimate,
        next_task_assigned_before_gap,
        assignment_changed_during_gap,
        auto_category,
        auto_category_reason,
        review_required,
        source,
        source_payload
      )
      values (
        $1, $2, $3, $4, $5::date, $6, $7, $8, $9, $10, $11,
        $12, $13, $14, $15, $16::timestamptz, $17::timestamptz,
        $18, $19, $20, $21, $22, $23, $24, $25, true, $26,
        $27, $28, $29, 'hawley_worker_app', $30::jsonb
      )
      on conflict (transition_key) do update set
        worker_name = excluded.worker_name,
        worker_email = excluded.worker_email,
        previous_task_name = excluded.previous_task_name,
        next_task_name = excluded.next_task_name,
        previous_phase_key = excluded.previous_phase_key,
        previous_phase_name = excluded.previous_phase_name,
        next_phase_key = excluded.next_phase_key,
        next_phase_name = excluded.next_phase_name,
        reporting_phase_key = excluded.reporting_phase_key,
        reporting_phase_name = excluded.reporting_phase_name,
        raw_gap_minutes = excluded.raw_gap_minutes,
        gap_bucket = excluded.gap_bucket,
        excess_gap_minutes = excluded.excess_gap_minutes,
        previous_task_completed = excluded.previous_task_completed,
        previous_task_estimated_minutes = excluded.previous_task_estimated_minutes,
        previous_task_actual_minutes = excluded.previous_task_actual_minutes,
        previous_task_over_estimate = excluded.previous_task_over_estimate,
        next_task_assigned_before_gap = excluded.next_task_assigned_before_gap,
        assignment_changed_during_gap = excluded.assignment_changed_during_gap,
        auto_category = excluded.auto_category,
        auto_category_reason = excluded.auto_category_reason,
        review_required = excluded.review_required,
        source_payload = core.task_transition_events.source_payload || excluded.source_payload,
        updated_at = now()
      returning transition_event_id
    `,
    [
      `${newSession.worker_key}::${newSession.work_date}::${previous.time_session_id}->${newSession.time_session_id}`,
      newSession.worker_key,
      newSession.worker_name || previous.worker_name,
      newSession.worker_email || previous.worker_email,
      newSession.work_date,
      previous.asana_task_gid,
      previous.task_name,
      newSession.asana_task_gid,
      newSession.task_name,
      previous.reporting_phase_key || previous.phase_key,
      previous.reporting_phase_name || previous.phase_name,
      newSession.reporting_phase_key || newSession.phase_key,
      newSession.reporting_phase_name || newSession.phase_name,
      previous.reporting_phase_key || previous.phase_key,
      previous.reporting_phase_name || previous.phase_name,
      previous.stopped_at,
      newSession.started_at,
      rawGapMinutes,
      gapBucket,
      allowedTransitionMinutes,
      excessGapMinutes,
      previous.stop_reason === "complete",
      previousEstimated || null,
      previousActual || null,
      overEstimate,
      assignmentChanged,
      autoCategory,
      rawGapMinutes <= 5 ? "Gap is within expected transition allowance." : "Gap exceeds transition allowance and should be reviewed.",
      reviewRequired,
      JSON.stringify({
        previousSessionId: previous.time_session_id,
        nextSessionId: newSession.time_session_id
      })
    ]
  );

  return result.rows[0];
}

async function tryWorkerTransitionLedger(label, callback) {
  try {
    return await callback();
  } catch (error) {
    console.warn(`Hawley transition ledger skipped ${label}: ${error.message}`);
    return null;
  }
}

async function reconcileLiveScheduleForCurrentDate(date) {
  // Do not auto-stop or normalize a historical day just because someone opens
  // it in Reporting. Those corrections are live operational maintenance, not
  // report generation, and historical navigation must be a read-only path.
  if (date !== todayIso()) return;

  if (liveScheduleReconciliationState.date === date && liveScheduleReconciliationState.promise) {
    return liveScheduleReconciliationState.promise;
  }

  const reconciliation = (async () => {
    await autoCloseScheduledTimersForDate(date);
    await enforceScheduledActualsForDate(date);
  })();
  liveScheduleReconciliationState.date = date;
  liveScheduleReconciliationState.promise = reconciliation;

  try {
    return await reconciliation;
  } finally {
    // Keep only concurrent calls together. A later live request must still be
    // able to auto-stop a timer that runs into the next scheduled break.
    if (liveScheduleReconciliationState.date === date && liveScheduleReconciliationState.promise === reconciliation) {
      liveScheduleReconciliationState.promise = null;
    }
  }
}

function timeStudyLabel(value) {
  return String(value || "").trim().replace(/s+/g, " ").slice(0, 80);
}

async function closeActiveTimeStudyLaps(client, workerId, taskId, date, stoppedAt, reason, actor = null) {
  const active = await client.query(
    `
      select laps.task_time_study_lap_id, laps.started_at
      from core.task_time_study_laps laps
      join core.task_time_studies studies on studies.task_time_study_id = laps.task_time_study_id
      where studies.worker_key = $1
        and studies.asana_task_gid = $2
        and studies.work_date = $3::date
        and studies.is_active
        and laps.stopped_at is null
      for update
    `,
    [workerId, String(taskId || ""), date]
  );
  const stopDate = stoppedAt instanceof Date ? stoppedAt : new Date(stoppedAt);
  if (Number.isNaN(stopDate.getTime())) return [];
  const stoppedBy = normalizeEmail(actor?.email || "");
  const closed = [];
  for (const lap of active.rows) {
    const durationMinutes = scheduledWorkMinutesBetween(lap.started_at, stopDate, date);
    const result = await client.query(
      `
        update core.task_time_study_laps
        set stopped_at = $2::timestamptz,
            duration_minutes = $3,
            stop_reason = $4,
            stopped_by_email = $5,
            updated_at = now()
        where task_time_study_lap_id = $1
        returning task_time_study_lap_id
      `,
      [lap.task_time_study_lap_id, stopDate.toISOString(), durationMinutes, reason, stoppedBy || null]
    );
    if (result.rows[0]) closed.push(result.rows[0]);
  }
  return closed;
}

async function handleAdminTimeStudyCreate(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const employee = canonicalWorkerIdForWrites(body.employee || "");
  const taskId = String(body.taskId || "").trim();
  const date = String(body.date || todayIso()).trim();
  const label = timeStudyLabel(body.label);
  if (!employee || !taskId || !isIsoDate(date)) throw actionError("Worker, task, and work date are required.", 400);
  if (!label) throw actionError("Give the time study a short label, such as Bending.", 400);

  const { worker, task } = await assignedWorkerTaskForWrite(employee, date, taskId, actor);
  const client = await writePool.connect();
  try {
    const existing = await client.query(
      `
        select study_key, label
        from core.task_time_studies
        where worker_key = $1 and asana_task_gid = $2 and work_date = $3::date and is_active
        limit 1
      `,
      [worker.id, task.id, date]
    );
    if (existing.rows[0]) {
      return { ok: true, alreadyActive: true, studyKey: existing.rows[0].study_key, label: existing.rows[0].label };
    }
    const inserted = await client.query(
      `
        insert into core.task_time_studies (
          study_key, worker_key, worker_name, worker_email, asana_task_gid,
          task_instance_id, task_name, phase_key, phase_name, work_date, label,
          created_by_email, source_payload
        ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::date, $11, $12, $13::jsonb)
        returning study_key, label
      `,
      [
        `study:${crypto.randomUUID()}`,
        worker.id,
        worker.name,
        worker.email || "",
        task.id,
        task.taskInstanceId || null,
        task.title || "",
        phaseKeyForTask(task),
        phaseNameForTask(task),
        date,
        label,
        normalizeEmail(actor?.email || "") || null,
        JSON.stringify({ createdFrom: "hawley_worker_manager_page", createdBy: authActorSummary(actor) })
      ]
    );
    return { ok: true, studyKey: inserted.rows[0].study_key, label: inserted.rows[0].label };
  } finally {
    client.release();
  }
}

function manualStudyEndAt(date, endTime = "") {
  const clock = String(endTime || "").trim();
  if (!clock) return new Date();
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(clock)) {
    throw actionError("Observed end time must use 24-hour HH:MM format.", 400);
  }
  const value = dateAtZonedClock(date, clock);
  if (!value) throw actionError("Observed end time could not be read.", 400);
  return value;
}

async function handleAdminTimeStudyManualLap(req, studyKey) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const employee = canonicalWorkerIdForWrites(body.employee || "");
  const taskId = String(body.taskId || "").trim();
  const date = String(body.date || todayIso()).trim();
  const durationMinutes = Math.round(Number(body.durationMinutes || 0));
  const notes = String(body.notes || "").trim().slice(0, 1000);
  if (!employee || !taskId || !isIsoDate(date)) throw actionError("Worker, task, and work date are required.", 400);
  if (!Number.isFinite(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440) {
    throw actionError("Observed study time must be between 1 and 1,440 minutes.", 400);
  }

  const { worker, task } = await assignedWorkerTaskForWrite(employee, date, taskId, actor);
  const client = await writePool.connect();
  try {
    await client.query("begin");
    const studyResult = await client.query(
      `
        select * from core.task_time_studies
        where study_key = $1 and worker_key = $2 and asana_task_gid = $3 and work_date = $4::date
        for update
      `,
      [studyKey, worker.id, task.id, date]
    );
    const study = studyResult.rows[0];
    if (!study) throw actionError("That study was not found on this worker task.", 404);
    const endedAt = manualStudyEndAt(date, body.observedEndTime);
    const startedAt = new Date(endedAt.getTime() - durationMinutes * 60000);
    const lap = await client.query(
      `
        insert into core.task_time_study_laps (
          lap_key, task_time_study_id, started_at, stopped_at, duration_minutes,
          stop_reason, started_by_email, stopped_by_email, capture_mode, notes, source_payload
        ) values ($1, $2, $3::timestamptz, $4::timestamptz, $5, 'admin_retroactive', $6, $6, 'manual_retroactive', $7, $8::jsonb)
        returning lap_key, started_at, stopped_at, duration_minutes
      `,
      [
        `study-lap:${crypto.randomUUID()}`,
        study.task_time_study_id,
        startedAt.toISOString(),
        endedAt.toISOString(),
        durationMinutes,
        normalizeEmail(actor?.email || "") || null,
        notes || null,
        JSON.stringify({ enteredFrom: "hawley_admin_retroactive_entry", actor: authActorSummary(actor) })
      ]
    );
    await client.query("commit");
    return { ok: true, studyKey, mode: "manual_retroactive", lap: lap.rows[0] };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function reportDate(value, fallback) {
  const candidate = String(value || "").trim();
  return isIsoDate(candidate) ? candidate : fallback;
}

async function timeStudyReportRows(fromDate, toDate) {
  const result = await pool.query(
    `
      select
        studies.label as study_label,
        studies.work_date::text,
        studies.worker_name,
        studies.worker_email,
        studies.task_name,
        studies.phase_name,
        studies.asana_task_gid,
        laps.started_at,
        laps.stopped_at,
        laps.duration_minutes,
        laps.capture_mode,
        laps.notes,
        laps.stop_reason,
        laps.created_at as recorded_at
      from core.task_time_study_laps laps
      join core.task_time_studies studies on studies.task_time_study_id = laps.task_time_study_id
      where studies.work_date between $1::date and $2::date
      order by studies.work_date desc, studies.label, studies.worker_name, laps.started_at
    `,
    [fromDate, toDate]
  );
  return result.rows;
}

async function handleAdminTimeStudyReport(req, url, res) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const today = todayIso();
  const defaultFrom = new Date(`${today}T12:00:00Z`);
  defaultFrom.setUTCDate(defaultFrom.getUTCDate() - 89);
  const fromDate = reportDate(url.searchParams.get("from"), defaultFrom.toISOString().slice(0, 10));
  const toDate = reportDate(url.searchParams.get("to"), today);
  if (fromDate > toDate) throw actionError("Report start date must be on or before its end date.", 400);
  const rows = await timeStudyReportRows(fromDate, toDate);
  sendCsv(res, 200, `hawley-time-studies-${fromDate}-to-${toDate}.csv`, [
    ["Study", "Work Date", "Worker", "Worker Email", "Task", "Phase", "Asana Task GID", "Observed Start", "Observed End", "Study Minutes", "Capture Mode", "Note", "Stop Reason", "Recorded At"],
    ...rows.map(row => [
      row.study_label,
      row.work_date,
      row.worker_name,
      row.worker_email,
      row.task_name,
      row.phase_name,
      row.asana_task_gid,
      row.started_at ? new Date(row.started_at).toISOString() : "",
      row.stopped_at ? new Date(row.stopped_at).toISOString() : "",
      row.duration_minutes,
      row.capture_mode,
      row.notes,
      row.stop_reason,
      row.recorded_at ? new Date(row.recorded_at).toISOString() : ""
    ])
  ]);
}

async function handleAdminTimeStudyEnd(req, studyKey) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const client = await writePool.connect();
  try {
    await client.query("begin");
    const studyResult = await client.query(
      `select * from core.task_time_studies where study_key = $1 and is_active for update`,
      [studyKey]
    );
    const study = studyResult.rows[0];
    if (!study) throw actionError("This time study is already inactive or was not found.", 404);
    const now = effectiveScheduledStopDate(new Date(), String(study.work_date)) || new Date();
    await closeActiveTimeStudyLaps(client, study.worker_key, study.asana_task_gid, String(study.work_date), now, "study_ended", actor);
    await client.query(
      `
        update core.task_time_studies
        set is_active = false, ended_at = $2::timestamptz, ended_by_email = $3, ended_reason = 'admin_ended', updated_at = now()
        where task_time_study_id = $1
      `,
      [study.task_time_study_id, now.toISOString(), normalizeEmail(actor?.email || "") || null]
    );
    await client.query("commit");
    return { ok: true, studyKey, ended: true };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function handleTimeStudyLap(req) {
  const body = await readJsonBody(req);
  const action = String(body.action || "").trim().toLowerCase();
  const employee = canonicalWorkerIdForWrites(body.employee || "");
  const taskId = String(body.taskId || "").trim();
  const studyKey = String(body.studyKey || "").trim();
  const date = String(body.date || todayIso()).trim();
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  if (!['start', 'stop'].includes(action)) throw actionError("Time-study action must be start or stop.", 400);
  requireWorkerAccess(actor, employee);
  if (!employee || !taskId || !studyKey || !isIsoDate(date)) throw actionError("Study, worker, task, and work date are required.", 400);

  const { worker, task } = await assignedWorkerTaskForWrite(employee, date, taskId, actor);
  const client = await writePool.connect();
  try {
    await client.query("begin");
    const studyResult = await client.query(
      `
        select * from core.task_time_studies
        where study_key = $1 and worker_key = $2 and asana_task_gid = $3 and work_date = $4::date and is_active
        for update
      `,
      [studyKey, worker.id, task.id, date]
    );
    const study = studyResult.rows[0];
    if (!study) throw actionError("That time study is no longer active for this task.", 409);
    const now = new Date();
    const eventAt = effectiveScheduledStopDate(now, date) || now;
    if (action === "start") {
      const timer = await readLiveActualRow(client, ledgerKeyForWorkerTask(worker.id, date, task.id));
      if (!timer?.startedAt) throw actionError("Start the normal task timer before starting this study lap.", 409);
      const otherOpen = await client.query(
        `
          select studies.label
          from core.task_time_study_laps laps
          join core.task_time_studies studies on studies.task_time_study_id = laps.task_time_study_id
          where studies.worker_key = $1 and studies.work_date = $2::date and laps.stopped_at is null
          limit 1
        `,
        [worker.id, date]
      );
      if (otherOpen.rows[0]) throw actionError(`Stop the existing ${otherOpen.rows[0].label} study lap first.`, 409);
      const lap = await client.query(
        `
          insert into core.task_time_study_laps (
            lap_key, task_time_study_id, started_at, started_by_email, source_payload
          ) values ($1, $2, $3::timestamptz, $4, $5::jsonb)
          returning lap_key, started_at
        `,
        [
          `study-lap:${crypto.randomUUID()}`,
          study.task_time_study_id,
          eventAt.toISOString(),
          normalizeEmail(actor?.email || "") || null,
          JSON.stringify({ startedFrom: "hawley_worker_page", actor: authActorSummary(actor) })
        ]
      );
      await client.query("commit");
      return { ok: true, action, studyKey, startedAt: lap.rows[0].started_at };
    }

    const closed = await closeActiveTimeStudyLaps(client, worker.id, task.id, date, eventAt, "worker_stopped", actor);
    if (!closed.length) throw actionError("There is no running study lap to stop.", 409);
    await client.query("commit");
    return { ok: true, action, studyKey, stoppedAt: eventAt.toISOString() };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function workerAppIssueType(value) {
  const type = String(value || "app_issue").trim().toLowerCase();
  return ["app_issue", "task_not_visible", "timer_failed", "assignment_mismatch", "other"].includes(type)
    ? type
    : "app_issue";
}

async function handleWorkerAppIssueReport(req) {
  const body = await readJsonBody(req);
  const employee = canonicalWorkerIdForWrites(body.employee || "");
  const date = String(body.date || todayIso()).trim();
  const detail = String(body.detail || "").trim().replace(/s+/g, " ").slice(0, 800);
  const issueType = workerAppIssueType(body.issueType);
  const authActor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  if (!employee || !isIsoDate(date)) throw actionError("Worker and work date are required.", 400);
  requireWorkerAccess(authActor, employee);
  if (!detail) throw actionError("Briefly describe what Hawley did or did not do.", 400);

  const worker = await configuredWorkerForId(employee);
  if (!worker) throw actionError("Worker was not found in the active Work Force roster.", 404);
  const result = await writePool.query(
    `
      insert into core.worker_app_issue_reports (
        issue_key, worker_key, worker_name, worker_email, work_date,
        issue_type, detail, status, reported_by_email, source_payload
      ) values ($1, $2, $3, $4, $5::date, $6, $7, 'open', $8, $9::jsonb)
      returning issue_key, reported_at::text
    `,
    [
      `issue:${crypto.randomUUID()}`,
      employee,
      worker.worker_name || "",
      worker.worker_email || "",
      date,
      issueType,
      detail,
      normalizeEmail(authActor?.email || worker.worker_email || "") || null,
      JSON.stringify({ actor: authActorSummary(authActor), reportedFrom: "hawley_worker_page" })
    ]
  );
  return {
    ok: true,
    issueKey: result.rows[0].issue_key,
    reportedAt: result.rows[0].reported_at,
    message: "Issue recorded for manager review. It will not change your logged time or task data."
  };
}

async function handleWorkerTaskAction(req) {
  const body = await readJsonBody(req);
  const action = String(body.action || "").trim().toLowerCase();
  const employee = canonicalWorkerIdForWrites(body.employee || "");
  const taskId = String(body.taskId || "").trim();
  const date = String(body.date || todayIso()).trim();
  const authActor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;

  if (!["start", "stop", "release", "complete", "reopen"].includes(action)) {
    throw actionError("Action must be start, stop, release, complete, or reopen.", 400);
  }
  requireWorkerAccess(authActor, employee);
  if (action === "reopen") {
    requireManagerActor(authActor);
  }
  if (!employee || !workerWritesAllowed(employee)) {
    throw actionError("Live worker writes are not enabled for this employee.", 403, {
      mode: authStatusPayload().mode,
      writeWorkerIds: workerWriteIds()
    });
  }
  if (!taskId) throw actionError("Task ID is required.", 400);
  if (!isIsoDate(date)) throw actionError("Date must be YYYY-MM-DD.", 400);

  if (action === "start") {
    await autoCloseScheduledTimersForDate(date);
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const ledgerKey = ledgerKeyForWorkerTask(employee, date, taskId);
  const client = await writePool.connect();
  let workerTimerLockKey = "";

  try {
    workerTimerLockKey = await acquireWorkerDayTimerLock(client, employee, date);
    let worker;
    let task;
    let currentRecord = null;

    if (action === "release" || action === "reopen") {
      // A manager must be able to release a timer or reopen a completed task
      // even when the underlying task is no longer in today's assignment
      // payload. The live timer ledger is the authoritative record for these
      // narrowly scoped corrections.
      currentRecord = await readLiveActualRecord(client, ledgerKey);
      if (currentRecord) {
        worker = workerFromActualRow(currentRecord);
        task = taskFromActualRow(currentRecord);
      }
    }

    if (!worker || !task) {
      ({ worker, task } = await assignedWorkerTaskForWrite(employee, date, taskId, authActor));
    }

    if (task.assignmentRole === "helper" && (action === "complete" || action === "reopen")) {
      throw actionError("You are helping on this task. The assignee marks it complete.", 409, { code: "HELPER_CANNOT_COMPLETE" });
    }

    const authAudit = actorAuditPayload(authActor, worker.id);
    if (!currentRecord) currentRecord = await readLiveActualRecord(client, ledgerKey);
    let current = liveTimerFromRow(currentRecord);

    if (action === "start" && isCncParallelOperator(worker) && isCncProgramTask(task)) {
      throw actionError("Use Start cut for a CNC sheet. This keeps machine runtime separate from David's labor time.", 409, {
        code: "CNC_CUT_CONTROL_REQUIRED"
      });
    }

    if (action === "reopen") {
      if (!current || !current.completed) {
        throw actionError("This task is not recorded as completed in the Hawley timer ledger.", 409);
      }

      const token = process.env.ASANA_PAT;
      if (!token) {
        throw actionError("ASANA_PAT is not configured for manager completion overrides.", 503);
      }

      // Asana remains the completion source of truth. Keep all recorded time
      // and the posted-minute watermark intact, so a later re-completion only
      // posts newly worked time rather than duplicating Cesar's original time.
      await updateAsanaTask(token, task.id, { completed: false });
      await createAsanaStory(token, task.id, `Hawley manager reopened this task. Existing logged time remains recorded.`);
      const saved = await upsertLiveWorkerActual(client, worker, task, date, {
        ...current,
        startedAt: "",
        accumulatedMinutes: current.accumulatedMinutes,
        actualMinutes: current.actualMinutes,
        asanaPostedMinutes: current.asanaPostedMinutes
      }, {
        actualMinutes: current.actualMinutes,
        timerMinutes: current.accumulatedMinutes,
        asanaPostedMinutes: current.asanaPostedMinutes,
        completed: false,
        completionPending: false,
        timeEntryCreated: current.timeEntryCreated,
        sourceLabel: "Hawley manager completion override",
        seenAt: nowIso,
        authActor
      });
      await tryWorkerTransitionLedger("reopen", async () => {
        await recordWorkerTaskEvent(client, worker, task, date, "reopen", nowIso, {
          authActor,
          payload: {
            ...authAudit,
            ledgerKey,
            preservedActualMinutes: saved.actualMinutes,
            preservedAsanaPostedMinutes: saved.asanaPostedMinutes
          }
        });
      });

      return {
        ok: true,
        action,
        taskId,
        elapsedMinutes: saved.actualMinutes || 0,
        completed: false,
        reopened: true
      };
    }

    if (action === "start") {
      // A direct Asana reopen can arrive after Hawley has completed the
      // ledger row. Preserve recorded minutes and the posting watermark, but
      // reconcile the local completion flag so the task can be resumed.
      if (current?.completed && sourceReopenedAfterLedger(task, currentRecord)) {
        const reopened = await upsertLiveWorkerActual(client, worker, task, date, {
          ...current,
          startedAt: "",
          accumulatedMinutes: current.accumulatedMinutes,
          actualMinutes: current.actualMinutes,
          asanaPostedMinutes: current.asanaPostedMinutes
        }, {
          actualMinutes: current.actualMinutes,
          timerMinutes: current.accumulatedMinutes,
          asanaPostedMinutes: current.asanaPostedMinutes,
          completed: false,
          completionPending: false,
          timeEntryCreated: current.timeEntryCreated,
          sourceLabel: "Hawley completion synchronized from Asana reopen",
          seenAt: nowIso,
          authActor
        });
        current = {
          ...current,
          completed: false,
          startedAt: "",
          accumulatedMinutes: reopened.timerMinutes,
          actualMinutes: reopened.actualMinutes,
          asanaPostedMinutes: reopened.asanaPostedMinutes
        };
        await tryWorkerTransitionLedger("source-reopen", async () => {
          await recordWorkerTaskEvent(client, worker, task, date, "reopen", nowIso, {
            authActor,
            payload: {
              ...authAudit,
              ledgerKey,
              source: "asana_reopen_sync",
              preservedActualMinutes: reopened.actualMinutes,
              preservedAsanaPostedMinutes: reopened.asanaPostedMinutes
            }
          });
        });
      }
      if (current?.completed) {
        throw actionError("This task is already completed in the Hawley timer ledger.", 409);
      }
      if (current?.startedAt) {
        return {
          ok: true,
          action,
          taskId,
          startedAt: current.startedAt,
          accumulatedMinutes: current.accumulatedMinutes,
          elapsedMinutes: liveTimerElapsedMinutes(current, now, date),
          completed: false
        };
      }

      if (!isWithinScheduledWorkWindow(now, date)) {
        throw actionError("Timers can only be started during scheduled shop time: 7:00 AM-3:30 PM, excluding breaks and lunch.", 409, {
          code: "OUTSIDE_SCHEDULED_WORK_TIME"
        });
      }

      const blocking = await blockingLiveTimerForWorker(client, worker.id, date, task.id, {
        allowParallelAdmin: isParallelAdminTask(task)
      });
      if (blocking) {
        throw actionError(
          isParallelAdminTask(task)
            ? "Stop the active production timer before starting parallel Engineering Changes tracking."
            : "Stop the active Engineering Changes timer or complete the current task before starting a production timer.",
          409,
          {
            code: "TIMER_SESSION_BLOCKED",
            blockingTaskId: blocking.taskId,
            blockingTaskName: blocking.taskName || ""
          }
        );
      }

      if (isParallelAdminTask(task)) {
        const activeParallelResult = await client.query(`
          select count(*)::int as count
          from hb.worker_daily_task_actuals
          where worker_key = $1
            and work_date = $2::date
            and coalesce(completed, false) = false
            and source_system = $3
            and coalesce(fields_json ->> 'Timer Started At', '') <> ''
            and (
              coalesce(fields_json ->> 'Tracking Mode', '') = 'parallel_admin'
              or lower(coalesce(fields_json ->> 'Cycle', '')) = 'engineering changes'
            )
        `, [worker.id, date, LIVE_WORKER_SOURCE]);
        if (Number(activeParallelResult.rows[0]?.count || 0) >= ADMIN_PARALLEL_MAX_ACTIVE_TIMERS) {
          throw actionError(`A maximum of ${ADMIN_PARALLEL_MAX_ACTIVE_TIMERS} parallel Engineering Changes timers is allowed. Stop one before starting another.`, 409, {
            code: "ADMIN_PARALLEL_TIMER_LIMIT"
          });
        }
      }

      const timer = {
        startedAt: nowIso,
        accumulatedMinutes: Number(current?.accumulatedMinutes || 0),
        actualMinutes: Number(current?.actualMinutes || 0),
        asanaPostedMinutes: Number(current?.asanaPostedMinutes || 0)
      };
      const saved = await upsertLiveWorkerActual(client, worker, task, date, timer, {
        actualMinutes: timer.actualMinutes,
        timerMinutes: timer.accumulatedMinutes,
        asanaPostedMinutes: timer.asanaPostedMinutes,
        sourceLabel: "Hawley timer started",
        seenAt: nowIso,
        authActor
      });
      await tryWorkerTransitionLedger("start", async () => {
        await recordWorkerTaskEvent(client, worker, task, date, "start", nowIso, {
          authActor,
          payload: {
            ...authAudit,
            startedAt: saved.startedAt,
            accumulatedMinutes: saved.accumulatedMinutes,
            ledgerKey
          }
        });
        const session = await startTimeSession(client, worker, task, date, saved.startedAt || nowIso, {
          action: "start",
          ...authAudit,
          ledgerKey,
          accumulatedMinutes: saved.accumulatedMinutes
        });
        await createTransitionForNewSession(client, worker, session);
      });

      return {
        ok: true,
        action,
        taskId,
        startedAt: saved.startedAt,
        accumulatedMinutes: saved.accumulatedMinutes,
        elapsedMinutes: liveTimerElapsedMinutes(saved, now, date),
        completed: false
      };
    }

    let stoppedCncRun = null;
    if (action === "complete" && isCncParallelOperator(worker) && isCncProgramTask(task)) {
      const activeCncRun = await client.query(`
        select machine_run_key
        from core.cnc_machine_runs
        where worker_key = $1
          and asana_task_gid = $2
          and work_date = $3::date
          and status = 'running'
        limit 1
      `, [worker.id, task.id, date]);
      if (activeCncRun.rows[0]) {
        throw actionError("Stop the active CNC cut before completing this sheet.", 409, {
          code: "CNC_CUT_STILL_RUNNING"
        });
      }
      const stoppedResult = await client.query(`
        select machine_run_key
        from core.cnc_machine_runs
        where worker_key = $1
          and asana_task_gid = $2
          and work_date = $3::date
          and status in ('stopped', 'completed')
        order by stopped_at desc nulls last
        limit 1
      `, [worker.id, task.id, date]);
      stoppedCncRun = stoppedResult.rows[0] || null;
      if (!stoppedCncRun) {
        throw actionError("Start and stop the CNC cut before completing this sheet.", 409, {
          code: "CNC_CUT_NOT_RECORDED"
        });
      }
    }

    if (!current) {
      if (!(action === "complete" && stoppedCncRun)) {
        throw actionError("Start the timer before stopping or completing this task.", 409);
      }
      current = {
        startedAt: "",
        accumulatedMinutes: 0,
        actualMinutes: 0,
        asanaPostedMinutes: 0,
        completed: false,
        timeEntryCreated: false
      };
    }

    const eventAt = effectiveScheduledStopDate(now, date) || now;
    const eventIso = eventAt.toISOString();
    const elapsedMinutes = liveTimerElapsedMinutes(current, eventAt, date);
    const actualMinutes = liveTimerTotalActualMinutes(current, eventAt, date);
    const segmentMinutes = runningSegmentMinutes(current, eventAt, date);
    if (["stop", "release", "complete"].includes(action)) {
      await closeActiveTimeStudyLaps(client, worker.id, task.id, date, eventAt, `parent_${action}`, authActor);
    }
    if (action === "stop") {
      const saved = await upsertLiveWorkerActual(client, worker, task, date, {
        ...current,
        startedAt: "",
        accumulatedMinutes: elapsedMinutes,
        actualMinutes
      }, {
        actualMinutes,
        timerMinutes: elapsedMinutes,
        asanaPostedMinutes: current.asanaPostedMinutes,
        sourceLabel: "Hawley timer stopped",
        seenAt: eventIso,
        authActor
      });
      await tryWorkerTransitionLedger("stop", async () => {
        await closeTimeSession(client, worker, task, date, current.startedAt, eventIso, "stop", segmentMinutes, {
          action: "stop",
          ...authAudit,
          ledgerKey,
          elapsedMinutes,
          actualMinutes
        });
        await recordWorkerTaskEvent(client, worker, task, date, "stop", eventIso, {
          authActor,
          durationMinutes: segmentMinutes || elapsedMinutes,
          payload: {
            ...authAudit,
            accumulatedMinutes: saved.accumulatedMinutes,
            actualMinutes: saved.actualMinutes,
            ledgerKey
          }
        });
      });

      return {
        ok: true,
        action,
        taskId,
        startedAt: "",
        accumulatedMinutes: saved.accumulatedMinutes,
        elapsedMinutes: saved.accumulatedMinutes,
        completed: false
      };
    }

    if (action === "release") {
      if (current.completed) {
        throw actionError("This task is already completed in the Hawley timer ledger.", 409);
      }

      const saved = await upsertLiveWorkerActual(client, worker, task, date, {
        ...current,
        startedAt: "",
        accumulatedMinutes: 0,
        actualMinutes
      }, {
        actualMinutes,
        timerMinutes: 0,
        asanaPostedMinutes: current.asanaPostedMinutes,
        sourceLabel: "Hawley timer session ended",
        seenAt: eventIso,
        authActor
      });
      await tryWorkerTransitionLedger("release", async () => {
        await closeTimeSession(client, worker, task, date, current.startedAt, eventIso, "release", segmentMinutes, {
          action: "release",
          ...authAudit,
          ledgerKey,
          elapsedMinutes,
          actualMinutes
        });
        await recordWorkerTaskEvent(client, worker, task, date, "release", eventIso, {
          authActor,
          durationMinutes: segmentMinutes || elapsedMinutes,
          payload: {
            ...authAudit,
            elapsedMinutes,
            actualMinutes: saved.actualMinutes || actualMinutes,
            ledgerKey
          }
        });
      });
      const releasedResidualTimers = actorIsManager(authActor)
        ? await releaseResidualWorkerTimerBlockers(client, worker, date, ledgerKey, eventAt, authActor)
        : [];

      return {
        ok: true,
        action,
        taskId,
        startedAt: "",
        accumulatedMinutes: 0,
        elapsedMinutes,
        actualMinutes: saved.actualMinutes || actualMinutes,
        completed: false,
        released: true,
        releasedResidualTimerCount: releasedResidualTimers.length
      };
    }

    if (actualMinutes <= 0 && !stoppedCncRun) {
      throw actionError("Start the timer before completing this task.", 409);
    }
    if (current.completed && current.timeEntryCreated) {
      return {
        ok: true,
        action,
        taskId,
        elapsedMinutes: current.actualMinutes || current.accumulatedMinutes,
        completed: true,
        alreadyCompleted: true
      };
    }

    const token = process.env.ASANA_PAT;
    if (!token) {
      throw actionError("ASANA_PAT is not configured for live completion writes.", 503);
    }

    await upsertLiveWorkerActual(client, worker, task, date, {
      ...current,
      startedAt: "",
      accumulatedMinutes: elapsedMinutes,
      actualMinutes
    }, {
      actualMinutes,
      timerMinutes: elapsedMinutes,
      asanaPostedMinutes: current.asanaPostedMinutes,
      completionPending: true,
      timeEntryCreated: current.timeEntryCreated,
      sourceLabel: "Hawley completion pending",
      seenAt: eventIso,
      authActor
    });
    await tryWorkerTransitionLedger("complete", async () => {
      await closeTimeSession(client, worker, task, date, current.startedAt, eventIso, "complete", segmentMinutes, {
        action: "complete",
        ...authAudit,
        ledgerKey,
        elapsedMinutes,
        actualMinutes
      });
      await recordWorkerTaskEvent(client, worker, task, date, "complete", eventIso, {
        authActor,
        durationMinutes: segmentMinutes || elapsedMinutes,
        syncStatus: "pending",
        payload: {
          ...authAudit,
          elapsedMinutes,
          actualMinutes,
          unpostedMinutes: Math.max(0, actualMinutes - Number(current.asanaPostedMinutes || 0)),
          ledgerKey
        }
      });
    });

    const unpostedMinutes = Math.max(0, actualMinutes - Number(current.asanaPostedMinutes || 0));
    const postedMinutes = Number(current.asanaPostedMinutes || 0) + unpostedMinutes;
    if (unpostedMinutes > 0) {
      await createTimeTrackingEntry(token, task.id, unpostedMinutes, date);
      await upsertLiveWorkerActual(client, worker, task, date, {
        ...current,
        startedAt: "",
        accumulatedMinutes: elapsedMinutes,
        actualMinutes,
        asanaPostedMinutes: postedMinutes
      }, {
        actualMinutes,
        timerMinutes: elapsedMinutes,
        asanaPostedMinutes: postedMinutes,
        completionPending: true,
        timeEntryCreated: true,
        sourceLabel: "Hawley Asana time posted",
        seenAt: eventIso,
        authActor
      });
    }

    await updateAsanaTask(token, task.id, { completed: true });
    await createAsanaStory(token, task.id, stoppedCncRun
      ? `Hawley CNC cut recorded ${formatTimerMinutes(actualMinutes)} of operator support time; machine runtime is stored separately.`
      : `Hawley worker pilot timer logged ${formatTimerMinutes(elapsedMinutes)}.`);
    const saved = await upsertLiveWorkerActual(client, worker, task, date, {
      ...current,
      startedAt: "",
      accumulatedMinutes: elapsedMinutes,
      actualMinutes,
      asanaPostedMinutes: Math.max(postedMinutes, current.asanaPostedMinutes || 0)
    }, {
      actualMinutes,
      timerMinutes: elapsedMinutes,
      asanaPostedMinutes: Math.max(postedMinutes, current.asanaPostedMinutes || 0),
      completed: true,
      completionPending: false,
      timeEntryCreated: true,
      sourceLabel: "Hawley task completed",
      seenAt: eventIso,
      authActor
    });

    return {
      ok: true,
      action,
      taskId,
      elapsedMinutes: saved.actualMinutes || actualMinutes,
      completed: true
    };
  } finally {
    await releaseWorkerDayTimerLock(client, workerTimerLockKey);
    client.release();
  }
}

function numberField(row, key) {
  const value = Number(row?.[key]);
  return Number.isFinite(value) ? value : 0;
}

function workerCapacityFlagPayload(worker) {
  const productiveMinutes = Number(worker.productiveTaskMinutes ?? worker.actualTimeLoggedMinutes ?? worker.actualTimeTotalMinutes ?? 0);
  const productiveUtilizationPercent = Number(worker.productiveUtilizationPercent || (
    SHOP_DAILY_AVAILABLE_MINUTES ? productiveMinutes / SHOP_DAILY_AVAILABLE_MINUTES * 100 : 0
  ));
  if (productiveMinutes <= SHOP_DAILY_AVAILABLE_MINUTES && productiveUtilizationPercent <= 100) return null;
  return {
    code: OVER_CAPACITY_FLAG,
    severity: "red",
    workerKey: worker.workerKey || worker.id || "",
    workerName: worker.workerName || worker.name || "",
    productiveTaskMinutes: productiveMinutes,
    productiveTaskHours: round(productiveMinutes / 60, 2),
    maxProductiveMinutes: SHOP_DAILY_AVAILABLE_MINUTES,
    maxProductiveHours: SHOP_DAILY_AVAILABLE_HOURS,
    productiveUtilizationPercent: round(productiveUtilizationPercent, 2),
    message: "Daily productive time exceeds the 7h40m shop capacity."
  };
}

function dataQualityFlagsForWorkers(workers) {
  return (workers || []).map(workerCapacityFlagPayload).filter(Boolean);
}

function textKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function phaseSlug(value) {
  return String(value || "unspecified")
    .toLowerCase()
    .replace(/_/g, "-")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "unspecified";
}

function phaseMatches(row, phaseFilter) {
  if (!phaseFilter) return true;
  const wanted = textKey(phaseFilter);
  return [
    row.phase_key,
    row.phaseKey,
    row.phaseSlug,
    row.phase_name,
    row.phaseName,
    phaseSlug(row.phase_key || row.phaseKey)
  ].some(value => textKey(value) === wanted);
}

function workerMatches(row, workerFilter) {
  if (!workerFilter) return true;
  const wanted = textKey(workerFilter);
  return [
    row.worker_key,
    row.workerKey,
    row.workerSlug,
    row.worker_email,
    row.workerEmail,
    row.worker_name,
    row.workerName,
    row.worker_identity,
    row.workerIdentity
  ].some(value => textKey(value) === wanted);
}

function transitionStats(rows) {
  const transitionRows = Array.isArray(rows) ? rows : [];
  const taskSwitchCount = transitionRows.filter(row =>
    String(row.previousTaskGid || "") &&
    String(row.nextTaskGid || "") &&
    String(row.previousTaskGid || "") !== String(row.nextTaskGid || "")
  ).length;
  const reviewRequiredCount = transitionRows.filter(row => row.reviewRequired).length;
  const unreviewedCount = transitionRows.filter(row => row.reviewRequired && !row.reviewedAt).length;
  return {
    transitionCount: transitionRows.length,
    taskSwitchCount,
    handoffGapCount: transitionRows.filter(row => row.previousTaskCompleted || String(row.previousTaskGid || "") !== String(row.nextTaskGid || "")).length,
    totalTransitionMinutes: round(transitionRows.reduce((sum, row) => sum + Number(row.rawGapMinutes || 0), 0), 2),
    excessTransitionMinutes: round(transitionRows.reduce((sum, row) => sum + Number(row.excessGapMinutes || 0), 0), 2),
    reviewRequiredCount,
    unreviewedTransitionCount: unreviewedCount,
    reviewedTransitionCount: transitionRows.filter(row => row.reviewedAt).length,
    maxTransitionMinutes: round(Math.max(0, ...transitionRows.map(row => Number(row.rawGapMinutes || 0))), 2),
    assignmentChangeCount: transitionRows.filter(row => row.assignmentChangedDuringGap).length
  };
}

function categoryPayload(row) {
  return {
    categoryKey: row.category_key,
    displayName: row.display_name,
    categoryGroup: row.category_group,
    displayOrder: numberField(row, "display_order"),
    managerSelectable: Boolean(row.manager_selectable),
    notes: row.notes || ""
  };
}

function transitionPayload(row) {
  return {
    transitionEventId: numberField(row, "transition_event_id"),
    transitionKey: row.transition_key || "",
    workerKey: row.worker_key || "",
    workerName: row.worker_name || "",
    workerEmail: row.worker_email || "",
    workerIdentity: row.worker_identity || "",
    workerSlug: slugifyWorker({ workerEmail: row.worker_email, workerName: row.worker_name }),
    workDate: row.work_date ? String(row.work_date).slice(0, 10) : "",
    previousTaskGid: row.previous_task_gid || "",
    previousTaskName: row.previous_task_name || "",
    nextTaskGid: row.next_task_gid || "",
    nextTaskName: row.next_task_name || "",
    previousPhaseKey: row.previous_phase_key || "",
    previousPhaseName: row.previous_phase_name || "",
    nextPhaseKey: row.next_phase_key || "",
    nextPhaseName: row.next_phase_name || "",
    phaseKey: row.reporting_phase_key || "",
    phaseName: row.reporting_phase_name || "",
    phaseSlug: phaseSlug(row.reporting_phase_key),
    previousTaskEndedAt: row.previous_task_ended_at || "",
    nextTaskStartedAt: row.next_task_started_at || "",
    rawGapMinutes: numberField(row, "raw_gap_minutes"),
    gapBucket: row.gap_bucket || "",
    gapBucketName: row.gap_bucket_name || row.gap_bucket || "",
    allowedTransitionMinutes: numberField(row, "allowed_transition_minutes"),
    excessGapMinutes: numberField(row, "excess_gap_minutes"),
    previousTaskCompleted: Boolean(row.previous_task_completed),
    previousTaskEstimatedMinutes: numberField(row, "previous_task_estimated_minutes"),
    previousTaskActualMinutes: numberField(row, "previous_task_actual_minutes"),
    previousTaskOverEstimate: Boolean(row.previous_task_over_estimate),
    nextTaskAssignedBeforeGap: Boolean(row.next_task_assigned_before_gap),
    assignmentChangedDuringGap: Boolean(row.assignment_changed_during_gap),
    loggedOutAlertTriggered: Boolean(row.logged_out_alert_triggered),
    overEstimateAlertTriggered: Boolean(row.over_estimate_alert_triggered),
    autoCategory: row.auto_category || "",
    autoCategoryName: row.auto_category_name || "",
    autoCategoryGroup: row.auto_category_group || "",
    autoCategoryReason: row.auto_category_reason || "",
    reviewRequired: Boolean(row.review_required),
    managerCategory: row.manager_category || "",
    managerCategoryName: row.manager_category_name || "",
    managerCategoryGroup: row.manager_category_group || "",
    managerNotes: row.manager_notes || "",
    reviewedBy: row.reviewed_by || "",
    reviewedAt: row.reviewed_at || "",
    managerFlagged: Boolean(row.manager_flagged),
    createdAt: row.created_at || "",
    updatedAt: row.updated_at || ""
  };
}

function phaseSummaryPayload(row, transitions = []) {
  const stats = transitionStats(transitions);
  return {
    workDate: row.work_date ? String(row.work_date).slice(0, 10) : "",
    phaseKey: row.phase_key || "",
    phaseName: row.phase_name || row.phase_key || "Unspecified",
    phaseSlug: phaseSlug(row.phase_key),
    totalActualTaskMinutes: numberField(row, "total_actual_task_minutes"),
    totalActualTaskHours: numberField(row, "total_actual_task_hours"),
    totalTransitionMinutes: numberField(row, "total_transition_minutes") || stats.totalTransitionMinutes,
    excessTransitionMinutes: numberField(row, "excess_transition_minutes") || stats.excessTransitionMinutes,
    totalEstimatedMinutes: numberField(row, "total_estimated_minutes"),
    efficiencyPercent: numberField(row, "efficiency_percent"),
    assignedTaskCount: numberField(row, "assigned_task_count"),
    completedTaskCount: numberField(row, "completed_task_count"),
    assignedVsCompletedPercent: numberField(row, "assigned_vs_completed_percent"),
    startedTaskCount: numberField(row, "started_task_count"),
    workerCount: numberField(row, "worker_count"),
    assignedWorkerCount: numberField(row, "assigned_worker_count"),
    taskChurnCount: numberField(row, "task_churn_count"),
    gapsRequiringReviewCount: numberField(row, "gaps_requiring_review_count") || stats.reviewRequiredCount,
    reviewedGapCount: numberField(row, "reviewed_gap_count") || stats.reviewedTransitionCount,
    unreviewedGapCount: numberField(row, "unreviewed_gap_count") || stats.unreviewedTransitionCount,
    transitionStats: stats,
    topTransitionCategory: row.top_transition_category || "",
    topManagerCategoryGroup: row.top_manager_category_group || ""
  };
}

function workerPhaseSummaryPayload(row, transitions = []) {
  const stats = transitionStats(transitions);
  return {
    workDate: row.work_date ? String(row.work_date).slice(0, 10) : "",
    workerKey: row.worker_key || "",
    workerName: row.worker_name || "",
    workerEmail: row.worker_email || "",
    workerSlug: slugifyWorker({ workerEmail: row.worker_email, workerName: row.worker_name }),
    phaseKey: row.phase_key || "",
    phaseName: row.phase_name || row.phase_key || "Unspecified",
    phaseSlug: phaseSlug(row.phase_key),
    actualTaskMinutes: numberField(row, "actual_task_minutes"),
    actualTaskHours: numberField(row, "actual_task_hours"),
    estimatedMinutes: numberField(row, "estimated_minutes"),
    transitionMinutes: numberField(row, "transition_minutes") || stats.totalTransitionMinutes,
    excessTransitionMinutes: numberField(row, "excess_transition_minutes") || stats.excessTransitionMinutes,
    efficiencyPercent: numberField(row, "efficiency_percent"),
    assignedTaskCount: numberField(row, "assigned_task_count"),
    startedTaskCount: numberField(row, "started_task_count"),
    completedTaskCount: numberField(row, "completed_task_count"),
    assignedVsCompletedPercent: numberField(row, "assigned_vs_completed_percent"),
    taskSessionCount: numberField(row, "task_session_count"),
    taskChurnCount: numberField(row, "task_churn_count"),
    gapsRequiringReviewCount: numberField(row, "gaps_requiring_review_count") || stats.reviewRequiredCount,
    transitionStats: stats,
    topTransitionCategory: row.top_transition_category || "",
    topManagerCategoryGroup: row.top_manager_category_group || ""
  };
}

async function transitionCategories() {
  const result = await pool.query(`
    select
      category_key,
      display_name,
      category_group,
      display_order,
      manager_selectable,
      notes
    from core.transition_category_catalog
    where active
    order by display_order, display_name
  `);
  return result.rows.map(categoryPayload);
}

async function utilizationReportPayload(url) {
  const date = url.searchParams.get("date") || todayIso();
  const phaseFilter = url.searchParams.get("phase") || "";
  const workerFilter = url.searchParams.get("worker") || "";
  if (!isIsoDate(date)) throw actionError("Date must be YYYY-MM-DD.", 400);

  await reconcileLiveScheduleForCurrentDate(date);

  const [phaseResult, workerPhaseResult, workerDailyResult, transitionResult, categories] = await Promise.all([
    pool.query("select * from reporting.phase_day_summary where work_date = $1::date order by total_actual_task_minutes desc, total_estimated_minutes desc, phase_name", [date]),
    pool.query("select * from reporting.worker_phase_day_summary where work_date = $1::date order by actual_task_minutes desc, estimated_minutes desc, worker_name", [date]),
    pool.query("select * from reporting.worker_daily_utilization where work_date = $1::date order by productive_task_minutes desc, worker_name", [date]),
    pool.query("select * from reporting.transition_event_detail where work_date = $1::date order by previous_task_ended_at nulls last, next_task_started_at nulls last, transition_event_id", [date]),
    transitionCategories()
  ]);

  const transitions = transitionResult.rows
    .map(transitionPayload)
    .filter(row => phaseMatches(row, phaseFilter) && workerMatches(row, workerFilter));
  const phases = phaseResult.rows
    .filter(row => phaseMatches(row, phaseFilter))
    .map(row => phaseSummaryPayload(row, transitions.filter(transition => phaseMatches(transition, row.phase_key))));
  const workerPhases = workerPhaseResult.rows
    .filter(row => phaseMatches(row, phaseFilter) && workerMatches(row, workerFilter))
    .map(row => workerPhaseSummaryPayload(
      row,
      transitions.filter(transition => phaseMatches(transition, row.phase_key) && workerMatches(transition, row.worker_key))
    ));
  const workerDaily = workerDailyResult.rows
    .filter(row => workerMatches(row, workerFilter))
    .map(row => {
      const productiveTaskMinutes = numberField(row, "productive_task_minutes");
      const totalTransitionMinutes = numberField(row, "total_transition_minutes");
      const worker = {
        workDate: row.work_date ? String(row.work_date).slice(0, 10) : "",
        workerKey: row.worker_key || "",
        workerName: row.worker_name || "",
        workerEmail: row.worker_email || "",
        workerSlug: slugifyWorker({ workerEmail: row.worker_email, workerName: row.worker_name }),
        scheduledHours: SHOP_DAILY_AVAILABLE_HOURS,
        productiveTaskMinutes,
        estimatedMinutes: numberField(row, "estimated_minutes"),
        totalTransitionMinutes,
        excessTransitionMinutes: numberField(row, "excess_transition_minutes"),
        unaccountedMinutes: numberField(row, "unaccounted_minutes"),
        productiveUtilizationPercent: round(productiveTaskMinutes / SHOP_DAILY_AVAILABLE_MINUTES * 100, 2),
        accountedUtilizationPercent: round((productiveTaskMinutes + totalTransitionMinutes) / SHOP_DAILY_AVAILABLE_MINUTES * 100, 2),
        taskEfficiencyPercent: numberField(row, "task_efficiency_percent"),
        assignedTaskCount: numberField(row, "assigned_task_count"),
        completedTaskCount: numberField(row, "completed_task_count"),
        taskCountStarted: numberField(row, "task_count_started"),
        taskSessionCount: numberField(row, "task_session_count"),
        transitionCount: numberField(row, "transition_count"),
        reviewRequiredCount: numberField(row, "review_required_count"),
        unreviewedTransitionCount: numberField(row, "unreviewed_transition_count")
      };
      const flag = workerCapacityFlagPayload(worker);
      return {
        ...worker,
        dataQualityFlags: flag ? [flag] : []
      };
    });
  const stats = transitionStats(transitions);
  const dataQualityFlags = workerDaily.flatMap(row => row.dataQualityFlags || []);

  return {
    ok: true,
    date,
    phase: phaseFilter || null,
    worker: workerFilter || null,
    reviewControlsEnabled: Boolean(TRANSITION_REVIEWS_ENABLED && WORKER_WRITES_ENABLED),
    categories,
    dataQuality: {
      maxProductiveMinutes: SHOP_DAILY_AVAILABLE_MINUTES,
      overCapacityCount: dataQualityFlags.length,
      flags: dataQualityFlags
    },
    summary: {
      ...stats,
      phaseCount: phases.length,
      workerPhaseCount: workerPhases.length,
      workerCount: new Set(workerPhases.map(row => row.workerKey || row.workerSlug || row.workerName).filter(Boolean)).size
    },
    phases,
    workerPhases,
    workerDaily,
    transitions,
    reviewQueue: transitions.filter(row => row.reviewRequired && !row.reviewedAt),
    refreshedAt: new Date().toISOString()
  };
}

async function transitionReviewQueuePayload(url) {
  const date = url.searchParams.get("date") || todayIso();
  if (!isIsoDate(date)) throw actionError("Date must be YYYY-MM-DD.", 400);
  const [queueResult, categories] = await Promise.all([
    pool.query("select * from reporting.unreviewed_transition_queue where work_date = $1::date order by raw_gap_minutes desc, previous_task_ended_at nulls last", [date]),
    transitionCategories()
  ]);
  const transitions = queueResult.rows.map(transitionPayload);
  return {
    ok: true,
    date,
    reviewControlsEnabled: Boolean(TRANSITION_REVIEWS_ENABLED && WORKER_WRITES_ENABLED),
    categories,
    transitions,
    summary: transitionStats(transitions),
    refreshedAt: new Date().toISOString()
  };
}

async function reportingNavigationPayload(url) {
  const requestedDate = url.searchParams.get("date") || todayIso();
  return reportingNavigation(isIsoDate(requestedDate) ? requestedDate : todayIso());
}

async function authMePayload(req) {
  const user = await authActorFromRequest(req);
  return {
    ok: true,
    accountAuth: appAuthBaseStatus(user),
    user,
    authenticated: Boolean(user)
  };
}

async function handleAuthLogin(req, res) {
  if (!APP_AUTH_ACTIVE) {
    sendError(res, 409, "Hawley account login is installed but not active.", {
      accountAuth: appAuthBaseStatus()
    });
    return;
  }

  const body = await readJsonBody(req);
  const username = normalizeEmail(body.username || body.email);
  const password = String(body.password || "");
  authRuntimeState.lastLoginAt = new Date().toISOString();
  authRuntimeState.lastLoginStep = "connect";
  authRuntimeState.lastLoginError = "";
  authRuntimeState.lastLoginStatus = "";
  const client = await pool.connect();
  try {
    await prepareAuthClient(client);
    authRuntimeState.lastLoginStep = "select_user";
    const result = await client.query(
      `
        select *
        from core.app_users
        where username = $1 or lower(email) = $1
        limit 1
      `,
      [username]
    );
    const row = result.rows[0];
    const user = authUserPayload(row);
    const genericReason = "Invalid login or inactive account.";
    const requestDetails = {
      username,
      ipAddress: requestIp(req),
      userAgent: String(req.headers["user-agent"] || "")
    };

    if (!row || !row.active || !row.password_hash || (row.locked_until && new Date(row.locked_until) > new Date())) {
      authRuntimeState.lastLoginStep = "record_rejected_login";
      await recordAuthEvent(client, "login", {
        ...requestDetails,
        user,
        success: false,
        reason: !row ? "not_found" : !row.active ? "inactive" : !row.password_hash ? "password_not_set" : "locked"
      });
      authRuntimeState.lastLoginStatus = "rejected";
      throw actionError(genericReason, 401, { code: "LOGIN_FAILED" });
    }

    authRuntimeState.lastLoginStep = "verify_password";
    const validPassword = await verifyPassword(password, row.password_hash);
    if (!validPassword) {
      authRuntimeState.lastLoginStep = "update_bad_password";
      await client.query(
        `
          update core.app_users
          set
            failed_login_count = failed_login_count + 1,
            locked_until = case when failed_login_count + 1 >= 10 then now() + interval '15 minutes' else locked_until end,
            updated_at = now()
          where app_user_id = $1
        `,
        [row.app_user_id]
      );
      authRuntimeState.lastLoginStep = "record_bad_password";
      await recordAuthEvent(client, "login", {
        ...requestDetails,
        user,
        success: false,
        reason: "bad_password"
      });
      authRuntimeState.lastLoginStatus = "rejected";
      throw actionError(genericReason, 401, { code: "LOGIN_FAILED" });
    }

    authRuntimeState.lastLoginStep = "create_session";
    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = sessionTokenHash(token);
    const ttlSeconds = authSessionTtlSeconds();
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    await client.query(
      `
        insert into core.app_sessions (
          session_token_hash,
          app_user_id,
          expires_at,
          ip_address,
          user_agent
        )
        values ($1, $2, $3::timestamptz, $4, $5)
      `,
      [tokenHash, row.app_user_id, expiresAt, requestIp(req), String(req.headers["user-agent"] || "")]
    );
    authRuntimeState.lastLoginStep = "update_user_login";
    await client.query(
      `
        update core.app_users
        set
          last_login_at = now(),
          failed_login_count = 0,
          locked_until = null,
          updated_at = now()
        where app_user_id = $1
      `,
      [row.app_user_id]
    );
    authRuntimeState.lastLoginStep = "record_success";
    await recordAuthEvent(client, "login", {
      ...requestDetails,
      user,
      success: true,
      reason: "ok"
    });

    authRuntimeState.lastLoginStep = "ok";
    authRuntimeState.lastLoginStatus = "success";
    sendJson(res, 200, {
      ok: true,
      accountAuth: appAuthBaseStatus(user),
      user,
      authenticated: true
    }, {
      "Set-Cookie": cookieHeader(APP_AUTH_COOKIE_NAME, token, { maxAge: ttlSeconds })
    });
  } catch (error) {
    authRuntimeState.lastLoginError = error.message || String(error);
    throw error;
  } finally {
    await releaseAuthClient(client);
  }
}

async function handleAuthLogout(req, res) {
  const token = parseCookies(req)[APP_AUTH_COOKIE_NAME];
  if (APP_AUTH_ACTIVE && token) {
    const client = await pool.connect();
    try {
      await prepareAuthClient(client);
      await client.query(
        "update core.app_sessions set revoked_at = now() where session_token_hash = $1 and revoked_at is null",
        [sessionTokenHash(token)]
      );
      await recordAuthEvent(client, "logout", {
        success: true,
        reason: "user_logout",
        ipAddress: requestIp(req),
        userAgent: String(req.headers["user-agent"] || "")
      });
    } finally {
      await releaseAuthClient(client);
    }
  }

  sendJson(res, 200, {
    ok: true,
    accountAuth: appAuthBaseStatus(),
    authenticated: false
  }, {
    "Set-Cookie": cookieHeader(APP_AUTH_COOKIE_NAME, "", { maxAge: 0, expires: new Date(0) })
  });
}

async function transitionById(transitionEventId) {
  const result = await pool.query(
    "select * from reporting.transition_event_detail where transition_event_id = $1",
    [transitionEventId]
  );
  return result.rows[0] ? transitionPayload(result.rows[0]) : null;
}

async function handleTransitionReview(req) {
  if (!TRANSITION_REVIEWS_ENABLED || !WORKER_WRITES_ENABLED) {
    throw actionError("Transition review writes are not enabled for this Hawley app.", 403, {
      mode: authStatusPayload().mode
    });
  }
  const authActor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireManagerActor(authActor);

  const body = await readJsonBody(req);
  const transitionEventId = Number(body.transitionEventId || body.transition_event_id || 0);
  const managerCategory = String(body.categoryKey || body.managerCategory || "").trim();
  const managerNotes = String(body.notes || body.managerNotes || "").trim().slice(0, 4000);
  const reviewedBy = String(authActor?.displayName || authActor?.email || body.reviewedBy || "Hawley manager").trim().slice(0, 200);
  if (!Number.isInteger(transitionEventId) || transitionEventId <= 0) {
    throw actionError("transitionEventId is required.", 400);
  }
  if (!managerCategory) throw actionError("categoryKey is required.", 400);

  const client = await writePool.connect();
  try {
    await client.query("begin");
    const category = await client.query(
      `
        select category_key, category_group
        from core.transition_category_catalog
        where category_key = $1
          and active
          and manager_selectable
      `,
      [managerCategory]
    );
    if (!category.rows[0]) {
      throw actionError("Transition category is not manager-selectable.", 400);
    }

    const categoryGroup = category.rows[0].category_group;
    await client.query(
      `
        insert into core.transition_reviews (
          transition_event_id,
          reviewed_by,
          manager_category,
          manager_category_group,
          manager_notes,
          confidence,
          action_required,
          followup_owner,
          review_mode
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, 'manager_line_view')
      `,
      [
        transitionEventId,
        reviewedBy,
        managerCategory,
        categoryGroup,
        managerNotes || null,
        body.confidence || null,
        Boolean(body.actionRequired),
        body.followupOwner || null
      ]
    );
    const update = await client.query(
      `
        update core.task_transition_events
        set
          manager_category = $2,
          manager_category_group = $3,
          manager_notes = $4,
          reviewed_by = $5,
          reviewed_at = now(),
          manager_flagged = coalesce(manager_flagged, false) or $6,
          updated_at = now()
        where transition_event_id = $1
        returning transition_event_id
      `,
      [transitionEventId, managerCategory, categoryGroup, managerNotes || null, reviewedBy, Boolean(body.managerFlagged)]
    );
    if (!update.rows[0]) throw actionError("Transition event was not found.", 404);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }

  return {
    ok: true,
    transition: await transitionById(transitionEventId)
  };
}

async function healthPayload() {
  const [db, counts, latestRuns] = await Promise.all([
    pool.query("select current_database() as database_name, current_user as user_name, version() as postgres_version"),
    pool.query(`
      select
        -- Health counts do not need the costly presentation-only joins in
        -- hawley_worker_page_assignments.  This is the same assigned-task
        -- population as reporting.daily_worker_assignments, directly from
        -- the normalized task-instance source.
        (select count(*)::int from hb.rev1_task_instances where assigned_on is not null) as assignment_rows,
        (select count(distinct worker_email)::int from hb.rev1_task_instances where assigned_on is not null and worker_email is not null) as assigned_worker_count,
        (select count(*)::int from raw.asana_tasks where project_gid = $1) as daily_tracker_rows,
        (select count(*)::int from raw.airtable_phase_cycle_load) as raw_phase_cycle_load_rows,
        (select count(*)::int from raw.airtable_worker_cycle_bank) as raw_worker_cycle_bank_rows,
        (select count(*)::int from raw.airtable_worker_phase_allocation) as raw_worker_phase_allocation_rows,
        (select count(*)::int from hb.rev1_task_instances) as rev1_task_instance_rows,
        (select count(*)::int from hb.phase_cycle_load_rev1) as phase_cycle_load_rows,
        (select count(*)::int from hb.worker_phase_allocation_rev1) as worker_phase_allocation_rows,
        (select count(*)::int from hb.worker_cycle_bank_rev1) as worker_cycle_bank_rows,
        (select count(*)::int from hb.worker_daily_task_actuals) as worker_daily_actual_rows,
        (select count(*)::int from core.task_completion_evidence) as task_completion_evidence_rows,
        (select count(*)::int from core.worker_task_capabilities) as worker_task_capability_rows,
        (
          select count(*)::int
          from hb.work_force
          where actively_employed
            and nullif(coalesce(worker_email, worker_name, ''), '') is not null
        ) as worker_count
    `, [DAILY_TRACKER_PROJECT_ID]),
    latestImportRuns()
  ]);

  return {
    ok: true,
    app: "hawley-worker-page",
    build: {
      label: APP_BUILD_LABEL,
      commit: APP_BUILD_COMMIT,
      deploymentId: APP_DEPLOYMENT_ID
    },
    database: db.rows[0],
    databaseMode: {
      runtimePrefersSyncUrl: true,
      syncUrlConfigured: syncDatabaseConfigured(),
      databaseUrlConfigured: Boolean(process.env.DATABASE_URL)
    },
    counts: counts.rows[0],
    scheduleCorrection: scheduleCorrectionStatus(),
    latestRuns,
    watcher: asanaEventWatcherStatus(),
    watchers: watcherStatuses()
  };
}

async function handleCncMachineRunAction(req) {
  const body = await readJsonBody(req);
  const action = String(body.action || "").trim().toLowerCase();
  const employee = canonicalWorkerIdForWrites(body.employee || "");
  const taskId = String(body.taskId || "").trim();
  const machineRunId = String(body.machineRunId || "").trim();
  const date = String(body.date || todayIso()).trim();
  const authActor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;

  if (!["start", "stop"].includes(action)) {
    throw actionError("Action must be start or stop.", 400);
  }
  requireWorkerAccess(authActor, employee);
  if (!employee || !workerWritesAllowed(employee)) {
    throw actionError("Live worker writes are not enabled for this employee.", 403);
  }
  if (!isIsoDate(date)) throw actionError("Date must be YYYY-MM-DD.", 400);
  if (action === "start" && !taskId) throw actionError("Task ID is required to start a machine run.", 400);
  if (action === "stop" && !machineRunId) throw actionError("Machine run ID is required to stop a machine run.", 400);

  const client = await writePool.connect();
  let workerTimerLockKey = "";
  try {
    await client.query("begin");
    workerTimerLockKey = await acquireWorkerDayTimerLock(client, employee, date);
    const now = new Date();
    const nowIso = now.toISOString();

    if (action === "stop") {
      const active = await client.query(`
        select *
        from core.cnc_machine_runs
        where machine_run_key = $1
          and worker_key = $2
          and work_date = $3::date
          and status = 'running'
        for update
      `, [machineRunId, employee, date]);
      if (!active.rows[0]) throw actionError("This CNC machine run is no longer active.", 409);
      const row = active.rows[0];
      const { worker, task } = await assignedWorkerTaskForWrite(employee, date, taskId || row.asana_task_gid, authActor);
      if (String(task.id) !== String(row.asana_task_gid)) {
        throw actionError("The CNC run does not belong to the selected task.", 409);
      }
      const runningTimer = await runningLiveTimerForWorker(client, worker.id, date);
      if (runningTimer) {
        throw actionError(`Pause \"${runningTimer.taskName || "the manual task"}\" before stopping this cut so labor time is not double counted.`, 409, {
          code: "CNC_MANUAL_TIMER_RUNNING",
          blockingTaskId: runningTimer.taskId,
          blockingTaskName: runningTimer.taskName || ""
        });
      }
      const actualWindowMinutes = Math.max(0, Math.round((now.getTime() - new Date(row.started_at).getTime()) / 60000));
      const expectedMinutes = Math.max(0, Math.round(Number(row.expected_runtime_minutes || 0)));
      const creditedMachineMinutes = Math.min(actualWindowMinutes, expectedMinutes);
      const derivedManualMinutes = Math.max(0, actualWindowMinutes - expectedMinutes);
      const authAudit = actorAuditPayload(authActor, worker.id);
      const current = await readLiveActualRow(client, ledgerKeyForWorkerTask(worker.id, date, task.id));
      const currentActualMinutes = Number(current?.actualMinutes || 0);
      const currentTimerMinutes = Number(current?.accumulatedMinutes || 0);
      let supportSession = null;
      if (derivedManualMinutes > 0) {
        supportSession = await recordCncDerivedSupportSession(
          client,
          worker,
          task,
          date,
          row.machine_run_key,
          nowIso,
          derivedManualMinutes,
          {
            action: "stop-cnc-cut",
            ...authAudit,
            actualWindowMinutes,
            creditedMachineMinutes,
            derivedManualMinutes,
            expectedMinutes
          }
        );
        await upsertLiveWorkerActual(client, worker, task, date, {
          startedAt: "",
          accumulatedMinutes: currentTimerMinutes,
          actualMinutes: currentActualMinutes + derivedManualMinutes,
          asanaPostedMinutes: Number(current?.asanaPostedMinutes || 0)
        }, {
          actualMinutes: currentActualMinutes + derivedManualMinutes,
          timerMinutes: currentTimerMinutes,
          asanaPostedMinutes: Number(current?.asanaPostedMinutes || 0),
          sourceLabel: "Hawley CNC cut support time",
          seenAt: nowIso,
          authActor
        });
      }
      const updated = await client.query(`
        update core.cnc_machine_runs
        set
          stopped_at = $2::timestamptz,
          machine_runtime_minutes = $3,
          actual_window_minutes = $3,
          credited_machine_minutes = $4,
          derived_manual_minutes = $5,
          support_time_session_key = $6,
          status = 'stopped',
          stopped_by_email = $7,
          updated_at = now()
        where machine_run_key = $1
        returning *
      `, [
        machineRunId,
        nowIso,
        actualWindowMinutes,
        creditedMachineMinutes,
        derivedManualMinutes,
        supportSession?.sessionKey || null,
        authActor?.email || row.worker_email || ""
      ]);
      await recordWorkerTaskEvent(client, worker, task, date, "cnc_cut_stop", nowIso, {
        authActor,
        durationMinutes: derivedManualMinutes || null,
        payload: {
          ...authAudit,
          machineRunKey: row.machine_run_key,
          actualWindowMinutes,
          creditedMachineMinutes,
          derivedManualMinutes,
          expectedMinutes,
          supportTimeSessionKey: supportSession?.sessionKey || ""
        }
      });
      await client.query("commit");
      return { ok: true, action, run: cncMachineRunPayload(updated.rows[0], now) };
    }

    if (!isWithinScheduledWorkWindow(now, date)) {
      throw actionError("CNC machine runs can only be started during scheduled shop time.", 409, {
        code: "OUTSIDE_SCHEDULED_WORK_TIME"
      });
    }
    const { worker, task } = await assignedWorkerTaskForWrite(employee, date, taskId, authActor);
    if (!isCncParallelOperator(worker) || !isCncProgramTask(task)) {
      throw actionError("Parallel CNC machine runs are only available to the configured CNC operator on CNC program tasks.", 403);
    }
    const programKey = cncProgramKey(task.title);
    const profileResult = await client.query(`
      select program_key, program_name, estimated_runtime_minutes
      from hb.cnc_program_runtime_profiles
      where program_key = $1
        and estimated_runtime_minutes is not null
      limit 1
    `, [programKey]);
    const profile = profileResult.rows[0];
    if (!profile) {
      throw actionError("No historic D&E runtime estimate is available for this sheet/program yet.", 409);
    }
    const activeCountResult = await client.query(`
      select count(*)::int as count
      from core.cnc_machine_runs
      where worker_key = $1
        and work_date = $2::date
        and status = 'running'
    `, [worker.id, date]);
    if (Number(activeCountResult.rows[0]?.count || 0) >= CNC_PARALLEL_MAX_ACTIVE_RUNS) {
      throw actionError(`A maximum of ${CNC_PARALLEL_MAX_ACTIVE_RUNS} parallel CNC machine runs is allowed. Stop one before starting another.`, 409);
    }
    const duplicateResult = await client.query(`
      select machine_run_key
      from core.cnc_machine_runs
      where worker_key = $1
        and asana_task_gid = $2
        and work_date = $3::date
        and status = 'running'
      limit 1
    `, [worker.id, task.id, date]);
    if (duplicateResult.rows[0]) {
      throw actionError("This task already has an active CNC machine run.", 409);
    }

    const machineRunKey = `cnc-run:${crypto.randomUUID()}`;
    const expectedMinutes = Number(profile.estimated_runtime_minutes || 0);
    const inserted = await client.query(`
      insert into core.cnc_machine_runs (
        machine_run_key, worker_key, worker_name, worker_email, asana_task_gid,
        task_instance_id, task_name, phase_key, phase_name, work_date,
        program_key, program_name, expected_runtime_minutes, alert_after_minutes,
        started_at, source_payload
      ) values (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::date,
        $11, $12, $13, $14, $15::timestamptz, $16::jsonb
      ) returning *
    `, [
      machineRunKey,
      worker.id,
      worker.name,
      worker.email || "",
      String(task.id),
      task.taskInstanceId || null,
      task.title || "",
      phaseKeyForTask(task),
      phaseNameForTask(task),
      date,
      profile.program_key,
      profile.program_name,
      expectedMinutes,
      cncMachineAlertAfterMinutes(expectedMinutes),
      nowIso,
      JSON.stringify({
        action: "start",
        authActor: authActor?.email || "",
        operatorLaborExcluded: true,
        expectedRuntimeSource: "hb.cnc_program_runtime_profiles"
      })
    ]);
    await client.query("commit");
    return { ok: true, action, run: cncMachineRunPayload(inserted.rows[0], now) };
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    await releaseWorkerDayTimerLock(client, workerTimerLockKey);
    client.release();
  }
}

// Deliberately narrow, read-only feed for the legacy Shop Operations dashboard.
// Keeping this behind Hawley's API lets the dashboard consume the live Postgres
// read model without carrying database credentials or depending on an Airtable
// snapshot that can lag behind project/task creation.
async function shopPhaseLoadPayload() {
  const result = await pool.query(`
    select
      coalesce(nullif(pcl.phase_name, ''), 'Unassigned') as phase_name,
      pcl.cycle_record_id,
      coalesce(
        cycles.cycle_number,
        nullif(substring(coalesce(pcl.cycle_label, '') from 'C[[:space:]]*([0-9]{1,3})'), '')::int,
        nullif(substring(coalesce(pcl.cycle_label, '') from '([0-9]{1,3})'), '')::int
      ) as cycle_number,
      coalesce(cycles.cycle_label, pcl.cycle_label) as cycle_label,
      cycles.start_date::text as cycle_start_date,
      cycles.end_date::text as cycle_end_date,
      coalesce(pcl.remaining_task_hours, 0)::numeric(12, 2) as remaining_hours,
      coalesce(pcl.total_load_hours, 0)::numeric(12, 2) as total_load_hours,
      coalesce(pcl.completed_task_hours, 0)::numeric(12, 2) as completed_hours,
      pcl.rebuilt_at::text as rebuilt_at
    from hb.phase_cycle_load_rev1 pcl
    left join hb.cycles cycles on cycles.cycle_record_id = pcl.cycle_record_id
    where coalesce(pcl.remaining_task_hours, 0) > 0
       or coalesce(pcl.total_load_hours, 0) > 0
       or coalesce(pcl.completed_task_hours, 0) > 0
    order by cycles.start_date nulls last, cycle_number nulls last, phase_name
  `);

  const groupedRows = new Map();
  for (const row of result.rows) {
    const identity = cycleIdentity(row);
    const phaseName = row.phase_name || "Unassigned";
    const groupKey = [
      identity.cycleRecordId || "unlinked",
      identity.cycleYear || "unknown-year",
      identity.cycleKey || identity.cycleLabel || "unknown-cycle",
      phaseName
    ].join("::");
    const existing = groupedRows.get(groupKey) || {
      cycleRecordId: identity.cycleRecordId,
      cycleYear: identity.cycleYear,
      cycleKey: identity.cycleKey,
      cycleNumber: identity.cycleNumber,
      cycleLabel: identity.cycleLabel,
      phaseName,
      remainingHours: 0,
      totalLoadHours: 0,
      completedHours: 0,
      rebuiltAt: ""
    };
    existing.remainingHours = round(existing.remainingHours + Number(row.remaining_hours || 0), 2);
    existing.totalLoadHours = round(existing.totalLoadHours + Number(row.total_load_hours || 0), 2);
    existing.completedHours = round(existing.completedHours + Number(row.completed_hours || 0), 2);
    if (String(row.rebuilt_at || "") > existing.rebuiltAt) existing.rebuiltAt = String(row.rebuilt_at || "");
    groupedRows.set(groupKey, existing);
  }
  const rows = Array.from(groupedRows.values()).sort((left, right) =>
    Number(left.cycleYear || 9999) - Number(right.cycleYear || 9999) ||
    Number(left.cycleNumber || 9999) - Number(right.cycleNumber || 9999) ||
    String(left.phaseName).localeCompare(String(right.phaseName))
  );

  return {
    ok: true,
    source: "hawley_postgres_phase_cycle_load_rev1",
    generatedAt: new Date().toISOString(),
    rebuiltAt: rows.reduce((latest, row) => (!latest || row.rebuiltAt > latest ? row.rebuiltAt : latest), ""),
    rows
  };
}

async function syncStatusPayload() {
  return {
    ok: true,
    app: "hawley-worker-page",
    mode: "hawley-brain",
    watcher: asanaEventWatcherStatus(),
    watchers: watcherStatuses(),
    scheduleCorrection: scheduleCorrectionStatus(),
    latestRuns: await latestImportRuns(),
    refreshedAt: new Date().toISOString()
  };
}

function adminCycleNumber(value) {
  const match = String(value || "").match(/\d{1,3}/);
  return match ? Number(match[0]) : null;
}

function adminProjectType(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (normalized === "fabrication" || normalized === "cycle" || normalized === "fab") return "Fabrication";
  if (normalized === "vin") return "VIN";
  return "VIN";
}

function adminProjectNameForPreview(projectType, context = {}) {
  if (projectType === "Fabrication") {
    const identity = cycleIdentity({
      cycleRecordId: context.cycleRecordId,
      cycleNumber: context.cycleNumber,
      cycleYear: context.cycleYear,
      cycleLabel: context.cycleKey || context.cycleLabel
    });
    return identity.cycleNumber && identity.cycleYear
      ? `F${identity.cycleNumber}.${String(identity.cycleYear).slice(-2)}`
      : "Fabrication Project";
  }
  const vin = String(context.vin || "").trim();
  return vin ? `${vin} - confirm model before live create` : "VIN Project";
}

function secondsToHours(value) {
  return round(Number(value || 0) / 3600, 2);
}

function projectCreatorNormalizeKey(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/[^\w\s/.]/g, "")
    .replace(/s+/g, " ")
    .trim();
}

function projectCreatorVinNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const match = String(value).match(/\b\d{3,5}\b/);
  if (!match) return null;
  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : null;
}

function projectCreatorPhaseName(row) {
  return String(row?.phase_name || row?.section_column || row?.asana_section || "").trim();
}

function projectCreatorArray(value) {
  return Array.isArray(value) ? value.filter(Boolean) : [];
}

function projectCreatorTaskMatchesSchedule(task, schedule) {
  const schedulePhaseId = String(schedule.phase_record_id || "");
  const schedulePhaseName = projectCreatorNormalizeKey(projectCreatorPhaseName(schedule));
  const taskPhaseIds = new Set(projectCreatorArray(task.phase_record_ids).map(String));
  const taskPhaseNames = new Set(
    projectCreatorArray(task.phase_names)
      .concat(task.primary_phase_name ? [task.primary_phase_name] : [])
      .map(projectCreatorNormalizeKey)
      .filter(Boolean)
  );
  return Boolean(
    (schedulePhaseId && taskPhaseIds.has(schedulePhaseId)) ||
    (schedulePhaseName && taskPhaseNames.has(schedulePhaseName))
  );
}

function projectCreatorTaskAppliesToVin(task, vin) {
  if (!vin) return false;
  const taskModels = projectCreatorArray(task.model_type_names);
  const taskFrames = projectCreatorArray(task.frame_class_names);
  const vinModels = new Set(projectCreatorArray(vin.model_type_names));
  const vinFrames = new Set(projectCreatorArray(vin.frame_class_names));

  if (taskFrames.length && !taskFrames.some(frame => vinFrames.has(frame))) return false;
  if (taskModels.length) {
    const isBase = taskModels.some(model => /^base model\b/i.test(String(model)) || String(model) === "Base Model");
    if (!isBase && !taskModels.some(model => vinModels.has(model))) return false;
  }
  return true;
}

function projectCreatorInstanceKey(taskRecordId, productionRecordId, vin) {
  return `${taskRecordId || ""}::${productionRecordId || ""}::${vin ?? ""}`;
}

function projectCreatorNativeKey(taskRecordId, productionRecordId, vin) {
  return `hawley:${projectCreatorInstanceKey(taskRecordId, productionRecordId, vin)}`;
}

function projectCreatorPhaseCycleKey(schedule) {
  return schedule.phase_record_id && schedule.cycle_record_id
    ? `${schedule.phase_record_id}::${schedule.cycle_record_id}`
    : null;
}

function projectCreatorScheduleCycleLabel(row) {
  return row?.cycle_key || row?.cycleKey || row?.short_cycle_label || row?.cycle_label || (row?.cycle_number ? `C${row.cycle_number}` : "");
}

function projectCreatorAsanaCycleLabel(row) {
  const explicit = [row?.cycle_key, row?.cycleKey, row?.cycle_label, row?.short_cycle_label]
    .map(value => String(value || "").trim())
    .find(value => /^C\d{1,3}\.\d{2}$/i.test(value));
  if (explicit) return explicit.toUpperCase();
  const cycle = adminCycleNumber(row?.cycle_number || row?.short_cycle_label || row?.cycle_label);
  const date = String(row?.start_date || row?.end_date || "");
  const yearMatch = date.match(/^(\d{4})-/);
  return cycle && yearMatch ? `C${cycle}.${yearMatch[1].slice(-2)}` : projectCreatorScheduleCycleLabel(row);
}

function projectCreatorScheduleCycleIdentity(row = {}) {
  const cycleLabel = row.cycle_key || row.cycleKey || projectCreatorAsanaCycleLabel(row);
  return cycleIdentity({
    cycleRecordId: row.cycle_record_id || row.cycleRecordId,
    cycleNumber: row.cycle_number ?? row.cycleNumber,
    cycleYear: row.cycle_year ?? row.cycleYear ?? cycleYearFromValues(cycleLabel),
    cycleLabel,
    cycleStartDate: row.start_date || row.startDate,
    cycleEndDate: row.end_date || row.endDate
  });
}

function projectCreatorCycleOptions(rows) {
  const options = new Map();
  for (const row of rows || []) {
    const identity = projectCreatorScheduleCycleIdentity(row);
    if (!identity.cycleNumber || !identity.cycleYear) continue;
    const scopeKey = identity.cycleRecordId
      ? `record:${identity.cycleRecordId}:${identity.cycleNumber}:${identity.cycleYear}`
      : `year:${identity.cycleNumber}:${identity.cycleYear}`;
    const existing = options.get(scopeKey) || {
      cycle_record_id: identity.cycleRecordId,
      cycle_number: identity.cycleNumber,
      cycle_year: identity.cycleYear,
      cycle_key: identity.cycleKey,
      cycle_label: identity.cycleKey,
      start_date: "",
      end_date: "",
      schedule_rows: 0,
      vin_count: 0,
      _vins: new Set()
    };
    const startDate = String(row.start_date || row.startDate || "").slice(0, 10);
    const endDate = String(row.end_date || row.endDate || "").slice(0, 10);
    if (startDate && (!existing.start_date || startDate < existing.start_date)) existing.start_date = startDate;
    if (endDate && (!existing.end_date || endDate > existing.end_date)) existing.end_date = endDate;
    const vin = String(row.vin || "").trim();
    if (vin) existing._vins.add(vin);
    existing.schedule_rows += 1;
    existing.vin_count = existing._vins.size;
    options.set(scopeKey, existing);
  }

  const values = Array.from(options.values());
  for (const legacyOption of values.filter(option => !option.cycle_record_id)) {
    const linkedOptions = values.filter(option => option.cycle_record_id &&
      Number(option.cycle_number) === Number(legacyOption.cycle_number) &&
      Number(option.cycle_year) === Number(legacyOption.cycle_year));
    if (linkedOptions.length !== 1) continue;
    const target = linkedOptions[0];
    if (legacyOption.start_date && (!target.start_date || legacyOption.start_date < target.start_date)) {
      target.start_date = legacyOption.start_date;
    }
    if (legacyOption.end_date && (!target.end_date || legacyOption.end_date > target.end_date)) {
      target.end_date = legacyOption.end_date;
    }
    for (const vin of legacyOption._vins) target._vins.add(vin);
    target.schedule_rows += legacyOption.schedule_rows;
    target.vin_count = target._vins.size;
    legacyOption._mergedIntoLinkedCycle = true;
  }

  return values
    .filter(option => !option._mergedIntoLinkedCycle)
    .map(option => {
      const clean = { ...option };
      delete clean._vins;
      delete clean._mergedIntoLinkedCycle;
      return clean;
    })
    .sort((left, right) =>
      String(right.start_date || right.end_date || "").localeCompare(String(left.start_date || left.end_date || "")) ||
      Number(right.cycle_year || 0) - Number(left.cycle_year || 0) ||
      Number(right.cycle_number || 0) - Number(left.cycle_number || 0)
    );
}

function projectCreatorCycleDistance(option, today) {
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  const startDate = String(option.start_date || "").slice(0, 10);
  const endDate = String(option.end_date || "").slice(0, 10);
  const startMs = startDate ? Date.parse(`${startDate}T00:00:00Z`) : Number.NaN;
  const endMs = endDate ? Date.parse(`${endDate}T00:00:00Z`) : Number.NaN;
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && startMs <= todayMs && todayMs <= endMs) return 0;
  if (Number.isFinite(endMs) && endMs < todayMs) return todayMs - endMs;
  if (Number.isFinite(startMs) && startMs > todayMs) return startMs - todayMs;
  if (Number.isFinite(startMs)) return Math.abs(todayMs - startMs);
  if (Number.isFinite(endMs)) return Math.abs(todayMs - endMs);
  return Number.POSITIVE_INFINITY;
}

function resolveProjectCreatorCycleOption(options, requested = {}) {
  const requestedIdentity = cycleIdentity(requested);
  const hasRequestedIdentity = Boolean(
    requestedIdentity.cycleRecordId || requestedIdentity.cycleNumber || requestedIdentity.cycleYear
  );
  let candidates = (options || []).filter(option => {
    if (requestedIdentity.cycleRecordId && option.cycle_record_id !== requestedIdentity.cycleRecordId) return false;
    if (requestedIdentity.cycleNumber && Number(option.cycle_number) !== requestedIdentity.cycleNumber) return false;
    if (requestedIdentity.cycleYear && Number(option.cycle_year) !== requestedIdentity.cycleYear) return false;
    return true;
  });

  if (!candidates.length) {
    // Preserve the empty-state admin page when Production has no usable cycle
    // rows yet. An explicit stale/unknown selection must still fail closed.
    if (!(options || []).length && !hasRequestedIdentity) return null;
    throw actionError("The requested production cycle was not found with a usable year identity.", 404, {
      code: "PROJECT_CYCLE_NOT_FOUND",
      cycleRecordId: requestedIdentity.cycleRecordId,
      cycleNumber: requestedIdentity.cycleNumber,
      cycleYear: requestedIdentity.cycleYear
    });
  }

  if (requestedIdentity.cycleRecordId || requestedIdentity.cycleYear) {
    if (candidates.length !== 1) {
      throw actionError("The requested production cycle identity is ambiguous.", 409, {
        code: "PROJECT_CYCLE_AMBIGUOUS",
        candidateCycleKeys: candidates.map(option => option.cycle_key)
      });
    }
    return candidates[0];
  }

  // Existing admin clients send only a cycle number. Resolve that legacy input
  // to one active/nearest dated annual cycle; never merge equal-number years.
  const today = todayIso();
  candidates = candidates
    .map(option => ({ option, distance: projectCreatorCycleDistance(option, today) }))
    .filter(candidate => Number.isFinite(candidate.distance))
    .sort((left, right) => left.distance - right.distance);
  if (!candidates.length) {
    throw actionError("Production cycles need dated year metadata before Project Creator can use them.", 409, {
      code: "PROJECT_CYCLE_IDENTITY_UNKNOWN",
      requested: hasRequestedIdentity
    });
  }
  if (candidates.length > 1 && candidates[0].distance === candidates[1].distance) {
    throw actionError("The cycle number matches multiple equally near production years. Select an exact cycle identity.", 409, {
      code: "PROJECT_CYCLE_AMBIGUOUS",
      candidateCycleKeys: candidates.filter(candidate => candidate.distance === candidates[0].distance)
        .map(candidate => candidate.option.cycle_key)
    });
  }
  return candidates[0].option;
}

function projectCreatorScheduleMatchesCycle(row, selectedCycle) {
  if (!selectedCycle) return false;
  const identity = projectCreatorScheduleCycleIdentity(row);
  if (!identity.cycleNumber || !identity.cycleYear) return false;
  if (selectedCycle.cycle_record_id && identity.cycleRecordId) {
    return identity.cycleRecordId === selectedCycle.cycle_record_id &&
      identity.cycleNumber === Number(selectedCycle.cycle_number) &&
      identity.cycleYear === Number(selectedCycle.cycle_year);
  }
  return identity.cycleNumber === Number(selectedCycle.cycle_number) &&
    identity.cycleYear === Number(selectedCycle.cycle_year);
}

function projectCreatorSupportPhaseKey(value) {
  const compact = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, "");
  const match = compact.match(/^(FAB|FRAME|FRAMES|CNC)-?([AB])$/);
  if (!match) return compact;
  const family = match[1] === "FRAMES" ? "FRAME" : match[1];
  return `${family}-${match[2]}`;
}

function projectCreatorScheduleIsFabrication(row) {
  return ADMIN_FABRICATION_PHASES.has(projectCreatorSupportPhaseKey(projectCreatorPhaseName(row)));
}

function projectCreatorDisplayPhase(value) {
  const text = projectCreatorNormalizeKey(value);
  if (!text) return "";
  if (text.includes("cnc")) return "CNC";
  if (text.includes("fab") || text === "phase i") return "FAB";
  if (text.includes("frame")) return "Frames";
  if (text.includes("qc")) return "QC / Inventory";
  if (["a", "a1", "a2", "phase a", "phase a lower", "phase a upper"].includes(text)) return "Phase A";
  if (/^phase [b-h]$/.test(text)) return `Phase ${text.slice(-1).toUpperCase()}`;
  if (/^[b-h]$/.test(text)) return `Phase ${text.toUpperCase()}`;
  return String(value || "").trim();
}

function projectCreatorFabSkillLevel(value) {
  const level = Math.round(Number(value));
  return [1, 2, 3].includes(level) ? level : null;
}

function projectCreatorFabSectionName(schedule, requiredSkillLevel) {
  const phaseKey = projectCreatorSupportPhaseKey(projectCreatorPhaseName(schedule));
  const parity = phaseKey.match(/^FAB-([AB])$/)?.[1] || "";
  if (!parity) return "";
  const level = projectCreatorFabSkillLevel(requiredSkillLevel);
  return level ? `FAB ${level} - ${parity}` : "FAB - Skill Required";
}

function projectCreatorSectionFields(projectType, schedule, task = null) {
  const phase = projectCreatorDisplayPhase(projectCreatorPhaseName(schedule)) || projectCreatorPhaseName(schedule);
  const section = projectCreatorDisplayPhase(schedule.section_column) || schedule.section_column || phase;
  const phaseASource = projectCreatorNormalizeKey([
    schedule.phase_name,
    schedule.section_column,
    schedule.asana_section
  ].filter(Boolean).join(" "));
  const phaseASubsection = phase === "Phase A"
    ? (/(^|\s)(lower|a1)(\s|$)/.test(phaseASource)
      ? "Phase A - Lower"
      : /(^|\s)(upper|a2)(\s|$)/.test(phaseASource)
        ? "Phase A - Upper"
        : "")
    : "";
  if (projectType === "Fabrication") {
    const fabSection = projectCreatorFabSectionName(schedule, task?.required_skill_level);
    if (fabSection) return { phaseLabel: section, sectionColumn: phase, asanaSection: fabSection };
  }
  return projectType === "VIN"
    ? { phaseLabel: section, sectionColumn: section, asanaSection: phaseASubsection || phase }
    : { phaseLabel: section, sectionColumn: phase, asanaSection: phase };
}

function projectCreatorApplyFabSkillSections(tasks) {
  const scopedName = task => `${task.schedule?.production_record_id || ""}::${projectCreatorNormalizeKey(task.task_name)}`;
  const byScopedName = new Map();
  for (const task of tasks) {
    const key = scopedName(task);
    if (key && !byScopedName.has(key)) byScopedName.set(key, task);
  }
  const childrenByTask = new Map();
  const roots = [];
  for (const task of tasks) {
    const parentKey = projectCreatorNormalizeKey(task.parent_task_name);
    const parent = parentKey
      ? byScopedName.get(`${task.schedule?.production_record_id || ""}::${parentKey}`)
      : null;
    if (!parent || parent.nativeKey === task.nativeKey) {
      roots.push(task);
      continue;
    }
    if (!childrenByTask.has(parent.nativeKey)) childrenByTask.set(parent.nativeKey, []);
    childrenByTask.get(parent.nativeKey).push(task);
  }

  const applyTree = root => {
    const tree = [];
    let highestSkill = projectCreatorFabSkillLevel(root.required_skill_level);
    const visit = task => {
      tree.push(task);
      const level = projectCreatorFabSkillLevel(task.required_skill_level);
      if (level !== null) highestSkill = Math.max(highestSkill || 0, level);
      for (const child of childrenByTask.get(task.nativeKey) || []) visit(child);
    };
    visit(root);
    const section = projectCreatorFabSectionName(root.schedule, highestSkill);
    if (section) {
      for (const task of tree) task.asanaSection = section;
    }
  };
  for (const root of roots) applyTree(root);
}

function projectCreatorOrderedTasks(tasks) {
  const byName = new Map();
  for (const task of tasks || []) {
    const key = projectCreatorNormalizeKey(task.task_name);
    if (key && !byName.has(key)) byName.set(key, task);
  }
  const childrenByTask = new Map();
  const roots = [];
  for (const task of tasks || []) {
    const parent = byName.get(projectCreatorNormalizeKey(task.parent_task_name));
    if (!parent || parent.task_record_id === task.task_record_id) roots.push(task);
    else {
      if (!childrenByTask.has(parent.task_record_id)) childrenByTask.set(parent.task_record_id, []);
      childrenByTask.get(parent.task_record_id).push(task);
    }
  }
  const sorter = (left, right) => Number(left.task_order || 999999) - Number(right.task_order || 999999) ||
    String(left.task_name || "").localeCompare(String(right.task_name || ""));
  roots.sort(sorter);
  for (const children of childrenByTask.values()) children.sort(sorter);
  const ordered = [];
  const visit = (task, depth = 0) => {
    ordered.push({ ...task, task_order: ordered.length + 1, isSubtask: depth > 0 });
    for (const child of childrenByTask.get(task.task_record_id) || []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root);
  return ordered;
}

async function adminProjectCreatorScheduleData(projectType, requestedCycleIdentity = {}) {
  const allResult = await pool.query(`
    select
      production_record_id,
      schedule_key,
      schedule_name,
      cycle_number,
      cycle_label,
      short_cycle_label,
      cycle_record_id,
      phase_record_id,
      phase_name,
      section_column,
      asana_section,
      vin,
      vin_values,
      model_type,
      start_date::text,
      end_date::text,
      days_in_cycle,
      existing_rev1_task_instance_links
    from hb.production_schedule
    where cycle_number is not null
    order by cycle_number, start_date nulls last, nullif(vin, '') nulls last, phase_name nulls last, section_column nulls last
    limit 5000
  `);

  const allScheduleRows = allResult.rows.map(row => {
    const identity = projectCreatorScheduleCycleIdentity(row);
    return {
      ...row,
      cycle_record_id: identity.cycleRecordId,
      cycle_year: identity.cycleYear,
      cycle_key: identity.cycleKey
    };
  });
  const cycles = projectCreatorCycleOptions(allScheduleRows);
  const selectedCycle = resolveProjectCreatorCycleOption(cycles, requestedCycleIdentity);
  const selectedCycleRows = allScheduleRows.filter(row => projectCreatorScheduleMatchesCycle(row, selectedCycle));
  const scheduleRows = projectType === "Fabrication"
    ? selectedCycleRows.filter(projectCreatorScheduleIsFabrication)
    : selectedCycleRows;

  const vinChoiceMap = new Map();
  for (const row of allScheduleRows) {
    const vin = projectCreatorVinNumber(row.vin);
    if (vin === null) continue;
    const key = String(vin);
    if (!vinChoiceMap.has(key)) {
      vinChoiceMap.set(key, {
        vin,
        firstCycleNumber: row.cycle_number,
        firstCycleLabel: projectCreatorScheduleCycleLabel(row),
        firstStartDate: row.start_date,
        lastEndDate: row.end_date,
        scheduleRows: 0,
        phases: new Set()
      });
    }
    const choice = vinChoiceMap.get(key);
    choice.scheduleRows += 1;
    choice.lastEndDate = row.end_date || choice.lastEndDate;
    if (projectCreatorPhaseName(row)) choice.phases.add(projectCreatorPhaseName(row));
  }

  const vinChoices = Array.from(vinChoiceMap.values())
    .map(row => ({
      ...row,
      phases: Array.from(row.phases)
    }))
    .sort((left, right) => Number(left.vin) - Number(right.vin));

  return {
    allScheduleRows,
    cycles,
    selectedCycle,
    selectedCycleRows,
    scheduleRows,
    vinChoices
  };
}

async function adminProjectCreatorPreview(options) {
  const projectType = adminProjectType(options?.projectType);
  const selectedCycle = options?.selectedCycle || null;
  const selectedCycleIdentity = projectCreatorScheduleCycleIdentity(selectedCycle || {});
  const selectedCycleNumber = selectedCycleIdentity.cycleNumber;
  const selectedVin = projectCreatorVinNumber(options?.selectedVin);
  const allScheduleRows = options?.allScheduleRows || [];
  const selectedCycleRows = options?.selectedCycleRows || [];

  if (projectType === "VIN" && selectedVin === null) return null;
  if (projectType === "Fabrication" && !selectedCycleNumber) return null;

  // Never trust the caller's selected rows alone: an old browser payload can
  // otherwise seed a new Fabrication project with work from an adjacent cycle.
  const framesWorkAreas = projectType === "Fabrication" ? await fabricationExcludedAreas(selectedCycle) : [];
  const targetScheduleRows = projectType === "Fabrication"
    ? selectedCycleRows.filter(row =>
      projectCreatorScheduleMatchesCycle(row, selectedCycle) &&
      projectCreatorScheduleIsFabrication(row) &&
      (options?.phaseNames
        ? options.phaseNames.includes(projectCreatorPhaseName(row))
        : !framesWorkAreas.includes(projectCreatorPhaseName(row)))
    )
    : allScheduleRows.filter(row => projectCreatorVinNumber(row.vin) === selectedVin)
      .filter(row => !options?.phaseNames || options.phaseNames.includes(projectCreatorPhaseName(row)));
  if (!targetScheduleRows.length) return null;

  const existingLineScheduleIds = Array.from(new Set(targetScheduleRows.map(row => row.production_record_id).filter(Boolean)));

  const [taskResult, vinResult, modelResult, existingResult] = await Promise.all([
    pool.query(`
      select
        template.task_record_id,
        template.tasks_key,
        template.task_name,
        template.parent_task_name,
        template.task_order,
        template.quantity,
        template.estimated_task_time_seconds,
        template.estimated_batch_task_time_seconds,
        template.primary_phase_record_id,
        template.primary_phase_name,
        template.phase_record_ids,
        template.phase_names,
        template.primary_worker_record_id,
        template.primary_worker_name,
        template.assignee_email,
        template.parity_mode,
        template.supported_phase_record_id,
        template.supported_phase_name,
        template.supported_offset,
        template.model_type_names,
        template.frame_class_names,
        template.document_link,
        template.attachment_summary,
        template.attachment_files_json,
        template.task_description,
        template.required_skill_level,
        bom.part_numbers as cnc_part_numbers,
        bom.sheet_names as cnc_sheet_names,
        bom.material_names as material_names
      from hb.task_templates template
      left join reporting.task_template_bom bom on bom.task_record_id = template.task_record_id
      where coalesce(template.active, true)
      order by template.task_order nulls last, template.parent_task_name nulls first, template.task_name
      limit 2000
    `),
    pool.query(`
      select vin_record_id, vin, vin_text, model_type_names, frame_class_names
      from hb.vins
      where vin is not null
    `),
    pool.query(`
      select count(*)::int as count
      from hb.models
    `),
    existingLineScheduleIds.length
      ? pool.query(
        `
          select
            rev1_task_instance_id,
            task_instance_rev1_key,
            source_system,
            tasks_record_id,
            line_schedule_record_id,
            vin,
            asana_task_gid,
            asana_project_gid
          from hb.rev1_task_instances
          where line_schedule_record_id = any($1::text[])
        `,
        [existingLineScheduleIds]
      )
      : Promise.resolve({ rows: [] })
  ]);

  const anchorByCyclePhase = new Map();
  for (const row of allScheduleRows || []) {
    const phaseName = projectCreatorPhaseName(row);
    const vin = projectCreatorVinNumber(row.vin);
    const identity = projectCreatorScheduleCycleIdentity(row);
    const cycleScope = identity.cycleRecordId || (identity.cycleNumber && identity.cycleYear
      ? `${identity.cycleNumber}:${identity.cycleYear}`
      : "");
    if (!phaseName || vin === null || !cycleScope) continue;
    if (!/^[A-H]$/.test(phaseName) && phaseName !== "A1" && phaseName !== "A2") continue;
    anchorByCyclePhase.set(`${cycleScope}::${phaseName}`, vin);
  }

  const vinsByNumber = new Map(vinResult.rows.map(row => [Number(row.vin), row]));
  const existingByKey = new Map();
  for (const row of existingResult.rows) {
    const key = projectCreatorInstanceKey(
      row.tasks_record_id,
      row.line_schedule_record_id,
      projectCreatorVinNumber(row.vin)
    );
    if (key && !existingByKey.has(key)) existingByKey.set(key, row);
  }

  const skipped = {
    phaseMismatch: 0,
    missingVinAnchor: 0,
    missingProductionVin: 0,
    missingVinRecord: 0,
    modelFrameMismatch: 0,
    existingSynced: 0,
    outsideProjectScope: 0
  };

  const tasks = [];
  const projectScheduleIds = new Set();
  for (const schedule of targetScheduleRows) {
    const matchingTasks = projectCreatorOrderedTasks(
      taskResult.rows.filter(task => projectCreatorTaskMatchesSchedule(task, schedule))
    );
    for (const task of matchingTasks) {
      const vin = projectType === "VIN" ? selectedVin : null;
      const vinSource = projectType === "VIN" ? "production" : "cycle support";
      const vinRecord = projectType === "VIN" ? vinsByNumber.get(Number(vin)) : null;
      if (projectType === "VIN" && !vinRecord) {
        skipped.missingVinRecord += 1;
        continue;
      }
      if (projectType === "VIN" && !projectCreatorTaskAppliesToVin(task, vinRecord)) {
        skipped.modelFrameMismatch += 1;
        continue;
      }

      const instanceKey = projectCreatorInstanceKey(task.task_record_id, schedule.production_record_id, vin);
      const nativeKey = projectCreatorNativeKey(task.task_record_id, schedule.production_record_id, vin);
      const existing = existingByKey.get(instanceKey) || null;
      if (existing?.asana_task_gid || existing?.asana_project_gid) skipped.existingSynced += 1;
      const estimatedSeconds = Number(task.estimated_batch_task_time_seconds || task.estimated_task_time_seconds || 0);
      const sectionFields = projectCreatorSectionFields(projectType, schedule, task);
      projectScheduleIds.add(schedule.production_record_id);

      tasks.push({
        ...task,
        schedule,
        vin,
        vinSource,
        vinModelTypes: vinRecord?.model_type_names || [],
        vinFrameClasses: vinRecord?.frame_class_names || [],
        nativeKey,
        instanceKey,
        estimatedSeconds,
        estimatedHours: secondsToHours(estimatedSeconds),
        phaseLabel: sectionFields.phaseLabel,
        sectionColumn: sectionFields.sectionColumn,
        asanaSection: sectionFields.asanaSection || "Unassigned",
        existingTaskInstanceId: existing?.rev1_task_instance_id || null,
        existingSourceSystem: existing?.source_system || "",
        existingAsanaTaskGid: existing?.asana_task_gid || "",
        existingAsanaProjectGid: existing?.asana_project_gid || ""
      });
    }
  }

  if (projectType === "Fabrication") projectCreatorApplyFabSkillSections(tasks);

  tasks.sort((left, right) => {
    const leftSchedule = left.schedule || {};
    const rightSchedule = right.schedule || {};
    return Number(leftSchedule.cycle_number || 0) - Number(rightSchedule.cycle_number || 0) ||
      String(leftSchedule.start_date || "").localeCompare(String(rightSchedule.start_date || "")) ||
      String(leftSchedule.phase_name || "").localeCompare(String(rightSchedule.phase_name || "")) ||
      Number(left.task_order || 0) - Number(right.task_order || 0) ||
      String(left.task_name || "").localeCompare(String(right.task_name || ""));
  });

  const projectScheduleRows = allScheduleRows.filter(row => projectScheduleIds.has(row.production_record_id));
  const firstSchedule = projectScheduleRows[0] || targetScheduleRows[0] || null;
  const cycleLabel = projectType === "Fabrication"
    ? (selectedCycleIdentity.cycleKey || projectCreatorAsanaCycleLabel(firstSchedule))
    : "";
  const totalSeconds = tasks.reduce((sum, row) => sum + Number(row.estimatedSeconds || 0), 0);
  const missingEstimates = tasks.filter(row => !row.estimated_batch_task_time_seconds && !row.estimated_task_time_seconds).length;
  const existingSyncedTasks = tasks.filter(row => row.existingAsanaTaskGid || row.existingAsanaProjectGid).length;
  const existingLegacyTasks = tasks.filter(row => row.existingTaskInstanceId && row.existingSourceSystem !== "hawley_project_creator").length;
  const existingNativePendingTasks = tasks.filter(row => row.existingTaskInstanceId && row.existingSourceSystem === "hawley_project_creator" && !row.existingAsanaTaskGid && !row.existingAsanaProjectGid).length;
  const existingLinkedScheduleRows = projectScheduleRows.filter(row => Number(row.existing_rev1_task_instance_links || 0) > 0).length;
  const scopeBlocked = existingLinkedScheduleRows > 0;

  return {
    mode: ADMIN_PROJECT_CREATE_ENABLED ? "write-ready" : "preview-only",
    writeEnabled: ADMIN_PROJECT_CREATE_ENABLED,
    projectName: options?.projectName || adminProjectNameForPreview(projectType, {
      vin: selectedVin,
      cycleNumber: selectedCycleNumber,
      cycleRecordId: selectedCycleIdentity.cycleRecordId,
      cycleYear: selectedCycleIdentity.cycleYear,
      cycleKey: selectedCycleIdentity.cycleKey,
      cycleLabel
    }),
    projectType,
    selectedVin,
    selectedCycleNumber,
    selectedCycleRecordId: selectedCycleIdentity.cycleRecordId,
    selectedCycleYear: selectedCycleIdentity.cycleYear,
    selectedCycleKey: selectedCycleIdentity.cycleKey,
    creationStrategy: "direct",
    portfolioGid: ADMIN_PROJECT_PORTFOLIOS[projectType] || "",
    schedule: firstSchedule,
    scheduleRows: projectScheduleRows,
    taskCount: tasks.length,
    creatableTaskCount: scopeBlocked ? 0 : Math.max(0, tasks.length - existingSyncedTasks - existingLegacyTasks),
    estimatedHours: secondsToHours(totalSeconds),
    estimatedSeconds: totalSeconds,
    missingEstimates,
    existingSyncedTasks,
    existingLegacyTasks,
    existingNativePendingTasks,
    existingLinkedScheduleRows,
    skipped,
    sourceCounts: {
      taskTemplates: taskResult.rows.length,
      vins: vinResult.rows.length,
      models: modelResult.rows[0]?.count || 0,
      scheduleRows: targetScheduleRows.length,
      projectScheduleRows: projectScheduleRows.length,
      existingForSchedule: existingResult.rows.length,
      vinAnchors: anchorByCyclePhase.size
    },
    tasks
  };
}

function adminPercentValue(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return round(Math.abs(number) <= 1 ? number * 100 : number, 1);
}

function adminCycleStatus(row) {
  if (!row) {
    return {
      label: "",
      cycleRecordId: null,
      cycleYear: null,
      cycleKey: "",
      cycleNumber: null,
      startDate: "",
      endDate: "",
      progressPct: null,
      totalWorkdays: null,
      elapsedWorkday: null,
      remainingWorkdays: null,
      source: "hb.cycles"
    };
  }

  const startDate = row.start_date ? String(row.start_date).slice(0, 10) : "";
  const endDate = row.end_date ? String(row.end_date).slice(0, 10) : "";
  const holidays = holidayDatesFromField(row.holidays, startDate || endDate);
  const workdays = cycleWorkdays(startDate, endDate, holidays, row.days_in_cycle);
  const today = todayIso();
  const effectiveToday = endDate && today > endDate ? endDate : today;
  const elapsedWorkday = startDate && effectiveToday >= startDate
    ? workdays.filter(date => date <= effectiveToday).length
    : 0;
  const totalWorkdays = Number(workdays.length || row.days_in_cycle || 0) || null;
  const remainingWorkdays = totalWorkdays
    ? (
        endDate && today > endDate
          ? 0
          : workdays.filter(date => date >= effectiveToday).length
      )
    : null;
  const progressPct = totalWorkdays
    ? round(Math.max(0, Math.min(100, (elapsedWorkday / totalWorkdays) * 100)), 1)
    : adminPercentValue(row.cycle_percent);
  const identity = cycleIdentity({
    ...row,
    cycleStartDate: startDate,
    cycleEndDate: endDate
  });

  return {
    label: row.cycle_label || (row.cycle_number ? `C${row.cycle_number}` : ""),
    cycleRecordId: identity.cycleRecordId,
    cycleYear: identity.cycleYear,
    cycleKey: identity.cycleKey,
    cycleNumber: identity.cycleNumber,
    startDate,
    endDate,
    progressPct,
    totalWorkdays,
    elapsedWorkday: totalWorkdays ? Math.max(0, Math.min(totalWorkdays, elapsedWorkday)) : null,
    remainingWorkdays,
    source: "hb.cycles"
  };
}

async function adminScheduleAlignmentPayload(currentCycleNumber, currentCycleRecordId = null, currentCycleYear = null) {
  if (!currentCycleNumber) {
    return {
      currentCycleNumber: null,
      currentCycleRecordId: null,
      currentCycleYear: null,
      currentCycleKey: "",
      rows: [],
      phaseTotals: [],
      source: "hb.production_schedule + hb.rev1_task_instances + raw.asana_tasks"
    };
  }

  const result = await pool.query(`
    with alignment_scope as (
      select
        $1::int as current_cycle_number,
        nullif($2::text, '') as current_cycle_record_id,
        $3::int as current_cycle_year,
        exists (
          select 1
          from hb.production_schedule candidate
          where candidate.cycle_number = $1::int
            and candidate.cycle_record_id = nullif($2::text, '')
        ) as has_current_record_rows
    ),
    schedule_rows as (
      select
        ps.production_record_id,
        ps.schedule_name,
        ps.cycle_number,
        coalesce(ps.short_cycle_label, ps.cycle_label, 'C' || ps.cycle_number::text) as cycle_label,
        ps.cycle_record_id,
        extract(year from coalesce(ps.start_date, ps.end_date))::int as cycle_year,
        ps.phase_record_id,
        coalesce(nullif(ps.phase_name, ''), nullif(ps.section_column, ''), 'Unassigned') as phase_name,
        ps.section_column,
        ps.vin,
        ps.start_date,
        ps.end_date,
        ps.days_in_cycle,
        ps.task_instance_record_ids,
        ps.existing_rev1_task_instance_links,
        prior.cycle_number as prior_cycle_number,
        coalesce(prior.short_cycle_label, prior.cycle_label, 'C' || prior.cycle_number::text) as prior_cycle_label,
        coalesce(nullif(prior.phase_name, ''), nullif(prior.section_column, '')) as prior_phase_name
      from hb.production_schedule ps
      cross join alignment_scope scope
      left join hb.production_schedule prior
        on prior.cycle_number = ps.cycle_number - 1
       and nullif(prior.vin, '') is not null
       and nullif(prior.vin, '') = nullif(ps.vin, '')
       and extract(year from coalesce(prior.start_date, prior.end_date))
         is not distinct from extract(year from coalesce(ps.start_date, ps.end_date))
       and (
         scope.current_cycle_year is null
         or extract(year from coalesce(prior.start_date, prior.end_date))::int = scope.current_cycle_year
       )
      where (
        ps.cycle_number = scope.current_cycle_number
        and (
          (scope.has_current_record_rows and ps.cycle_record_id = scope.current_cycle_record_id)
          or (
            not scope.has_current_record_rows
            and (
              scope.current_cycle_year is null
              or extract(year from coalesce(ps.start_date, ps.end_date))::int = scope.current_cycle_year
            )
          )
        )
      ) or (
        ps.cycle_number = scope.current_cycle_number - 1
        and (
          scope.current_cycle_year is null
          or extract(year from coalesce(ps.start_date, ps.end_date))::int = scope.current_cycle_year
        )
      )
    ),
    linked_tasks as (
      select
        sr.production_record_id,
        sr.cycle_number,
        sr.cycle_label,
        sr.cycle_record_id,
        sr.phase_record_id,
        sr.phase_name,
        sr.vin,
        ti.rev1_task_instance_id,
        ti.airtable_record_id,
        ti.asana_task_gid,
        ti.asana_project_gid,
        ti.asana_project_name,
        ti.task_completed,
        ti.estimated_batch_task_time_seconds,
        raw.gid as mirrored_asana_gid,
        raw.completed as mirrored_asana_completed,
        raw.synced_at as raw_asana_synced_at
      from schedule_rows sr
      left join lateral unnest(sr.task_instance_record_ids) link(record_id) on true
      left join hb.rev1_task_instances ti on ti.airtable_record_id = link.record_id
      left join raw.asana_tasks raw on raw.gid = ti.asana_task_gid
    ),
    task_rollups as (
      select
        production_record_id,
        count(rev1_task_instance_id)::int as rev1_task_count,
        count(mirrored_asana_gid)::int as asana_mirror_count,
        count(rev1_task_instance_id) filter (where asana_task_gid is null or asana_task_gid = '')::int as missing_asana_gid_count,
        count(rev1_task_instance_id) filter (where task_completed)::int as completed_task_count,
        count(rev1_task_instance_id) filter (where mirrored_asana_completed)::int as mirrored_completed_task_count,
        coalesce(sum(coalesce(estimated_batch_task_time_seconds, 0)) / 3600.0, 0)::numeric(12, 2) as mirror_total_hours,
        coalesce(sum(case when task_completed then coalesce(estimated_batch_task_time_seconds, 0) else 0 end) / 3600.0, 0)::numeric(12, 2) as mirror_completed_hours,
        coalesce(sum(case when not coalesce(task_completed, false) then coalesce(estimated_batch_task_time_seconds, 0) else 0 end) / 3600.0, 0)::numeric(12, 2) as mirror_remaining_hours,
        max(asana_project_name) as sample_asana_project_name,
        max(raw_asana_synced_at)::text as latest_asana_synced_at
      from linked_tasks
      group by production_record_id
    ),
    current_schedule_links as (
      select
        sr.cycle_record_id,
        sr.phase_record_id,
        link.record_id as airtable_record_id
      from schedule_rows sr
      left join lateral unnest(sr.task_instance_record_ids) link(record_id) on true
      where sr.cycle_number = $1::int
        and (
          sr.cycle_record_id = nullif($2::text, '')
          or ($3::int is not null and sr.cycle_year = $3::int)
          or (nullif($2::text, '') is null and $3::int is null)
        )
        and link.record_id is not null
    ),
    extra_phase_tasks as (
      select
        ti.rev1_task_instance_id,
        ti.airtable_record_id,
        ti.asana_task_gid,
        ti.asana_project_name,
        ti.task_name,
        ti.task_completed,
        ti.worker_name,
        ti.cycle_record_id,
        ti.phase_record_id,
        ti.estimated_batch_task_time_seconds
      from hb.rev1_task_instances ti
      join hb.cycles cycles on cycles.cycle_record_id = ti.cycle_record_id
      left join current_schedule_links scheduled
        on scheduled.airtable_record_id = ti.airtable_record_id
       and scheduled.cycle_record_id = ti.cycle_record_id
       and scheduled.phase_record_id = ti.phase_record_id
      where cycles.cycle_number = $1::int
        and (
          (nullif($2::text, '') is not null and cycles.cycle_record_id = nullif($2::text, ''))
          or (
            nullif($2::text, '') is null
            and (
              $3::int is null
              or extract(year from coalesce(cycles.start_date, cycles.end_date))::int = $3::int
            )
          )
        )
        and ti.phase_record_id is not null
        and scheduled.airtable_record_id is null
        and coalesce(ti.estimated_batch_task_time_seconds, 0) > 0
    ),
    extra_phase_ranked as (
      select
        extra_phase_tasks.*,
        row_number() over (
          partition by cycle_record_id, phase_record_id
          order by task_completed desc, coalesce(estimated_batch_task_time_seconds, 0) desc, task_name
        ) as sample_rank
      from extra_phase_tasks
    ),
    extra_phase_rollups as (
      select
        cycle_record_id,
        phase_record_id,
        count(*)::int as extra_task_count,
        count(*) filter (where task_completed)::int as extra_completed_task_count,
        coalesce(sum(coalesce(estimated_batch_task_time_seconds, 0)) / 3600.0, 0)::numeric(12, 2) as extra_total_hours,
        coalesce(sum(case when task_completed then coalesce(estimated_batch_task_time_seconds, 0) else 0 end) / 3600.0, 0)::numeric(12, 2) as extra_completed_hours,
        jsonb_agg(
          jsonb_build_object(
            'gid', asana_task_gid,
            'name', task_name,
            'project', asana_project_name,
            'worker', worker_name,
            'completed', task_completed,
            'hours', round((coalesce(estimated_batch_task_time_seconds, 0) / 3600.0)::numeric, 2)
          )
          order by sample_rank
        ) filter (where sample_rank <= 6) as extra_task_samples
      from extra_phase_ranked
      group by cycle_record_id, phase_record_id
    )
    select
      sr.production_record_id,
      sr.schedule_name,
      sr.cycle_number,
      sr.cycle_label,
      sr.cycle_record_id,
      sr.cycle_year,
      sr.phase_name,
      sr.section_column,
      sr.vin,
      sr.start_date::text,
      sr.end_date::text,
      sr.days_in_cycle,
      sr.existing_rev1_task_instance_links,
      sr.prior_cycle_number,
      sr.prior_cycle_label,
      sr.prior_phase_name,
      coalesce(tr.rev1_task_count, 0)::int as rev1_task_count,
      coalesce(tr.asana_mirror_count, 0)::int as asana_mirror_count,
      coalesce(tr.missing_asana_gid_count, 0)::int as missing_asana_gid_count,
      coalesce(tr.completed_task_count, 0)::int as completed_task_count,
      coalesce(tr.mirrored_completed_task_count, 0)::int as mirrored_completed_task_count,
      coalesce(tr.mirror_total_hours, 0)::numeric(12, 2) as mirror_total_hours,
      coalesce(tr.mirror_completed_hours, 0)::numeric(12, 2) as mirror_completed_hours,
      coalesce(tr.mirror_remaining_hours, 0)::numeric(12, 2) as mirror_remaining_hours,
      tr.sample_asana_project_name,
      tr.latest_asana_synced_at,
      coalesce(pcl.total_load_hours, 0)::numeric(12, 2) as phase_cycle_total_hours,
      coalesce(pcl.completed_task_hours, 0)::numeric(12, 2) as phase_cycle_completed_hours,
      coalesce(pcl.remaining_task_hours, 0)::numeric(12, 2) as phase_cycle_remaining_hours,
      coalesce(extra.extra_task_count, 0)::int as extra_task_count,
      coalesce(extra.extra_completed_task_count, 0)::int as extra_completed_task_count,
      coalesce(extra.extra_total_hours, 0)::numeric(12, 2) as extra_total_hours,
      coalesce(extra.extra_completed_hours, 0)::numeric(12, 2) as extra_completed_hours,
      coalesce(extra.extra_task_samples, '[]'::jsonb) as extra_task_samples
    from schedule_rows sr
    left join task_rollups tr on tr.production_record_id = sr.production_record_id
    left join hb.phase_cycle_load_rev1 pcl
      on pcl.cycle_record_id = sr.cycle_record_id
     and pcl.phase_record_id = sr.phase_record_id
    left join extra_phase_rollups extra
      on extra.cycle_record_id = sr.cycle_record_id
     and extra.phase_record_id = sr.phase_record_id
    order by sr.cycle_number, nullif(sr.vin, '') nulls last, sr.phase_name, sr.schedule_name
  `, [currentCycleNumber, currentCycleRecordId, currentCycleYear]);

  const rows = result.rows.map(row => {
    const phaseName = formatPhaseName(row.phase_name) || "Unassigned";
    const phaseCycleTotalHours = round(row.phase_cycle_total_hours, 2);
    const phaseCycleCompletedHours = round(row.phase_cycle_completed_hours, 2);
    const mirrorTotalHours = round(row.mirror_total_hours, 2);
    const mirrorCompletedHours = round(row.mirror_completed_hours, 2);
    const extraTaskSamples = Array.isArray(row.extra_task_samples) ? row.extra_task_samples : [];
    const identity = cycleIdentity(row);
    const mirrorMatchesPhaseCycle = identity.cycleNumber === currentCycleNumber &&
      Math.abs(mirrorTotalHours - phaseCycleTotalHours) < 0.02 &&
      Math.abs(mirrorCompletedHours - phaseCycleCompletedHours) < 0.02;

    return {
      productionRecordId: row.production_record_id,
      scheduleName: row.schedule_name,
      cycleRecordId: identity.cycleRecordId,
      cycleYear: identity.cycleYear,
      cycleKey: identity.cycleKey,
      cycleNumber: identity.cycleNumber,
      cycleLabel: identity.cycleLabel,
      phaseName,
      phaseCycleKey: `${identity.cycleKey || identity.cycleRecordId || ""}::${phaseName}`,
      presentationPhaseName: adminPresentationPhaseName(phaseName),
      sectionColumn: row.section_column || "",
      vin: row.vin || "",
      startDate: row.start_date || "",
      endDate: row.end_date || "",
      daysInCycle: row.days_in_cycle === null || row.days_in_cycle === undefined ? null : Number(row.days_in_cycle),
      priorCycleNumber: row.prior_cycle_number === null || row.prior_cycle_number === undefined ? null : Number(row.prior_cycle_number),
      priorCycleLabel: row.prior_cycle_label || "",
      priorPhaseName: formatPhaseName(row.prior_phase_name) || "",
      linkedTaskCount: Number(row.existing_rev1_task_instance_links || 0),
      rev1TaskCount: Number(row.rev1_task_count || 0),
      asanaMirrorCount: Number(row.asana_mirror_count || 0),
      missingAsanaGidCount: Number(row.missing_asana_gid_count || 0),
      completedTaskCount: Number(row.completed_task_count || 0),
      mirroredCompletedTaskCount: Number(row.mirrored_completed_task_count || 0),
      mirrorTotalHours,
      mirrorCompletedHours,
      mirrorRemainingHours: round(row.mirror_remaining_hours, 2),
      sampleAsanaProjectName: row.sample_asana_project_name || "",
      latestAsanaSyncedAt: row.latest_asana_synced_at || "",
      phaseCycleTotalHours,
      phaseCycleCompletedHours,
      phaseCycleRemainingHours: round(row.phase_cycle_remaining_hours, 2),
      extraTaskCount: Number(row.extra_task_count || 0),
      extraCompletedTaskCount: Number(row.extra_completed_task_count || 0),
      extraTotalHours: round(row.extra_total_hours, 2),
      extraCompletedHours: round(row.extra_completed_hours, 2),
      extraTaskSamples,
      mirrorVsPhaseCycleTotalDeltaHours: round(mirrorTotalHours - phaseCycleTotalHours, 2),
      mirrorVsPhaseCycleCompletedDeltaHours: round(mirrorCompletedHours - phaseCycleCompletedHours, 2),
      mirrorMatchesPhaseCycle
    };
  });

  const phaseTotalsByName = new Map();
  for (const row of rows.filter(item => item.cycleNumber === currentCycleNumber)) {
    const key = row.presentationPhaseName || row.phaseName || "Unassigned";
    const existing = phaseTotalsByName.get(key) || {
      phaseName: key,
      scheduleRows: 0,
      vins: [],
      linkedTaskCount: 0,
      rev1TaskCount: 0,
      asanaMirrorCount: 0,
      mirrorTotalHours: 0,
      mirrorCompletedHours: 0,
      mirrorRemainingHours: 0,
      phaseCycleTotalHours: 0,
      phaseCycleCompletedHours: 0,
      phaseCycleRemainingHours: 0,
      extraTaskCount: 0,
      extraCompletedTaskCount: 0,
      extraTotalHours: 0,
      extraCompletedHours: 0,
      extraTaskSamples: [],
      phaseCycleKeys: []
    };
    existing.scheduleRows += 1;
    if (row.vin) existing.vins.push(row.vin);
    existing.linkedTaskCount += row.linkedTaskCount;
    existing.rev1TaskCount += row.rev1TaskCount;
    existing.asanaMirrorCount += row.asanaMirrorCount;
    existing.mirrorTotalHours = round(existing.mirrorTotalHours + row.mirrorTotalHours, 2);
    existing.mirrorCompletedHours = round(existing.mirrorCompletedHours + row.mirrorCompletedHours, 2);
    existing.mirrorRemainingHours = round(existing.mirrorRemainingHours + row.mirrorRemainingHours, 2);
    if (!existing.phaseCycleKeys.includes(row.phaseCycleKey)) {
      existing.phaseCycleKeys.push(row.phaseCycleKey);
      existing.phaseCycleTotalHours = round(existing.phaseCycleTotalHours + row.phaseCycleTotalHours, 2);
      existing.phaseCycleCompletedHours = round(existing.phaseCycleCompletedHours + row.phaseCycleCompletedHours, 2);
      existing.phaseCycleRemainingHours = round(existing.phaseCycleRemainingHours + row.phaseCycleRemainingHours, 2);
      existing.extraTaskCount += row.extraTaskCount;
      existing.extraCompletedTaskCount += row.extraCompletedTaskCount;
      existing.extraTotalHours = round(existing.extraTotalHours + row.extraTotalHours, 2);
      existing.extraCompletedHours = round(existing.extraCompletedHours + row.extraCompletedHours, 2);
      existing.extraTaskSamples.push(...row.extraTaskSamples);
    }
    phaseTotalsByName.set(key, existing);
  }

  const phaseTotals = Array.from(phaseTotalsByName.values())
    .map(row => {
      const { phaseCycleKeys, ...publicRow } = row;
      return {
        ...publicRow,
        vins: Array.from(new Set(row.vins)),
        extraTaskSamples: row.extraTaskSamples.slice(0, 6),
        mirrorVsPhaseCycleTotalDeltaHours: round(row.mirrorTotalHours - row.phaseCycleTotalHours, 2),
        mirrorVsPhaseCycleCompletedDeltaHours: round(row.mirrorCompletedHours - row.phaseCycleCompletedHours, 2)
      };
    })
    .sort((left, right) => String(left.phaseName).localeCompare(String(right.phaseName)));

  return {
    currentCycleNumber,
    currentCycleRecordId,
    currentCycleYear,
    currentCycleKey: cycleIdentity({
      cycleRecordId: currentCycleRecordId,
      cycleYear: currentCycleYear,
      cycleNumber: currentCycleNumber
    }).cycleKey,
    rows,
    phaseTotals,
    source: "hb.production_schedule + hb.rev1_task_instances + raw.asana_tasks"
  };
}

function adminNumberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function adminPhaseStatusRank(status) {
  const value = String(status || "").toLowerCase();
  if (value.includes("off")) return 3;
  if (value.includes("risk")) return 2;
  if (value.includes("track")) return 1;
  return 0;
}

function adminPresentationPhaseName(phaseName) {
  const phase = adminPhaseFamilyName(phaseName);
  if (phase === "Phase A" || phase === "Frames") return "Frames";
  return phase || "Unassigned";
}

function adminPlhPhaseAllowed(phaseName) {
  if (!ADMIN_PLH_PHASES.size) return true;
  const formatted = formatPhaseName(phaseName);
  const family = adminPhaseFamilyName(formatted);
  const presentation = adminPresentationPhaseName(formatted);
  return ADMIN_PLH_PHASES.has(formatted) ||
    ADMIN_PLH_PHASES.has(family) ||
    ADMIN_PLH_PHASES.has(presentation);
}

function adminMergePresentationPhases(phases) {
  const byPhase = new Map();
  for (const phase of phases || []) {
    const key = adminPresentationPhaseName(phase.phase);
    const existing = byPhase.get(key) || {
      phase: key,
      status: phase.status || "",
      remainingHours: 0,
      capacityHours: 0,
      capacityLabel: phase.capacityLabel || "Gap",
      capacityDeltaHours: 0,
      completionPct: null,
      cyclePct: phase.cyclePct ?? null,
      workerCount: 0,
      totalLoadHours: 0,
      completedHours: 0
    };

    existing.status = adminPhaseStatusRank(phase.status) > adminPhaseStatusRank(existing.status)
      ? phase.status
      : existing.status;
    existing.remainingHours = round(existing.remainingHours + Number(phase.remainingHours || 0), 2);
    existing.capacityHours = round(existing.capacityHours + Number(phase.capacityHours || 0), 2);
    existing.capacityDeltaHours = round(existing.capacityDeltaHours + Number(phase.capacityDeltaHours || 0), 2);
    existing.workerCount += Number(phase.workerCount || 0);
    existing.totalLoadHours = round(existing.totalLoadHours + Number(phase.totalLoadHours || 0), 2);
    existing.completedHours = round(existing.completedHours + Number(phase.completedHours || 0), 2);
    if (existing.cyclePct === null || existing.cyclePct === undefined) existing.cyclePct = phase.cyclePct ?? null;
    byPhase.set(key, existing);
  }

  return Array.from(byPhase.values()).map(phase => ({
    ...phase,
    phaseName: phase.phase,
    capacityHours: phase.capacityHours || null,
    capacityDeltaHours: phase.capacityDeltaHours || null,
    completionPct: phase.totalLoadHours > 0 ? round((phase.completedHours / phase.totalLoadHours) * 100, 1) : phase.completionPct,
    workerCount: phase.workerCount || null,
    totalLoadHours: phase.totalLoadHours || null,
    completedHours: phase.completedHours || null
  }));
}

function adminParseLineOverviewPhases(text) {
  const lines = String(text || "").split(/\r?\n/);
  const phases = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const phaseMatch = line.match(/(Phase [A-I]|FAB|Frames?)\s*-\s*(On Track|At Risk|Off Track)/i);
    if (!phaseMatch) continue;

    const statsLine = lines[index + 1] || "";
    const progressLine = lines[index + 2] || "";
    const loadLine = lines[index + 3] || "";
    const statsMatch = statsLine.match(
      /Remaining:\s*([0-9.]+)h\s*\|\s*Station Capacity:\s*([0-9.]+)h\s*\|\s*(Cushion|Gap):\s*([0-9.]+)h/i
    );
    const progressMatch = progressLine.match(
      /Complete:\s*([0-9.]+)%\s*\|\s*Cycle:\s*([0-9.]+)%\s*\|\s*([0-9]+)\s*worker/i
    );
    const loadMatch = loadLine.match(/Load:\s*([0-9.]+)h\s*\|\s*Done:\s*([0-9.]+)h/i);

    phases.push({
      phase: formatPhaseName(phaseMatch[1]),
      status: phaseMatch[2],
      remainingHours: statsMatch ? round(Number(statsMatch[1]), 2) : null,
      capacityHours: statsMatch ? round(Number(statsMatch[2]), 2) : null,
      capacityLabel: statsMatch ? statsMatch[3] : "Gap",
      capacityDeltaHours: statsMatch ? round(Number(statsMatch[4]), 2) : null,
      completionPct: progressMatch ? round(Number(progressMatch[1]), 1) : null,
      cyclePct: progressMatch ? round(Number(progressMatch[2]), 1) : null,
      workerCount: progressMatch ? Number(progressMatch[3]) : null,
      totalLoadHours: loadMatch ? round(Number(loadMatch[1]), 2) : null,
      completedHours: loadMatch ? round(Number(loadMatch[2]), 2) : null
    });
  }

  return adminMergePresentationPhases(phases);
}

function adminParseLineOverviewRemainingWorkdays(text) {
  const match = String(text || "").match(/Remaining Workdays:\s*([0-9.]+)/i);
  return match ? round(Number(match[1]), 2) : null;
}

function adminComputedPhaseStatus(phase, fallbackCycleProgress = null) {
  const remaining = adminNumberOrNull(phase.remainingHours);
  const capacity = adminNumberOrNull(phase.capacityHours);
  const completion = adminNumberOrNull(phase.completionPct);
  const cycle = adminNumberOrNull(phase.cyclePct) ?? adminNumberOrNull(fallbackCycleProgress);
  const status = String(phase.status || "");

  if (remaining !== null && remaining <= 0.05) return "On Track";
  if (capacity !== null && capacity <= 0.05) return "Off Track";
  if (remaining !== null && capacity !== null && remaining > capacity + 0.05) return "Off Track";
  if (completion !== null && cycle !== null && completion + 0.01 < cycle) return "At Risk";
  return status || "On Track";
}

function adminIsLineOverviewSnapshot(snapshot) {
  return /line overview/i.test(String(snapshot?.trackerType || "")) ||
    /^Line Overview\s*\|/i.test(String(snapshot?.name || "")) ||
    /^LINE OVERVIEW SNAPSHOT/i.test(String(snapshot?.notes || ""));
}

function adminLineOverviewFromSnapshot(snapshot) {
  if (!snapshot) return null;
  const phases = adminParseLineOverviewPhases(snapshot.notes || "");
  const phaseCyclePct = phases.find(phase => adminNumberOrNull(phase.cyclePct) !== null)?.cyclePct ?? null;
  const snapshotCyclePct = adminNumberOrNull(snapshot.cycleProgressPercent);
  const totalLoadHours = round(phases.reduce((sum, phase) => sum + Number(phase.totalLoadHours || 0), 0), 2);
  const completedHours = round(phases.reduce((sum, phase) => sum + Number(phase.completedHours || 0), 0), 2);
  const computedCompletionPct = totalLoadHours ? round((completedHours / totalLoadHours) * 100, 1) : null;
  const snapshotCompletionPct = adminNumberOrNull(snapshot.completionPercent);
  const cycleProgressPct = snapshotCyclePct && snapshotCyclePct > 0 ? snapshotCyclePct : (phaseCyclePct ?? snapshotCyclePct);
  const completionPct = snapshotCompletionPct && snapshotCompletionPct > 0 ? snapshotCompletionPct : (computedCompletionPct ?? snapshotCompletionPct);

  return {
    gid: snapshot.gid,
    name: snapshot.name,
    cycle: snapshot.cycle,
    cycleLabel: snapshot.cycle,
    status: snapshot.trackerStatus,
    trackerDate: snapshot.trackerDate,
    completionPct,
    cycleProgressPct,
    remainingWorkdays: adminParseLineOverviewRemainingWorkdays(snapshot.notes || ""),
    remainingAssignedHours: snapshot.remainingHours,
    remainingHours: snapshot.remainingHours,
    assignedHours: snapshot.assignedHours,
    completedHours: snapshot.completedHours,
    taskCount: snapshot.taskCount,
    completedTaskCount: snapshot.completedTaskCount,
    capacityHours: snapshot.capacityHours,
    capacityDeltaHours: snapshot.capacityDeltaHours,
    loadCapacityPercent: snapshot.loadCapacityPercent,
    phases,
    trackerUrl: snapshot.url,
    source: "raw.asana_tasks"
  };
}

async function adminLatestLineOverview() {
  const result = await pool.query(
    `
      select
        gid,
        name,
        completed,
        due_on::text,
        permalink_url,
        custom_fields_json,
        raw_json,
        synced_at::text
      from raw.asana_tasks
      where project_gid = $1
      order by
        due_on desc nulls last,
        modified_at desc nulls last,
        synced_at desc nulls last,
        name
      limit 500
    `,
    [DAILY_TRACKER_PROJECT_ID]
  );

  return result.rows
    .map(normalizeTrackerSnapshot)
    .filter(snapshot => !snapshot.archivedSection)
    .filter(adminIsLineOverviewSnapshot)
    .sort((left, right) =>
      String(right.trackerDate || right.dueOn || "").localeCompare(String(left.trackerDate || left.dueOn || "")) ||
      String(right.syncedAt || "").localeCompare(String(left.syncedAt || ""))
    )[0] || null;
}

const ADMIN_RAW_PCL_FIELDS = Object.freeze({
  bucketKey: ["PhaseCycleBucketKey", "Phase Cycle Bucket Key", "Display Bucket Key", "PhaseCycleKey", "Phase Cycle Key"],
  phase: ["Phase Name", "Phase", "Primary Phase", "Section/Column"],
  cycle: ["Cycle Label", "Cycle", "Cycle Number"],
  cycleRecordId: ["Cycle Record ID", "Cycle Record", "Cycle"],
  remainingHours: ["Remaining Task Hours", "Remaining Task Hrs", "Remaining Hrs", "Remaining Hours", "Open Est. Hours"],
  totalLoadHours: ["Total Load Hrs.", "Total Load Hrs", "Total Load Hours", "Total Load", "Load Hours"],
  completedHours: ["Completed Task Hours", "Completed Hrs", "Completed Hours", "Competed Est. Hours"],
  status: ["Status", "PLH Status", "Tracker Status"]
});

function adminRawFieldKey(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function adminRawField(fields, names) {
  if (!fields || typeof fields !== "object") return undefined;
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(fields, name)) return fields[name];
  }
  const wanted = new Set(names.map(adminRawFieldKey).filter(Boolean));
  for (const [key, value] of Object.entries(fields)) {
    if (wanted.has(adminRawFieldKey(key))) return value;
  }
  return undefined;
}

function adminRawTextValue(value) {
  if (value === null || value === undefined || value === "") return "";
  if (Array.isArray(value)) return value.map(adminRawTextValue).filter(Boolean).join(", ");
  if (typeof value === "object") {
    return adminRawTextValue(value.name ?? value.email ?? value.value ?? value.text ?? value.display_value ?? value.id);
  }
  return String(value).trim();
}

function adminRawTextFromFields(fields, names) {
  return adminRawTextValue(adminRawField(fields, names));
}

function adminRawLinkedRecordId(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const recordId = adminRawLinkedRecordId(item);
      if (recordId) return recordId;
    }
    return null;
  }
  if (value && typeof value === "object") {
    return adminRawLinkedRecordId(value.id ?? value.value ?? value.name);
  }
  const text = String(value || "").trim();
  return /^rec[a-z0-9]+$/i.test(text) ? text : null;
}

function adminRawNumberValue(value) {
  if (value === null || value === undefined || value === "") return null;
  if (Array.isArray(value)) {
    const numbers = value
      .map(adminRawNumberValue)
      .filter(number => number !== null && Number.isFinite(number));
    return numbers.length ? numbers.reduce((sum, number) => sum + number, 0) : null;
  }
  if (typeof value === "object") {
    return adminRawNumberValue(value.number_value ?? value.value ?? value.name ?? value.display_value ?? value.id);
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const cleaned = String(value).replace(/,/g, "").replace(/[^0-9.\-]+/g, "");
  if (!cleaned || cleaned === "-" || cleaned === "." || cleaned === "-.") return null;
  const number = Number(cleaned);
  return Number.isFinite(number) ? number : null;
}

function adminRawNumberFromFields(fields, names) {
  return adminRawNumberValue(adminRawField(fields, names));
}

function adminNormalizeRawPclPhase(value) {
  const phase = String(value || "").trim();
  if (!phase || /^rec[a-z0-9]+$/i.test(phase)) return "";
  if (/^A\s*&\s*Frames$/i.test(phase)) return "Phase A";
  if (/^FAB$/i.test(phase)) return "FAB";
  if (/^CNC$/i.test(phase)) return "CNC";
  if (/^Frames?$/i.test(phase)) return "Frames";
  return formatPhaseName(phase);
}

function adminParseRawPclBucketText(value) {
  const text = String(value || "").trim();
  if (!text) return null;

  let match = text.match(/^C?\s*(\d{1,3})(?:\s*\.\s*((?:19|20)\d{2}|\d{2}))?\s*[-:|/]+\s*(.+)$/i);
  if (match) {
    const phaseName = adminNormalizeRawPclPhase(match[3]);
    return phaseName ? {
      cycleNumber: Number(match[1]),
      cycleLabel: `C${Number(match[1])}`,
      cycleYear: cycleYearFromValues(match[2] ? `C${match[1]}.${match[2]}` : ""),
      phaseName
    } : null;
  }

  match = text.match(/^(.+?)\s*[-:|/]+\s*C?\s*(\d{1,3})(?:\s*\.\s*((?:19|20)\d{2}|\d{2}))?$/i);
  if (match) {
    const phaseName = adminNormalizeRawPclPhase(match[1]);
    return phaseName ? {
      cycleNumber: Number(match[2]),
      cycleLabel: `C${Number(match[2])}`,
      cycleYear: cycleYearFromValues(match[3] ? `C${match[2]}.${match[3]}` : ""),
      phaseName
    } : null;
  }

  match = text.match(/\bC\s*(\d{1,3})(?:\s*\.\s*((?:19|20)\d{2}|\d{2}))?\b/i);
  if (match) {
    const phaseText = text
      .replace(match[0], "")
      .replace(/^[\s\-:|/]+|[\s\-:|/]+$/g, "")
      .trim();
    const phaseName = adminNormalizeRawPclPhase(phaseText);
    return phaseName ? {
      cycleNumber: Number(match[1]),
      cycleLabel: `C${Number(match[1])}`,
      cycleYear: cycleYearFromValues(match[2] ? `C${match[1]}.${match[2]}` : ""),
      phaseName
    } : null;
  }

  return null;
}

function adminParseRawPclCycle(fields) {
  const cycleValue = adminRawField(fields, ADMIN_RAW_PCL_FIELDS.cycle);
  const cycleText = adminRawTextValue(cycleValue);
  const cycleRecordId = adminRawLinkedRecordId(adminRawField(fields, ADMIN_RAW_PCL_FIELDS.cycleRecordId));
  const cycleNumber = cycleRecordId ? null : cycleNumberFromName(cycleText);
  return {
    cycleRecordId,
    cycleYear: cycleYearFromValues(cycleText),
    cycleNumber,
    cycleLabel: cycleNumber ? `C${cycleNumber}` : (cycleRecordId ? "" : formatCycleName(cycleText))
  };
}

function adminCycleIdentityConflicts(left = {}, right = {}) {
  const leftIdentity = cycleIdentity(left);
  const rightIdentity = cycleIdentity(right);
  return Boolean(
    (leftIdentity.cycleRecordId && rightIdentity.cycleRecordId && leftIdentity.cycleRecordId !== rightIdentity.cycleRecordId) ||
    (leftIdentity.cycleNumber && rightIdentity.cycleNumber && leftIdentity.cycleNumber !== rightIdentity.cycleNumber) ||
    (leftIdentity.cycleYear && rightIdentity.cycleYear && leftIdentity.cycleYear !== rightIdentity.cycleYear)
  );
}

function adminRawPhaseCycleLoadSnapshot(rawRows, cycleMetadataByRecordId = new Map()) {
  const groups = new Map();
  const stats = {
    rawRowCount: rawRows.length,
    parsedRowCount: 0,
    positiveRowCount: 0,
    groupedRowCount: 0,
    skippedNoPhaseCycle: 0,
    authoritativeCycleMetadataCount: 0,
    authoritativeCycleConflictCount: 0,
    skippedAmbiguousCycleIdentity: 0,
    totalRemainingHours: 0,
    totalLoadHours: 0,
    completedHours: 0,
    latestSyncedAt: ""
  };

  for (const rawRow of rawRows) {
    const fields = rawRow.fields_json || {};
    const fieldCycle = adminParseRawPclCycle(fields);
    const bucketTexts = ADMIN_RAW_PCL_FIELDS.bucketKey
      .map(fieldName => adminRawTextFromFields(fields, [fieldName]))
      .filter(Boolean);
    let parsed = null;
    for (const bucketText of bucketTexts) {
      parsed = adminParseRawPclBucketText(bucketText);
      if (parsed) break;
    }

    if (!parsed) {
      const phaseName = adminNormalizeRawPclPhase(adminRawTextFromFields(fields, ADMIN_RAW_PCL_FIELDS.phase));
      if (phaseName && (fieldCycle.cycleRecordId || fieldCycle.cycleNumber || fieldCycle.cycleLabel)) {
        parsed = { ...fieldCycle, phaseName };
      }
    }

    if (parsed) {
      const cycleRecordId = fieldCycle.cycleRecordId || parsed.cycleRecordId || null;
      const cycleMetadata = cycleRecordId ? cycleMetadataByRecordId.get(cycleRecordId) : null;

      if (cycleMetadata) {
        // A linked cycle record is the authoritative identity. Bucket text is a
        // presentation field and may be stale after a cycle is reused in a new
        // production year, so it must never override resolved cycle metadata.
        const authoritativeIdentity = cycleIdentity({ ...cycleMetadata, cycleRecordId });
        if (adminCycleIdentityConflicts(parsed, authoritativeIdentity) || adminCycleIdentityConflicts(fieldCycle, authoritativeIdentity)) {
          stats.authoritativeCycleConflictCount += 1;
        }
        stats.authoritativeCycleMetadataCount += 1;
        parsed = { ...parsed, ...authoritativeIdentity };
      } else {
        const fieldAndBucketConflict = adminCycleIdentityConflicts(fieldCycle, parsed);
        if (fieldAndBucketConflict) {
          // Without resolved record metadata there is no safe tie-breaker. Drop
          // the row instead of trusting a possibly stale bucket-derived year.
          stats.skippedAmbiguousCycleIdentity += 1;
          parsed = null;
        } else {
          const identity = cycleIdentity({
            cycleRecordId,
            cycleYear: fieldCycle.cycleYear || parsed.cycleYear || null,
            cycleNumber: fieldCycle.cycleNumber ?? parsed.cycleNumber,
            cycleLabel: fieldCycle.cycleLabel || parsed.cycleLabel
          });
          parsed = { ...parsed, ...identity };
        }
      }
    }

    if (!parsed || !parsed.phaseName || (!parsed.cycleNumber && !parsed.cycleLabel)) {
      stats.skippedNoPhaseCycle += 1;
      continue;
    }

    stats.parsedRowCount += 1;
    const remainingHours = round(adminRawNumberFromFields(fields, ADMIN_RAW_PCL_FIELDS.remainingHours) || 0, 2);
    const completedHours = round(adminRawNumberFromFields(fields, ADMIN_RAW_PCL_FIELDS.completedHours) || 0, 2);
    const rawTotalLoadHours = round(adminRawNumberFromFields(fields, ADMIN_RAW_PCL_FIELDS.totalLoadHours) || 0, 2);
    const totalLoadHours = rawTotalLoadHours > 0
      ? rawTotalLoadHours
      : round(remainingHours + completedHours, 2);
    const hasHours = remainingHours > 0 || completedHours > 0 || totalLoadHours > 0;
    if (!hasHours) continue;

    stats.positiveRowCount += 1;
    stats.totalRemainingHours = round(stats.totalRemainingHours + remainingHours, 2);
    stats.totalLoadHours = round(stats.totalLoadHours + totalLoadHours, 2);
    stats.completedHours = round(stats.completedHours + completedHours, 2);
    if (rawRow.synced_at && String(rawRow.synced_at) > stats.latestSyncedAt) stats.latestSyncedAt = String(rawRow.synced_at);

    const cycleRecordId = parsed.cycleRecordId || null;
    const cycleYear = parsed.cycleYear || null;
    const cycleNumber = parsed.cycleNumber === null || parsed.cycleNumber === undefined
      ? null
      : Number(parsed.cycleNumber);
    const cycleLabel = parsed.cycleLabel || (cycleNumber ? `C${cycleNumber}` : "");
    const cycleKey = parsed.cycleKey || cycleIdentity({ cycleRecordId, cycleYear, cycleNumber, cycleLabel }).cycleKey;
    const phaseName = formatPhaseName(parsed.phaseName) || "Unassigned";
    const key = [
      cycleRecordId || "unlinked",
      cycleYear || "unknown-year",
      cycleKey || cycleLabel || cycleNumber || "unknown-cycle",
      phaseName
    ].join("::");
    const existing = groups.get(key) || {
      phase_name: phaseName,
      cycle_record_id: cycleRecordId,
      cycle_year: cycleYear,
      cycle_key: cycleKey,
      cycle_number: cycleNumber,
      cycle_label: cycleLabel,
      remaining_hours: 0,
      total_load_hours: 0,
      completed_hours: 0,
      status: ""
    };
    const status = adminRawTextFromFields(fields, ADMIN_RAW_PCL_FIELDS.status);
    existing.remaining_hours = round(existing.remaining_hours + remainingHours, 2);
    existing.total_load_hours = round(existing.total_load_hours + totalLoadHours, 2);
    existing.completed_hours = round(existing.completed_hours + completedHours, 2);
    existing.status = adminPhaseStatusRank(status) > adminPhaseStatusRank(existing.status)
      ? status
      : existing.status;
    groups.set(key, existing);
  }

  const rows = Array.from(groups.values())
    .sort((left, right) =>
      Number(left.cycle_year || 9999) - Number(right.cycle_year || 9999) ||
      Number(left.cycle_number || 9999) - Number(right.cycle_number || 9999) ||
      String(left.phase_name || "").localeCompare(String(right.phase_name || ""))
    );
  stats.groupedRowCount = rows.length;
  return { rows, stats };
}

function adminDebtTier(key, label, shortLabel, tone, cycleNumbers = []) {
  return {
    key,
    label,
    shortLabel,
    tone,
    total: 0,
    totalHours: 0,
    byPhase: {},
    cycleNumbers
  };
}

function addAdminDebtHours(tier, phaseName, hours) {
  const value = round(Number(hours || 0), 2);
  if (value <= 0) return;
  tier.total = round(Number(tier.total || 0) + value, 2);
  tier.totalHours = round(tier.totalHours + value, 2);
  tier.byPhase[phaseName] = round((tier.byPhase[phaseName] || 0) + value, 2);
}

function adminPhasePacingStatus(row, cycleProgressPct) {
  const remainingHours = Number(row.remainingHours || 0);
  if (remainingHours <= 0.05) return "Complete";
  if (row.truePace?.status === "queued") return "Queued";
  if (cycleProgressPct === null || cycleProgressPct === undefined) return row.status || "No signal";
  if (Number(row.paceDeltaPct || 0) >= 0) return "On pace";
  if (Number(row.paceDeltaPct || 0) <= -10) return "Behind pace";
  return "Watch pace";
}

function adminPhaseCapacityStatus(row) {
  const remainingHours = Number(row.remainingHours || 0);
  const capacityHours = Number(row.capacityHours || 0);
  const workerCount = Number(row.workerCount || 0);
  if (remainingHours <= 0.05) return "Complete";
  if (!workerCount || capacityHours <= 0.05) return "No capacity";
  if (remainingHours > capacityHours + 0.05) return "Off track";
  return "On track";
}

function adminPhaseLabelKey(value) {
  return projectCreatorNormalizeKey(value);
}

function adminDropDeadStart(remainingHours, workerCount, workdays) {
  const hours = Math.max(Number(remainingHours || 0), 0);
  const workers = Math.max(Number(workerCount || 0), 0);
  const dates = Array.isArray(workdays) ? workdays : [];
  const dailyHours = workers * SHOP_DAILY_AVAILABLE_HOURS;
  if (!dates.length || dailyHours <= 0) {
    return { date: "", workdayIndex: null, requiredWorkdays: null, feasible: false, reason: workers ? "no cycle workdays" : "no active workers" };
  }
  const requiredWorkdays = Math.max(1, Math.ceil(hours / dailyHours));
  const workdayIndex = dates.length - requiredWorkdays;
  return {
    date: workdayIndex >= 0 ? dates[workdayIndex] : dates[0],
    workdayIndex,
    requiredWorkdays,
    feasible: workdayIndex >= 0,
    reason: workdayIndex >= 0 ? "" : `${requiredWorkdays - dates.length} workday(s) before cycle start required`,
    dailyHours: round(dailyHours, 2)
  };
}

const ADMIN_PACE_OVERRIDE_SCOPE_SEPARATOR = "::cycle-scope::";

function adminPaceOverrideScopeToken(cycleStatus = {}) {
  const cycleRecordId = String(cycleStatus.cycleRecordId || cycleStatus.cycle_record_id || "").trim();
  const cycleYear = cycleYearFromValues(cycleStatus.cycleYear, cycleStatus.cycle_year, cycleStatus.startDate, cycleStatus.start_date);
  if (cycleRecordId && cycleYear) return `record:${encodeURIComponent(cycleRecordId)}:year:${cycleYear}`;
  if (cycleRecordId) return `record:${encodeURIComponent(cycleRecordId)}`;
  return cycleYear ? `year:${cycleYear}` : "";
}

function adminPaceOverrideStoragePhaseKey(phaseLabelKey, cycleStatus = {}) {
  const canonicalKey = adminPhaseLabelKey(phaseLabelKey);
  const scopeToken = adminPaceOverrideScopeToken(cycleStatus);
  return scopeToken ? `${canonicalKey}${ADMIN_PACE_OVERRIDE_SCOPE_SEPARATOR}${scopeToken}` : canonicalKey;
}

function adminPaceOverrideCanonicalPhaseKey(row = {}) {
  const fromLabel = adminPhaseLabelKey(row.phase_label || row.phaseLabel);
  if (fromLabel) return fromLabel;
  return adminPhaseLabelKey(String(row.phase_label_key || "").split(ADMIN_PACE_OVERRIDE_SCOPE_SEPARATOR)[0]);
}

function adminPaceOverrideMatchesCycle(row = {}, cycleStatus = {}) {
  const expectedCycleNumber = Number(cycleStatus.cycleNumber || cycleStatus.cycle_number || 0) || null;
  const rowCycleNumber = Number(row.cycle_number || 0) || null;
  if (expectedCycleNumber && rowCycleNumber && rowCycleNumber !== expectedCycleNumber) return false;

  const expectedScope = adminPaceOverrideScopeToken(cycleStatus);
  const storageKey = String(row.phase_label_key || "");
  const separatorIndex = storageKey.indexOf(ADMIN_PACE_OVERRIDE_SCOPE_SEPARATOR);
  if (separatorIndex >= 0) {
    const storedScope = storageKey.slice(separatorIndex + ADMIN_PACE_OVERRIDE_SCOPE_SEPARATOR.length);
    return Boolean(expectedScope) && storedScope === expectedScope;
  }

  // Legacy rows have no identity suffix. Their required start date was
  // validated inside the selected cycle when saved, so the date window safely
  // identifies the historical cycle without changing or deleting the row.
  const trueStartDate = String(row.true_start_date || row.trueStartDate || "").slice(0, 10);
  const cycleStartDate = String(cycleStatus.startDate || cycleStatus.start_date || "").slice(0, 10);
  const cycleEndDate = String(cycleStatus.endDate || cycleStatus.end_date || "").slice(0, 10);
  if (isIsoDate(trueStartDate) && isIsoDate(cycleStartDate) && isIsoDate(cycleEndDate)) {
    return trueStartDate >= cycleStartDate && trueStartDate <= cycleEndDate;
  }

  const expectedYear = cycleYearFromValues(cycleStatus.cycleYear, cycleStatus.cycle_year, cycleStartDate, cycleEndDate);
  const rowYear = cycleYearFromValues(row.cycle_year, row.cycle_label, trueStartDate);
  return Boolean(expectedYear && rowYear && expectedYear === rowYear);
}

function adminScopedPaceOverrideRows(rows, cycleStatus) {
  const expectedScope = adminPaceOverrideScopeToken(cycleStatus);
  const selectedByPhase = new Map();

  for (const row of rows || []) {
    if (!adminPaceOverrideMatchesCycle(row, cycleStatus)) continue;
    const phaseLabelKey = adminPaceOverrideCanonicalPhaseKey(row);
    if (!phaseLabelKey) continue;
    const storageKey = String(row.phase_label_key || "");
    const exactScoped = Boolean(expectedScope) && storageKey.endsWith(`${ADMIN_PACE_OVERRIDE_SCOPE_SEPARATOR}${expectedScope}`);
    const candidate = { ...row, canonical_phase_label_key: phaseLabelKey, exact_scoped: exactScoped };
    const existing = selectedByPhase.get(phaseLabelKey);
    if (!existing || (exactScoped && !existing.exact_scoped) || (
      exactScoped === existing.exact_scoped && String(row.updated_at || "") > String(existing.updated_at || "")
    )) {
      selectedByPhase.set(phaseLabelKey, candidate);
    }
  }

  return Array.from(selectedByPhase.values());
}

function adminTruePaceForPhase(phaseName, cycleStatus, workdays, override, today = todayIso()) {
  const defaultStartDate = cycleStatus.startDate || "";
  const cycleEndDate = cycleStatus.endDate || "";
  const phaseLabel = phaseName || "Unassigned";
  const trueStartDate = String(override?.true_start_date || override?.trueStartDate || defaultStartDate || "").slice(0, 10);
  const allWorkdays = Array.isArray(workdays) ? workdays : [];
  const startIndex = Math.max(0, allWorkdays.indexOf(trueStartDate));
  const hasOverride = Boolean(override?.true_start_date || override?.trueStartDate);
  const trueWindow = allWorkdays.filter(date => !trueStartDate || date >= trueStartDate);
  const effectiveToday = cycleEndDate && today > cycleEndDate ? cycleEndDate : today;
  const currentShopDate = isoDateInTimeZone(new Date(), SHOP_TIME_ZONE);
  const currentFractions = today === currentShopDate ? shopWorkdayFractions() : { elapsed: 1, remaining: 0 };
  const todayIsWorkday = trueWindow.includes(effectiveToday);
  const elapsedWorkdays = cycleEndDate && today > cycleEndDate
    ? trueWindow.length
    : trueStartDate && effectiveToday >= trueStartDate
      ? trueWindow.filter(date => date < effectiveToday).length + (todayIsWorkday ? currentFractions.elapsed : 0)
      : 0;
  const totalWorkdays = trueWindow.length || Number(cycleStatus.totalWorkdays || 0) || null;
  const remainingWorkdays = totalWorkdays
    ? (
        cycleEndDate && today > cycleEndDate
          ? 0
          : today < trueStartDate
            ? trueWindow.length
            : trueWindow.filter(date => date > effectiveToday).length + (todayIsWorkday ? currentFractions.remaining : 0)
      )
    : null;
  const progressPct = totalWorkdays
    ? round(Math.max(0, Math.min(100, (elapsedWorkdays / totalWorkdays) * 100)), 1)
    : cycleStatus.progressPct;
  const shiftWorkdays = hasOverride ? startIndex : 0;
  const capacityWorkdays = today < trueStartDate
    ? totalWorkdays
    : remainingWorkdays;
  const capacityWorkdayRatio = cycleStatus.totalWorkdays
    ? Math.max(0, Math.min(1, Number(capacityWorkdays || 0) / Number(cycleStatus.totalWorkdays || 1)))
    : null;
  const status = hasOverride && today < trueStartDate
    ? "queued"
    : hasOverride && shiftWorkdays > 0
      ? "shifted"
      : hasOverride
        ? "override"
        : "default";

  return {
    phaseLabel,
    phaseLabelKey: adminPhaseLabelKey(phaseLabel),
    hasOverride,
    status,
    trueStartDate,
    defaultStartDate,
    cycleEndDate,
    trueStartDateIsWorkday: trueStartDate ? allWorkdays.includes(trueStartDate) : false,
    startWorkdayIndex: shiftWorkdays,
    shiftWorkdays,
    elapsedWorkdays,
    totalWorkdays,
    remainingWorkdays,
    progressPct,
    standardCycleProgressPct: cycleStatus.progressPct,
    capacityWorkdayRatio,
    note: override?.note || "",
    startMode: override?.start_mode || override?.startMode || "manual",
    updatedBy: override?.updated_by || "",
    updatedAt: override?.updated_at || ""
  };
}

function adminMergeCurrentRowsForPresentation(rows) {
  const byPhase = new Map();

  for (const row of rows || []) {
    const presentationName = adminPresentationPhaseName(row.phaseName || row.phase);
    const phaseKey = adminPhaseFamilyName(row.phaseName || row.phase);
    const existing = byPhase.get(presentationName) || {
      phaseName: presentationName,
      phase: presentationName,
      phaseKey,
      cycleRecordId: row.cycleRecordId ?? null,
      cycleYear: row.cycleYear ?? null,
      cycleKey: row.cycleKey || "",
      cycleNumber: row.cycleNumber ?? null,
      cycleLabel: row.cycleLabel || "",
      remainingHours: 0,
      totalLoadHours: 0,
      completedHours: 0,
      status: ""
    };

    existing.remainingHours = round(existing.remainingHours + Number(row.remainingHours || 0), 2);
    existing.totalLoadHours = round(existing.totalLoadHours + Number(row.totalLoadHours || 0), 2);
    existing.completedHours = round(existing.completedHours + Number(row.completedHours || 0), 2);
    existing.status = adminPhaseStatusRank(row.status) > adminPhaseStatusRank(existing.status)
      ? row.status
      : existing.status;
    byPhase.set(presentationName, existing);
  }

  return Array.from(byPhase.values());
}

async function adminPlhMetricsPayload() {
  const baselineCycleNumber = cycleNumberFromName(ADMIN_PLH_BASELINE_CYCLE) || 5;
  const today = todayIso();
  const [cycleResult, debtResult, dailyResult] = await Promise.all([
    pool.query(`
      with cycle_rows as (
        select
          cycle_record_id,
          cycle_number,
          cycle_label,
          start_date,
          end_date,
          days_in_cycle,
          holidays,
          cycle_percent,
          extract(year from coalesce(start_date, end_date))::int as cycle_year,
          0 as source_rank
        from hb.cycles
        where cycle_number is not null
          and (start_date is not null or end_date is not null)
        union all
        select
          max(cycle_record_id) as cycle_record_id,
          cycle_number,
          coalesce(max(nullif(short_cycle_label, '')), max(nullif(cycle_label, '')), 'C' || cycle_number::text) as cycle_label,
          min(start_date) as start_date,
          max(end_date) as end_date,
          max(days_in_cycle) as days_in_cycle,
          null::text as holidays,
          null::numeric as cycle_percent,
          extract(year from coalesce(min(start_date), max(end_date)))::int as cycle_year,
          1 as source_rank
        from hb.production_schedule
        where cycle_number is not null
          and (start_date is not null or end_date is not null)
        group by
          cycle_number,
          extract(year from coalesce(start_date, end_date))
      )
      select
        cycle_record_id,
        cycle_number,
        cycle_label,
        start_date::text,
        end_date::text,
        days_in_cycle,
        holidays,
        cycle_percent,
        cycle_year
      from cycle_rows
      order by
        case when start_date is not null and end_date is not null and $1::date between start_date and end_date then 0 else 1 end,
        case when coalesce(end_date, start_date) < $1::date then 0 else 1 end,
        case when coalesce(end_date, start_date) < $1::date then coalesce(end_date, start_date) end desc nulls last,
        case when coalesce(end_date, start_date) >= $1::date then coalesce(start_date, end_date) end asc nulls last,
        source_rank,
        cycle_number desc
      limit 1
    `, [today]),
    pool.query(`
      select
        coalesce(nullif(pcl.phase_name, ''), 'Unassigned') as phase_name,
        pcl.cycle_record_id,
        coalesce(
          cycles.cycle_number,
          nullif(substring(coalesce(pcl.cycle_label, '') from 'C[[:space:]]*([0-9]{1,3})'), '')::int,
          nullif(substring(coalesce(pcl.cycle_label, '') from '([0-9]{1,3})'), '')::int
        ) as cycle_number,
        coalesce(cycles.cycle_label, pcl.cycle_label) as cycle_label,
        cycles.start_date::text as cycle_start_date,
        cycles.end_date::text as cycle_end_date,
        sum(coalesce(pcl.remaining_task_hours, 0))::numeric(12, 2) as remaining_hours,
        sum(coalesce(pcl.total_load_hours, 0))::numeric(12, 2) as total_load_hours,
        sum(coalesce(pcl.completed_task_hours, 0))::numeric(12, 2) as completed_hours,
        max(pcl.status) as status,
        max(pcl.rebuilt_at)::text as rebuilt_at
      from hb.phase_cycle_load_rev1 pcl
      left join hb.cycles cycles on cycles.cycle_record_id = pcl.cycle_record_id
      where coalesce(pcl.remaining_task_hours, 0) > 0
         or coalesce(pcl.total_load_hours, 0) > 0
         or coalesce(pcl.completed_task_hours, 0) > 0
      group by
        coalesce(nullif(pcl.phase_name, ''), 'Unassigned'),
        pcl.cycle_record_id,
        coalesce(
          cycles.cycle_number,
          nullif(substring(coalesce(pcl.cycle_label, '') from 'C[[:space:]]*([0-9]{1,3})'), '')::int,
          nullif(substring(coalesce(pcl.cycle_label, '') from '([0-9]{1,3})'), '')::int
        ),
        coalesce(cycles.cycle_label, pcl.cycle_label),
        cycles.start_date,
        cycles.end_date
      order by cycles.start_date nulls last, cycle_number nulls last, phase_name
    `),
    pool.query(`
      select
        count(*) filter (where productive_task_minutes > 0 or assigned_task_count > 0)::int as worker_count,
        coalesce(sum(productive_task_minutes), 0)::integer as productive_minutes,
        coalesce(sum(estimated_minutes), 0)::integer as estimated_minutes,
        coalesce(sum(assigned_task_count), 0)::integer as assigned_task_count,
        coalesce(sum(completed_task_count), 0)::integer as completed_task_count,
        coalesce(sum(review_required_count), 0)::integer as review_required_count
      from reporting.worker_daily_utilization
      where work_date = $1::date
    `, [today])
  ]);

  const cycleStatus = adminCycleStatus(cycleResult.rows[0] || null);
  const currentCycleNumber = cycleStatus.cycleNumber;
  const currentCycleYear = cycleStatus.cycleYear;
  const cycleRow = cycleResult.rows[0] || {};
  const cycleHolidays = holidayDatesFromField(cycleRow.holidays, cycleStatus.startDate || cycleStatus.endDate);
  const cycleWorkdayList = cycleWorkdays(cycleStatus.startDate, cycleStatus.endDate, cycleHolidays, cycleStatus.totalWorkdays);
  const paceOverrideCandidateResult = currentCycleNumber
    ? await pool.query(
      `
        select
          phase_cycle_pace_override_id,
          cycle_number,
          cycle_label,
          phase_label,
          phase_label_key,
          true_start_date::text,
          start_mode,
          note,
          active,
          updated_by,
          updated_at::text
        from hb.phase_cycle_pace_overrides
        where cycle_number = $1::int
          and active
      `,
      [currentCycleNumber]
    )
    : { rows: [] };
  const paceOverrideResult = {
    rows: adminScopedPaceOverrideRows(paceOverrideCandidateResult.rows, cycleStatus)
  };
  const paceOverrideByPhase = new Map(
    paceOverrideResult.rows.map(row => [row.canonical_phase_label_key || adminPaceOverrideCanonicalPhaseKey(row), row])
  );
  const truePaceByPhase = new Map();
  const truePaceForPhase = (phaseName) => {
    const presentationName = adminPresentationPhaseName(phaseName || "Unassigned");
    const key = adminPhaseLabelKey(presentationName);
    if (!truePaceByPhase.has(key)) {
      truePaceByPhase.set(
        key,
        adminTruePaceForPhase(presentationName, cycleStatus, cycleWorkdayList, paceOverrideByPhase.get(key), today)
      );
    }
    return truePaceByPhase.get(key);
  };
  const carryoverCycleNumbers = baselineCycleNumber && currentCycleNumber
    ? Array.from(
      { length: Math.max(currentCycleNumber - baselineCycleNumber - 1, 0) },
      (_item, index) => baselineCycleNumber + index + 1
    )
    : [];
  const carryoverCycleLabels = carryoverCycleNumbers.map(cycleNumber => `C${cycleNumber}`);
  const tiers = {
    current: adminDebtTier(
      "current",
      `${cycleStatus.label || "Current"} Current Work`,
      cycleStatus.label || "Current",
      "blue",
      currentCycleNumber ? [currentCycleNumber] : []
    ),
    carryover: adminDebtTier(
      "carryover",
      `${carryoverCycleLabels.join(" + ") || "Prior Cycle"} Carryover`,
      carryoverCycleLabels.join(" + ") || "Carryover",
      "warn",
      carryoverCycleNumbers
    ),
    original: adminDebtTier(
      "original",
      `C1-${ADMIN_PLH_BASELINE_CYCLE} Original Debt`,
      `C1-${ADMIN_PLH_BASELINE_CYCLE}`,
      "risk",
      baselineCycleNumber ? Array.from({ length: baselineCycleNumber }, (_item, index) => index + 1) : []
    )
  };
  const carryoverTierKeys = [];
  for (const cycleNumber of carryoverCycleNumbers) {
    const label = `C${cycleNumber}`;
    const key = `carryover${label}`;
    carryoverTierKeys.push(key);
    tiers[key] = adminDebtTier(key, `${label} Carryover`, label, "warn", [cycleNumber]);
  }
  const tierOrder = ["current", ...(carryoverTierKeys.length ? carryoverTierKeys.slice().reverse() : ["carryover"]), "original"];
  const matrix = new Map();
  let currentRows = [];
  const hbDebtRows = debtResult.rows.map(withCycleIdentityColumns);
  const sourceTimestampMs = (value) => {
    const timestamp = Date.parse(value || "");
    return Number.isFinite(timestamp) ? timestamp : 0;
  };
  const hbPhaseCycleLoadRebuiltAt = hbDebtRows.reduce((latest, row) => {
    const timestamp = String(row.rebuilt_at || "");
    return sourceTimestampMs(timestamp) > sourceTimestampMs(latest) ? timestamp : latest;
  }, "");
  // Hawley owns phase-cycle load, including when its result is empty.
  // Never substitute an older Airtable snapshot or compare source timestamps.
  const debtRows = hbDebtRows;
  const phaseCycleLoadSource = "hb.phase_cycle_load_rev1";
  const scheduleAlignment = await adminScheduleAlignmentPayload(
    currentCycleNumber,
    cycleStatus.cycleRecordId,
    currentCycleYear
  );
  const capacityResult = currentCycleNumber || cycleStatus.cycleRecordId
    ? await pool.query(`
      with worker_phase_capacity as (
        select
          coalesce(nullif(wpa.home_phase_text, ''), nullif(wpa.worked_phase_text, ''), 'Unassigned') as phase_name,
          wpa.worker_record_id,
          max(coalesce(wcb.effective_hours_bank, wcb.cycle_capacity, 0)) as effective_hours_bank,
          max(coalesce(wcb.remaining_hours, 0)) as remaining_bank_hours,
          max(coalesce(wcb.assigned_hours_total, 0)) as assigned_hours_total
        from hb.worker_phase_allocation_rev1 wpa
        join hb.worker_cycle_bank_rev1 wcb on wcb.worker_cycle_key = wpa.worker_cycle_key
        left join hb.cycles cycles on cycles.cycle_record_id = wpa.cycle_record_id
        where (
          (
            nullif($2::text, '') is not null
            and wpa.cycle_record_id = nullif($2::text, '')
          )
          or (
            nullif($2::text, '') is null
            and coalesce(
              cycles.cycle_number,
              nullif(substring(coalesce(wpa.cycle_label, '') from 'C[[:space:]]*([0-9]{1,3})'), '')::int,
              nullif(substring(coalesce(wpa.cycle_label, '') from '([0-9]{1,3})'), '')::int
            ) = $1::int
            and (
              $3::int is null
              or extract(year from coalesce(cycles.start_date, cycles.end_date))::int = $3::int
            )
          )
        )
          and coalesce(wcb.actively_employed, false)
        group by 1, wpa.worker_record_id
      )
      select
        phase_name,
        count(*)::int as worker_count,
        coalesce(sum(effective_hours_bank), 0)::numeric(12, 2) as effective_hours_bank,
        coalesce(sum(remaining_bank_hours), 0)::numeric(12, 2) as remaining_bank_hours,
        coalesce(sum(assigned_hours_total), 0)::numeric(12, 2) as assigned_hours_total
      from worker_phase_capacity
      group by phase_name
    `, [currentCycleNumber, cycleStatus.cycleRecordId, currentCycleYear])
    : { rows: [] };
  const remainingCapacityRatio = cycleStatus.totalWorkdays
    ? Math.max(0, Math.min(1, Number(cycleStatus.remainingWorkdays || 0) / Number(cycleStatus.totalWorkdays || 1)))
    : 1;
  const capacityByPhase = new Map();
  for (const row of capacityResult.rows) {
    const phaseName = formatPhaseName(row.phase_name) || "Unassigned";
    const phaseKey = adminPhaseFamilyName(phaseName);
    const qualifiedWorkerCount = Number(row.worker_count || 0);
    const activeWorkerCap = ADMIN_PHASE_ACTIVE_WORKER_CAPS.get(phaseKey);
    const activeWorkerCount = activeWorkerCap
      ? Math.min(qualifiedWorkerCount, activeWorkerCap)
      : qualifiedWorkerCount;
    const activeStaffingRatio = qualifiedWorkerCount > 0 ? activeWorkerCount / qualifiedWorkerCount : 0;
    const existing = capacityByPhase.get(phaseKey) || {
      phaseName: phaseKey,
      phaseKey,
      workerCount: 0,
      qualifiedWorkerCount: 0,
      capacityHours: 0,
      fullCycleCapacityHours: 0,
      bankRemainingHours: 0,
      assignedHoursTotal: 0
    };
    const fullCycleCapacityHours = Number(row.effective_hours_bank || 0) * activeStaffingRatio;
    existing.workerCount += activeWorkerCount;
    existing.qualifiedWorkerCount += qualifiedWorkerCount;
    existing.fullCycleCapacityHours = round(existing.fullCycleCapacityHours + fullCycleCapacityHours, 2);
    existing.capacityHours = round(existing.capacityHours + (fullCycleCapacityHours * remainingCapacityRatio), 2);
    existing.bankRemainingHours = round(existing.bankRemainingHours + (Number(row.remaining_bank_hours || 0) * activeStaffingRatio), 2);
    existing.assignedHoursTotal = round(existing.assignedHoursTotal + (Number(row.assigned_hours_total || 0) * activeStaffingRatio), 2);
    capacityByPhase.set(phaseKey, existing);
  }
  const capacityByPresentation = new Map();
  for (const capacity of capacityByPhase.values()) {
    const presentationName = adminPresentationPhaseName(capacity.phaseName);
    const existing = capacityByPresentation.get(presentationName) || {
      phaseName: presentationName,
      phaseKey: presentationName,
      workerCount: 0,
      qualifiedWorkerCount: 0,
      capacityHours: 0,
      fullCycleCapacityHours: 0,
      bankRemainingHours: 0,
      assignedHoursTotal: 0
    };
    existing.workerCount += Number(capacity.workerCount || 0);
    existing.qualifiedWorkerCount += Number(capacity.qualifiedWorkerCount || 0);
    existing.capacityHours = round(existing.capacityHours + Number(capacity.capacityHours || 0), 2);
    existing.fullCycleCapacityHours = round(existing.fullCycleCapacityHours + Number(capacity.fullCycleCapacityHours || 0), 2);
    existing.bankRemainingHours = round(existing.bankRemainingHours + Number(capacity.bankRemainingHours || 0), 2);
    existing.assignedHoursTotal = round(existing.assignedHoursTotal + Number(capacity.assignedHoursTotal || 0), 2);
    capacityByPresentation.set(presentationName, existing);
  }

  let excludedDebtRowYearCount = 0;
  for (const row of debtRows) {
    const rowIdentity = cycleIdentity(row);
    const cycleYear = rowIdentity.cycleYear;
    if (!currentCycleYear || cycleYear !== currentCycleYear) {
      excludedDebtRowYearCount += 1;
      continue;
    }
    const cycleNumber = row.cycle_number === null || row.cycle_number === undefined ? null : Number(row.cycle_number);
    if (currentCycleNumber && cycleNumber && cycleNumber > currentCycleNumber) continue;
    const phaseName = formatPhaseName(row.phase_name) || "Unassigned";
    if (!adminPlhPhaseAllowed(phaseName)) continue;
    const remainingHours = round(row.remaining_hours, 2);
    const totalLoadHours = round(row.total_load_hours, 2);
    const completedHours = round(row.completed_hours, 2);
    let tierKey = "original";
    let isCarryover = false;

    if (currentCycleNumber && cycleNumber === currentCycleNumber) {
      tierKey = "current";
      currentRows.push({
        phaseName,
        phaseKey: adminPhaseFamilyName(phaseName),
        cycleRecordId: rowIdentity.cycleRecordId,
        cycleYear,
        cycleKey: rowIdentity.cycleKey,
        cycleNumber,
        cycleLabel: row.cycle_label || cycleStatus.label,
        remainingHours,
        totalLoadHours,
        completedHours,
        status: row.status || ""
      });
    } else if (cycleNumber && carryoverCycleNumbers.includes(cycleNumber)) {
      tierKey = `carryoverC${cycleNumber}`;
      isCarryover = true;
    } else if (cycleNumber && cycleNumber > baselineCycleNumber) {
      tierKey = "carryover";
      isCarryover = true;
    }

    addAdminDebtHours(tiers[tierKey], phaseName, remainingHours);
    if (isCarryover && tierKey !== "carryover") addAdminDebtHours(tiers.carryover, phaseName, remainingHours);

    const existing = matrix.get(phaseName) || {
      phase: phaseName,
      phaseName,
      tiers: {},
      currentHours: 0,
      carryoverHours: 0,
      originalDebtHours: 0,
      totalPressureHours: 0,
      carryover: 0,
      total: 0
    };
    existing.tiers[tierKey] = round((existing.tiers[tierKey] || 0) + remainingHours, 2);
    if (tierKey === "current") existing.currentHours = round(existing.currentHours + remainingHours, 2);
    if (isCarryover || tierKey === "carryover") {
      existing.carryoverHours = round(existing.carryoverHours + remainingHours, 2);
      existing.carryover = existing.carryoverHours;
    }
    if (tierKey === "original") existing.originalDebtHours = round(existing.originalDebtHours + remainingHours, 2);
    existing.totalPressureHours = round(existing.currentHours + existing.carryoverHours + existing.originalDebtHours, 2);
    existing.total = existing.totalPressureHours;
    matrix.set(phaseName, existing);
  }

  const scheduleCurrentRows = (scheduleAlignment.phaseTotals || [])
    // Current-cycle pacing is schedule scoped. Phase-cycle totals can also
    // contain completed carryover or prototype work whose task instance shares
    // the phase-cycle record but is not linked to a current schedule row.
    .filter(row => Number(row.mirrorTotalHours || row.mirrorCompletedHours || row.mirrorRemainingHours || 0) > 0)
    .map(row => {
      const phaseName = row.phaseName || "Unassigned";
      const totalLoadHours = round(row.mirrorTotalHours, 2);
      const completedHours = round(row.mirrorCompletedHours, 2);
      const remainingHours = round(row.mirrorRemainingHours, 2);
      const completion = totalLoadHours ? completedHours / totalLoadHours : 0;
      const cyclePct = Number(cycleStatus.progressPct || 0) / 100;
      return {
        phaseName,
        phaseKey: adminPhaseFamilyName(phaseName),
        cycleRecordId: cycleStatus.cycleRecordId,
        cycleYear: currentCycleYear,
        cycleKey: cycleStatus.cycleKey,
        cycleNumber: currentCycleNumber,
        cycleLabel: cycleStatus.label,
        remainingHours,
        totalLoadHours,
        completedHours,
        status: completion < cyclePct ? "At Risk" : "On Track",
        source: "production_schedule_linked_mirror"
      };
    });
  if (scheduleCurrentRows.length) currentRows = scheduleCurrentRows;

  const currentPresentationRows = adminMergeCurrentRowsForPresentation(currentRows);
  const currentTotalLoadHours = round(currentPresentationRows.reduce((sum, row) => sum + Number(row.totalLoadHours || 0), 0), 2);
  const currentCompletedHours = round(currentPresentationRows.reduce((sum, row) => sum + Number(row.completedHours || 0), 0), 2);
  const currentRemainingHours = round(currentPresentationRows.reduce((sum, row) => sum + Number(row.remainingHours || 0), 0), 2);
  const completionPct = currentTotalLoadHours ? round((currentCompletedHours / currentTotalLoadHours) * 100, 1) : null;
  const cycleProgressPct = cycleStatus.progressPct;
  const expectedCompletedHours = cycleProgressPct === null || cycleProgressPct === undefined
    ? null
    : round(currentTotalLoadHours * (cycleProgressPct / 100), 2);
  const paceDeltaHours = expectedCompletedHours === null ? null : round(currentCompletedHours - expectedCompletedHours, 2);
  const paceDeltaPct = completionPct === null || cycleProgressPct === null || cycleProgressPct === undefined
    ? null
    : round(completionPct - cycleProgressPct, 1);
  const pacingStatus =
    completionPct === null ? "No cycle load" :
    paceDeltaPct >= 0 ? "On pace" :
    paceDeltaPct <= -10 ? "Behind pace" :
    "Watch pace";

  const phasePacing = currentPresentationRows
    .map(row => {
        const capacity = capacityByPresentation.get(row.phaseName) || capacityByPhase.get(row.phaseKey) || {};
        const workerCount = Number(capacity.workerCount || 0);
        const dropDeadStart = adminDropDeadStart(row.remainingHours, workerCount, cycleWorkdayList);
        const phaseKey = adminPhaseLabelKey(adminPresentationPhaseName(row.phaseName));
        const storedOverride = paceOverrideByPhase.get(phaseKey);
        const effectiveOverride = storedOverride?.start_mode === "just_in_time" && dropDeadStart.date
          ? { ...storedOverride, true_start_date: dropDeadStart.date }
          : storedOverride;
        const truePace = {
          ...adminTruePaceForPhase(row.phaseName, cycleStatus, cycleWorkdayList, effectiveOverride, today),
          dropDeadStart
        };
        const rowCycleProgressPct = truePace.progressPct ?? cycleProgressPct;
        const rowCompletionPct = row.totalLoadHours ? round((row.completedHours / row.totalLoadHours) * 100, 1) : null;
        const rowExpectedHours = rowCycleProgressPct === null || rowCycleProgressPct === undefined
          ? null
          : round(row.totalLoadHours * (rowCycleProgressPct / 100), 2);
        const rowPaceDeltaHours = rowExpectedHours === null ? null : round(row.completedHours - rowExpectedHours, 2);
        const rowPaceDeltaPct = rowCompletionPct === null || rowCycleProgressPct === null || rowCycleProgressPct === undefined
          ? null
          : round(rowCompletionPct - rowCycleProgressPct, 1);
        const capacityHours = truePace.capacityWorkdayRatio === null || truePace.capacityWorkdayRatio === undefined
          ? round(capacity.capacityHours || 0, 2)
          : round(Number(capacity.fullCycleCapacityHours || 0) * Number(truePace.capacityWorkdayRatio || 0), 2);
        const payload = {
          ...row,
          completionPct: rowCompletionPct,
          cycleProgressPct: rowCycleProgressPct,
          standardCycleProgressPct: cycleProgressPct,
          trueCycleProgressPct: rowCycleProgressPct,
          truePace,
          expectedCompletedHours: rowExpectedHours,
          paceDeltaHours: rowPaceDeltaHours,
          paceDeltaPct: rowPaceDeltaPct,
          workerCount,
          qualifiedWorkerCount: Number(capacity.qualifiedWorkerCount || capacity.workerCount || 0),
          capacityHours,
          fullCycleCapacityHours: round(capacity.fullCycleCapacityHours || 0, 2),
          bankRemainingHours: round(capacity.bankRemainingHours || 0, 2),
          assignedHoursTotal: round(capacity.assignedHoursTotal || 0, 2)
        };
        const capacityDeltaSignedHours = round(Number(payload.capacityHours || 0) - Number(row.remainingHours || 0), 2);
        return {
          ...payload,
          capacityDeltaHours: Math.abs(capacityDeltaSignedHours),
          capacityDeltaSignedHours,
          capacityLabel: capacityDeltaSignedHours >= 0 ? "Cushion" : "Gap",
          status: adminPhasePacingStatus(payload, rowCycleProgressPct),
          capacityStatus: adminPhaseCapacityStatus({ ...payload, capacityDeltaHours: capacityDeltaSignedHours })
        };
      })
    .sort((left, right) => Number(left.paceDeltaHours || -9999) - Number(right.paceDeltaHours || -9999));
  const truePacePhases = phasePacing.map(row => row.truePace);
  const truePacePhaseKeys = new Set(truePacePhases.map(row => row.phaseLabelKey).filter(Boolean));
  for (const override of paceOverrideResult.rows) {
    const overrideKey = override.canonical_phase_label_key || adminPaceOverrideCanonicalPhaseKey(override);
    if (truePacePhaseKeys.has(overrideKey)) continue;
    const truePace = adminTruePaceForPhase(override.phase_label, cycleStatus, cycleWorkdayList, override, today);
    truePacePhases.push(truePace);
    truePacePhaseKeys.add(truePace.phaseLabelKey);
  }

  const debtMatrix = Array.from(matrix.values())
    .map(row => {
      const tierValues = Object.fromEntries(
        tierOrder.map(tierKey => [tierKey, round(row.tiers?.[tierKey] || 0, 2)])
      );
      const total = round(tierOrder.reduce((sum, tierKey) => sum + (tierValues[tierKey] || 0), 0), 2);
      return {
        ...row,
        ...tierValues,
        tiers: tierValues,
        total,
        totalPressureHours: total,
        carryover: row.carryoverHours
      };
    })
    .filter(row => row.totalPressureHours > 0)
    .sort((left, right) => right.totalPressureHours - left.totalPressureHours);
  const daily = dailyResult.rows[0] || {};

  return {
    baselineCycle: ADMIN_PLH_BASELINE_CYCLE,
    cycleStatus,
    pacing: {
      status: pacingStatus,
      completionPct,
      cycleProgressPct,
      paceDeltaPct,
      paceDeltaHours,
      currentTotalLoadHours,
      currentCompletedHours,
      currentRemainingHours,
      expectedCompletedHours
    },
    recovery: {
      currentHours: round(tiers.current.totalHours, 2),
      carryoverHours: round(tiers.carryover.totalHours, 2),
      originalDebtHours: round(tiers.original.totalHours, 2),
      totalPressureHours: round(tiers.current.totalHours + tiers.carryover.totalHours + tiers.original.totalHours, 2),
      totalRecoveryDebtHours: round(tiers.carryover.totalHours + tiers.original.totalHours, 2),
      tiers
    },
    debtTiers: {
      baselineCycle: ADMIN_PLH_BASELINE_CYCLE,
      currentCycle: cycleStatus.label,
      currentCycleRecordId: cycleStatus.cycleRecordId,
      currentCycleYear,
      currentCycleKey: cycleStatus.cycleKey,
      cycleStatus,
      cycleStartDate: cycleStatus.startDate,
      cycleEndDate: cycleStatus.endDate,
      cycleProgressPct: cycleStatus.progressPct,
      totalWorkdays: cycleStatus.totalWorkdays,
      elapsedWorkday: cycleStatus.elapsedWorkday,
      remainingWorkdays: cycleStatus.remainingWorkdays,
      carryoverCycle: carryoverCycleLabels[carryoverCycleLabels.length - 1] || "",
      carryoverCycles: carryoverCycleLabels,
      tiers,
      tierOrder,
      matrix: debtMatrix,
      totalRecoveryDebt: round(tiers.carryover.totalHours + tiers.original.totalHours, 2),
      totalPressure: round(tiers.current.totalHours + tiers.carryover.totalHours + tiers.original.totalHours, 2),
      source: phaseCycleLoadSource
    },
    tracker: {
      latestLineOverviewDate: "",
      lineOverview: null,
      source: "disabled"
    },
    scheduleAlignment,
    phasePacing,
    truePace: {
      cycleRecordId: cycleStatus.cycleRecordId,
      cycleYear: currentCycleYear,
      cycleKey: cycleStatus.cycleKey,
      cycleNumber: currentCycleNumber,
      cycleLabel: cycleStatus.label,
      cycleStartDate: cycleStatus.startDate,
      cycleEndDate: cycleStatus.endDate,
      workdays: cycleWorkdayList,
      overrideCount: paceOverrideResult.rows.length,
      source: "hb.phase_cycle_pace_overrides",
      phases: truePacePhases
    },
    debtMatrix,
    daily: {
      date: today,
      workerCount: Number(daily.worker_count || 0),
      productiveHours: round(Number(daily.productive_minutes || 0) / 60, 2),
      estimatedHours: round(Number(daily.estimated_minutes || 0) / 60, 2),
      assignedTaskCount: Number(daily.assigned_task_count || 0),
      completedTaskCount: Number(daily.completed_task_count || 0),
      reviewRequiredCount: Number(daily.review_required_count || 0)
    },
    diagnostics: {
      today,
      latestLineOverviewGid: "",
      latestLineOverviewName: "",
      latestLineOverviewDate: "",
      latestLineOverviewPhaseCount: 0,
      phaseCycleLoadSource,
      hbPhaseCycleLoadRebuiltAt,
      airtablePhaseCycleLoadFallbackEnabled: false,
      currentCyclePacingSource: scheduleCurrentRows.length ? "production_schedule_linked_mirror" : phaseCycleLoadSource,
      phaseCycleLoadGroupCount: debtRows.length,
      hbPhaseCycleLoadGroupCount: debtResult.rows.length,
      currentCycleLoadRowCount: currentRows.length,
      currentCycleYear,
      excludedDebtRowYearCount,
      selectedYearDebtRowCount: debtRows.length - excludedDebtRowYearCount,
      currentPresentationPhaseCount: currentPresentationRows.length,
      scheduleAlignmentRowCount: scheduleAlignment.rows.length,
      scheduleAlignmentPhaseCount: scheduleAlignment.phaseTotals.length,
      capacityPhaseCount: capacityByPhase.size,
      capacityPresentationPhaseCount: capacityByPresentation.size,
      truePaceOverrideCount: paceOverrideResult.rows.length,
      truePaceOverrideCandidateCount: paceOverrideCandidateResult.rows.length,
      truePaceOverrideFilteredOrSupersededCount: paceOverrideCandidateResult.rows.length - paceOverrideResult.rows.length,
      phaseFilterActive: ADMIN_PLH_PHASES.size > 0,
      phaseFilterValues: Array.from(ADMIN_PLH_PHASES)
    },
    source: `hb.cycles + ${phaseCycleLoadSource} + hb.worker_phase_allocation_rev1 + hb.worker_cycle_bank_rev1`
  };
}

async function adminDashboardPayload() {
  const [countsResult, cycleResult, runResult, phaseResult, workerResult, plhMetrics] = await Promise.all([
    pool.query(`
      select
        (select count(*)::int from hb.task_templates) as task_template_count,
        (select count(*)::int from hb.task_templates where coalesce(active, true)) as active_task_template_count,
        (select count(*)::int from hb.task_templates where estimated_batch_task_time_seconds is null and estimated_task_time_seconds is null) as task_templates_missing_estimates,
        (select count(*)::int from hb.production_schedule) as production_schedule_count,
        (select count(*)::int from hb.vins) as vin_count,
        (select count(*)::int from hb.models) as model_count,
        (select count(distinct cycle_number)::int from hb.production_schedule where cycle_number is not null) as production_cycle_count,
        (select count(*)::int from hb.production_schedule where existing_rev1_task_instance_links > 0) as schedule_rows_with_rev1_links,
        (select count(*)::int from hb.rev1_task_instances) as rev1_task_instance_count,
        (select count(*)::int from hb.worker_daily_task_actuals) as worker_daily_actual_count,
        (select count(*)::int from hb.work_force where actively_employed) as active_worker_count
    `),
    pool.query(`
      select
        cycle_number,
        coalesce(short_cycle_label, cycle_label, 'C' || cycle_number::text) as cycle_label,
        min(start_date)::text as start_date,
        max(end_date)::text as end_date,
        count(*)::int as schedule_rows,
        count(distinct nullif(vin, ''))::int as vin_count,
        count(distinct coalesce(phase_record_id, phase_name, section_column))::int as phase_count,
        coalesce(sum(existing_rev1_task_instance_links), 0)::int as rev1_links
      from hb.production_schedule
      where cycle_number is not null
      group by cycle_number, coalesce(short_cycle_label, cycle_label, 'C' || cycle_number::text)
      order by cycle_number desc
      limit 8
    `),
    pool.query(`
      select run.job_name, run.status, run.ended_at::text, run.records_read, run.records_written, run.error_count
      from unnest(array['pull_airtable', 'pull_asana', 'pull_daily_tracker', 'pull_worker_daily_actuals']) as job(job_name)
      cross join lateral (
        -- Recent runs per job from run_log_job_name_id_idx instead of sorting the whole table.
        select run_log.job_name, status, ended_at, records_read, records_written, error_count, id
        from sync.run_log
        where run_log.job_name = job.job_name
        order by id desc
        limit 8
      ) run
      order by run.ended_at desc nulls last, run.id desc
      limit 8
    `),
    pool.query(`
      select
        coalesce(primary_phase_name, 'Unassigned') as phase_name,
        count(*)::int as task_count,
        coalesce(sum(coalesce(estimated_batch_task_time_seconds, estimated_task_time_seconds, 0)), 0)::int as estimated_seconds,
        count(*) filter (where estimated_batch_task_time_seconds is null and estimated_task_time_seconds is null)::int as missing_estimates
      from hb.task_templates
      where coalesce(active, true)
      group by coalesce(primary_phase_name, 'Unassigned')
      order by task_count desc, phase_name
      limit 10
    `),
    pool.query(`
      select wf.workforce_record_id, wf.worker_name, wf.worker_email, wf.home_section_column,
        fab_skill_level, cnc_skill_level, frames_skill_level,
        phase_a_skill_level, phase_b_skill_level, phase_c_skill_level, phase_d_skill_level,
        phase_e_skill_level, phase_f_skill_level, phase_g_skill_level, phase_h_skill_level,
        coalesce(bank.remaining_hours, 0)::numeric(12,2) as capacity_bank_remaining_hours
      from hb.work_force wf
      left join hb.worker_cycle_bank_rev1 bank
        on bank.worker_record_id = wf.workforce_record_id
       and bank.cycle_record_id = (
         select cycle_record_id from hb.cycles
         where current_date between start_date and end_date
         order by start_date desc limit 1
       )
      where wf.actively_employed
      order by wf.worker_name
    `),
    adminPlhMetricsPayload()
  ]);

  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    build: {
      label: APP_BUILD_LABEL,
      commit: APP_BUILD_COMMIT,
      deploymentId: APP_DEPLOYMENT_ID
    },
    projectCreateEnabled: ADMIN_PROJECT_CREATE_ENABLED,
    counts: countsResult.rows[0] || {},
    plh: plhMetrics,
    cycles: cycleResult.rows,
    latestRuns: runResult.rows,
    capacityWorkers: workerResult.rows,
    taskTemplatePhases: phaseResult.rows.map(row => ({
      ...row,
      estimatedHours: secondsToHours(row.estimated_seconds)
    })),
    features: [
      {
        key: "project-creator",
        title: "Project Creator",
        status: ADMIN_PROJECT_CREATE_ENABLED ? "write-ready" : "preview",
        href: "#project-creator"
      },
      {
        key: "source-health",
        title: "Source Health",
        status: "available",
        href: "#dashboard"
      },
      {
        key: "accounts",
        title: "Accounts",
        status: "planned",
        href: "#dashboard"
      },
      {
        key: "controls",
        title: "Admin Controls",
        status: "planned",
        href: "#dashboard"
      }
    ]
  };
}

async function adminProjectCreatorPayload(url) {
  const projectType = adminProjectType(url.searchParams.get("projectType") || "VIN");
  const requestedCycle = url.searchParams.get("cycle") || "";
  const requestedCycleIdentity = cycleIdentity({
    cycleRecordId: url.searchParams.get("cycleRecordId") || url.searchParams.get("cycle_record_id"),
    cycleNumber: adminCycleNumber(requestedCycle || url.searchParams.get("cycleNumber")),
    cycleYear: url.searchParams.get("cycleYear") || url.searchParams.get("cycle_year"),
    cycleLabel: url.searchParams.get("cycleKey") || url.searchParams.get("cycle_key") || requestedCycle
  });
  const requestedProjectName = String(url.searchParams.get("projectName") || "").trim();
  const scheduleData = await adminProjectCreatorScheduleData(projectType, requestedCycleIdentity);
  const selectedCycle = scheduleData.selectedCycle;
  const cycleNumber = Number(selectedCycle?.cycle_number || 0) || null;

  const [phaseResult, creationRunsResult] = await Promise.all([
    pool.query(`
      select
        primary_phase_record_id,
        coalesce(primary_phase_name, 'Unassigned') as phase_name,
        count(*)::int as task_count,
        coalesce(sum(coalesce(estimated_batch_task_time_seconds, estimated_task_time_seconds, 0)), 0)::int as estimated_seconds,
        count(*) filter (where estimated_batch_task_time_seconds is null and estimated_task_time_seconds is null)::int as missing_estimates
      from hb.task_templates
      where coalesce(active, true)
      group by primary_phase_record_id, coalesce(primary_phase_name, 'Unassigned')
      order by phase_name
    `),
    pool.query(`
      select
        project_creation_run_id,
        project_name,
        project_type,
        status,
        actor_email,
        cycle_label,
        phase_name,
        vin,
        task_count,
        estimated_seconds,
        asana_project_gid,
        root_task_count,
        subtask_count,
        error_message,
        created_at::text,
        completed_at::text
      from hb.project_creation_runs
      order by created_at desc
      limit 10
    `)
  ]);

  let selectedVin = projectCreatorVinNumber(url.searchParams.get("vin"));
  if (projectType === "VIN" && selectedVin === null) {
    const cycleVin = scheduleData.selectedCycleRows
      .map(row => projectCreatorVinNumber(row.vin))
      .find(vin => vin !== null);
    selectedVin = cycleVin ?? scheduleData.vinChoices[0]?.vin ?? null;
  }

  const preview = await adminProjectCreatorPreview({
    projectType,
    cycleNumber,
    selectedCycle,
    selectedVin,
    projectName: requestedProjectName,
    allScheduleRows: scheduleData.allScheduleRows,
    selectedCycleRows: scheduleData.selectedCycleRows
  });

  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    projectCreateEnabled: ADMIN_PROJECT_CREATE_ENABLED,
    projectType,
    selectedCycleNumber: cycleNumber,
    selectedCycleRecordId: selectedCycle?.cycle_record_id || null,
    selectedCycleYear: selectedCycle?.cycle_year || null,
    selectedCycleKey: selectedCycle?.cycle_key || "",
    selectedVin,
    cycles: scheduleData.cycles,
    scheduleRows: scheduleData.scheduleRows,
    vinChoices: scheduleData.vinChoices,
    taskTemplatePhases: phaseResult.rows.map(row => ({
      ...row,
      estimatedHours: secondsToHours(row.estimated_seconds)
    })),
    creationRuns: creationRunsResult.rows.map(row => ({
      ...row,
      estimatedHours: secondsToHours(row.estimated_seconds)
    })),
    preview
  };
}

async function adminCycleRowForNumber(cycleNumber, requestedIdentity = {}) {
  const identity = cycleIdentity({ ...requestedIdentity, cycleNumber });
  const requestedCycleRecordId = identity.cycleRecordId;
  const requestedCycleYear = identity.cycleYear;
  const today = todayIso();
  const result = await pool.query(
    `
      with cycle_rows as (
        select
          cycle_record_id,
          cycle_number,
          cycle_label,
          start_date,
          end_date,
          days_in_cycle,
          holidays,
          cycle_percent,
          0 as source_rank
        from hb.cycles
        where cycle_number = $1::int
          and (start_date is not null or end_date is not null)
        union all
        select
          cycle_record_id,
          cycle_number,
          coalesce(max(nullif(short_cycle_label, '')), max(nullif(cycle_label, '')), 'C' || cycle_number::text) as cycle_label,
          min(start_date) as start_date,
          max(end_date) as end_date,
          max(days_in_cycle) as days_in_cycle,
          null::text as holidays,
          null::numeric as cycle_percent,
          1 as source_rank
        from hb.production_schedule
        where cycle_number = $1::int
          and (start_date is not null or end_date is not null)
        group by
          cycle_record_id,
          cycle_number,
          extract(year from coalesce(start_date, end_date))
      )
      select
        cycle_record_id,
        cycle_number,
        cycle_label,
        start_date::text,
        end_date::text,
        days_in_cycle,
        holidays,
        cycle_percent,
        extract(year from coalesce(start_date, end_date))::int as cycle_year
      from cycle_rows
      where (
          nullif($2::text, '') is null
          or cycle_record_id = nullif($2::text, '')
        )
        and (
          $3::int is null
          or extract(year from coalesce(start_date, end_date))::int = $3::int
        )
      order by
        case when start_date is not null and end_date is not null and $4::date between start_date and end_date then 0 else 1 end,
        case when coalesce(end_date, start_date) < $4::date then 0 else 1 end,
        case when coalesce(end_date, start_date) < $4::date then coalesce(end_date, start_date) end desc nulls last,
        case when coalesce(end_date, start_date) >= $4::date then coalesce(start_date, end_date) end asc nulls last,
        source_rank,
        cycle_number desc
      limit 1
    `,
    [cycleNumber, requestedCycleRecordId, requestedCycleYear, today]
  );
  return result.rows[0] || null;
}

async function handleAdminCyclePlannerOverview(req, url) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const today = todayIso();
  const year = Number(url.searchParams.get("year")) || Number(today.slice(0, 4));
  const overview = await cyclePlannerOverview(pool, year, today);
  // Published cycles of both years that have no option on the Asana Cycle field yet.
  const options = await asanaCycleFieldOptions();
  overview.asanaMissingCycleOptions = options ? publishedCycleLabels(overview).filter(label => !options.has(label.toLowerCase())) : null;
  return overview;
}

function publishedCycleLabels(overview) {
  return [...overview.published, ...(overview.nextYear?.published || [])]
    .map(row => `C${row.cycle}.${String(row.year).slice(-2)}`);
}

async function handleAdminCyclePlannerAsanaOptions(req, url) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const today = todayIso();
  const body = await readJsonBody(req);
  const year = Number(body.year) || Number(today.slice(0, 4));
  const overview = await cyclePlannerOverview(pool, year, today);
  const result = await addAsanaCycleOptions(publishedCycleLabels(overview), await asanaCycleFieldOptions());
  console.log("[hawley-cycle-planner]", JSON.stringify({ action: "add_cycle_options", added: result.added, failed: result.failed }));
  return { ok: true, added: result.added, failed: result.failed };
}


// Enabled options of the Asana "Cycle" field, keyed by lower-case name ("c1.27" -> option gid).
async function asanaCycleFieldOptions() {
  const token = process.env.ASANA_PAT;
  if (!token) return null;
  try {
    const field = await adminAsanaRequest(token, `/custom_fields/${ASANA_CYCLE_FIELD_GID}?opt_fields=enum_options.gid,enum_options.name,enum_options.enabled`, "GET", null, 0, 15000);
    return new Map((field.enum_options || []).filter(option => option.enabled !== false).map(option => [String(option.name || "").trim().toLowerCase(), option.gid]));
  } catch (error) {
    console.warn("[hawley-cycle-planner]", JSON.stringify({ action: "asana_cycle_options_failed", error: error.message }));
    return null;
  }
}

function asanaRequestWithPat() {
  const token = process.env.ASANA_PAT;
  return token ? (path, method, body) => adminAsanaRequest(token, path, method, body, 0, 30000) : null;
}

async function addAsanaCycleOptions(labels, options) {
  return addCycleOptions(asanaRequestWithPat(), labels, options, entry => console.warn("[hawley-cycle-planner]", JSON.stringify(entry)));
}

// One-time push of a published plan: set the Cycle field on moved Asana tasks. Afterwards the Asana sync
// owns day-to-day cycle changes again.
async function pushCyclePlanToAsana(versionId, pushes, options) {
  const results = await pushCycleField(asanaRequestWithPat(), pushes, options);
  await recordAsanaPushResults(writePool, versionId, results);
  return results;
}

function summarizePushes(pushes) {
  return {
    total: pushes.length,
    pushed: pushes.filter(push => push.status === "pushed").length,
    failed: pushes.filter(push => push.status === "failed").length
  };
}

async function handleAdminCyclePlannerPreview(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const options = await asanaCycleFieldOptions();
  return buildCyclePreview(pool, body, todayIso(), undefined, { asanaCycleOptions: options ? new Set(options.keys()) : null });
}

async function handleAdminCyclePlannerPublish(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const options = await asanaCycleFieldOptions();
  const result = await publishCyclePlan(writePool, body, {
    today: todayIso(),
    actorEmail: actor?.email || actor?.username || "",
    asanaCycleOptions: options ? new Set(options.keys()) : null
  });
  const optionResult = await addAsanaCycleOptions(result.asanaOptionsToAdd || [], options);
  const pushes = await pushCyclePlanToAsana(result.cyclePlanVersionId, result.asanaPushes, optionResult.options);
  const asanaPush = { ...summarizePushes(pushes), optionsAdded: optionResult.added.length, optionsFailed: optionResult.failed };
  console.log("[hawley-cycle-planner]", JSON.stringify({ action: "publish", ...result, asanaPushes: undefined, asanaPush }));
  // Refresh phase loads and allocations for the new plan; the publish itself is already committed.
  runAdminProjectDownstreamRebuild().catch(error => console.warn("[hawley-cycle-planner]", JSON.stringify({ action: "rebuild_failed", error: error.message })));
  return { ...result, asanaPushes: undefined, asanaOptionsToAdd: undefined, asanaPush };
}

async function teamTaskSettings(db) {
  const settings = (await db.query("select * from hb.team_task_settings where settings_key = 'default'")).rows[0] || {};
  const helpers = (await db.query("select count(*)::int as helpers, count(distinct asana_task_gid)::int as tasks from hb.task_helpers")).rows[0];
  return {
    helpersFieldGid: settings.helpers_field_gid || null,
    trialWorkerEmails: settings.trial_worker_emails || [],
    enabledForAll: Boolean(settings.enabled_for_all),
    helpers: helpers.helpers,
    tasksWithHelpers: helpers.tasks
  };
}

async function handleAdminTeamTasks(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  return teamTaskSettings(pool);
}

async function handleAdminTeamTasksSettings(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  await writePool.query(
    "update hb.team_task_settings set trial_worker_emails = $1::text[], enabled_for_all = $2, updated_by = $3, updated_at = now() where settings_key = 'default'",
    [parseTrialEmails(body.trialWorkerEmails), Boolean(body.enabledForAll), actor?.email || actor?.username || ""]
  );
  return { ok: true, ...(await teamTaskSettings(writePool)) };
}

// Creates (or finds) the workspace "Helpers" People field and adds it to every VIN project with open work.
async function handleAdminTeamTasksSetup(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const token = process.env.ASANA_PAT;
  if (!token) throw actionError("Asana is not configured.", 503);
  let fieldGid = (await teamTaskSettings(writePool)).helpersFieldGid;
  if (!fieldGid) {
    let offset = "";
    do {
      const page = await fetch(`https://app.asana.com/api/1.0/workspaces/${ADMIN_ASANA_WORKSPACE_GID}/custom_fields?opt_fields=name,resource_subtype&limit=100${offset ? `&offset=${offset}` : ""}`, { headers: { Authorization: `Bearer ${token}` } });
      if (!page.ok) throw actionError(`Asana custom field list failed (${page.status}).`, page.status);
      const json = await page.json();
      fieldGid = (json.data || []).find(field => field.name === "Helpers" && field.resource_subtype === "people")?.gid || fieldGid;
      offset = json.next_page?.offset || "";
    } while (!fieldGid && offset);
    if (!fieldGid) {
      const created = await adminAsanaRequest(token, "/custom_fields", "POST", {
        workspace: ADMIN_ASANA_WORKSPACE_GID,
        name: "Helpers",
        resource_subtype: "people",
        description: "People helping on this task. The assignee stays responsible; helpers log their own time in Hawley."
      }, 0, 15000);
      fieldGid = created.gid;
    }
    await writePool.query("update hb.team_task_settings set helpers_field_gid = $1, updated_by = $2, updated_at = now() where settings_key = 'default'", [fieldGid, actor?.email || ""]);
  }
  const projects = (await pool.query(
    `select distinct asana_project_gid from hb.rev1_task_instances
      where asana_project_gid is not null and (asana_portfolio_name ilike 'VINs%' or asana_portfolio_name ilike 'Fabrication%' or asana_portfolio_name ilike 'Frames%' or asana_portfolio_name ilike 'CNC%')
        and not coalesce(task_completed, false)`
  )).rows.map(row => row.asana_project_gid);
  let attached = 0;
  const failed = [];
  for (const projectGid of projects) {
    try {
      await adminAsanaRequest(token, `/projects/${projectGid}/addCustomFieldSetting`, "POST", { custom_field: fieldGid, is_important: true }, 0, 15000);
      attached += 1;
    } catch (error) {
      if (/already/i.test(error.message)) attached += 1;
      else failed.push(projectGid);
    }
  }
  console.log("[hawley-team-tasks]", JSON.stringify({ action: "setup", fieldGid, projects: projects.length, attached, failed }));
  return { ok: true, helpersFieldGid: fieldGid, projects: projects.length, attached, failed };
}

// Phase-by-phase release pilot (ramp step 4). A pilot VIN's Asana project starts with Phase A1; each next phase is
// released into the same project before its cycle, by running Project Creator for that one phase. Manual during
// the pilot: the Releases tab shows what is due and has "Release now". Fabrication projects are not part of this.
function phaseReleaseScheduleRows(allScheduleRows, vin) {
  const byPhase = new Map();
  for (const row of allScheduleRows) {
    if (projectCreatorVinNumber(row.vin) !== vin) continue;
    const phase = projectCreatorPhaseName(row);
    const current = byPhase.get(phase);
    if (phase && (!current || String(row.start_date || "") < String(current.start_date || ""))) {
      byPhase.set(phase, { phase_name: phase, production_record_id: row.production_record_id, cycle_label: projectCreatorScheduleCycleLabel(row), start_date: row.start_date });
    }
  }
  return [...byPhase.values()];
}

async function phaseReleaseRows(client, vin) {
  return (await client.query(
    `select r.*, run.status as run_status, run.asana_project_gid as run_project_gid, run.error_message
       from hb.phase_releases r
       left join hb.project_creation_runs run on run.project_creation_run_id::text = r.project_creation_run_id
      where r.vin = $1`,
    [String(vin)]
  )).rows;
}

// Workflow definition (hb.workflow_stages / hb.workflow_gates, issue 49): stages, their phases and projects, and
// the gates between them. Read on each use so Admin edits apply immediately.
async function workflowDefinition(client = pool) {
  const [stages, gates] = await Promise.all([
    client.query("select * from hb.workflow_stages order by sort_order, stage_key"),
    client.query("select * from hb.workflow_gates order by gate_key")
  ]);
  return {
    stages: stages.rows,
    gates: gates.rows,
    stage: key => stages.rows.find(row => row.stage_key === key) || null,
    gate: key => gates.rows.find(row => row.gate_key === key) || null
  };
}

// Phases and work areas: comma or line separated. Checklist items: one per line (they may contain commas).
function cleanList(value, separator = /[\n,]+/) {
  const list = Array.isArray(value) ? value : String(value || "").split(separator);
  return [...new Set(list.map(item => String(item).trim()).filter(Boolean))];
}

async function handleAdminWorkflowStage(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const key = String(body.stageKey || "").trim();
  const current = (await pool.query("select * from hb.workflow_stages where stage_key = $1", [key])).rows[0];
  if (!current) throw actionError(`Unknown stage ${key}.`, 404);
  const pattern = String(body.projectNamePattern ?? current.project_name_pattern).trim();
  // From which cycle the stage's work areas (Frame-A/B) leave the Fabrication project for this stage's project.
  const startsFromCycle = String(body.startsFromCycle ?? current.starts_from_cycle ?? "").trim().toUpperCase();
  if (startsFromCycle && !/^C\d+\.\d{2}$/.test(startsFromCycle)) throw actionError("Start cycle must look like C21.26.", 400);
  if (current.project_scope === "cycle" && pattern && !pattern.includes("{cycle}")) throw actionError("A per-cycle project name must include {cycle}.", 400);
  await writePool.query(
    `update hb.workflow_stages set phases = $2, work_areas = $3, project_name_pattern = $4, active = $5, notes = $6, updated_by = $7,
            starts_from_cycle = $8, updated_at = now()
      where stage_key = $1`,
    [key, cleanList(body.phases ?? current.phases), cleanList(body.workAreas ?? current.work_areas), pattern,
      body.active === undefined ? current.active : body.active === true, String(body.notes ?? current.notes), actor?.email || "", startsFromCycle]
  );
  console.log("[hawley-workflow]", JSON.stringify({ action: "stage", key, startsFromCycle, actor: actor?.email || "" }));
  return { ok: true, workflow: await workflowDefinition(writePool) };
}

async function handleAdminWorkflowGate(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const key = String(body.gateKey || "").trim();
  const current = (await pool.query("select * from hb.workflow_gates where gate_key = $1", [key])).rows[0];
  if (!current) throw actionError(`Unknown gate ${key}.`, 404);
  await writePool.query(
    `update hb.workflow_gates set checklist = $2, active = $3, notes = $4, auto_pass = $6, updated_by = $5, updated_at = now() where gate_key = $1`,
    [key, cleanList(body.checklist ?? current.checklist, /\n+/), body.active === undefined ? current.active : body.active === true,
      String(body.notes ?? current.notes), actor?.email || "", body.autoPass === undefined ? current.auto_pass : body.autoPass === true]
  );
  console.log("[hawley-workflow]", JSON.stringify({ action: "gate", key, actor: actor?.email || "" }));
  return { ok: true, workflow: await workflowDefinition(writePool) };
}

// Department cycle projects for work areas taken out of the Fabrication project: Frames (Frame-A/B -> FR21.26) and
// CNC (CNC-A/B -> CNC21.26). From each stage's start cycle on, its work areas leave the Fabrication project and are
// released into the stage's own per-cycle project; earlier cycles keep them in Fabrication.
const STAGE_WORK = Object.freeze({
  frames: { projects: "hb.frames_projects", releases: "hb.frames_work_releases", label: "Frame", fallbackPattern: "FR{cycle}" },
  cnc: { projects: "hb.cnc_projects", releases: "hb.cnc_work_releases", label: "CNC", fallbackPattern: "CNC{cycle}" }
});

function stageWorkTables(stageKey) {
  const tables = STAGE_WORK[stageKey];
  if (!tables) throw actionError(`Unknown department ${stageKey}.`, 404);
  return tables;
}

async function stageWorkAreasForCycle(stageKey, cycle, client = pool, workflow = null) {
  const stage = (workflow || await workflowDefinition(client)).stage(stageKey);
  if (!stage?.active || !stage.starts_from_cycle || !(stage.work_areas || []).length) return [];
  const start = cycleOrder(stage.starts_from_cycle);
  const order = cycleOrder(cycle);
  return start && order && order >= start ? stage.work_areas : [];
}

// Work areas the Fabrication project leaves out for a cycle (all departments that have taken theirs over).
async function fabricationExcludedAreas(cycle, client = pool) {
  const workflow = await workflowDefinition(client);
  const areas = [];
  for (const stageKey of Object.keys(STAGE_WORK)) areas.push(...await stageWorkAreasForCycle(stageKey, cycle, client, workflow));
  return areas;
}

async function stageWorkReleaseRows(stageKey, client = pool) {
  return (await client.query(
    `select r.*, run.status as run_status, run.error_message
       from ${stageWorkTables(stageKey).releases} r
       left join hb.project_creation_runs run on run.project_creation_run_id::text = r.project_creation_run_id`
  )).rows;
}

async function stageWorkPlan(stageKey, { client = pool } = {}) {
  const tables = stageWorkTables(stageKey);
  const [scheduleData, releases, settings, workflow] = await Promise.all([
    adminProjectCreatorScheduleData("Fabrication", {}),
    stageWorkReleaseRows(stageKey, client),
    releaseSettings(client),
    workflowDefinition(client)
  ]);
  const stage = workflow.stage(stageKey);
  const cycles = [];
  for (const cycle of scheduleData.cycles) {
    const areas = await stageWorkAreasForCycle(stageKey, cycle, client, workflow);
    if (areas.length && scheduleData.allScheduleRows.some(row => projectCreatorScheduleMatchesCycle(row, cycle) && areas.includes(projectCreatorPhaseName(row)))) cycles.push(cycle);
  }
  return {
    stage,
    cycles,
    workAreas: stage?.work_areas || [],
    plan: fabricationReleasePlan(cycles, releases, {
      today: todayIso(),
      leadWorkingDays: settings.fabricationLeadWorkingDays,
      projectNameFor: cycle => stageProjectName(stage?.project_name_pattern || tables.fallbackPattern, { cycleLabel: cycle.cycle_key })
    }),
    lastError: releases.find(row => row.run_status === "failed")?.error_message || ""
  };
}

async function releaseStageWorkCycle({ stageKey, cycleKey, actorEmail = "" }) {
  const token = requireReleaseWrites();
  const tables = stageWorkTables(stageKey);
  const { stage, cycles, plan, workAreas } = await stageWorkPlan(stageKey, { client: writePool });
  const item = plan.find(row => row.cycleKey === cycleKey);
  const cycle = cycles.find(row => row.cycle_key === cycleKey);
  if (!item || !cycle) throw actionError(`Cycle ${cycleKey} has no upcoming ${stage?.name || stageKey} work.`, 404);
  if (!item.canRelease) throw actionError(`${tables.label} work for ${item.projectName} is ${item.status}.`, 409);
  const scheduleData = await adminProjectCreatorScheduleData("Fabrication", cycleIdentity({
    cycleRecordId: cycle.cycle_record_id,
    cycleNumber: cycle.cycle_number,
    cycleYear: cycle.cycle_year,
    cycleLabel: cycle.cycle_key
  }));
  if (scheduleData.selectedCycle?.cycle_key !== cycleKey) throw actionError(`Could not select cycle ${cycleKey}.`, 409);
  const preview = await adminProjectCreatorPreview({
    projectType: "Fabrication",
    cycleNumber: Number(scheduleData.selectedCycle?.cycle_number || 0) || null,
    selectedCycle: scheduleData.selectedCycle,
    selectedVin: null,
    projectName: item.projectName,
    allScheduleRows: scheduleData.allScheduleRows,
    selectedCycleRows: scheduleData.selectedCycleRows,
    phaseNames: workAreas
  });
  if (!preview?.tasks?.length) throw actionError(`No ${workAreas.join("/")} tasks for ${cycleKey}.`, 409, { skipped: preview?.skipped || {} });
  preview.portfolioType = stage.portfolio;
  const previous = (await stageWorkReleaseRows(stageKey, writePool)).find(row => row.cycle_key === cycleKey);
  const runId = previous?.project_creation_run_id || crypto.randomUUID();
  if (previous) {
    await writePool.query("update hb.project_creation_runs set status = 'started', error_message = null, completed_at = null where project_creation_run_id::text = $1", [runId]);
  } else {
    if (preview.existingSyncedTasks || preview.existingLegacyTasks || preview.existingNativePendingTasks) throw actionError(`${tables.label} work for ${cycleKey} already has tasks.`, 409);
    await insertAdminProjectCreationRows(preview, runId, item.projectName, { email: actorEmail }, { cycleKey, stageWorkRelease: stageKey });
    await writePool.query(
      `insert into ${tables.releases} (cycle_key, project_name, project_creation_run_id, task_count, released_by) values ($1, $2, $3, $4, $5)`,
      [cycleKey, item.projectName, runId, preview.tasks.length, actorEmail]
    );
  }
  // The stage's project for the cycle (for Frames, the one holding pilot VINs' A1/A2), created here if missing.
  const existingProjectGid = (await writePool.query(`select asana_project_gid from ${tables.projects} where cycle_label = $1`, [cycleKey])).rows[0]?.asana_project_gid
    || (await writePool.query("select asana_project_gid from hb.project_creation_runs where project_creation_run_id::text = $1", [runId])).rows[0]?.asana_project_gid
    || "";
  console.log("[hawley-stage-work]", JSON.stringify({ action: previous ? "retry" : "release", stageKey, cycleKey, projectName: item.projectName, runId, tasks: preview.tasks.length, existingProjectGid, actor: actorEmail }));
  const done = runAdminProjectCreation({ token, preview, projectName: item.projectName, projectType: stage.portfolio, runId, existingProjectGid })
    .catch(() => {})
    .finally(() => writePool.query(
      `insert into ${tables.projects} (cycle_label, project_name, asana_project_gid)
       select $1, $2, nullif(run.asana_project_gid, '') from hb.project_creation_runs run where run.project_creation_run_id::text = $3
       on conflict (cycle_label) do update set asana_project_gid = coalesce(${tables.projects}.asana_project_gid, excluded.asana_project_gid)`,
      [cycleKey, item.projectName, runId]
    ).catch(() => {}));
  return {
    done,
    result: { ok: true, queued: true, stageKey, cycleKey, tasks: preview.tasks.length, message: `Adding ${preview.tasks.length} ${workAreas.join("/")} tasks to ${item.projectName}. Reload in a minute to see them.` }
  };
}

async function handleAdminStageWorkRelease(req, stageKeyOverride = "") {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  return (await releaseStageWorkCycle({
    stageKey: stageKeyOverride || String(body.stageKey || "").trim(),
    cycleKey: String(body.cycleKey || "").trim(),
    actorEmail: actor?.email || ""
  })).result;
}

async function framesGateRow(client, vin) {
  return (await client.query("select * from hb.vin_gates where vin = $1 and gate = 'frames'", [String(vin)])).rows[0] || null;
}

// A1/A2 tasks of a VIN's Frames releases (by their Project Creator run).
async function framesStageTasks(client, releases) {
  const runIds = releases.filter(row => row.target === "frames").map(row => row.project_creation_run_id);
  if (!runIds.length) return [];
  return (await client.query(
    `select rev1_task_instance_id, asana_task_gid, parent_asana_task_gid, coalesce(task_completed, false) as completed,
            fields_json ->> 'projectCreationRunId' as run_id
       from hb.rev1_task_instances
      where fields_json ->> 'projectCreationRunId' = any($1::text[])`,
    [runIds]
  )).rows;
}

async function pilotPlan(client, pilot, allScheduleRows) {
  const vin = Number(pilot.vin);
  const [releases, gate, workflow] = await Promise.all([phaseReleaseRows(client, vin), framesGateRow(client, vin), workflowDefinition(client)]);
  const framesDefinition = workflow.stage("frames");
  const gateDefinition = workflow.gate("frames");
  const framesStage = pilot.frames_stage !== false && Boolean(framesDefinition?.active) && Boolean(gateDefinition?.active);
  const plan = releasePlan(phaseReleaseScheduleRows(allScheduleRows, vin), releases, {
    today: todayIso(),
    leadWorkingDays: pilot.lead_working_days,
    framesStage,
    framesGatePassed: gate?.status === "passed" || gate?.status === "passing",
    framesPhases: framesDefinition?.phases?.length ? framesDefinition.phases : undefined,
    framesProjectPattern: framesDefinition?.project_name_pattern || undefined
  });
  const tasks = framesStage ? await framesStageTasks(client, releases) : [];
  const framesGate = framesStage
    ? { ...framesGateStatus(plan, { total: tasks.length, complete: tasks.filter(row => row.completed).length, gate, checklist: gateDefinition?.checklist || [] }),
      autoPass: Boolean(gateDefinition?.auto_pass) && !(gateDefinition?.checklist || []).length }
    : null;
  const vinProjectGid = pilot.asana_project_gid
    || releases.find(row => row.target !== "frames" && row.run_project_gid)?.run_project_gid
    || "";
  return { vin, releases, gate, plan, framesStage, framesGate, tasks, vinProjectGid };
}

async function handleAdminReleases(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const today = todayIso();
  const [scheduleData, pilotsResult, taskCounts] = await Promise.all([
    adminProjectCreatorScheduleData("VIN", {}),
    pool.query("select * from hb.release_pilots order by vin::int"),
    pool.query("select vin::text as vin, count(*)::int as tasks from hb.rev1_task_instances where vin is not null group by 1")
  ]);
  const tasksByVin = new Map(taskCounts.rows.map(row => [row.vin, row.tasks]));
  const modelByVin = new Map((await pool.query("select vin::text as vin, model_type_names from hb.vins where vin is not null")).rows
    .map(row => [row.vin, String(projectCreatorArray(row.model_type_names)[0] || "").trim()]));
  const pilots = [];
  const framesProjects = new Map((await pool.query("select * from hb.frames_projects")).rows.map(row => [row.cycle_label, row]));
  for (const pilot of pilotsResult.rows) {
    const { vin, releases, plan, framesStage, framesGate, vinProjectGid } = await pilotPlan(pool, pilot, scheduleData.allScheduleRows);
    pilots.push({
      vin,
      leadWorkingDays: pilot.lead_working_days,
      asanaProjectGid: vinProjectGid,
      framesStage,
      framesGate,
      enrolledBy: pilot.enrolled_by,
      enrolledAt: pilot.enrolled_at,
      suggestedProjectName: modelByVin.get(String(vin)) ? `${vin} - ${modelByVin.get(String(vin))}` : `${vin} - `,
      plan: plan.map(row => ({ ...row, projectGid: row.target === "frames" ? framesProjects.get(row.cycleLabel)?.asana_project_gid || "" : vinProjectGid })),
      lastError: releases.find(row => row.run_status === "failed")?.error_message || ""
    });
  }
  const enrolled = new Set(pilotsResult.rows.map(row => String(row.vin)));
  const candidates = scheduleData.vinChoices
    .filter(choice => !enrolled.has(String(choice.vin)) && !tasksByVin.get(String(choice.vin)) && String(choice.lastEndDate || "") >= today)
    .slice(0, 8)
    .map(choice => {
      const first = phaseReleaseScheduleRows(scheduleData.allScheduleRows, choice.vin)
        .sort((a, b) => String(a.start_date).localeCompare(String(b.start_date)))[0];
      return { vin: choice.vin, firstPhase: first?.phase_name || "", firstCycle: first?.cycle_label || "", firstCycleStart: first?.start_date || "" };
    });
  let fabrication;
  try {
    const { plan, lastError } = await fabricationPlan();
    fabrication = { plan, lastError };
  } catch (error) {
    fabrication = { plan: [], lastError: error.message || String(error) };
  }
  const stageWork = {};
  for (const stageKey of Object.keys(STAGE_WORK)) {
    try {
      const { plan, lastError, workAreas, stage } = await stageWorkPlan(stageKey);
      const projects = new Map((await pool.query(`select * from ${STAGE_WORK[stageKey].projects}`)).rows.map(row => [row.cycle_label, row.asana_project_gid]));
      stageWork[stageKey] = {
        name: stage?.name || stageKey,
        portfolio: stage?.portfolio || "",
        active: Boolean(stage?.active),
        startsFromCycle: stage?.starts_from_cycle || "",
        plan: plan.map(row => ({ ...row, projectGid: projects.get(row.cycleKey) || "" })),
        lastError,
        workAreas
      };
    } catch (error) {
      stageWork[stageKey] = { name: stageKey, plan: [], lastError: error.message || String(error), workAreas: [] };
    }
  }
  const workflow = await workflowDefinition();
  return {
    today,
    createEnabled: ADMIN_PROJECT_CREATE_ENABLED,
    workflow: { stages: workflow.stages, gates: workflow.gates },
    settings: await releaseSettings(),
    autoRelease: { ...autoReleaseState, intervalMinutes: Math.round(AUTO_RELEASE_INTERVAL_MS / 60000) },
    pilots,
    candidates,
    fabrication,
    stageWork
  };
}

async function handleAdminReleasePilot(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const vin = projectCreatorVinNumber(body.vin);
  if (vin === null) throw actionError("Choose a VIN.", 400);
  if (body.remove === true) {
    if ((await pool.query("select 1 from hb.phase_releases where vin = $1", [String(vin)])).rowCount) {
      throw actionError(`VIN ${vin} already has released phases; it stays in the pilot.`, 409);
    }
    await writePool.query("delete from hb.release_pilots where vin = $1", [String(vin)]);
    console.log("[hawley-phase-release]", JSON.stringify({ action: "remove", vin, actor: actor?.email || "" }));
    return { ok: true, removed: vin };
  }
  const lead = Math.round(Number(body.leadWorkingDays ?? 2));
  if (!Number.isFinite(lead) || lead < 0 || lead > 20) throw actionError("Lead time must be 0 to 20 working days.", 400);
  const existing = (await pool.query("select 1 from hb.release_pilots where vin = $1", [String(vin)])).rowCount;
  if (!existing) {
    const tasks = (await pool.query("select count(*)::int as n from hb.rev1_task_instances where vin::text = $1", [String(vin)])).rows[0].n;
    if (tasks) throw actionError(`VIN ${vin} already has ${tasks} tasks; the pilot needs a VIN with no project yet.`, 409);
    const scheduleData = await adminProjectCreatorScheduleData("VIN", {});
    if (!phaseReleaseScheduleRows(scheduleData.allScheduleRows, vin).length) throw actionError(`VIN ${vin} has no production schedule rows.`, 409);
  }
  await writePool.query(
    `insert into hb.release_pilots (vin, lead_working_days, enrolled_by) values ($1, $2, $3)
     on conflict (vin) do update set lead_working_days = excluded.lead_working_days`,
    [String(vin), lead, actor?.email || ""]
  );
  console.log("[hawley-phase-release]", JSON.stringify({ action: existing ? "lead_time" : "enroll", vin, lead, actor: actor?.email || "" }));
  return { ok: true, vin, leadWorkingDays: lead };
}

function requireReleaseWrites() {
  if (!ADMIN_PROJECT_CREATE_ENABLED) throw actionError("Project creation is in preview mode (HAWLEY_ADMIN_PROJECT_CREATE_ENABLED).", 409);
  const token = process.env.ASANA_PAT;
  if (!token) throw actionError("ASANA_PAT is not configured.", 503);
  return token;
}

// Release one pilot VIN phase: Project Creator for that phase only, into the VIN's project (the first release
// creates it). Used by "Release now" and by the automatic release.
async function releaseVinPhase({ vin, phase, projectName: requestedName = "", actorEmail = "" }) {
  const token = requireReleaseWrites();
  const pilot = (await pool.query("select * from hb.release_pilots where vin = $1", [String(vin)])).rows[0];
  if (!pilot) throw actionError(`VIN ${vin} is not in the release pilot.`, 404);

  const scheduleData = await adminProjectCreatorScheduleData("VIN", {});
  const { releases, plan, vinProjectGid } = await pilotPlan(writePool, pilot, scheduleData.allScheduleRows);
  const item = plan.find(row => row.phase === phase);
  if (!item) throw actionError(`VIN ${vin} has no Phase ${phase} in the production schedule.`, 404);
  if (!item.canRelease) {
    const why = item.status === "waiting" ? " for the earlier phase" : item.status === "gate" ? " for the Frames gate" : "";
    throw actionError(`Phase ${phase} is ${item.status === "gate" ? "waiting" : item.status}${why}.`, 409);
  }
  const toFrames = item.target === "frames";

  const preview = await adminProjectCreatorPreview({
    projectType: "VIN",
    selectedVin: vin,
    selectedCycle: scheduleData.selectedCycle,
    allScheduleRows: scheduleData.allScheduleRows,
    selectedCycleRows: scheduleData.selectedCycleRows,
    phaseNames: [phase]
  });
  if (!preview?.tasks?.length) throw actionError(`No template tasks match VIN ${vin} Phase ${phase}.`, 409, { skipped: preview?.skipped || {} });
  // Same naming as existing VIN projects ("334 - Endless Highways 1.2"); only used when the first release creates it.
  const modelName = String(preview.tasks[0]?.vinModelTypes?.[0] || "").trim();
  const projectName = toFrames ? item.projectName : String(requestedName || "").trim()
    || (modelName ? `${vin} - ${modelName}` : adminProjectNameForPreview("VIN", { vin }));
  if (toFrames) {
    // Frames project for the cycle, shared by VINs: put this VIN's tasks in their own sections.
    preview.portfolioType = "Frames";
    preview.tasks = preview.tasks.map(task => ({ ...task, asanaSection: `VIN ${vin} - ${task.asanaSection || task.phaseLabel || phase}` }));
  }
  const previous = releases.find(row => row.phase_name === phase);
  const runId = previous?.project_creation_run_id || crypto.randomUUID();
  if (previous) {
    await writePool.query(
      "update hb.project_creation_runs set status = 'started', error_message = null, completed_at = null where project_creation_run_id::text = $1",
      [runId]
    );
  } else {
    if (preview.existingSyncedTasks || preview.existingLegacyTasks) throw actionError(`VIN ${vin} Phase ${phase} already has tasks.`, 409);
    await insertAdminProjectCreationRows(preview, runId, projectName, { email: actorEmail }, { vin, phase, phaseRelease: true });
    await writePool.query(
      `insert into hb.phase_releases (vin, phase_name, production_record_id, cycle_label, project_creation_run_id, task_count, released_by, target)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [String(vin), phase, item.productionRecordId, item.cycleLabel, runId, preview.tasks.length, actorEmail, item.target]
    );
  }
  // A retried first release may already have created the project; reuse it rather than making a second one.
  const runProjectGid = previous
    ? (await writePool.query("select asana_project_gid from hb.project_creation_runs where project_creation_run_id::text = $1", [runId])).rows[0]?.asana_project_gid || ""
    : "";
  const existingProjectGid = toFrames
    ? (await writePool.query("select asana_project_gid from hb.frames_projects where cycle_label = $1", [item.cycleLabel])).rows[0]?.asana_project_gid || runProjectGid
    : vinProjectGid || runProjectGid;
  console.log("[hawley-phase-release]", JSON.stringify({ action: previous ? "retry" : "release", vin, phase, runId, tasks: preview.tasks.length, existingProjectGid, actor: actorEmail }));
  const done = runAdminProjectCreation({ token, preview, projectName, projectType: toFrames ? "Frames" : "VIN", runId, existingProjectGid })
    .catch(() => {
      // runAdminProjectCreation records the failure on the run; the Releases tab shows it with Retry.
    })
    .finally(() => (toFrames
      ? writePool.query(
        `insert into hb.frames_projects (cycle_label, project_name, asana_project_gid)
         select $1, $2, nullif(run.asana_project_gid, '') from hb.project_creation_runs run where run.project_creation_run_id::text = $3
         on conflict (cycle_label) do update set asana_project_gid = coalesce(hb.frames_projects.asana_project_gid, excluded.asana_project_gid)`,
        [item.cycleLabel, projectName, runId]
      )
      : writePool.query(
        `update hb.release_pilots p set asana_project_gid = run.asana_project_gid
           from hb.project_creation_runs run
          where p.vin = $1 and p.asana_project_gid is null and run.project_creation_run_id::text = $2
            and nullif(run.asana_project_gid, '') is not null`,
        [String(vin), runId]
      )).catch(() => {}));
  return {
    done,
    result: {
      ok: true,
      queued: true,
      vin,
      phase,
      tasks: preview.tasks.length,
      message: `Releasing VIN ${vin} Phase ${phase} (${preview.tasks.length} tasks) to ${existingProjectGid ? `${toFrames ? projectName : "its Asana project"}` : `a new Asana project "${projectName}"`}. Reload in a minute to see it.`
    }
  };
}

// Frames gate: when every A1/A2 task of a pilot VIN is complete, an admin passes the gate. Hawley releases the next
// phase (B) into the VIN project, then moves the A1/A2 tasks from the Frames project into it. Frame-A/B work stays
// in Frames. Every step is safe to repeat, so a failed gate can simply be passed again.
async function passFramesGate({ vin, actorEmail }) {
  const started = (await writePool.query("select result from hb.vin_gates where vin = $1 and gate = 'frames'", [String(vin)])).rows[0]?.result || {};
  const result = { checklist: started.checklist || [], override: Boolean(started.override), reason: started.reason || "", openTasks: started.openTasks || 0, automatic: Boolean(started.automatic), nextPhase: null, moved: 0, failed: [] };
  try {
    const token = requireReleaseWrites();
    const scheduleData = await adminProjectCreatorScheduleData("VIN", {});
    const pilot = (await writePool.query("select * from hb.release_pilots where vin = $1", [String(vin)])).rows[0];
    let state = await pilotPlan(writePool, pilot, scheduleData.allScheduleRows);
    const next = state.plan.find(row => row.target === "vin");
    if (next && next.status !== "released") {
      result.nextPhase = next.phase;
      const { done } = await releaseVinPhase({ vin, phase: next.phase, actorEmail });
      await done;
      state = await pilotPlan(writePool, { ...pilot, ...(await writePool.query("select * from hb.release_pilots where vin = $1", [String(vin)])).rows[0] }, scheduleData.allScheduleRows);
      if (state.plan.find(row => row.phase === next.phase)?.status !== "released") {
        throw new Error(`Phase ${next.phase} did not finish releasing into the VIN project.`);
      }
    }
    const vinProjectGid = state.vinProjectGid;
    if (!vinProjectGid) throw new Error("The VIN project does not exist yet.");

    const framesGidByCycle = new Map((await writePool.query("select cycle_label, asana_project_gid from hb.frames_projects")).rows
      .map(row => [row.cycle_label, row.asana_project_gid]));
    const releaseByRun = new Map(state.releases.map(row => [row.project_creation_run_id, row]));
    const sectionByName = new Map((await adminProjectSections(token, vinProjectGid) || [])
      .map(section => [projectCreatorNormalizeKey(section.name), section.gid]));
    // Subtasks move with their parent, so only root tasks are moved.
    for (const task of state.tasks.filter(row => row.asana_task_gid && !row.parent_asana_task_gid)) {
      const release = releaseByRun.get(task.run_id);
      const sectionName = release?.phase_name || "A1";
      try {
        let sectionGid = sectionByName.get(projectCreatorNormalizeKey(sectionName));
        if (!sectionGid) {
          sectionGid = (await adminCreateAsanaSection(token, vinProjectGid, sectionName)).gid;
          sectionByName.set(projectCreatorNormalizeKey(sectionName), sectionGid);
        }
        await adminAsanaRequest(token, `/tasks/${task.asana_task_gid}/addProject`, "POST", { project: vinProjectGid, section: sectionGid });
        const framesGid = framesGidByCycle.get(release?.cycle_label);
        if (framesGid) await adminAsanaRequest(token, `/tasks/${task.asana_task_gid}/removeProject`, "POST", { project: framesGid });
        result.moved += 1;
      } catch (error) {
        result.failed.push({ asanaTaskGid: task.asana_task_gid, error: error.message || String(error) });
      }
    }
    if (result.failed.length) throw new Error(`${result.failed.length} of ${result.failed.length + result.moved} A1/A2 tasks could not be moved; pass the gate again to retry.`);
    await runAdminProjectAsanaMirrorSync("VIN", vinProjectGid).catch(() => {});
    await writePool.query("update hb.vin_gates set status = 'passed', result = $2 where vin = $1 and gate = 'frames'", [String(vin), JSON.stringify(result)]);
    console.log("[hawley-frames-gate]", JSON.stringify({ action: "passed", vin, ...result, actor: actorEmail }));
  } catch (error) {
    const failure = { ...result, error: error.message || String(error) };
    await writePool.query("update hb.vin_gates set status = 'failed', result = $2 where vin = $1 and gate = 'frames'", [String(vin), JSON.stringify(failure)]).catch(() => {});
    console.error("[hawley-frames-gate]", JSON.stringify({ action: "failed", vin, ...failure, actor: actorEmail }));
  }
}

// Start a Frames gate pass: normal (all A1/A2 tasks complete, every check ticked), automatic (same, by the
// background job when the gate passes automatically and has no checks), or an admin override with a reason
// (passes with tasks still open). The pass itself runs in passFramesGate.
async function startFramesGatePass({ vin, actorEmail = "", checked = [], override = false, reason = "", automatic = false }) {
  requireReleaseWrites();
  const pilot = (await writePool.query("select * from hb.release_pilots where vin = $1", [String(vin)])).rows[0];
  if (!pilot) throw actionError(`VIN ${vin} is not in the release pilot.`, 404);
  const scheduleData = await adminProjectCreatorScheduleData("VIN", {});
  const { framesGate } = await pilotPlan(writePool, pilot, scheduleData.allScheduleRows);
  if (!framesGate) throw actionError(`VIN ${vin} does not use the Frames stage.`, 409);
  if (framesGate.status === "passed") throw actionError(`VIN ${vin} already passed the Frames gate.`, 409);
  if (framesGate.status === "passing") throw actionError(`VIN ${vin} is passing the Frames gate now.`, 409);
  if (!framesGate.released) throw actionError("Release Phase A1 and A2 before passing the Frames gate.", 409);
  const missing = framesGate.checklist.filter(item => !checked.includes(item));
  if (missing.length) throw actionError(`Tick every gate check first: ${missing.join("; ")}.`, 409);
  const openTasks = framesGate.total - framesGate.complete;
  if (override) {
    if (!String(reason || "").trim()) throw actionError("Give a reason for passing the Frames gate with work still open.", 400);
  } else if (!framesGate.canPass) {
    throw actionError(`${framesGate.complete} of ${framesGate.total} A1/A2 tasks are complete.`, 409);
  }
  const start = { checklist: framesGate.checklist, override: Boolean(override), reason: String(reason || "").trim(), openTasks, automatic: Boolean(automatic) };
  await writePool.query(
    `insert into hb.vin_gates (vin, gate, status, passed_by, passed_at, result) values ($1, 'frames', 'passing', $2, now(), $3)
     on conflict (vin, gate) do update set status = 'passing', passed_by = excluded.passed_by, passed_at = now(), result = excluded.result`,
    [String(vin), actorEmail, JSON.stringify(start)]
  );
  console.log("[hawley-frames-gate]", JSON.stringify({ action: automatic ? "auto_pass" : override ? "override" : "pass", vin, tasks: framesGate.total, openTasks, reason: start.reason, actor: actorEmail }));
  return { framesGate, done: passFramesGate({ vin, actorEmail }) };
}

async function handleAdminFramesGate(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const vin = projectCreatorVinNumber(body.vin);
  const { framesGate } = await startFramesGatePass({
    vin,
    actorEmail: actor?.email || "",
    checked: cleanList(body.checked, /\n+/),
    override: body.override === true,
    reason: body.reason
  });
  return { ok: true, queued: true, vin, message: `Passing the Frames gate for VIN ${vin}: releasing the next phase into the VIN project and moving ${framesGate.total} A1/A2 tasks there. Reload in a minute.` };
}

async function handleAdminPhaseRelease(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const { result } = await releaseVinPhase({
    vin: projectCreatorVinNumber(body.vin),
    phase: String(body.phase || "").trim(),
    projectName: body.projectName,
    actorEmail: actor?.email || ""
  });
  return result;
}

// Fabrication cycle projects (F21.26, ...) stay full copies per cycle; this only times their creation.
async function releaseSettings(client = pool) {
  const row = (await client.query("select * from hb.release_settings where settings_key = 'default'")).rows[0] || {};
  return {
    autoVinPhases: Boolean(row.auto_vin_phases),
    autoFabrication: Boolean(row.auto_fabrication),
    fabricationLeadWorkingDays: Number(row.fabrication_lead_working_days ?? 2),
    updatedBy: row.updated_by || "",
    updatedAt: row.updated_at || null
  };
}

function fabricationProjectNameFor(cycle) {
  return adminProjectNameForPreview("Fabrication", {
    cycleRecordId: cycle.cycle_record_id,
    cycleNumber: cycle.cycle_number,
    cycleYear: cycle.cycle_year,
    cycleKey: cycle.cycle_key
  });
}

// Project names already in the Fabrication portfolio, whether made by Hawley or by hand in Asana.
async function existingFabricationProjectNames(token) {
  const names = new Set((await pool.query(
    `select distinct asana_project_name as name from hb.rev1_task_instances where asana_portfolio_name ilike 'Fabrication%' and asana_project_name is not null
     union select project_name from hb.project_creation_runs where project_type = 'Fabrication' and status <> 'failed'`
  )).rows.map(row => String(row.name || "").trim()));
  if (token) {
    let offset = "";
    do {
      const page = await fetch(`https://app.asana.com/api/1.0/portfolios/${ADMIN_PROJECT_PORTFOLIOS.Fabrication}/items?opt_fields=name&limit=100${offset ? `&offset=${offset}` : ""}`, { headers: { Authorization: `Bearer ${token}` } });
      if (!page.ok) throw actionError(`Asana Fabrication portfolio read failed (${page.status}).`, 502);
      const json = await page.json();
      for (const item of json.data || []) names.add(String(item.name || "").trim());
      offset = json.next_page?.offset || "";
    } while (offset);
  }
  return names;
}

async function fabricationReleaseRows(client = pool) {
  return (await client.query(
    `select r.*, run.status as run_status, run.error_message
       from hb.fabrication_releases r
       left join hb.project_creation_runs run on run.project_creation_run_id::text = r.project_creation_run_id`
  )).rows;
}

async function fabricationPlan({ token = process.env.ASANA_PAT, client = pool } = {}) {
  const [scheduleData, releases, settings] = await Promise.all([
    adminProjectCreatorScheduleData("Fabrication", {}),
    fabricationReleaseRows(client),
    releaseSettings(client)
  ]);
  const cycles = scheduleData.cycles.filter(cycle => scheduleData.allScheduleRows.some(row =>
    projectCreatorScheduleMatchesCycle(row, cycle) && projectCreatorScheduleIsFabrication(row)));
  const existingProjectNames = await existingFabricationProjectNames(token);
  return {
    scheduleData,
    cycles,
    plan: fabricationReleasePlan(cycles, releases, {
      today: todayIso(),
      leadWorkingDays: settings.fabricationLeadWorkingDays,
      existingProjectNames,
      projectNameFor: fabricationProjectNameFor
    }),
    lastError: releases.find(row => row.run_status === "failed")?.error_message || ""
  };
}

async function releaseFabricationCycle({ cycleKey, actorEmail = "" }) {
  const token = requireReleaseWrites();
  const { cycles, plan } = await fabricationPlan({ token, client: writePool });
  const item = plan.find(row => row.cycleKey === cycleKey);
  const cycle = cycles.find(row => row.cycle_key === cycleKey);
  if (!item || !cycle) throw actionError(`Cycle ${cycleKey} is not an upcoming Fabrication cycle.`, 404);
  if (!item.canRelease) throw actionError(`${item.projectName} is ${item.status === "exists" ? "already in Asana" : item.status}.`, 409);

  const scheduleData = await adminProjectCreatorScheduleData("Fabrication", cycleIdentity({
    cycleRecordId: cycle.cycle_record_id,
    cycleNumber: cycle.cycle_number,
    cycleYear: cycle.cycle_year,
    cycleLabel: cycle.cycle_key
  }));
  if (scheduleData.selectedCycle?.cycle_key !== cycleKey) throw actionError(`Could not select cycle ${cycleKey} for the Fabrication project.`, 409);
  const preview = await adminProjectCreatorPreview({
    projectType: "Fabrication",
    cycleNumber: Number(scheduleData.selectedCycle?.cycle_number || 0) || null,
    selectedCycle: scheduleData.selectedCycle,
    selectedVin: null,
    projectName: item.projectName,
    allScheduleRows: scheduleData.allScheduleRows,
    selectedCycleRows: scheduleData.selectedCycleRows
  });
  if (!preview?.tasks?.length) throw actionError(`No Fabrication tasks for ${cycleKey}.`, 409, { skipped: preview?.skipped || {} });
  const previous = (await fabricationReleaseRows(writePool)).find(row => row.cycle_key === cycleKey);
  const runId = previous?.project_creation_run_id || crypto.randomUUID();
  let existingProjectGid = "";
  if (previous) {
    existingProjectGid = (await writePool.query("select asana_project_gid from hb.project_creation_runs where project_creation_run_id::text = $1", [runId])).rows[0]?.asana_project_gid || "";
    await writePool.query("update hb.project_creation_runs set status = 'started', error_message = null, completed_at = null where project_creation_run_id::text = $1", [runId]);
  } else {
    if (preview.existingSyncedTasks || preview.existingLegacyTasks || preview.existingNativePendingTasks) throw actionError(`${item.projectName} already has tasks.`, 409);
    await insertAdminProjectCreationRows(preview, runId, item.projectName, { email: actorEmail }, { cycleKey, fabricationRelease: true });
    await writePool.query(
      `insert into hb.fabrication_releases (cycle_key, cycle_label, project_name, project_creation_run_id, task_count, released_by)
       values ($1, $2, $3, $4, $5, $6)`,
      [cycleKey, item.cycleLabel, item.projectName, runId, preview.tasks.length, actorEmail]
    );
  }
  console.log("[hawley-fabrication-release]", JSON.stringify({ action: previous ? "retry" : "release", cycleKey, projectName: item.projectName, runId, tasks: preview.tasks.length, actor: actorEmail }));
  const done = runAdminProjectCreation({ token, preview, projectName: item.projectName, projectType: "Fabrication", runId, existingProjectGid }).catch(() => {});
  return {
    done,
    result: { ok: true, queued: true, cycleKey, tasks: preview.tasks.length, message: `Creating ${item.projectName} (${preview.tasks.length} tasks) in Asana. Reload in a minute to see it.` }
  };
}

async function handleAdminFabricationRelease(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  return (await releaseFabricationCycle({ cycleKey: String(body.cycleKey || "").trim(), actorEmail: actor?.email || "" })).result;
}

async function handleAdminReleaseSettings(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const lead = Math.round(Number(body.fabricationLeadWorkingDays ?? 2));
  if (!Number.isFinite(lead) || lead < 0 || lead > 20) throw actionError("Lead time must be 0 to 20 working days.", 400);
  await writePool.query(
    `update hb.release_settings set auto_vin_phases = $1, auto_fabrication = $2, fabrication_lead_working_days = $3, updated_by = $4, updated_at = now()
      where settings_key = 'default'`,
    [body.autoVinPhases === true, body.autoFabrication === true, lead, actor?.email || ""]
  );
  const settings = await releaseSettings(writePool);
  console.log("[hawley-auto-release]", JSON.stringify({ action: "settings", ...settings }));
  return settings;
}

// Automatic release: every few minutes, release whatever is due (pilot VIN phases in order, then the next
// Fabrication cycle project) when the matching switch is on. One server at a time via an advisory lock.
const AUTO_RELEASE_INTERVAL_MS = Number(process.env.HAWLEY_AUTO_RELEASE_INTERVAL_MS || 10 * 60 * 1000);
const AUTO_RELEASE_LOCK = [1212241740, 1381123393];
const autoReleaseState = { running: false, lastRunAt: "", lastReleased: [], lastError: "" };
let autoReleaseTimer = null;

async function runAutomaticReleases() {
  if (autoReleaseState.running || !ADMIN_PROJECT_CREATE_ENABLED || !process.env.ASANA_PAT) return;
  autoReleaseState.running = true;
  const client = await writePool.connect();
  let locked = false;
  try {
    locked = (await client.query("select pg_try_advisory_lock($1, $2) as ok", AUTO_RELEASE_LOCK)).rows[0].ok;
    if (!locked) return;
    const settings = await releaseSettings(client);
    const released = [];
    if (settings.autoVinPhases) {
      const scheduleData = await adminProjectCreatorScheduleData("VIN", {});
      for (const pilot of (await client.query("select * from hb.release_pilots order by vin::int")).rows) {
        const { vin, plan } = await pilotPlan(client, pilot, scheduleData.allScheduleRows);
        const next = plan.find(row => row.status === "due");
        if (!next) continue;
        const { done } = await releaseVinPhase({ vin, phase: next.phase, actorEmail: "automatic release" });
        await done;
        released.push(`VIN ${vin} ${next.phase}`);
      }
    }
    const vinSchedule = await adminProjectCreatorScheduleData("VIN", {});
    for (const pilot of (await client.query("select * from hb.release_pilots order by vin::int")).rows) {
      const { vin, framesGate } = await pilotPlan(client, pilot, vinSchedule.allScheduleRows);
      if (!framesGate?.autoPass || framesGate.status !== "ready") continue;
      const { done } = await startFramesGatePass({ vin, actorEmail: "automatic gate", automatic: true });
      await done;
      released.push(`VIN ${vin} Frames gate`);
    }
    if (settings.autoFabrication) {
      for (const stageKey of Object.keys(STAGE_WORK)) {
        for (const item of (await stageWorkPlan(stageKey, { client })).plan.filter(row => row.status === "due")) {
          const { done } = await releaseStageWorkCycle({ stageKey, cycleKey: item.cycleKey, actorEmail: "automatic release" });
          await done;
          released.push(`${item.projectName} ${STAGE_WORK[stageKey].label} work`);
        }
      }
      for (const item of (await fabricationPlan({ client })).plan.filter(row => row.status === "due")) {
        const { done } = await releaseFabricationCycle({ cycleKey: item.cycleKey, actorEmail: "automatic release" });
        await done;
        released.push(item.projectName);
      }
    }
    autoReleaseState.lastReleased = released;
    autoReleaseState.lastError = "";
    if (released.length) console.log("[hawley-auto-release]", JSON.stringify({ action: "released", released }));
  } catch (error) {
    autoReleaseState.lastError = error.message || String(error);
    console.error("[hawley-auto-release]", JSON.stringify({ action: "failed", error: autoReleaseState.lastError }));
  } finally {
    if (locked) await client.query("select pg_advisory_unlock($1, $2)", AUTO_RELEASE_LOCK).catch(() => {});
    client.release();
    autoReleaseState.running = false;
    autoReleaseState.lastRunAt = new Date().toISOString();
  }
}

function startAutomaticReleaseWatcher() {
  if (!Number.isFinite(AUTO_RELEASE_INTERVAL_MS) || AUTO_RELEASE_INTERVAL_MS < 60000) {
    console.warn("Hawley automatic release disabled: HAWLEY_AUTO_RELEASE_INTERVAL_MS must be at least 60000.");
    return;
  }
  autoReleaseTimer = setInterval(() => void runAutomaticReleases(), AUTO_RELEASE_INTERVAL_MS);
  autoReleaseTimer.unref?.();
  setTimeout(() => void runAutomaticReleases(), 60000).unref?.();
}

// Department handoffs (issue 49, step 2): CNC carts, Phase carts, Cycle boxes, Frames. Packed at the source,
// delivered, and received at the destination (the gate). Rules live in handoffs.js; every step is an event.
async function handoffTypes(client = pool) {
  return (await client.query("select * from hb.handoff_types order by name")).rows;
}

function parseHandoffLines(value) {
  // Lines as an array of { name, qty, key } or text, one per line: "Rib 12, 4" (quantity defaults to 1).
  const rows = Array.isArray(value) ? value : String(value || "").split(/\n+/).map(text => {
    const match = /^(.*?)(?:[,\t]\s*(\d+(?:\.\d+)?))?\s*$/.exec(text.trim());
    return { name: match?.[1] || "", qty: match?.[2] };
  });
  return rows
    .map(row => ({ name: String(row.name || row.item_name || "").trim(), qty: Number(row.qty ?? row.expected_qty ?? 1), key: String(row.key || row.item_key || "").trim() }))
    .filter(row => row.name && Number.isFinite(row.qty) && row.qty >= 0);
}

async function handoffDetail(client, id) {
  const handoff = (await client.query("select * from hb.handoffs where handoff_id = $1", [id])).rows[0];
  if (!handoff) throw actionError(`Handoff ${id} was not found.`, 404);
  const [lines, events, type] = await Promise.all([
    client.query("select * from hb.handoff_lines where handoff_id = $1 order by sort_order, line_id", [id]),
    client.query("select * from hb.handoff_events where handoff_id = $1 order by at desc, event_id desc limit 200", [id]),
    client.query("select * from hb.handoff_types where type_key = $1", [handoff.type_key])
  ]);
  return { handoff, lines: lines.rows, events: events.rows, type: type.rows[0] || null, summary: summarizeLines(lines.rows) };
}

async function handoffEvent(client, id, event, actor, details = {}) {
  await client.query("insert into hb.handoff_events (handoff_id, event, actor, details) values ($1, $2, $3, $4)", [id, event, actor || "", JSON.stringify(details)]);
}

// Runs fn inside a transaction with the handoff row locked, so two tablets cannot advance it at once.
async function withLockedHandoff(id, fn) {
  const client = await writePool.connect();
  try {
    await client.query("begin");
    const handoff = (await client.query("select * from hb.handoffs where handoff_id = $1 for update", [id])).rows[0];
    if (!handoff) throw actionError(`Handoff ${id} was not found.`, 404);
    const lines = (await client.query("select * from hb.handoff_lines where handoff_id = $1 order by sort_order, line_id", [id])).rows;
    const result = await fn(client, handoff, lines);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Merge submitted line values ({ lineId, packedQty | receivedQty, issue, issueNote }) onto the stored lines.
function mergeLineInputs(lines, inputs, field) {
  const byId = new Map((inputs || []).map(input => [String(input.lineId), input]));
  return lines.map(line => {
    const input = byId.get(String(line.line_id));
    if (!input) return line;
    const value = input[field] === "" || input[field] === null || input[field] === undefined ? null : Number(input[field]);
    const issue = HANDOFF_ISSUES.includes(input.issue) ? input.issue : "";
    return { ...line, [field === "packedQty" ? "packed_qty" : "received_qty"]: Number.isFinite(value) ? value : null, issue, issue_note: String(input.issueNote || "").trim(), _changed: true };
  });
}

async function handleAdminHandoffs(req, url) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const cycle = String(url.searchParams.get("cycle") || "").trim();
  const type = String(url.searchParams.get("type") || "").trim();
  const handoffs = (await pool.query(
    `select h.*, count(l.*)::int as line_count, coalesce(sum(l.expected_qty), 0)::float as expected_qty,
            coalesce(sum(l.packed_qty), 0)::float as packed_qty, coalesce(sum(l.received_qty), 0)::float as received_qty,
            count(l.*) filter (where l.issue <> '' or (l.received_qty is not null and l.received_qty < l.expected_qty))::int as short_lines
       from hb.handoffs h left join hb.handoff_lines l on l.handoff_id = h.handoff_id
      where ($1 = '' or h.cycle_label = $1) and ($2 = '' or h.type_key = $2)
      group by h.handoff_id
      order by h.created_at desc
      limit 300`,
    [cycle, type]
  )).rows;
  const cycles = (await pool.query(
    "select cycle_label, min(start_date)::text as start_date from hb.production_schedule where cycle_label is not null and start_date >= current_date - 60 group by 1 order by 2 limit 40"
  )).rows;
  return { types: await handoffTypes(), handoffs, cycles };
}

async function handleAdminHandoffDetail(req, url) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  return handoffDetail(pool, Number(url.searchParams.get("id")));
}

async function handleAdminHandoffCreate(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const type = (await pool.query("select * from hb.handoff_types where type_key = $1", [String(body.typeKey || "")])).rows[0];
  if (!type) throw actionError("Choose a handoff type.", 400);
  if (!type.active) throw actionError(`${type.name} handoffs are off. Turn the type on first.`, 409);
  const cycleLabel = String(body.cycleLabel || "").trim();
  const phase = type.scope === "cycle_phase" ? String(body.phase || "").trim() : "";
  const vin = type.scope === "vin" ? String(projectCreatorVinNumber(body.vin) ?? "").trim() : "";
  if (type.scope !== "vin" && !cycleLabel) throw actionError("Choose a cycle.", 400);
  if (type.scope === "cycle_phase" && !phase) throw actionError("Choose a phase.", 400);
  if (type.scope === "vin" && !vin) throw actionError("Choose a VIN.", 400);
  const lines = parseHandoffLines(body.lines);
  const client = await writePool.connect();
  try {
    await client.query("begin");
    const count = (await client.query("select count(*)::int as n from hb.handoffs where type_key = $1 and cycle_label = $2 and phase = $3 and vin = $4", [type.type_key, cycleLabel, phase, vin])).rows[0].n;
    const label = String(body.label || "").trim() || handoffLabel(type, { cycleLabel, phase, vin, number: count + 1 });
    const created = (await client.query(
      `insert into hb.handoffs (type_key, cycle_label, phase, vin, label, created_by) values ($1, $2, $3, $4, $5, $6) returning handoff_id`,
      [type.type_key, cycleLabel, phase, vin, label, actor?.email || ""]
    )).rows[0];
    for (const [index, line] of lines.entries()) {
      await client.query(
        "insert into hb.handoff_lines (handoff_id, sort_order, item_key, item_name, expected_qty) values ($1, $2, $3, $4, $5)",
        [created.handoff_id, index, line.key, line.name, line.qty]
      );
    }
    await handoffEvent(client, created.handoff_id, "created", actor?.email, { label, lines: lines.length });
    await client.query("commit");
    console.log("[hawley-handoff]", JSON.stringify({ action: "created", id: created.handoff_id, type: type.type_key, label, lines: lines.length, actor: actor?.email || "" }));
    return handoffDetail(pool, created.handoff_id);
  } catch (error) {
    await client.query("rollback").catch(() => {});
    if (error.code === "23505") throw actionError("A handoff with that name already exists for this scope.", 409);
    throw error;
  } finally {
    client.release();
  }
}

async function handleAdminHandoffLines(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const id = Number(body.id);
  await withLockedHandoff(id, async (client, handoff, lines) => {
    if (!["open", "packing"].includes(handoff.status)) throw actionError(`This handoff is ${handoff.status}; its contents are fixed.`, 409);
    const remove = (body.remove || []).map(Number).filter(Number.isFinite);
    if (remove.length) await client.query("delete from hb.handoff_lines where handoff_id = $1 and line_id = any($2::bigint[])", [id, remove]);
    const add = parseHandoffLines(body.add);
    for (const [index, line] of add.entries()) {
      await client.query("insert into hb.handoff_lines (handoff_id, sort_order, item_key, item_name, expected_qty) values ($1, $2, $3, $4, $5)", [id, lines.length + index, line.key, line.name, line.qty]);
    }
    await handoffEvent(client, id, "contents", actor?.email, { added: add.length, removed: remove.length });
  });
  return handoffDetail(pool, id);
}

async function handleAdminHandoffPack(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const id = Number(body.id);
  await withLockedHandoff(id, async (client, handoff, lines) => {
    const merged = mergeLineInputs(lines, body.lines, "packedQty");
    const check = checkPack(handoff.status, merged);
    if (!check.ok) throw actionError(check.error, 409);
    const changed = merged.filter(line => line._changed);
    for (const line of changed) {
      await client.query(
        `update hb.handoff_lines set packed_qty = $2, issue = $3, issue_note = $4, packed_by = $5, packed_at = now() where line_id = $1`,
        [line.line_id, line.packed_qty, line.issue, line.issue_note, actor?.email || ""]
      );
    }
    await client.query("update hb.handoffs set status = 'packing' where handoff_id = $1", [id]);
    await handoffEvent(client, id, "packed", actor?.email, { lines: changed.length, short: changed.filter(line => line.issue).map(line => ({ item: line.item_name, issue: line.issue, note: line.issue_note })) });
  });
  return handoffDetail(pool, id);
}

async function handleAdminHandoffDeliver(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const id = Number(body.id);
  await withLockedHandoff(id, async (client, handoff, lines) => {
    const check = checkDeliver(handoff.status, lines);
    if (!check.ok) throw actionError(check.error, 409);
    await client.query("update hb.handoffs set status = 'delivered', delivered_by = $2, delivered_at = now() where handoff_id = $1", [id, actor?.email || ""]);
    await handoffEvent(client, id, "delivered", actor?.email, summarizeLines(lines));
  });
  console.log("[hawley-handoff]", JSON.stringify({ action: "delivered", id, actor: actor?.email || "" }));
  return handoffDetail(pool, id);
}

async function handleAdminHandoffReceive(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const id = Number(body.id);
  let status = "";
  await withLockedHandoff(id, async (client, handoff, lines) => {
    const type = (await client.query("select * from hb.handoff_types where type_key = $1", [handoff.type_key])).rows[0];
    const merged = mergeLineInputs(lines, body.lines, "receivedQty");
    const checked = cleanList(body.checked, /\n+/);
    const check = checkReceive(handoff.status, merged, { checklist: type?.checklist || [], checked });
    if (!check.ok) throw actionError(check.error, 409);
    for (const line of merged.filter(row => row._changed)) {
      await client.query(
        `update hb.handoff_lines set received_qty = $2, issue = $3, issue_note = $4, received_by = $5, received_at = now() where line_id = $1`,
        [line.line_id, line.received_qty, line.issue, line.issue_note, actor?.email || ""]
      );
    }
    status = check.status;
    await client.query(
      "update hb.handoffs set status = $2, received_by = $3, received_at = now(), checklist_done = $4 where handoff_id = $1",
      [id, status, actor?.email || "", type?.checklist || []]
    );
    const summary = summarizeLines(merged);
    await handoffEvent(client, id, status, actor?.email, {
      ...summary,
      checklist: type?.checklist || [],
      short: merged.filter(line => line.issue || Number(line.received_qty) < Number(line.expected_qty)).map(line => ({ item: line.item_name, expected: Number(line.expected_qty), received: Number(line.received_qty), issue: line.issue, note: line.issue_note }))
    });
  });
  console.log("[hawley-handoff]", JSON.stringify({ action: status, id, actor: actor?.email || "" }));
  return handoffDetail(pool, id);
}

async function handleAdminHandoffType(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const key = String(body.typeKey || "").trim();
  const current = (await pool.query("select * from hb.handoff_types where type_key = $1", [key])).rows[0];
  if (!current) throw actionError(`Unknown handoff type ${key}.`, 404);
  await writePool.query(
    "update hb.handoff_types set checklist = $2, active = $3, updated_by = $4, updated_at = now() where type_key = $1",
    [key, cleanList(body.checklist ?? current.checklist, /\n+/), body.active === undefined ? current.active : body.active === true, actor?.email || ""]
  );
  console.log("[hawley-handoff]", JSON.stringify({ action: "type", key, actor: actor?.email || "" }));
  return { ok: true, types: await handoffTypes(writePool) };
}

async function handleAdminTemplates(req, url) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const [rows, options] = await Promise.all([
    listTemplates(pool, { phase: url.searchParams.get("phase") || "", search: url.searchParams.get("q") || "", includeRetired: url.searchParams.get("retired") === "1" }),
    templateEditorOptions(pool, todayIso())
  ]);
  return { rows, options: { ...options, uploadEnabled: uploadsConfigured() } };
}

// Template editor upload: the raw file is the request body (not JSON), its name in ?filename=. It is stored in
// private Spaces storage and returned as a verified attachment record; it joins a template when the template is saved.
async function handleAdminTemplateUpload(req, url) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  if (!uploadsConfigured()) throw actionError("File uploads aren't set up yet: the app needs a storage write key.", 409);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_UPLOAD_BYTES) throw actionError(`Files can be up to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`, 413);
    chunks.push(chunk);
  }
  try {
    const file = await storeUploadedAttachment({
      body: Buffer.concat(chunks),
      filename: url.searchParams.get("filename") || "",
      contentType: req.headers["content-type"] || ""
    });
    console.log("[hawley-template-upload]", JSON.stringify({ actor: actor?.email || "", key: file.key, size: file.size }));
    return { file };
  } catch (error) {
    throw actionError(error.message || "Upload failed.", 400);
  }
}

async function handleAdminTemplateDetail(req, url) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  return templateDetail(pool, String(url.searchParams.get("id") || ""));
}

// Emails in the server settings get their role back at every restart, so People can't change those.
function lockedAccountRoles() {
  return new Map([...APP_AUTH_MANAGER_EMAILS, ...APP_AUTH_ADMIN_EMAILS].map(email => [email, accountRoleForEmail(email)]));
}

// People changes who can get in, so unlike other admin pages it stays closed when account sign-in is off.
async function requirePeopleAdmin(req) {
  if (!APP_AUTH_ACTIVE) throw actionError("Turn on account sign-in to manage people.", 409);
  const actor = await requireAuthActor(req);
  requireAdminActor(actor);
  return actor;
}

async function handleAdminPeople(req) {
  await requirePeopleAdmin(req);
  return { ok: true, ...(await peoplePayload(pool, lockedAccountRoles())) };
}

async function handleAdminPeopleChange(req) {
  const actor = await requirePeopleAdmin(req);
  const body = await readJsonBody(req);
  const client = await writePool.connect();
  try {
    await client.query("begin");
    const result = await applyPeopleChange(client, body, actor, { hashPassword, lockedRoles: lockedAccountRoles() });
    await client.query("commit");
    return { ok: true, ...result };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function handlePartsRead(req, url) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  const base = url.searchParams.get("part");
  const payload = base ? await partDetailPayload(pool, base) : await partsListPayload(pool);
  return { ok: true, canEdit: isPartsEditor(actor, PARTS_EDITOR_EMAILS), user: actor?.displayName || "", ...payload };
}

async function handlePartsChange(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  const body = await readJsonBody(req);
  const client = await writePool.connect();
  try {
    await client.query("begin");
    const result = await applyPartsChange(client, body, actor, PARTS_EDITOR_EMAILS);
    await client.query("commit");
    console.log("[hawley-parts]", JSON.stringify({ action: body.action, summary: result.summary }));
    return { ok: true, ...result };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function handleAdminTemplateSave(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const client = await writePool.connect();
  try {
    await client.query("begin");
    // HB rebuilds also promote template versions; share their gate.
    await client.query("select pg_advisory_xact_lock($1::integer, $2::integer)", [HB_BUILD_LOCK_NAMESPACE, HB_BUILD_LOCK_KEY]);
    const result = await saveTemplateVersion(client, body, { actor: actor?.email || actor?.username || "", today: todayIso() });
    await client.query("commit");
    console.log("[hawley-templates]", JSON.stringify({ action: "save", ...result }));
    return { ok: true, ...result };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function handleAdminTaskMapping(req, url) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  return taskMappingGroups(pool, { search: url.searchParams.get("q") || "", limit: url.searchParams.get("limit") || 200 });
}

async function handleAdminTaskMappingSave(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const rules = Array.isArray(body.rules) ? body.rules.slice(0, 2000) : [];
  if (!rules.length) throw actionError("No mapping decisions were sent.", 400, { code: "RULES_REQUIRED" });
  const client = await writePool.connect();
  try {
    await client.query("begin");
    // Same gate as HB rebuilds, which also link occurrences.
    await client.query("select pg_advisory_xact_lock($1::integer, $2::integer)", [HB_BUILD_LOCK_NAMESPACE, HB_BUILD_LOCK_KEY]);
    const result = await saveTaskMappingRules(client, rules, actor?.email || actor?.username || "");
    await client.query("commit");
    console.log("[hawley-task-mapping]", JSON.stringify({ action: "save", rules: rules.length, ...result }));
    return { ok: true, rules: rules.length, ...result };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function handleAdminTaskTimes(req, url) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const phase = url.searchParams.get("phase") || "";
  const search = url.searchParams.get("q") || "";
  const mode = url.searchParams.get("mode") === "cycle" ? "cycle" : "vin";
  const columns = Math.min(Math.max(Number(url.searchParams.get("columns")) || 12, 1), 40);
  const [observations, coverage] = await Promise.all([taskTimeObservations(pool, { phase, search }), taskTimeCoverage(pool)]);
  return { phase, search, mode, coverage, ...buildTaskTimeTable(observations, { mode, columns }) };
}

async function handleAdminProductionSchedule(req, url) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const year = Number(url.searchParams.get("year")) || Number(todayIso().slice(0, 4));
  return { year, rows: await productionScheduleRows(pool, year, year + 1) };
}

async function handleAdminCyclePlannerRetryPush(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const versionId = String(body.cyclePlanVersionId || "");
  const pushes = await pendingAsanaPushes(writePool, versionId);
  const labels = [...new Set(pushes.filter(push => push.status !== "pushed").map(push => push.label))];
  const optionResult = await addAsanaCycleOptions(labels, await asanaCycleFieldOptions());
  const results = await pushCyclePlanToAsana(versionId, pushes, optionResult.options);
  return { ok: true, cyclePlanVersionId: versionId, asanaPush: { ...summarizePushes(results), optionsAdded: optionResult.added.length, optionsFailed: optionResult.failed } };
}

async function handleAdminPhaseCyclePaceOverride(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const cycleNumber = adminCycleNumber(
    body.cycleNumber || body.cycle || body.cycleKey || body.cycle_key || body.cycleLabel || body.cycle_label
  );
  const phaseLabel = adminPresentationPhaseName(body.phaseLabel || body.phase || "");
  const phaseLabelKey = adminPhaseLabelKey(phaseLabel);
  const reset = Boolean(body.reset);
  const startMode = body.startMode === "just_in_time" ? "just_in_time" : "manual";
  const requestedCycleIdentity = cycleIdentity({
    cycleRecordId: body.cycleRecordId || body.cycle_record_id,
    cycleYear: body.cycleYear || body.cycle_year,
    cycleLabel: body.cycleKey || body.cycle_key || body.cycleLabel || body.cycle_label,
    cycleNumber
  });

  if (!cycleNumber) {
    throw actionError("Cycle number is required.", 400, { code: "CYCLE_REQUIRED" });
  }
  if (!phaseLabel || !phaseLabelKey) {
    throw actionError("Phase label is required.", 400, { code: "PHASE_REQUIRED" });
  }

  const cycleRow = await adminCycleRowForNumber(cycleNumber, requestedCycleIdentity);
  if (!cycleRow) {
    throw actionError(`Cycle C${cycleNumber} with the requested identity was not found in Hawley.`, 404, {
      code: "CYCLE_NOT_FOUND",
      cycleRecordId: requestedCycleIdentity.cycleRecordId,
      cycleYear: requestedCycleIdentity.cycleYear
    });
  }

  const cycleStatus = adminCycleStatus(cycleRow);
  const storagePhaseLabelKey = adminPaceOverrideStoragePhaseKey(phaseLabelKey, cycleStatus);

  if (reset) {
    const resetResult = await writePool.query(
      `
        delete from hb.phase_cycle_pace_overrides
        where cycle_number = $1::int
          and (
            phase_label_key = $3
            or (
              phase_label_key = $2
              and (
                (
                  nullif($4::text, '') is not null
                  and nullif($5::text, '') is not null
                  and true_start_date between $4::date and $5::date
                )
                or (
                  (nullif($4::text, '') is null or nullif($5::text, '') is null)
                  and $6::int is not null
                  and extract(year from true_start_date)::int = $6::int
                )
              )
            )
          )
      `,
      [
        cycleNumber,
        phaseLabelKey,
        storagePhaseLabelKey,
        cycleStatus.startDate,
        cycleStatus.endDate,
        cycleStatus.cycleYear
      ]
    );
    return {
      ok: true,
      action: "reset",
      cycleRecordId: cycleStatus.cycleRecordId,
      cycleYear: cycleStatus.cycleYear,
      cycleKey: cycleStatus.cycleKey,
      cycleNumber,
      phaseLabel,
      deletedCount: Number(resetResult.rowCount || 0)
    };
  }

  const trueStartDate = String(body.trueStartDate || body.true_start_date || "").slice(0, 10);
  if (!isIsoDate(trueStartDate)) {
    throw actionError("True start date must be YYYY-MM-DD.", 400, { code: "TRUE_START_DATE_REQUIRED" });
  }

  const holidays = holidayDatesFromField(cycleRow.holidays, cycleStatus.startDate || cycleStatus.endDate);
  const workdays = cycleWorkdays(cycleStatus.startDate, cycleStatus.endDate, holidays, cycleStatus.totalWorkdays);
  if (!workdays.includes(trueStartDate)) {
    throw actionError("True start date must be a workday inside the selected cycle.", 409, {
      code: "TRUE_START_NOT_WORKDAY",
      cycleNumber,
      phaseLabel,
      trueStartDate,
      cycleStartDate: cycleStatus.startDate,
      cycleEndDate: cycleStatus.endDate,
      workdays
    });
  }

  const note = String(body.note || "").trim().slice(0, 1000);
  const actorEmail = actor?.email || actor?.username || "";
  const result = await writePool.query(
    `
      insert into hb.phase_cycle_pace_overrides (
        phase_cycle_pace_override_id,
        cycle_number,
        cycle_label,
        phase_label,
        phase_label_key,
        true_start_date,
        start_mode,
        note,
        active,
        created_by,
        updated_by,
        created_at,
        updated_at
      )
      values ($1, $2::int, $3, $4, $5, $6::date, $7, $8, true, $9, $9, now(), now())
      on conflict (cycle_number, phase_label_key)
      do update set
        cycle_label = excluded.cycle_label,
        phase_label = excluded.phase_label,
        true_start_date = excluded.true_start_date,
        start_mode = excluded.start_mode,
        note = excluded.note,
        active = true,
        updated_by = excluded.updated_by,
        updated_at = now()
      returning
        phase_cycle_pace_override_id,
        cycle_number,
        cycle_label,
        phase_label,
        phase_label_key,
        true_start_date::text,
        start_mode,
        note,
        updated_by,
        updated_at::text
    `,
    [
      crypto.randomUUID(),
      cycleNumber,
      cycleStatus.cycleKey || cycleStatus.label || cycleRow.cycle_label || `C${cycleNumber}`,
      phaseLabel,
      storagePhaseLabelKey,
      trueStartDate,
      startMode,
      note || null,
      actorEmail
    ]
  );

  return {
    ok: true,
    action: "saved",
    override: {
      ...result.rows[0],
      phase_label_key: phaseLabelKey,
      cycle_record_id: cycleStatus.cycleRecordId,
      cycle_year: cycleStatus.cycleYear,
      cycle_key: cycleStatus.cycleKey
    }
  };
}

async function adminAsanaRequest(token, pathOrUrl, method = "GET", body = null, retry = 0, timeoutMs = 0) {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `https://app.asana.com/api/1.0${pathOrUrl}`;
  const controller = timeoutMs > 0 ? new AbortController() : null;
  const timeout = controller
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: body ? JSON.stringify({ data: body }) : null,
      ...(controller ? { signal: controller.signal } : {})
    });
  } catch (error) {
    if (controller?.signal.aborted) {
      throw actionError(`Asana ${method} request timed out after ${Math.ceil(timeoutMs / 1000)} seconds.`, 504);
    }
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }

  const text = await response.text();
  if (response.status === 429 && retry < 5) {
    const retryAfter = Number(response.headers.get("retry-after") || 0);
    const waitMs = retryAfter ? retryAfter * 1000 : 1000 * Math.pow(2, retry);
    await new Promise(resolve => setTimeout(resolve, waitMs));
    return adminAsanaRequest(token, pathOrUrl, method, body, retry + 1, timeoutMs);
  }
  if (!response.ok) throw actionError(`Asana ${method} failed: ${text}`, response.status);
  return text ? JSON.parse(text).data : null;
}

function adminProjectCreationMarker(runId) {
  return runId ? `Hawley project creator run ${runId}` : "";
}

function adminAsanaRetryableCreateError(error) {
  return [500, 502, 503, 504].includes(Number(error?.statusCode || 0));
}

async function adminFindProjectCreatedForRun(token, projectName, runId) {
  const marker = adminProjectCreationMarker(runId);
  if (!marker || !ADMIN_ASANA_WORKSPACE_GID) return null;

  // Typeahead keeps this reconciliation request small. The marker is written
  // into the project notes at create time, so an old project with the same
  // display name can never be mistaken for this run.
  const candidates = await adminAsanaRequest(
    token,
    `/workspaces/${ADMIN_ASANA_WORKSPACE_GID}/typeahead?resource_type=project&query=${encodeURIComponent(projectName)}`,
    "GET",
    null,
    0,
    3000
  );
  for (const candidate of candidates || []) {
    if (String(candidate?.name || "").trim() !== projectName) continue;
    const project = await adminAsanaRequest(token, `/projects/${candidate.gid}?opt_fields=gid,name,notes`, "GET", null, 0, 3000);
    if (String(project?.notes || "").includes(marker)) return project;
  }
  return null;
}

async function createAdminAsanaProject(token, projectName, runId = "") {
  const marker = adminProjectCreationMarker(runId);
  const body = {
    name: projectName,
    workspace: ADMIN_ASANA_WORKSPACE_GID,
    team: ADMIN_ASANA_TEAM_GID,
    default_view: "list",
    ...(marker ? { notes: marker } : {})
  };

  try {
    // This must return well before App Platform's request deadline. A fetch
    // abort does not imply Asana discarded the request, so the catch path
    // reconciles the creation-run marker rather than issuing another POST.
    const project = await adminAsanaRequest(token, "/projects", "POST", body, 0, 12000);
    if (!project?.gid) throw actionError("Asana did not return a project GID.", 502);
    return project.gid;
  } catch (error) {
    if (!runId || !adminAsanaRetryableCreateError(error)) throw error;

    // A 5xx response to a create is ambiguous: Asana may have completed the
    // write but failed before returning its GID. Poll only the read-side
    // reconciliation here. A second POST could create a duplicate project.
    console.warn("[hawley-project-creator]", JSON.stringify({
      runId,
      projectName,
      statusCode: error?.statusCode || null,
      reason: "asana_create_ambiguous_response_reconciling"
    }));
    for (const waitMs of [750, 1250, 2000]) {
      await new Promise(resolve => setTimeout(resolve, waitMs));
      const recovered = await adminFindProjectCreatedForRun(token, projectName, runId);
      if (recovered?.gid) {
        console.warn("[hawley-project-creator]", JSON.stringify({
          runId,
          projectName,
          recoveredAsanaProjectGid: recovered.gid,
          reason: "asana_create_timeout_reconciled"
        }));
        return recovered.gid;
      }
    }

    throw actionError(
      "Asana did not confirm the project create. Hawley did not issue a second create request, so a duplicate cannot be created. Try again after Asana recovers.",
      503,
      { code: "ASANA_PROJECT_CREATE_UNCONFIRMED", originalStatusCode: error?.statusCode || null }
    );
  }
}

// Safe to repeat on an existing project (phase and Frame work releases add to one): fields already on the project
// are skipped, so shared fields are not re-attached and project-local fields are not created twice.
async function adminAttachProjectCustomFields(token, projectGid) {
  const settings = await adminAsanaRequest(token, `/projects/${projectGid}/custom_field_settings?opt_fields=custom_field.gid,custom_field.name&limit=100`);
  const existing = Array.isArray(settings) ? settings : settings?.data || [];
  const existingGids = new Set(existing.map(setting => String(setting.custom_field?.gid || "")));
  const existingNames = new Set(existing.map(setting => projectCreatorNormalizeKey(setting.custom_field?.name)));
  const attach = custom_field => adminAsanaRequest(token, `/projects/${projectGid}/addCustomFieldSetting`, "POST", { custom_field, is_important: false })
    .catch(error => {
      if (/custom_field_already_in_object|already exists/i.test(error.message || "")) return null;
      throw error;
    });
  for (const field of ADMIN_PROJECT_SHARED_CUSTOM_FIELDS) {
    if (!existingGids.has(String(field.gid))) await attach(field.gid);
  }
  for (const field of ADMIN_PROJECT_LOCAL_CUSTOM_FIELDS) {
    if (!existingNames.has(projectCreatorNormalizeKey(field.name))) await attach(field);
  }
  // Team tasks: new projects get the Helpers field once it is set up. Best effort; never blocks creation.
  const helpersFieldGid = (await pool.query("select helpers_field_gid from hb.team_task_settings where settings_key = 'default'").catch(() => ({ rows: [] }))).rows[0]?.helpers_field_gid;
  if (helpersFieldGid) {
    await adminAsanaRequest(token, `/projects/${projectGid}/addCustomFieldSetting`, "POST", { custom_field: helpersFieldGid, is_important: true })
      .catch(error => console.warn("[hawley-team-tasks]", JSON.stringify({ action: "attach_helpers_failed", projectGid, error: error.message })));
  }
}

async function adminAddProjectToPortfolio(token, projectGid, projectType) {
  const portfolioGid = ADMIN_PROJECT_PORTFOLIOS[projectType];
  if (!portfolioGid) return;
  await adminAsanaRequest(token, `/portfolios/${portfolioGid}/addItem`, "POST", { item: projectGid });
}

async function adminCreateAsanaSection(token, projectGid, name) {
  return adminAsanaRequest(token, `/projects/${projectGid}/sections`, "POST", { name });
}

async function adminProjectSections(token, projectGid) {
  return adminAsanaRequest(token, `/projects/${projectGid}/sections?limit=100`);
}

function adminFabSkillLevel(value) {
  return projectCreatorFabSkillLevel(value);
}

function adminFabSkillSectionName(level, parity) {
  return level ? `FAB ${level} - ${parity}` : "FAB - Skill Required";
}

async function adminFabSkillMigrationPlan(projectGid, projectName) {
  const cycle = String(projectName || "").match(/^F(\d+)\.\d+$/i);
  if (!cycle) throw actionError("Select a Fabrication project named F<cycle>.YY.", 400);
  const parity = Number(cycle[1]) % 2 === 0 ? "A" : "B";
  const taskResult = await pool.query(`
    select
      ti.asana_task_gid,
      ti.parent_asana_task_gid,
      ti.task_name,
      ti.assignee_name,
      tt.required_skill_level
    from hb.rev1_task_instances ti
    left join hb.task_templates tt on tt.task_record_id = ti.tasks_record_id
    where ti.asana_project_gid = $1
      and ti.asana_section in ('FAB', 'FAB - Skill Required')
      and ti.asana_task_gid is not null
  `, [projectGid]);
  const rows = taskResult.rows;
  const byGid = new Map(rows.map(row => [row.asana_task_gid, row]));
  const childrenByParent = new Map();
  const roots = [];
  const detachedSubtasks = [];
  for (const row of rows) {
    const parent = row.parent_asana_task_gid ? byGid.get(row.parent_asana_task_gid) : null;
    if (!parent) {
      if (row.parent_asana_task_gid) {
        detachedSubtasks.push(row);
        continue;
      }
      roots.push(row);
      continue;
    }
    if (!childrenByParent.has(parent.asana_task_gid)) childrenByParent.set(parent.asana_task_gid, []);
    childrenByParent.get(parent.asana_task_gid).push(row);
  }
  const groups = new Map([[1, []], [2, []], [3, []], ["unclassified", []]]);
  for (const root of roots) {
    let highestSkill = adminFabSkillLevel(root.required_skill_level);
    const visit = row => {
      const level = adminFabSkillLevel(row.required_skill_level);
      if (level !== null) highestSkill = Math.max(highestSkill || 0, level);
      for (const child of childrenByParent.get(row.asana_task_gid) || []) visit(child);
    };
    visit(root);
    if (highestSkill === null) {
      const assignee = projectCreatorNormalizeKey(root.assignee_name);
      highestSkill = assignee.includes("leno") ? 3 : assignee.includes("andrew") ? 2 : 1;
    }
    groups.get(highestSkill || "unclassified").push(root);
  }
  return { parity, rows, groups, detachedSubtasks };
}

async function runAdminFabSkillSectionMigration(projectGids) {
  const requestedProjectGids = [...new Set((projectGids || [])
    .map(value => String(value || "").trim())
    .filter(value => /^\d+$/.test(value)))];
  if (!requestedProjectGids.length) throw actionError("Choose at least one Fabrication project.", 400);
  const token = process.env.ASANA_PAT;
  if (!token) throw actionError("ASANA_PAT is not configured for this admin action.", 503);

  const results = [];
  for (const projectGid of requestedProjectGids) {
    const project = await adminAsanaRequest(token, `/projects/${projectGid}?opt_fields=gid,name`);
    const plan = await adminFabSkillMigrationPlan(projectGid, project?.name || "");
    const sections = await adminProjectSections(token, projectGid);
    const sectionByName = new Map((sections || []).map(section => [String(section.name || "").trim().toLowerCase(), section]));
    const legacyFab = sectionByName.get("fab");
    const unclassified = plan.groups.get("unclassified") || [];
    if (legacyFab && unclassified.length) {
      await adminAsanaRequest(token, `/sections/${legacyFab.gid}`, "PUT", { name: "FAB - Skill Required" });
      sectionByName.delete("fab");
      sectionByName.set("fab - skill required", { ...legacyFab, name: "FAB - Skill Required" });
    }

    const targetSections = new Map();
    for (const level of [1, 2, 3]) {
      const name = adminFabSkillSectionName(level, plan.parity);
      let section = sectionByName.get(name.toLowerCase());
      if (!section) {
        section = await adminCreateAsanaSection(token, projectGid, name);
        sectionByName.set(name.toLowerCase(), section);
      }
      targetSections.set(level, section.gid);
    }

    const movedByTier = { 1: 0, 2: 0, 3: 0 };
    for (const level of [1, 2, 3]) {
      const roots = plan.groups.get(level) || [];
      for (let index = 0; index < roots.length; index += 4) {
        const batch = roots.slice(index, index + 4);
        await Promise.all(batch.map(root => adminAsanaRequest(token, `/sections/${targetSections.get(level)}/addTask`, "POST", {
          task: root.asana_task_gid
        })));
        movedByTier[level] += batch.length;
      }
    }

    let asanaMirror = { ok: true };
    let downstreamRebuild = { ok: true };
    try { asanaMirror = await runAdminProjectAsanaMirrorSync("Fabrication", projectGid); }
    catch (error) { asanaMirror = { ok: false, error: error.message || String(error) }; }
    try { downstreamRebuild = await runAdminProjectDownstreamRebuild(); }
    catch (error) { downstreamRebuild = { ok: false, error: error.message || String(error) }; }
    results.push({
      projectGid,
      projectName: project?.name || projectGid,
      parity: plan.parity,
      taskRowsConsidered: plan.rows.length,
      movedParentTrees: movedByTier,
      unclassifiedParentTrees: unclassified.length,
      detachedSubtasksHeld: plan.detachedSubtasks.length,
      asanaMirror,
      downstreamRebuild
    });
  }
  return { ok: true, results };
}

async function handleAdminFabSkillSectionMigration(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  return runAdminFabSkillSectionMigration(Array.isArray(body.projectGids) ? body.projectGids : [body.projectGid]);
}

async function adminCustomFieldRegistry(token, projectGid) {
  const project = await adminAsanaRequest(
    token,
    `/projects/${projectGid}?opt_fields=custom_field_settings.custom_field.gid,custom_field_settings.custom_field.name,custom_field_settings.custom_field.resource_subtype,custom_field_settings.custom_field.is_formula_field`
  );
  const registry = {};
  for (const setting of project.custom_field_settings || []) {
    const field = setting.custom_field;
    if (!field?.gid || !field?.name) continue;
    const meta = {
      gid: field.gid,
      name: field.name,
      type: field.resource_subtype,
      isFormula: field.is_formula_field === true,
      options: {}
    };
    if (meta.type === "enum" || meta.type === "multi_enum") {
      const detail = await adminAsanaRequest(token, `/custom_fields/${meta.gid}?opt_fields=enum_options.gid,enum_options.name`);
      for (const option of detail.enum_options || []) {
        meta.options[projectCreatorNormalizeKey(option.name)] = option.gid;
      }
    }
    registry[projectCreatorNormalizeKey(meta.name)] = meta;
  }
  return registry;
}

async function adminEnsureEnumOption(token, registry, fieldName, value) {
  if (value === null || value === undefined || value === "") return;
  const meta = registry[projectCreatorNormalizeKey(fieldName)];
  if (!meta || (meta.type !== "enum" && meta.type !== "multi_enum")) return;
  const key = projectCreatorNormalizeKey(value);
  if (meta.options[key]) return;
  const option = await adminAsanaRequest(token, `/custom_fields/${meta.gid}/enum_options`, "POST", {
    name: String(value),
    enabled: true
  });
  if (option?.gid) meta.options[key] = option.gid;
}

function adminPutNumberCustomField(payload, registry, name, value) {
  const meta = registry[projectCreatorNormalizeKey(name)];
  if (!meta || meta.isFormula || meta.type !== "number" || value === null || value === undefined || value === "") return;
  const parsed = Number(value);
  if (Number.isFinite(parsed)) payload[meta.gid] = parsed;
}

function adminPutTextCustomField(payload, registry, name, value) {
  const meta = registry[projectCreatorNormalizeKey(name)];
  if (!meta || meta.isFormula || meta.type !== "text" || value === null || value === undefined || value === "") return;
  payload[meta.gid] = String(value);
}

function adminPutEnumCustomField(payload, registry, name, value) {
  const meta = registry[projectCreatorNormalizeKey(name)];
  if (!meta || value === null || value === undefined || value === "") return;
  if (meta.isFormula || (meta.type !== "enum" && meta.type !== "multi_enum")) return;
  const optionGid = meta.options[projectCreatorNormalizeKey(value)];
  if (optionGid) payload[meta.gid] = meta.type === "multi_enum" ? [optionGid] : optionGid;
}

function adminClearCustomField(payload, registry, name) {
  const meta = registry[projectCreatorNormalizeKey(name)];
  if (!meta || meta.isFormula) return;
  payload[meta.gid] = null;
}

async function adminAsanaUserGidsByEmail(token) {
  if (!ADMIN_ASANA_WORKSPACE_GID) return new Map();
  const users = await adminAsanaRequest(
    token,
    `/workspaces/${ADMIN_ASANA_WORKSPACE_GID}/users?limit=100&opt_fields=gid,name,email`
  );
  return new Map((users || []).filter(user => user.email).map(user => [String(user.email).toLowerCase(), user.gid]));
}

function adminPhaseSkillValue(worker, phaseLabel) {
  const key = adminPhaseLabelKey(adminPresentationPhaseName(phaseLabel));
  if (key.includes("fabrication") || key === "fab") return Number(worker.fab_skill_level || 0);
  if (key.includes("cnc")) return Number(worker.cnc_skill_level || 0);
  if (key.includes("frame")) return Number(worker.frames_skill_level || worker.phase_a_skill_level || 0);
  const match = key.match(/phase([a-h])/);
  return match ? Number(worker[`phase_${match[1]}_skill_level`] || 0) : 0;
}

async function handleAdminCapacityRecommendationPreview(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const metrics = await adminPlhMetricsPayload();
  const cycleNumber = adminCycleNumber(body.cycleNumber || metrics.cycleStatus?.cycleNumber);
  const currentCycleNumber = Number(metrics.cycleStatus?.cycleNumber || 0) || null;
  const currentCycleRecordId = String(metrics.cycleStatus?.cycleRecordId || "").trim() || null;
  const currentCycleYear = cycleYearFromValues(
    metrics.cycleStatus?.cycleYear,
    metrics.cycleStatus?.startDate,
    metrics.cycleStatus?.endDate
  );
  const phaseLabel = adminPresentationPhaseName(body.phaseLabel || body.phase || "");
  const requestedWorkerRecordId = String(body.targetWorkerRecordId || "").trim();
  const priorRecommendationIds = [...new Set((Array.isArray(body.priorRecommendationIds) ? body.priorRecommendationIds : [])
    .map(value => String(value || "").trim())
    .filter(value => /^[0-9a-f-]{36}$/i.test(value)))];
  const phaseRow = (metrics.phasePacing || []).find(row => adminPhaseLabelKey(row.phaseName) === adminPhaseLabelKey(phaseLabel));
  if (
    !cycleNumber ||
    !phaseRow ||
    cycleNumber !== currentCycleNumber ||
    (!currentCycleRecordId && !currentCycleYear)
  ) {
    throw actionError("Choose a current-cycle phase with an unambiguous cycle year.", 400);
  }
  if (priorRecommendationIds.length) {
    const priorRunsResult = await pool.query(`select recommendation_id, status, expires_at, preview_json from core.capacity_recommendation_runs where recommendation_id = any($1::uuid[])`, [priorRecommendationIds]);
    if (priorRunsResult.rows.length !== priorRecommendationIds.length || priorRunsResult.rows.some(run => run.status !== "preview" || new Date(run.expires_at) <= new Date())) {
      throw actionError("A staged worker preview is stale. Start a fresh plan.", 409);
    }
    if (priorRunsResult.rows.some(run => adminPhaseLabelKey(run.preview_json?.phaseLabel) !== adminPhaseLabelKey(phaseLabel))) {
      throw actionError("All workers in a plan must ease the same destination phase.", 409);
    }
  }
  const requestedHoursInput = Math.max(0.25, Math.min(80, Number(body.hours || Math.max(0, -Number(phaseRow.capacityDeltaSignedHours || 0)) || 8)));

  const [tasksResult, workersResult] = await Promise.all([
    pool.query(`
      select ti.rev1_task_instance_id, ti.asana_task_gid, ti.task_name, ti.tasks_record_id,
        ti.phase_label, ti.section_column, ti.worker_record_id, ti.worker_name,
        coalesce(ti.worker_email, ti.assignee_email) as worker_email,
        greatest(coalesce(ti.allocated_hours, ti.estimated_batch_task_time_seconds / 3600.0,
          ti.estimated_task_time_seconds / 3600.0, 0), 0)::numeric(12,2) as estimated_hours,
        tt.required_skill_level
      from hb.rev1_task_instances ti
      left join hb.task_templates tt on tt.task_record_id = ti.tasks_record_id
      left join hb.cycles c on c.cycle_record_id = ti.cycle_record_id
       where (
           (
             nullif($2::text, '') is not null
             and ti.cycle_record_id = nullif($2::text, '')
           )
           or (
             nullif($2::text, '') is null
             and c.cycle_number = $1::int
             and extract(year from coalesce(c.start_date, c.end_date))::int = $3::int
           )
         )
         and not coalesce(ti.task_completed, false)
        and lower(coalesce(ti.task_status, ti.status, '')) not in ('complete','completed','done','true','yes')
        and ti.asana_task_gid is not null and ti.tasks_record_id is not null
        and not exists (select 1 from core.time_sessions s where s.asana_task_gid = ti.asana_task_gid and s.stopped_at is null)
      order by estimated_hours desc, ti.task_order nulls last
    `, [cycleNumber, currentCycleRecordId, currentCycleYear]),
    pool.query(`
      select wf.*, coalesce(bank.remaining_hours, 0)::numeric(12,2) as remaining_hours
      from hb.work_force wf
      left join hb.worker_cycle_bank_rev1 bank
        on bank.worker_record_id = wf.workforce_record_id
       and (
         (
           nullif($2::text, '') is not null
           and bank.cycle_record_id = nullif($2::text, '')
         )
         or (
           nullif($2::text, '') is null
           and bank.cycle_record_id in (
             select cycle_record_id
             from hb.cycles
             where cycle_number = $1::int
               and extract(year from coalesce(start_date, end_date))::int = $3::int
           )
         )
       )
       where wf.actively_employed
       order by wf.worker_name
    `, [cycleNumber, currentCycleRecordId, currentCycleYear])
  ]);
  const tasks = tasksResult.rows.filter(row => adminPhaseLabelKey(adminPresentationPhaseName(row.phase_label || row.section_column)) === adminPhaseLabelKey(phaseLabel));
  if (!tasks.length) throw actionError(`No open, assignable ${phaseLabel} tasks were found in C${cycleNumber}.`, 409);

  const taskIds = [...new Set(tasks.map(row => row.tasks_record_id))];
  const capabilityResult = await pool.query(`
    select * from core.worker_task_capabilities where task_record_id = any($1::text[])
  `, [taskIds]);
  const capabilityByWorkerTask = new Map();
  for (const row of capabilityResult.rows) {
    const identities = [row.worker_record_id, row.worker_email, row.worker_identity].filter(Boolean);
    for (const identity of identities) capabilityByWorkerTask.set(`${String(identity).toLowerCase()}::${row.task_record_id}`, row);
  }
  const capabilityFor = (worker, task) => {
    for (const identity of [worker.workforce_record_id, worker.worker_email].filter(Boolean)) {
      const found = capabilityByWorkerTask.get(`${String(identity).toLowerCase()}::${task.tasks_record_id}`);
      if (found) return found;
    }
    return null;
  };
  const priorActionsResult = priorRecommendationIds.length
    ? await pool.query(`
        select a.* from core.capacity_recommendation_actions a
        join core.capacity_recommendation_runs r on r.recommendation_id = a.recommendation_id
        where a.recommendation_id = any($1::uuid[]) and a.status = 'preview' and r.status = 'preview'
      `, [priorRecommendationIds])
    : { rows: [] };
  const priorActions = priorActionsResult.rows;
  const priorTaskIds = new Set(priorActions.map(action => Number(action.task_instance_id)));
  const priorWorkerIds = new Set(priorActions.map(action => String(action.target_worker_record_id || "")).filter(Boolean));
  const priorHours = round(priorActions.reduce((sum, action) => sum + Number(action.estimated_hours || 0), 0), 2);
  const priorHoursByWorker = new Map();
  for (const action of priorActions) priorHoursByWorker.set(action.target_worker_record_id, round((priorHoursByWorker.get(action.target_worker_record_id) || 0) + Number(action.estimated_hours || 0), 2));
  const workersById = new Map(workersResult.rows.map(worker => [worker.workforce_record_id, worker]));
  const priorHoursBySourcePhase = new Map();
  for (const action of priorActions) {
    const worker = workersById.get(action.target_worker_record_id);
    const sourceKey = adminPhaseLabelKey(adminPresentationPhaseName(worker?.home_section_column));
    if (sourceKey) priorHoursBySourcePhase.set(sourceKey, round((priorHoursBySourcePhase.get(sourceKey) || 0) + Number(action.estimated_hours || 0), 2));
  }
  const targetGapHours = Math.max(0, -Number(phaseRow.capacityDeltaSignedHours || 0));
  const remainingGapHours = Math.max(0, targetGapHours - priorHours);
  if (targetGapHours <= 0.05 || remainingGapHours <= 0.05) {
    throw actionError(`${phaseLabel} does not currently have a phase-level capacity gap to ease.`, 409);
  }
  const requestedHours = Math.min(requestedHoursInput, remainingGapHours);
  if (requestedWorkerRecordId && priorWorkerIds.has(requestedWorkerRecordId)) throw actionError("That worker is already staged in this plan. Choose another worker for the remaining gap.", 409);
  const candidateWorkers = requestedWorkerRecordId
    ? workersResult.rows.filter(worker => worker.workforce_record_id === requestedWorkerRecordId)
    : workersResult.rows.filter(worker => !priorWorkerIds.has(String(worker.workforce_record_id || "")));
  if (requestedWorkerRecordId && !candidateWorkers.length) throw actionError("The selected worker is not active or could not be found.", 409);
  const candidatePlans = candidateWorkers.map(worker => {
    const available = Math.max(0, Number(worker.remaining_hours || 0) - Number(priorHoursByWorker.get(worker.workforce_record_id) || 0));
    if (available < 0.25) return { worker, selected: [], hours: 0, exactCount: 0, available };
    const samePhase = adminPhaseLabelKey(adminPresentationPhaseName(worker.home_section_column)) === adminPhaseLabelKey(phaseLabel);
    const sourcePhaseRow = samePhase ? null : (metrics.phasePacing || []).find(row => adminPhaseLabelKey(row.phaseName) === adminPhaseLabelKey(adminPresentationPhaseName(worker.home_section_column)));
    const sourceCushion = Math.max(0, Number(sourcePhaseRow?.capacityDeltaSignedHours || 0) - Number(priorHoursBySourcePhase.get(adminPhaseLabelKey(sourcePhaseRow?.phaseName)) || 0));
    if (samePhase || !sourcePhaseRow || sourceCushion < 0.25) {
      return { worker, selected: [], hours: 0, exactCount: 0, available, samePhase, sourcePhaseRow, sourceCushion };
    }
    const eligible = tasks.filter(task => {
      if (priorTaskIds.has(Number(task.rev1_task_instance_id))) return false;
      if (task.worker_record_id === worker.workforce_record_id || (task.worker_email && worker.worker_email && task.worker_email.toLowerCase() === worker.worker_email.toLowerCase())) return false;
      const capability = capabilityFor(worker, task);
      return Boolean(capability?.completion_count) || adminPhaseSkillValue(worker, phaseLabel) >= Number(task.required_skill_level || 0);
    }).sort((a, b) => {
      const aCap = capabilityFor(worker, a);
      const bCap = capabilityFor(worker, b);
      return Number(Boolean(bCap?.completion_count)) - Number(Boolean(aCap?.completion_count)) || Number(bCap?.completion_count || 0) - Number(aCap?.completion_count || 0) || Number(b.estimated_hours) - Number(a.estimated_hours);
    });
    const selected = [];
    let hours = 0;
    const ceiling = Math.min(requestedHours, remainingGapHours, available, sourceCushion);
    const atomicCeiling = ceiling;
    for (const task of eligible) {
      const taskHours = Number(task.estimated_hours || 0);
      if (!taskHours || hours + taskHours > atomicCeiling) continue;
      selected.push(task);
      hours += taskHours;
      if (hours >= ceiling) break;
    }
    const exactCount = selected.filter(task => capabilityFor(worker, task)?.completion_count).length;
    return { worker, selected, hours: round(hours, 2), exactCount, available, samePhase, sourcePhaseRow, sourceCushion };
  }).filter(plan => plan.selected.length && plan.hours > 0)
    .sort((a, b) => b.exactCount - a.exactCount || b.hours - a.hours || b.available - a.available);
  const plan = candidatePlans[0];
  if (!plan) throw actionError(requestedWorkerRecordId
    ? `The selected worker cannot reduce the ${phaseLabel} gap without creating a gap in their source phase, or no assignable task fits the safe transfer hours.`
    : `No qualified transfer can reduce the ${phaseLabel} gap without creating a gap in another phase.`, 409);

  const recommendationId = crypto.randomUUID();
  const actions = plan.selected.map(task => {
    const capability = capabilityFor(plan.worker, task);
    return {
      actionId: crypto.randomUUID(), taskInstanceId: Number(task.rev1_task_instance_id), asanaTaskGid: task.asana_task_gid,
      taskName: task.task_name, taskRecordId: task.tasks_record_id, phaseLabel,
      estimatedHours: Number(task.estimated_hours || 0), requiredSkillLevel: task.required_skill_level === null ? null : Number(task.required_skill_level),
      previousWorkerRecordId: task.worker_record_id, previousWorkerName: task.worker_name, previousWorkerEmail: task.worker_email,
      targetWorkerRecordId: plan.worker.workforce_record_id, targetWorkerName: plan.worker.worker_name, targetWorkerEmail: plan.worker.worker_email,
      capabilityReason: capability?.completion_count
        ? `Completed this task ${capability.completion_count} time${Number(capability.completion_count) === 1 ? "" : "s"}`
        : requestedWorkerRecordId
          ? `Manager selected; no prior completion evidence (declared ${phaseLabel} skill ${adminPhaseSkillValue(plan.worker, phaseLabel) || "not set"})`
          : `Declared ${phaseLabel} skill ${adminPhaseSkillValue(plan.worker, phaseLabel)}`,
      completionCount: Number(capability?.completion_count || 0)
    };
  });
  const recommendedHours = round(actions.reduce((sum, action) => sum + action.estimatedHours, 0), 2);
  const planRecommendedHours = round(priorHours + recommendedHours, 2);
  const samePhase = plan.samePhase;
  const sourcePhaseRow = plan.sourcePhaseRow;
  const priorSourceHours = sourcePhaseRow ? Number(priorHoursBySourcePhase.get(adminPhaseLabelKey(sourcePhaseRow.phaseName)) || 0) : 0;
  const stagedDestinationCapacityHours = round(Number(phaseRow.capacityHours || 0) + priorHours, 2);
  const stagedDestinationDeltaHours = round(Number(phaseRow.capacityDeltaSignedHours || 0) + priorHours, 2);
  const pacePreview = {
    phaseLabel,
    beforeCapacityHours: stagedDestinationCapacityHours,
    afterCapacityHours: round(stagedDestinationCapacityHours + recommendedHours, 2),
    remainingHours: Number(phaseRow.remainingHours || 0),
    beforeDeltaHours: stagedDestinationDeltaHours,
    afterDeltaHours: round(stagedDestinationDeltaHours + recommendedHours, 2),
    sourcePhase: sourcePhaseRow ? {
      phaseLabel: sourcePhaseRow.phaseName,
      remainingHours: Number(sourcePhaseRow.remainingHours || 0),
      beforeCapacityHours: round(Number(sourcePhaseRow.capacityHours || 0) - priorSourceHours, 2),
      afterCapacityHours: round(Number(sourcePhaseRow.capacityHours || 0) - priorSourceHours - recommendedHours, 2),
      beforeDeltaHours: round(Number(sourcePhaseRow.capacityDeltaSignedHours || 0) - priorSourceHours, 2),
      afterDeltaHours: round(Number(sourcePhaseRow.capacityDeltaSignedHours || 0) - priorSourceHours - recommendedHours, 2)
    } : null,
    mode: samePhase ? "workload_rebalance" : "capacity_float",
    note: samePhase ? "This balances work inside the phase; total phase capacity does not change." : `Adds ${recommendedHours.toFixed(2)}h to ${phaseLabel}; the worker's home phase gives up the same scheduled time.`
  };
  const preview = { recommendationId, cycleNumber, cycleLabel: metrics.cycleStatus?.label || `C${cycleNumber}`, phaseLabel, requestedHours, targetGapHours, remainingGapHours, recommendedHours, projectedRemainingGapHours: round(Math.max(0, remainingGapHours - recommendedHours), 2), planRecommendedHours, priorRecommendationIds, lockedTaskCount: priorActions.length, selectionMode: requestedWorkerRecordId ? "manager_selected" : "automatic", targetWorker: { recordId: plan.worker.workforce_record_id, name: plan.worker.worker_name, email: plan.worker.worker_email, homePhase: plan.worker.home_section_column, availableHours: plan.available, declaredSkill: adminPhaseSkillValue(plan.worker, phaseLabel) || null }, pacePreview, actions, expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(), status: "preview" };
  const client = await writePool.connect();
  try {
    await client.query("begin");
    await client.query(`insert into core.capacity_recommendation_runs (recommendation_id, cycle_number, cycle_label, phase_label, requested_hours, recommended_hours, generated_by, preview_json) values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`, [recommendationId, cycleNumber, preview.cycleLabel, phaseLabel, requestedHours, recommendedHours, actor?.email || "admin", JSON.stringify(preview)]);
    for (const action of actions) await client.query(`insert into core.capacity_recommendation_actions (recommendation_action_id,recommendation_id,task_instance_id,asana_task_gid,task_name,task_record_id,phase_label,estimated_hours,required_skill_level,previous_worker_record_id,previous_worker_name,previous_worker_email,target_worker_record_id,target_worker_name,target_worker_email,capability_reason,completion_count) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`, [action.actionId,recommendationId,action.taskInstanceId,action.asanaTaskGid,action.taskName,action.taskRecordId,phaseLabel,action.estimatedHours,action.requiredSkillLevel,action.previousWorkerRecordId,action.previousWorkerName,action.previousWorkerEmail,action.targetWorkerRecordId,action.targetWorkerName,action.targetWorkerEmail,action.capabilityReason,action.completionCount]);
    await client.query("commit");
  } catch (error) { await client.query("rollback"); throw error; } finally { client.release(); }
  return preview;
}

async function handleAdminCapacityRecommendationCommit(req, recommendationId) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const recommendationIds = [...new Set([recommendationId, ...(Array.isArray(body.recommendationIds) ? body.recommendationIds : [])]
    .map(value => String(value || "")).filter(value => /^[0-9a-f-]{36}$/i.test(value)))];
  const token = process.env.ASANA_PAT;
  if (!token) throw actionError("ASANA_PAT is not configured for schedule writes.", 503);
  const runsResult = await pool.query(`select * from core.capacity_recommendation_runs where recommendation_id = any($1::uuid[])`, [recommendationIds]);
  if (runsResult.rows.length !== recommendationIds.length) throw actionError("One or more recommendation previews were not found.", 404);
  if (runsResult.rows.some(run => run.status !== "preview" || new Date(run.expires_at) <= new Date())) {
    throw actionError("One or more previews are stale or have already been committed. Generate a fresh plan.", 409);
  }
  const storedPreview = runsResult.rows.find(run => run.recommendation_id === recommendationId)?.preview_json || {};
  const targetPhaseKey = adminPhaseLabelKey(storedPreview.phaseLabel);
  if (!targetPhaseKey || runsResult.rows.some(run => adminPhaseLabelKey(run.preview_json?.phaseLabel) !== targetPhaseKey)) {
    throw actionError("All staged previews must target the same phase.", 409);
  }
  const currentMetrics = await adminPlhMetricsPayload();
  const currentTarget = (currentMetrics.phasePacing || []).find(row => adminPhaseLabelKey(row.phaseName) === adminPhaseLabelKey(storedPreview.phaseLabel));
  if (!currentTarget || Number(currentTarget.capacityDeltaSignedHours || 0) >= -0.05) {
    throw actionError("The destination phase no longer has a capacity gap. Generate a fresh preview.", 409);
  }
  const actionsResult = await pool.query(`select * from core.capacity_recommendation_actions where recommendation_id = any($1::uuid[]) and status='preview' order by estimated_hours desc`, [recommendationIds]);
  if (!actionsResult.rows.length) throw actionError("Choose at least one proposed task before committing the plan.", 409);
  const targetWorkerIds = [...new Set(actionsResult.rows.map(action => action.target_worker_record_id).filter(Boolean))];
  const targetWorkersResult = await pool.query(`select workforce_record_id, home_section_column from hb.work_force where workforce_record_id = any($1::text[])`, [targetWorkerIds]);
  const sourceHours = new Map();
  const workerHomePhase = new Map(targetWorkersResult.rows.map(worker => [worker.workforce_record_id, adminPhaseLabelKey(adminPresentationPhaseName(worker.home_section_column))]));
  for (const action of actionsResult.rows) {
    const sourceKey = workerHomePhase.get(action.target_worker_record_id);
    if (!sourceKey || sourceKey === targetPhaseKey) throw actionError("A selected worker no longer has a valid source phase. Generate a fresh preview.", 409);
    sourceHours.set(sourceKey, round((sourceHours.get(sourceKey) || 0) + Number(action.estimated_hours || 0), 2));
  }
  for (const [sourceKey, hours] of sourceHours) {
    const source = (currentMetrics.phasePacing || []).find(row => adminPhaseLabelKey(row.phaseName) === sourceKey);
    if (!source || Number(source.capacityDeltaSignedHours || 0) + 0.05 < hours) {
      throw actionError(`The source phase no longer has enough cushion for the selected ${hours.toFixed(2)}h transfer. Generate a fresh plan.`, 409);
    }
  }
  const userGids = await adminAsanaUserGidsByEmail(token);
  const verified = [];
  for (const action of actionsResult.rows) {
    const live = await adminAsanaRequest(token, `/tasks/${action.asana_task_gid}?opt_fields=gid,completed,assignee.gid,assignee.email,assignee.name`);
    const expected = String(action.previous_worker_email || "").toLowerCase();
    const actual = String(live?.assignee?.email || "").toLowerCase();
    if (live?.completed || actual !== expected) throw actionError(`Schedule changed since preview for “${action.task_name}”. Generate a fresh preview.`, 409);
    verified.push(action);
  }
  const results = [];
  for (const action of verified) {
    try {
      const targetGid = userGids.get(String(action.target_worker_email || "").toLowerCase());
      if (!targetGid) throw actionError(`The recommended worker for “${action.task_name}” could not be matched to an Asana user.`, 409);
      await updateAsanaTask(token, action.asana_task_gid, { assignee: targetGid });
      await writePool.query(`update core.capacity_recommendation_actions set status='committed', committed_at=now() where recommendation_action_id=$1`, [action.recommendation_action_id]);
      results.push({ taskName: action.task_name, ok: true });
    } catch (error) {
      await writePool.query(`update core.capacity_recommendation_actions set status='failed', error_message=$2 where recommendation_action_id=$1`, [action.recommendation_action_id, error.message]);
      results.push({ taskName: action.task_name, ok: false, error: error.message });
    }
  }
  const failures = results.filter(row => !row.ok);
  const status = failures.length ? (failures.length === results.length ? "failed" : "partial") : "committed";
  await writePool.query(`update core.capacity_recommendation_runs set status=$2, committed_at=case when $2='committed' then now() else committed_at end, commit_result_json=$3::jsonb where recommendation_id = any($1::uuid[])`, [recommendationIds, status, JSON.stringify({ actor: actor?.email || "admin", results })]);
  return { ok: !failures.length, status, recommendationId, changedTasks: results.length - failures.length, failures };
}

async function handleAdminCapacityRecommendationSelection(req, recommendationId) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const selected = [...new Set((Array.isArray(body.actionIds) ? body.actionIds : []).map(value => String(value || "")).filter(value => /^[0-9a-f-]{36}$/i.test(value)))];
  const runResult = await pool.query(`select status, expires_at from core.capacity_recommendation_runs where recommendation_id=$1`, [recommendationId]);
  const run = runResult.rows[0];
  if (!run) throw actionError("Recommendation preview was not found.", 404);
  if (run.status !== "preview" || new Date(run.expires_at) <= new Date()) throw actionError("This preview is stale or has already been committed. Generate a fresh preview.", 409);
  const result = await writePool.query(`
    update core.capacity_recommendation_actions
    set status = case when recommendation_action_id = any($2::uuid[]) then 'preview' else 'discarded' end
    where recommendation_id = $1::uuid
    returning recommendation_action_id, status
  `, [recommendationId, selected]);
  if (!result.rows.length) throw actionError("Recommendation preview was not found.", 404);
  return { ok: true, kept: result.rows.filter(row => row.status === 'preview').length, discarded: result.rows.filter(row => row.status === 'discarded').length };
}

function adminAsanaCustomFields(task, preview, registry) {
  const schedule = task.schedule || preview.schedule || {};
  const payload = {};
  adminPutNumberCustomField(payload, registry, "Estimated time", Math.round(Number(task.estimated_task_time_seconds || 0) / 60));
  adminPutNumberCustomField(payload, registry, "Estimated Time (w/ Qty)", Math.round(Number(task.estimated_batch_task_time_seconds || task.estimated_task_time_seconds || 0) / 60));
  adminPutNumberCustomField(payload, registry, "Quantity", task.quantity);
  adminPutNumberCustomField(payload, registry, "Task Order", task.task_order);
  adminPutEnumCustomField(payload, registry, "VIN", task.vin);
  adminPutNumberCustomField(payload, registry, "Days in Cycle", schedule.days_in_cycle);
  adminPutTextCustomField(payload, registry, "TasksKey", task.tasks_key);
  adminPutTextCustomField(payload, registry, "SOP Link", task.document_link);
  adminPutTextCustomField(payload, registry, "Attachment summary", task.attachment_summary);
  adminPutTextCustomField(payload, registry, "CNC Parts", projectCreatorArray(task.cnc_part_numbers).join(", "));
  adminPutTextCustomField(payload, registry, "CNC Sheets", projectCreatorArray(task.cnc_sheet_names).join(", "));
  adminPutTextCustomField(payload, registry, "Materials", projectCreatorArray(task.material_names).join(", "));
  adminPutEnumCustomField(payload, registry, "Cycle", projectCreatorAsanaCycleLabel(schedule));
  const phaseOption = /^Phase A - (Lower|Upper)$/i.test(task.asanaSection || "")
    ? "Phase A"
    : (task.asanaSection || task.phaseLabel);
  adminPutEnumCustomField(payload, registry, "Phase / Section", phaseOption);
  adminPutEnumCustomField(payload, registry, "Model", projectCreatorArray(task.vinModelTypes)[0]);
  // The line lead owns the operational assignment date. Explicitly clear this
  // field so an Asana default cannot make a newly created task appear assigned.
  adminClearCustomField(payload, registry, "Assigned On");
  return payload;
}

async function adminCreateAsanaTask(token, projectGid, sectionGid, parentGid, task, preview, registry, userGidsByEmail) {
  const schedule = task.schedule || preview.schedule || {};
  const notes = [
    task.task_description || "",
    task.document_link ? `SOP:\n${task.document_link}` : ""
  ].filter(Boolean).join("\n\n");
  const body = {
    name: task.task_name || `Untitled Hawley task ${task.nativeKey}`,
    notes
  };
  if (schedule.start_date) body.start_on = String(schedule.start_date).slice(0, 10);
  if (schedule.end_date) body.due_on = String(schedule.end_date).slice(0, 10);
  const assigneeEmail = String(task.assignee_email || "").trim().toLowerCase();
  if (assigneeEmail && userGidsByEmail?.has(assigneeEmail)) body.assignee = userGidsByEmail.get(assigneeEmail);
  const customFields = adminAsanaCustomFields(task, preview, registry);
  if (Object.keys(customFields).length) body.custom_fields = customFields;

  if (parentGid) {
    body.parent = parentGid;
  } else {
    body.projects = [projectGid];
    body.memberships = [{ project: projectGid, section: sectionGid }];
  }

  return adminAsanaRequest(token, "/tasks", "POST", body);
}

async function adminUploadTaskAttachments(token, taskGid, attachments) {
  const warnings = [];
  for (const attachment of attachments || []) {
    if (!attachment?.key) throw actionError("Missing permanent attachment reference.", 503);
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const download = await fetch(await attachmentDownloadUrl(attachment), { signal: AbortSignal.timeout(1800000) });
        if (!download.ok) throw actionError(`Could not download attachment ${attachment.filename || "attachment"}.`, 502);
        const form = new FormData();
        form.append("file", await download.blob(), attachment.filename || "attachment");
        const response = await fetch(`https://app.asana.com/api/1.0/tasks/${taskGid}/attachments`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: form
        });
        const text = await response.text();
        if (!response.ok) throw actionError(`Asana attachment upload failed: ${text}`, response.status);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    if (lastError) {
      warnings.push({ filename: attachment.filename || "attachment", error: lastError.message || String(lastError) });
    }
  }
  return warnings;
}

async function adminStoredTaskAttachmentsByRecordId(tasks) {
  const catalog = await taskAttachmentsFromStorage(pool, tasks);
  // Validate storage configuration before any Asana project is created.
  for (const files of catalog.values()) {
    for (const file of files) await attachmentDownloadUrl(file);
  }
  return catalog;
}

async function refreshBendingTemplateFlagsFromAirtable() {
  return { skipped: "Hawley owns template flags; Airtable refresh retired.", changed: 0 };
}

async function legacyRefreshBendingTemplateFlagsFromAirtable() {
  const token = process.env.AIRTABLE_PAT;
  const baseId = process.env.AIRTABLE_BASE || process.env.AIRTABLE_BASE_ID;
  if (!token || !baseId) return { skipped: "Airtable credentials are not configured." };

  const records = [];
  let offset = "";
  do {
    const url = new URL(`${ADMIN_AIRTABLE_API_BASE}/${encodeURIComponent(baseId)}/${encodeURIComponent(ADMIN_AIRTABLE_TASKS_TABLE)}`);
    url.searchParams.set("pageSize", "100");
    url.searchParams.append("fields[]", "Has Bending?");
    if (offset) url.searchParams.set("offset", offset);
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    const responseText = await response.text();
    if (!response.ok) throw new Error(`Airtable bending-flag refresh failed (${response.status}).`);
    const payload = JSON.parse(responseText);
    records.push(...(payload.records || []));
    offset = payload.offset || "";
  } while (offset);

  if (!records.length) return { refreshed: 0 };
  const recordIds = records.map(record => record.id);
  const flags = records.map(record => Boolean(record.fields?.["Has Bending?"]));
  const client = await writePool.connect();
  try {
    await client.query("begin");
    await client.query(
      `
        update raw.airtable_tasks task
        set fields_json = jsonb_set(coalesce(task.fields_json, '{}'::jsonb), array['Has Bending?'], to_jsonb(source.has_bending), true),
            synced_at = now()
        from unnest($1::text[], $2::boolean[]) as source(record_id, has_bending)
        where task.record_id = source.record_id
      `,
      [recordIds, flags]
    );
    const updated = await client.query(
      `
        update hb.task_templates template
        set has_bending = source.has_bending,
            normalized_at = now()
        from unnest($1::text[], $2::boolean[]) as source(task_record_id, has_bending)
        where template.task_record_id = source.task_record_id
          and template.has_bending is distinct from source.has_bending
        returning template.task_record_id
      `,
      [recordIds, flags]
    );
    await client.query("commit");
    return { refreshed: records.length, changed: updated.rowCount || 0 };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function insertAdminProjectCreationRows(preview, runId, projectName, actor, requestJson) {
  const client = await writePool.connect();
  const runSchedule = preview.schedule || {};
  try {
    await client.query("begin");
    await client.query(
      `
        insert into hb.project_creation_runs (
          project_creation_run_id,
          project_name,
          project_type,
          status,
          actor_email,
          production_record_id,
          cycle_record_id,
          cycle_label,
          phase_record_id,
          phase_name,
          vin,
          task_count,
          estimated_seconds,
          request_json
        )
        values ($1, $2, $3, 'started', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
      `,
      [
        runId,
        projectName,
        preview.projectType,
        actor?.email || "",
        runSchedule.production_record_id || null,
        runSchedule.cycle_record_id || null,
        runSchedule.cycle_key || projectCreatorAsanaCycleLabel(runSchedule) || null,
        runSchedule.phase_record_id || null,
        projectCreatorPhaseName(runSchedule),
        preview.projectType === "VIN" ? String(preview.selectedVin || "") : "",
        preview.tasks.length,
        Number(preview.estimatedSeconds || 0),
        JSON.stringify(requestJson || {})
      ]
    );

    for (const task of preview.tasks) {
      const schedule = task.schedule || runSchedule;
      const estimatedSeconds = Number(task.estimated_batch_task_time_seconds || task.estimated_task_time_seconds || 0);
      const fieldsJson = {
        nativeKey: task.nativeKey,
        projectCreationRunId: runId,
        projectType: preview.projectType,
        selectedVin: preview.selectedVin,
        selectedCycleNumber: preview.selectedCycleNumber,
        selectedCycleRecordId: preview.selectedCycleRecordId,
        selectedCycleYear: preview.selectedCycleYear,
        selectedCycleKey: preview.selectedCycleKey,
        sourceTaskTemplate: task.task_record_id,
        sourceProductionSchedule: schedule.production_record_id,
        vinSource: task.vinSource,
        attachmentFiles: task.attachment_files_json || []
      };
      await client.query(
        `
          insert into hb.rev1_task_instances (
            task_instance_rev1_key,
            airtable_key,
            asana_section,
            parent_task_name,
            task_name,
            task_description,
            task_order,
            status,
            task_status,
            task_completed,
            worker_record_id,
            worker_name,
            worker_email,
            assignee_email,
            phase_record_id,
            phase_label,
            section_column,
            phase_cycle_bucket_key,
            phase_cycle_key,
            cycle_record_id,
            cycle_label,
            vin,
            vin_text,
            line_schedule_record_id,
            tasks_record_id,
            tasks_key,
            model_type,
            start_date,
            end_date,
            quantity,
            estimated_task_time_seconds,
            estimated_batch_task_time_seconds,
            allocated_hours,
            completed_est_hours,
            open_est_hours,
            days_in_cycle,
            document_link,
            attachment_summary,
            is_subtask,
            asana_portfolio_gid,
            asana_portfolio_name,
            active_in_production,
            production_match_status,
            sync_status,
            rev1_import_notes,
            fields_json,
            source_system,
            source_synced_at
          )
          values (
            $1, $1, $2, $3, $4, $5, $6, 'Not Started', 'Open', false,
            $7, $8, $9, $9, $10, $11, $12, $13, $13, $14, $15, $16, $17,
            $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, 0, $27, $28,
            $29, $30, $31, $32, $33, true, 'hawley_project_creator_pending', false, $34, $35::jsonb,
            'hawley_project_creator', now()
          )
          on conflict (task_instance_rev1_key)
          where source_system = 'hawley_project_creator'
            and task_instance_rev1_key is not null
          do update set
            asana_section = excluded.asana_section,
            parent_task_name = excluded.parent_task_name,
            task_name = excluded.task_name,
            task_description = excluded.task_description,
            task_order = excluded.task_order,
            worker_record_id = excluded.worker_record_id,
            worker_name = excluded.worker_name,
            worker_email = excluded.worker_email,
            assignee_email = excluded.assignee_email,
            phase_record_id = excluded.phase_record_id,
            phase_label = excluded.phase_label,
            section_column = excluded.section_column,
            phase_cycle_bucket_key = excluded.phase_cycle_bucket_key,
            phase_cycle_key = excluded.phase_cycle_key,
            cycle_record_id = excluded.cycle_record_id,
            cycle_label = excluded.cycle_label,
            vin = excluded.vin,
            vin_text = excluded.vin_text,
            line_schedule_record_id = excluded.line_schedule_record_id,
            tasks_record_id = excluded.tasks_record_id,
            tasks_key = excluded.tasks_key,
            model_type = excluded.model_type,
            start_date = excluded.start_date,
            end_date = excluded.end_date,
            quantity = excluded.quantity,
            estimated_task_time_seconds = excluded.estimated_task_time_seconds,
            estimated_batch_task_time_seconds = excluded.estimated_batch_task_time_seconds,
            allocated_hours = excluded.allocated_hours,
            open_est_hours = excluded.open_est_hours,
            days_in_cycle = excluded.days_in_cycle,
            document_link = excluded.document_link,
            attachment_summary = excluded.attachment_summary,
            is_subtask = excluded.is_subtask,
            asana_portfolio_gid = excluded.asana_portfolio_gid,
            asana_portfolio_name = excluded.asana_portfolio_name,
            active_in_production = excluded.active_in_production,
            production_match_status = excluded.production_match_status,
            rev1_import_notes = excluded.rev1_import_notes,
            fields_json = excluded.fields_json,
            source_synced_at = excluded.source_synced_at
          where hb.rev1_task_instances.asana_task_gid is null
        `,
        [
          task.nativeKey,
          task.asanaSection,
          task.parent_task_name || null,
          task.task_name,
          task.task_description || null,
          task.task_order,
          task.primary_worker_record_id || null,
          task.primary_worker_name || null,
          task.assignee_email || null,
          schedule.phase_record_id || null,
          task.phaseLabel || null,
          task.sectionColumn || null,
          projectCreatorPhaseCycleKey(schedule),
          schedule.cycle_record_id || null,
          schedule.cycle_key || projectCreatorAsanaCycleLabel(schedule) || null,
          task.vin ?? null,
          task.vin === null || task.vin === undefined ? null : String(task.vin),
          schedule.production_record_id,
          task.task_record_id,
          task.tasks_key || null,
          projectCreatorArray(task.vinModelTypes).join(", ") || null,
          schedule.start_date || null,
          schedule.end_date || null,
          task.quantity ?? 1,
          task.estimated_task_time_seconds || null,
          task.estimated_batch_task_time_seconds || null,
          secondsToHours(estimatedSeconds),
          schedule.days_in_cycle || null,
          task.document_link || null,
          task.attachment_summary || null,
          Boolean(task.isSubtask),
          preview.projectType === "Fabrication" ? ADMIN_PROJECT_PORTFOLIOS.Fabrication : null,
          preview.projectType === "Fabrication" ? ADMIN_PROJECT_PORTFOLIO_NAMES.Fabrication : null,
          `Created by Hawley admin project creator run ${runId}.`,
          JSON.stringify(fieldsJson)
        ]
      );
    }

    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function updateAdminProjectCreationResult(runId, status, result) {
  await writePool.query(
    `
      update hb.project_creation_runs
      set status = $2,
          asana_project_gid = coalesce($3, asana_project_gid),
          root_task_count = $4,
          subtask_count = $5,
          error_message = $6,
          result_json = $7::jsonb,
          completed_at = now()
      where project_creation_run_id = $1
    `,
    [
      runId,
      status,
      result?.asanaProjectGid || null,
      Number(result?.rootTaskCount || 0),
      Number(result?.subtaskCount || 0),
      result?.errorMessage || null,
      JSON.stringify(result || {})
    ]
  );
}

async function updateAdminProjectTaskAsanaLinks(createdTasks, projectGid, projectName) {
  for (const row of createdTasks) {
    await writePool.query(
      `
        update hb.rev1_task_instances
        set asana_task_gid = $2,
            asana_project_gid = $3,
            asana_project_name = $4,
            parent_asana_task_gid = $5,
            sync_status = true,
            production_match_status = 'hawley_project_creator_asana_created',
            last_synced_at = now()::text,
            source_synced_at = now()
        where task_instance_rev1_key = $1
          and source_system = 'hawley_project_creator'
      `,
      [row.nativeKey, row.asanaTaskGid, projectGid, projectName, row.parentAsanaTaskGid || null]
    );
  }
}

async function adminProjectCreationTaskLinks(runId) {
  if (!runId) return new Map();
  const result = await writePool.query(
    `
      select fields_json ->> 'nativeKey' as native_key, asana_task_gid, parent_asana_task_gid
      from hb.rev1_task_instances
      where source_system = 'hawley_project_creator'
        and fields_json ->> 'projectCreationRunId' = $1
        and nullif(asana_task_gid, '') is not null
    `,
    [runId]
  );
  return new Map(result.rows.map(row => [String(row.native_key || ""), row]));
}

async function adminForEachWithConcurrency(items, limit, action) {
  const queue = [...items];
  const workerCount = Math.min(Math.max(1, Number(limit) || 1), queue.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (queue.length) {
      const item = queue.shift();
      if (item) await action(item);
    }
  }));
}

async function createAdminAsanaProjectFromPreview(token, preview, projectName, runId = "", existingProjectGid = "") {
  // Require the complete permanent attachment catalog before the Asana
  // project exists so an incomplete migration cannot leave another project shell.
  const freshAttachmentsByRecordId = await adminStoredTaskAttachmentsByRecordId(preview.tasks);
  const projectGid = String(existingProjectGid || "").trim() || await createAdminAsanaProject(token, projectName, runId);
  if (runId) {
    await updateAdminProjectCreationResult(runId, "project_created", {
      asanaProjectGid: projectGid
    });
  }
  await adminAddProjectToPortfolio(token, projectGid, preview.portfolioType || preview.projectType);
  await adminAttachProjectCustomFields(token, projectGid);
  const registry = await adminCustomFieldRegistry(token, projectGid);
  if (preview.projectType === "VIN") {
    await adminEnsureEnumOption(token, registry, "VIN", preview.selectedVin);
  }
  const userGidsByEmail = await adminAsanaUserGidsByEmail(token);
  const sectionByLabel = {};
  const existingSections = await adminProjectSections(token, projectGid);
  for (const section of existingSections || []) {
    const key = projectCreatorNormalizeKey(section.name);
    if (key && !sectionByLabel[key]) sectionByLabel[key] = section.gid;
  }
  for (const task of preview.tasks) {
    const label = task.asanaSection || task.phaseLabel || "Unassigned";
    const key = projectCreatorNormalizeKey(label);
    if (!sectionByLabel[key]) {
      const section = await adminCreateAsanaSection(token, projectGid, label);
      sectionByLabel[key] = section.gid;
    }
  }

  const recordsByScopedName = new Map();
  for (const task of preview.tasks) {
    const nameKey = projectCreatorNormalizeKey(task.task_name);
    const scheduleKey = task.schedule?.production_record_id || "";
    const key = `${scheduleKey}::${nameKey}`;
    if (nameKey && !recordsByScopedName.has(key)) recordsByScopedName.set(key, task);
  }

  const childrenByParentKey = new Map();
  const rootTasks = [];
  for (const task of preview.tasks) {
    const parentKey = projectCreatorNormalizeKey(task.parent_task_name);
    const scheduleKey = task.schedule?.production_record_id || "";
    const parent = parentKey ? recordsByScopedName.get(`${scheduleKey}::${parentKey}`) : null;
    if (!parent || parent.nativeKey === task.nativeKey) {
      rootTasks.push(task);
      continue;
    }
    if (!childrenByParentKey.has(parent.nativeKey)) childrenByParentKey.set(parent.nativeKey, []);
    childrenByParentKey.get(parent.nativeKey).push(task);
  }

  const createdTasks = [];
  const attachmentWarnings = [];
  const existingTaskLinks = await adminProjectCreationTaskLinks(runId);
  let rootTaskCount = 0;
  let subtaskCount = 0;

  async function createTree(task, parentGid = null) {
    const existing = existingTaskLinks.get(String(task.nativeKey || ""));
    let asanaTaskGid = existing?.asana_task_gid || "";
    if (!asanaTaskGid) {
      const sectionGid = sectionByLabel[projectCreatorNormalizeKey(task.asanaSection || task.phaseLabel || "Unassigned")];
      const asanaTask = await adminCreateAsanaTask(token, projectGid, sectionGid, parentGid, task, preview, registry, userGidsByEmail);
      asanaTaskGid = asanaTask.gid;
      const createdTask = {
        nativeKey: task.nativeKey,
        asanaTaskGid,
        parentAsanaTaskGid: parentGid
      };
      createdTasks.push(createdTask);
      // Save each link immediately so any later failure remains visible and recoverable.
      await updateAdminProjectTaskAsanaLink(createdTask, projectGid, projectName);
      const attachments = freshAttachmentsByRecordId.get(task.task_record_id) || [];
      const warnings = await adminUploadTaskAttachments(token, asanaTaskGid, attachments);
      attachmentWarnings.push(...warnings.map(warning => ({ taskName: task.task_name, ...warning })));
    }
    if (parentGid) subtaskCount += 1;
    else rootTaskCount += 1;
    for (const child of childrenByParentKey.get(task.nativeKey) || []) {
      await createTree(child, asanaTaskGid);
    }
  }

  await adminForEachWithConcurrency(rootTasks, 3, task => createTree(task));

  return {
    asanaProjectGid: projectGid,
    projectType: preview.projectType,
    projectName,
    rootTaskCount,
    subtaskCount,
    attachmentWarnings,
    createdTasks
  };
}

async function adminRecoverableProjectCreationRun(preview, projectName) {
  const schedule = preview?.schedule || {};
  const criteria = [
    "status in ('started', 'project_created', 'failed')",
    "project_name = $1",
    "project_type = $2",
    "nullif(asana_project_gid, '') is not null"
  ];
  const values = [projectName, preview?.projectType || ""];
  if (preview?.projectType === "VIN" && preview?.selectedVin !== null && preview?.selectedVin !== undefined) {
    values.push(String(preview.selectedVin));
    criteria.push(`vin = $${values.length}`);
  } else if (schedule.cycle_record_id) {
    values.push(schedule.cycle_record_id);
    criteria.push(`cycle_record_id = $${values.length}`);
  }
  const result = await writePool.query(
    `
      select project_creation_run_id, asana_project_gid
      from hb.project_creation_runs
      where ${criteria.join(" and ")}
      order by created_at desc
      limit 1
    `,
    values
  );
  return result.rows[0] || null;
}

async function runAdminProjectCreation({ token, preview, projectName, projectType, runId, existingProjectGid = "" }) {
  try {
    const result = await createAdminAsanaProjectFromPreview(
      token,
      preview,
      projectName,
      runId,
      existingProjectGid
    );
    await updateAdminProjectTaskAsanaLinks(result.createdTasks, result.asanaProjectGid, projectName);
    let asanaMirror = { ok: true };
    try {
      asanaMirror = await runAdminProjectAsanaMirrorSync(projectType, result.asanaProjectGid);
    } catch (error) {
      asanaMirror = { ok: false, error: error.message || String(error) };
    }
    let downstreamRebuild = { ok: true };
    try {
      downstreamRebuild = await runAdminProjectDownstreamRebuild();
    } catch (error) {
      downstreamRebuild = { ok: false, error: error.message || String(error) };
    }
    const completedResult = { ...result, asanaMirror, downstreamRebuild };
    await updateAdminProjectCreationResult(runId, "success", completedResult);
    console.log("[hawley-project-creator]", JSON.stringify({
      runId,
      projectName,
      status: "success",
      rootTaskCount: result.rootTaskCount,
      subtaskCount: result.subtaskCount
    }));
    return completedResult;
  } catch (error) {
    const failure = {
      errorMessage: error.message || "Project creation failed.",
      statusCode: error.statusCode || 500
    };
    console.error("[hawley-project-creator]", JSON.stringify({
      runId,
      projectName,
      statusCode: failure.statusCode,
      error: failure.errorMessage
    }));
    await updateAdminProjectCreationResult(runId, "failed", failure);
    throw error;
  }
}

async function handleAdminProjectCreate(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);

  if (!ADMIN_PROJECT_CREATE_ENABLED) {
    throw actionError("Project creation is in preview mode. Enable HAWLEY_ADMIN_PROJECT_CREATE_ENABLED after the Asana write path is reviewed.", 409, {
      code: "PROJECT_CREATE_PREVIEW_ONLY"
    });
  }

  const token = process.env.ASANA_PAT;
  if (!token) {
    throw actionError("ASANA_PAT is not configured for admin project creation.", 503, {
      code: "ASANA_PAT_MISSING"
    });
  }

  const projectType = adminProjectType(body.projectType || "VIN");
  const requestedCycleIdentity = cycleIdentity({
    cycleRecordId: body.cycleRecordId || body.cycle_record_id || body.selectedCycleRecordId,
    cycleNumber: adminCycleNumber(body.cycle || body.cycleNumber || body.selectedCycleNumber),
    cycleYear: body.cycleYear || body.cycle_year || body.selectedCycleYear,
    cycleLabel: body.cycleKey || body.cycle_key || body.selectedCycleKey || body.cycle || body.cycleLabel
  });
  const selectedVin = projectCreatorVinNumber(body.vin || body.selectedVin);
  if (projectType === "VIN" && selectedVin === null) {
    throw actionError("Select a VIN before creating a VIN project.", 400, {
      code: "VIN_REQUIRED"
    });
  }
  if (projectType === "VIN" && (await pool.query("select 1 from hb.release_pilots where vin = $1", [String(selectedVin)])).rowCount) {
    throw actionError(`VIN ${selectedVin} is in the phase release pilot; release its phases from the Releases tab.`, 409, {
      code: "VIN_IN_RELEASE_PILOT"
    });
  }
  const scheduleData = await adminProjectCreatorScheduleData(projectType, requestedCycleIdentity);
  const selectedCycle = scheduleData.selectedCycle;
  const cycleNumber = Number(selectedCycle?.cycle_number || 0) || null;
  if (projectType === "Fabrication" && (!cycleNumber || !selectedCycle?.cycle_year)) {
    throw actionError("Select a year-qualified cycle before creating a Fabrication project.", 400, {
      code: "CYCLE_REQUIRED"
    });
  }
  const requestedProjectName = String(body.projectName || "").trim();
  const preview = await adminProjectCreatorPreview({
    projectType,
    cycleNumber,
    selectedCycle,
    selectedVin,
    projectName: requestedProjectName,
    allScheduleRows: scheduleData.allScheduleRows,
    selectedCycleRows: scheduleData.selectedCycleRows
  });
  if (!preview?.tasks?.length) {
    throw actionError("No creatable task instances were generated for this project scope.", 409, {
      code: "NO_PROJECT_TASKS",
      skipped: preview?.skipped || {}
    });
  }
  const projectName = requestedProjectName || preview.projectName || adminProjectNameForPreview(projectType, {
    vin: selectedVin,
    cycleNumber,
    cycleRecordId: selectedCycle?.cycle_record_id,
    cycleYear: selectedCycle?.cycle_year,
    cycleKey: selectedCycle?.cycle_key
  });
  const recoverableRun = (preview.existingNativePendingTasks || preview.existingSyncedTasks || preview.existingLinkedScheduleRows)
    ? await adminRecoverableProjectCreationRun(preview, projectName)
    : null;
  if (preview.existingSyncedTasks && !recoverableRun) {
    throw actionError("This project scope already has Asana-linked task instances. Pick an unsynced future VIN/cycle scope for the test create.", 409, {
      code: "PROJECT_TASKS_ALREADY_SYNCED",
      existingSyncedTasks: preview.existingSyncedTasks
    });
  }
  if (preview.existingLegacyTasks) {
    throw actionError("This project scope already has legacy task instances. Pick a clean future VIN/cycle scope or migrate those rows before using the Postgres-first test create.", 409, {
      code: "PROJECT_TASKS_ALREADY_EXIST",
      existingLegacyTasks: preview.existingLegacyTasks
    });
  }
  if (preview.existingLinkedScheduleRows && !recoverableRun) {
    throw actionError("At least one selected Production row already has Task Instances Rev1 links. The current project creator treats the whole scope as already instantiated.", 409, {
      code: "PROJECT_SCHEDULE_ALREADY_INSTANTIATED",
      existingLinkedScheduleRows: preview.existingLinkedScheduleRows
    });
  }
  if (preview.existingNativePendingTasks && !recoverableRun) {
    throw actionError("This project scope has a pending or failed Hawley creation run. Inspect the latest run before retrying so an Asana project is not duplicated.", 409, {
      code: "PROJECT_CREATE_PENDING_REVIEW",
      existingNativePendingTasks: preview.existingNativePendingTasks
    });
  }

  const runId = recoverableRun?.project_creation_run_id || crypto.randomUUID();
  if (!recoverableRun) {
    await insertAdminProjectCreationRows(preview, runId, projectName, actor, body);
  } else {
    await writePool.query(`
      update hb.project_creation_runs
      set status = 'started',
          error_message = null,
          completed_at = null
      where project_creation_run_id = $1
    `, [runId]);
    console.warn("[hawley-project-creator]", JSON.stringify({
      runId,
      projectName,
      recoveredAsanaProjectGid: recoverableRun.asana_project_gid,
      reason: "resuming_failed_project_creation_run"
    }));
  }

  // Project creation can involve hundreds of Asana tasks. Queue the work after
  // the response is sent so an App Platform request deadline cannot leave the
  // user staring at a gateway error while durable task links continue to save.
  setImmediate(() => {
    runAdminProjectCreation({
      token,
      preview,
      projectName,
      projectType,
      runId,
      existingProjectGid: recoverableRun?.asana_project_gid || ""
    }).catch(() => {});
  });
  return {
      ok: true,
      queued: true,
      message: `${recoverableRun ? "Resuming" : "Creating"} ${projectName} in the background. Reload Project Creator to see its progress.`,
      runId,
      asanaProjectGid: recoverableRun?.asana_project_gid || ""
  };
}

async function handleAdminProjectCreationCleanup(req) {
  const actor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
  requireAdminActor(actor);
  const body = await readJsonBody(req);
  const runId = String(body.runId || "").trim();
  if (!runId) throw actionError("runId is required.", 400, { code: "PROJECT_RUN_ID_REQUIRED" });

  const runLookup = await writePool.query(
    `select project_creation_run_id, project_name, status, vin, asana_project_gid from hb.project_creation_runs where project_creation_run_id = $1`,
    [runId]
  );
  const existingRun = runLookup.rows[0];
  if (!existingRun) throw actionError("Project creation run was not found.", 404, { code: "PROJECT_RUN_NOT_FOUND" });
  if (existingRun.status !== "failed") {
    throw actionError("Only failed project creation runs can be cleaned up.", 409, { code: "PROJECT_RUN_CLEANUP_BLOCKED" });
  }
  if (existingRun.asana_project_gid) {
    if (body.deleteAsanaProject !== true) {
      throw actionError("Confirm deletion of the failed Asana project before resetting this run.", 409, {
        code: "PROJECT_RUN_ASANA_DELETE_CONFIRMATION_REQUIRED"
      });
    }
    const token = process.env.ASANA_PAT;
    if (!token) throw actionError("ASANA_PAT is not configured for failed project cleanup.", 503);
    try {
      await adminAsanaRequest(token, `/projects/${existingRun.asana_project_gid}`, "DELETE");
    } catch (error) {
      if (error.statusCode !== 404) throw error;
    }
  }

  const client = await writePool.connect();
  try {
    await client.query("begin");
    const runResult = await client.query(
      `
        select project_creation_run_id, project_name, status, vin, asana_project_gid
        from hb.project_creation_runs
        where project_creation_run_id = $1
        for update
      `,
      [runId]
    );
    const run = runResult.rows[0];
    if (!run) throw actionError("Project creation run was not found.", 404, { code: "PROJECT_RUN_NOT_FOUND" });
    if (run.status !== "failed") {
      throw actionError("Only failed runs can be cleaned up.", 409, {
        code: "PROJECT_RUN_CLEANUP_BLOCKED",
        status: run.status
      });
    }

    const linkedResult = await client.query(
      `
        select count(*)::int as count
        from hb.rev1_task_instances
        where source_system = 'hawley_project_creator'
          and fields_json ->> 'projectCreationRunId' = $1
          and (asana_task_gid is not null or asana_project_gid is not null)
      `,
      [runId]
    );
    if (Number(linkedResult.rows[0]?.count || 0) > 0 && !run.asana_project_gid) {
      throw actionError("Cleanup blocked because this run has Asana-linked tasks.", 409, {
        code: "PROJECT_RUN_HAS_ASANA_LINKS"
      });
    }

    const taskDelete = await client.query(
      `
        delete from hb.rev1_task_instances
        where source_system = 'hawley_project_creator'
          and fields_json ->> 'projectCreationRunId' = $1
      `,
      [runId]
    );
    await client.query("delete from hb.project_creation_runs where project_creation_run_id = $1", [runId]);
    await client.query("commit");
    return {
      ok: true,
      runId,
      projectName: run.project_name || "",
      vin: run.vin || "",
      deletedTaskInstances: taskDelete.rowCount || 0,
      deletedAsanaProject: Boolean(run.asana_project_gid),
      deletedRuns: 1
    };
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function updateAdminProjectTaskAsanaLink(createdTask, projectGid, projectName) {
  await updateAdminProjectTaskAsanaLinks([createdTask], projectGid, projectName);
}

function runAdminProjectAsanaMirrorSync(projectType, projectGid) {
  const portfolio = projectType === "Fabrication" ? "fabrication" : projectType === "Frames" ? "frames" : projectType === "CNC" ? "cnc" : "vin";
  return runAsanaScopeMirrorSync(portfolio, projectGid);
}

function runAsanaScopeMirrorSync(scope, projectGid = "") {
  const args = ["run", "pg:pull:asana", "--", "--portfolio", scope];
  if (projectGid) args.push("--project", projectGid);
  return new Promise((resolve, reject) => {
    const child = spawn(npmCommand(), args, {
      cwd: repoRoot,
      env: process.env,
      windowsHide: true
    });
    let output = "";
    const capture = chunk => {
      output = `${output}${String(chunk || "")}`.slice(-12000);
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);
    child.once("error", reject);
    child.once("exit", code => {
      if (code === 0) resolve({ ok: true, outputTail: output.trim().slice(-2000) });
      else reject(new Error(`Hawley project Asana mirror sync exited ${code}: ${output.trim().slice(-2000)}`));
    });
  });
}

async function refreshEngineeringChangesProjectScope() {
  if (!process.env.ASANA_PAT || !syncDatabaseConfigured()) return;
  try {
    await runAsanaScopeMirrorSync("engineering");
    await runAdminProjectDownstreamRebuild();
    console.log("[hawley-engineering-changes] initial mirror and read-model rebuild completed.");
  } catch (error) {
    // This is a non-blocking startup refresh. The nightly full refresh retries
    // it, and a transient Asana problem must never prevent worker operations.
    console.error(`[hawley-engineering-changes] initial mirror failed: ${error.message || String(error)}`);
  }
}

async function refreshVin2025PortfolioScope() {
  const portfolioGid = process.env.HAWLEY_ASANA_VINS_2025_PORTFOLIO_GID || "1209131297411860";
  if (!process.env.ASANA_PAT || !syncDatabaseConfigured()) {
    vin2025InitialMirrorState.enabled = false;
    vin2025InitialMirrorState.reason = "disabled: Asana or sync database is not configured";
    return;
  }

  vin2025InitialMirrorState.running = true;
  vin2025InitialMirrorState.startedAt = new Date().toISOString();
  vin2025InitialMirrorState.finishedAt = "";
  vin2025InitialMirrorState.lastError = "";
  vin2025InitialMirrorState.reason = "checking mirrored project count";
  try {
    const existing = await writePool.query(`
      select count(*)::integer as project_count
      from raw.asana_portfolio_projects
      where portfolio_gid = $1
    `, [portfolioGid]);
    const projectCount = Number(existing.rows[0]?.project_count || 0);
    vin2025InitialMirrorState.projectCount = projectCount;

    if (projectCount >= vin2025InitialMirrorState.requiredProjectCount) {
      vin2025InitialMirrorState.reason = "already mirrored";
      return;
    }

    vin2025InitialMirrorState.reason = `mirroring VINs - 2025 (${projectCount}/${vin2025InitialMirrorState.requiredProjectCount} projects present)`;
    await runAsanaScopeMirrorSync("vin2025");
    await runAdminProjectDownstreamRebuild();

    const refreshed = await writePool.query(`
      select count(*)::integer as project_count
      from raw.asana_portfolio_projects
      where portfolio_gid = $1
    `, [portfolioGid]);
    vin2025InitialMirrorState.projectCount = Number(refreshed.rows[0]?.project_count || 0);
    vin2025InitialMirrorState.reason = vin2025InitialMirrorState.projectCount >= vin2025InitialMirrorState.requiredProjectCount
      ? "initial mirror completed"
      : `mirror completed with ${vin2025InitialMirrorState.projectCount}/${vin2025InitialMirrorState.requiredProjectCount} projects`;
    console.log("[hawley-vin-2025]", JSON.stringify(vin2025InitialMirrorState));
  } catch (error) {
    vin2025InitialMirrorState.lastError = error.message || String(error);
    vin2025InitialMirrorState.reason = "initial mirror failed; nightly refresh will retry";
    console.error(`[hawley-vin-2025] initial mirror failed: ${vin2025InitialMirrorState.lastError}`);
  } finally {
    vin2025InitialMirrorState.running = false;
    vin2025InitialMirrorState.finishedAt = new Date().toISOString();
  }
}

// Mirrors the Service portfolios once after the deploy that adds them; the event watcher and nightly refresh take over.
async function refreshServicePortfolioScope() {
  if (!process.env.ASANA_PAT || !syncDatabaseConfigured()) return;
  try {
    const existing = await writePool.query("select 1 from raw.asana_portfolio_projects where portfolio_name ilike 'Service%' limit 1");
    if (existing.rows.length) return;
    await runAsanaScopeMirrorSync("service");
    await runAdminProjectDownstreamRebuild();
    console.log("[hawley-service] initial mirror and read-model rebuild completed.");
  } catch (error) {
    console.error(`[hawley-service] initial mirror failed; nightly refresh will retry: ${error.message || String(error)}`);
  }
}

async function registerUnmirroredAdminProjects() {
  const result = await writePool.query(`
    select run.project_creation_run_id, run.project_type, run.project_name, run.asana_project_gid
    from hb.project_creation_runs run
    where run.status = 'success'
      and nullif(run.asana_project_gid, '') is not null
      and not exists (
        select 1
        from raw.asana_projects project
        where project.gid = run.asana_project_gid
      )
    order by run.completed_at nulls last, run.created_at
    limit 25
  `);
  if (!result.rows.length) return { registered: 0 };

  const registered = [];
  for (const run of result.rows) {
    try {
      await runAdminProjectAsanaMirrorSync(run.project_type, run.asana_project_gid);
      await writePool.query(`
        update hb.project_creation_runs
        set result_json = coalesce(result_json, '{}'::jsonb) || jsonb_build_object(
          'asanaMirrorRegisteredAt', now()::text
        )
        where project_creation_run_id = $1
      `, [run.project_creation_run_id]);
      registered.push(run.project_name || run.asana_project_gid);
    } catch (error) {
      console.error("[hawley-project-creator]", JSON.stringify({
        action: "asana_mirror_registration_failed",
        projectGid: run.asana_project_gid,
        error: error.message || String(error)
      }));
    }
  }

  if (registered.length) await runAdminProjectDownstreamRebuild();
  console.log("[hawley-project-creator]", JSON.stringify({
    action: "asana_mirror_registration",
    registered
  }));
  return { registered: registered.length };
}

function runAdminProjectDownstreamRebuild() {
  return new Promise((resolve, reject) => {
    const child = spawn(npmCommand(), ["run", "pg:build:hb"], {
      cwd: repoRoot,
      env: process.env,
      windowsHide: true
    });
    let output = "";
    const capture = chunk => {
      output = `${output}${String(chunk || "")}`.slice(-12000);
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);
    child.once("error", reject);
    child.once("exit", code => {
      if (code === 0) resolve({ ok: true, outputTail: output.trim().slice(-2000) });
      else reject(new Error(`Hawley downstream rebuild exited ${code}: ${output.trim().slice(-2000)}`));
    });
  });
}

async function repairAuthorizedVin327CycleFields() {
  const token = process.env.ASANA_PAT;
  if (!token) return;
  const runResult = await writePool.query(`
    select project_creation_run_id, asana_project_gid, result_json
    from hb.project_creation_runs
    where status = 'success'
      and vin = '327'
      and asana_project_gid is not null
      and coalesce(result_json ->> 'cycleFieldRepairAt', '') = ''
    order by completed_at desc nulls last, created_at desc
    limit 1
  `);
  const run = runResult.rows[0];
  if (!run) return;

  const taskResult = await writePool.query(`
    select
      ti.asana_task_gid,
      ps.cycle_number,
      ps.cycle_label,
      ps.short_cycle_label,
      ps.start_date::text,
      ps.end_date::text
    from hb.rev1_task_instances ti
    join hb.production_schedule ps
      on ps.production_record_id = ti.line_schedule_record_id
    where ti.asana_project_gid = $1
      and ti.asana_task_gid is not null
    order by ti.task_order nulls last, ti.task_name
  `, [run.asana_project_gid]);
  if (!taskResult.rows.length) return;

  const cycleField = await adminAsanaRequest(
    token,
    "/custom_fields/1203060130064229?opt_fields=enum_options.gid,enum_options.name,enum_options.enabled"
  );
  const optionByName = new Map(
    (cycleField.enum_options || [])
      .filter(option => option.enabled !== false)
      .map(option => [projectCreatorNormalizeKey(option.name), option.gid])
  );
  const actions = [];
  const missing = new Set();
  for (const row of taskResult.rows) {
    const label = projectCreatorAsanaCycleLabel(row);
    const optionGid = optionByName.get(projectCreatorNormalizeKey(label));
    if (!optionGid) {
      missing.add(label);
      continue;
    }
    actions.push({
      method: "put",
      relative_path: `/tasks/${row.asana_task_gid}`,
      data: { custom_fields: { "1203060130064229": optionGid } }
    });
  }
  if (missing.size) throw new Error(`VIN 327 cycle repair is missing Asana options: ${Array.from(missing).join(", ")}`);

  for (let index = 0; index < actions.length; index += 10) {
    const results = await adminAsanaRequest(token, "/batch", "POST", { actions: actions.slice(index, index + 10) });
    const failed = (results || []).find(result => Number(result.status_code || 500) >= 400);
    if (failed) throw new Error(`VIN 327 cycle repair batch failed with ${failed.status_code}.`);
  }
  await writePool.query(`
    update hb.project_creation_runs
    set result_json = coalesce(result_json, '{}'::jsonb) || jsonb_build_object(
      'cycleFieldRepairAt', now()::text,
      'cycleFieldRepairTasks', $2::int
    )
    where project_creation_run_id = $1
  `, [run.project_creation_run_id, actions.length]);
  console.log("[hawley-project-creator]", JSON.stringify({
    action: "cycle_field_repair",
    vin: 327,
    projectGid: run.asana_project_gid,
    updatedTasks: actions.length
  }));
}

async function repairAuthorizedVin327PhaseASections() {
  const token = process.env.ASANA_PAT;
  if (!token) return;
  const runResult = await writePool.query(`
    select project_creation_run_id, asana_project_gid
    from hb.project_creation_runs
    where status = 'success'
      and vin = '327'
      and asana_project_gid is not null
      and coalesce(result_json ->> 'phaseASectionRepairAt', '') = ''
    order by completed_at desc nulls last, created_at desc
    limit 1
  `);
  const run = runResult.rows[0];
  if (!run) return;

  const taskResult = await writePool.query(`
    select
      ti.asana_task_gid,
      ps.phase_name,
      ps.section_column,
      ps.asana_section
    from hb.rev1_task_instances ti
    join hb.production_schedule ps
      on ps.production_record_id = ti.line_schedule_record_id
    where ti.asana_project_gid = $1
      and ti.asana_task_gid is not null
      and coalesce(ti.is_subtask, false) = false
    order by ti.task_order nulls last, ti.task_name
  `, [run.asana_project_gid]);
  const phaseARows = taskResult.rows.filter(row =>
    projectCreatorDisplayPhase(projectCreatorPhaseName(row)) === "Phase A"
  );
  const splitRows = phaseARows.map(row => ({
    ...row,
    targetSection: projectCreatorSectionFields("VIN", row).asanaSection
  })).filter(row => row.targetSection === "Phase A - Lower" || row.targetSection === "Phase A - Upper");
  if (!splitRows.length) throw new Error("VIN 327 Phase A repair found no Lower or Upper task rows.");

  const sections = await adminProjectSections(token, run.asana_project_gid);
  const sectionByName = new Map((sections || []).map(section => [projectCreatorNormalizeKey(section.name), section]));
  for (const name of ["Phase A - Lower", "Phase A - Upper"]) {
    const key = projectCreatorNormalizeKey(name);
    if (!sectionByName.has(key)) {
      const section = await adminCreateAsanaSection(token, run.asana_project_gid, name);
      sectionByName.set(key, section);
    }
  }

  const actions = splitRows.map(row => ({
    method: "post",
    relative_path: `/sections/${sectionByName.get(projectCreatorNormalizeKey(row.targetSection)).gid}/addTask`,
    data: { task: row.asana_task_gid }
  }));
  for (let index = 0; index < actions.length; index += 10) {
    const results = await adminAsanaRequest(token, "/batch", "POST", { actions: actions.slice(index, index + 10) });
    const failed = (results || []).find(result => Number(result.status_code || 500) >= 400);
    if (failed) throw new Error(`VIN 327 Phase A section batch failed with ${failed.status_code}.`);
  }

  if (splitRows.length === phaseARows.length) {
    const oldSection = sectionByName.get(projectCreatorNormalizeKey("Phase A"));
    if (oldSection?.gid) await adminAsanaRequest(token, `/sections/${oldSection.gid}`, "DELETE");
  }
  await writePool.query(`
    update hb.project_creation_runs
    set result_json = coalesce(result_json, '{}'::jsonb) || jsonb_build_object(
      'phaseASectionRepairAt', now()::text,
      'phaseASectionRepairTasks', $2::int
    )
    where project_creation_run_id = $1
  `, [run.project_creation_run_id, actions.length]);
  console.log("[hawley-project-creator]", JSON.stringify({
    action: "phase_a_section_repair",
    vin: 327,
    projectGid: run.asana_project_gid,
    movedRootTasks: actions.length,
    lower: splitRows.filter(row => row.targetSection === "Phase A - Lower").length,
    upper: splitRows.filter(row => row.targetSection === "Phase A - Upper").length
  }));
}

async function clearAuthorizedVin327AssignedOnDates() {
  const token = process.env.ASANA_PAT;
  if (!token) return;
  const runResult = await writePool.query(`
    select project_creation_run_id, asana_project_gid
    from hb.project_creation_runs
    where status = 'success'
      and vin = '327'
      and asana_project_gid is not null
      and coalesce(result_json ->> 'assignedOnClearAt', '') = ''
    order by completed_at desc nulls last, created_at desc
    limit 1
  `);
  const run = runResult.rows[0];
  if (!run) return;
  const taskResult = await writePool.query(`
    select asana_task_gid
    from hb.rev1_task_instances
    where asana_project_gid = $1
      and asana_task_gid is not null
    order by task_order nulls last, task_name
  `, [run.asana_project_gid]);
  const actions = taskResult.rows.map(row => ({
    method: "put",
    relative_path: `/tasks/${row.asana_task_gid}`,
    data: { custom_fields: { "1215603865689876": null } }
  }));
  for (let index = 0; index < actions.length; index += 10) {
    const results = await adminAsanaRequest(token, "/batch", "POST", { actions: actions.slice(index, index + 10) });
    const failed = (results || []).find(result => Number(result.status_code || 500) >= 400);
    if (failed) throw new Error(`VIN 327 Assigned On clear batch failed with ${failed.status_code}.`);
  }
  await writePool.query(`
    update hb.project_creation_runs
    set result_json = coalesce(result_json, '{}'::jsonb) || jsonb_build_object(
      'assignedOnClearAt', now()::text,
      'assignedOnClearTasks', $2::int
    )
    where project_creation_run_id = $1
  `, [run.project_creation_run_id, actions.length]);
  console.log("[hawley-project-creator]", JSON.stringify({
    action: "assigned_on_clear",
    vin: 327,
    projectGid: run.asana_project_gid,
    clearedTasks: actions.length
  }));
}

async function clearAuthorizedF13AssignedOnDates() {
  const token = process.env.ASANA_PAT;
  if (!token) return;
  const runResult = await writePool.query(`
    select project_creation_run_id, asana_project_gid
    from hb.project_creation_runs
    where status = 'success'
      and project_name = 'F13.26'
      and asana_project_gid is not null
      and coalesce(result_json ->> 'assignedOnDefaultRepairAt', '') = ''
    order by completed_at desc nulls last, created_at desc
    limit 1
  `);
  const run = runResult.rows[0];
  if (!run) return;
  const taskResult = await writePool.query(`
    select asana_task_gid
    from hb.rev1_task_instances
    where asana_project_gid = $1
      and asana_task_gid is not null
      and assigned_on is not null
    order by task_order nulls last, task_name
  `, [run.asana_project_gid]);
  const actions = taskResult.rows.map(row => ({
    method: "put",
    relative_path: `/tasks/${row.asana_task_gid}`,
    data: { custom_fields: { "1215603865689876": null } }
  }));
  for (let index = 0; index < actions.length; index += 10) {
    const results = await adminAsanaRequest(token, "/batch", "POST", { actions: actions.slice(index, index + 10) });
    const failed = (results || []).find(result => Number(result.status_code || 500) >= 400);
    if (failed) throw new Error(`F13 Assigned On clear batch failed with ${failed.status_code}.`);
  }
  await writePool.query(`
    update hb.rev1_task_instances
    set assigned_on = null,
        normalized_at = now()
    where asana_project_gid = $1
      and assigned_on is not null
  `, [run.asana_project_gid]);
  await writePool.query(`
    update hb.project_creation_runs
    set result_json = coalesce(result_json, '{}'::jsonb) || jsonb_build_object(
      'assignedOnDefaultRepairAt', now()::text,
      'assignedOnDefaultRepairTasks', $2::int
    )
    where project_creation_run_id = $1
  `, [run.project_creation_run_id, actions.length]);
  console.log("[hawley-project-creator]", JSON.stringify({
    action: "f13_assigned_on_default_repair",
    projectGid: run.asana_project_gid,
    clearedTasks: actions.length
  }));
}

async function serveStatic(req, res, url) {
  const requested =
    url.pathname === "/" ? "index.html" :
    url.pathname === "/admin" || url.pathname === "/admin/" ? "admin.html" :
    url.pathname === "/parts" || url.pathname === "/parts/" ? "parts.html" :
    url.pathname.replace(/^\/+/, "");
  const resolved = path.resolve(staticDir, requested);
  const relativePath = path.relative(staticDir, resolved);
  if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    sendError(res, 403, "Forbidden.");
    return;
  }

  try {
    const body = await fs.readFile(resolved);
    const ext = path.extname(resolved);
    res.writeHead(200, {
      "Content-Type": CONTENT_TYPES[ext] || "application/octet-stream",
      "Cache-Control": "no-cache"
    });
    res.end(body);
  } catch (error) {
    if (error.code === "ENOENT") sendError(res, 404, "Not found.");
    else throw error;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || `${HOST}:${PORT}`}`);
  if (req.method !== "GET" && req.method !== "HEAD") clearSharedWorkerAssignments();

  try {
    if (url.pathname === "/api/health") {
      sendJson(res, 200, await healthPayload());
      return;
    }

    if (url.pathname === "/api/shop-phase-load" && req.method === "GET") {
      sendJson(res, 200, await shopPhaseLoadPayload());
      return;
    }

    if (url.pathname === "/api/auth-status" && req.method === "GET") {
      const actor = await authActorFromRequest(req);
      sendJson(res, 200, authStatusPayload(actor), refreshedAuthCookieHeaders(req, actor));
      return;
    }

    if (url.pathname === "/api/auth/me" && req.method === "GET") {
      const payload = await authMePayload(req);
      sendJson(res, 200, payload, refreshedAuthCookieHeaders(req, payload.user));
      return;
    }

    if (url.pathname === "/api/auth/login" && req.method === "POST") {
      await handleAuthLogin(req, res);
      return;
    }

    if (url.pathname === "/api/auth/logout" && req.method === "POST") {
      await handleAuthLogout(req, res);
      return;
    }

    if (url.pathname === "/api/sync-status") {
      const authActor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
      requireManagerActor(authActor);
      sendJson(res, 200, await syncStatusPayload());
      return;
    }

    if (url.pathname === "/api/parts" && req.method === "GET") {
      sendJson(res, 200, await handlePartsRead(req, url));
      return;
    }

    if (url.pathname === "/api/parts/change" && req.method === "POST") {
      sendJson(res, 200, await handlePartsChange(req));
      return;
    }

    if (url.pathname === "/api/admin/dashboard" && req.method === "GET") {
      const authActor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
      requireAdminActor(authActor);
      sendJson(res, 200, await adminDashboardPayload());
      return;
    }

    if (url.pathname === "/api/admin/people" && req.method === "GET") {
      sendJson(res, 200, await handleAdminPeople(req));
      return;
    }

    if (url.pathname === "/api/admin/people" && req.method === "POST") {
      sendJson(res, 200, await handleAdminPeopleChange(req));
      return;
    }

    if (url.pathname === "/api/admin/project-creator" && req.method === "GET") {
      const authActor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
      requireAdminActor(authActor);
      sendJson(res, 200, await adminProjectCreatorPayload(url));
      return;
    }

    if (url.pathname === "/api/admin/project-creator/create" && req.method === "POST") {
      sendJson(res, 200, await handleAdminProjectCreate(req));
      return;
    }

    if (url.pathname === "/api/admin/project-creator/cleanup" && req.method === "POST") {
      sendJson(res, 200, await handleAdminProjectCreationCleanup(req));
      return;
    }

    if (url.pathname === "/api/admin/fabrication/fab-skill-sections" && req.method === "POST") {
      sendJson(res, 200, await handleAdminFabSkillSectionMigration(req));
      return;
    }

    if (url.pathname === "/api/admin/cycle-planner" && req.method === "GET") {
      sendJson(res, 200, await handleAdminCyclePlannerOverview(req, url));
      return;
    }

    if (url.pathname === "/api/admin/cycle-planner/preview" && req.method === "POST") {
      sendJson(res, 200, await handleAdminCyclePlannerPreview(req));
      return;
    }

    if (url.pathname === "/api/admin/team-tasks" && req.method === "GET") {
      sendJson(res, 200, await handleAdminTeamTasks(req));
      return;
    }

    if (url.pathname === "/api/admin/team-tasks/settings" && req.method === "POST") {
      sendJson(res, 200, await handleAdminTeamTasksSettings(req));
      return;
    }

    if (url.pathname === "/api/admin/releases" && req.method === "GET") {
      sendJson(res, 200, await handleAdminReleases(req));
      return;
    }

    if (url.pathname === "/api/admin/releases/pilot" && req.method === "POST") {
      sendJson(res, 200, await handleAdminReleasePilot(req));
      return;
    }

    if (url.pathname === "/api/admin/handoffs" && req.method === "GET") {
      sendJson(res, 200, await handleAdminHandoffs(req, url));
      return;
    }

    if (url.pathname === "/api/admin/handoffs/detail" && req.method === "GET") {
      sendJson(res, 200, await handleAdminHandoffDetail(req, url));
      return;
    }

    if (url.pathname === "/api/admin/handoffs/create" && req.method === "POST") {
      sendJson(res, 200, await handleAdminHandoffCreate(req));
      return;
    }

    if (url.pathname === "/api/admin/handoffs/lines" && req.method === "POST") {
      sendJson(res, 200, await handleAdminHandoffLines(req));
      return;
    }

    if (url.pathname === "/api/admin/handoffs/pack" && req.method === "POST") {
      sendJson(res, 200, await handleAdminHandoffPack(req));
      return;
    }

    if (url.pathname === "/api/admin/handoffs/deliver" && req.method === "POST") {
      sendJson(res, 200, await handleAdminHandoffDeliver(req));
      return;
    }

    if (url.pathname === "/api/admin/handoffs/receive" && req.method === "POST") {
      sendJson(res, 200, await handleAdminHandoffReceive(req));
      return;
    }

    if (url.pathname === "/api/admin/handoffs/type" && req.method === "POST") {
      sendJson(res, 200, await handleAdminHandoffType(req));
      return;
    }

    if (url.pathname === "/api/admin/workflow/stage" && req.method === "POST") {
      sendJson(res, 200, await handleAdminWorkflowStage(req));
      return;
    }

    if (url.pathname === "/api/admin/workflow/gate" && req.method === "POST") {
      sendJson(res, 200, await handleAdminWorkflowGate(req));
      return;
    }

    if (url.pathname === "/api/admin/releases/frames-gate" && req.method === "POST") {
      sendJson(res, 200, await handleAdminFramesGate(req));
      return;
    }

    if (url.pathname === "/api/admin/releases/frames-work" && req.method === "POST") {
      sendJson(res, 200, await handleAdminStageWorkRelease(req, "frames"));
      return;
    }

    if (url.pathname === "/api/admin/releases/stage-work" && req.method === "POST") {
      sendJson(res, 200, await handleAdminStageWorkRelease(req));
      return;
    }

    if (url.pathname === "/api/admin/releases/fabrication" && req.method === "POST") {
      sendJson(res, 200, await handleAdminFabricationRelease(req));
      return;
    }

    if (url.pathname === "/api/admin/releases/settings" && req.method === "POST") {
      sendJson(res, 200, await handleAdminReleaseSettings(req));
      return;
    }

    if (url.pathname === "/api/admin/releases/release" && req.method === "POST") {
      sendJson(res, 200, await handleAdminPhaseRelease(req));
      return;
    }

    if (url.pathname === "/api/admin/team-tasks/setup" && req.method === "POST") {
      sendJson(res, 200, await handleAdminTeamTasksSetup(req));
      return;
    }

    if (url.pathname === "/api/admin/templates" && req.method === "GET") {
      sendJson(res, 200, await handleAdminTemplates(req, url));
      return;
    }

    if (url.pathname === "/api/admin/templates/detail" && req.method === "GET") {
      sendJson(res, 200, await handleAdminTemplateDetail(req, url));
      return;
    }

    if (url.pathname === "/api/admin/templates/save" && req.method === "POST") {
      sendJson(res, 200, await handleAdminTemplateSave(req));
      return;
    }

    if (url.pathname === "/api/admin/templates/upload" && req.method === "POST") {
      sendJson(res, 200, await handleAdminTemplateUpload(req, url));
      return;
    }

    if (url.pathname === "/api/admin/task-mapping" && req.method === "GET") {
      sendJson(res, 200, await handleAdminTaskMapping(req, url));
      return;
    }

    if (url.pathname === "/api/admin/task-mapping/rules" && req.method === "POST") {
      sendJson(res, 200, await handleAdminTaskMappingSave(req));
      return;
    }

    if (url.pathname === "/api/admin/task-times" && req.method === "GET") {
      sendJson(res, 200, await handleAdminTaskTimes(req, url));
      return;
    }

    if (url.pathname === "/api/admin/production-schedule" && req.method === "GET") {
      sendJson(res, 200, await handleAdminProductionSchedule(req, url));
      return;
    }

    if (url.pathname === "/api/admin/cycle-planner/asana-options" && req.method === "POST") {
      sendJson(res, 200, await handleAdminCyclePlannerAsanaOptions(req, url));
      return;
    }

    if (url.pathname === "/api/admin/cycle-planner/push" && req.method === "POST") {
      sendJson(res, 200, await handleAdminCyclePlannerRetryPush(req));
      return;
    }

    if (url.pathname === "/api/admin/cycle-planner/publish" && req.method === "POST") {
      sendJson(res, 200, await handleAdminCyclePlannerPublish(req));
      return;
    }

    if (url.pathname === "/api/admin/phase-cycle-pacing" && req.method === "POST") {
      sendJson(res, 200, await handleAdminPhaseCyclePaceOverride(req));
      return;
    }

    if (url.pathname === "/api/admin/time-studies" && req.method === "POST") {
      sendJson(res, 200, await handleAdminTimeStudyCreate(req));
      return;
    }

    if (url.pathname === "/api/admin/time-studies/report" && req.method === "GET") {
      await handleAdminTimeStudyReport(req, url, res);
      return;
    }

    const timeStudyEndMatch = url.pathname.match(/^\/api\/admin\/time-studies\/(study%3A[0-9a-f-]+|study:[0-9a-f-]+)\/end$/i);
    if (timeStudyEndMatch && req.method === "POST") {
      sendJson(res, 200, await handleAdminTimeStudyEnd(req, decodeURIComponent(timeStudyEndMatch[1])));
      return;
    }

    const timeStudyManualMatch = url.pathname.match(/^\/api\/admin\/time-studies\/(study%3A[0-9a-f-]+|study:[0-9a-f-]+)\/manual-lap$/i);
    if (timeStudyManualMatch && req.method === "POST") {
      sendJson(res, 200, await handleAdminTimeStudyManualLap(req, decodeURIComponent(timeStudyManualMatch[1])));
      return;
    }

    if (url.pathname === "/api/admin/capacity-recommendations/preview" && req.method === "POST") {
      sendJson(res, 200, await handleAdminCapacityRecommendationPreview(req));
      return;
    }

    const capacityCommitMatch = url.pathname.match(/^\/api\/admin\/capacity-recommendations\/([0-9a-f-]+)\/commit$/i);
    if (capacityCommitMatch && req.method === "POST") {
      sendJson(res, 200, await handleAdminCapacityRecommendationCommit(req, capacityCommitMatch[1]));
      return;
    }

    const capacitySelectionMatch = url.pathname.match(/^\/api\/admin\/capacity-recommendations\/([0-9a-f-]+)\/selection$/i);
    if (capacitySelectionMatch && req.method === "POST") {
      sendJson(res, 200, await handleAdminCapacityRecommendationSelection(req, capacitySelectionMatch[1]));
      return;
    }

    if (url.pathname === "/api/daily-assignments" || url.pathname === "/api/assignments") {
      const startedAt = performance.now();
      const authActor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
      const payload = await dailyAssignmentsPayload(url, authActor);
      sendJson(res, 200, payload, {
        "Server-Timing": `assignments;dur=${(performance.now() - startedAt).toFixed(1)}`
      });
      return;
    }

    if (url.pathname === "/api/worker-cycle-performance" && req.method === "GET") {
      const authActor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
      sendJson(res, 200, await workerCyclePerformancePayload(url, authActor));
      return;
    }

    if (url.pathname === "/api/worker-day-evidence" && req.method === "GET") {
      const authActor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
      sendJson(res, 200, await workerDayEvidencePayload(url, authActor));
      return;
    }

    if (url.pathname === "/api/utilization-report" && req.method === "GET") {
      const authActor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
      requireManagerActor(authActor);
      sendJson(res, 200, await utilizationReportPayload(url));
      return;
    }

    if (url.pathname === "/api/reporting-navigation" && req.method === "GET") {
      const authActor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
      requireManagerActor(authActor);
      sendJson(res, 200, await reportingNavigationPayload(url));
      return;
    }

    if (url.pathname === "/api/transition-review-queue" && req.method === "GET") {
      const authActor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
      requireManagerActor(authActor);
      sendJson(res, 200, await transitionReviewQueuePayload(url));
      return;
    }

    if (url.pathname === "/api/transition-review" && req.method === "POST") {
      sendJson(res, 200, await handleTransitionReview(req));
      return;
    }

    if (url.pathname === "/api/alert-status" && req.method === "GET") {
      sendJson(res, 200, {
        enabled: false,
        channel: "log",
        configuredRecipients: 0,
        thresholdMinutes: 15,
        overEstimateThresholdMinutes: 15,
        workStart: SHOP_WORK_START,
        workEnd: SHOP_WORK_END,
        lunchStart: "11:00",
        lunchEnd: "11:30",
        pauses: SHOP_PAUSES,
        timerAutoStopEnabled: true,
        timerScheduleEnforced: true,
        pending: [],
        history: [],
        mode: "hawley-read-only-pilot"
      });
      return;
    }

    if (url.pathname === "/api/refresh-daily-tracker" && req.method === "GET") {
      const authActor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
      requireManagerActor(authActor);
      sendJson(res, 200, {
        running: false,
        message: "",
        startedAt: "",
        step: "",
        outputTail: "",
        mode: "hawley-read-only-pilot"
      });
      return;
    }

    if (url.pathname === "/api/refresh-daily-tracker" && req.method === "POST") {
      const authActor = APP_AUTH_ACTIVE ? await requireAuthActor(req) : null;
      requireManagerActor(authActor);
      sendError(res, 409, "Hawley worker pilot is read-only. Tracker refresh writes are not enabled here.", {
        mode: "hawley-read-only-pilot"
      });
      return;
    }

    if (url.pathname === "/api/worker-task-action" && req.method === "POST") {
      sendJson(res, 200, await handleWorkerTaskAction(req));
      return;
    }

    if (url.pathname === "/api/worker-app-issue" && req.method === "POST") {
      sendJson(res, 200, await handleWorkerAppIssueReport(req));
      return;
    }

    if (url.pathname === "/api/time-study-lap" && req.method === "POST") {
      sendJson(res, 200, await handleTimeStudyLap(req));
      return;
    }

    if (url.pathname === "/api/cnc-machine-run" && req.method === "POST") {
      sendJson(res, 200, await handleCncMachineRunAction(req));
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      sendError(res, 405, "Method not allowed.");
      return;
    }

    await serveStatic(req, res, url);
  } catch (error) {
    const publicError = publicErrorMessage(error);
    console.error("[hawley-request-error]", JSON.stringify({ path: url?.pathname, status: publicError.status, error: error.message }));
    sendError(res, publicError.status, publicError.message, {
      code: error.code || undefined
    });
  }
});

async function startServer() {
  try {
    await applyStartupMigrations();
  } catch (error) {
    console.error(`Hawley startup migrations failed: ${error.message}`);
  }
  try {
    await applyAuthSchemaMigrationIfNeeded();
  } catch (error) {
    console.error(`Hawley auth schema migration failed: ${error.message}`);
  }
  try {
    const summary = await refreshBendingTemplateFlagsFromAirtable();
    console.log("[hawley-bending-study]", JSON.stringify(summary));
  } catch (error) {
    console.error(`[hawley-bending-study] source refresh failed: ${error.message}`);
  }
  try {
    const summary = await deactivateNonFabAutomaticBendingStudies();
    console.log("[hawley-bending-study]", JSON.stringify(summary));
  } catch (error) {
    console.error(`[hawley-bending-study] non-FAB cleanup failed: ${error.message}`);
  }
  await applyRuntimeReadGrants();
  try {
    await refreshWorkerTaskCapabilities();
  } catch (error) {
    console.error(`[hawley-capabilities] refresh failed: ${error.message}`);
  }
  await seedInactiveAuthUsersFromWorkForce();
  await applyBootstrapAdminUser();
  startAsanaEventWatcher();
  startWorkerActualsWatcher();
  startAirtableTaskTimeWriteback();
  startAirtableCurrentAssignmentsWatcher();
  startAutomaticBendingStudyWatcher();
  startNightlyRefreshScheduler();
  startAutomaticReleaseWatcher();
  server.listen(PORT, HOST, () => {
    console.log(`Hawley worker pilot listening on http://${HOST}:${PORT}`);
    // One-time, idempotent repair explicitly authorized for the first direct VIN 327 project.
    setTimeout(() => {
      Promise.all([
        repairAuthorizedVin327CycleFields(),
        repairAuthorizedVin327PhaseASections(),
        clearAuthorizedVin327AssignedOnDates(),
        clearAuthorizedF13AssignedOnDates(),
        registerUnmirroredAdminProjects()
      ]).catch(error => {
        console.error("[hawley-project-creator]", JSON.stringify({
          action: "authorized_vin_327_repair",
          vin: 327,
          error: error.message || String(error)
        }));
      });
    }, 1000).unref?.();
    // Engineering Changes is a direct Asana project (not a portfolio). Seed
    // it once after deploy; the normal one-minute event watcher takes over
    // once its project row and cursor exist.
    setTimeout(() => {
      // Keep startup imports serial. They use the same Asana token and rebuild
      // the same read model, while worker pages remain available throughout.
      refreshEngineeringChangesProjectScope()
        .finally(() => refreshVin2025PortfolioScope())
        .finally(() => refreshServicePortfolioScope());
    }, 1500).unref?.();
  });
}

function shutdown(signal) {
  stopAsanaEventWatcher(signal);
  stopWorkerActualsWatcher(signal);
  stopAirtableTaskTimeWriteback(signal);
  stopAirtableCurrentAssignmentsWatcher(signal);
  stopAutomaticBendingStudyWatcher();
  stopNightlyRefreshScheduler(signal);
  server.close(() => {
    Promise.all([
      pool.end(),
      writePool.end()
    ])
      .catch(() => {})
      .finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 5000).unref?.();
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));

startServer().catch(error => {
  console.error("Failed to start Hawley worker pilot.");
  console.error(error.message);
  process.exitCode = 1;
});
