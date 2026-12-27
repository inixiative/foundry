import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  // Only `db push` connects; `generate` runs where there is no database.
  datasource: { url: process.env.DATABASE_URL },
});
