// Runs in Node (from vitest.config.ts and test/global-setup.ts), not in the
// Worker. Each test run gets its own throwaway Neon branch, so the tests run
// real SQL against real Postgres (a mock can't catch a wrong SQL statement),
// and never touch the dev or step-17 branch.
//
// Needs two values in the git-ignored .env file (see .env.example):
//   NEON_API_KEY     a Neon API key from your bootcamp-only Neon account
//   NEON_PROJECT_ID  the project ID, as in the console URL (projects/<id>/...)

import { lookup } from "node:dns/promises";
import { existsSync } from "node:fs";

const NEON_API = "https://console.neon.tech/api/v2";

export interface TestBranch {
  id: string;
  name: string;
  connectionString: string;
}

function neonSettings(): { apiKey: string; projectId: string } {
  // Values already in the environment (for example in CI) win over .env.
  if (existsSync(".env")) process.loadEnvFile(".env");
  const apiKey = process.env.NEON_API_KEY;
  const projectId = process.env.NEON_PROJECT_ID;
  if (!apiKey || !projectId) {
    throw new Error(
      "The tests need their own Neon branch. Copy .env.example to .env in step-17-testing-and-observability and fill in NEON_API_KEY and NEON_PROJECT_ID.",
    );
  }
  return { apiKey, projectId };
}

async function neon<T>(method: string, path: string, body?: unknown): Promise<T> {
  const { apiKey } = neonSettings();
  const response = await fetch(`${NEON_API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`Neon API ${method} ${path} failed (${response.status}): ${await response.text()}`);
  }
  return (await response.json()) as T;
}

interface Operation {
  id: string;
  status: string;
}

// Creating a branch starts operations (copy the data, start a compute). Wait
// for them, so the first connection doesn't race a compute that is starting.
async function waitFor(projectId: string, operations: Operation[]): Promise<void> {
  for (const op of operations) {
    for (let attempt = 0; ; attempt++) {
      const { operation } = await neon<{ operation: Operation }>("GET", `/projects/${projectId}/operations/${op.id}`);
      if (operation.status === "finished") break;
      if (operation.status === "failed" || operation.status === "error" || attempt >= 60) {
        throw new Error(`Neon operation ${op.id} did not finish (status ${operation.status})`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

// A new branch has a new host name, and a slow home network may fail to find it at
// first. Wait until it is found, so the run doesn't stop with ENOTFOUND.
async function waitForDns(host: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      await lookup(host, { all: true }); // the same lookup a database connection makes
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  throw new Error("The test branch's host name can't be found in DNS. Check the internet connection, then run the tests again.");
}

// A branch of the project's default branch, which stays empty: the run
// applies every migration to it from zero. It expires after two hours (a full
// run can take almost one), so Neon
// deletes it even if a run crashes before its own clean-up.
export async function createTestBranch(): Promise<TestBranch> {
  const { projectId } = neonSettings();
  const name = `test-run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const created = await neon<{
    branch: { id: string; name: string };
    operations: Operation[];
    connection_uris?: { connection_uri: string }[];
  }>("POST", `/projects/${projectId}/branches`, {
    branch: { name, expires_at: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() },
    endpoints: [{ type: "read_write" }],
  });
  // verify-full checks Neon's certificate and host name; pg warns that
  // "require" will mean less than that in its next major version.
  const connectionString = created.connection_uris?.[0]?.connection_uri.replace("sslmode=require", "sslmode=verify-full");
  if (!connectionString) {
    await deleteTestBranch(created.branch.id);
    throw new Error("Neon created the test branch but returned no connection string.");
  }
  try {
    await waitFor(projectId, created.operations);
    await waitForDns(new URL(connectionString).hostname);
  } catch (error) {
    await deleteTestBranch(created.branch.id);
    throw error;
  }
  return { id: created.branch.id, name: created.branch.name, connectionString };
}

export async function deleteTestBranch(branchId: string): Promise<void> {
  const { projectId } = neonSettings();
  await neon("DELETE", `/projects/${projectId}/branches/${branchId}`);
}
