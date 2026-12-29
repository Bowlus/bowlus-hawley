// Admin > People: the worker list (hb.work_force) and the sign-ins (core.app_users), matched by email. Hawley owns both
// since the Airtable Work Force import was retired (2026-10-29). Nobody is ever deleted: turning access off keeps history.
const ROLES = ["worker", "manager", "admin"];
const MIN_PASSWORD = 8;
const LOCK_KEY = 7204101; // Serializes People changes, so two admins can't each remove the other.

const text = value => String(value ?? "").trim();
const emailKey = value => text(value).toLowerCase();

function refuse(message, statusCode = 400, details = {}) {
  return Object.assign(new Error(message), { statusCode, ...details });
}

// Must stay the same as slugifyWorker in server.js: it ties the sign-in to the worker page and its history.
export function workerKeyForEmail(email) {
  return `asana-${emailKey(email).replace(/^asana\+/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`;
}

function cleanEmail(value) {
  const email = emailKey(value);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw refuse("Enter a full email address.");
  return email;
}

function cleanName(value) {
  const name = text(value).replace(/\s+/g, " ");
  if (!name || name.length > 80) throw refuse("Enter the person's name.");
  return name;
}

function cleanRole(value) {
  const role = emailKey(value);
  if (!ROLES.includes(role)) throw refuse("Pick worker, manager or admin.");
  return role;
}

// Blank means the standard shop day, which is how everyone on the list was set up.
function cleanHours(value) {
  if (text(value) === "") return null;
  const hours = Number(value);
  if (!(hours > 0 && hours <= 12)) throw refuse("Hours per day has to be a number above 0, up to 12. Leave it blank for the standard shop day.");
  return Math.round(hours * 100) / 100;
}

function cleanPassword(value) {
  const password = String(value ?? "");
  if (password.trim().length < MIN_PASSWORD) throw refuse(`The temporary password needs at least ${MIN_PASSWORD} characters.`);
  return password;
}

const PEOPLE_SQL = `
  with roster as (
    select distinct on (lower(worker_email)) lower(worker_email) as email, worker_name, home_section_column, hours_per_day, actively_employed
      from hb.work_force
     where nullif(trim(worker_email), '') is not null
     order by lower(worker_email), actively_employed desc, source_synced_at desc nulls last, worker_name
  )
  select coalesce(r.email, lower(u.username)) as email,
         coalesce(r.worker_name, u.display_name, u.username) as name,
         r.home_section_column as department,
         r.hours_per_day::float as hours_per_day,
         r.email is not null as on_worker_list,
         coalesce(r.actively_employed, false) as works_here,
         u.app_user_id, u.role, coalesce(u.active, false) as active,
         u.password_hash is not null as has_password,
         u.last_login_at
    from roster r full join core.app_users u on lower(u.username) = r.email`;

// "off": turned off or left. "no_sign_in": on the worker list, but can't sign in until a password is set.
function describe(row, lockedRoles) {
  const off = row.on_worker_list ? !row.works_here : !row.active;
  const signIn = row.active && row.has_password;
  return {
    email: row.email,
    name: row.name || row.email,
    department: row.department || "",
    hoursPerDay: row.hours_per_day,
    onWorkerList: row.on_worker_list,
    role: row.role || "worker",
    roleLocked: lockedRoles.has(row.email),
    status: off ? "off" : signIn ? "active" : "no_sign_in",
    lastLoginAt: row.last_login_at || null
  };
}

export async function peoplePayload(client, lockedRoles = new Set()) {
  const { rows } = await client.query(`${PEOPLE_SQL} order by lower(coalesce(r.worker_name, u.display_name, u.username))`);
  const { rows: departments } = await client.query(
    "select distinct trim(home_section_column) as name from hb.work_force where nullif(trim(home_section_column), '') is not null order by 1"
  );
  return {
    people: rows.map(row => describe(row, lockedRoles)),
    departments: departments.map(row => row.name)
  };
}

