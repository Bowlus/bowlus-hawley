// The CNC Parts page (/parts): anyone signed in can look parts up; only the parts editors can change them. The rules
// for a change live in ../postgres-sync/src/cnc-parts.js, shared with the CNC Parts Desk script.
import { applyRequest } from "../postgres-sync/src/cnc-parts.js";

const text = value => String(value ?? "").trim();

function refuse(message, statusCode = 400, details = {}) {
  return Object.assign(new Error(message), { statusCode, ...details });
}

export function isPartsEditor(actor, editorEmails) {
  const email = text(actor?.email).toLowerCase();
  return Boolean(actor?.active !== false && email && editorEmails.has(email));
}

export async function partsListPayload(client) {
  const { rows } = await client.query(
    `select p.part_base, p.part_name,
            coalesce(json_agg(json_build_object(
              'number', r.part_number, 'status', r.status, 'vin', r.effective_from_vin, 'name', r.part_name,
              'material', r.material_name, 'what', r.change_reason, 'updated', r.updated_at,
              'sheets', (select coalesce(json_agg(s.sheet_name order by s.sheet_name), '[]'::json) from hb.cnc_sheets s where s.sheet_record_id = any(r.cnc_sheet_record_ids))
            ) order by r.revision) filter (where r.revision_id is not null), '[]'::json) as revisions
       from parts.cnc_parts p left join parts.cnc_part_revisions r using (part_base)
      group by p.part_base, p.part_name order by p.part_base`
  );
  return { parts: rows };
}

export async function partDetailPayload(client, partBase) {
  const base = text(partBase).toUpperCase();
  const { rows: [part] } = await client.query("select part_base, part_name from parts.cnc_parts where upper(part_base) = $1", [base]);
  if (!part) throw refuse(`No part ${base} in Hawley.`, 404);
  const { rows: revisions } = await client.query(
    `select r.revision, r.part_number, r.status, r.effective_from_vin, r.part_name, r.material_name,
            r.quantity_on_sheet::float as quantity_on_sheet, r.change_reason, r.released_at, r.created_at,
            (select coalesce(json_agg(s.sheet_name order by s.sheet_name), '[]'::json) from hb.cnc_sheets s where s.sheet_record_id = any(r.cnc_sheet_record_ids)) as sheets,
            (select coalesce(json_agg(json_build_object('number', e.change_number, 'description', e.description, 'asana_link', e.asana_link, 'first_vin', e.first_vin) order by e.eco_id), '[]'::json)
               from parts.cnc_part_revision_changes l join parts.engineering_changes e using (eco_id) where l.revision_id = r.revision_id) as records
       from parts.cnc_part_revisions r where r.part_base = $1 order by r.revision desc`,
    [part.part_base]
  );
  const { rows: history } = await client.query(
    `select h.operation, h.changed_fields, h.changed_at, regexp_replace(h.changed_by, ' \\(CNC Parts.*$', '') as changed_by,
            coalesce(h.new_row, h.old_row) ->> 'part_number' as part_number,
            h.old_row ->> 'part_number' as old_number, h.old_row ->> 'status' as old_status, h.new_row ->> 'status' as new_status,
            h.new_row ->> 'effective_from_vin' as new_vin
       from parts.cnc_part_history h
       left join parts.cnc_part_revisions r on r.revision_id::text = coalesce(h.new_row, h.old_row) ->> 'revision_id'
      where h.table_name = 'cnc_part_revisions' and h.changed_by not like 'migration %'
        and coalesce(r.part_base, coalesce(h.new_row, h.old_row) ->> 'part_base') = $1
      order by h.history_id desc limit 40`,
    [part.part_base]
  );
  return { part: { ...part, revisions }, history };
}

// "Fix a mistake" can move a revision's VIN. Keep the revisions in order: each one starts after the one it replaced.
async function checkVinOrder(client, partNumber, value) {
  if (text(value) === "") return;
  const vin = Number(value);
  const { rows: [target] } = await client.query("select * from parts.cnc_part_revisions where part_number = $1", [text(partNumber)]);
  if (!target) return;
  if (!["released", "superseded"].includes(target.status)) throw refuse(`${target.part_number} isn't released. Set its VIN with Release instead.`);
  const { rows: others } = await client.query(
    "select part_number, status, coalesce(effective_from_vin, 0) as vin from parts.cnc_part_revisions where part_base = $1 and revision_id <> $2 and status in ('released', 'superseded')",
    [target.part_base, target.revision_id]
  );
  const before = target.effective_from_vin ?? 0;
  for (const other of others) {
    const wasLater = other.vin > before || (other.vin === before && other.status === "released");
    if (wasLater && vin >= other.vin) throw refuse(`${other.part_number} applies from VIN ${other.vin}, so ${target.part_number} has to start before that.`);
    if (!wasLater && vin <= other.vin) throw refuse(`${other.part_number} applies from VIN ${other.vin}, so ${target.part_number} has to start after that.`);
  }
}

