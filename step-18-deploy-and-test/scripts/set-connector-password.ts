// Gives the connector role (made in db/migrations/0005_connector_role.sql) a
// new random password, and writes the connector's connection string into a
// git-ignored file. It prints no password and no connection string.
//
//   npm run db:connector           -> step-18-dev branch; writes .env, as the
//                                     local Hyperdrive string `npm run dev` uses
//   npm run db:connector:production   -> step-18 branch; writes .env.step-18, for
//                                     creating the Hyperdrive config
//
// Both connect as the owner role (DATABASE_URL from .env.step-18-dev or
// .env.step-18), because only the owner may change the connector's password.
//
// A dedicated company's database is its own Neon project, with its own
// connector role and password. The third argument names the variable holding
// that database's owner string:
//
//   npm run db:connector:retail           -> .env, the local string for
//                                            HYPERDRIVE_RETAIL
//   npm run db:connector:retail:production   -> .env.step-18, for its Hyperdrive
//                                            config (npm run hyperdrive:production -- create RETAIL)
//
// Running it again sets a NEW password, so anything using the old one stops
// working: after `db:connector:production`, run `npm run hyperdrive:production -- update`.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Client } from "pg";

export const CONNECTOR_ROLE = "stockroom_connector";

// Sets a new password and returns the connector's connection string: the
// owner's string with the connector's name and password in it.
export async function setConnectorPassword(ownerUrl: string): Promise<string> {
  // 32 random bytes in base64url: only letters, digits, "-" and "_", so it is
  // safe inside the SQL string below and inside a URL.
  const password = randomBytes(32).toString("base64url");
  if (!/^[A-Za-z0-9_-]{40,}$/.test(password)) throw new Error("unexpected password shape");

  const client = new Client({ connectionString: ownerUrl });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    // ALTER ROLE can't take a $1 parameter, so the password is written into
    // the statement; the check above makes that safe. Neon accepts plaintext
    // passwords only, and hashes them itself.
    await client.query(`ALTER ROLE ${CONNECTOR_ROLE} WITH PASSWORD '${password}'`);
  } finally {
    await client.end();
  }

  const url = new URL(ownerUrl);
  url.username = CONNECTOR_ROLE;
  url.password = password;
  // node-postgres ignores channel_binding, and Hyperdrive doesn't accept it.
  url.searchParams.delete("channel_binding");
  return url.toString();
}

// Sets KEY=value in a .env-style file, replacing the line if KEY is there.
function writeSetting(file: string, key: string, value: string): void {
  const lines = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/) : [];
  const at = lines.findIndex((line) => line.startsWith(`${key}=`));
  if (at >= 0) lines[at] = `${key}=${value}`;
  else lines.splice(lines.at(-1) === "" ? lines.length - 1 : lines.length, 0, `${key}=${value}`);
  writeFileSync(file, `${lines.join("\n").replace(/\n*$/, "")}\n`);
}

// Run from the command line:
//   node scripts/set-connector-password.ts <file> <KEY> [OWNER_URL_VARIABLE]
if (import.meta.main) {
  const [file, key, ownerVariable = "DATABASE_URL"] = process.argv.slice(2);
  const ownerUrl = /^[A-Z0-9_]+$/.test(ownerVariable) ? process.env[ownerVariable] : undefined;
  // Only git-ignored files (.gitignore covers .env and .env.*).
  if (!file || !key || !/^\.env(\.[a-z0-9-]+)?$/.test(file) || !/^[A-Z_]+$/.test(key)) {
    console.error("Usage: node scripts/set-connector-password.ts <.env file> <KEY> [OWNER_URL_VARIABLE]");
    process.exit(1);
  }
  if (!ownerUrl?.startsWith("postgres")) {
    console.error(`${ownerVariable} (the owner's connection string) is not set: see .env.step-18-dev or .env.step-18.`);
    process.exit(1);
  }
  console.log(`Setting a new password for ${CONNECTOR_ROLE} on ${new URL(ownerUrl).host}`);
  try {
    writeSetting(file, key, await setConnectorPassword(ownerUrl));
    console.log(`Wrote the connector's connection string to ${file} (${key}). It is git-ignored: never commit or share it.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
