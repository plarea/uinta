// Feature flags (issue #22):
//   - evaluation matrix: precedence user > group > percent > default,
//     with precomputed FNV-1a buckets for the percent cases;
//   - admin API: anonymous 401 / non-admin 404 on every route; CRUD,
//     upsert semantics, validation, and cascade behavior;
//   - caller read GET /api/v1/flags returns the caller's own
//     effective flags;
//   - module gating: a module:<name> flag ANDs with user enablement
//     in MCP tools/list, tools/call, and REST routes;
//   - account deletion removes group memberships and user targets;
//   - there is NO MCP administration surface for flags.

import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionCookie, setup } from "./helpers.js";
import { createUser, issueToken } from "../src/core/auth.js";
import { createSession } from "../src/core/sessions.js";
import { all, first, run } from "../src/core/db.js";
import { isEnabled, effectiveFlags, percentBucket } from "../src/core/flags.js";

async function makeAdmin(db, email = "admin@example.com") {
  const user = await createUser(db, { name: "Admin", email });
  await run(db, "UPDATE core_users SET is_admin = 1 WHERE id = ?", user.id);
  const token = await issueToken(db, user.id, "test");
  // Admin endpoints are session-only (issue #39): the token is kept to
  // prove it is refused there.
  return { user, token, session: await sessionCookie(db, user.id) };
}

const NOW = "2026-12-04T00:00:00.000Z";

async function seedFlag(db, key, def = 0) {
  const r = await run(
    db,
    "INSERT INTO core_flags (key, description, default_enabled, created_at, updated_at) VALUES (?, NULL, ?, ?, ?)",
    key, def, NOW, NOW,
  );
  return r.meta.last_row_id;
}

async function seedGroup(db, name) {
  const r = await run(
    db,
    "INSERT INTO core_groups (name, description, created_at) VALUES (?, NULL, ?)",
    name, NOW,
  );
  return r.meta.last_row_id;
}

async function seedMember(db, groupId, userId) {
  await run(db, "INSERT INTO core_group_members (group_id, user_id) VALUES (?, ?)", groupId, userId);
}

