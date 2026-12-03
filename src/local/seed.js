// Seed a local SQLite database: migrations + Tyler as user 1 with the
// calories module enabled, plus a second demo user (no modules enabled)
// for trying tenant isolation by hand.
//
//   npm run seed            -> writes ./toolbox-dev.db, prints tokens
//
// The tokens printed are for LOCAL DEV ONLY.

import { createLocalDb, applyMigrations } from "./d1-adapter.js";
import { createUser, issueToken } from "../core/auth.js";
import { registry } from "../index.js";

const path = process.argv[2] ?? "./toolbox-dev.db";
const db = createLocalDb(path);
await applyMigrations(db, new URL("../../migrations", import.meta.url).pathname);

const tyler = await createUser(db, { id: 1, name: "Tyler" });
await registry.setEnabled(db, tyler.id, "calories", true);
const tylerToken = await issueToken(db, tyler.id, "dev-seed");

const demo = await createUser(db, { name: "Demo User 2" });
const demoToken = await issueToken(db, demo.id, "dev-seed");

console.log(`seeded ${path}`);
console.log(`user 1 (Tyler, calories enabled): Bearer ${tylerToken}`);
console.log(`user ${demo.id} (no tools enabled): Bearer ${demoToken}`);
db.close();
