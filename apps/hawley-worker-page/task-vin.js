// The VIN shown on a task card. Tasks added by hand in Asana often have a blank VIN field, but VIN and service projects
// are named "326 - Frontier", so the project says which trailer it is. The task's own VIN always wins. Fabrication and
// Frames projects ("F23.26") cover a whole cycle and give no VIN.
export function taskVin(row) {
  const own = String(row.vin ?? "").trim();
  return own || String(row.asana_project_name || "").trim().match(/^(\d{2,4})\s+-\s/)?.[1] || "";
}
