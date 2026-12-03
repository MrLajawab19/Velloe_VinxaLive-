import { seedDemoMeetings } from "../apps/server/src/db/seed.js";

function main(): void {
  const result = seedDemoMeetings();
  console.log(
    `Seed complete: created=${result.createdCount} skipped=${result.skippedCount} total=${result.totalCount}`,
  );
}

try {
  main();
} catch (err) {
  console.error(`SEED FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