async function personFor(client, email, lockedRoles) {
  const { rows: [row] } = await client.query(`select * from (${PEOPLE_SQL}) people where email = $1`, [email]);
  if (!row) throw refuse("That person isn't in Hawley.", 404);
  return { ...describe(row, lockedRoles), userId: row.app_user_id, hasPassword: row.has_password };
}

async function cleanDepartment(client, value) {
  const { rows: [match] } = await client.query(
    "select trim(home_section_column) as name from hb.work_force where lower(trim(home_section_column)) = lower($1) limit 1",
    [text(value)]
  );
  if (!match) throw refuse("Pick a department from the list.");
  return match.name;
}

const signOutEverywhere = (client, userId) =>
  client.query("update core.app_sessions set revoked_at = now() where app_user_id = $1 and revoked_at is null", [userId]);

async function addPerson(client, body, tools) {
  const email = cleanEmail(body.email);
  const name = cleanName(body.name);
  const role = tools.lockedRoles.get(email) || cleanRole(body.role || "worker");
  const shopWork = body.shopWork !== false;
  const department = shopWork ? await cleanDepartment(client, body.department) : null;
  const hours = shopWork ? cleanHours(body.hoursPerDay) : null;
  const password = body.password ? cleanPassword(body.password) : "";
  if (!shopWork && !password) throw refuse("Set a temporary password. Someone who isn't on the worker list only needs a sign-in.");
  const workerKey = workerKeyForEmail(email);
  const { rows: [existing] } = await client.query(
    `select 1 from hb.work_force where lower(worker_email) = $1 or workforce_record_id = $2
     union all select 1 from core.app_users where lower(username) = $1 or lower(email) = $1 or worker_key = $3 limit 1`,
    [email, `hawley:${workerKey}`, workerKey]
  );
  if (existing) throw refuse("Someone with that email is already in Hawley. Find them in the list below.", 409);

  if (shopWork) {
    await client.query(
      `insert into hb.work_force (workforce_record_id, worker_name, worker_email, actively_employed, home_section_column, hours_per_day, source_system, source_synced_at)
       values ($1, $2, $3, true, $4, $5, 'hawley_admin', now())`,
      [`hawley:${workerKey}`, name, email, department, hours]
    );
  }
  const passwordHash = password ? await tools.hashPassword(password) : null;
  await client.query(
    `insert into core.app_users (username, display_name, email, worker_key, worker_name, worker_email, role, active, password_hash, password_set_at, temporary_password, source_system)
     values ($1, $2, $1, $3, $2, $1, $4, $5, $6, case when $5::boolean then now() end, true, 'hawley_admin')`,
    [email, name, workerKey, role, Boolean(passwordHash), passwordHash]
  );
  return {
    email,
    details: { role, department, hours, shopWork, passwordSet: Boolean(passwordHash) },
    message: passwordHash ? `${name} is added and can sign in.` : `${name} is added. Set a password before they sign in.`
  };
}

async function saveDetails(client, body, person) {
  if (!person.onWorkerList) throw refuse(`${person.name} isn't on the worker list.`);
  const name = cleanName(body.name);
  // Some people have no department; saving their name or hours must not force one on them.
  const department = !text(body.department) && !person.department ? null : await cleanDepartment(client, body.department);
  const hours = cleanHours(body.hoursPerDay);
  await client.query(
    "update hb.work_force set worker_name = $2, home_section_column = $3, hours_per_day = $4 where lower(worker_email) = $1",
    [person.email, name, department, hours]
  );
  await client.query(
    "update core.app_users set display_name = $2, worker_name = $2, updated_at = now() where lower(username) = $1",
    [person.email, name]
  );
  return { details: { name, department, hours }, message: `Saved ${name}.` };
}

async function setRole(client, body, person) {
  const role = cleanRole(body.role);
  if (!person.userId) throw refuse(`Set a password for ${person.name} first.`);
  if (person.roleLocked) throw refuse(`${person.name}'s role is fixed in the server settings, so it can't be changed here.`);
  await client.query("update core.app_users set role = $2, updated_at = now() where app_user_id = $1", [person.userId, role]);
  return { details: { from: person.role, to: role }, message: `${person.name} is now ${role === "admin" ? "an admin" : `a ${role}`}.` };
}