async function seedTarget(db, flagId, { type, userId = null, groupId = null, percent = null, enabled = 0 }) {
  await run(
    db,
    `INSERT INTO core_flag_targets (flag_id, target_type, user_id, group_id, percent, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    flagId, type, userId, groupId, percent, enabled, NOW,
  );
}

// ---------- evaluation ----------

test("percentBucket matches precomputed FNV-1a values", () => {
  // Computed once from the documented algorithm (FNV-1a 32-bit of
  // "<flagKey>:<userId>", mod 100) and pinned here so any change to
  // the hash breaks loudly instead of silently re-bucketing users.
  assert.equal(percentBucket("beta-feature", 1), 57);
  assert.equal(percentBucket("beta-feature", 2), 0);
  assert.equal(percentBucket("beta-feature", 3), 19);
  assert.equal(percentBucket("beta-feature", 5), 81);
  assert.equal(percentBucket("rollout", 5), 7);
  assert.equal(percentBucket("module:tasks", 1), 32);
});

test("evaluation: flag default applies when no targets exist; unknown flag is false", async () => {
  const { db, users } = await setup();
  await seedFlag(db, "off-by-default", 0);
  await seedFlag(db, "on-by-default", 1);
  assert.equal(await isEnabled(db, "off-by-default", users.a.id), false);
  assert.equal(await isEnabled(db, "on-by-default", users.a.id), true);
  assert.equal(await isEnabled(db, "no-such-flag", users.a.id), false);
  const eff = await effectiveFlags(db, users.a.id);
  // module:recipes is seeded by migration 0019 (#166), `feedback`
  // by migration 0020 (#17), module:notes by migration 0021
  // (#18) and module:expenses by migration 0023 (#176), all
  // default OFF.
  assert.deepEqual(eff, { feedback: false, "module:expenses": false, "module:notes": false, "module:recipes": false, "off-by-default": false, "on-by-default": true });
});

test("evaluation: user target overrides group, percent, and default", async () => {
  const { db, users } = await setup();
  const g = await seedGroup(db, "beta");
  await seedMember(db, g, users.a.id);

  // user OFF beats group ON, percent 100, and default ON.
  const f1 = await seedFlag(db, "f-user-off", 1);
  await seedTarget(db, f1, { type: "group", groupId: g, enabled: 1 });
  await seedTarget(db, f1, { type: "percent", percent: 100, enabled: 1 });
  await seedTarget(db, f1, { type: "user", userId: users.a.id, enabled: 0 });
  assert.equal(await isEnabled(db, "f-user-off", users.a.id), false);

  // user ON beats group OFF, percent 0, and default OFF.
  const f2 = await seedFlag(db, "f-user-on", 0);
  await seedTarget(db, f2, { type: "group", groupId: g, enabled: 0 });
  await seedTarget(db, f2, { type: "percent", percent: 0, enabled: 1 });
  await seedTarget(db, f2, { type: "user", userId: users.a.id, enabled: 1 });
  assert.equal(await isEnabled(db, "f-user-on", users.a.id), true);

  // A user target for a DIFFERENT user does not leak.
  const f3 = await seedFlag(db, "f-other-user", 0);
  await seedTarget(db, f3, { type: "user", userId: users.b.id, enabled: 1 });
  assert.equal(await isEnabled(db, "f-other-user", users.a.id), false);
  assert.equal(await isEnabled(db, "f-other-user", users.b.id), true);
});

test("evaluation: group targets beat percent and default; any-on wins across groups", async () => {
  const { db, users } = await setup();
  const g1 = await seedGroup(db, "g1");
  const g2 = await seedGroup(db, "g2");
  await seedMember(db, g1, users.a.id);
  await seedMember(db, g2, users.a.id);

  // group ON beats percent 0 and default OFF.
  const f1 = await seedFlag(db, "f-group-on", 0);
  await seedTarget(db, f1, { type: "group", groupId: g1, enabled: 1 });
  await seedTarget(db, f1, { type: "percent", percent: 0, enabled: 1 });
  assert.equal(await isEnabled(db, "f-group-on", users.a.id), true);

  // group OFF (present, none on) beats percent 100 and default ON.
  const f2 = await seedFlag(db, "f-group-off", 1);
  await seedTarget(db, f2, { type: "group", groupId: g1, enabled: 0 });
  await seedTarget(db, f2, { type: "percent", percent: 100, enabled: 1 });
  assert.equal(await isEnabled(db, "f-group-off", users.a.id), false);

  // Mixed groups: one on, one off -> ON.
  const f3 = await seedFlag(db, "f-group-mixed", 0);
  await seedTarget(db, f3, { type: "group", groupId: g1, enabled: 0 });
  await seedTarget(db, f3, { type: "group", groupId: g2, enabled: 1 });
  assert.equal(await isEnabled(db, "f-group-mixed", users.a.id), true);

  // Both groups off -> OFF.
  const f4 = await seedFlag(db, "f-group-both-off", 1);
  await seedTarget(db, f4, { type: "group", groupId: g1, enabled: 0 });
  await seedTarget(db, f4, { type: "group", groupId: g2, enabled: 0 });
  assert.equal(await isEnabled(db, "f-group-both-off", users.a.id), false);

  // A group the user is NOT in contributes nothing.
  const g3 = await seedGroup(db, "g3-not-member");
  const f5 = await seedFlag(db, "f-group-not-member", 0);
  await seedTarget(db, f5, { type: "group", groupId: g3, enabled: 1 });
  assert.equal(await isEnabled(db, "f-group-not-member", users.a.id), false);
});

test("evaluation: percent target buckets deterministically and beats the default", async () => {
  const { db, users } = await setup();
  // Precomputed buckets for "beta-feature": user 1 -> 57, user 2 -> 0,
  // user 3 -> 19 (see the percentBucket pinning test above).
  assert.equal(users.a.id, 1);
  assert.equal(users.b.id, 2);
  assert.equal(users.c.id, 3);

  const f = await seedFlag(db, "beta-feature", 1); // default ON
  await seedTarget(db, f, { type: "percent", percent: 50, enabled: 1 });
  assert.equal(await isEnabled(db, "beta-feature", users.a.id), false); // bucket 57 >= 50
  assert.equal(await isEnabled(db, "beta-feature", users.b.id), true); // bucket 0 < 50
  assert.equal(await isEnabled(db, "beta-feature", users.c.id), true); // bucket 19 < 50

  // Boundary: bucket 57 is off at percent 57 and on at percent 58.
  await run(db, "UPDATE core_flag_targets SET percent = 57 WHERE flag_id = ?", f);
  assert.equal(await isEnabled(db, "beta-feature", users.a.id), false);
  await run(db, "UPDATE core_flag_targets SET percent = 58 WHERE flag_id = ?", f);
  assert.equal(await isEnabled(db, "beta-feature", users.a.id), true);

  // 0% is always off (even with default ON); 100% is always on (even
  // with default OFF).
  await run(db, "UPDATE core_flag_targets SET percent = 0 WHERE flag_id = ?", f);
  for (const u of [users.a, users.b, users.c]) {
    assert.equal(await isEnabled(db, "beta-feature", u.id), false);
  }
  const f2 = await seedFlag(db, "beta-feature-100", 0);
  await seedTarget(db, f2, { type: "percent", percent: 100, enabled: 1 });
  for (const u of [users.a, users.b, users.c]) {
    assert.equal(await isEnabled(db, "beta-feature-100", u.id), true);
  }

  // Stability: repeated evaluation gives the same answer.
  assert.equal(await isEnabled(db, "beta-feature", users.a.id),
    await isEnabled(db, "beta-feature", users.a.id));
});

// ---------- admin API authz ----------

const ADMIN_ROUTES = [
  ["GET", "/api/v1/admin/flags"],
  ["POST", "/api/v1/admin/flags"],
  ["PATCH", "/api/v1/admin/flags/1"],
  ["DELETE", "/api/v1/admin/flags/1"],
  ["POST", "/api/v1/admin/flags/1/targets"],
  ["DELETE", "/api/v1/admin/flags/1/targets/1"],
  ["GET", "/api/v1/admin/groups"],
  ["POST", "/api/v1/admin/groups"],
  ["DELETE", "/api/v1/admin/groups/1"],
  ["POST", "/api/v1/admin/groups/1/members"],
  ["DELETE", "/api/v1/admin/groups/1/members/1"],
];

test("admin flags/groups API: anonymous gets 401, non-admin gets 404, on every route", async () => {
  const { client, db, users } = await setup();
  const admin = await makeAdmin(db);
  const aSession = await sessionCookie(db, users.a.id);
  for (const [method, path] of ADMIN_ROUTES) {
    const opts = method === "GET" || method === "DELETE" ? {} : { body: {} };
    const anon = await client.req(method, path, opts);
    assert.equal(anon.status, 401, `${method} ${path} anonymous`);
    const nonAdmin = await client.req(method, path, { session: aSession, ...opts });
    assert.equal(nonAdmin.status, 404, `${method} ${path} non-admin`);
    assert.equal(nonAdmin.json.error.code, "not_found");
    // Even the admin's own tb_ token is not an admin credential.
    const adminToken = await client.req(method, path, { token: admin.token, ...opts });
    assert.equal(adminToken.status, 401, `${method} ${path} admin's bearer token`);
  }
});

