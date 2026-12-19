// Runs in Node once per test run. vitest.config.ts made this run's Neon
// branch; this deletes it when the run ends. If a run crashes before this,
// the branch still expires on its own after an hour.
import { deleteTestBranch } from "./neon-branch.ts";

export default function setup() {
  return async function teardown() {
    const branchId = process.env.TEST_BRANCH_ID;
    if (!branchId) return;
    await deleteTestBranch(branchId);
    console.log(`Deleted the test branch ${process.env.TEST_BRANCH_NAME ?? branchId}.`);
  };
}
