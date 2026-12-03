import { int, mysqlEnum, mysqlTable, boolean, index } from "drizzle-orm/mysql-core";

// Deliberately outside the automatic startup migration journal. Install and
// backfill the shadow read model in a separately approved rollout first.
export const hybridHealthMetadata = mysqlTable("hybridHealthMetadata", {
  id: int("id").primaryKey(),
  novelId: int("novelId").notNull(),
  hasPlaintext: boolean("hasPlaintext").notNull(),
  hasLegacyFile: boolean("hasLegacyFile").notNull(),
  saleMode: mysqlEnum("saleMode", ["chapter", "package"]).notNull(),
  isPublished: boolean("isPublished").notNull(),
}, (table) => ({
  novelHealth: index("hh_novel_health_idx").on(table.novelId, table.hasPlaintext, table.hasLegacyFile, table.saleMode, table.id),
}));

export const hybridHealthMetadataState = mysqlTable("hybridHealthMetadataState", {
  id: int("id").primaryKey(),
  cursor: int("lastEpisodeId").notNull(),
  complete: boolean("complete").notNull(),
  version: int("version").notNull(),
});