// One change from the page. Runs in the caller's transaction, so a new revision and its release happen together or not
// at all. Returns { summary, partBase }.
export async function applyPartsChange(client, body, actor, editorEmails) {
  if (!isPartsEditor(actor, editorEmails)) throw refuse("You can look parts up, but only Jacob can change them.", 403, { code: "PARTS_EDITOR_REQUIRED" });
  const run = request => applyRequest(client, { id: "web", requestedByEmail: actor.email, ...request });
  const baseOf = async partNumber => (await client.query("select part_base from parts.cnc_part_revisions where part_number = $1", [partNumber])).rows[0]?.part_base || "";
  const number = text(body.part_number).toUpperCase();
  try {
    switch (body.action) {
      case "new_revision": {
        const base = text(body.part_base).toUpperCase();
        const wanted = text(body.new_number).toUpperCase();
        const what = text(body.what);
        if (!what) throw refuse("Say what changed.");
        if (wanted.slice(0, -1) !== base || !/^[A-Z]$/.test(wanted.slice(-1))) throw refuse(`The new number has to be ${base} and one letter.`);
        let summary = await run({
          type: "new_revision", part_base: base, revision: wanted.slice(-1), change_reason: what, part_name: body.part_name,
          material_name: body.material_name, quantity_on_sheet: body.quantity_on_sheet,
          eco: "new", asana_link: body.asana_link, eco_first_vin: body.first_vin
        });
        if (text(body.first_vin)) summary = `${await run({ type: "release", part_number: wanted, effective_from_vin: body.first_vin, change_reason: what })} ${summary.slice(summary.indexOf("Recorded as"))}`;
        return { summary, partBase: base };
      }
      case "release": {
        const { rows: [draft] } = await client.query("select change_reason from parts.cnc_part_revisions where part_number = $1", [number]);
        const summary = await run({ type: "release", part_number: number, effective_from_vin: body.first_vin, change_reason: text(draft?.change_reason) || "Released" });
        // The draft's own change record gets the VIN too, if it was still waiting for one.
        await client.query(
          `update parts.engineering_changes e set first_vin = $2
             from parts.cnc_part_revision_changes l join parts.cnc_part_revisions r using (revision_id)
            where l.eco_id = e.eco_id and r.part_number = $1 and e.first_vin is null
              and not exists (select 1 from parts.cnc_part_revision_changes o where o.eco_id = e.eco_id and o.revision_id <> r.revision_id)`,
          [number, Number(body.first_vin)]
        );
        return { summary, partBase: await baseOf(number) };
      }
      case "fix": {
        await checkVinOrder(client, number, body.effective_from_vin);
        const summary = await run({
          type: "correct", part_number: number, change_reason: "Mistake fixed", new_part_number: body.new_part_number, part_name: body.part_name,
          material_name: body.material_name, quantity_on_sheet: body.quantity_on_sheet, effective_from_vin: body.effective_from_vin
        });
        return { summary, partBase: await baseOf(text(body.new_part_number).toUpperCase() || number) };
      }
      case "delete_draft": {
        const base = await baseOf(number);
        const summary = await run({ type: "delete_draft", part_number: number, change_reason: "Draft deleted" });
        const { rows } = await client.query("select 1 from parts.cnc_parts where part_base = $1", [base]);
        return { summary, partBase: rows.length ? base : "" };
      }
      case "retire": {
        const what = text(body.what);
        if (!what) throw refuse("Say why it's no longer used.");
        return { summary: await run({ type: "retire", part_number: number, change_reason: what }), partBase: await baseOf(number) };
      }
      case "new_part": {
        const base = text(body.part_base).toUpperCase();
        const what = text(body.what);
        if (!what) throw refuse("Say what the part is for.");
        // A letter at the end would be read as a revision: 77001B is part 77001, revision B.
        if (/[0-9][A-Z]$/.test(base)) throw refuse(`Leave the revision letter off: enter ${base.slice(0, -1)} and it starts at ${base.slice(0, -1)}A.`);
        let summary = await run({ type: "new_part", part_base: base, part_name: body.part_name, material_name: body.material_name, quantity_on_sheet: body.quantity_on_sheet, change_reason: what });
        if (text(body.first_vin)) summary = await run({ type: "release", part_number: `${base}A`, effective_from_vin: body.first_vin, change_reason: what });
        return { summary, partBase: base };
      }
      default:
        throw refuse("Unknown change.");
    }
  } catch (error) {
    if (error.requestError) throw refuse(error.message);
    if (error.code === "23505") throw refuse("Someone just made the same change. Reload the page and check the part.", 409);
    throw error;
  }
}
