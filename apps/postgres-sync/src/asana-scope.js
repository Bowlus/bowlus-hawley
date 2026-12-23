// Which Asana source a mirrored project belongs to, by portfolio name.

const lower = value => String(value || "").trim().toLowerCase();

// Service, repair and CPO work on finished trailers. Workers get it on their daily page and log time on it, but it
// never adds production load, pace or average task times.
export const isServicePortfolio = portfolioName => /^service\b/.test(lower(portfolioName));

export function portfolioScopeForProject(project) {
  const name = lower(project?.portfolio_name);
  if (isServicePortfolio(name)) return name.includes("2027") ? "service2027" : "service2026";
  if (name.includes("engineering")) return "engineering";
  if (name.includes("vin") && name.includes("2025")) return "vin2025";
  if (name.includes("vin")) return "vin";
  if (name.includes("frame")) return "frames";
  if (name.includes("cnc")) return "cnc";
  return "fabrication";
}

// Projects seen for the first time need one full recrawl. When all of them are Engineering Changes or service work,
// recrawl only that source, so normal VIN/Fabrication freshness is not held up. "" means everything.
export function recrawlScope(projects) {
  if (!projects.length) return "";
  if (projects.every(project => isServicePortfolio(project.portfolio_name))) return "service";
  if (projects.every(project => lower(project.portfolio_name) === "engineering changes")) return "engineering";
  return "";
}
