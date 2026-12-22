// Back end for the CNC Parts Desk page (a claude.ai artifact): exports the parts snapshot the page shows, and applies
// one change request to Hawley's parts schema (migration 055) with the requester recorded in parts.cnc_part_history.
// Run under the admin connection; credentials come from doctl and are never printed:
//
//   node scripts/hawley-db.mjs admin -- node scripts/cnc-parts-desk.mjs export <out.json>
//   node scripts/hawley-db.mjs admin -- node scripts/cnc-parts-desk.mjs apply <request.json> [--dry-run]
//
// A request is {id, type, requestedByEmail, part_base?, part_number?, revision?, effective_from_vin?, part_name?,
// material_name?, quantity_on_sheet?, notes?, change_reason, engineering_change_ref?}. Types: new_part,
// new_revision, release, retire, edit, correct, delete_draft, link_change ("correct" fixes a wrong value or part number on any revision
// in place, with new_part_number for a rename). Any change can also record a Part Revision (PR-n, the everyday
// CAD/part change record; not a formal ECO): eco "new" creates one (eco_description, eco_first_vin, asana_link; defaults
// from the change) and links it to the revision; eco "PR-12" links an existing one. `apply` prints one JSON line {ok, summary} or {ok:false, error}.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { getDatabaseConfig } from "../apps/postgres-sync/src/config.js";
import { applyRequest, exportParts, exportSnapshot } from "../apps/postgres-sync/src/cnc-parts.js";

export { applyRequest, exportParts, exportSnapshot };

async function main() {
  const [mode, file, flag, ...more] = process.argv.slice(2);
  const client = new pg.Client(getDatabaseConfig({ useSyncUrl: true }));
  await client.connect();
  try {
    if (mode === "export" && file) {
      const snapshot = await exportSnapshot(client);
      writeFileSync(file, JSON.stringify(snapshot));
      console.log(JSON.stringify({ ok: true, parts: snapshot.parts.length, history: snapshot.history.length, file }));
    } else if (mode === "parts" && file && flag) {
      writeFileSync(file, JSON.stringify(await exportParts(client, [flag, ...more])));
      console.log(JSON.stringify({ ok: true, file }));
    } else if (mode === "apply" && file) {
      const request = JSON.parse(readFileSync(file, "utf8"));
      await client.query("begin");
      try {
        const summary = await applyRequest(client, request);
        await client.query(flag === "--dry-run" ? "rollback" : "commit");
        console.log(JSON.stringify({ ok: true, dryRun: flag === "--dry-run", summary }));
      } catch (error) {
        await client.query("rollback");
        if (!error.requestError) throw error;
        console.log(JSON.stringify({ ok: false, error: error.message }));
      }
    } else {
      console.error("Usage: cnc-parts-desk.mjs export <out.json> | parts <out.json> <base…> | apply <request.json> [--dry-run]");
      process.exitCode = 1;
    }
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
