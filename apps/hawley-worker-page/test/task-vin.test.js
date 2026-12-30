import test from "node:test";
import assert from "node:assert/strict";
import { taskVin } from "../task-vin.js";

test("a blank VIN comes from the project name; the task's own VIN wins", () => {
  for (const vin of [null, undefined, "", " "]) assert.equal(taskVin({ vin, asana_project_name: "326 - Frontier" }), "326");
  assert.equal(taskVin({ vin: "325", asana_project_name: "326 - Frontier" }), "325");
  assert.equal(taskVin({ vin: 331, asana_project_name: null }), "331");
  assert.equal(taskVin({ asana_project_name: " 188 - CPO " }), "188");
});

test("projects that aren't for one trailer give no VIN", () => {
  for (const name of ["F23.26", "FR23.26", "Engineering Changes", "2026 Planning", "12345 - Order", "326", "", null]) {
    assert.equal(taskVin({ vin: null, asana_project_name: name }), "", String(name));
  }
});