test("flags are not administrable over MCP", async () => {
  const { client, tokens, db } = await setup();
  const admin = await makeAdmin(db);
  await client.req("POST", "/api/v1/admin/flags", { session: admin.session, body: { key: "mcp-check" } });
  // No flag-shaped tool exists in any user's tool list.
  const tools = await client.mcpList(admin.token);
  assert.ok(tools.every((t) => !/flag/i.test(t.name)), "no MCP tool mentions flags");
  // And tools/call for an imagined admin tool is an unknown-tool error.
  const r = await client.mcp(admin.token, "tools/call", { name: "set_flag", arguments: {} });
  assert.equal(r.json.result, undefined);
  assert.equal(r.json.error.code, -32602);
});

// ---------- admin API CRUD ----------

test("flag CRUD: create, duplicate 409, key validation, patch, delete removes targets", async () => {
  const { client, db } = await setup();
  const admin = await makeAdmin(db);

  const created = await client.req("POST", "/api/v1/admin/flags", {
    session: admin.session,
    body: { key: "new-ui", description: "New UI rollout", default_enabled: true },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.flag.key, "new-ui");
  assert.equal(created.json.flag.default_enabled, true);
  assert.deepEqual(created.json.flag.targets, []);
  const flagId = created.json.flag.id;

  const dup = await client.req("POST", "/api/v1/admin/flags", {
    session: admin.session, body: { key: "new-ui" },
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.error.code, "flag_already_exists");

  for (const bad of ["", "Upper", "has space", "bang!", "slash/key", 42, null]) {
    const r = await client.req("POST", "/api/v1/admin/flags", {
      session: admin.session, body: { key: bad },
    });
    assert.equal(r.status, 400, `key ${JSON.stringify(bad)}`);
  }
  // The full allowed alphabet, including the module: convention.
  for (const good of ["module:tasks", "a.b-c_d:e", "x"]) {
    const r = await client.req("POST", "/api/v1/admin/flags", {
      session: admin.session, body: { key: good },
    });
    assert.equal(r.status, 201, `key ${good}`);
  }

  const patched = await client.req("PATCH", `/api/v1/admin/flags/${flagId}`, {
    session: admin.session, body: { description: "Updated", default_enabled: false },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.flag.description, "Updated");
  assert.equal(patched.json.flag.default_enabled, false);

  const patchMissing = await client.req("PATCH", "/api/v1/admin/flags/99999", {
    session: admin.session, body: { default_enabled: true },
  });
  assert.equal(patchMissing.status, 404);
  assert.equal(patchMissing.json.error.code, "flag_not_found");

  // Delete removes the flag and its targets.
  await client.req("POST", `/api/v1/admin/flags/${flagId}/targets`, {
    session: admin.session, body: { target_type: "percent", percent: 25 },
  });
  const del = await client.req("DELETE", `/api/v1/admin/flags/${flagId}`, { session: admin.session });
  assert.equal(del.status, 200);
  assert.equal(await first(db, "SELECT id FROM core_flags WHERE id = ?", flagId), null);
  assert.deepEqual(await all(db, "SELECT id FROM core_flag_targets WHERE flag_id = ?", flagId), []);
  const delAgain = await client.req("DELETE", `/api/v1/admin/flags/${flagId}`, { session: admin.session });
  assert.equal(delAgain.status, 404);
});

test("flag targets: upsert semantics, resolution by email, validation, removal", async () => {
  const { client, db, users } = await setup();
  const admin = await makeAdmin(db);
  const flag = (await client.req("POST", "/api/v1/admin/flags", {
    session: admin.session, body: { key: "targeted" },
  })).json.flag;

  // Create a user WITH an email for the by-email paths.
  const dana = await createUser(db, { name: "Dana", email: "dana@example.com" });

  // User target by email.
  let r = await client.req("POST", `/api/v1/admin/flags/${flag.id}/targets`, {
    session: admin.session, body: { target_type: "user", email: "Dana@Example.com", enabled: true },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.flag.targets.length, 1);
  assert.equal(r.json.flag.targets[0].user_id, dana.id);
  assert.equal(r.json.flag.targets[0].user_email, "dana@example.com");
  assert.equal(r.json.flag.targets[0].enabled, true);
  assert.equal(await isEnabled(db, "targeted", dana.id), true);

  // Upsert: same (flag, user) flips in place, no second row.
  r = await client.req("POST", `/api/v1/admin/flags/${flag.id}/targets`, {
    session: admin.session, body: { target_type: "user", user_id: dana.id, enabled: false },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.flag.targets.length, 1);
  assert.equal(r.json.flag.targets[0].enabled, false);
  assert.equal(await isEnabled(db, "targeted", dana.id), false);

  // Unknown users -> 400 unknown_user, by email and by id.
  r = await client.req("POST", `/api/v1/admin/flags/${flag.id}/targets`, {
    session: admin.session, body: { target_type: "user", email: "ghost@example.com", enabled: true },
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "unknown_user");
  r = await client.req("POST", `/api/v1/admin/flags/${flag.id}/targets`, {
    session: admin.session, body: { target_type: "user", user_id: 99999, enabled: true },
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "unknown_user");

  // Group target: unknown group -> 400 unknown_group; known group works.
  r = await client.req("POST", `/api/v1/admin/flags/${flag.id}/targets`, {
    session: admin.session, body: { target_type: "group", group_id: 99999, enabled: true },
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "unknown_group");
  const group = (await client.req("POST", "/api/v1/admin/groups", {
    session: admin.session, body: { name: "beta" },
  })).json.group;
  r = await client.req("POST", `/api/v1/admin/flags/${flag.id}/targets`, {
    session: admin.session, body: { target_type: "group", group_id: group.id, enabled: true },
  });
  assert.equal(r.status, 200);
  const groupTarget = r.json.flag.targets.find((t) => t.target_type === "group");
  assert.equal(groupTarget.group_name, "beta");

  // Percent: range validation + upsert keeps exactly one percent row.
  for (const bad of [-1, 101, 50.5, "50", null]) {
    r = await client.req("POST", `/api/v1/admin/flags/${flag.id}/targets`, {
      session: admin.session, body: { target_type: "percent", percent: bad },
    });
    assert.equal(r.status, 400, `percent ${JSON.stringify(bad)}`);
  }
  await client.req("POST", `/api/v1/admin/flags/${flag.id}/targets`, {
    session: admin.session, body: { target_type: "percent", percent: 10 },
  });
  r = await client.req("POST", `/api/v1/admin/flags/${flag.id}/targets`, {
    session: admin.session, body: { target_type: "percent", percent: 90 },
  });
  const percentTargets = r.json.flag.targets.filter((t) => t.target_type === "percent");
  assert.equal(percentTargets.length, 1);
  assert.equal(percentTargets[0].percent, 90);

  // Remove a target; removing it again is a 404.
  const userTarget = r.json.flag.targets.find((t) => t.target_type === "user");
  const del = await client.req("DELETE", `/api/v1/admin/flags/${flag.id}/targets/${userTarget.id}`, {
    session: admin.session,
  });
  assert.equal(del.status, 200);
  const delAgain = await client.req("DELETE", `/api/v1/admin/flags/${flag.id}/targets/${userTarget.id}`, {
    session: admin.session,
  });
  assert.equal(delAgain.status, 404);
  assert.equal(delAgain.json.error.code, "target_not_found");

  // Targets on a missing flag -> 404 flag_not_found.
  r = await client.req("POST", "/api/v1/admin/flags/99999/targets", {
    session: admin.session, body: { target_type: "percent", percent: 10 },
  });
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, "flag_not_found");

  // users.a (id 1) was never targeted; sanity: seed data untouched.
  assert.equal(users.a.id, 1);
});

test("groups: create, duplicate 409, membership add/remove, delete removes flag targets", async () => {
  const { client, db } = await setup();
  const admin = await makeAdmin(db);
  const dana = await createUser(db, { name: "Dana", email: "dana@example.com" });

  const created = await client.req("POST", "/api/v1/admin/groups", {
    session: admin.session, body: { name: "beta", description: "Beta testers" },
  });
  assert.equal(created.status, 201);
  const group = created.json.group;
  assert.deepEqual(group.members, []);

  const dup = await client.req("POST", "/api/v1/admin/groups", {
    session: admin.session, body: { name: "beta" },
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.error.code, "group_already_exists");

  // Add by email; adding again is idempotent (still one member).
  let r = await client.req("POST", `/api/v1/admin/groups/${group.id}/members`, {
    session: admin.session, body: { email: "dana@example.com" },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.group.members.length, 1);
  assert.equal(r.json.group.members[0].user_id, dana.id);
  r = await client.req("POST", `/api/v1/admin/groups/${group.id}/members`, {
    session: admin.session, body: { user_id: dana.id },
  });
  assert.equal(r.json.group.members.length, 1);

  // Unknown member -> 400 unknown_user.
  r = await client.req("POST", `/api/v1/admin/groups/${group.id}/members`, {
    session: admin.session, body: { email: "ghost@example.com" },
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, "unknown_user");

  // GET lists the group with its members.
  r = await client.req("GET", "/api/v1/admin/groups", { session: admin.session });
  assert.equal(r.json.groups.length, 1);
  assert.equal(r.json.groups[0].members[0].email, "dana@example.com");

  // Remove the member; removing again is a 404.
  r = await client.req("DELETE", `/api/v1/admin/groups/${group.id}/members/${dana.id}`, {
    session: admin.session,
  });
  assert.equal(r.status, 200);
  r = await client.req("DELETE", `/api/v1/admin/groups/${group.id}/members/${dana.id}`, {
    session: admin.session,
  });
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, "member_not_found");

  // Deleting the group removes memberships AND flag targets on it.
  await client.req("POST", `/api/v1/admin/groups/${group.id}/members`, {
    session: admin.session, body: { user_id: dana.id },
  });
  const flag = (await client.req("POST", "/api/v1/admin/flags", {
    session: admin.session, body: { key: "grouped" },
  })).json.flag;
  await client.req("POST", `/api/v1/admin/flags/${flag.id}/targets`, {
    session: admin.session, body: { target_type: "group", group_id: group.id, enabled: true },
  });
  assert.equal(await isEnabled(db, "grouped", dana.id), true);
  r = await client.req("DELETE", `/api/v1/admin/groups/${group.id}`, { session: admin.session });
  assert.equal(r.status, 200);
  assert.equal(await first(db, "SELECT id FROM core_groups WHERE id = ?", group.id), null);
  assert.deepEqual(await all(db, "SELECT group_id FROM core_group_members WHERE group_id = ?", group.id), []);
  assert.deepEqual(await all(db, "SELECT id FROM core_flag_targets WHERE group_id = ?", group.id), []);
  assert.equal(await isEnabled(db, "grouped", dana.id), false);
});

// ---------- caller read ----------

test("GET /api/v1/flags returns the caller's own effective flags", async () => {
  const { client, db, tokens, users } = await setup();
  const anon = await client.req("GET", "/api/v1/flags");
  assert.equal(anon.status, 401);

  // Only the migration-seeded flags are defined: module:recipes
  // (#166, migration 0019), feedback (#17, migration 0020),
  // module:notes (#18, migration 0021) and module:expenses (#176,
  // migration 0023), all default off: the map carries exactly
  // those four.
  let r = await client.req("GET", "/api/v1/flags", { token: tokens.a });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { flags: { feedback: false, "module:expenses": false, "module:notes": false, "module:recipes": false } });

  const admin = await makeAdmin(db);
  await client.req("POST", "/api/v1/admin/flags", {
    session: admin.session, body: { key: "everyone", default_enabled: true },
  });
  const targeted = (await client.req("POST", "/api/v1/admin/flags", {
    session: admin.session, body: { key: "just-a", default_enabled: false },
  })).json.flag;
  await client.req("POST", `/api/v1/admin/flags/${targeted.id}/targets`, {
    session: admin.session, body: { target_type: "user", user_id: users.a.id, enabled: true },
  });

  r = await client.req("GET", "/api/v1/flags", { token: tokens.a });
  assert.deepEqual(r.json.flags, { feedback: false, "module:expenses": false, "module:notes": false, "module:recipes": false, everyone: true, "just-a": true });
  // Another caller sees their own resolution, not A's target.
  r = await client.req("GET", "/api/v1/flags", { token: tokens.b });
  assert.deepEqual(r.json.flags, { feedback: false, "module:expenses": false, "module:notes": false, "module:recipes": false, everyone: true, "just-a": false });
});

// ---------- module gating ----------

test("module gating: module:tasks flag ANDs with enablement across MCP and REST", async () => {
  const { client, db, tokens, users } = await setup();
  const admin = await makeAdmin(db);

  // A enables tasks; with NO flag, behavior is exactly as before.
  await client.req("PATCH", "/api/v1/modules", {
    session: await sessionCookie(db, users.a.id), body: { key: "tasks", enabled: true },
  });
  let tools = await client.mcpList(tokens.a);
  assert.ok(tools.some((t) => t.name === "list_lists"), "tasks tools visible without a flag");
  let rest = await client.req("GET", "/api/v1/tasks/lists", { token: tokens.a });
  assert.equal(rest.status, 200);

  // Create module:tasks, default OFF: A loses tasks everywhere, even
  // though the enablement toggle is still on.
  const flag = (await client.req("POST", "/api/v1/admin/flags", {
    session: admin.session, body: { key: "module:tasks", default_enabled: false },
  })).json.flag;
  tools = await client.mcpList(tokens.a);
  assert.ok(!tools.some((t) => t.name === "list_lists"), "tasks tools gated off");
  assert.ok(tools.some((t) => t.name === "get_today"), "ungated calories tools remain");
  rest = await client.req("GET", "/api/v1/tasks/lists", { token: tokens.a });
  assert.equal(rest.status, 404);
  assert.equal(rest.json.error.code, "tool_not_enabled");
  const call = await client.mcp(tokens.a, "tools/call", { name: "list_lists", arguments: {} });
  assert.equal(call.json.error.code, -32602);
  // The module catalogue also reports it as not enabled.
  const mods = await client.req("GET", "/api/v1/modules", { token: tokens.a });
  assert.equal(mods.json.modules.find((m) => m.key === "tasks").enabled, false);
  assert.equal(mods.json.modules.find((m) => m.key === "calories").enabled, true);

  // A user target ON for A restores tasks for A only.
  await client.req("POST", `/api/v1/admin/flags/${flag.id}/targets`, {
    session: admin.session, body: { target_type: "user", user_id: users.a.id, enabled: true },
  });
  tools = await client.mcpList(tokens.a);
  assert.ok(tools.some((t) => t.name === "list_lists"), "tasks tools restored by user target");
  rest = await client.req("GET", "/api/v1/tasks/lists", { token: tokens.a });
  assert.equal(rest.status, 200);

  // Flipping the target OFF gates A again; deleting the flag restores
  // plain enablement behavior.
  await client.req("POST", `/api/v1/admin/flags/${flag.id}/targets`, {
    session: admin.session, body: { target_type: "user", user_id: users.a.id, enabled: false },
  });
  tools = await client.mcpList(tokens.a);
  assert.ok(!tools.some((t) => t.name === "list_lists"), "tasks tools gated off again");
  await client.req("DELETE", `/api/v1/admin/flags/${flag.id}`, { session: admin.session });
  tools = await client.mcpList(tokens.a);
  assert.ok(tools.some((t) => t.name === "list_lists"), "flag removal restores enablement behavior");
});

// ---------- deletion cascade ----------

test("account deletion removes group memberships and user flag targets", async () => {
  const { client, db } = await setup();
  const admin = await makeAdmin(db);
  const dana = await createUser(db, { name: "Dana", email: "dana@example.com" });
  const danaSession = await sessionCookie(db, dana.id);

  const group = (await client.req("POST", "/api/v1/admin/groups", {
    session: admin.session, body: { name: "beta" },
  })).json.group;
  await client.req("POST", `/api/v1/admin/groups/${group.id}/members`, {
    session: admin.session, body: { user_id: dana.id },
  });
  const flag = (await client.req("POST", "/api/v1/admin/flags", {
    session: admin.session, body: { key: "doomed" },
  })).json.flag;
  await client.req("POST", `/api/v1/admin/flags/${flag.id}/targets`, {
    session: admin.session, body: { target_type: "user", user_id: dana.id, enabled: true },
  });
  await client.req("POST", `/api/v1/admin/flags/${flag.id}/targets`, {
    session: admin.session, body: { target_type: "group", group_id: group.id, enabled: true },
  });
  assert.equal(await isEnabled(db, "doomed", dana.id), true);

  const del = await client.req("DELETE", "/api/v1/account", { session: danaSession });
  assert.equal(del.status, 200);
  assert.deepEqual(await all(db, "SELECT group_id FROM core_group_members WHERE user_id = ?", dana.id), []);
  assert.deepEqual(await all(db, "SELECT id FROM core_flag_targets WHERE user_id = ?", dana.id), []);
  // The group and its group target are not Dana's data: both survive.
  assert.ok(await first(db, "SELECT id FROM core_groups WHERE id = ?", group.id));
  const remaining = await all(db, "SELECT target_type FROM core_flag_targets WHERE flag_id = ?", flag.id);
  assert.deepEqual(remaining.map((r) => r.target_type), ["group"]);
});

// ---------- /admin page ----------

test("/admin page renders the Flags section for an admin session", async () => {
  const { app, client, db } = await setup();
  const admin = await makeAdmin(db);
  // Create content through the API with the admin's session.
  await client.req("POST", "/api/v1/admin/flags", {
    session: admin.session, body: { key: "page-flag", description: "Shown on /admin" },
  });
  await client.req("POST", "/api/v1/admin/groups", {
    session: admin.session, body: { name: "page-group" },
  });

  const session = await createSession(db, admin.user.id);
  const res = await app.handle(new Request("http://test/admin", {
    headers: { cookie: `__Host-tb_session=${session.token}` },
  }));
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes("Feature flags"), "flags section heading");
  assert.ok(html.includes("page-flag"), "flag key rendered");
  assert.ok(html.includes("page-group"), "group rendered");
});
