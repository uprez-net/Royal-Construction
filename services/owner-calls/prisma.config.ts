import { defineConfig } from "prisma/config";

// Only `prisma generate` runs here. The app owns the database and every
// migration (prisma/migrations at the repository root); this service never
// migrates, so there is no migrations path and no datasource URL is needed.
export default defineConfig({
  schema: "prisma/schema.prisma",
});
