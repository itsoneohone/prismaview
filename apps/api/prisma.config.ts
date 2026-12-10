import { defineConfig } from 'prisma/config';

// Prisma 7 no longer loads .env files: DATABASE_URL must be in the environment
// (the db:* scripts load it through dotenv-cli).
// process.env is read directly, not through env(), so that `prisma generate`
// still works when DATABASE_URL is unset (as in the first CI job).
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: process.env.DATABASE_URL,
  },
});
