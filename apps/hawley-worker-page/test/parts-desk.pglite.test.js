// The CNC Parts page's API logic against real PostgreSQL (embedded PGlite): who can change parts, and each change.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { applyPartsChange, isPartsEditor, partDetailPayload, partsListPayload } from "../parts-desk.js";

const sql = async path => (await readFile(new URL(`../../../db/migrations/${path}`, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const editors = new Set(["editor@example.com"]);
const editor = { email: "Editor@example.com", role: "admin", active: true };

async function database() {
  const db = new PGlite();
  await db.exec("create role bowlus_app; create role bowlus_sync; create role bowlus_readonly; create schema hb; create table hb.cnc_sheets (sheet_record_id text, sheet_name text); insert into hb.cnc_sheets values ('s1', 'Sheet 7');");
  const parts = await sql("029_task_template_parts_bom.sql");
  const start = parts.indexOf("create table if not exists hb.cnc_parts_master (");
  await db.exec(parts.slice(start, parts.indexOf("\n);", start) + 3));
  await db.exec("insert into hb.cnc_parts_master (part_record_id, part_number, part_name, cnc_sheet_record_ids) values ('a', '24605BD', 'Middle C Panel', '{s1}'), ('b', '01201A', 'Floor', '{}'), ('c', 'F1B', 'Wall', '{}')");
  for (const file of ["055_cnc_part_revisions.sql", "057_part_revision_numbers.sql", "061_cnc_part_two_letter_split.sql"]) await db.exec(await sql(file));
  const change = async (body, actor = editor) => {
    await db.exec("begin");
    try { const out = await applyPartsChange(db, body, actor, editors); await db.exec("commit"); return out; }
    catch (error) { await db.exec("rollback"); throw error; }
  };
  const revs = async base => (await db.query("select part_number n, status s, effective_from_vin v from parts.cnc_part_revisions where part_base = $1 order by 1", [base])).rows.map(r => [r.n, r.s, r.v]);
  return { db, change, revs };
}

test("only the parts editor can change parts; other admins, workers and signed-out people cannot", async () => {
  const { change, revs } = await database();
  const body = { action: "new_revision", part_base: "01201", new_number: "01201B", what: "Wider" };
  for (const actor of [null, { email: "", role: "admin" }, { email: "other@example.com", role: "admin", active: true }, { email: "worker@example.com", role: "worker", active: true }]) {
    assert.equal(isPartsEditor(actor, editors), false);
    await assert.rejects(change(body, actor), error => error.statusCode === 403);
  }
  assert.deepEqual(await revs("01201"), [["01201A", "released", null]]);
});

test("a new revision with a VIN is released in one step; a bad VIN saves nothing", async () => {
  const { db, change, revs } = await database();
  const body = { action: "new_revision", part_base: "24605B", new_number: "24605be", what: "Sky lights added", first_vin: "338" };
  await assert.rejects(change({ ...body, first_vin: "33x" }), /whole number/);
  await assert.rejects(change({ ...body, new_number: "24606A" }), /has to be 24605B and one letter/);
  await assert.rejects(change({ ...body, what: "" }), /Say what changed/);
  assert.equal((await revs("24605B")).length, 1);
  const out = await change(body);
  assert.match(out.summary, /^Released 24605BE from VIN 338; 24605BD superseded .* Recorded as PR-\d+ \(new\) on 24605BE\.$/);
  assert.deepEqual(await revs("24605B"), [["24605BD", "superseded", null], ["24605BE", "released", 338]]);
  const { part, history } = await partDetailPayload(db, "24605b");
  assert.deepEqual([part.revisions[0].sheets, part.revisions[0].records[0].first_vin], [["Sheet 7"], 338]);
  assert.equal(history[0].changed_by, "Editor@example.com");
  await assert.rejects(change({ ...body, new_number: "24605BF", first_vin: "338" }), /pick a later VIN/);
  assert.equal((await revs("24605B")).length, 2);
});

test("a draft is released later, its change record gets the VIN, and drafts can be deleted", async () => {
  const { db, change, revs } = await database();
  await change({ action: "new_revision", part_base: "01201", new_number: "01201B", what: "Wider" });
  await assert.rejects(change({ action: "release", part_number: "01201B", first_vin: "" }), /needs the VIN/);
  assert.equal((await change({ action: "release", part_number: "01201B", first_vin: "340" })).partBase, "01201");
  assert.deepEqual((await db.query("select first_vin, description from parts.engineering_changes")).rows, [{ first_vin: 340, description: "Wider" }]);
  await change({ action: "new_revision", part_base: "01201", new_number: "01201C", what: "Oops" });
  assert.equal((await change({ action: "delete_draft", part_number: "01201C" })).partBase, "01201");
  await assert.rejects(change({ action: "delete_draft", part_number: "01201B" }), /Only drafts/);
  assert.deepEqual(await revs("01201"), [["01201A", "superseded", null], ["01201B", "released", 340]]);
});

test("fixing a mistake changes values in place and keeps VINs in order", async () => {
  const { change, revs } = await database();
  await change({ action: "new_revision", part_base: "01201", new_number: "01201B", what: "Wider", first_vin: "330" });
  await change({ action: "new_revision", part_base: "01201", new_number: "01201C", what: "Longer", first_vin: "340" });
  await assert.rejects(change({ action: "fix", part_number: "01201B", effective_from_vin: "341" }), /01201C applies from VIN 340/);
  await assert.rejects(change({ action: "fix", part_number: "01201C", effective_from_vin: "330" }), /01201B applies from VIN 330/);
  await change({ action: "fix", part_number: "01201C", effective_from_vin: "338", material_name: "2024" });
  assert.equal((await change({ action: "fix", part_number: "01201C", new_part_number: "01201D" })).partBase, "01201");
  assert.deepEqual((await revs("01201")).slice(1), [["01201B", "superseded", 330], ["01201D", "released", 338]]);
});

test("new parts, retiring, and the list everyone sees", async () => {
  const { db, change, revs } = await database();
  await assert.rejects(change({ action: "new_part", part_base: "77001A", part_name: "Bracket", what: "Boiler" }), /Leave the revision letter off/);
  await change({ action: "new_part", part_base: "77001", part_name: "Bracket", what: "Boiler plate", first_vin: "342" });
  assert.deepEqual(await revs("77001"), [["77001A", "released", 342]]);
  await assert.rejects(change({ action: "retire", part_number: "77001A" }), /no longer used/);
  await change({ action: "retire", part_number: "77001A", what: "Not needed" });
  await assert.rejects(change({ action: "drop_everything" }), /Unknown change/);
  await assert.rejects(partDetailPayload(db, "nope"), error => error.statusCode === 404);
  const { parts } = await partsListPayload(db);
  assert.deepEqual(parts.map(p => [p.part_base, p.revisions.map(r => r.number)]), [["01201", ["01201A"]], ["24605B", ["24605BD"]], ["77001", ["77001A"]], ["F1B", ["F1B"]]]);
  assert.deepEqual(parts[1].revisions[0].sheets, ["Sheet 7"]);
});
