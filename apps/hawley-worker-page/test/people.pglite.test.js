// Admin > People against real PostgreSQL (embedded PGlite): who can change people, and what each change does.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { applyPeopleChange, peoplePayload, workerKeyForEmail } from "../people.js";

const sql = async file => (await readFile(new URL(`../../../db/migrations/${file}`, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const hashPassword = async password => `hashed:${password}`;

async function database(lockedRoles = new Map()) {
  const db = new PGlite();
  await db.exec("create role bowlus_app; create role bowlus_sync; create schema hb; create schema core;");
  const brain = await sql("009_hb_rev1_brain.sql");
  const start = brain.indexOf("create table if not exists hb.work_force (");
  await db.exec(brain.slice(start, brain.indexOf("\n);", start) + 3));
  await db.exec(`insert into hb.work_force (workforce_record_id, worker_name, worker_email, actively_employed, home_section_column, hours_per_day) values
    ('r1', 'Ana Admin', 'Ana@example.com', true, 'Fab', 7.5), ('r2', 'Wes Worker', 'wes@example.com', true, 'Phase B', 7.5)`);
  await db.exec(await sql("014_app_user_auth.sql"));
  await db.exec("update core.app_users set active = true, password_hash = 'x', role = case when username like 'ana%' then 'admin' else 'worker' end");
  const user = async email => (await db.query("select * from core.app_users where username = $1", [email])).rows[0];
  const worker = async email => (await db.query("select * from hb.work_force where lower(worker_email) = $1", [email])).rows[0];
  const actorFor = async email => { const row = await user(email); return { id: row.app_user_id, role: row.role }; };
  const change = async (body, actor) => {
    const who = actor === undefined ? await actorFor("ana@example.com") : actor;
    await db.exec("begin");
    try { const out = await applyPeopleChange(db, body, who, { hashPassword, lockedRoles }); await db.exec("commit"); return out; }
    catch (error) { await db.exec("rollback"); throw error; }
  };
  const session = async email => db.query("insert into core.app_sessions (session_token_hash, app_user_id, expires_at) values ($1, $2, now() + interval '1 day')", [`t-${email}`, (await user(email)).app_user_id]);
  const openSessions = async email => (await db.query("select 1 from core.app_sessions where app_user_id = $1 and revoked_at is null", [(await user(email)).app_user_id])).rows.length;
  return { db, user, worker, actorFor, change, session, openSessions };
}

const newTech = { action: "add", name: " New  Tech ", email: "New.Tech@Example.com", department: "fab", hoursPerDay: "7.5", role: "worker", password: "first-day-1" };

test("only a current admin can change people", async () => {
  const { db, change, actorFor, user } = await database();
  const stale = { ...(await actorFor("wes@example.com")), role: "admin" };
  for (const actor of [null, await actorFor("wes@example.com"), { id: 1, role: "manager" }, stale]) {
    await assert.rejects(change(newTech, actor), error => error.statusCode === 403);
  }
  const ana = await actorFor("ana@example.com");
  await db.exec("update core.app_users set active = false where username = 'ana@example.com'");
  await assert.rejects(change(newTech, ana), error => error.statusCode === 403);
  assert.equal(await user("new.tech@example.com"), undefined);
});

test("adding a tech puts them on the worker list with a sign-in", async () => {
  const { db, change, user, worker } = await database();
  assert.match((await change(newTech)).message, /New Tech is added and can sign in/);
  const [account, row] = [await user("new.tech@example.com"), await worker("new.tech@example.com")];
  assert.deepEqual([account.role, account.active, account.password_hash, account.worker_key], ["worker", true, "hashed:first-day-1", "asana-new-tech-example-com"]);
  assert.deepEqual([row.worker_name, row.home_section_column, Number(row.hours_per_day), row.actively_employed, row.source_system], ["New Tech", "Fab", 7.5, true, "hawley_admin"]);
  await assert.rejects(change(newTech), /already in Hawley/);
  await assert.rejects(change({ ...newTech, email: "new-tech@example.com" }), /already in Hawley/); // Same worker page address.
  const events = JSON.stringify((await db.query("select * from core.app_auth_events")).rows);
  assert.match(events, /admin_people_add.*"changedBy":"ana@example.com"/);
  assert.doesNotMatch(events, /first-day-1/);
});

test("a bad entry saves nothing", async () => {
  const { change, user, worker } = await database();
  for (const [bad, message] of [[{ email: "nope" }, /email/], [{ name: "" }, /name/], [{ department: "Moon" }, /department/], [{ hoursPerDay: "0" }, /Hours/], [{ department: "" }, /department/], [{ role: "boss" }, /Pick/], [{ password: "short" }, /8 characters/], [{ shopWork: false, password: "" }, /password/]]) {
    await assert.rejects(change({ ...newTech, ...bad }), message);
  }
  await assert.rejects(change({ action: "toString", email: "wes@example.com" }), /Unknown change/);
  await assert.rejects(change({ action: "role", email: "gone@example.com", role: "admin" }), error => error.statusCode === 404);
  assert.deepEqual([await user("new.tech@example.com"), await worker("new.tech@example.com")], [undefined, undefined]);
});

test("a tech can be added first and given a password later; office staff get a sign-in only", async () => {
  const { change, user, worker, db } = await database();
  await change({ ...newTech, password: "" });
  const status = async email => (await peoplePayload(db)).people.find(row => row.email === email);
  assert.equal((await status("new.tech@example.com")).status, "no_sign_in");
  await change({ action: "password", email: "new.tech@example.com", password: "second-day-2" });
  assert.equal((await status("new.tech@example.com")).status, "active");
  await change({ action: "add", name: "Office", email: "office@example.com", role: "manager", shopWork: false, password: "office-pass" });
  assert.equal(await worker("office@example.com"), undefined);
  assert.equal((await user("office@example.com")).role, "manager");
  assert.equal((await status("office@example.com")).onWorkerList, false);
});

test("roles change, except your own and those fixed by the server settings", async () => {
  const { change, user, db } = await database(new Map([["boss@example.com", "admin"]]));
  assert.match((await change({ action: "role", email: "wes@example.com", role: "admin" })).message, /now an admin/);
  assert.equal((await user("wes@example.com")).role, "admin");
  await assert.rejects(change({ action: "role", email: "ANA@example.com", role: "worker" }), /your own role/);
  await assert.rejects(change({ action: "off", email: "ana@example.com" }), /your own access/);
  await change({ ...newTech, email: "boss@example.com", role: "worker" });
  assert.equal((await user("boss@example.com")).role, "admin");
  await assert.rejects(change({ action: "role", email: "boss@example.com", role: "worker" }), /server settings/);
  assert.equal((await peoplePayload(db, new Map([["boss@example.com", "admin"]]))).people.find(row => row.email === "boss@example.com").roleLocked, true);
});

test("turning access off signs the person out and keeps their records; it can be turned back on", async () => {
  const { change, user, worker, session, openSessions } = await database();
  await session("wes@example.com");
  await change({ action: "off", email: "wes@example.com" });
  assert.deepEqual([(await user("wes@example.com")).active, (await worker("wes@example.com")).actively_employed, await openSessions("wes@example.com")], [false, false, 0]);
  await assert.rejects(change({ action: "password", email: "wes@example.com", password: "long-enough" }), /access back on first/);
  await change({ action: "on", email: "wes@example.com" });
  assert.deepEqual([(await user("wes@example.com")).active, (await worker("wes@example.com")).actively_employed], [true, true]);
});

test("a new password signs out old sessions; saving details keeps the sign-in", async () => {
  const { change, user, worker, session, openSessions } = await database();
  await session("wes@example.com");
  await change({ action: "details", email: "wes@example.com", name: "Wesley", department: "Fab", hoursPerDay: 6 });
  assert.equal(await openSessions("wes@example.com"), 1);
  assert.deepEqual([(await user("wes@example.com")).display_name, (await worker("wes@example.com")).home_section_column], ["Wesley", "Fab"]);
  await change({ action: "password", email: "wes@example.com", password: "brand-new-1" });
  assert.deepEqual([(await user("wes@example.com")).password_hash, await openSessions("wes@example.com")], ["hashed:brand-new-1", 0]);
});

test("blank hours mean the standard day, and people without a department can still be edited", async () => {
  const { db, change, worker } = await database();
  await change({ ...newTech, hoursPerDay: "" });
  assert.equal((await worker("new.tech@example.com")).hours_per_day, null);
  await db.exec("update hb.work_force set home_section_column = null where worker_email = 'wes@example.com'");
  await change({ action: "details", email: "wes@example.com", name: "Wesley", department: "", hoursPerDay: "" });
  const row = await worker("wes@example.com");
  assert.deepEqual([row.worker_name, row.home_section_column, row.hours_per_day], ["Wesley", null, null]);
  await assert.rejects(change({ action: "details", email: "ana@example.com", name: "Ana", department: "", hoursPerDay: "" }), /department/);
});

test("the list never includes password data, and worker page addresses match the server's", async () => {
  const { db } = await database();
  const payload = await peoplePayload(db);
  assert.deepEqual([payload.departments, payload.people.length], [["Fab", "Phase B"], 2]);
  assert.doesNotMatch(JSON.stringify(payload), /hash|"x"/i);
  assert.equal(workerKeyForEmail("asana+Jo.Q@example.com"), "asana-jo-q-example-com");
});