async function setPassword(client, body, person, tools) {
  if (person.status === "off") throw refuse(`Turn ${person.name}'s access back on first.`);
  const passwordHash = await tools.hashPassword(cleanPassword(body.password));
  const { rows: [user] } = await client.query(
    `insert into core.app_users (username, display_name, email, worker_key, worker_name, worker_email, role, active, password_hash, password_set_at, temporary_password, source_system)
     values ($1, $2, $1, $3, $2, $1, $4, true, $5, now(), true, 'hawley_admin')
     on conflict (username) do update set active = true, password_hash = excluded.password_hash, password_set_at = now(),
       temporary_password = true, failed_login_count = 0, locked_until = null, updated_at = now()
     returning app_user_id`,
    [person.email, person.name, workerKeyForEmail(person.email), tools.lockedRoles.get(person.email) || person.role, passwordHash]
  );
  await signOutEverywhere(client, user.app_user_id);
  return { details: {}, message: `Password set for ${person.name}. They need to sign in again with it.` };
}

async function turnOff(client, body, person) {
  await client.query("update hb.work_force set actively_employed = false where lower(worker_email) = $1", [person.email]);
  if (person.userId) {
    await client.query("update core.app_users set active = false, updated_at = now() where app_user_id = $1", [person.userId]);
    await signOutEverywhere(client, person.userId);
  }
  return { details: {}, message: `${person.name}'s access is off. Their history is kept. Reassign any open Asana tasks.` };
}

async function turnOn(client, body, person) {
  if (!person.onWorkerList && !person.hasPassword) throw refuse(`${person.name} has no password to turn back on. Ask Jacob to reset this sign-in.`);
  await client.query("update hb.work_force set actively_employed = true where lower(worker_email) = $1", [person.email]);
  if (person.userId && person.hasPassword) {
    await client.query("update core.app_users set active = true, failed_login_count = 0, locked_until = null, updated_at = now() where app_user_id = $1", [person.userId]);
  }
  return { details: {}, message: person.hasPassword ? `${person.name}'s access is back on with their old password.` : `${person.name} is back on the worker list. Set a password before they sign in.` };
}

const CHANGES = { details: saveDetails, role: setRole, password: setPassword, off: turnOff, on: turnOn };

// Run inside a transaction. tools: { hashPassword, lockedRoles: Map(email -> role fixed by the server's email lists) }.
export async function applyPeopleChange(client, body, actor, tools) {
  if (!actor || actor.role !== "admin") throw refuse("Admin access is required.", 403, { code: "ADMIN_REQUIRED" });
  await client.query("select pg_advisory_xact_lock($1)", [LOCK_KEY]);
  // The signed-in role was read before the lock; another admin may have changed it since.
  const { rows: [me] } = await client.query("select username, role, active from core.app_users where app_user_id = $1", [actor.id]);
  if (!me?.active || me.role !== "admin") throw refuse("Admin access is required.", 403, { code: "ADMIN_REQUIRED" });

  const action = text(body?.action);
  let result;
  let email;
  if (action === "add") {
    result = await addPerson(client, body, tools);
    email = result.email;
  } else if (Object.hasOwn(CHANGES, action)) {
    email = emailKey(body.email);
    if (["role", "off"].includes(action) && email === emailKey(me.username)) {
      throw refuse("You can't change your own role or turn off your own access. Ask another admin.");
    }
    result = await CHANGES[action](client, body, await personFor(client, email, tools.lockedRoles), tools);
  } else {
    throw refuse("Unknown change.");
  }
  // Who did what. Passwords are never written here.
  await client.query(
    `insert into core.app_auth_events (event_type, app_user_id, username, worker_key, success, reason, payload)
     values ($1, (select app_user_id from core.app_users where username = $2), $2, $3, true, 'admin_people_page', $4::jsonb)`,
    [`admin_people_${action}`, email, workerKeyForEmail(email), JSON.stringify({ changedBy: me.username, ...result.details })]
  );
  return { email, message: result.message };
}
