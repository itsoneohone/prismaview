// The suite empties the database it runs against (`PrismaService.cleanDB`). Refuse
// to run unless DATABASE_URL names a test database, whatever env files are or
// aren't on disk: a missing or partial .env.test would otherwise fall back to
// the development database configured in .env.
export function assertTestDatabase(databaseUrl: string | undefined): void {
  let databaseName = '';
  try {
    databaseName = decodeURIComponent(
      new URL(databaseUrl ?? '').pathname.replace(/^\//, ''),
    );
  } catch {
    // Not a parsable URL: databaseName stays empty and the check below fails
  }
  if (!databaseName.endsWith('_test')) {
    throw new Error(
      `Refusing to run the end-to-end suite: DATABASE_URL must name a test ` +
        `database (a name ending in "_test"), got "${databaseName}". ` +
        `The suite deletes every user, user setting, access key, order, trade, ` +
        `transfer and sync job in that database.`,
    );
  }
}
