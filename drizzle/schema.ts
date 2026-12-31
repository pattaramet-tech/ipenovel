import {
  type AnyMySqlColumn,
  int,
  tinyint,
  char,
  mysqlEnum,
  mysqlTable,
  text,
  mediumtext,
  timestamp,
  varchar,
  decimal,
  boolean,
  uniqueIndex,
  index,
  unique,
  foreignKey,
  primaryKey,
  check,
} from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";

/**
 * Core user table backing auth flow.
 * Extended with role-based access control for admin, author, and user.
 */
export const users = mysqlTable(
  "users",
  {
    id: int("id").autoincrement().primaryKey(),
    openId: varchar("openId", { length: 64 }).notNull().unique(),
    name: text("name"),
    email: varchar("email", { length: 320 }),
    loginMethod: varchar("loginMethod", { length: 64 }),
    passwordHash: varchar("passwordHash", { length: 255 }),
    role: mysqlEnum("role", ["user", "author", "admin"]).default("user").notNull(),
    // IPE-063R1: pen name / author display name, kept separate from the
    // account name. Nullable — legacy admins have no explicit author name
    // and fall back to their account name.
    authorName: varchar("authorName", { length: 255 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
    lastSignedIn: timestamp("lastSignedIn").defaultNow().notNull(),
  },
  (table) => ({
    // Added for Google OpenID Connect direct-login account linking (see
    // server/services/googleIdentityService.ts's findUsersByNormalizedEmail)
    // - every Google sign-in with no existing authIdentities row looks up
    // users by email to decide link-vs-create-vs-fail-closed; without this
    // index that lookup is an unindexed full table scan on every such
    // login. Purely additive - does not change users.id, users.openId, or
    // any existing constraint/behavior.
    emailIdx: index("users_email_idx").on(table.email),
    // PR #45 review finding "Avoid a full-table locking scan for role
    // changes" - server/db.ts's lockAdminRoleRows() runs
    // `WHERE role = 'admin' ORDER BY id FOR UPDATE` as the first lock any
    // admin.users role-change transaction acquires (see
    // server/services/adminUserManagementService.ts's updateAdminUserProfile
    // "LOCK HIERARCHY" docstring). Without a supporting index, that query
    // scans (and locks) the entire `users` table on MySQL/MariaDB, blocking
    // unrelated writes like the login-time upsertUser update for as long as
    // the transaction runs. `(role, id)` - role first, matching the WHERE
    // clause; id second, matching the ORDER BY - lets the same index satisfy
    // both, so the query becomes an index range scan over just the admin
    // rows instead of a full-table scan. Migration 0036 adds this index;
    // purely additive - does not change any existing column, constraint, or
    // behavior.
    roleIdIdx: index("users_role_id_idx").on(table.role, table.id),
  })
);

export const authorRegistrations = mysqlTable("authorRegistrations", {
  userId: int("userId").primaryKey(),
  googleIdentityId: int("googleIdentityId").notNull(),
  revision: int("revision").notNull().default(1),
  status: mysqlEnum("status", ["invited","pending","approved","rejected"]).notNull(),
  invitedByAdminId: int("invitedByAdminId"),
  invitedAt: timestamp("invitedAt").defaultNow().notNull(),
  submittedAt: timestamp("submittedAt"),
  decidedByAdminId: int("decidedByAdminId"),
  decidedAt: timestamp("decidedAt"),
  encryptedApplication: text("encryptedApplication"),
}, table => ({
  statusUserIdx: index("authorRegistrations_status_user_idx").on(table.status,table.userId),
  userFk: foreignKey({name:"authorRegistrations_user_fk",columns:[table.userId],foreignColumns:[users.id]}).onDelete("cascade"),
}));

export const authorBankProfiles = mysqlTable("authorBankProfiles", {
  userId: int("userId").primaryKey(),
  encryptedDetails: text("encryptedDetails").notNull(),
  revision: int("revision").notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull(),
}, table => ({
  userFk: foreignKey({name:"authorBankProfiles_user_fk",columns:[table.userId],foreignColumns:[users.id]}).onDelete("restrict"),
}));

// Append-only author rate agreements; the row is its own audit record.
export const authorRevenueRateChanges=mysqlTable("authorRevenueRateChanges",{
  id:int("id").autoincrement().primaryKey(),
  userId:int("userId").notNull(),
  actorAdminId:int("actorAdminId").notNull(),
  effectiveDate:varchar("effectiveDate",{length:10}).notNull(),
  shareBps:int("shareBps").notNull(),
  createdAt:timestamp("createdAt").defaultNow().notNull(),
},table=>({
  userFk:foreignKey({name:"authorRevenueRateChanges_user_fk",columns:[table.userId],foreignColumns:[users.id]}).onDelete("restrict"),
  actorFk:foreignKey({name:"authorRevenueRateChanges_actor_fk",columns:[table.actorAdminId],foreignColumns:[users.id]}).onDelete("restrict"),
  shareCheck:check("authorRevenueRateChanges_share_check",sql`${table.shareBps} BETWEEN 0 AND 10000`),
  effectiveIdx:index("authorRevenueRateChanges_effective_idx").on(table.userId,table.effectiveDate,table.id),
  revisionIdx:index("authorRevenueRateChanges_revision_idx").on(table.userId,table.id),
  actorIdx:index("authorRevenueRateChanges_actor_idx").on(table.actorAdminId),
}));
// Immutable prospective earnings evidence, independent of current novel ownership.
export const authorEarningsLedger=mysqlTable("authorEarningsLedger",{
  id:int("id").autoincrement().primaryKey(),
  sourceType:mysqlEnum("sourceType",["order_item","wallet_chapter"]).notNull(),
  sourceId:int("sourceId").notNull(),
  orderId:int("orderId"),
  paymentId:int("paymentId"),
  walletTransactionId:int("walletTransactionId"),
  novelId:int("novelId").notNull(),
  episodeId:int("episodeId").notNull(),
  authorUserId:int("authorUserId"),
  attribution:mysqlEnum("attribution",["author","platform","unattributed","review"]).notNull(),
  reviewReason:varchar("reviewReason",{length:80}),
  rateChangeId:int("rateChangeId"),
  shareBps:int("shareBps").notNull(),
  grossSatang:decimal("grossSatang",{precision:14,scale:0}).notNull(),
  couponSatang:decimal("couponSatang",{precision:14,scale:0}).notNull(),
  pointsSatang:decimal("pointsSatang",{precision:14,scale:0}).notNull(),
  netSatang:decimal("netSatang",{precision:14,scale:0}).notNull(),
  authorSatang:decimal("authorSatang",{precision:14,scale:0}).notNull(),
  websiteSatang:decimal("websiteSatang",{precision:14,scale:0}).notNull(),
  periodStart:varchar("periodStart",{length:10}).notNull(),
  recognizedAt:timestamp("recognizedAt").notNull(),
  createdAt:timestamp("createdAt").defaultNow().notNull(),
  methodology:varchar("methodology",{length:24}).notNull(),
},table=>({
  authorFk:foreignKey({name:"authorEarningsLedger_author_fk",columns:[table.authorUserId],foreignColumns:[users.id]}).onDelete("restrict"),
  rateFk:foreignKey({name:"authorEarningsLedger_rate_fk",columns:[table.rateChangeId],foreignColumns:[authorRevenueRateChanges.id]}).onDelete("restrict"),
  moneyCheck:check("authorEarningsLedger_money_check",sql`${table.grossSatang} >= 0 AND ${table.couponSatang} >= 0 AND ${table.pointsSatang} >= 0 AND ${table.netSatang} >= 0 AND ${table.authorSatang} >= 0 AND ${table.shareBps} BETWEEN 0 AND 10000 AND ${table.grossSatang} = ${table.couponSatang} + ${table.pointsSatang} + ${table.netSatang} AND ${table.netSatang} = ${table.authorSatang} + ${table.websiteSatang}`),
  sourceUnique:uniqueIndex("authorEarningsLedger_source_unique").on(table.sourceType,table.sourceId),
  authorPeriodIdx:index("authorEarningsLedger_author_period_idx").on(table.authorUserId,table.periodStart,table.id),
  orderIdx:index("authorEarningsLedger_order_idx").on(table.orderId),
  walletIdx:index("authorEarningsLedger_wallet_idx").on(table.walletTransactionId),
}));

export type User = typeof users.$inferSelect;
export type InsertUser = typeof users.$inferInsert;

/**
 * Links a third-party identity provider's subject (e.g. Google's `sub`
 * claim) to an existing ipenovel `users.id`, without ever changing that
 * user's `id` or `openId`. Added for the Google OpenID Connect
 * direct-login feature flag (VITE_AUTH_PROVIDER=google /
 * AUTH_PROVIDER=google), later extended to also back "transition" mode
 * (both Manus and Google active together, including explicitly connecting
 * a Google identity onto an existing Manus-created account - see
 * server/_core/env.ts's isGoogleAuthActive()) - see
 * server/services/googleIdentityService.ts for the account-linking policy
 * this table backs: an existing authIdentities row is used as-is; if none
 * exists but exactly one users.email matches (case-insensitive, trimmed)
 * the provider's verified email, that account is linked; more than one
 * match fails closed (never auto-links, never picks the first row); no
 * match creates a new user.
 *
 * Unlike every other relationship in this schema (see e.g.
 * couponUsages.orderId, purchases.userId, which are plain unenforced int
 * columns), userId below IS a real, named foreign key constraint
 * (authIdentities_userId_users_id_fk) to users.id, ON DELETE CASCADE -
 * deliberately different from this schema's usual convention because an
 * authIdentities row is meaningless once its user is gone (it exists
 * purely to let that user log in), so letting it silently reference a
 * deleted user (or requiring a separate manual cleanup step every place a
 * user might ever be deleted) is strictly worse than the database
 * enforcing it directly.
 */
export const authIdentities = mysqlTable(
  "authIdentities",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    // "google" today; deliberately a plain varchar (not a mysqlEnum) so a
    // future second provider never requires an ALTER TABLE MODIFY COLUMN
    // on this table - an unconditional MODIFY COLUMN has already caused a
    // real production incident once on this schema (see server/db.ts's
    // ocrConfidence column comment / migration 0022).
    provider: varchar("provider", { length: 32 }).notNull(),
    // The provider's stable, opaque subject identifier (Google's `sub`
    // claim). Never the email (which can change) and never looked up on
    // its own - always queried together with `provider` via the unique
    // index below.
    providerSubject: varchar("providerSubject", { length: 255 }).notNull(),
    // The email address the provider reported - already verified
    // (email_verified === true is required before this row is ever
    // written, see googleIdentityService.ts) - at the moment this identity
    // was linked or created. An audit/record field, never re-validated on
    // every login; the account's current email of record is always
    // users.email, not this column.
    emailAtLink: varchar("emailAtLink", { length: 320 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    userIdIdx: index("authIdentities_userId_idx").on(table.userId),
    // One row per (provider, providerSubject) - the same external account
    // can never be linked to two different ipenovel users. This is the
    // exact lookup resolveGoogleIdentity performs first, before any
    // email-based linking decision.
    providerSubjectUnique: uniqueIndex("authIdentities_provider_providerSubject_unique").on(
      table.provider,
      table.providerSubject
    ),
    // One identity per provider per user - a single ipenovel account can't
    // link two different Google accounts. Also what a concurrent
    // second-tab/double-click login race is caught by (see
    // isDuplicateKeyError usage in googleIdentityService.ts) - the loser
    // of the race re-reads this row instead of erroring or creating a
    // duplicate.
    userProviderUnique: uniqueIndex("authIdentities_userId_provider_unique").on(
      table.userId,
      table.provider
    ),
    // ON DELETE CASCADE: an authIdentities row has no meaning independent
    // of the user it lets sign in as - if that user is ever deleted, the
    // identity row should go with it rather than being left behind as an
    // orphan or blocking the delete. Standard MySQL/MariaDB/TiDB
    // REFERENCES syntax - no engine-specific extension.
    userIdFk: foreignKey({
      name: "authIdentities_userId_users_id_fk",
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete("cascade"),
  })
);

export type AuthIdentity = typeof authIdentities.$inferSelect;
export type InsertAuthIdentity = typeof authIdentities.$inferInsert;

/**
 * Categories for novels (e.g., Romance, Fantasy, Sci-Fi)
 */
export const categories = mysqlTable("categories", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 255 }).notNull().unique(),
  slug: varchar("slug", { length: 255 }).notNull().unique(),
  description: text("description"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type Category = typeof categories.$inferSelect;
export type InsertCategory = typeof categories.$inferInsert;

/**
 * Novels (main content items)
 * 
 * Status is now split into two separate dimensions:
 * - publicationStatus: controls visibility (published = visible, archived = hidden)
 * - storyStatus: indicates story progress (ongoing = still writing, finished = completed)
 */
export const novels = mysqlTable(
  "novels",
  {
    id: int("id").autoincrement().primaryKey(),
    title: varchar("title", { length: 500 }).notNull(),
    slug: varchar("slug", { length: 500 }).notNull().unique(),
    description: text("description"),
    author: varchar("author", { length: 255 }),
    // Stable admin-account ownership for Author analytics. Nullable preserves
    // every legacy novel without guessing/backfilling ownership from display text.
    authorUserId: int("authorUserId"),
    coverImageUrl: text("coverImageUrl"),
    // Publication status controls visibility on public pages
    publicationStatus: mysqlEnum("publicationStatus", ["published", "archived"]).default("published").notNull(),
    // Story status indicates story progress
    storyStatus: mysqlEnum("storyStatus", ["ongoing", "finished"]).default("ongoing").notNull(),
    // Legacy status field for backward compatibility during migration (will be removed after migration)
    status: mysqlEnum("status", ["ongoing", "completed", "hiatus", "pending"]).default("ongoing"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    createdAtIdx: index("novels_createdAt_idx").on(table.createdAt),
    titleIdx: index("novels_title_idx").on(table.title),
    authorUserIdIdx: index("novels_authorUserId_idx").on(table.authorUserId),
    authorUserFk: foreignKey({
      name: "novels_authorUserId_users_id_fk",
      columns: [table.authorUserId],
      foreignColumns: [users.id],
    }).onDelete("set null"),
    publicationStatusIdx: index("novels_publicationStatus_idx").on(table.publicationStatus),
    // Phase 3: every homepage ranking query (getNewNovels, getPopularNovels'
    // candidate pool, getFreeNovels, getFinishedNovels) filters
    // publicationStatus = "published" then orders by createdAt DESC - this
    // composite lets that run as a single ordered index range scan instead
    // of an index lookup followed by a separate filesort. See
    // docs/PERFORMANCE_SEO_AUDIT.md Phase 3 for the query-pattern evidence.
    publicationStatusCreatedAtIdx: index("novels_publicationStatus_createdAt_idx").on(
      table.publicationStatus,
      table.createdAt
    ),
  })
);

export type Novel = typeof novels.$inferSelect;
export type InsertNovel = typeof novels.$inferInsert;

export const novelSearchTerms = mysqlTable("novelSearchTerms", {
  id: int("id").autoincrement().primaryKey(),
  novelId: int("novelId").notNull().references(() => novels.id, { onDelete: "cascade" }),
  kind: mysqlEnum("kind", ["alias", "character", "universe", "theme"]).notNull(),
  term: varchar("term", { length: 100 }).notNull(),
  normalizedHash: varchar("normalizedHash", { length: 64 }).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (table) => ({
  novelKindHash: uniqueIndex("novelSearchTerms_novel_kind_hash_uq")
    .on(table.novelId, table.kind, table.normalizedHash),
}));



/**
 * Junction table: novels to categories (many-to-many)
 */
export const novelCategories = mysqlTable(
  "novelCategories",
  {
    id: int("id").autoincrement().primaryKey(),
    novelId: int("novelId").notNull(),
    categoryId: int("categoryId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    novelIdIdx: index("novelId_idx").on(table.novelId),
    categoryIdIdx: index("categoryId_idx").on(table.categoryId),
    uniqueNovelCategory: uniqueIndex("unique_novel_category").on(table.novelId, table.categoryId),
  })
);

export type NovelCategory = typeof novelCategories.$inferSelect;
export type InsertNovelCategory = typeof novelCategories.$inferInsert;

/**
 * Episodes within novels (free or paid)
 * Supports episode ranges (e.g., "581 - 619") as a single entry
 * Now includes reader content and metadata fields
 */
export const episodes = mysqlTable(
  "episodes",
  {
    id: int("id").autoincrement().primaryKey(),
    novelId: int("novelId").notNull(),
    episodeNumber: varchar("episodeNumber", { length: 100 }).notNull(), // Supports ranges like "581 - 619"
    title: varchar("title", { length: 500 }).notNull(),
    description: text("description"),
    isFree: boolean("isFree").default(false).notNull(),
    price: decimal("price", { precision: 10, scale: 2 }).default("0.00").notNull(), // Price in currency units
    fileUrl: text("fileUrl"), // S3 URL for the episode file (legacy, optional)
    fileSize: int("fileSize"), // File size in bytes
    fileMimeType: varchar("fileMimeType", { length: 100 }), // e.g., "application/pdf"
    // Reader content fields
    // MEDIUMTEXT (up to ~16MB) instead of TEXT (~64KB) - a "package" episode
    // bundles many chapters (e.g. 50-100) worth of plaintext, which regularly
    // exceeds TEXT's capacity. See migrations/008_widen_episode_content_to_mediumtext.sql.
    content: mediumtext("content"), // Episode text content for web reader
    contentFormat: varchar("contentFormat", { length: 50 }).default("plain_text"), // plain_text, markdown, html
    // Explicit sale mode: "chapter" = single episode sold individually via
    // reader.purchaseEpisode (wallet direct debit); "package" = multi-chapter
    // bundle sold via cart/checkout, read on the web only (no file download).
    // Defaults to "chapter" so existing single-episode rows are unaffected;
    // legacy fileUrl-based rows are backfilled to "package" by migration 007
    // (see migrations/007_backfill_episode_sale_mode.sql). Application code
    // should still fall back to resolveSaleMode()'s legacy detection (fileUrl
    // present, or a "N - M" range episodeNumber) for any row where this value
    // is somehow missing.
    saleMode: mysqlEnum("saleMode", ["chapter", "package"]).default("chapter").notNull(),
    isPublished: boolean("isPublished").default(true).notNull(), // Controls reader visibility
    publishedAt: timestamp("publishedAt"), // When episode is published
    // IPE-PLUGIN-002C: set the FIRST time the episode is published and never
    // cleared by an unpublish, so "was this ever published" is durable
    // (publishedAt alone is not: it is nullable and client-suppliable). The
    // plugin draft tools refuse any episode where it is set. Migration 0084
    // backfills it and FAILS CLOSED: a row that already exists keeps NULL
    // only when nothing in the database says a reader was ever offered,
    // ordered, paid for, was granted or read it, and it is not a package or a
    // legacy file. The backfill leaves every other column of every row as it
    // was, updatedAt included.
    firstPublishedAt: timestamp("firstPublishedAt"),
    // IPE-PLUGIN-002C-R2: whether the row's publication state has been
    // TRACKED since it was born - which is what makes a NULL firstPublishedAt
    // a proof of "never published". 'tracked' is written only by the writers
    // that stamp the marker (db.createEpisode and the plugin's draft
    // creates). The default is 'untracked', so every row that existed when
    // migration 0084 ran, and every row no writer vouches for, is refused by
    // the plugin's draft tools: for such a row a NULL marker proves nothing.
    // It is decided at birth; no update changes it.
    draftProvenance: mysqlEnum("draftProvenance", ["tracked", "untracked"]).default("untracked").notNull(),
    wordCount: int("wordCount"), // For metadata/analytics
    sortOrder: int("sortOrder"), // Manual sort order within novel
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    novelIdIdx: index("episodes_novelId_idx").on(table.novelId),
    isFreeIdx: index("episodes_isFree_idx").on(table.isFree),
    isPublishedIdx: index("episodes_isPublished_idx").on(table.isPublished),
    sortOrderIdx: index("episodes_sortOrder_idx").on(table.sortOrder),
    uniqueEpisode: uniqueIndex("unique_novel_episode").on(table.novelId, table.episodeNumber),
    // Phase 3: getLatestEpisodes (Home page "Latest Uploaded Episodes")
    // filters isPublished = true then orders by createdAt DESC across the
    // WHOLE table (it intentionally isn't scoped to one novel) - there was
    // no createdAt-related index on this table at all, meaning every
    // homepage load did a full table scan + filesort on what's likely the
    // largest table in the schema. See docs/PERFORMANCE_SEO_AUDIT.md Phase 3.
    isPublishedCreatedAtIdx: index("episodes_isPublished_createdAt_idx").on(
      table.isPublished,
      table.createdAt
    ),
  })
);

export type Episode = typeof episodes.$inferSelect;
export type InsertEpisode = typeof episodes.$inferInsert;

/**
 * Shopping cart for users
 */
export const carts = mysqlTable(
  "carts",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    userIdIdx: index("carts_userId_idx").on(table.userId),
    uniqueUserCart: uniqueIndex("unique_user_cart").on(table.userId),
  })
);

export type Cart = typeof carts.$inferSelect;
export type InsertCart = typeof carts.$inferInsert;

/**
 * Items in shopping cart
 */
export const cartItems = mysqlTable(
  "cartItems",
  {
    id: int("id").autoincrement().primaryKey(),
    cartId: int("cartId").notNull(),
    episodeId: int("episodeId").notNull(),
    novelId: int("novelId").notNull(),
    price: decimal("price", { precision: 10, scale: 2 }).notNull(), // Snapshot of price at add time
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    cartIdIdx: index("cartItems_cartId_idx").on(table.cartId),
    episodeIdIdx: index("cartItems_episodeId_idx").on(table.episodeId),
    uniqueCartEpisode: uniqueIndex("unique_cart_episode").on(table.cartId, table.episodeId),
  })
);

export type CartItem = typeof cartItems.$inferSelect;
export type InsertCartItem = typeof cartItems.$inferInsert;

/**
 * Orders (billing header)
 * One order can contain multiple orderItems
 */
export const orders = mysqlTable(
  "orders",
  {
    id: int("id").autoincrement().primaryKey(),
    orderNumber: varchar("orderNumber", { length: 50 }).notNull().unique(),
    userId: int("userId"),
    subtotal: decimal("subtotal", { precision: 12, scale: 2 }).default("0.00").notNull(),
    discountAmount: decimal("discountAmount", { precision: 12, scale: 2 }).default("0.00").notNull(),
    pointsDiscountAmount: decimal("pointsDiscountAmount", { precision: 12, scale: 2 }).default("0.00").notNull(),
    totalAmount: decimal("totalAmount", { precision: 12, scale: 2 }).default("0.00").notNull(),
    status: mysqlEnum("status", ["pending", "approved", "rejected", "cancelled"]).default("pending").notNull(),
    paymentStatus: mysqlEnum("paymentStatus", ["unpaid", "submitted", "approved", "rejected"]).default("unpaid").notNull(),
    couponCodeSnapshot: varchar("couponCodeSnapshot", { length: 100 }),
    notes: text("notes"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    userIdIdx: index("orders_userId_idx").on(table.userId),
    orderNumberIdx: uniqueIndex("orders_orderNumber_idx").on(table.orderNumber),
  })
);

export type Order = typeof orders.$inferSelect;
export type InsertOrder = typeof orders.$inferInsert;

/**
 * Items within an order
 * Multiple items per order for multi-episode purchases
 */
export const orderItems = mysqlTable(
  "orderItems",
  {
    id: int("id").autoincrement().primaryKey(),
    orderId: int("orderId").notNull(),
    novelId: int("novelId").notNull(),
    episodeId: int("episodeId").notNull(),
    unitPrice: decimal("unitPrice", { precision: 10, scale: 2 }).notNull(),
    discountAmount: decimal("discountAmount", { precision: 10, scale: 2 }).default("0.00").notNull(),
    finalPrice: decimal("finalPrice", { precision: 10, scale: 2 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    orderIdIdx: index("orderItems_orderId_idx").on(table.orderId),
    episodeIdIdx: index("orderItems_episodeId_idx").on(table.episodeId),
    uniqueOrderEpisode: uniqueIndex("unique_order_episode").on(table.orderId, table.episodeId),
  })
);

export type OrderItem = typeof orderItems.$inferSelect;
export type InsertOrderItem = typeof orderItems.$inferInsert;

/**
 * Payment records (one per order)
 * Stores proof of payment and admin verification result
 */
export const payments = mysqlTable(
  "payments",
  {
    id: int("id").autoincrement().primaryKey(),
    orderId: int("orderId").notNull().unique(),
    slipImageUrl: text("slipImageUrl"),
    slipSubmittedAt: timestamp("slipSubmittedAt"),
    status: mysqlEnum("status", ["pending", "approved", "rejected", "pending_review"]).default("pending").notNull(),
    rejectionReason: text("rejectionReason"),
    reviewedByUserId: int("reviewedByUserId"),
    reviewedAt: timestamp("reviewedAt"),
    // OCR extraction fields for auto-approval
    extractedData: text("extractedData"), // JSON: {shopName, merchantCode, merchantTransactionCode, amount, transactionDate, reference}
    reviewReason: varchar("reviewReason", { length: 255 }), // Reason code for pending_review status
    fingerprint: varchar("fingerprint", { length: 255 }), // Hash for duplicate detection
    autoApprovedAt: timestamp("autoApprovedAt"), // When auto-approval occurred
    linkedOrderId: int("linkedOrderId"), // Order ID this slip was verified against
    linkedPaymentId: int("linkedPaymentId"), // Payment ID this slip was verified against
    // OCR decision and confidence
    ocrConfidence: int("ocrConfidence").notNull().default(0), // OCR confidence score (0-100)
    ocrDecision: mysqlEnum("ocrDecision", ["auto_approved", "needs_review", "rejected", "ocr_disabled", "shadow_auto_approved"]).notNull().default("needs_review"), // OCR decision state
    // Approval metadata
    approvalSource: mysqlEnum("approvalSource", ["manual", "auto", "wallet", "legacy"]).default("legacy"),
    approvedByAdminId: int("approvedByAdminId"), // Admin user ID for manual approvals
    approvedByLabel: varchar("approvedByLabel", { length: 255 }), // Display name/label for approval source
    approvedAt: timestamp("approvedAt"), // When payment was approved
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    orderIdIdx: uniqueIndex("payments_orderId_idx").on(table.orderId),
    reviewerIdx: index("payments_reviewedByUserId_idx").on(table.reviewedByUserId),
    fingerprintIdx: index("payments_fingerprint_idx").on(table.fingerprint),
    statusIdx: index("payments_status_idx").on(table.status),
    approvalSourceIdx: index("payments_approvalSource_idx").on(table.approvalSource),
    approvedByAdminIdIdx: index("payments_approvedByAdminId_idx").on(table.approvedByAdminId),
    ocrConfidenceIdx: index("payments_ocrConfidence_idx").on(table.ocrConfidence),
    ocrDecisionIdx: index("payments_ocrDecision_idx").on(table.ocrDecision),
  })
);

export type Payment = typeof payments.$inferSelect;
export type InsertPayment = typeof payments.$inferInsert;
export type OCRDecision = "auto_approved" | "needs_review" | "rejected" | "ocr_disabled" | "shadow_auto_approved";


/**
 * Purchase entitlements (source of truth for content access)
 * Created after successful payment approval
 * One entry per user-episode purchase
 */
export const purchases = mysqlTable(
  "purchases",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    novelId: int("novelId").notNull(),
    episodeId: int("episodeId").notNull(),
    orderId: int("orderId").notNull(),
    grantedAt: timestamp("grantedAt").defaultNow().notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    userIdIdx: index("purchases_userId_idx").on(table.userId),
    episodeIdIdx: index("purchases_episodeId_idx").on(table.episodeId),
    orderIdIdx: index("purchases_orderId_idx").on(table.orderId),
    uniqueUserEpisode: uniqueIndex("unique_user_episode").on(table.userId, table.episodeId),
    // Phase 3: getPopularNovels' purchaseCounts subquery does
    // `GROUP BY purchases.novelId` with no index on novelId at all -
    // requires a full table scan + temp table today. Note wishlists(novelId)
    // and a userId+episodeId composite were also audited as candidates but
    // both already exist (wishlists_novelId_idx, unique_user_episode above)
    // - not duplicated. See docs/PERFORMANCE_SEO_AUDIT.md Phase 3.
    novelIdIdx: index("purchases_novelId_idx").on(table.novelId),
  })
);

export type Purchase = typeof purchases.$inferSelect;
export type InsertPurchase = typeof purchases.$inferInsert;

/**
 * Episode purchases via wallet (reader system)
 * One entry per user-episode wallet purchase
 * Separated from order-based purchases (which use the purchases table)
 */
export const episodePurchases = mysqlTable(
  "episodePurchases",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    novelId: int("novelId").notNull(),
    episodeId: int("episodeId").notNull(),
    pricePaid: decimal("pricePaid", { precision: 10, scale: 2 }).notNull(),
    walletTransactionId: int("walletTransactionId"), // Reference to wallet debit transaction
    purchasedAt: timestamp("purchasedAt").defaultNow().notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    userIdIdx: index("episodePurchases_userId_idx").on(table.userId),
    novelIdIdx: index("episodePurchases_novelId_idx").on(table.novelId),
    episodeIdIdx: index("episodePurchases_episodeId_idx").on(table.episodeId),
    walletTransactionIdIdx: index("episodePurchases_walletTransactionId_idx").on(table.walletTransactionId),
    uniqueUserEpisode: uniqueIndex("unique_user_episode_purchase").on(table.userId, table.episodeId),
  })
);

export type EpisodePurchase = typeof episodePurchases.$inferSelect;
export type InsertEpisodePurchase = typeof episodePurchases.$inferInsert;

/**
 * Reading progress tracking
 * Stores user progress within each episode for resume functionality
 */
export const readingProgress = mysqlTable(
  "readingProgress",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    novelId: int("novelId").notNull(),
    episodeId: int("episodeId").notNull(),
    progressPercent: int("progressPercent").default(0).notNull(),
    scrollPosition: int("scrollPosition").default(0).notNull(),
    // Which in-package chapter the reader last scrolled past, for packages
    // with an internal table of contents (see packageTocUtils.ts on the
    // client). Null for plain chapter episodes with no internal TOC.
    currentChapterNumber: varchar("currentChapterNumber", { length: 100 }),
    currentChapterTitle: varchar("currentChapterTitle", { length: 500 }),
    // Stable anchor id (e.g. "toc-3") the reader can scroll straight back to,
    // more precise than progressPercent/scrollPosition alone since content
    // reflow (font size change) shifts absolute scroll offsets.
    anchorKey: varchar("anchorKey", { length: 100 }),
    lastReadAt: timestamp("lastReadAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    userIdIdx: index("readingProgress_userId_idx").on(table.userId),
    novelIdIdx: index("readingProgress_novelId_idx").on(table.novelId),
    episodeIdIdx: index("readingProgress_episodeId_idx").on(table.episodeId),
    uniqueUserEpisodeProgress: uniqueIndex("unique_user_episode_progress").on(table.userId, table.episodeId),
  })
);

export type ReadingProgress = typeof readingProgress.$inferSelect;
export type InsertReadingProgress = typeof readingProgress.$inferInsert;

/**
 * Coupons for discounts
 */
export const coupons = mysqlTable(
  "coupons",
  {
    id: int("id").autoincrement().primaryKey(),
    code: varchar("code", { length: 50 }).notNull().unique(),
    discountType: mysqlEnum("discountType", ["flat", "percentage"]).notNull(),
    discountValue: decimal("discountValue", { precision: 10, scale: 2 }).notNull(),
    // Nullable - NULL preserves the exact pre-existing behavior (no cap) for
    // every coupon created before this column existed. Only applied when set,
    // and only meaningful for discountType="percentage" (see
    // orderService.validateAndApplyCoupon). Added for the daily check-in
    // reward ("5% off, capped at ฿10"), which the previous schema could not
    // express - see docs/DAILY_CHECKIN_COUPON.md PART C.
    maxDiscountAmount: decimal("maxDiscountAmount", { precision: 10, scale: 2 }),
    minPurchaseAmount: decimal("minPurchaseAmount", { precision: 10, scale: 2 }).default("0.00"),
    maxUsageCount: int("maxUsageCount"),
    usageCount: int("usageCount").default(0).notNull(),
    isActive: boolean("isActive").default(true).notNull(),
    expiresAt: timestamp("expiresAt"),
    startsAt: timestamp("startsAt"),
    campaignMonth: char("campaignMonth", { length: 7 }),
    campaignPlanHash: char("campaignPlanHash", { length: 64 }),
    campaignReceipt: text("campaignReceipt"),
    campaignCreatedByAdminId: int("campaignCreatedByAdminId"),
    // Coupon ownership scope - added by migration 0032 (fix/coupon-owner-enforcement).
    // "global": usable by any user, subject only to the normal
    // isActive/expiresAt/usageCount/minPurchaseAmount checks - this is the
    // default, preserving every pre-existing coupon's exact behavior with
    // zero backfill (see docs on migration 0032).
    // "user": usable only by ownerUserId. Application layer (server/db.ts
    // createCoupon/updateCoupon) enforces scope="user" <=> ownerUserId set -
    // deliberately not a DB CHECK constraint, to stay consistent with how
    // every other cross-field invariant in this schema (money normalization,
    // episode sale mode, etc.) is enforced in code, not SQL.
    //
    // This is independent of (and does not replace) the legacy
    // sportsMatchRewards/dailyCheckins reward-coupon ownership fallback in
    // server/db.ts's getRewardCouponOwnership() - a coupon can be protected
    // by EITHER mechanism, and both are checked. Existing reward coupons
    // keep scope="global"/ownerUserId=NULL (the column default) since they
    // were never backfilled; they remain fully protected because
    // getRewardCouponOwnership()'s join-based check runs unconditionally,
    // regardless of what `scope` says.
    scope: mysqlEnum("scope", ["global", "user"]).default("global").notNull(),
    // Nullable - only ever set when scope="user". NOT a trusted client input:
    // always resolved server-side (admin.coupons.create/update looks the
    // target user up via db.getUserById before writing this column).
    ownerUserId: int("ownerUserId"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    codeIdx: uniqueIndex("coupons_code_idx").on(table.code),
    ownerUserIdIdx: index("coupons_ownerUserId_idx").on(table.ownerUserId),
    campaignMonthOwnerUnique: uniqueIndex("coupons_campaign_month_owner_uq").on(table.campaignMonth, table.ownerUserId),
    campaignPlanIdx: index("coupons_campaign_plan_idx").on(table.campaignPlanHash),
  })
);

export type Coupon = typeof coupons.$inferSelect;
export type InsertCoupon = typeof coupons.$inferInsert;

/**
 * Coupon usage tracking
 */
export const couponUsages = mysqlTable(
  "couponUsages",
  {
    id: int("id").autoincrement().primaryKey(),
    couponId: int("couponId").notNull(),
    userId: int("userId"),
    orderId: int("orderId").notNull(),
    usedAt: timestamp("usedAt").defaultNow().notNull(),
  },
  (table) => ({
    couponIdIdx: index("couponUsages_couponId_idx").on(table.couponId),
    userIdIdx: index("couponUsages_userId_idx").on(table.userId),
    orderIdIdx: index("couponUsages_orderId_idx").on(table.orderId),
    couponOrderUnique: unique("couponUsages_couponId_orderId_unique").on(table.couponId, table.orderId),
  })
);

export type CouponUsage = typeof couponUsages.$inferSelect;
export type InsertCouponUsage = typeof couponUsages.$inferInsert;

/**
 * Points system transactions
 * Conversion: 100 currency units = 1 point
 * Redemption: 1 point = 1 currency unit
 */
export const pointsTransactions = mysqlTable(
  "pointsTransactions",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    type: mysqlEnum("type", ["earn", "redeem", "adjust", "refund"]).notNull(),
    amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
    balanceAfter: decimal("balanceAfter", { precision: 10, scale: 2 }).notNull(),
    referenceType: varchar("referenceType", { length: 50 }), // e.g., "order", "refund"
    referenceId: int("referenceId"), // e.g., orderId
    note: text("note"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    userIdIdx: index("pointsTransactions_userId_idx").on(table.userId),
    referenceIdx: index("pointsTransactions_referenceType_referenceId_idx").on(
      table.referenceType,
      table.referenceId
    ),
  })
);

export type PointsTransaction = typeof pointsTransactions.$inferSelect;
export type InsertPointsTransaction = typeof pointsTransactions.$inferInsert;

/**
 * Wishlists for users
 */
export const wishlists = mysqlTable(
  "wishlists",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    novelId: int("novelId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    userIdIdx: index("wishlists_userId_idx").on(table.userId),
    novelIdIdx: index("wishlists_novelId_idx").on(table.novelId),
    uniqueUserNovel: uniqueIndex("unique_user_novel").on(table.userId, table.novelId),
  })
);

export type Wishlist = typeof wishlists.$inferSelect;
export type InsertWishlist = typeof wishlists.$inferInsert;

/**
 * Banners for homepage/promotions
 */
export const banners = mysqlTable("banners", {
  id: int("id").autoincrement().primaryKey(),
  title: varchar("title", { length: 255 }).notNull(),
  description: text("description"),
  imageUrl: text("imageUrl").notNull(),
  linkUrl: text("linkUrl"),
  displayOrder: int("displayOrder").default(0).notNull(),
  isActive: boolean("isActive").default(true).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type Banner = typeof banners.$inferSelect;
export type InsertBanner = typeof banners.$inferInsert;

/**
 * Site settings/configuration
 */
// One bank transaction may fund one order payment or wallet top-up.
export const paymentProviderClaims = mysqlTable("paymentProviderClaims", {
 claimKey: varchar("claimKey", { length: 64 }).primaryKey(),
 subjectType: varchar("subjectType", { length: 16 }).notNull(),
 subjectId: int("subjectId").notNull(),
 createdAt: timestamp("createdAt").defaultNow().notNull(),
});

export const settings = mysqlTable("settings", {
  id: int("id").autoincrement().primaryKey(),
  key: varchar("key", { length: 255 }).notNull().unique(),
  value: text("value"),
  description: text("description"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type Setting = typeof settings.$inferSelect;
export type InsertSetting = typeof settings.$inferInsert;

/**
 * Order history/audit log
 */
export const orderHistory = mysqlTable(
  "orderHistory",
  {
    id: int("id").autoincrement().primaryKey(),
    orderId: int("orderId").notNull(),
    action: varchar("action", { length: 100 }).notNull(),
    fromStatus: varchar("fromStatus", { length: 50 }),
    toStatus: varchar("toStatus", { length: 50 }),
    actorUserId: int("actorUserId"),
    note: text("note"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    orderIdIdx: index("orderHistory_orderId_idx").on(table.orderId),
    actorIdx: index("orderHistory_actorUserId_idx").on(table.actorUserId),
  })
);

export type OrderHistory = typeof orderHistory.$inferSelect;
export type InsertOrderHistory = typeof orderHistory.$inferInsert;


export const walletAccounts = mysqlTable("walletAccounts", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").notNull().unique(),
  balance: decimal("balance", { precision: 12, scale: 2 }).notNull().default("0.00"),
  totalTopupApproved: decimal("totalTopupApproved", { precision: 12, scale: 2 }).default("0.00"),
  totalSpent: decimal("totalSpent", { precision: 12, scale: 2 }).default("0.00"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (table) => ({ userIdIdx: index("walletAccounts_userId_idx").on(table.userId) }));

export type WalletAccount = typeof walletAccounts.$inferSelect;
export type InsertWalletAccount = typeof walletAccounts.$inferInsert;

export const walletTransactions = mysqlTable("walletTransactions", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").notNull(),
  type: mysqlEnum("type", ["topup_pending", "topup_approved", "topup_rejected", "debit", "refund", "adjust"]).notNull(),
  amount: decimal("amount", { precision: 12, scale: 2 }).notNull(),
  balanceBefore: decimal("balanceBefore", { precision: 12, scale: 2 }).notNull(),
  balanceAfter: decimal("balanceAfter", { precision: 12, scale: 2 }).notNull(),
  referenceType: varchar("referenceType", { length: 50 }),
  referenceId: int("referenceId"),
  note: text("note"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (table) => ({
  userIdIdx: index("walletTransactions_userId_idx").on(table.userId),
  createdAtIdx: index("walletTransactions_createdAt_idx").on(table.createdAt),
}));

export const authorEarningsReversals=mysqlTable("authorEarningsReversals",{
  ledgerId:int("ledgerId").primaryKey(),
  refundTransactionId:int("refundTransactionId").notNull(),
  actorAdminId:int("actorAdminId").notNull(),
  periodStart:varchar("periodStart",{length:10}).notNull(),
  recognizedAt:timestamp("recognizedAt").notNull(),
  refundSatang:decimal("refundSatang",{precision:14,scale:0}).notNull(),
  authorSatang:decimal("authorSatang",{precision:14,scale:0}).notNull(),
  websiteSatang:decimal("websiteSatang",{precision:14,scale:0}).notNull(),
  createdAt:timestamp("createdAt").defaultNow().notNull(),
},table=>({
  ledgerFk:foreignKey({name:"authorEarningsReversals_ledger_fk",columns:[table.ledgerId],foreignColumns:[authorEarningsLedger.id]}).onDelete("restrict"),
  refundFk:foreignKey({name:"authorEarningsReversals_refund_fk",columns:[table.refundTransactionId],foreignColumns:[walletTransactions.id]}).onDelete("restrict"),
  actorFk:foreignKey({name:"authorEarningsReversals_actor_fk",columns:[table.actorAdminId],foreignColumns:[users.id]}).onDelete("restrict"),
  refundIdx:index("authorEarningsReversals_refund_idx").on(table.refundTransactionId),
  periodIdx:index("authorEarningsReversals_period_idx").on(table.periodStart,table.ledgerId),
  integrity:check("authorEarningsReversals_check",sql`${table.refundSatang} > 0 AND ${table.authorSatang} >= 0 AND ${table.websiteSatang} >= 0 AND ${table.refundSatang} = ${table.authorSatang} + ${table.websiteSatang}`),
}));
export const authorSettlements=mysqlTable("authorSettlements",{
  id:int("id").autoincrement().primaryKey(),
  authorUserId:int("authorUserId").notNull(),
  actorAdminId:int("actorAdminId").notNull(),
  periodStart:varchar("periodStart",{length:10}).notNull(),
  periodEnd:varchar("periodEnd",{length:10}).notNull(),
  coverage:varchar("coverage",{length:24}).notNull(),
  digest:char("digest",{length:64}).notNull(),
  firstCapturedAt:timestamp("firstCapturedAt").notNull(),
  saleCount:int("saleCount").notNull(),
  reversalCount:int("reversalCount").notNull(),
  lateCount:int("lateCount").notNull(),
  unresolvedAttributionCount:int("unresolvedAttributionCount").notNull(),
  grossSatang:decimal("grossSatang",{precision:22,scale:0}).notNull(),
  couponSatang:decimal("couponSatang",{precision:22,scale:0}).notNull(),
  pointsSatang:decimal("pointsSatang",{precision:22,scale:0}).notNull(),
  netSatang:decimal("netSatang",{precision:22,scale:0}).notNull(),
  authorSatang:decimal("authorSatang",{precision:22,scale:0}).notNull(),
  websiteSatang:decimal("websiteSatang",{precision:22,scale:0}).notNull(),
  refundSatang:decimal("refundSatang",{precision:22,scale:0}).notNull(),
  reversedAuthorSatang:decimal("reversedAuthorSatang",{precision:22,scale:0}).notNull(),
  reversedWebsiteSatang:decimal("reversedWebsiteSatang",{precision:22,scale:0}).notNull(),
  settledAuthorSatang:decimal("settledAuthorSatang",{precision:22,scale:0}).notNull(),
  closedAt:timestamp("closedAt").defaultNow().notNull(),
},table=>({
  authorFk:foreignKey({name:"authorSettlements_author_fk",columns:[table.authorUserId],foreignColumns:[users.id]}).onDelete("restrict"),
  actorFk:foreignKey({name:"authorSettlements_actor_fk",columns:[table.actorAdminId],foreignColumns:[users.id]}).onDelete("restrict"),
  authorPeriod:uniqueIndex("authorSettlements_author_period_unique").on(table.authorUserId,table.periodStart),
  integrity:check("authorSettlements_check",sql`${table.saleCount} >= 0 AND ${table.reversalCount} >= 0 AND ${table.lateCount} >= 0 AND ${table.unresolvedAttributionCount} >= 0 AND ${table.grossSatang} >= 0 AND ${table.couponSatang} >= 0 AND ${table.pointsSatang} >= 0 AND ${table.netSatang} >= 0 AND ${table.authorSatang} >= 0 AND ${table.refundSatang} >= 0 AND ${table.reversedAuthorSatang} >= 0 AND ${table.reversedWebsiteSatang} >= 0 AND ${table.grossSatang} = ${table.couponSatang} + ${table.pointsSatang} + ${table.netSatang} AND ${table.netSatang} = ${table.authorSatang} + ${table.websiteSatang} AND ${table.refundSatang} = ${table.reversedAuthorSatang} + ${table.reversedWebsiteSatang} AND ${table.settledAuthorSatang} = ${table.authorSatang} - ${table.reversedAuthorSatang}`),
}));
export const authorSettlementEntries=mysqlTable("authorSettlementEntries",{
  id:int("id").autoincrement().primaryKey(),
  settlementId:int("settlementId").notNull(),
  ledgerId:int("ledgerId"),
  reversalLedgerId:int("reversalLedgerId"),
},table=>({
  settlementFk:foreignKey({name:"authorSettlementEntries_settlement_fk",columns:[table.settlementId],foreignColumns:[authorSettlements.id]}).onDelete("restrict"),
  ledgerFk:foreignKey({name:"authorSettlementEntries_ledger_fk",columns:[table.ledgerId],foreignColumns:[authorEarningsLedger.id]}).onDelete("restrict"),
  reversalFk:foreignKey({name:"authorSettlementEntries_reversal_fk",columns:[table.reversalLedgerId],foreignColumns:[authorEarningsReversals.ledgerId]}).onDelete("restrict"),
  ledgerUnique:uniqueIndex("authorSettlementEntries_ledger_unique").on(table.ledgerId),
  reversalUnique:uniqueIndex("authorSettlementEntries_reversal_unique").on(table.reversalLedgerId),
  settlementIdx:index("authorSettlementEntries_settlement_idx").on(table.settlementId),
  integrity:check("authorSettlementEntries_check",sql`(${table.ledgerId} IS NULL) <> (${table.reversalLedgerId} IS NULL)`),
}));

export type WalletTransaction = typeof walletTransactions.$inferSelect;
export type InsertWalletTransaction = typeof walletTransactions.$inferInsert;

export const walletTopups = mysqlTable("walletTopups", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").notNull(),
  requestedAmount: decimal("requestedAmount", { precision: 12, scale: 2 }).notNull(),
  bonusAmount: decimal("bonusAmount", { precision: 12, scale: 2 }).default("0").notNull(),
  creditedAmount: decimal("creditedAmount", { precision: 12, scale: 2 }),
  slipImageUrl: text("slipImageUrl"),
  slipSubmittedAt: timestamp("slipSubmittedAt"),
  status: mysqlEnum("status", ["pending", "pending_review", "approved", "rejected", "cancelled"]).default("pending").notNull(),
  rejectionReason: text("rejectionReason"),
  reviewedByUserId: int("reviewedByUserId"),
  reviewedAt: timestamp("reviewedAt"),
  approvedAt: timestamp("approvedAt"),
  approvedByAdminId: int("approvedByAdminId"),
  rejectedAt: timestamp("rejectedAt"),
  // OCR extracted data and confidence scores
  extractedData: text("extractedData"), // JSON: { amount, reference, transactionDate, bank, merchant, shopName }
  ocrConfidence: decimal("ocrConfidence", { precision: 5, scale: 2 }),
  visionConfidence: decimal("visionConfidence", { precision: 5, scale: 2 }),
  structuredConfidence: decimal("structuredConfidence", { precision: 5, scale: 2 }),
  finalConfidence: decimal("finalConfidence", { precision: 5, scale: 2 }),
  // Duplicate detection
  duplicateStatus: text("duplicateStatus"), // JSON: { isDuplicate, type, reference, fingerprint }
  // OCR decision and review reason
  ocrDecision: mysqlEnum("ocrDecision", ["approved", "needs_review", "rejected"]),
  reviewReason: text("reviewReason"), // e.g., AMOUNT_MISMATCH, LOW_CONFIDENCE, DUPLICATE_REFERENCE, OCR_PROCESSING_ERROR, PDF_MANUAL_REVIEW
  // Approval source tracking
  approvalSource: mysqlEnum("approvalSource", ["manual", "ocr_auto", "provider_auto"]).default("manual"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (table) => ({
  userIdIdx: index("walletTopups_userId_idx").on(table.userId),
  statusIdx: index("walletTopups_status_idx").on(table.status),
  createdAtIdx: index("walletTopups_createdAt_idx").on(table.createdAt),
}));

export type WalletTopup = typeof walletTopups.$inferSelect;
export type InsertWalletTopup = typeof walletTopups.$inferInsert;

/**
 * Top-up Logs (Admin Audit Trail)
 * Tracks all wallet balance changes with full audit context
 */
export const topupLogs = mysqlTable(
  "topupLogs",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    amount: decimal("amount", { precision: 12, scale: 2 }).notNull(),
    bonus: decimal("bonus", { precision: 12, scale: 2 }).notNull().default("0.00"),
    total: decimal("total", { precision: 12, scale: 2 }).notNull(),
    method: mysqlEnum("method", ["slip", "admin_adjust", "promo"]).notNull(),
    reference: varchar("reference", { length: 255 }),
    note: text("note"),
    createdBy: int("createdBy"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    userIdIdx: index("topupLogs_userId_idx").on(table.userId),
    methodIdx: index("topupLogs_method_idx").on(table.method),
    createdAtIdx: index("topupLogs_createdAt_idx").on(table.createdAt),
  })
);

export type TopupLog = typeof topupLogs.$inferSelect;
export type InsertTopupLog = typeof topupLogs.$inferInsert;

/**
 * Sports competition catalog. A competition is an organizational layer for
 * Sports Vote fixtures (league/cup); it intentionally does not implement
 * standings, bracket progression, or result engines.
 */
export const sportsCompetitions = mysqlTable(
  "sportsCompetitions",
  {
    id: int("id").autoincrement().primaryKey(),
    code: varchar("code", { length: 80 }).notNull(),
    name: varchar("name", { length: 255 }).notNull(),
    competitionType: mysqlEnum("competitionType", ["league", "cup"]).default("league").notNull(),
    logoImageUrl: text("logoImageUrl"),
    isActive: boolean("isActive").default(true).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    codeUnique: uniqueIndex("sportsCompetitions_code_unique").on(table.code),
    nameIdx: index("sportsCompetitions_name_idx").on(table.name),
    activeIdx: index("sportsCompetitions_isActive_idx").on(table.isActive),
  })
);

export type SportsCompetition = typeof sportsCompetitions.$inferSelect;
export type InsertSportsCompetition = typeof sportsCompetitions.$inferInsert;

/** Canonical reusable sports team identity and logo asset. */
export const sportsTeams = mysqlTable(
  "sportsTeams",
  {
    id: int("id").autoincrement().primaryKey(),
    code: varchar("code", { length: 80 }).notNull(),
    name: varchar("name", { length: 255 }).notNull(),
    logoImageUrl: text("logoImageUrl"),
    isActive: boolean("isActive").default(true).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    codeUnique: uniqueIndex("sportsTeams_code_unique").on(table.code),
    nameIdx: index("sportsTeams_name_idx").on(table.name),
    activeIdx: index("sportsTeams_isActive_idx").on(table.isActive),
  })
);

export type SportsTeam = typeof sportsTeams.$inferSelect;
export type InsertSportsTeam = typeof sportsTeams.$inferInsert;

/** Many-to-many membership: one canonical team can join many competitions. */
export const sportsCompetitionTeams = mysqlTable(
  "sportsCompetitionTeams",
  {
    id: int("id").autoincrement().primaryKey(),
    competitionId: int("competitionId").notNull(),
    teamId: int("teamId").notNull(),
    displayOrder: int("displayOrder").default(0).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    membershipUnique: uniqueIndex("sportsCompetitionTeams_competition_team_unique").on(
      table.competitionId,
      table.teamId
    ),
    competitionIdx: index("sportsCompetitionTeams_competitionId_idx").on(table.competitionId),
    teamIdx: index("sportsCompetitionTeams_teamId_idx").on(table.teamId),
  })
);

export type SportsCompetitionTeam = typeof sportsCompetitionTeams.$inferSelect;
export type InsertSportsCompetitionTeam = typeof sportsCompetitionTeams.$inferInsert;

/**
 * Sports Matches (Football prediction voting)
 * New matches reference a competition and canonical team records, while the
 * legacy name/image columns remain populated snapshots for backward-compatible
 * reads and historical records created before the catalog existed.
 */
export const sportsMatches = mysqlTable(
  "sportsMatches",
  {
    id: int("id").autoincrement().primaryKey(),
    title: varchar("title", { length: 255 }).notNull(),
    leagueName: varchar("leagueName", { length: 255 }),
    competitionId: int("competitionId"),
    homeTeamId: int("homeTeamId"),
    awayTeamId: int("awayTeamId"),

    homeTeamName: varchar("homeTeamName", { length: 255 }).notNull(),
    awayTeamName: varchar("awayTeamName", { length: 255 }).notNull(),
    homeTeamImageUrl: text("homeTeamImageUrl"),
    awayTeamImageUrl: text("awayTeamImageUrl"),
    coverImageUrl: text("coverImageUrl"),

    matchStartAt: timestamp("matchStartAt"),
    voteDeadlineAt: timestamp("voteDeadlineAt").notNull(),

    voteCostPoints: decimal("voteCostPoints", { precision: 10, scale: 2 }).default("0.00").notNull(),

    rewardKind: mysqlEnum("rewardKind", ["coupon", "points"]).default("coupon").notNull(),
    rewardPointsAmount: decimal("rewardPointsAmount", { precision: 10, scale: 2 }),
    rewardDiscountType: mysqlEnum("rewardDiscountType", ["flat", "percentage"]),
    rewardDiscountValue: decimal("rewardDiscountValue", { precision: 10, scale: 2 }),
    rewardMinPurchaseAmount: decimal("rewardMinPurchaseAmount", { precision: 10, scale: 2 }).default("0.00"),
    rewardCouponExpiresAt: timestamp("rewardCouponExpiresAt"),

    status: mysqlEnum("status", ["draft", "open", "closed", "settled", "cancelled"]).default("draft").notNull(),
    result: mysqlEnum("result", ["home_win", "draw", "away_win"]),

    isActive: boolean("isActive").default(true).notNull(),
    displayOrder: int("displayOrder").default(0).notNull(),

    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    statusIdx: index("sportsMatches_status_idx").on(table.status),
    activeIdx: index("sportsMatches_isActive_idx").on(table.isActive),
    deadlineIdx: index("sportsMatches_voteDeadlineAt_idx").on(table.voteDeadlineAt),
    displayOrderIdx: index("sportsMatches_displayOrder_idx").on(table.displayOrder),
    competitionIdx: index("sportsMatches_competitionId_idx").on(table.competitionId),
    homeTeamIdx: index("sportsMatches_homeTeamId_idx").on(table.homeTeamId),
    awayTeamIdx: index("sportsMatches_awayTeamId_idx").on(table.awayTeamId),
  })
);

export type SportsMatch = typeof sportsMatches.$inferSelect;
export type InsertSportsMatch = typeof sportsMatches.$inferInsert;

/**
 * Sports Match Votes (User predictions)
 * Tracks each user's vote on a match.
 * One vote per user per match (enforced by unique index).
 * Stores prediction, points spent, vote status, and reward coupon if won.
 */
export const sportsMatchVotes = mysqlTable(
  "sportsMatchVotes",
  {
    id: int("id").autoincrement().primaryKey(),
    matchId: int("matchId").notNull(),
    userId: int("userId").notNull(),

    prediction: mysqlEnum("prediction", ["home_win", "draw", "away_win"]).notNull(),
    pointsSpent: decimal("pointsSpent", { precision: 10, scale: 2 }).default("0.00").notNull(),

    status: mysqlEnum("status", ["pending", "won", "lost", "refunded"]).default("pending").notNull(),
    rewardCouponId: int("rewardCouponId"),
    rewardCouponCode: varchar("rewardCouponCode", { length: 50 }),

    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    matchIdIdx: index("sportsMatchVotes_matchId_idx").on(table.matchId),
    userIdIdx: index("sportsMatchVotes_userId_idx").on(table.userId),
    statusIdx: index("sportsMatchVotes_status_idx").on(table.status),
    uniqueUserMatchVote: uniqueIndex("unique_sports_match_user_vote").on(table.matchId, table.userId),
  })
);

export type SportsMatchVote = typeof sportsMatchVotes.$inferSelect;
export type InsertSportsMatchVote = typeof sportsMatchVotes.$inferInsert;

/**
 * Sports Match Rewards (Reward coupon tracking)
 * Links winning votes to their issued reward coupons.
 * Tracks ownership, status (issued/used/expired/void), and timestamps.
 * Ensures only the vote owner can use the reward coupon.
 */
export const sportsMatchRewards = mysqlTable(
  "sportsMatchRewards",
  {
    id: int("id").autoincrement().primaryKey(),
    matchId: int("matchId").notNull(),
    voteId: int("voteId").notNull(),
    userId: int("userId").notNull(),
    rewardKind: mysqlEnum("rewardKind", ["coupon", "points"]).default("coupon").notNull(),
    couponId: int("couponId"),
    pointsAmount: decimal("pointsAmount", { precision: 10, scale: 2 }),
    pointsTransactionId: int("pointsTransactionId"),

    status: mysqlEnum("status", ["issued", "used", "expired", "void"]).default("issued").notNull(),
    issuedAt: timestamp("issuedAt").defaultNow().notNull(),
    usedAt: timestamp("usedAt"),
    expiredAt: timestamp("expiredAt"),

    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    matchIdIdx: index("sportsMatchRewards_matchId_idx").on(table.matchId),
    userIdIdx: index("sportsMatchRewards_userId_idx").on(table.userId),
    statusIdx: index("sportsMatchRewards_status_idx").on(table.status),
    uniqueVoteId: uniqueIndex("unique_sports_match_rewards_vote").on(table.voteId),
    uniqueCouponId: uniqueIndex("unique_sports_match_rewards_coupon").on(table.couponId),
    uniquePointsTransactionId: uniqueIndex("unique_sports_match_rewards_points_tx").on(table.pointsTransactionId),
  })
);

export type SportsMatchReward = typeof sportsMatchRewards.$inferSelect;
export type InsertSportsMatchReward = typeof sportsMatchRewards.$inferInsert;

// Append only. Evidence must survive cancellation, retention jobs and app rollback.
export const sportsAutomationControl = mysqlTable("sportsAutomationControl", {
  id: int("id").primaryKey(),
  digest: char("digest", { length: 64 }).notNull(),
  stopped: int("stopped").notNull().default(1),
});

export const sportsFixtureBindings = mysqlTable(
  "sportsFixtureBindings",
  {
    matchId: int("matchId").notNull().primaryKey(),
    externalId: int("externalId").notNull(),
    league: varchar("league", { length: 8 }).notNull(),
    season: int("season").notNull(),
  },
  table => ({
    externalIdUnique: uniqueIndex("sportsFixtureBindings_externalId_uq").on(table.externalId),
  })
);

export const sportsSettlementEvidence = mysqlTable(
  "sportsSettlementEvidence",
  {
    matchId: int("matchId").primaryKey(),
    externalId: int("externalId").notNull(),
    body: text("body").notNull(),
    checksum: char("checksum", { length: 64 }).notNull(),
  },
  table => ({
    externalIdUnique: uniqueIndex("sportsSettlementEvidence_externalId_uq").on(table.externalId),
  })
);

export type SportsSettlementEvidence = typeof sportsSettlementEvidence.$inferSelect;

/**
 * Daily Check-in Rewards
 * One row per successful check-in. Mirrors the sportsMatchRewards pattern
 * (a coupon row + an ownership/status-tracking row created together in one
 * transaction) - see docs/DAILY_CHECKIN_COUPON.md.
 *
 * checkinDate is a "YYYY-MM-DD" string (Asia/Bangkok business date, computed
 * server-side only by server/_core/timezone.ts's getBangkokBusinessDate) -
 * deliberately not a DATE/timestamp column, so there is no driver-level
 * timezone reinterpretation possible on read-back.
 *
 * The UNIQUE(userId, checkinDate, campaignKey) constraint is the actual,
 * DB-enforced "one check-in per user per day" guarantee - not a
 * frontend-only disabled button.
 */
export const dailyCheckins = mysqlTable(
  "dailyCheckins",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    checkinDate: varchar("checkinDate", { length: 10 }).notNull(),
    campaignKey: varchar("campaignKey", { length: 50 }).default("default").notNull(),
    // Nullable since migration 0031: a point-reward check-in mints no coupon
    // at all, so there is nothing to reference. Legacy coupon check-ins keep
    // their couponId unchanged, and the unique index below still holds -
    // MySQL/TiDB allow many NULLs in a UNIQUE index, which is exactly what
    // lets an unlimited number of point-only check-ins coexist.
    couponId: int("couponId"),
    status: mysqlEnum("status", ["issued", "used", "void"]).default("issued").notNull(),
    issuedAt: timestamp("issuedAt").defaultNow().notNull(),
    usedAt: timestamp("usedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    userIdIdx: index("dailyCheckins_userId_idx").on(table.userId),
    uniqueUserDateCampaign: uniqueIndex("unique_daily_checkin_user_date_campaign").on(
      table.userId,
      table.checkinDate,
      table.campaignKey
    ),
    uniqueCouponId: uniqueIndex("unique_daily_checkins_coupon").on(table.couponId),
  })
);

export type DailyCheckin = typeof dailyCheckins.$inferSelect;
export type InsertDailyCheckin = typeof dailyCheckins.$inferInsert;

/**
 * Stage 1A of the configurable daily check-in reward system - see
 * docs/DAILY_CHECKIN_DYNAMIC_REWARDS_DESIGN.md. Admin-editable campaign
 * definitions, replacing the single hardcoded JSON-blob config
 * (server/_core/dailyCheckinConfig.ts) with relational, per-campaign rows.
 * Purely additive at this stage: dailyCheckins is not yet linked to this
 * table, and claimDailyCheckin/getDailyCheckinStatus are not rewritten
 * until a later stage (see the design doc's PART L migration plan).
 *
 * `status` replaces an earlier isActive-boolean design: draft is fully
 * editable and can activate exactly once; active can only end early;
 * ended is terminal with no reactivation.
 */
export const dailyCheckinCampaigns = mysqlTable(
  "dailyCheckinCampaigns",
  {
    id: int("id").autoincrement().primaryKey(),
    campaignKey: varchar("campaignKey", { length: 50 }).notNull(),
    name: varchar("name", { length: 150 }).notNull(),
    description: text("description"),
    timezone: varchar("timezone", { length: 50 }).default("Asia/Bangkok").notNull(),
    startDate: varchar("startDate", { length: 10 }).notNull(),
    endDate: varchar("endDate", { length: 10 }).notNull(),
    status: mysqlEnum("status", ["draft", "active", "ended"]).default("draft").notNull(),
    createdBy: int("createdBy"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    campaignKeyIdx: uniqueIndex("dailyCheckinCampaigns_campaignKey_unique").on(table.campaignKey),
    statusDateIdx: index("dailyCheckinCampaigns_status_date_idx").on(
      table.status,
      table.startDate,
      table.endDate
    ),
  })
);

export type DailyCheckinCampaign = typeof dailyCheckinCampaigns.$inferSelect;
export type InsertDailyCheckinCampaign = typeof dailyCheckinCampaigns.$inferInsert;

/**
 * Coupon-minting parameters for coupon-kind reward rules
 * (dailyCheckinRewardRules.couponTemplateId). A template is the parameters
 * used to mint a fresh `coupons` row at grant time - never a real,
 * pre-existing coupon. Mirrors today's single global
 * DailyCheckinCampaignConfig shape, moved into a relational, per-campaign
 * row.
 */
export const dailyCheckinCouponTemplates = mysqlTable(
  "dailyCheckinCouponTemplates",
  {
    id: int("id").autoincrement().primaryKey(),
    campaignId: int("campaignId").notNull(),
    discountType: mysqlEnum("discountType", ["flat", "percentage"]).notNull(),
    discountValue: decimal("discountValue", { precision: 10, scale: 2 }).notNull(),
    maxDiscountAmount: decimal("maxDiscountAmount", { precision: 10, scale: 2 }),
    minPurchaseAmount: decimal("minPurchaseAmount", { precision: 10, scale: 2 }).default("0.00").notNull(),
    validityDays: int("validityDays").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    campaignIdIdx: index("dailyCheckinCouponTemplates_campaignId_idx").on(table.campaignId),
  })
);

export type DailyCheckinCouponTemplate = typeof dailyCheckinCouponTemplates.$inferSelect;
export type InsertDailyCheckinCouponTemplate = typeof dailyCheckinCouponTemplates.$inferInsert;

/**
 * Configurable reward rules per campaign - daily or milestone, points or
 * coupon. `dedupeKey` is SERVER-GENERATED ONLY (application code must
 * never trust a client-provided value) - see
 * docs/DAILY_CHECKIN_DYNAMIC_REWARDS_DESIGN.md PART A/C for the exact
 * deterministic formats (`daily:points`, `daily:coupon`,
 * `milestone:<day>:once:<kind>`, `milestone:<day>:repeat:<n>:<kind>`) and
 * why a plain (campaignId, ruleType, milestoneDay, rewardKind) composite
 * unique was rejected: `milestoneDay` is NULL for every daily rule, and
 * MySQL/TiDB unique indexes treat each NULL as distinct, so two "daily"
 * rules of the same rewardKind would both insert successfully.
 */
export const dailyCheckinRewardRules = mysqlTable(
  "dailyCheckinRewardRules",
  {
    id: int("id").autoincrement().primaryKey(),
    campaignId: int("campaignId").notNull(),
    ruleType: mysqlEnum("ruleType", ["daily", "milestone"]).notNull(),
    rewardKind: mysqlEnum("rewardKind", ["points", "coupon"]).notNull(),
    milestoneDay: int("milestoneDay"),
    repeatEvery: int("repeatEvery"),
    pointsAmount: decimal("pointsAmount", { precision: 10, scale: 2 }),
    couponTemplateId: int("couponTemplateId"),
    dedupeKey: varchar("dedupeKey", { length: 120 }).notNull(),
    isActive: boolean("isActive").default(true).notNull(),
    sortOrder: int("sortOrder").default(0).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    campaignDedupeIdx: uniqueIndex("dailyCheckinRewardRules_campaign_dedupe_unique").on(
      table.campaignId,
      table.dedupeKey
    ),
    campaignActiveIdx: index("dailyCheckinRewardRules_campaign_active_idx").on(
      table.campaignId,
      table.isActive
    ),
  })
);

export type DailyCheckinRewardRule = typeof dailyCheckinRewardRules.$inferSelect;
export type InsertDailyCheckinRewardRule = typeof dailyCheckinRewardRules.$inferInsert;

/**
 * The immutable, universal reward snapshot/ledger - replaces couponId as
 * the reward representation. Every reward-defining field is duplicated
 * here at grant time so editing/deactivating a rule later can never alter
 * a reward already granted (see the design doc PART A).
 *
 * `couponId`/`pointsTransactionId` are each guarded by their own nullable
 * one-to-one unique index: a points grant always has `couponId = NULL` and
 * a coupon grant always has `pointsTransactionId = NULL` - MySQL/TiDB
 * unique indexes permit multiple NULL-containing rows, so both stay
 * enforced only across their real, non-NULL values (one grant per real
 * coupon, one grant per real points transaction), never across the NULLs.
 *
 * `status`/`usedAt`/`voidedAt` live on the grant, not on the parent
 * `dailyCheckins` row - a single check-in can mint more than one coupon
 * (e.g. a daily coupon and a milestone coupon on the same day), and
 * redeeming one must never mark the other as used. `dailyCheckins.status`/
 * `usedAt` remain legacy-only fields during the transition (see the design
 * doc PART I/L) - new code never reads or writes them.
 */
export const dailyCheckinRewardGrants = mysqlTable(
  "dailyCheckinRewardGrants",
  {
    id: int("id").autoincrement().primaryKey(),
    dailyCheckinId: int("dailyCheckinId").notNull(),
    userId: int("userId").notNull(),
    campaignId: int("campaignId").notNull(),
    ruleId: int("ruleId").notNull(),
    rewardKind: mysqlEnum("rewardKind", ["points", "coupon"]).notNull(),
    grantReason: mysqlEnum("grantReason", ["daily", "milestone"]).notNull(),
    milestoneDay: int("milestoneDay"),
    milestoneInstanceNumber: int("milestoneInstanceNumber"),
    streakCountAtGrant: int("streakCountAtGrant").notNull(),
    pointsAmount: decimal("pointsAmount", { precision: 10, scale: 2 }),
    pointsTransactionId: int("pointsTransactionId"),
    couponId: int("couponId"),
    discountType: mysqlEnum("discountType", ["flat", "percentage"]),
    discountValue: decimal("discountValue", { precision: 10, scale: 2 }),
    maxDiscountAmount: decimal("maxDiscountAmount", { precision: 10, scale: 2 }),
    minPurchaseAmount: decimal("minPurchaseAmount", { precision: 10, scale: 2 }),
    status: mysqlEnum("status", ["granted", "used", "void"]).default("granted").notNull(),
    usedAt: timestamp("usedAt"),
    voidedAt: timestamp("voidedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    checkinRuleIdx: uniqueIndex("dailyCheckinRewardGrants_checkin_rule_unique").on(
      table.dailyCheckinId,
      table.ruleId
    ),
    userRuleInstanceIdx: uniqueIndex("dailyCheckinRewardGrants_user_rule_instance_unique").on(
      table.userId,
      table.ruleId,
      table.milestoneInstanceNumber
    ),
    campaignIdx: index("dailyCheckinRewardGrants_campaign_idx").on(table.campaignId),
    userCreatedIdx: index("dailyCheckinRewardGrants_user_created_idx").on(
      table.userId,
      table.createdAt
    ),
    statusIdx: index("dailyCheckinRewardGrants_status_idx").on(table.status),
    couponIdIdx: uniqueIndex("dailyCheckinRewardGrants_couponId_unique").on(table.couponId),
    pointsTransactionIdIdx: uniqueIndex("dailyCheckinRewardGrants_pointsTransactionId_unique").on(
      table.pointsTransactionId
    ),
  })
);

export type DailyCheckinRewardGrant = typeof dailyCheckinRewardGrants.$inferSelect;
export type InsertDailyCheckinRewardGrant = typeof dailyCheckinRewardGrants.$inferInsert;

/**
 * Admin Account Recovery Workflow - post-VPS-migration Google-email
 * mismatch case: a legacy Manus/Google account's owner logs in with Google
 * using an email that doesn't match their old account, so a NEW,
 * empty-ish `users` row gets created (or an existing-but-wrong account gets
 * used) instead of resuming their real one. `requesterUserId` is always the
 * CURRENTLY signed-in, Google-linked account making the claim - the
 * requester must have a real `authIdentities` row (see
 * server/services/accountRecoveryService.ts's assessAccountRecoverySafety,
 * which never trusts a claimed email/openId/legacy-user-id alone as
 * approval evidence - every field below except `requesterUserId` is
 * user-asserted context for an admin to review, never itself sufficient to
 * approve anything).
 *
 * `sourceUserId`/`targetUserId` are populated only once an admin has
 * identified (via exact-match search, never fuzzy) which legacy account
 * this recovery is really for, and are set together with a transition to
 * `approved` - see executeAccountRecovery's single transaction. Before
 * that point they stay NULL; the admin UI's "confirm target" step is what
 * fills them in, not this table alone.
 */
export const accountRecoveryRequests = mysqlTable(
  "accountRecoveryRequests",
  {
    id: int("id").autoincrement().primaryKey(),
    // The account making the claim - MUST be the caller's own session user
    // id (server/routers.ts's accountRecovery.create derives this from
    // ctx.user.id, never from client input). No FK - matches this schema's
    // majority convention (orders.userId, purchases.userId, etc. are also
    // plain unenforced ints); see authIdentities.userId's doc comment for
    // the one deliberate exception in this schema.
    requesterUserId: int("requesterUserId").notNull(),
    // Everything below this point is USER-ASSERTED CONTEXT ONLY - entered
    // on the /account/recovery form, shown to the admin for review, and
    // NEVER treated as proof of ownership by
    // assessAccountRecoverySafety/executeAccountRecovery. A manually-typed
    // email/openId/user id is exactly the kind of unverifiable claim this
    // whole workflow exists to NOT trust.
    requestedLegacyUserId: int("requestedLegacyUserId"),
    claimedLegacyEmail: varchar("claimedLegacyEmail", { length: 320 }),
    claimedLegacyOpenId: varchar("claimedLegacyOpenId", { length: 64 }),
    claimedDisplayName: varchar("claimedDisplayName", { length: 255 }),
    evidenceNote: text("evidenceNote"),
    referenceOrderNumber: varchar("referenceOrderNumber", { length: 50 }),
    status: mysqlEnum("status", ["pending", "approved", "rejected", "cancelled", "blocked"])
      .default("pending")
      .notNull(),
    reviewedByAdminId: int("reviewedByAdminId"),
    reviewedAt: timestamp("reviewedAt"),
    // The admin's (or the requester's own, for a self-cancel) reason -
    // required by the tRPC layer for every status transition, never
    // optional at the API boundary even though the column itself is
    // nullable (stays NULL only for the initial "pending" row).
    reviewReason: text("reviewReason"),
    // Set together with status -> "approved" only, inside
    // executeAccountRecovery's transaction - sourceUserId is always exactly
    // requesterUserId (never a second, independently-settable value; kept
    // as its own column rather than reusing requesterUserId purely so the
    // audit trail/admin UI can show "source -> target" without a second
    // join back to this same row).
    sourceUserId: int("sourceUserId"),
    targetUserId: int("targetUserId"),
    // DB-ENFORCED "at most one pending request per requester" - NULL
    // whenever status isn't "pending", equal to requesterUserId while it
    // is. MySQL/MariaDB both allow unlimited NULLs through a UNIQUE index
    // (the exact same technique already used by
    // dailyCheckins.couponId/dailyCheckinRewardGrants.couponId in this
    // schema), so this rejects a genuine double-submit (two concurrent
    // requests from the same user racing past the application-level
    // pre-check in accountRecoveryService.submitAccountRecoveryRequest) at
    // the database layer, without constraining anything once a request
    // leaves "pending". Never read/written directly by application code -
    // purely a constraint-enforcement column.
    pendingRequesterMarker: int("pendingRequesterMarker").generatedAlwaysAs(
      sql`(case when \`status\` = 'pending' then \`requesterUserId\` else NULL end)`,
      { mode: "stored" }
    ),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    requesterUserIdIdx: index("accountRecoveryRequests_requesterUserId_idx").on(table.requesterUserId),
    statusIdx: index("accountRecoveryRequests_status_idx").on(table.status),
    createdAtIdx: index("accountRecoveryRequests_createdAt_idx").on(table.createdAt),
    onePendingPerRequesterUnique: uniqueIndex("accountRecoveryRequests_one_pending_per_requester_unique").on(
      table.pendingRequesterMarker
    ),
  })
);

export type AccountRecoveryRequest = typeof accountRecoveryRequests.$inferSelect;
export type InsertAccountRecoveryRequest = typeof accountRecoveryRequests.$inferInsert;

/**
 * Append-only audit trail for every account-recovery state transition
 * (created/approved/rejected/blocked/cancelled) - server/routers.ts's
 * accountRecovery procedures write exactly one row per transition, inside
 * the SAME transaction as the state change itself for approve (see
 * executeAccountRecovery). `safeMetadata` follows this schema's existing
 * "text column + manual JSON serialization" convention (see
 * walletTopups.extractedData/duplicateStatus) - deliberately never a raw
 * OAuth token, ID token, client secret, or unnecessary Google `sub` (see
 * this table's callers for exactly what is/isn't included).
 */
export const accountRecoveryAuditLogs = mysqlTable(
  "accountRecoveryAuditLogs",
  {
    id: int("id").autoincrement().primaryKey(),
    recoveryRequestId: int("recoveryRequestId").notNull(),
    // Null for the requester's own "created"/"cancelled" actions - only
    // populated for an admin-performed transition.
    actorAdminId: int("actorAdminId"),
    action: varchar("action", { length: 32 }).notNull(),
    sourceUserId: int("sourceUserId"),
    targetUserId: int("targetUserId"),
    authIdentityId: int("authIdentityId"),
    safeMetadata: text("safeMetadata"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    recoveryRequestIdIdx: index("accountRecoveryAuditLogs_recoveryRequestId_idx").on(table.recoveryRequestId),
    createdAtIdx: index("accountRecoveryAuditLogs_createdAt_idx").on(table.createdAt),
    // A fresh, dedicated audit trail for a brand-new feature - unlike
    // authIdentities.userId (whose FK exists because that table is
    // meaningless once its user is gone), this row's meaning is tied to the
    // recovery REQUEST, not directly to any user row, so only this FK is
    // added ("FK only where safe with the current schema"). ON DELETE
    // CASCADE mirrors authIdentities' own choice for the same reason: an
    // audit row for a deleted request has nothing left to audit.
    recoveryRequestFk: foreignKey({
      name: "accountRecoveryAuditLogs_recoveryRequestId_fk",
      columns: [table.recoveryRequestId],
      foreignColumns: [accountRecoveryRequests.id],
    }).onDelete("cascade"),
  })
);

export type AccountRecoveryAuditLog = typeof accountRecoveryAuditLogs.$inferSelect;
export type InsertAccountRecoveryAuditLog = typeof accountRecoveryAuditLogs.$inferInsert;

/**
 * Advanced Account Merge - Phase 1 (IPE-003) Foundation.
 *
 * Durable case record for a full account merge (source account's economic
 * AND user-owned data folded into a target account) - the path Account
 * Recovery's own empty-source-account invariant routes every non-empty
 * source to (see accountRecoveryService.assessAccountRecoverySafety's
 * blockReasons: "requires Advanced Account Merge, never an automated move").
 *
 * Schema only in this phase - nothing in IPE-003 ever INSERTs a row here.
 * The read-only merge preview (server/services/accountMergePreviewService.ts)
 * computes everything on demand from the source tables directly and never
 * persists a case; this table exists so IPE-005 (Guard & Concurrency) has a
 * durable case identity to lock/lease over, and IPE-006/007/008 have
 * somewhere to record execution progress, without a later migration
 * retrofitting the linkage back onto historical account-recovery evidence.
 *
 * `originAccountRecoveryRequestId` is that linkage: every merge case must
 * trace back to the BLOCKED account-recovery request that could not be
 * auto-resolved (never a bare admin action with no paper trail) - see
 * accountRecoveryRequests' own doc comment for why that request row is
 * preserved forever as historical evidence, never deleted or overwritten by
 * this table. No FK CASCADE here (unlike accountRecoveryAuditLogs'
 * deliberate exception) - a merge case must remain readable even if the
 * originating request row were ever removed, matching this schema's default
 * convention (see e.g. purchases.orderId).
 *
 * `status` intentionally stops at the coarse workflow shape a Foundation
 * phase can commit to without guessing at IPE-005's locking mechanism or
 * IPE-006/007's per-domain progress tracking - those add their OWN columns
 * (guard/lock fields, per-phase completion) in their own migrations rather
 * than this one reaching ahead of scope to design them now.
 */
export const accountMergeCases = mysqlTable(
  "accountMergeCases",
  {
    id: int("id").autoincrement().primaryKey(),
    originAccountRecoveryRequestId: int("originAccountRecoveryRequestId").notNull(),
    sourceUserId: int("sourceUserId").notNull(),
    targetUserId: int("targetUserId").notNull(),
    status: mysqlEnum("status", ["pending", "in_progress", "completed", "failed", "cancelled"])
      .default("pending")
      .notNull(),
    // IPE-005 durable Source-account write guard. Every status except
    // `cancelled` keeps the Source guarded; `completed` and `failed` remain
    // fail-closed so a stale session can never create new classified data on
    // the former Source after the merge lifecycle has advanced. MySQL's
    // UNIQUE+NULL semantics let cancelled historical cases coexist while
    // enforcing at most one guarded case per Source at the database layer.
    guardedSourceMarker: int("guardedSourceMarker").generatedAlwaysAs(
      sql`(case when \`status\` <> 'cancelled' then \`sourceUserId\` else NULL end)`,
      { mode: "stored" }
    ),
    createdByAdminId: int("createdByAdminId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
    startedAt: timestamp("startedAt"),
    completedAt: timestamp("completedAt"),
    failedAt: timestamp("failedAt"),
    failureReason: text("failureReason"),
    cancelledAt: timestamp("cancelledAt"),
    cancelReason: text("cancelReason"),
  },
  (table) => ({
    originRequestIdx: index("accountMergeCases_originAccountRecoveryRequestId_idx").on(
      table.originAccountRecoveryRequestId
    ),
    sourceUserIdIdx: index("accountMergeCases_sourceUserId_idx").on(table.sourceUserId),
    targetUserIdIdx: index("accountMergeCases_targetUserId_idx").on(table.targetUserId),
    statusIdx: index("accountMergeCases_status_idx").on(table.status),
    oneGuardedCasePerSourceUnique: uniqueIndex("accountMergeCases_one_guarded_per_source_unique").on(
      table.guardedSourceMarker
    ),
  })
);

export type AccountMergeCase = typeof accountMergeCases.$inferSelect;
export type InsertAccountMergeCase = typeof accountMergeCases.$inferInsert;

/**
 * Append-only audit trail for the Advanced Account Merge feature - same
 * "text column + manual JSON serialization" convention as
 * accountRecoveryAuditLogs.safeMetadata, and the same append-only-by-
 * construction guarantee (no update/delete API is ever added for rows
 * here - see accountRecoveryAuditLogs' identical note). `mergeCaseId` is
 * nullable because a "previewed" event can happen before any
 * accountMergeCases row exists at all (this phase's preview never creates
 * one - see accountMergeCases' own doc comment); later phases populate it
 * once a real case exists.
 */
export const accountMergeAuditLogs = mysqlTable(
  "accountMergeAuditLogs",
  {
    id: int("id").autoincrement().primaryKey(),
    mergeCaseId: int("mergeCaseId"),
    actorAdminId: int("actorAdminId"),
    action: varchar("action", { length: 32 }).notNull(),
    sourceUserId: int("sourceUserId"),
    targetUserId: int("targetUserId"),
    safeMetadata: text("safeMetadata"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    mergeCaseIdIdx: index("accountMergeAuditLogs_mergeCaseId_idx").on(table.mergeCaseId),
    sourceUserIdIdx: index("accountMergeAuditLogs_sourceUserId_idx").on(table.sourceUserId),
    targetUserIdIdx: index("accountMergeAuditLogs_targetUserId_idx").on(table.targetUserId),
    createdAtIdx: index("accountMergeAuditLogs_createdAt_idx").on(table.createdAt),
  })
);

export type AccountMergeAuditLog = typeof accountMergeAuditLogs.$inferSelect;
export type InsertAccountMergeAuditLog = typeof accountMergeAuditLogs.$inferInsert;

/**
 * Durable once-only receipt for IPE-006 financial reconciliation.
 *
 * One merge case may reconcile Wallet + Points exactly once. The UNIQUE
 * mergeCaseId constraint is the database-level idempotency barrier; the
 * service also serializes on the canonical Source/Target users rows and the
 * merge-case row before inspecting this receipt. Because this row is inserted
 * in the same transaction as all wallet/points balance and ledger writes,
 * either every financial effect plus this receipt commits, or none of them do.
 *
 * Historical walletTransactions, walletTopups and pointsTransactions rows are
 * never re-parented or rewritten. The before/after snapshots here make the
 * exact value movement independently auditable without changing that history.
 */
export const accountMergeFinancialReconciliations = mysqlTable(
  "accountMergeFinancialReconciliations",
  {
    id: int("id").autoincrement().primaryKey(),
    mergeCaseId: int("mergeCaseId").notNull(),
    sourceUserId: int("sourceUserId").notNull(),
    targetUserId: int("targetUserId").notNull(),
    actorAdminId: int("actorAdminId").notNull(),
    walletSourceBefore: decimal("walletSourceBefore", { precision: 12, scale: 2 }).notNull(),
    walletTargetBefore: decimal("walletTargetBefore", { precision: 12, scale: 2 }).notNull(),
    walletTransferred: decimal("walletTransferred", { precision: 12, scale: 2 }).notNull(),
    walletSourceAfter: decimal("walletSourceAfter", { precision: 12, scale: 2 }).notNull(),
    walletTargetAfter: decimal("walletTargetAfter", { precision: 12, scale: 2 }).notNull(),
    pointsSourceBefore: decimal("pointsSourceBefore", { precision: 10, scale: 2 }).notNull(),
    pointsTargetBefore: decimal("pointsTargetBefore", { precision: 10, scale: 2 }).notNull(),
    pointsTransferred: decimal("pointsTransferred", { precision: 10, scale: 2 }).notNull(),
    pointsSourceAfter: decimal("pointsSourceAfter", { precision: 10, scale: 2 }).notNull(),
    pointsTargetAfter: decimal("pointsTargetAfter", { precision: 10, scale: 2 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    mergeCaseUnique: uniqueIndex("accountMergeFinancialReconciliations_mergeCaseId_unique").on(table.mergeCaseId),
    sourceUserIdIdx: index("accountMergeFinancialReconciliations_sourceUserId_idx").on(table.sourceUserId),
    targetUserIdIdx: index("accountMergeFinancialReconciliations_targetUserId_idx").on(table.targetUserId),
  })
);

export type AccountMergeFinancialReconciliation = typeof accountMergeFinancialReconciliations.$inferSelect;
export type InsertAccountMergeFinancialReconciliation = typeof accountMergeFinancialReconciliations.$inferInsert;

/**
 * Durable once-only receipt for IPE-007 entitlement/user-data reconciliation.
 * The UNIQUE mergeCaseId is the database-level retry/concurrency barrier,
 * mirroring IPE-006's financial receipt. `safeSummary` contains aggregate
 * action counts only; per-row duplicate consolidation evidence lives in the
 * append-only accountMergeDataDedupeRecords table below so large accounts do
 * not risk overflowing one TEXT receipt.
 */
export const accountMergeDataReconciliations = mysqlTable(
  "accountMergeDataReconciliations",
  {
    id: int("id").autoincrement().primaryKey(),
    mergeCaseId: int("mergeCaseId").notNull(),
    sourceUserId: int("sourceUserId").notNull(),
    targetUserId: int("targetUserId").notNull(),
    actorAdminId: int("actorAdminId").notNull(),
    safeSummary: text("safeSummary").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    mergeCaseUnique: uniqueIndex("accountMergeDataReconciliations_mergeCaseId_unique").on(table.mergeCaseId),
    sourceUserIdIdx: index("accountMergeDataReconciliations_sourceUserId_idx").on(table.sourceUserId),
    targetUserIdIdx: index("accountMergeDataReconciliations_targetUserId_idx").on(table.targetUserId),
  })
);

export type AccountMergeDataReconciliation = typeof accountMergeDataReconciliations.$inferSelect;
export type InsertAccountMergeDataReconciliation = typeof accountMergeDataReconciliations.$inferInsert;

/**
 * Immutable mapping for rows intentionally collapsed because both accounts
 * already owned the same logical access/user-data key. `sourceRowId` and
 * `targetRowId` are origin identities: they always mean the row that belonged
 * to the Source account and the row that belonged to the Target account before
 * reconciliation. They do NOT imply which row survives. Domain-specific
 * survivor/removal details belong in `safeMetadata` when the survivor can vary.
 * No user-id columns are stored here: participant identity is recovered from
 * the parent accountMergeDataReconciliations/accountMergeCases receipt.
 */
export const accountMergeDataDedupeRecords = mysqlTable(
  "accountMergeDataDedupeRecords",
  {
    id: int("id").autoincrement().primaryKey(),
    mergeCaseId: int("mergeCaseId").notNull(),
    domain: varchar("domain", { length: 40 }).notNull(),
    sourceRowId: int("sourceRowId").notNull(),
    targetRowId: int("targetRowId").notNull(),
    keySummary: varchar("keySummary", { length: 255 }).notNull(),
    safeMetadata: text("safeMetadata"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    caseIdx: index("accountMergeDataDedupeRecords_mergeCaseId_idx").on(table.mergeCaseId),
    sourceUnique: uniqueIndex("accountMergeDataDedupeRecords_case_domain_source_unique").on(
      table.mergeCaseId,
      table.domain,
      table.sourceRowId
    ),
  })
);

export type AccountMergeDataDedupeRecord = typeof accountMergeDataDedupeRecords.$inferSelect;
export type InsertAccountMergeDataDedupeRecord = typeof accountMergeDataDedupeRecords.$inferInsert;

/**
 * Additive compensation lifecycle for a historical Account Merge whose
 * persisted Source/Target roles no longer match canonical Donor/Survivor
 * semantics. Historical Account Merge rows and receipts stay immutable.
 */
export const accountMergeCompensations = mysqlTable(
  "accountMergeCompensations",
  {
    id: int("id").autoincrement().primaryKey(),
    historicalMergeCaseId: int("historicalMergeCaseId").notNull(),
    recoveryRequestId: int("recoveryRequestId").notNull(),
    donorUserId: int("donorUserId").notNull(),
    survivorUserId: int("survivorUserId").notNull(),
    googleIdentityId: int("googleIdentityId").notNull(),
    status: mysqlEnum("status", ["pending", "in_progress", "completed", "failed"])
      .default("pending")
      .notNull(),
    expectedSnapshotDigest: varchar("expectedSnapshotDigest", { length: 64 }).notNull(),
    createdByAdminId: int("createdByAdminId").notNull(),
    startedAt: timestamp("startedAt"),
    completedAt: timestamp("completedAt"),
    failedAt: timestamp("failedAt"),
    failureReason: text("failureReason"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    historicalCaseUnique: uniqueIndex("accountMergeCompensations_historical_case_unique").on(table.historicalMergeCaseId),
    recoveryRequestIdx: index("accountMergeCompensations_recovery_request_idx").on(table.recoveryRequestId),
    donorUserIdx: index("accountMergeCompensations_donor_user_idx").on(table.donorUserId),
    survivorUserIdx: index("accountMergeCompensations_survivor_user_idx").on(table.survivorUserId),
    statusIdx: index("accountMergeCompensations_status_idx").on(table.status),
  })
);

export type AccountMergeCompensation = typeof accountMergeCompensations.$inferSelect;
export type InsertAccountMergeCompensation = typeof accountMergeCompensations.$inferInsert;

/** Immutable once-only receipt for a completed historical compensation. */
export const accountMergeCompensationReceipts = mysqlTable(
  "accountMergeCompensationReceipts",
  {
    id: int("id").autoincrement().primaryKey(),
    compensationId: int("compensationId").notNull(),
    historicalMergeCaseId: int("historicalMergeCaseId").notNull(),
    recoveryRequestId: int("recoveryRequestId").notNull(),
    donorUserId: int("donorUserId").notNull(),
    survivorUserId: int("survivorUserId").notNull(),
    googleIdentityId: int("googleIdentityId").notNull(),
    expectedSnapshotDigest: varchar("expectedSnapshotDigest", { length: 64 }).notNull(),
    beforeSnapshot: text("beforeSnapshot").notNull(),
    afterSnapshot: text("afterSnapshot").notNull(),
    actionCounts: text("actionCounts").notNull(),
    financialProof: text("financialProof").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    compensationUnique: uniqueIndex("accountMergeCompensationReceipts_compensation_unique").on(table.compensationId),
    historicalCaseUnique: uniqueIndex("accountMergeCompensationReceipts_historical_case_unique").on(table.historicalMergeCaseId),
    recoveryRequestIdx: index("accountMergeCompensationReceipts_recovery_request_idx").on(table.recoveryRequestId),
  })
);

export type AccountMergeCompensationReceipt = typeof accountMergeCompensationReceipts.$inferSelect;
export type InsertAccountMergeCompensationReceipt = typeof accountMergeCompensationReceipts.$inferInsert;

/** Append-only lifecycle/audit events for compensation attempts. */
export const accountMergeCompensationAuditLogs = mysqlTable(
  "accountMergeCompensationAuditLogs",
  {
    id: int("id").autoincrement().primaryKey(),
    compensationId: int("compensationId").notNull(),
    actorAdminId: int("actorAdminId").notNull(),
    action: varchar("action", { length: 48 }).notNull(),
    safeMetadata: text("safeMetadata"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    compensationIdx: index("accountMergeCompensationAuditLogs_compensation_idx").on(table.compensationId),
    createdAtIdx: index("accountMergeCompensationAuditLogs_created_at_idx").on(table.createdAt),
  })
);

export type AccountMergeCompensationAuditLog = typeof accountMergeCompensationAuditLogs.$inferSelect;
export type InsertAccountMergeCompensationAuditLog = typeof accountMergeCompensationAuditLogs.$inferInsert;

/** Append-only duplicate evidence scoped to the compensation, never Case #1. */
export const accountMergeCompensationDedupeRecords = mysqlTable(
  "accountMergeCompensationDedupeRecords",
  {
    id: int("id").autoincrement().primaryKey(),
    compensationId: int("compensationId").notNull(),
    domain: varchar("domain", { length: 40 }).notNull(),
    donorRowId: int("donorRowId").notNull(),
    survivorRowId: int("survivorRowId").notNull(),
    keySummary: varchar("keySummary", { length: 255 }).notNull(),
    safeMetadata: text("safeMetadata"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    compensationIdx: index("accountMergeCompensationDedupeRecords_compensation_idx").on(table.compensationId),
    donorUnique: uniqueIndex("accountMergeCompensationDedupeRecords_comp_domain_donor_unique").on(table.compensationId, table.domain, table.donorRowId),
  })
);

export type AccountMergeCompensationDedupeRecord = typeof accountMergeCompensationDedupeRecords.$inferSelect;
export type InsertAccountMergeCompensationDedupeRecord = typeof accountMergeCompensationDedupeRecords.$inferInsert;

/**
 * Append-only audit trail for the Admin Users Management page - one row per
 * name/role edit or hard delete performed through admin.users.update /
 * admin.users.delete (server/routers.ts). Deliberately NO foreign key from
 * targetUserId to users.id (unlike authIdentities.userId's deliberate
 * exception - see that column's own doc comment) - this row must remain
 * readable after its target user is hard-deleted, which a CASCADE or a
 * plain FK constraint would either destroy or block outright.
 *
 * `safeMetadata` follows this schema's existing "text column + manual JSON
 * serialization" convention (see accountRecoveryAuditLogs.safeMetadata) -
 * only ever field names changed, old/new role, googleConnected, and a
 * privacy-free summary of a delete-safety assessment. Bank disclosure audits
 * also allow purpose, revision and transfer-export identifiers, date, review
 * IDs, manifest digests and exact satang totals; never plaintext bank details,
 * account holder/name, file bytes, or account numbers. Never an email, a
 * name (old or new), an openId, a Google subject, a password hash, or a
 * token/secret - see server/services/adminUserAuditLog.ts for the single
 * place that builds this value.
 *
 * There is deliberately no update/delete API for rows in this table -
 * append-only is enforced by never writing one, not by a DB permission.
 */
export const adminUserAuditLogs = mysqlTable(
  "adminUserAuditLogs",
  {
    id: int("id").autoincrement().primaryKey(),
    actorAdminId: int("actorAdminId").notNull(),
    targetUserId: int("targetUserId").notNull(),
    action: mysqlEnum("action", ["update_name", "update_role", "delete_user", "view_author_bank_account"]).notNull(),
    reason: text("reason").notNull(),
    safeMetadata: text("safeMetadata"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    actorAdminIdIdx: index("adminUserAuditLogs_actorAdminId_idx").on(table.actorAdminId),
    targetUserIdIdx: index("adminUserAuditLogs_targetUserId_idx").on(table.targetUserId),
    createdAtIdx: index("adminUserAuditLogs_createdAt_idx").on(table.createdAt),
  })
);

export type AdminUserAuditLog = typeof adminUserAuditLogs.$inferSelect;
export type InsertAdminUserAuditLog = typeof adminUserAuditLogs.$inferInsert;
/** IPE-048 append-only admin gift provenance. Never represents paid revenue. */
export const adminGiftEntitlements = mysqlTable(
  "adminGiftEntitlements",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    novelId: int("novelId").notNull(),
    episodeId: int("episodeId").notNull(),
    actorAdminId: int("actorAdminId").notNull(),
    reason: text("reason").notNull(),
    idempotencyKey: varchar("idempotencyKey", { length: 128 }).notNull(),
    adjustmentId: int("adjustmentId"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    userEpisodeUnique: uniqueIndex("adminGiftEntitlements_user_episode_unique").on(table.userId, table.episodeId),
    idempotencyEpisodeUnique: uniqueIndex("adminGiftEntitlements_key_episode_unique").on(table.idempotencyKey, table.episodeId),
    userCreatedIdx: index("adminGiftEntitlements_user_created_idx").on(table.userId, table.createdAt),
    novelIdx: index("adminGiftEntitlements_novel_idx").on(table.novelId),
  })
);

export type AdminGiftEntitlement = typeof adminGiftEntitlements.$inferSelect;
export type InsertAdminGiftEntitlement = typeof adminGiftEntitlements.$inferInsert;

/** IPE-048 immutable receipt for Gift / Wallet Credit / Wallet Clawback. */
export const adminGiftWalletAdjustments = mysqlTable(
  "adminGiftWalletAdjustments",
  {
    id: int("id").autoincrement().primaryKey(),
    action: mysqlEnum("action", ["NOVEL_GIFT", "WALLET_CREDIT", "WALLET_CLAWBACK"]).notNull(),
    targetUserId: int("targetUserId").notNull(),
    actorAdminId: int("actorAdminId").notNull(),
    reason: text("reason").notNull(),
    idempotencyKey: varchar("idempotencyKey", { length: 128 }).notNull(),
    amount: decimal("amount", { precision: 12, scale: 2 }),
    balanceBefore: decimal("balanceBefore", { precision: 12, scale: 2 }),
    balanceAfter: decimal("balanceAfter", { precision: 12, scale: 2 }),
    novelId: int("novelId"),
    entitlementCount: int("entitlementCount"),
    linkedOriginalAdjustmentId: int("linkedOriginalAdjustmentId"),
    walletTransactionId: int("walletTransactionId"),
    safeMetadata: text("safeMetadata"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    idempotencyUnique: uniqueIndex("adminGiftWalletAdjustments_idempotency_unique").on(table.idempotencyKey),
    targetCreatedIdx: index("adminGiftWalletAdjustments_target_created_idx").on(table.targetUserId, table.createdAt),
    actionCreatedIdx: index("adminGiftWalletAdjustments_action_created_idx").on(table.action, table.createdAt),
    originalIdx: index("adminGiftWalletAdjustments_original_idx").on(table.linkedOriginalAdjustmentId),
  })
);

export type AdminGiftWalletAdjustment = typeof adminGiftWalletAdjustments.$inferSelect;
export type InsertAdminGiftWalletAdjustment = typeof adminGiftWalletAdjustments.$inferInsert;

/** IpeNovel Workspace M01 bounded collaboration root. */
export const workspaceWorkspaces = mysqlTable(
  "workspaceWorkspaces",
  {
    id: int("id").autoincrement().primaryKey(),
    name: varchar("name", { length: 160 }).notNull(),
    ownerUserId: int("ownerUserId").notNull(),
    status: mysqlEnum("status", ["active", "suspended", "archived"]).default("active").notNull(),
    version: int("version").default(1).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
    deletedAt: timestamp("deletedAt"),
  },
  (table) => ({
    ownerStatusIdx: index("workspaceWorkspaces_owner_status_idx").on(table.ownerUserId, table.status),
    ownerUserFk: foreignKey({
      name: "workspaceWorkspaces_ownerUserId_users_id_fk",
      columns: [table.ownerUserId],
      foreignColumns: [users.id],
    }),
  })
);

export const workspaceMembers = mysqlTable(
  "workspaceMembers",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceId: int("workspaceId").notNull(),
    userId: int("userId").notNull(),
    role: mysqlEnum("role", ["owner", "editor", "reviewer", "viewer"]).notNull(),
    status: mysqlEnum("status", ["active", "invited", "suspended", "removed"]).default("active").notNull(),
    version: int("version").default(1).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    workspaceUserUnique: uniqueIndex("workspaceMembers_workspace_user_unique").on(table.workspaceId, table.userId),
    userStatusIdx: index("workspaceMembers_user_status_idx").on(table.userId, table.status),
    workspaceFk: foreignKey({
      name: "workspaceMembers_workspaceId_workspaceWorkspaces_id_fk",
      columns: [table.workspaceId],
      foreignColumns: [workspaceWorkspaces.id],
    }).onDelete("cascade"),
    userFk: foreignKey({
      name: "workspaceMembers_userId_users_id_fk",
      columns: [table.userId],
      foreignColumns: [users.id],
    }),
  })
);

/** Read-only association to the current publication novel; M01 has no episode write path. */
export const workspaceNovels = mysqlTable(
  "workspaceNovels",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceId: int("workspaceId").notNull(),
    novelId: int("novelId").notNull(),
    status: mysqlEnum("status", ["active", "paused", "unlinked"]).default("active").notNull(),
    version: int("version").default(1).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    workspaceNovelUnique: uniqueIndex("workspaceNovels_workspace_novel_unique").on(table.workspaceId, table.novelId),
    novelStatusIdx: index("workspaceNovels_novel_status_idx").on(table.novelId, table.status),
    workspaceFk: foreignKey({
      name: "workspaceNovels_workspaceId_workspaceWorkspaces_id_fk",
      columns: [table.workspaceId],
      foreignColumns: [workspaceWorkspaces.id],
    }).onDelete("cascade"),
    novelFk: foreignKey({
      name: "workspaceNovels_novelId_novels_id_fk",
      columns: [table.novelId],
      foreignColumns: [novels.id],
    }),
  })
);

/**
 * Synthetic, read-only source binding used only to prove the M01 contract.
 * M02 replaces this with authenticated Google document bindings; no provider
 * document ID, OAuth credential, or document body can be written here.
 */
export const workspaceReadOnlyBindings = mysqlTable(
  "workspaceReadOnlyBindings",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceNovelId: int("workspaceNovelId").notNull(),
    sourceKind: mysqlEnum("sourceKind", ["synthetic"]).default("synthetic").notNull(),
    sourceKey: varchar("sourceKey", { length: 255 }).notNull(),
    displayName: varchar("displayName", { length: 500 }).notNull(),
    role: mysqlEnum("role", ["source", "chapter", "glossary", "reference"]).default("source").notNull(),
    sequence: int("sequence").default(1).notNull(),
    status: mysqlEnum("status", ["active", "paused", "removed"]).default("active").notNull(),
    version: int("version").default(1).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    workspaceNovelSourceUnique: uniqueIndex("workspaceReadOnlyBindings_novel_source_unique").on(
      table.workspaceNovelId,
      table.sourceKind,
      table.sourceKey
    ),
    workspaceNovelRoleSequenceUnique: uniqueIndex("workspaceReadOnlyBindings_novel_role_sequence_unique").on(
      table.workspaceNovelId,
      table.role,
      table.sequence
    ),
    workspaceNovelFk: foreignKey({
      name: "wrob_workspace_novel_fk",
      columns: [table.workspaceNovelId],
      foreignColumns: [workspaceNovels.id],
    }).onDelete("cascade"),
  })
);

/** M01 initializes all capability ownership to Sheets and exposes no mutator. */
export const workspaceMigrationRegistry = mysqlTable(
  "workspaceMigrationRegistry",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceNovelId: int("workspaceNovelId").notNull(),
    capability: mysqlEnum("capability", ["kanban", "checker", "ai_queue", "export", "publish"]).notNull(),
    owner: mysqlEnum("owner", ["sheets", "workspace", "paused"]).default("sheets").notNull(),
    cutoverEpoch: int("cutoverEpoch").default(0).notNull(),
    version: int("version").default(1).notNull(),
    changedAt: timestamp("changedAt").defaultNow().notNull(),
    changedBy: int("changedBy"),
  },
  (table) => ({
    workspaceNovelCapabilityUnique: uniqueIndex("workspaceMigrationRegistry_workspaceNovel_capability_unique").on(table.workspaceNovelId, table.capability),
    ownerCapabilityIdx: index("workspaceMigrationRegistry_owner_capability_idx").on(table.owner, table.capability),
    workspaceNovelFk: foreignKey({
      name: "wmr_workspace_novel_fk",
      columns: [table.workspaceNovelId],
      foreignColumns: [workspaceNovels.id],
    }).onDelete("cascade"),
    changedByFk: foreignKey({
      name: "workspaceMigrationRegistry_changedBy_users_id_fk",
      columns: [table.changedBy],
      foreignColumns: [users.id],
    }),
  })
);

/** M02 short-lived, one-time incremental consent state kept server-side. */
export const workspaceGoogleConsentAttempts = mysqlTable(
  "workspaceGoogleConsentAttempts",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    stateHash: varchar("stateHash", { length: 64 }).notNull(),
    encryptedCodeVerifier: text("encryptedCodeVerifier").notNull(),
    keyVersion: int("keyVersion").notNull(),
    fixedRedirectUri: varchar("fixedRedirectUri", { length: 500 }).notNull(),
    scope: text("scope").notNull(),
    expiresAt: timestamp("expiresAt").notNull(),
    consumedAt: timestamp("consumedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    stateHashUnique: uniqueIndex("wgca_state_hash_unique").on(table.stateHash),
    userExpiryIdx: index("wgca_user_expiry_idx").on(
      table.userId,
      table.expiresAt
    ),
    userFk: foreignKey({
      name: "wgca_user_fk",
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete("cascade"),
  })
);

/** M02 user-owned, server-only incremental Google Docs authorization. */
export const workspaceGoogleConnections = mysqlTable(
  "workspaceGoogleConnections",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    providerSubject: varchar("providerSubject", { length: 255 }).notNull(),
    encryptedRefreshToken: text("encryptedRefreshToken"),
    keyVersion: int("keyVersion").notNull(),
    grantedScopes: text("grantedScopes").notNull(),
    tokenExpiresAt: timestamp("tokenExpiresAt"),
    status: mysqlEnum("status", ["active", "reconnect_required", "revoked"])
      .default("active")
      .notNull(),
    version: int("version").default(1).notNull(),
    lastUsedAt: timestamp("lastUsedAt"),
    revokedAt: timestamp("revokedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    userSubjectUnique: uniqueIndex("wgc_user_subject_unique").on(
      table.userId,
      table.providerSubject
    ),
    statusExpiryIdx: index("wgc_status_expiry_idx").on(
      table.status,
      table.tokenExpiresAt
    ),
    userFk: foreignKey({
      name: "wgc_user_fk",
      columns: [table.userId],
      foreignColumns: [users.id],
    }),
  })
);

export const workspaceDocuments = mysqlTable(
  "workspaceDocuments",
  {
    id: int("id").autoincrement().primaryKey(),
    connectionId: int("connectionId").notNull(),
    providerFileId: varchar("providerFileId", { length: 255 }).notNull(),
    mimeType: varchar("mimeType", { length: 160 }).notNull(),
    titleCache: varchar("titleCache", { length: 500 }).notNull(),
    status: mysqlEnum("status", [
      "active",
      "inaccessible",
      "deleted",
      "unbound",
    ])
      .default("active")
      .notNull(),
    version: int("version").default(1).notNull(),
    lastObservedAt: timestamp("lastObservedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    connectionFileUnique: uniqueIndex("wd_connection_file_unique").on(
      table.connectionId,
      table.providerFileId
    ),
    connectionStatusIdx: index("wd_connection_status_idx").on(
      table.connectionId,
      table.status
    ),
    connectionFk: foreignKey({
      name: "wd_connection_fk",
      columns: [table.connectionId],
      foreignColumns: [workspaceGoogleConnections.id],
    }).onDelete("cascade"),
  })
);

export const workspaceDocumentBindings = mysqlTable(
  "workspaceDocumentBindings",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceNovelId: int("workspaceNovelId").notNull(),
    documentId: int("documentId").notNull(),
    role: mysqlEnum("role", ["source", "chapter", "glossary", "reference"])
      .default("source")
      .notNull(),
    sequence: int("sequence").default(1).notNull(),
    status: mysqlEnum("status", ["active", "paused", "removed"])
      .default("active")
      .notNull(),
    version: int("version").default(1).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    novelDocumentRoleUnique: uniqueIndex("wdb_novel_document_role_unique").on(
      table.workspaceNovelId,
      table.documentId,
      table.role
    ),
    novelRoleSequenceUnique: uniqueIndex("wdb_novel_role_sequence_unique").on(
      table.workspaceNovelId,
      table.role,
      table.sequence
    ),
    documentStatusIdx: index("wdb_document_status_idx").on(
      table.documentId,
      table.status
    ),
    workspaceNovelFk: foreignKey({
      name: "wdb_workspace_novel_fk",
      columns: [table.workspaceNovelId],
      foreignColumns: [workspaceNovels.id],
    }).onDelete("cascade"),
    documentFk: foreignKey({
      name: "wdb_document_fk",
      columns: [table.documentId],
      foreignColumns: [workspaceDocuments.id],
    }).onDelete("cascade"),
  })
);

export const workspaceDocumentSnapshots = mysqlTable(
  "workspaceDocumentSnapshots",
  {
    id: int("id").autoincrement().primaryKey(),
    documentId: int("documentId").notNull(),
    providerRevisionId: varchar("providerRevisionId", {
      length: 255,
    }).notNull(),
    normalizedSha256: varchar("normalizedSha256", { length: 64 }).notNull(),
    normalizationVersion: int("normalizationVersion").notNull(),
    byteLength: int("byteLength").notNull(),
    observedAt: timestamp("observedAt").defaultNow().notNull(),
  },
  table => ({
    documentRevisionUnique: uniqueIndex("wds_document_revision_unique").on(
      table.documentId,
      table.providerRevisionId
    ),
    documentHashVersionUnique: uniqueIndex(
      "wds_document_hash_version_unique"
    ).on(table.documentId, table.normalizedSha256, table.normalizationVersion),
    documentObservedIdx: index("wds_document_observed_idx").on(
      table.documentId,
      table.observedAt
    ),
    documentFk: foreignKey({
      name: "wds_document_fk",
      columns: [table.documentId],
      foreignColumns: [workspaceDocuments.id],
    }).onDelete("cascade"),
  })
);

/**
 * M03 current fingerprint projection for an active document binding.
 * Immutable observations remain in workspaceDocumentSnapshots; this row only
 * points at the latest observed snapshot and can be rebuilt from snapshot/audit
 * history. Checker rule-set linkage is added with the Checker foundation so
 * this projection does not pre-create a dangling cross-milestone foreign key.
 */
export const workspaceDocumentFingerprints = mysqlTable(
  "workspaceDocumentFingerprints",
  {
    id: int("id").autoincrement().primaryKey(),
    bindingId: int("bindingId").notNull(),
    snapshotId: int("snapshotId").notNull(),
    providerRevisionId: varchar("providerRevisionId", { length: 255 }).notNull(),
    normalizedSha256: varchar("normalizedSha256", { length: 64 }).notNull(),
    normalizationVersion: int("normalizationVersion").notNull(),
    lastPublishedSha256: varchar("lastPublishedSha256", { length: 64 }),
    version: int("version").default(1).notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    bindingUnique: uniqueIndex("wdf_binding_unique").on(table.bindingId),
    normalizedHashIdx: index("wdf_normalized_hash_idx").on(table.normalizedSha256),
    lastPublishedHashIdx: index("wdf_last_published_hash_idx").on(table.lastPublishedSha256),
    bindingFk: foreignKey({
      name: "wdf_binding_fk",
      columns: [table.bindingId],
      foreignColumns: [workspaceDocumentBindings.id],
    }).onDelete("cascade"),
    snapshotFk: foreignKey({
      name: "wdf_snapshot_fk",
      columns: [table.snapshotId],
      foreignColumns: [workspaceDocumentSnapshots.id],
    }).onDelete("cascade"),
  })
);

/** M03 workflow board. Kanban remains a projection; movement truth is transitions. */
export const workspaceKanbanBoards = mysqlTable(
  "workspaceKanbanBoards",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceId: int("workspaceId").notNull(),
    name: varchar("name", { length: 160 }).notNull(),
    slug: varchar("slug", { length: 120 }).notNull(),
    status: mysqlEnum("status", ["active", "archived"]).default("active").notNull(),
    version: int("version").default(1).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    workspaceSlugUnique: uniqueIndex("wkb_workspace_slug_unique").on(table.workspaceId, table.slug),
    workspaceStatusIdx: index("wkb_workspace_status_idx").on(table.workspaceId, table.status),
    workspaceFk: foreignKey({
      name: "wkb_workspace_fk",
      columns: [table.workspaceId],
      foreignColumns: [workspaceWorkspaces.id],
    }).onDelete("cascade"),
  })
);

export const workspaceKanbanColumns = mysqlTable(
  "workspaceKanbanColumns",
  {
    id: int("id").autoincrement().primaryKey(),
    boardId: int("boardId").notNull(),
    key: varchar("key", { length: 80 }).notNull(),
    name: varchar("name", { length: 160 }).notNull(),
    position: int("position").notNull(),
    wipLimit: int("wipLimit"),
    status: mysqlEnum("status", ["active", "archived"]).default("active").notNull(),
    version: int("version").default(1).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    boardKeyUnique: uniqueIndex("wkc_board_key_unique").on(table.boardId, table.key),
    boardPositionUnique: uniqueIndex("wkc_board_position_unique").on(table.boardId, table.position),
    boardFk: foreignKey({
      name: "wkc_board_fk",
      columns: [table.boardId],
      foreignColumns: [workspaceKanbanBoards.id],
    }).onDelete("cascade"),
  })
);

export const workspaceKanbanCards = mysqlTable(
  "workspaceKanbanCards",
  {
    id: int("id").autoincrement().primaryKey(),
    boardId: int("boardId").notNull(),
    columnId: int("columnId").notNull(),
    bindingId: int("bindingId"),
    logicalItemKey: varchar("logicalItemKey", { length: 255 }).notNull(),
    rank: int("rank").default(0).notNull(),
    status: mysqlEnum("status", ["active", "blocked", "done", "archived"]).default("active").notNull(),
    version: int("version").default(1).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    boardLogicalKeyUnique: uniqueIndex("wkcard_board_logical_key_unique").on(table.boardId, table.logicalItemKey),
    columnRankIdx: index("wkcard_column_rank_idx").on(table.columnId, table.rank),
    boardFk: foreignKey({
      name: "wkcard_board_fk",
      columns: [table.boardId],
      foreignColumns: [workspaceKanbanBoards.id],
    }).onDelete("cascade"),
    columnFk: foreignKey({
      name: "wkcard_column_fk",
      columns: [table.columnId],
      foreignColumns: [workspaceKanbanColumns.id],
    }),
    bindingFk: foreignKey({
      name: "wkcard_binding_fk",
      columns: [table.bindingId],
      foreignColumns: [workspaceDocumentBindings.id],
    }).onDelete("set null"),
  })
);

export const workspaceKanbanTransitions = mysqlTable(
  "workspaceKanbanTransitions",
  {
    id: int("id").autoincrement().primaryKey(),
    cardId: int("cardId").notNull(),
    fromColumnId: int("fromColumnId"),
    toColumnId: int("toColumnId").notNull(),
    actorUserId: int("actorUserId").notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    idempotencyKey: varchar("idempotencyKey", { length: 255 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    cardIdempotencyUnique: uniqueIndex("wkt_card_idempotency_unique").on(table.cardId, table.idempotencyKey),
    cardCreatedIdx: index("wkt_card_created_idx").on(table.cardId, table.createdAt),
    cardFk: foreignKey({
      name: "wkt_card_fk",
      columns: [table.cardId],
      foreignColumns: [workspaceKanbanCards.id],
    }).onDelete("cascade"),
    fromColumnFk: foreignKey({
      name: "wkt_from_column_fk",
      columns: [table.fromColumnId],
      foreignColumns: [workspaceKanbanColumns.id],
    }),
    toColumnFk: foreignKey({
      name: "wkt_to_column_fk",
      columns: [table.toColumnId],
      foreignColumns: [workspaceKanbanColumns.id],
    }),
    actorFk: foreignKey({
      name: "wkt_actor_fk",
      columns: [table.actorUserId],
      foreignColumns: [users.id],
    }),
  })
);

/** IPE-055 Editorial work-item metadata layered on generic Kanban cards. */
export const workspaceEditorialWorkItems = mysqlTable(
  "workspaceEditorialWorkItems",
  {
    id: int("id").autoincrement().primaryKey(),
    cardId: int("cardId").notNull(),
    workspaceNovelId: int("workspaceNovelId").notNull(),
    workItemType: mysqlEnum("workItemType", ["new_story", "new_episode"]).notNull(),
    itemKey: varchar("itemKey", { length: 160 }).notNull(),
    episodeNumber: varchar("episodeNumber", { length: 100 }),
    episodeTitle: varchar("episodeTitle", { length: 500 }),
    note: varchar("note", { length: 1000 }),
    saleMode: mysqlEnum("saleMode", ["chapter", "package"]),
    price: decimal("price", { precision: 10, scale: 2 }),
    isFree: boolean("isFree"),
    assigneeUserId: int("assigneeUserId"),
    createdByUserId: int("createdByUserId").notNull(),
    version: int("version").default(1).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    cardUnique: uniqueIndex("wei_card_unique").on(table.cardId),
    novelTypeItemUnique: uniqueIndex("wei_novel_type_item_unique").on(
      table.workspaceNovelId,
      table.workItemType,
      table.itemKey
    ),
    novelIdx: index("wei_novel_idx").on(table.workspaceNovelId),
    assigneeIdx: index("wei_assignee_idx").on(table.assigneeUserId),
    cardFk: foreignKey({
      name: "wei_card_fk",
      columns: [table.cardId],
      foreignColumns: [workspaceKanbanCards.id],
    }).onDelete("cascade"),
    workspaceNovelFk: foreignKey({
      name: "wei_workspace_novel_fk",
      columns: [table.workspaceNovelId],
      foreignColumns: [workspaceNovels.id],
    }).onDelete("cascade"),
    assigneeFk: foreignKey({
      name: "wei_assignee_fk",
      columns: [table.assigneeUserId],
      foreignColumns: [users.id],
    }).onDelete("set null"),
    createdByFk: foreignKey({
      name: "wei_created_by_fk",
      columns: [table.createdByUserId],
      foreignColumns: [users.id],
    }),
  })
);

export const workspaceEditorialWorkItemEvents = mysqlTable(
  "workspaceEditorialWorkItemEvents",
  {
    id: int("id").autoincrement().primaryKey(),
    workItemId: int("workItemId").notNull(),
    eventType: mysqlEnum("eventType", ["created", "backfilled", "assignee_changed"]).notNull(),
    actorUserId: int("actorUserId").notNull(),
    fromAssigneeUserId: int("fromAssigneeUserId"),
    toAssigneeUserId: int("toAssigneeUserId"),
    idempotencyKey: varchar("idempotencyKey", { length: 255 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    workItemIdempotencyUnique: uniqueIndex("weie_item_idempotency_unique").on(
      table.workItemId,
      table.idempotencyKey
    ),
    workItemCreatedIdx: index("weie_item_created_idx").on(table.workItemId, table.createdAt),
    workItemFk: foreignKey({
      name: "weie_item_fk",
      columns: [table.workItemId],
      foreignColumns: [workspaceEditorialWorkItems.id],
    }).onDelete("cascade"),
    actorFk: foreignKey({
      name: "weie_actor_fk",
      columns: [table.actorUserId],
      foreignColumns: [users.id],
    }),
    fromAssigneeFk: foreignKey({
      name: "weie_from_assignee_fk",
      columns: [table.fromAssigneeUserId],
      foreignColumns: [users.id],
    }).onDelete("set null"),
    toAssigneeFk: foreignKey({
      name: "weie_to_assignee_fk",
      columns: [table.toAssigneeUserId],
      foreignColumns: [users.id],
    }).onDelete("set null"),
  })
);

/** M29 durable Google Sheets row provenance for Workspace Master Intake Sync. */
export const workspaceMasterIntakeRows = mysqlTable(
  "workspaceMasterIntakeRows",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceId: int("workspaceId").notNull(),
    workspaceNovelId: int("workspaceNovelId").notNull(),
    workItemId: int("workItemId").notNull(),
    spreadsheetId: varchar("spreadsheetId", { length: 128 }).notNull(),
    sheetId: int("sheetId").notNull(),
    sheetName: varchar("sheetName", { length: 255 }).notNull(),
    rowNumber: int("rowNumber").notNull(),
    rawTitle: varchar("rawTitle", { length: 500 }).notNull(),
    normalizedTitle: varchar("normalizedTitle", { length: 500 }).notNull(),
    episodeNumber: varchar("episodeNumber", { length: 100 }).notNull(),
    translationDocUrl: text("translationDocUrl").notNull(),
    translationDocumentId: varchar("translationDocumentId", { length: 255 }).notNull(),
    webSourceUrl: text("webSourceUrl"),
    preparedSourceDocUrl: text("preparedSourceDocUrl"),
    preparedSourceDocumentId: varchar("preparedSourceDocumentId", { length: 255 }),
    rowFingerprint: varchar("rowFingerprint", { length: 64 }).notNull(),
    lastSyncedByUserId: int("lastSyncedByUserId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    workspaceSheetRowUnique: uniqueIndex("wmir_workspace_sheet_row_unique").on(
      table.workspaceId,
      table.spreadsheetId,
      table.sheetId,
      table.rowNumber
    ),
    workItemUnique: uniqueIndex("wmir_work_item_unique").on(table.workItemId),
    workspaceUpdatedIdx: index("wmir_workspace_updated_idx").on(table.workspaceId, table.updatedAt),
    workspaceFk: foreignKey({
      name: "wmir_workspace_fk",
      columns: [table.workspaceId],
      foreignColumns: [workspaceWorkspaces.id],
    }).onDelete("cascade"),
    workspaceNovelFk: foreignKey({
      name: "wmir_workspace_novel_fk",
      columns: [table.workspaceNovelId],
      foreignColumns: [workspaceNovels.id],
    }).onDelete("cascade"),
    workItemFk: foreignKey({
      name: "wmir_work_item_fk",
      columns: [table.workItemId],
      foreignColumns: [workspaceEditorialWorkItems.id],
    }).onDelete("cascade"),
    syncedByFk: foreignKey({
      name: "wmir_synced_by_fk",
      columns: [table.lastSyncedByUserId],
      foreignColumns: [users.id],
    }),
  })
);

/** IPE-055-C durable source identity and immutable original snapshots. */
export const workspaceEditorialSources = mysqlTable(
  "workspaceEditorialSources",
  {
    id: int("id").autoincrement().primaryKey(),
    workItemId: int("workItemId").notNull(),
    sourceKind: mysqlEnum("sourceKind", ["google_doc", "uploaded_file"]).notNull(),
    sourceKey: varchar("sourceKey", { length: 255 }).notNull(),
    providerDocumentId: varchar("providerDocumentId", { length: 255 }),
    googleConnectionId: int("googleConnectionId"),
    mimeType: varchar("mimeType", { length: 160 }).notNull(),
    title: varchar("title", { length: 500 }).notNull(),
    status: mysqlEnum("status", ["active", "removed"]).default("active").notNull(),
    createdByUserId: int("createdByUserId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    itemSourceUnique: uniqueIndex("wes_item_source_unique").on(
      table.workItemId,
      table.sourceKind,
      table.sourceKey
    ),
    workItemIdx: index("wes_work_item_idx").on(table.workItemId, table.status),
    workItemFk: foreignKey({
      name: "wes_work_item_fk",
      columns: [table.workItemId],
      foreignColumns: [workspaceEditorialWorkItems.id],
    }).onDelete("cascade"),
    googleConnectionFk: foreignKey({
      name: "wes_google_connection_fk",
      columns: [table.googleConnectionId],
      foreignColumns: [workspaceGoogleConnections.id],
    }).onDelete("restrict"),
    createdByFk: foreignKey({
      name: "wes_created_by_fk",
      columns: [table.createdByUserId],
      foreignColumns: [users.id],
    }),
  })
);

export const workspaceEditorialSourceSnapshots = mysqlTable(
  "workspaceEditorialSourceSnapshots",
  {
    id: int("id").autoincrement().primaryKey(),
    sourceId: int("sourceId").notNull(),
    revisionKey: varchar("revisionKey", { length: 255 }).notNull(),
    sourceSha256: varchar("sourceSha256", { length: 64 }).notNull(),
    rawContentJson: mediumtext("rawContentJson").notNull(),
    byteLength: int("byteLength").notNull(),
    createdByUserId: int("createdByUserId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    sourceRevisionUnique: uniqueIndex("wess_source_revision_unique").on(
      table.sourceId,
      table.revisionKey
    ),
    sourceHashIdx: index("wess_source_hash_idx").on(
      table.sourceId,
      table.sourceSha256
    ),
    sourceCreatedIdx: index("wess_source_created_idx").on(
      table.sourceId,
      table.createdAt
    ),
    sourceFk: foreignKey({
      name: "wess_source_fk",
      columns: [table.sourceId],
      foreignColumns: [workspaceEditorialSources.id],
    }).onDelete("cascade"),
    createdByFk: foreignKey({
      name: "wess_created_by_fk",
      columns: [table.createdByUserId],
      foreignColumns: [users.id],
    }),
  })
);

export const workspaceEditorialDrafts = mysqlTable(
  "workspaceEditorialDrafts",
  {
    id: int("id").autoincrement().primaryKey(),
    workItemId: int("workItemId").notNull(),
    sourceSnapshotId: int("sourceSnapshotId").notNull(),
    parentDraftId: int("parentDraftId"),
    version: int("version").notNull(),
    origin: mysqlEnum("origin", ["source_import", "source_refresh", "manual"]).notNull(),
    transformCode: varchar("transformCode", { length: 100 }).notNull(),
    draftSha256: varchar("draftSha256", { length: 64 }).notNull(),
    presentationJson: text("presentationJson").notNull(),
    warningsJson: text("warningsJson").notNull(),
    createdByUserId: int("createdByUserId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    workItemVersionUnique: uniqueIndex("wed_work_item_version_unique").on(
      table.workItemId,
      table.version
    ),
    workItemCreatedIdx: index("wed_work_item_created_idx").on(
      table.workItemId,
      table.createdAt
    ),
    hashIdx: index("wed_hash_idx").on(table.draftSha256),
    workItemFk: foreignKey({
      name: "wed_work_item_fk",
      columns: [table.workItemId],
      foreignColumns: [workspaceEditorialWorkItems.id],
    }).onDelete("cascade"),
    sourceSnapshotFk: foreignKey({
      name: "wed_source_snapshot_fk",
      columns: [table.sourceSnapshotId],
      foreignColumns: [workspaceEditorialSourceSnapshots.id],
    }).onDelete("restrict"),
    createdByFk: foreignKey({
      name: "wed_created_by_fk",
      columns: [table.createdByUserId],
      foreignColumns: [users.id],
    }),
  })
);

export const workspaceEditorialDraftTabs = mysqlTable(
  "workspaceEditorialDraftTabs",
  {
    id: int("id").autoincrement().primaryKey(),
    draftId: int("draftId").notNull(),
    sourceTabId: varchar("sourceTabId", { length: 255 }).notNull(),
    tabOrder: int("tabOrder").notNull(),
    title: varchar("title", { length: 500 }).notNull(),
    fingerprintSequenceJson: mediumtext("fingerprintSequenceJson").notNull(),
    structuralSha256: varchar("structuralSha256", { length: 64 }).notNull(),
    chapterNumber: varchar("chapterNumber", { length: 100 }),
    chapterTitle: varchar("chapterTitle", { length: 500 }),
    warningsJson: text("warningsJson").notNull(),
  },
  table => ({
    draftTabUnique: uniqueIndex("wedt_draft_tab_unique").on(
      table.draftId,
      table.sourceTabId
    ),
    draftOrderUnique: uniqueIndex("wedt_draft_order_unique").on(
      table.draftId,
      table.tabOrder
    ),
    draftFk: foreignKey({
      name: "wedt_draft_fk",
      columns: [table.draftId],
      foreignColumns: [workspaceEditorialDrafts.id],
    }).onDelete("cascade"),
  })
);

export const workspaceEditorialDraftParagraphs = mysqlTable(
  "workspaceEditorialDraftParagraphs",
  {
    id: int("id").autoincrement().primaryKey(),
    draftTabId: int("draftTabId").notNull(),
    paragraphKey: varchar("paragraphKey", { length: 64 }).notNull(),
    sourceParagraphIndex: int("sourceParagraphIndex").notNull(),
    paragraphOrder: int("paragraphOrder").notNull(),
    text: mediumtext("text").notNull(),
    sourceParagraphFingerprint: varchar("sourceParagraphFingerprint", { length: 64 }).notNull(),
    sourceOccurrenceCount: int("sourceOccurrenceCount").notNull(),
    sourceOccurrenceOrdinal: int("sourceOccurrenceOrdinal").notNull(),
    paragraphFingerprint: varchar("paragraphFingerprint", { length: 64 }).notNull(),
    occurrenceCount: int("occurrenceCount").notNull(),
    occurrenceOrdinal: int("occurrenceOrdinal").notNull(),
  },
  table => ({
    draftOrderUnique: uniqueIndex("wedp_draft_order_unique").on(
      table.draftTabId,
      table.paragraphOrder
    ),
    draftParagraphKeyUnique: uniqueIndex("wedp_draft_paragraph_key_unique").on(
      table.draftTabId,
      table.paragraphKey
    ),
    draftTabFk: foreignKey({
      name: "wedp_draft_tab_fk",
      columns: [table.draftTabId],
      foreignColumns: [workspaceEditorialDraftTabs.id],
    }).onDelete("cascade"),
  })
);

export const workspaceEditorialDraftTransforms = mysqlTable(
  "workspaceEditorialDraftTransforms",
  {
    id: int("id").autoincrement().primaryKey(),
    draftId: int("draftId").notNull(),
    parentDraftId: int("parentDraftId"),
    transformCode: varchar("transformCode", { length: 100 }).notNull(),
    beforeSha256: varchar("beforeSha256", { length: 64 }),
    afterSha256: varchar("afterSha256", { length: 64 }).notNull(),
    detailsJson: text("detailsJson").notNull(),
    actorUserId: int("actorUserId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    draftUnique: uniqueIndex("wedx_draft_unique").on(table.draftId),
    draftFk: foreignKey({
      name: "wedx_draft_fk",
      columns: [table.draftId],
      foreignColumns: [workspaceEditorialDrafts.id],
    }).onDelete("cascade"),
    actorFk: foreignKey({
      name: "wedx_actor_fk",
      columns: [table.actorUserId],
      foreignColumns: [users.id],
    }),
  })
);

/** IPE-055-E manual Workspace editor audit/idempotency events. */
export const workspaceEditorialDraftEditEvents = mysqlTable(
  "workspaceEditorialDraftEditEvents",
  {
    id: int("id").autoincrement().primaryKey(),
    workItemId: int("workItemId").notNull(),
    fromDraftId: int("fromDraftId").notNull(),
    toDraftId: int("toDraftId").notNull(),
    editKind: mysqlEnum("editKind", [
      "replace_sentence",
      "replace_range",
      "replace_paragraph",
      "replace_tab",
      "bulk_cleanup",
      "undo",
    ]).notNull(),
    paragraphKey: varchar("paragraphKey", { length: 64 }),
    findingKey: varchar("findingKey", { length: 64 }),
    startOffset: int("startOffset"),
    endOffset: int("endOffset"),
    expectedTextSha256: varchar("expectedTextSha256", { length: 64 }).notNull(),
    replacementTextSha256: varchar("replacementTextSha256", { length: 64 }).notNull(),
    payloadSha256: varchar("payloadSha256", { length: 64 }).notNull(),
    idempotencyKey: varchar("idempotencyKey", { length: 255 }).notNull(),
    actorUserId: int("actorUserId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    itemIdempotencyUnique: uniqueIndex("wede_item_idempotency_unique").on(
      table.workItemId,
      table.idempotencyKey
    ),
    itemCreatedIdx: index("wede_item_created_idx").on(
      table.workItemId,
      table.createdAt
    ),
    toDraftUnique: uniqueIndex("wede_to_draft_unique").on(table.toDraftId),
    workItemFk: foreignKey({
      name: "wede_work_item_fk",
      columns: [table.workItemId],
      foreignColumns: [workspaceEditorialWorkItems.id],
    }).onDelete("cascade"),
    fromDraftFk: foreignKey({
      name: "wede_from_draft_fk",
      columns: [table.fromDraftId],
      foreignColumns: [workspaceEditorialDrafts.id],
    }).onDelete("cascade"),
    toDraftFk: foreignKey({
      name: "wede_to_draft_fk",
      columns: [table.toDraftId],
      foreignColumns: [workspaceEditorialDrafts.id],
    }).onDelete("cascade"),
    actorFk: foreignKey({
      name: "wede_actor_fk",
      columns: [table.actorUserId],
      foreignColumns: [users.id],
    }),
  })
);

/** IPE-055-F exact-Draft approval evidence. */
export const workspaceEditorialDraftApprovals = mysqlTable(
  "workspaceEditorialDraftApprovals",
  {
    id: int("id").autoincrement().primaryKey(),
    workItemId: int("workItemId").notNull(),
    draftId: int("draftId").notNull(),
    draftVersion: int("draftVersion").notNull(),
    approvedDraftSha256: varchar("approvedDraftSha256", { length: 64 }).notNull(),
    checkerRunId: int("checkerRunId").notNull(),
    qcEvidenceSha256: varchar("qcEvidenceSha256", { length: 64 }).notNull(),
    payloadSha256: varchar("payloadSha256", { length: 64 }).notNull(),
    idempotencyKey: varchar("idempotencyKey", { length: 255 }).notNull(),
    approvedByUserId: int("approvedByUserId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    itemIdempotencyUnique: uniqueIndex("weda_item_idempotency_unique").on(
      table.workItemId,
      table.idempotencyKey
    ),
    itemDraftIdx: index("weda_item_draft_idx").on(
      table.workItemId,
      table.draftId,
      table.createdAt
    ),
    workItemFk: foreignKey({
      name: "weda_work_item_fk",
      columns: [table.workItemId],
      foreignColumns: [workspaceEditorialWorkItems.id],
    }).onDelete("cascade"),
    draftFk: foreignKey({
      name: "weda_draft_fk",
      columns: [table.draftId],
      foreignColumns: [workspaceEditorialDrafts.id],
    }).onDelete("cascade"),
    checkerRunFk: foreignKey({
      name: "weda_checker_run_fk",
      columns: [table.checkerRunId],
      foreignColumns: [workspaceEditorialCheckerRuns.id],
    }).onDelete("cascade"),
    approvedByFk: foreignKey({
      name: "weda_approved_by_fk",
      columns: [table.approvedByUserId],
      foreignColumns: [users.id],
    }),
  })
);

/** IPE-055-F immutable Episode staging events; the Episode itself stays unpublished. */
export const workspaceEditorialEpisodeStages = mysqlTable(
  "workspaceEditorialEpisodeStages",
  {
    id: int("id").autoincrement().primaryKey(),
    workItemId: int("workItemId").notNull(),
    approvalId: int("approvalId").notNull(),
    draftId: int("draftId").notNull(),
    stagedDraftSha256: varchar("stagedDraftSha256", { length: 64 }).notNull(),
    qcEvidenceSha256: varchar("qcEvidenceSha256", { length: 64 }).notNull(),
    episodeId: int("episodeId").notNull(),
    novelId: int("novelId").notNull(),
    episodeNumber: varchar("episodeNumber", { length: 100 }).notNull(),
    episodeTitle: varchar("episodeTitle", { length: 500 }).notNull(),
    stageContract: varchar("stageContract", { length: 100 }),
    saleMode: mysqlEnum("saleMode", ["chapter", "package"]),
    price: decimal("price", { precision: 10, scale: 2 }),
    isFree: boolean("isFree"),
    contentSha256: varchar("contentSha256", { length: 64 }).notNull(),
    episodeStateSha256: varchar("episodeStateSha256", { length: 64 }).notNull(),
    payloadSha256: varchar("payloadSha256", { length: 64 }).notNull(),
    idempotencyKey: varchar("idempotencyKey", { length: 255 }).notNull(),
    stagedByUserId: int("stagedByUserId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    itemIdempotencyUnique: uniqueIndex("wees_item_idempotency_unique").on(
      table.workItemId,
      table.idempotencyKey
    ),
    approvalEpisodeUnique: uniqueIndex("wees_approval_episode_unique").on(
      table.approvalId,
      table.episodeNumber
    ),
    itemCreatedIdx: index("wees_item_created_idx").on(
      table.workItemId,
      table.createdAt
    ),
    episodeIdx: index("wees_episode_idx").on(table.episodeId, table.createdAt),
    workItemFk: foreignKey({
      name: "wees_work_item_fk",
      columns: [table.workItemId],
      foreignColumns: [workspaceEditorialWorkItems.id],
    }).onDelete("cascade"),
    approvalFk: foreignKey({
      name: "wees_approval_fk",
      columns: [table.approvalId],
      foreignColumns: [workspaceEditorialDraftApprovals.id],
    }).onDelete("cascade"),
    draftFk: foreignKey({
      name: "wees_draft_fk",
      columns: [table.draftId],
      foreignColumns: [workspaceEditorialDrafts.id],
    }).onDelete("cascade"),
    episodeFk: foreignKey({
      name: "wees_episode_fk",
      columns: [table.episodeId],
      foreignColumns: [episodes.id],
    }),
    novelFk: foreignKey({
      name: "wees_novel_fk",
      columns: [table.novelId],
      foreignColumns: [novels.id],
    }),
    stagedByFk: foreignKey({
      name: "wees_staged_by_fk",
      columns: [table.stagedByUserId],
      foreignColumns: [users.id],
    }),
  })
);

/** IPE-055-D deterministic foreign-word checker over Workspace editorial drafts. */
export const workspaceEditorialCheckerAllowWords = mysqlTable(
  "workspaceEditorialCheckerAllowWords",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceId: int("workspaceId").notNull(),
    normalizedWord: varchar("normalizedWord", { length: 500 }).notNull(),
    displayWord: varchar("displayWord", { length: 500 }).notNull(),
    status: mysqlEnum("status", ["active", "removed"]).default("active").notNull(),
    createdByUserId: int("createdByUserId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    workspaceWordUnique: uniqueIndex("wecaw_workspace_word_unique").on(
      table.workspaceId,
      table.normalizedWord
    ),
    workspaceStatusIdx: index("wecaw_workspace_status_idx").on(
      table.workspaceId,
      table.status
    ),
    workspaceFk: foreignKey({
      name: "wecaw_workspace_fk",
      columns: [table.workspaceId],
      foreignColumns: [workspaceWorkspaces.id],
    }).onDelete("cascade"),
    createdByFk: foreignKey({
      name: "wecaw_created_by_fk",
      columns: [table.createdByUserId],
      foreignColumns: [users.id],
    }),
  })
);

export const workspaceEditorialCheckerRuns = mysqlTable(
  "workspaceEditorialCheckerRuns",
  {
    id: int("id").autoincrement().primaryKey(),
    workItemId: int("workItemId").notNull(),
    draftId: int("draftId").notNull(),
    engineVersion: varchar("engineVersion", { length: 120 }).notNull(),
    allowListSha256: varchar("allowListSha256", { length: 64 }).notNull(),
    idempotencyKey: varchar("idempotencyKey", { length: 255 }).notNull(),
    status: mysqlEnum("status", ["passed", "failed"]).notNull(),
    findingCount: int("findingCount").notNull(),
    tabCount: int("tabCount").default(0).notNull(),
    expectedTabCount: int("expectedTabCount"),
    anomalyCount: int("anomalyCount").default(0).notNull(),
    blockingAnomalyCount: int("blockingAnomalyCount").default(0).notNull(),
    createdByUserId: int("createdByUserId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    idempotencyUnique: uniqueIndex("wecr_idempotency_unique").on(
      table.idempotencyKey
    ),
    workItemCreatedIdx: index("wecr_work_item_created_idx").on(
      table.workItemId,
      table.createdAt
    ),
    draftIdx: index("wecr_draft_idx").on(table.draftId),
    workItemFk: foreignKey({
      name: "wecr_work_item_fk",
      columns: [table.workItemId],
      foreignColumns: [workspaceEditorialWorkItems.id],
    }).onDelete("cascade"),
    draftFk: foreignKey({
      name: "wecr_draft_fk",
      columns: [table.draftId],
      foreignColumns: [workspaceEditorialDrafts.id],
    }).onDelete("cascade"),
    createdByFk: foreignKey({
      name: "wecr_created_by_fk",
      columns: [table.createdByUserId],
      foreignColumns: [users.id],
    }),
  })
);

export const workspaceEditorialCheckerFindings = mysqlTable(
  "workspaceEditorialCheckerFindings",
  {
    id: int("id").autoincrement().primaryKey(),
    runId: int("runId").notNull(),
    findingKey: varchar("findingKey", { length: 64 }).notNull(),
    ruleKey: varchar("ruleKey", { length: 80 }).notNull(),
    severity: mysqlEnum("severity", ["info", "warning", "error"]).notNull(),
    sourceTabId: varchar("sourceTabId", { length: 255 }).notNull(),
    tabTitle: varchar("tabTitle", { length: 500 }).notNull(),
    paragraphKey: varchar("paragraphKey", { length: 64 }).notNull(),
    paragraphOrder: int("paragraphOrder").notNull(),
    paragraphFingerprint: varchar("paragraphFingerprint", { length: 64 }).notNull(),
    offsetEncoding: varchar("offsetEncoding", { length: 16 }).notNull(),
    startOffset: int("startOffset").notNull(),
    endOffset: int("endOffset").notNull(),
    token: mediumtext("token").notNull(),
    normalizedToken: mediumtext("normalizedToken").notNull(),
    sentenceStartOffset: int("sentenceStartOffset").notNull(),
    sentenceEndOffset: int("sentenceEndOffset").notNull(),
    sentenceText: mediumtext("sentenceText").notNull(),
    contextText: mediumtext("contextText").notNull(),
    message: text("message").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    runFindingUnique: uniqueIndex("wecf_run_finding_unique").on(
      table.runId,
      table.findingKey
    ),
    runParagraphIdx: index("wecf_run_paragraph_idx").on(
      table.runId,
      table.paragraphKey,
      table.startOffset
    ),
    runFk: foreignKey({
      name: "wecf_run_fk",
      columns: [table.runId],
      foreignColumns: [workspaceEditorialCheckerRuns.id],
    }).onDelete("cascade"),
  })
);

export const workspaceEditorialCheckerAnomalies = mysqlTable(
  "workspaceEditorialCheckerAnomalies",
  {
    id: int("id").autoincrement().primaryKey(),
    runId: int("runId").notNull(),
    anomalyKey: varchar("anomalyKey", { length: 64 }).notNull(),
    anomalyType: varchar("anomalyType", { length: 80 }).notNull(),
    severity: mysqlEnum("severity", ["warning", "error"]).notNull(),
    sourceTabId: varchar("sourceTabId", { length: 255 }),
    tabTitle: varchar("tabTitle", { length: 500 }),
    chapterNumber: varchar("chapterNumber", { length: 100 }),
    relatedSourceTabIdsJson: text("relatedSourceTabIdsJson").notNull(),
    message: text("message").notNull(),
    detailsJson: text("detailsJson").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    runAnomalyUnique: uniqueIndex("weca_run_anomaly_unique").on(
      table.runId,
      table.anomalyKey
    ),
    runTypeIdx: index("weca_run_type_idx").on(
      table.runId,
      table.anomalyType
    ),
    runFk: foreignKey({
      name: "weca_run_fk",
      columns: [table.runId],
      foreignColumns: [workspaceEditorialCheckerRuns.id],
    }).onDelete("cascade"),
  })
);

export const workspaceEditorialStructuralConfirmations = mysqlTable(
  "workspaceEditorialStructuralConfirmations",
  {
    id: int("id").autoincrement().primaryKey(),
    workItemId: int("workItemId").notNull(),
    draftId: int("draftId").notNull(),
    anomalyKey: varchar("anomalyKey", { length: 64 }).notNull(),
    anomalyType: varchar("anomalyType", { length: 80 }).notNull(),
    sourceTabId: varchar("sourceTabId", { length: 255 }).notNull(),
    status: mysqlEnum("status", ["confirmed", "revoked"]).default("confirmed").notNull(),
    actorUserId: int("actorUserId").notNull(),
    version: int("version").default(1).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    itemDraftAnomalyUnique: uniqueIndex("wesc_item_draft_anomaly_unique").on(
      table.workItemId,
      table.draftId,
      table.anomalyKey
    ),
    itemDraftStatusIdx: index("wesc_item_draft_status_idx").on(
      table.workItemId,
      table.draftId,
      table.status
    ),
    workItemFk: foreignKey({
      name: "wesc_work_item_fk",
      columns: [table.workItemId],
      foreignColumns: [workspaceEditorialWorkItems.id],
    }).onDelete("cascade"),
    draftFk: foreignKey({
      name: "wesc_draft_fk",
      columns: [table.draftId],
      foreignColumns: [workspaceEditorialDrafts.id],
    }).onDelete("cascade"),
    actorFk: foreignKey({
      name: "wesc_actor_fk",
      columns: [table.actorUserId],
      foreignColumns: [users.id],
    }),
  })
);

export const workspaceEditorialCheckerFindingStates = mysqlTable(
  "workspaceEditorialCheckerFindingStates",
  {
    id: int("id").autoincrement().primaryKey(),
    workItemId: int("workItemId").notNull(),
    findingKey: varchar("findingKey", { length: 64 }).notNull(),
    disposition: mysqlEnum("disposition", [
      "open",
      "accepted",
      "fixed",
      "ignored",
    ]).default("open").notNull(),
    note: text("note").notNull(),
    actorUserId: int("actorUserId").notNull(),
    version: int("version").default(1).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    itemFindingUnique: uniqueIndex("wecfs_item_finding_unique").on(
      table.workItemId,
      table.findingKey
    ),
    itemDispositionIdx: index("wecfs_item_disposition_idx").on(
      table.workItemId,
      table.disposition
    ),
    workItemFk: foreignKey({
      name: "wecfs_work_item_fk",
      columns: [table.workItemId],
      foreignColumns: [workspaceEditorialWorkItems.id],
    }).onDelete("cascade"),
    actorFk: foreignKey({
      name: "wecfs_actor_fk",
      columns: [table.actorUserId],
      foreignColumns: [users.id],
    }),
  })
);

export const workspaceEditorialCheckerResolutionEvents = mysqlTable(
  "workspaceEditorialCheckerResolutionEvents",
  {
    id: int("id").autoincrement().primaryKey(),
    workItemId: int("workItemId").notNull(),
    findingKey: varchar("findingKey", { length: 64 }).notNull(),
    fromDisposition: mysqlEnum("fromDisposition", [
      "open",
      "accepted",
      "fixed",
      "ignored",
    ]),
    toDisposition: mysqlEnum("toDisposition", [
      "open",
      "accepted",
      "fixed",
      "ignored",
    ]).notNull(),
    note: text("note").notNull(),
    actorUserId: int("actorUserId").notNull(),
    idempotencyKey: varchar("idempotencyKey", { length: 255 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    itemIdempotencyUnique: uniqueIndex("wecre_item_idempotency_unique").on(
      table.workItemId,
      table.idempotencyKey
    ),
    itemCreatedIdx: index("wecre_item_created_idx").on(
      table.workItemId,
      table.createdAt
    ),
    workItemFk: foreignKey({
      name: "wecre_work_item_fk",
      columns: [table.workItemId],
      foreignColumns: [workspaceEditorialWorkItems.id],
    }).onDelete("cascade"),
    actorFk: foreignKey({
      name: "wecre_actor_fk",
      columns: [table.actorUserId],
      foreignColumns: [users.id],
    }),
  })
);

/** Immutable M03 Checker configuration versions. */
export const workspaceCheckerRuleSets = mysqlTable(
  "workspaceCheckerRuleSets",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceId: int("workspaceId").notNull(),
    name: varchar("name", { length: 160 }).notNull(),
    versionNo: int("versionNo").notNull(),
    contentSha256: varchar("contentSha256", { length: 64 }).notNull(),
    engineVersion: varchar("engineVersion", { length: 120 }).notNull(),
    rulesJson: text("rulesJson").notNull(),
    status: mysqlEnum("status", ["published", "retired"]).default("published").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    workspaceNameVersionUnique: uniqueIndex("wcrs_workspace_name_version_unique").on(table.workspaceId, table.name, table.versionNo),
    workspaceHashUnique: uniqueIndex("wcrs_workspace_hash_unique").on(table.workspaceId, table.contentSha256),
    workspaceFk: foreignKey({
      name: "wcrs_workspace_fk",
      columns: [table.workspaceId],
      foreignColumns: [workspaceWorkspaces.id],
    }).onDelete("cascade"),
  })
);

export const workspaceCheckerRuns = mysqlTable(
  "workspaceCheckerRuns",
  {
    id: int("id").autoincrement().primaryKey(),
    snapshotId: int("snapshotId").notNull(),
    ruleSetId: int("ruleSetId").notNull(),
    engineVersion: varchar("engineVersion", { length: 120 }).notNull(),
    status: mysqlEnum("status", ["queued", "running", "passed", "failed", "cancelled"]).default("queued").notNull(),
    idempotencyKey: varchar("idempotencyKey", { length: 255 }).notNull(),
    leaseOwner: varchar("leaseOwner", { length: 255 }),
    leaseExpiresAt: timestamp("leaseExpiresAt"),
    version: int("version").default(1).notNull(),
    startedAt: timestamp("startedAt"),
    finishedAt: timestamp("finishedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    snapshotRuleEngineUnique: uniqueIndex("wcr_snapshot_rule_engine_unique").on(table.snapshotId, table.ruleSetId, table.engineVersion),
    idempotencyUnique: uniqueIndex("wcr_idempotency_unique").on(table.idempotencyKey),
    claimIdx: index("wcr_claim_idx").on(table.status, table.leaseExpiresAt),
    snapshotFk: foreignKey({
      name: "wcr_snapshot_fk",
      columns: [table.snapshotId],
      foreignColumns: [workspaceDocumentSnapshots.id],
    }).onDelete("cascade"),
    ruleSetFk: foreignKey({
      name: "wcr_rule_set_fk",
      columns: [table.ruleSetId],
      foreignColumns: [workspaceCheckerRuleSets.id],
    }),
  })
);

export const workspaceCheckerFindings = mysqlTable(
  "workspaceCheckerFindings",
  {
    id: int("id").autoincrement().primaryKey(),
    runId: int("runId").notNull(),
    ruleKey: varchar("ruleKey", { length: 160 }).notNull(),
    severity: mysqlEnum("severity", ["info", "warning", "error"]).notNull(),
    locationKey: varchar("locationKey", { length: 255 }).notNull(),
    excerptSha256: varchar("excerptSha256", { length: 64 }).notNull(),
    message: text("message").notNull(),
    disposition: mysqlEnum("disposition", ["open", "accepted", "fixed", "ignored"]).default("open").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    findingUnique: uniqueIndex("wcf_run_rule_location_excerpt_unique").on(table.runId, table.ruleKey, table.locationKey, table.excerptSha256),
    runSeverityIdx: index("wcf_run_severity_idx").on(table.runId, table.severity),
    runFk: foreignKey({
      name: "wcf_run_fk",
      columns: [table.runId],
      foreignColumns: [workspaceCheckerRuns.id],
    }).onDelete("cascade"),
  })
);

/** M04 durable AI work request. Provider execution is intentionally outside this table/service boundary. */
export const workspaceAiJobs = mysqlTable(
  "workspaceAiJobs",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceId: int("workspaceId").notNull(),
    snapshotId: int("snapshotId").notNull(),
    operation: varchar("operation", { length: 120 }).notNull(),
    promptVersion: varchar("promptVersion", { length: 120 }).notNull(),
    modelPolicyVersion: varchar("modelPolicyVersion", { length: 120 }).notNull(),
    priority: int("priority").default(0).notNull(),
    status: mysqlEnum("status", ["queued", "claimed", "running", "succeeded", "failed", "cancelled"]).default("queued").notNull(),
    idempotencyKey: varchar("idempotencyKey", { length: 255 }).notNull(),
    version: int("version").default(1).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    workspaceIdempotencyUnique: uniqueIndex("waj_workspace_idempotency_unique").on(table.workspaceId, table.idempotencyKey),
    claimIdx: index("waj_claim_idx").on(table.status, table.priority, table.createdAt),
    workspaceFk: foreignKey({
      name: "waj_workspace_fk",
      columns: [table.workspaceId],
      foreignColumns: [workspaceWorkspaces.id],
    }).onDelete("cascade"),
    snapshotFk: foreignKey({
      name: "waj_snapshot_fk",
      columns: [table.snapshotId],
      foreignColumns: [workspaceDocumentSnapshots.id],
    }).onDelete("cascade"),
  })
);

/** M04 immutable attempt history. Retry/reclaim always creates a new row. */
export const workspaceAiJobAttempts = mysqlTable(
  "workspaceAiJobAttempts",
  {
    id: int("id").autoincrement().primaryKey(),
    jobId: int("jobId").notNull(),
    attemptNo: int("attemptNo").notNull(),
    leaseOwner: varchar("leaseOwner", { length: 255 }).notNull(),
    leaseExpiresAt: timestamp("leaseExpiresAt").notNull(),
    providerRequestId: varchar("providerRequestId", { length: 255 }),
    status: mysqlEnum("status", ["claimed", "running", "succeeded", "failed", "abandoned"]).default("claimed").notNull(),
    errorClass: varchar("errorClass", { length: 160 }),
    version: int("version").default(1).notNull(),
    startedAt: timestamp("startedAt"),
    finishedAt: timestamp("finishedAt"),
  },
  table => ({
    jobAttemptUnique: uniqueIndex("waja_job_attempt_unique").on(table.jobId, table.attemptNo),
    statusLeaseIdx: index("waja_status_lease_idx").on(table.status, table.leaseExpiresAt),
    providerRequestIdx: index("waja_provider_request_idx").on(table.providerRequestId),
    jobFk: foreignKey({
      name: "waja_job_fk",
      columns: [table.jobId],
      foreignColumns: [workspaceAiJobs.id],
    }).onDelete("cascade"),
  })
);

/** M04 immutable generated-output reference. Raw generated content is not stored here. */
export const workspaceAiArtifacts = mysqlTable(
  "workspaceAiArtifacts",
  {
    id: int("id").autoincrement().primaryKey(),
    attemptId: int("attemptId").notNull(),
    artifactType: varchar("artifactType", { length: 120 }).notNull(),
    contentObjectKey: varchar("contentObjectKey", { length: 500 }).notNull(),
    contentSha256: varchar("contentSha256", { length: 64 }).notNull(),
    moderationStatus: mysqlEnum("moderationStatus", ["pending", "accepted", "rejected"]).default("pending").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    attemptArtifactHashUnique: uniqueIndex("waa_attempt_type_hash_unique").on(table.attemptId, table.artifactType, table.contentSha256),
    contentHashIdx: index("waa_content_hash_idx").on(table.contentSha256),
    attemptFk: foreignKey({
      name: "waa_attempt_fk",
      columns: [table.attemptId],
      foreignColumns: [workspaceAiJobAttempts.id],
    }).onDelete("cascade"),
  })
);

/** M05 publication destination metadata. M05-A never writes the target. */
export const workspacePublishingDestinations = mysqlTable(
  "workspacePublishingDestinations",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceNovelId: int("workspaceNovelId").notNull(),
    targetType: varchar("targetType", { length: 80 }).notNull(),
    targetId: int("targetId").notNull(),
    status: mysqlEnum("status", ["active", "paused", "revoked"]).default("active").notNull(),
    policyVersion: varchar("policyVersion", { length: 120 }).notNull(),
    version: int("version").default(1).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    novelTargetUnique: uniqueIndex("wpd_novel_target_unique").on(table.workspaceNovelId, table.targetType, table.targetId),
    statusIdx: index("wpd_status_idx").on(table.status),
    workspaceNovelFk: foreignKey({ name: "wpd_workspace_novel_fk", columns: [table.workspaceNovelId], foreignColumns: [workspaceNovels.id] }).onDelete("cascade"),
  })
);

/** M05 durable publish planning/reconciliation run. M05-A stops before publishing. */
export const workspacePublishRuns = mysqlTable(
  "workspacePublishRuns",
  {
    id: int("id").autoincrement().primaryKey(),
    destinationId: int("destinationId").notNull(),
    snapshotId: int("snapshotId").notNull(),
    checkerRunId: int("checkerRunId"),
    status: mysqlEnum("status", ["draft", "validating", "ready", "publishing", "published", "partially_failed", "failed", "cancelled"]).default("draft").notNull(),
    idempotencyKey: varchar("idempotencyKey", { length: 255 }).notNull(),
    expectedLastPublishedSha256: varchar("expectedLastPublishedSha256", { length: 64 }),
    version: int("version").default(1).notNull(),
    requestedByUserId: int("requestedByUserId"),
    startedAt: timestamp("startedAt"),
    finishedAt: timestamp("finishedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    destinationIdempotencyUnique: uniqueIndex("wpr_destination_idempotency_unique").on(table.destinationId, table.idempotencyKey),
    statusStartedIdx: index("wpr_status_started_idx").on(table.status, table.startedAt),
    destinationFk: foreignKey({ name: "wpr_destination_fk", columns: [table.destinationId], foreignColumns: [workspacePublishingDestinations.id] }).onDelete("cascade"),
    snapshotFk: foreignKey({ name: "wpr_snapshot_fk", columns: [table.snapshotId], foreignColumns: [workspaceDocumentSnapshots.id] }),
    checkerRunFk: foreignKey({ name: "wpr_checker_run_fk", columns: [table.checkerRunId], foreignColumns: [workspaceCheckerRuns.id] }),
    requestedByFk: foreignKey({ name: "wpr_requested_by_fk", columns: [table.requestedByUserId], foreignColumns: [users.id] }),
  })
);

/** M05 per-item reconciliation metadata. Successful items are immutable retry exclusions. */
export const workspacePublishItems = mysqlTable(
  "workspacePublishItems",
  {
    id: int("id").autoincrement().primaryKey(),
    runId: int("runId").notNull(),
    itemKey: varchar("itemKey", { length: 255 }).notNull(),
    episodeId: int("episodeId"),
    sourceSha256: varchar("sourceSha256", { length: 64 }).notNull(),
    status: mysqlEnum("status", ["pending", "publishing", "published", "failed", "skipped"]).default("pending").notNull(),
    providerReceipt: varchar("providerReceipt", { length: 500 }),
    errorClass: varchar("errorClass", { length: 160 }),
    version: int("version").default(1).notNull(),
    finishedAt: timestamp("finishedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    runItemUnique: uniqueIndex("wpi_run_item_unique").on(table.runId, table.itemKey),
    runEpisodeSourceUnique: uniqueIndex("wpi_run_episode_source_unique").on(table.runId, table.episodeId, table.sourceSha256),
    statusIdx: index("wpi_status_idx").on(table.status),
    runFk: foreignKey({ name: "wpi_run_fk", columns: [table.runId], foreignColumns: [workspacePublishRuns.id] }).onDelete("cascade"),
    episodeFk: foreignKey({ name: "wpi_episode_fk", columns: [table.episodeId], foreignColumns: [episodes.id] }).onDelete("set null"),
  })
);

/** M05 outbox contract only. M05-A creates no outbox delivery rows. */
export const workspaceOutbox = mysqlTable(
  "workspaceOutbox",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceId: int("workspaceId").notNull(),
    publishRunId: int("publishRunId").notNull(),
    eventType: varchar("eventType", { length: 120 }).notNull(),
    payloadObjectKey: varchar("payloadObjectKey", { length: 500 }).notNull(),
    idempotencyKey: varchar("idempotencyKey", { length: 255 }).notNull(),
    ownershipEpoch: int("ownershipEpoch"),
    status: mysqlEnum("status", ["pending", "claimed", "delivered", "failed", "dead_letter"]).default("pending").notNull(),
    attempts: int("attempts").default(0).notNull(),
    leaseOwner: varchar("leaseOwner", { length: 255 }),
    leaseExpiresAt: timestamp("leaseExpiresAt"),
    availableAt: timestamp("availableAt").defaultNow().notNull(),
    deliveredAt: timestamp("deliveredAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    eventIdempotencyUnique: uniqueIndex("wo_event_idempotency_unique").on(table.eventType, table.idempotencyKey),
    claimIdx: index("wo_claim_idx").on(table.status, table.availableAt, table.leaseExpiresAt),
    workspaceFk: foreignKey({ name: "wo_workspace_fk", columns: [table.workspaceId], foreignColumns: [workspaceWorkspaces.id] }).onDelete("cascade"),
    publishRunFk: foreignKey({ name: "wo_publish_run_fk", columns: [table.publishRunId], foreignColumns: [workspacePublishRuns.id] }).onDelete("cascade"),
  })
);

export const workspacePublishOwnershipTransitions = mysqlTable(
  "workspacePublishOwnershipTransitions",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceId: int("workspaceId").notNull(),
    workspaceNovelId: int("workspaceNovelId").notNull(),
    publishRunId: int("publishRunId").notNull(),
    direction: mysqlEnum("direction", ["cutover", "rollback"]).notNull(),
    fromOwner: mysqlEnum("fromOwner", ["sheets", "workspace"]).notNull(),
    toOwner: mysqlEnum("toOwner", ["sheets", "workspace"]).notNull(),
    fromEpoch: int("fromEpoch").notNull(),
    toEpoch: int("toEpoch").notNull(),
    fromVersion: int("fromVersion").notNull(),
    toVersion: int("toVersion").notNull(),
    readinessDigest: varchar("readinessDigest", { length: 64 }).notNull(),
    idempotencyKey: varchar("idempotencyKey", { length: 64 }).notNull(),
    actorUserId: int("actorUserId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    idempotencyUnique: uniqueIndex("wpot_idempotency_unique").on(table.workspaceNovelId, table.idempotencyKey),
    workspaceNovelCreatedIdx: index("wpot_workspace_novel_created_idx").on(table.workspaceNovelId, table.createdAt),
    workspaceFk: foreignKey({ name: "wpot_workspace_fk", columns: [table.workspaceId], foreignColumns: [workspaceWorkspaces.id] }).onDelete("cascade"),
    workspaceNovelFk: foreignKey({ name: "wpot_workspace_novel_fk", columns: [table.workspaceNovelId], foreignColumns: [workspaceNovels.id] }).onDelete("cascade"),
    publishRunFk: foreignKey({ name: "wpot_publish_run_fk", columns: [table.publishRunId], foreignColumns: [workspacePublishRuns.id] }).onDelete("cascade"),
    actorFk: foreignKey({ name: "wpot_actor_fk", columns: [table.actorUserId], foreignColumns: [users.id] }),
  })
);

export const workspaceAuditEvents = mysqlTable(
  "workspaceAuditEvents",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceId: int("workspaceId").notNull(),
    actorUserId: int("actorUserId"),
    eventType: varchar("eventType", { length: 120 }).notNull(),
    entityType: varchar("entityType", { length: 120 }).notNull(),
    entityId: varchar("entityId", { length: 255 }).notNull(),
    correlationId: varchar("correlationId", { length: 255 }).notNull(),
    metadataJson: text("metadataJson").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    workspaceCreatedIdx: index("wae_workspace_created_idx").on(
      table.workspaceId,
      table.createdAt
    ),
    entityCreatedIdx: index("wae_entity_created_idx").on(
      table.entityType,
      table.entityId,
      table.createdAt
    ),
    correlationIdx: index("wae_correlation_idx").on(table.correlationId),
    workspaceFk: foreignKey({
      name: "wae_workspace_fk",
      columns: [table.workspaceId],
      foreignColumns: [workspaceWorkspaces.id],
    }).onDelete("cascade"),
    actorFk: foreignKey({
      name: "wae_actor_fk",
      columns: [table.actorUserId],
      foreignColumns: [users.id],
    }),
  })
);

export type WorkspaceWorkspace = typeof workspaceWorkspaces.$inferSelect;
export type WorkspaceMember = typeof workspaceMembers.$inferSelect;
export type WorkspaceNovel = typeof workspaceNovels.$inferSelect;
export type WorkspaceMasterIntakeRow = typeof workspaceMasterIntakeRows.$inferSelect;
export type WorkspaceReadOnlyBinding = typeof workspaceReadOnlyBindings.$inferSelect;
export type WorkspaceMigrationRegistryEntry = typeof workspaceMigrationRegistry.$inferSelect;
export type WorkspaceDocumentFingerprint = typeof workspaceDocumentFingerprints.$inferSelect;

// ---------------------------------------------------------------------------
// IPE-PLUGIN-001B - OAuth 2.1 + MCP foundation (read-only identity slice).
//
// Isolated plugin namespace (server/plugin/): an OAuth 2.1 Authorization
// Code + PKCE authorization server that binds external plugin clients
// (e.g. ChatGPT/MCP connectors) to an existing ipenovel users.id, plus the
// append-only audit trail for every plugin security decision. Deliberately
// SEPARATE from both the sign-in OAuth tables (authIdentities - how a HUMAN
// logs in) and the Workspace Google Docs connection tables
// (workspaceGoogleConnections - which store encrypted Google refresh
// tokens): plugin access/refresh tokens are random opaque credentials
// stored ONLY as sha256 hashes (never recoverable, nothing to encrypt),
// so no cipher/keyVersion machinery is needed here.
// ---------------------------------------------------------------------------

/** A registered confidential plugin client (e.g. a ChatGPT MCP connector). */
export const pluginOAuthClients = mysqlTable(
  "pluginOAuthClients",
  {
    id: int("id").autoincrement().primaryKey(),
    clientId: varchar("clientId", { length: 64 }).notNull(),
    // sha256 hex of the client secret - the secret itself is shown once at
    // registration time and never stored.
    clientSecretHash: varchar("clientSecretHash", { length: 64 }).notNull(),
    name: varchar("name", { length: 255 }).notNull(),
    // JSON array of exact redirect URIs - every authorize request must
    // byte-match one entry (no prefix/wildcard matching, ever).
    redirectUris: text("redirectUris").notNull(),
    // Space-separated scope allowlist this client may ever request
    // (intersection with the server-wide scope registry is enforced at
    // authorize time).
    allowedScopes: text("allowedScopes").notNull(),
    status: mysqlEnum("status", ["active", "disabled"]).default("active").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    clientIdUnique: uniqueIndex("poc_client_id_unique").on(table.clientId),
  })
);

/** One in-progress authorize request (state-bound, single-use, ~10 min TTL). */
export const pluginOAuthConsentAttempts = mysqlTable(
  "pluginOAuthConsentAttempts",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    // sha256 of the OAuth `state` value - the raw value only ever lives in
    // the redirect URL and the consent form, never at rest.
    stateHash: varchar("stateHash", { length: 64 }).notNull(),
    // sha256 of the consent-form CSRF token (double-submitted via a
    // path-scoped transient cookie on the POST).
    csrfTokenHash: varchar("csrfTokenHash", { length: 64 }).notNull(),
    clientId: varchar("clientId", { length: 64 }).notNull(),
    redirectUri: varchar("redirectUri", { length: 500 }).notNull(),
    scope: text("scope").notNull(),
    codeChallenge: varchar("codeChallenge", { length: 128 }).notNull(),
    // Only ever "S256" today - plain is rejected at validation time, this
    // column just records what was bound so the code exchange can re-check.
    codeChallengeMethod: varchar("codeChallengeMethod", { length: 16 }).notNull(),
    expiresAt: timestamp("expiresAt").notNull(),
    consumedAt: timestamp("consumedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    stateHashUnique: uniqueIndex("poca_state_hash_unique").on(table.stateHash),
    expiryIdx: index("poca_expiry_idx").on(table.expiresAt),
    userFk: foreignKey({
      name: "poca_user_fk",
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete("cascade"),
  })
);

/** The durable (user, client) consent record - revoking it kills its tokens. */
export const pluginOAuthAuthorizations = mysqlTable(
  "pluginOAuthAuthorizations",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    clientId: varchar("clientId", { length: 64 }).notNull(),
    // Space-separated union of scopes granted so far; a re-consent can add,
    // never silently narrow (narrowing = explicit revoke + re-consent).
    scope: text("scope").notNull(),
    status: mysqlEnum("status", ["active", "revoked"]).default("active").notNull(),
    revokedAt: timestamp("revokedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
    lastUsedAt: timestamp("lastUsedAt"),
  },
  table => ({
    userClientUnique: uniqueIndex("poa_user_client_unique").on(table.userId, table.clientId),
    clientFk: foreignKey({
      name: "poa_client_fk",
      columns: [table.clientId],
      foreignColumns: [pluginOAuthClients.clientId],
    }).onDelete("cascade"),
    userFk: foreignKey({
      name: "poa_user_fk",
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete("cascade"),
  })
);

/** Single-use, ~10 min authorization codes - stored only as sha256 hashes. */
export const pluginOAuthAuthorizationCodes = mysqlTable(
  "pluginOAuthAuthorizationCodes",
  {
    id: int("id").autoincrement().primaryKey(),
    codeHash: varchar("codeHash", { length: 64 }).notNull(),
    authorizationId: int("authorizationId").notNull(),
    userId: int("userId").notNull(),
    clientId: varchar("clientId", { length: 64 }).notNull(),
    redirectUri: varchar("redirectUri", { length: 500 }).notNull(),
    scope: text("scope").notNull(),
    codeChallenge: varchar("codeChallenge", { length: 128 }).notNull(),
    codeChallengeMethod: varchar("codeChallengeMethod", { length: 16 }).notNull(),
    expiresAt: timestamp("expiresAt").notNull(),
    // Single-use is enforced by a conditional UPDATE (consumedAt IS NULL)
    // so two concurrent exchanges can never both win.
    consumedAt: timestamp("consumedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    codeHashUnique: uniqueIndex("poac_code_hash_unique").on(table.codeHash),
    expiryIdx: index("poac_expiry_idx").on(table.expiresAt),
    authorizationFk: foreignKey({
      name: "poac_authorization_fk",
      columns: [table.authorizationId],
      foreignColumns: [pluginOAuthAuthorizations.id],
    }).onDelete("cascade"),
    userFk: foreignKey({
      name: "poac_user_fk",
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete("cascade"),
  })
);

/** Opaque bearer access tokens - stored ONLY as sha256 hashes, never JWTs. */
export const pluginAccessGrants = mysqlTable(
  "pluginAccessGrants",
  {
    id: int("id").autoincrement().primaryKey(),
    tokenHash: varchar("tokenHash", { length: 64 }).notNull(),
    authorizationId: int("authorizationId").notNull(),
    userId: int("userId").notNull(),
    clientId: varchar("clientId", { length: 64 }).notNull(),
    scope: text("scope").notNull(),
    expiresAt: timestamp("expiresAt").notNull(),
    revokedAt: timestamp("revokedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    tokenHashUnique: uniqueIndex("pat_token_hash_unique").on(table.tokenHash),
    userExpiryIdx: index("pat_user_expiry_idx").on(table.userId, table.expiresAt),
    expiryIdx: index("pat_expiry_idx").on(table.expiresAt),
    authorizationFk: foreignKey({
      name: "pat_authorization_fk",
      columns: [table.authorizationId],
      foreignColumns: [pluginOAuthAuthorizations.id],
    }).onDelete("cascade"),
    userFk: foreignKey({
      name: "pat_user_fk",
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete("cascade"),
  })
);

/** Rotating refresh tokens - reuse of a rotated token revokes the whole grant. */
export const pluginRefreshGrants = mysqlTable(
  "pluginRefreshGrants",
  {
    id: int("id").autoincrement().primaryKey(),
    tokenHash: varchar("tokenHash", { length: 64 }).notNull(),
    authorizationId: int("authorizationId").notNull(),
    userId: int("userId").notNull(),
    clientId: varchar("clientId", { length: 64 }).notNull(),
    scope: text("scope").notNull(),
    expiresAt: timestamp("expiresAt").notNull(),
    revokedAt: timestamp("revokedAt"),
    rotatedAt: timestamp("rotatedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    tokenHashUnique: uniqueIndex("prt_token_hash_unique").on(table.tokenHash),
    expiryIdx: index("prt_expiry_idx").on(table.expiresAt),
    authorizationFk: foreignKey({
      name: "prt_authorization_fk",
      columns: [table.authorizationId],
      foreignColumns: [pluginOAuthAuthorizations.id],
    }).onDelete("cascade"),
    userFk: foreignKey({
      name: "prt_user_fk",
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete("cascade"),
  })
);

/** Append-only audit trail for every plugin security decision. */
export const pluginAuditLogs = mysqlTable(
  "pluginAuditLogs",
  {
    id: int("id").autoincrement().primaryKey(),
    eventType: varchar("eventType", { length: 120 }).notNull(),
    // Nullable: some events (an anonymous bearer rejection at the MCP edge)
    // have no authenticated actor yet.
    actorUserId: int("actorUserId"),
    clientId: varchar("clientId", { length: 64 }),
    correlationId: varchar("correlationId", { length: 255 }).notNull(),
    // JSON string - bounded, secret-free fields only, same discipline as
    // adminUserAuditLogs.safeMetadata.
    safeMetadata: text("safeMetadata").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    correlationIdx: index("pal_correlation_idx").on(table.correlationId),
    eventCreatedIdx: index("pal_event_created_idx").on(table.eventType, table.createdAt),
    actorFk: foreignKey({
      name: "pal_actor_fk",
      columns: [table.actorUserId],
      foreignColumns: [users.id],
    }).onDelete("set null"),
  })
);

/**
 * IPE-PLUGIN-002C: durable idempotency ledger of the catalog draft write
 * tools - one row per accepted write, keyed by (actor, client, tool,
 * idempotencyKey) and written in the SAME transaction as the write itself.
 * A retried request with the same key and the same arguments gets the stored
 * answer back instead of a second write; the same key with different
 * arguments is a conflict. No expiry: a key stays taken while the account
 * exists. Only the hash of the arguments is kept, never the arguments.
 * IPE-PLUGIN-002D: the two workspace binding writes keep their keys in this
 * same ledger (capability names their tool; novelId is the bound novel), so
 * a key means the same thing for every idempotent plugin write.
 */
export const pluginCatalogWriteRequests = mysqlTable(
  "pluginCatalogWriteRequests",
  {
    id: int("id").autoincrement().primaryKey(),
    actorUserId: int("actorUserId").notNull(),
    clientId: varchar("clientId", { length: 64 }).notNull(),
    capability: varchar("capability", { length: 64 }).notNull(),
    idempotencyKey: varchar("idempotencyKey", { length: 255 }).notNull(),
    payloadSha256: varchar("payloadSha256", { length: 64 }).notNull(),
    // The novel the write landed in. Deliberately not a foreign key: the
    // ledger must outlive the novel, or a retried create would run again.
    novelId: int("novelId").notNull(),
    // JSON of the tool answer that was returned (bounded projection, no secrets).
    responseJson: text("responseJson").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  table => ({
    requestUnique: uniqueIndex("pcwr_request_unique").on(
      table.actorUserId,
      table.clientId,
      table.capability,
      table.idempotencyKey
    ),
    actorFk: foreignKey({
      name: "pcwr_actor_fk",
      columns: [table.actorUserId],
      foreignColumns: [users.id],
    }).onDelete("cascade"),
  })
);

export type PluginOAuthClient = typeof pluginOAuthClients.$inferSelect;
export type InsertPluginOAuthClient = typeof pluginOAuthClients.$inferInsert;
export type PluginOAuthConsentAttempt = typeof pluginOAuthConsentAttempts.$inferSelect;
export type PluginOAuthAuthorization = typeof pluginOAuthAuthorizations.$inferSelect;
export type PluginOAuthAuthorizationCode = typeof pluginOAuthAuthorizationCodes.$inferSelect;
export type PluginAccessGrant = typeof pluginAccessGrants.$inferSelect;
export type PluginRefreshGrant = typeof pluginRefreshGrants.$inferSelect;
export type PluginAuditLog = typeof pluginAuditLogs.$inferSelect;
export type PluginCatalogWriteRequest = typeof pluginCatalogWriteRequests.$inferSelect;
export type InsertPluginCatalogWriteRequest = typeof pluginCatalogWriteRequests.$inferInsert;

// ---------------------------------------------------------------------------
// IPE-PLUGIN-001E AI Editorial Intelligence (migration
// 0083_plugin_editorial_intelligence, purely additive): the per-novel
// editorial knowledge the plugin MCP tools read and write - Story Standards,
// Novel Memory, story data (characters / locations / power levels /
// timeline), the Editorial Issue Log and review Checkpoints.
//
// These live in the Workspace domain rather than the plugin OAuth namespace
// above because the data belongs to the workspace novel binding and is meant
// to be reused by the Editorial Workspace through the same workspace services
// (server/workspace/storyContext.service.ts / editorialReview.service.ts) -
// the plugin is only the first caller. Every row hangs off workspaceNovels.id
// (the binding of ONE novel into ONE workspace), so tenant isolation rides on
// the binding and the rows are removed with it. The user-id columns are actor
// provenance only (classified in the account lifecycle inventories).
// ---------------------------------------------------------------------------

/** Story Standards or Novel Memory - exactly one row per (novel binding, kind). */
export const workspaceNovelStoryDocuments = mysqlTable(
  "workspaceNovelStoryDocuments",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceNovelId: int("workspaceNovelId").notNull(),
    docKind: mysqlEnum("docKind", ["standards", "memory"]).notNull(),
    // Canonical JSON document - validated by the workspace service before it
    // is ever stored (see server/workspace/storyContext.domain.ts).
    contentJson: mediumtext("contentJson").notNull(),
    // Optimistic-concurrency version - callers echo it back as expectedVersion.
    version: int("version").default(1).notNull(),
    updatedByUserId: int("updatedByUserId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    novelKindUnique: uniqueIndex("wnsd_novel_kind_unique").on(
      table.workspaceNovelId,
      table.docKind
    ),
    novelFk: foreignKey({
      name: "wnsd_novel_fk",
      columns: [table.workspaceNovelId],
      foreignColumns: [workspaceNovels.id],
    }).onDelete("cascade"),
    updatedByFk: foreignKey({
      name: "wnsd_updated_by_fk",
      columns: [table.updatedByUserId],
      foreignColumns: [users.id],
    }),
  })
);

/**
 * Story data entries - characters, locations, power levels and timeline
 * events. One row per (novel binding, kind, entryKey); `attributesJson` is a
 * kind-specific JSON object validated by the workspace service.
 */
export const workspaceNovelStoryEntries = mysqlTable(
  "workspaceNovelStoryEntries",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceNovelId: int("workspaceNovelId").notNull(),
    entryKind: mysqlEnum("entryKind", [
      "character",
      "location",
      "power_level",
      "timeline_event",
    ]).notNull(),
    // Stable client-supplied identity within (novel binding, kind).
    entryKey: varchar("entryKey", { length: 100 }).notNull(),
    name: varchar("name", { length: 255 }).notNull(),
    summary: text("summary"),
    attributesJson: mediumtext("attributesJson").notNull(),
    // Power-level rank (ascending) or chronological order of a timeline event.
    sortOrder: int("sortOrder"),
    // "retired" is a soft delete - entries are never hard-deleted by the tools.
    status: mysqlEnum("status", ["active", "retired"]).default("active").notNull(),
    sourceChapterNumber: varchar("sourceChapterNumber", { length: 100 }),
    version: int("version").default(1).notNull(),
    createdByUserId: int("createdByUserId").notNull(),
    updatedByUserId: int("updatedByUserId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    novelKindKeyUnique: uniqueIndex("wnse_novel_kind_key_unique").on(
      table.workspaceNovelId,
      table.entryKind,
      table.entryKey
    ),
    listIdx: index("wnse_list_idx").on(
      table.workspaceNovelId,
      table.entryKind,
      table.status,
      table.sortOrder
    ),
    novelFk: foreignKey({
      name: "wnse_novel_fk",
      columns: [table.workspaceNovelId],
      foreignColumns: [workspaceNovels.id],
    }).onDelete("cascade"),
    createdByFk: foreignKey({
      name: "wnse_created_by_fk",
      columns: [table.createdByUserId],
      foreignColumns: [users.id],
    }),
    updatedByFk: foreignKey({
      name: "wnse_updated_by_fk",
      columns: [table.updatedByUserId],
      foreignColumns: [users.id],
    }),
  })
);

/**
 * Editorial Issue Log - free-form editorial issues raised by an AI review
 * agent (or an editor) against a workspace novel. Anchors are the STABLE
 * editorial identities (work item + sourceTabId + chapterNumber, see
 * server/workspace/editorialIdentityContract.domain.ts): draft tab ids and
 * paragraph keys are re-minted on every draft version, so they are kept only
 * as point-in-time evidence next to a bounded quote.
 *
 * Idempotency mirrors workspaceEditorialDraftEditEvents: (novel binding,
 * idempotencyKey) is unique and the payload hash decides replay vs conflict.
 * `dedupeKey` is the optional domain-level identity of a problem so a re-run
 * of the same review never spams the same open issue.
 */
export const workspaceEditorialReviewIssues = mysqlTable(
  "workspaceEditorialReviewIssues",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceNovelId: int("workspaceNovelId").notNull(),
    // Null for novel-level issues, and set back to null if the pack is removed.
    workItemId: int("workItemId"),
    sourceTabId: varchar("sourceTabId", { length: 255 }),
    chapterNumber: varchar("chapterNumber", { length: 100 }),
    paragraphKey: varchar("paragraphKey", { length: 64 }),
    paragraphFingerprint: varchar("paragraphFingerprint", { length: 64 }),
    // Bounded quote of the offending text, captured when the issue was logged.
    evidence: varchar("evidence", { length: 1000 }),
    // Evolvable taxonomy, validated by the workspace service (zod enum).
    category: varchar("category", { length: 40 }).notNull(),
    severity: mysqlEnum("severity", ["info", "warning", "error"]).notNull(),
    title: varchar("title", { length: 255 }).notNull(),
    detail: text("detail").notNull(),
    // ruleId of a Story Standards rule - same width as every other story key.
    standardRuleId: varchar("standardRuleId", { length: 100 }),
    checkerFindingKey: varchar("checkerFindingKey", { length: 64 }),
    // Same vocabulary as workspaceEditorialCheckerFindingStates.disposition.
    status: mysqlEnum("status", ["open", "accepted", "fixed", "ignored"]).default("open").notNull(),
    statusNote: text("statusNote"),
    dedupeKey: varchar("dedupeKey", { length: 100 }),
    idempotencyKey: varchar("idempotencyKey", { length: 255 }).notNull(),
    payloadSha256: varchar("payloadSha256", { length: 64 }).notNull(),
    version: int("version").default(1).notNull(),
    createdByUserId: int("createdByUserId").notNull(),
    updatedByUserId: int("updatedByUserId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    novelIdempotencyUnique: uniqueIndex("weri_novel_idempotency_unique").on(
      table.workspaceNovelId,
      table.idempotencyKey
    ),
    dedupeIdx: index("weri_dedupe_idx").on(
      table.workspaceNovelId,
      table.dedupeKey,
      table.status
    ),
    listIdx: index("weri_list_idx").on(
      table.workspaceNovelId,
      table.status,
      table.id
    ),
    packIdx: index("weri_pack_idx").on(table.workItemId, table.status),
    novelFk: foreignKey({
      name: "weri_novel_fk",
      columns: [table.workspaceNovelId],
      foreignColumns: [workspaceNovels.id],
    }).onDelete("cascade"),
    workItemFk: foreignKey({
      name: "weri_work_item_fk",
      columns: [table.workItemId],
      foreignColumns: [workspaceEditorialWorkItems.id],
    }).onDelete("set null"),
    createdByFk: foreignKey({
      name: "weri_created_by_fk",
      columns: [table.createdByUserId],
      foreignColumns: [users.id],
    }),
    updatedByFk: foreignKey({
      name: "weri_updated_by_fk",
      columns: [table.updatedByUserId],
      foreignColumns: [users.id],
    }),
  })
);

/**
 * Review Checkpoint - where a continuous review of one novel stopped and the
 * working notes needed to resume it. One row per (novel binding, key) so
 * parallel review passes can keep separate checkpoints; `version` is the
 * optimistic-concurrency guard.
 */
export const workspaceEditorialReviewCheckpoints = mysqlTable(
  "workspaceEditorialReviewCheckpoints",
  {
    id: int("id").autoincrement().primaryKey(),
    workspaceNovelId: int("workspaceNovelId").notNull(),
    checkpointKey: varchar("checkpointKey", { length: 100 }).notNull(),
    // Review position (pack/chapter/paragraph cursor) - validated JSON.
    cursorJson: mediumtext("cursorJson").notNull(),
    notes: mediumtext("notes"),
    version: int("version").default(1).notNull(),
    updatedByUserId: int("updatedByUserId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    novelKeyUnique: uniqueIndex("werc_novel_key_unique").on(
      table.workspaceNovelId,
      table.checkpointKey
    ),
    novelFk: foreignKey({
      name: "werc_novel_fk",
      columns: [table.workspaceNovelId],
      foreignColumns: [workspaceNovels.id],
    }).onDelete("cascade"),
    updatedByFk: foreignKey({
      name: "werc_updated_by_fk",
      columns: [table.updatedByUserId],
      foreignColumns: [users.id],
    }),
  })
);

export type WorkspaceNovelStoryDocument = typeof workspaceNovelStoryDocuments.$inferSelect;
export type WorkspaceNovelStoryEntry = typeof workspaceNovelStoryEntries.$inferSelect;
export type WorkspaceEditorialReviewIssue = typeof workspaceEditorialReviewIssues.$inferSelect;
export type WorkspaceEditorialReviewCheckpoint =
  typeof workspaceEditorialReviewCheckpoints.$inferSelect;


// IPE-NOTIFICATIONS (PAT-15–30): isolated notification tables, defined in
// server/notifications/tables.ts and re-exported here (together with the
// additive migration 0067_notifications_engagement) so the account
// lifecycle safety inventories (accountRecoveryDataClassification,
// adminUserDeletionClassification, accountMergeInventory) can reflect over
// them. Qualified by server/notifications/migrationContract.test.ts.
export * from "../server/notifications/tables";

// ---- IPE-ENGAGEMENT (P2R3B-R8A): feedback / support tickets / content
// reports / novel comments / star ratings + idempotency and rate-limit
// infrastructure. Additive candidate migration 0068_engagement_foundation
// (see server/engagement/migrationContract.test.ts). NOT APPLIED to any
// database yet; every consumer is OFF by default and router registration,
// user-reference lifecycle classification and disposable-DB qualification
// are prerequisites recorded in docs/engagement/.
export * from "../server/engagement/tables";


// ============ READER SESSION CONTROLS (R2) ============

/**
 * Registry of issued login sessions. One row per minted cookie (per login).
 * `sid` is the login identity for v2 tokens (mirrors the JWT `sid` claim);
 * `tokenHash` is the sha256 of the raw cookie — the only way to bind a legacy
 * (v1, sid-less) cookie and the exact-replay ledger for revocation.
 * Terminal statuses (revoked/superseded) are permanent: no flag state can
 * move them back — this table IS the revocation floor.
 */
export const authSessions = mysqlTable(
  "authSessions",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    sid: varchar("sid", { length: 64 }).notNull(),
    tokenHash: char("tokenHash", { length: 64 }).notNull(),
    tokenVersion: tinyint("tokenVersion").notNull().default(2),
    status: mysqlEnum("status", [
      "active",
      "pending_choice",
      "revoked",
      "superseded",
      "unslotted_legacy",
    ]).notNull().default("active"),
    revokedReason: varchar("revokedReason", { length: 64 }),
    loginAt: timestamp("loginAt").defaultNow().notNull(),
    lastSeenAt: timestamp("lastSeenAt"),
    expiresAt: timestamp("expiresAt").notNull(),
    createdVia: mysqlEnum("createdVia", ["google", "manus", "adoption", "offpath"]).notNull(),
    // Display-only label derived from the login User-Agent. Never an authority.
    clientLabel: varchar("clientLabel", { length: 255 }),
    adoptOf: int("adoptOf"),
  },
  table => ({
    sidUnique: uniqueIndex("auth_sessions_sid_unique").on(table.sid),
    tokenHashUnique: uniqueIndex("auth_sessions_token_hash_unique").on(table.tokenHash),
    userStatusIdx: index("auth_sessions_user_status_idx").on(table.userId, table.status),
    userFk: foreignKey({
      name: "auth_sessions_user_fk",
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete("cascade"),
    adoptOfFk: foreignKey({
      name: "auth_sessions_adopt_of_fk",
      columns: [table.adoptOf],
      // Self-reference: the cast breaks the TS circular initializer.
      foreignColumns: [table.id as AnyMySqlColumn],
    }).onDelete("set null"),
  })
);

/** Advisory per-user slot counter; authoritative count is recomputed from authSessions. */
export const sessionSlots = mysqlTable(
  "sessionSlots",
  {
    userId: int("userId").primaryKey(),
    activeCount: int("activeCount").notNull().default(0),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  table => ({
    // R4/IR-05: metadata parity with 0066_reader_session_controls.sql
    // (CONSTRAINT `session_slots_user_fk` ... ON DELETE CASCADE). Metadata
    // only — the live schema was created by the migration and is unchanged.
    userFk: foreignKey({
      name: "session_slots_user_fk",
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete("cascade"),
  })
);

/** One row per user: at most one active paid-reading lease. */
export const readingLeases = mysqlTable(
  "readingLeases",
  {
    userId: int("userId").primaryKey(),
    holderSessionId: int("holderSessionId").notNull(),
    leaseVersion: int("leaseVersion").notNull().default(1),
    acquiredAt: timestamp("acquiredAt").defaultNow().notNull(),
    expiresAt: timestamp("expiresAt").notNull(),
  },
  table => ({
    // R4/IR-05: metadata parity with 0066 (CONSTRAINT
    // `reading_leases_user_fk` / `reading_leases_session_fk` ... CASCADE).
    userFk: foreignKey({
      name: "reading_leases_user_fk",
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete("cascade"),
    sessionFk: foreignKey({
      name: "reading_leases_session_fk",
      columns: [table.holderSessionId],
      foreignColumns: [authSessions.id],
    }).onDelete("cascade"),
  })
);

export type AuthSession = typeof authSessions.$inferSelect;
export type InsertAuthSession = typeof authSessions.$inferInsert;

// ============================================================================
// P3: Chapter-to-Package Upgrade (P3-R1) — additive-only financial ledger.
// ----------------------------------------------------------------------------
// "Own chapters individually -> upgrade to the package, paying only the
// difference". Modeled on the IPE-048 gift tables' discipline: append-only
// financial evidence, no existing table/column/row is modified, and episode
// IDs stay the stable entitlement anchors.
//
// packageChapterMappings    - PERSISTED chapter->package containment. The
//                             persisted ROW is the financial evidence
//                             (P3-R1: a live episodeNumber-range
//                             re-derivation is never the evidence on its
//                             own); rows are insert-only, never rewritten.
// packageUpgrades           - one quote/order receipt per upgrade attempt
//                             (idempotencyKey unique), snapshots of price,
//                             credit and payable at quote time.
// packageUpgradeCreditItems - per-chapter credit breakdown (source +
//                             sourceRefId point at the exact provable
//                             money record).
// ============================================================================

export const packageChapterMappings = mysqlTable(
  "packageChapterMappings",
  {
    id: int("id").autoincrement().primaryKey(),
    novelId: int("novelId").notNull(),
    packageEpisodeId: int("packageEpisodeId").notNull(),
    chapterEpisodeId: int("chapterEpisodeId").notNull(),
    sortOrder: int("sortOrder").default(0).notNull(),
    // How this row was derived. "episode_number_range" = the chapter's
    // single normalized episode number fell inside the package's normalized
    // range at derivation time. Kept as evidence FOR THE ROW, not instead
    // of it.
    derivation: varchar("derivation", { length: 60 }).default("episode_number_range").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    novelIdIdx: index("packageChapterMappings_novelId_idx").on(table.novelId),
    chapterIdIdx: index("packageChapterMappings_chapterId_idx").on(table.chapterEpisodeId),
    uniquePackageChapter: uniqueIndex("unique_package_chapter_mapping").on(
      table.packageEpisodeId,
      table.chapterEpisodeId
    ),
  })
);

export type PackageChapterMapping = typeof packageChapterMappings.$inferSelect;
export type InsertPackageChapterMapping = typeof packageChapterMappings.$inferInsert;

export const packageUpgrades = mysqlTable(
  "packageUpgrades",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("userId").notNull(),
    novelId: int("novelId").notNull(),
    packageEpisodeId: int("packageEpisodeId").notNull(),
    // Client-supplied, required on execute. Unique: a replayed execute with
    // the same key resolves to THIS receipt instead of creating a new one.
    idempotencyKey: varchar("idempotencyKey", { length: 128 }).notNull(),
    // quoted        - quote snapshot valid until quoteExpiresAt
    // order_created - an order exists (orderId); entitlement state is that
    //                 order's state (pending/approved/rejected), so
    //                 "executed" is DERIVED from the order, never a second
    //                 status to keep in sync with the payment pipeline
    // expired/void  - quote no longer usable (void is an admin/human
    //                 action; only meaningful while still quoted - voiding
    //                 an order_created upgrade belongs to the order's own
    //                 reject/cancel flow)
    status: mysqlEnum("status", ["quoted", "order_created", "expired", "void"])
      .default("quoted")
      .notNull(),
    packagePriceSnapshot: decimal("packagePriceSnapshot", { precision: 10, scale: 2 }).notNull(),
    creditAmountSnapshot: decimal("creditAmountSnapshot", { precision: 10, scale: 2 }).notNull(),
    payableAmountSnapshot: decimal("payableAmountSnapshot", { precision: 10, scale: 2 }).notNull(),
    quoteExpiresAt: timestamp("quoteExpiresAt").notNull(),
    orderId: int("orderId"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().notNull(),
  },
  (table) => ({
    idempotencyKeyUnique: uniqueIndex("packageUpgrades_idempotency_unique").on(table.idempotencyKey),
    userPackageIdx: index("packageUpgrades_user_package_idx").on(table.userId, table.packageEpisodeId),
    orderIdIdx: index("packageUpgrades_orderId_idx").on(table.orderId),
  })
);

export type PackageUpgrade = typeof packageUpgrades.$inferSelect;

// P3-R8: transactional execution mutex (one row per user, seeded by
// quotePackageUpgrade). The execute transaction holds the row FOR UPDATE
// NOWAIT; the lock is released by commit/rollback itself - no explicit
// release can fail and no connection-scoped state can leak into the pool.
export const packageUpgradeExecLocks = mysqlTable("packageUpgradeExecLocks", {
  userId: int("userId").primaryKey(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

export type PackageUpgradeExecLock = typeof packageUpgradeExecLocks.$inferSelect;
export type InsertPackageUpgrade = typeof packageUpgrades.$inferInsert;

export const packageUpgradeCreditItems = mysqlTable(
  "packageUpgradeCreditItems",
  {
    id: int("id").autoincrement().primaryKey(),
    upgradeId: int("upgradeId").notNull(),
    userId: int("userId").notNull(),
    novelId: int("novelId").notNull(),
    chapterEpisodeId: int("chapterEpisodeId").notNull(),
    // wallet_purchase - sourceRefId = episodePurchases.id; the provable
    //                   amount is pricePaid (a real wallet debit at purchase
    //                   time, walletTransactionId linked)
    // approved_order  - sourceRefId = orderItems.id; the provable amount is
    //                   orderItems.finalPrice on an order whose status AND
    //                   paymentStatus are 'approved'
    source: mysqlEnum("source", ["wallet_purchase", "approved_order"]).notNull(),
    sourceRefId: int("sourceRefId").notNull(),
    pricePaidSnapshot: decimal("pricePaidSnapshot", { precision: 10, scale: 2 }).notNull(),
    creditApplied: decimal("creditApplied", { precision: 10, scale: 2 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    uniqueUpgradeChapter: uniqueIndex("unique_upgrade_chapter_credit").on(
      table.upgradeId,
      table.chapterEpisodeId
    ),
    chapterIdIdx: index("packageUpgradeCreditItems_chapterId_idx").on(table.chapterEpisodeId),
    userIdIdx: index("packageUpgradeCreditItems_userId_idx").on(table.userId),
  })
);

export type PackageUpgradeCreditItem = typeof packageUpgradeCreditItems.$inferSelect;
export type InsertPackageUpgradeCreditItem = typeof packageUpgradeCreditItems.$inferInsert;

// ============================================================================
// IPE-PACK-MERGE-01: admin-only merge of two duplicate published packages
// (episodes rows of saleMode "package") of ONE novel.
//
// The merge never rewrites a money or entitlement row. This record is the
// explicit, durable statement of what was merged into what.
//
// IPE-PACK-MERGE-01 retired the source by setting episodes.isPublished =
// false and DERIVED a reader's right to the target at read time from the
// active link plus the reader's own real entitlement to the source (see
// server/services/packageMergeAccess.ts). IPE-PACK-MERGE-03 removes the
// source row from `episodes` altogether, keeps every column of it in
// packageMergeSourceSnapshots, and materializes each buyer's right to the
// target in packageMergeTransferGrants (both below, migration 0087). A record
// made before 0087 and never converted is still a soft merge: its link keeps
// working and its undo still works exactly as before, until an administrator
// converts it explicitly, record by record.
//
// The two stored generated markers give the database-level idempotency and
// chain/cycle barrier. UNIQUE on a nullable column lets any number of undone
// records coexist while allowing at most ONE active record per source AND per
// target: two concurrent executes cannot both retire the same package, a
// package can never be merged twice, and an active target can never become a
// source (or an active source a target) of another merge.
//
// packageMergeAuditLogs - append-only actor/time/reason trail; no update or
// delete API exists for it (same construction as accountMergeAuditLogs).
// ============================================================================

export const packageMergeRecords = mysqlTable(
  "packageMergeRecords",
  {
    id: int("id").autoincrement().primaryKey(),
    novelId: int("novelId").notNull(),
    sourceEpisodeId: int("sourceEpisodeId").notNull(),
    targetEpisodeId: int("targetEpisodeId").notNull(),
    status: mysqlEnum("status", ["active", "undone"]).default("active").notNull(),
    activeSourceMarker: int("activeSourceMarker").generatedAlwaysAs(
      sql`(case when \`status\` = 'active' then \`sourceEpisodeId\` else NULL end)`,
      { mode: "stored" }
    ),
    activeTargetMarker: int("activeTargetMarker").generatedAlwaysAs(
      sql`(case when \`status\` = 'active' then \`targetEpisodeId\` else NULL end)`,
      { mode: "stored" }
    ),
    // sha256 of the exact preview the administrator confirmed. Execute
    // recomputes it under lock and refuses on any difference.
    previewFingerprint: varchar("previewFingerprint", { length: 64 }).notNull(),
    // What the source row was when it was retired. Undo refuses when either
    // no longer matches - the archived package must be exactly what was merged.
    sourceEpisodeNumber: varchar("sourceEpisodeNumber", { length: 100 }).notNull(),
    sourceContentSha256: varchar("sourceContentSha256", { length: 64 }).notNull(),
    targetContentSha256: varchar("targetContentSha256", { length: 64 }).notNull(),
    // Manually serialized JSON of the ownership counts at execution (text +
    // manual JSON, same convention as accountRecoveryAuditLogs.safeMetadata).
    executedSummary: text("executedSummary").notNull(),
    executedAt: timestamp("executedAt").defaultNow().notNull(),
    undoneAt: timestamp("undoneAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    novelIdIdx: index("packageMergeRecords_novelId_idx").on(table.novelId),
    sourceEpisodeIdIdx: index("packageMergeRecords_sourceEpisodeId_idx").on(table.sourceEpisodeId),
    targetEpisodeIdIdx: index("packageMergeRecords_targetEpisodeId_idx").on(table.targetEpisodeId),
    statusIdx: index("packageMergeRecords_status_idx").on(table.status),
    oneActivePerSourceUnique: uniqueIndex("packageMergeRecords_one_active_per_source_unique").on(
      table.activeSourceMarker
    ),
    oneActivePerTargetUnique: uniqueIndex("packageMergeRecords_one_active_per_target_unique").on(
      table.activeTargetMarker
    ),
  })
);

export type PackageMergeRecord = typeof packageMergeRecords.$inferSelect;
export type InsertPackageMergeRecord = typeof packageMergeRecords.$inferInsert;

export const packageMergeAuditLogs = mysqlTable(
  "packageMergeAuditLogs",
  {
    id: int("id").autoincrement().primaryKey(),
    mergeRecordId: int("mergeRecordId").notNull(),
    // IPE-PACK-MERGE-03: 'converted' - an administrator turned an existing
    // soft merge (source kept as an unpublished row) into a physical archive.
    action: mysqlEnum("action", ["merged", "undone", "converted"]).notNull(),
    actorAdminId: int("actorAdminId").notNull(),
    reason: text("reason").notNull(),
    // Bounded, content-free context only - ids and counts, never package text.
    safeMetadata: text("safeMetadata"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    mergeRecordIdIdx: index("packageMergeAuditLogs_mergeRecordId_idx").on(table.mergeRecordId),
    createdAtIdx: index("packageMergeAuditLogs_createdAt_idx").on(table.createdAt),
  })
);

export type PackageMergeAuditLog = typeof packageMergeAuditLogs.$inferSelect;
export type InsertPackageMergeAuditLog = typeof packageMergeAuditLogs.$inferInsert;

// ============================================================================
// IPE-PACK-MERGE-03: physical archive of a merged package (migration 0087).
//
// A merge no longer leaves the source package in `episodes` as an unpublished
// row. The row is REMOVED, and these two tables are what make that safe:
//
// packageMergeSourceSnapshots - one immutable row per archived merge record
// holding EVERY column of the removed `episodes` row: all but `content` as
// canonical JSON (timestamps as the database's own epoch seconds), the text
// itself byte for byte, the exact id and the exact file handle. Two sha256
// columns bind it to itself; undo recomputes both before restoring. Nothing
// in the application ever updates or deletes a snapshot row.
//
// packageMergeTransferGrants - the DURABLE right of each buyer of the removed
// package to read its target: one row per (merge, reader). A transfer right,
// never a sale - no row is ever written to purchases / episodePurchases /
// adminGiftEntitlements for it and no money is attached to it. Readers who
// already held a real entitlement to the target get no row. Undo deletes
// exactly the rows of its own merge and no other entitlement.
//
// Both carry no foreign key, like every entitlement table in this schema: the
// ids are stable anchors and must never cascade.
// ============================================================================

export const packageMergeSourceSnapshots = mysqlTable(
  "packageMergeSourceSnapshots",
  {
    // The merge record this snapshot belongs to; one snapshot per record.
    mergeRecordId: int("mergeRecordId").primaryKey(),
    // The exact id the removed row had, and must be restored with.
    sourceEpisodeId: int("sourceEpisodeId").notNull(),
    novelId: int("novelId").notNull(),
    sourceTitle: varchar("sourceTitle", { length: 500 }).notNull(),
    sourceEpisodeNumber: varchar("sourceEpisodeNumber", { length: 100 }).notNull(),
    // The exact file handle of the package's external file (a private object
    // reference). The object itself is never touched by a merge.
    fileUrl: text("fileUrl"),
    // Every episodes column except `content`, canonical JSON, in table order.
    metadataJson: mediumtext("metadataJson").notNull(),
    metadataSha256: varchar("metadataSha256", { length: 64 }).notNull(),
    // The package text exactly as it was stored.
    content: mediumtext("content").notNull(),
    contentSha256: varchar("contentSha256", { length: 64 }).notNull(),
    contentLength: int("contentLength").notNull(),
    // Rows removed together with the package (its chapter mappings), complete
    // with their ids, so undo puts back exactly what was taken out.
    dependentsJson: mediumtext("dependentsJson").notNull(),
    dependentsSha256: varchar("dependentsSha256", { length: 64 }).notNull(),
    // The publication state the row is restored with. True for every archive:
    // a converted soft merge keeps its row unpublished only because the soft
    // merge itself set that.
    restoreIsPublished: boolean("restoreIsPublished").default(true).notNull(),
    archivedByAdminId: int("archivedByAdminId").notNull(),
    archivedAt: timestamp("archivedAt").defaultNow().notNull(),
  },
  (table) => ({
    sourceEpisodeIdIdx: index("packageMergeSourceSnapshots_sourceEpisodeId_idx").on(table.sourceEpisodeId),
  })
);

export type PackageMergeSourceSnapshot = typeof packageMergeSourceSnapshots.$inferSelect;
export type InsertPackageMergeSourceSnapshot = typeof packageMergeSourceSnapshots.$inferInsert;

export const packageMergeTransferGrants = mysqlTable(
  "packageMergeTransferGrants",
  {
    id: int("id").autoincrement().primaryKey(),
    mergeRecordId: int("mergeRecordId").notNull(),
    userId: int("userId").notNull(),
    novelId: int("novelId").notNull(),
    // The package the reader bought (removed from the catalog) ...
    sourceEpisodeId: int("sourceEpisodeId").notNull(),
    // ... and the one they read from now on.
    targetEpisodeId: int("targetEpisodeId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    mergeRecordIdIdx: index("packageMergeTransferGrants_mergeRecordId_idx").on(table.mergeRecordId),
    userTargetIdx: index("packageMergeTransferGrants_user_target_idx").on(table.userId, table.targetEpisodeId),
    targetEpisodeIdIdx: index("packageMergeTransferGrants_targetEpisodeId_idx").on(table.targetEpisodeId),
    onePerReaderUnique: uniqueIndex("packageMergeTransferGrants_one_per_reader_unique").on(table.mergeRecordId, table.userId),
  })
);

export type PackageMergeTransferGrant = typeof packageMergeTransferGrants.$inferSelect;
export type InsertPackageMergeTransferGrant = typeof packageMergeTransferGrants.$inferInsert;

// ============================================================================
// IPE-REPACK-01: realignment of a novel's packages (migration 0088).
//
// An administrator moves a novel from one set of package boundaries to another
// (OLD 1-30 free / 31-80 / 81-130 -> NEW 1-50 free / 51-100 / 101-130) through
// the multi-novel ZIP import, opting novels in with packReview.repackNovelIds.
// What makes that safe is decided in server/services/packageRepack.domain.ts
// and written in server/services/packageRepackService.ts:
//
//   - every chapter of the old packages is proven (by the reader's own heading
//     parser) to exist in the new ones, and every free chapter stays free;
//   - an old package is NOT deleted or rewritten: it is taken off sale (its
//     price becomes the buyer-only sentinel the catalog already uses, its
//     original price is kept here) and stays readable for its buyers;
//   - a buyer is given a new package ONLY when its chapters are entirely
//     covered by what the buyer already holds plus the free chapters - never
//     extra paid content.
//
// The link is many-to-many (two old packages can together cover one new one,
// and one old package can cover two new ones), which packageMergeRecords'
// one-active-record-per-source-and-per-target barriers cannot express - hence
// tables of its own.
//
// packageRepackRecords   - one row per realigned novel: the review version the
//                          commit was bound to, a content-free summary, who did
//                          it and when.
// packageRepackPacks     - the chapters of every package the realignment
//                          touched, as its text really holds them: `retired`
//                          (off sale, kept for its buyers) or `target` (a
//                          new-layout package, created or updated). Read on
//                          every access decision, so no text is ever parsed
//                          for one. UNIQUE(retiredMarker): a package is taken
//                          off sale by at most one realignment, ever.
// packageRepackTransferGrants - the durable right of a buyer to read a new
//                          package their old ones entirely cover. A transfer
//                          right, never a sale: nothing is written to
//                          purchases / episodePurchases / adminGiftEntitlements
//                          and no money is attached to it.
//                          UNIQUE(userId, targetEpisodeId): never two transfers
//                          of one package to one reader.
// packageRepackAuditLogs  - append-only actor/time/reason trail (the same
//                          construction as packageMergeAuditLogs).
//
// No foreign key, like every entitlement table in this schema: the ids are
// stable anchors and must never cascade.
// ============================================================================

export const packageRepackRecords = mysqlTable(
  "packageRepackRecords",
  {
    id: int("id").autoincrement().primaryKey(),
    novelId: int("novelId").notNull(),
    // The preview's review version of this novel the commit re-validated under lock.
    reviewVersion: varchar("reviewVersion", { length: 64 }).notNull(),
    // Manually serialized JSON - ids, labels and counts only, never package text.
    executedSummary: text("executedSummary").notNull(),
    executedByAdminId: int("executedByAdminId").notNull(),
    executedAt: timestamp("executedAt").defaultNow().notNull(),
  },
  (table) => ({
    novelIdIdx: index("packageRepackRecords_novelId_idx").on(table.novelId),
  })
);

export type PackageRepackRecord = typeof packageRepackRecords.$inferSelect;
export type InsertPackageRepackRecord = typeof packageRepackRecords.$inferInsert;

export const packageRepackPacks = mysqlTable(
  "packageRepackPacks",
  {
    id: int("id").autoincrement().primaryKey(),
    repackRecordId: int("repackRecordId").notNull(),
    novelId: int("novelId").notNull(),
    episodeId: int("episodeId").notNull(),
    role: mysqlEnum("role", ["retired", "target"]).notNull(),
    episodeNumber: varchar("episodeNumber", { length: 100 }).notNull(),
    // The real chapter numbers of the package's text: consecutive integers.
    firstChapter: int("firstChapter").notNull(),
    lastChapter: int("lastChapter").notNull(),
    isFree: boolean("isFree").notNull(),
    // The price a retired package had before it was taken off sale.
    originalPrice: varchar("originalPrice", { length: 20 }).notNull(),
    contentSha256: varchar("contentSha256", { length: 64 }).notNull(),
    // The database-level barrier against retiring a package twice.
    retiredMarker: int("retiredMarker").generatedAlwaysAs(
      sql`(case when \`role\` = 'retired' then \`episodeId\` else NULL end)`,
      { mode: "stored" }
    ),
  },
  (table) => ({
    repackRecordIdIdx: index("packageRepackPacks_repackRecordId_idx").on(table.repackRecordId),
    episodeIdIdx: index("packageRepackPacks_episodeId_idx").on(table.episodeId),
    novelIdIdx: index("packageRepackPacks_novelId_idx").on(table.novelId),
    onePerRecordUnique: uniqueIndex("packageRepackPacks_pack_unique").on(table.repackRecordId, table.episodeId),
    oneRetirementUnique: uniqueIndex("packageRepackPacks_one_retirement_unique").on(table.retiredMarker),
  })
);

export type PackageRepackPack = typeof packageRepackPacks.$inferSelect;
export type InsertPackageRepackPack = typeof packageRepackPacks.$inferInsert;

export const packageRepackTransferGrants = mysqlTable(
  "packageRepackTransferGrants",
  {
    id: int("id").autoincrement().primaryKey(),
    repackRecordId: int("repackRecordId").notNull(),
    userId: int("userId").notNull(),
    novelId: int("novelId").notNull(),
    // The new-layout package the buyer may open from now on.
    targetEpisodeId: int("targetEpisodeId").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    repackRecordIdIdx: index("packageRepackTransferGrants_repackRecordId_idx").on(table.repackRecordId),
    targetEpisodeIdIdx: index("packageRepackTransferGrants_targetEpisodeId_idx").on(table.targetEpisodeId),
    userTargetIdx: index("packageRepackTransferGrants_user_target_idx").on(table.userId, table.targetEpisodeId),
    onePerReaderTargetUnique: uniqueIndex("packageRepackTransferGrants_one_per_reader_target_unique").on(
      table.userId,
      table.targetEpisodeId
    ),
  })
);

export type PackageRepackTransferGrant = typeof packageRepackTransferGrants.$inferSelect;
export type InsertPackageRepackTransferGrant = typeof packageRepackTransferGrants.$inferInsert;

export const packageRepackAuditLogs = mysqlTable(
  "packageRepackAuditLogs",
  {
    id: int("id").autoincrement().primaryKey(),
    repackRecordId: int("repackRecordId").notNull(),
    actorAdminId: int("actorAdminId").notNull(),
    reason: text("reason").notNull(),
    // Bounded, content-free context only - ids, labels and counts, never package text.
    safeMetadata: text("safeMetadata"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    repackRecordIdIdx: index("packageRepackAuditLogs_repackRecordId_idx").on(table.repackRecordId),
    createdAtIdx: index("packageRepackAuditLogs_createdAt_idx").on(table.createdAt),
  })
);

export type PackageRepackAuditLog = typeof packageRepackAuditLogs.$inferSelect;
export type InsertPackageRepackAuditLog = typeof packageRepackAuditLogs.$inferInsert;

// AUTHOR-09: application-level append-only reviews, decisions and unique paid claims.
export const authorPayoutReviews=mysqlTable("authorPayoutReviews",{
  id:int("id").autoincrement().primaryKey(),
  authorUserId:int("authorUserId").notNull(),
  actorAdminId:int("actorAdminId").notNull(),
  amountSatang:decimal("amountSatang",{precision:22,scale:0}).notNull(),
  bankRevision:int("bankRevision").notNull(),
  settlementIds:text("settlementIds").notNull(),
  digest:varchar("digest",{length:64}).notNull(),
  createdAt:timestamp("createdAt").defaultNow().notNull(),
},table=>({
  authorFk:foreignKey({name:"authorPayoutReviews_author_fk",columns:[table.authorUserId],foreignColumns:[users.id]}).onDelete("restrict"),
  actorFk:foreignKey({name:"authorPayoutReviews_actor_fk",columns:[table.actorAdminId],foreignColumns:[users.id]}).onDelete("restrict"),
  authorIdx:index("authorPayoutReviews_author_idx").on(table.authorUserId,table.id),
  valid:check("authorPayoutReviews_check",sql`${table.amountSatang}>0 AND ${table.bankRevision}>0`),
}));
export const authorPayoutEvents=mysqlTable("authorPayoutEvents",{
  reviewId:int("reviewId").notNull(),
  stage:mysqlEnum("stage",["approval","terminal"]).notNull(),
  kind:mysqlEnum("kind",["approved","recorded","cancelled"]).notNull(),
  actorAdminId:int("actorAdminId").notNull(),
  externalReference:varchar("externalReference",{length:100}),
  paidAt:timestamp("paidAt"),
  createdAt:timestamp("createdAt").defaultNow().notNull(),
},table=>({
  pk:primaryKey({columns:[table.reviewId,table.stage]}),
  reviewFk:foreignKey({name:"authorPayoutEvents_review_fk",columns:[table.reviewId],foreignColumns:[authorPayoutReviews.id]}).onDelete("restrict"),
  actorFk:foreignKey({name:"authorPayoutEvents_actor_fk",columns:[table.actorAdminId],foreignColumns:[users.id]}).onDelete("restrict"),
  referenceUnique:uniqueIndex("authorPayoutEvents_reference_unique").on(table.externalReference),
  valid:check("authorPayoutEvents_check",sql`(${table.stage}='approval' AND ${table.kind}='approved' AND ${table.externalReference} IS NULL AND ${table.paidAt} IS NULL) OR (${table.stage}='terminal' AND ${table.kind}='cancelled' AND ${table.externalReference} IS NULL AND ${table.paidAt} IS NULL) OR (${table.stage}='terminal' AND ${table.kind}='recorded' AND ${table.externalReference} IS NOT NULL AND ${table.paidAt} IS NOT NULL)`),
}));
export const authorPayoutClaims=mysqlTable("authorPayoutClaims",{
  settlementId:int("settlementId").primaryKey(),
  reviewId:int("reviewId").notNull(),
},table=>({
  settlementFk:foreignKey({name:"authorPayoutClaims_settlement_fk",columns:[table.settlementId],foreignColumns:[authorSettlements.id]}).onDelete("restrict"),
  reviewFk:foreignKey({name:"authorPayoutClaims_review_fk",columns:[table.reviewId],foreignColumns:[authorPayoutReviews.id]}).onDelete("restrict"),
  reviewIdx:index("authorPayoutClaims_review_idx").on(table.reviewId),
}));

// AUTHOR-13: signed website adjustments live separately from legacy reversals.
export const authorAdjustmentEvents=mysqlTable("authorAdjustmentEvents",{
 id:int("id").autoincrement().primaryKey(),
 actorAdminId:int("actorAdminId").notNull(),
 kind:mysqlEnum("kind",["cancel","compensate"]).notNull(),
 policy:varchar("policy",{length:32}).notNull(),
 requestDigest:varchar("requestDigest",{length:64}).notNull(),
 planDigest:varchar("planDigest",{length:64}).notNull(),
 evidenceSha256:varchar("evidenceSha256",{length:64}).notNull(),
 reason:varchar("reason",{length:500}).notNull(),
 periodStart:varchar("periodStart",{length:10}).notNull(),
 recognizedAt:timestamp("recognizedAt").notNull(),
 createdAt:timestamp("createdAt").defaultNow().notNull(),
},t=>({
 actorFk:foreignKey({name:"authorAdjustmentEvents_actor_fk",columns:[t.actorAdminId],foreignColumns:[users.id]}).onDelete("restrict"),
 requestUnique:uniqueIndex("authorAdjustmentEvents_request_unique").on(t.requestDigest),
}));
export const authorAdjustmentLines=mysqlTable("authorAdjustmentLines",{
 id:int("id").autoincrement().primaryKey(),
 eventId:int("eventId").notNull(),
 ledgerId:int("ledgerId").notNull(),
 cancelled:boolean("cancelled").notNull(),
 cashSatang:decimal("cashSatang",{precision:14,scale:0}).notNull(),
 authorReversalSatang:decimal("authorReversalSatang",{precision:14,scale:0}).notNull(),
 websiteReversalSatang:decimal("websiteReversalSatang",{precision:14,scale:0}).notNull(),
 pointReturnHundredths:decimal("pointReturnHundredths",{precision:14,scale:0}).notNull(),
 pointClawbackHundredths:decimal("pointClawbackHundredths",{precision:14,scale:0}).notNull(),
},t=>({
 eventFk:foreignKey({name:"authorAdjustmentLines_event_fk",columns:[t.eventId],foreignColumns:[authorAdjustmentEvents.id]}).onDelete("restrict"),
 ledgerFk:foreignKey({name:"authorAdjustmentLines_ledger_fk",columns:[t.ledgerId],foreignColumns:[authorEarningsLedger.id]}).onDelete("restrict"),
 eventLedgerUnique:uniqueIndex("authorAdjustmentLines_event_ledger_unique").on(t.eventId,t.ledgerId),
 ledgerIdx:index("authorAdjustmentLines_ledger_idx").on(t.ledgerId),
 valid:check("authorAdjustmentLines_check",sql`${t.cashSatang}>=0 AND ${t.authorReversalSatang}>=0 AND ${t.cashSatang}=${t.authorReversalSatang}+${t.websiteReversalSatang} AND ${t.pointReturnHundredths}>=0 AND ${t.pointClawbackHundredths}>=0 AND (${t.cancelled}=1 OR (${t.cashSatang}>0 AND ${t.authorReversalSatang}=0 AND ${t.pointReturnHundredths}=0 AND ${t.pointClawbackHundredths}=0))`),
}));
export const authorAdjustmentClaims=mysqlTable("authorAdjustmentClaims",{
 id:int("id").autoincrement().primaryKey(),
 eventId:int("eventId").notNull(),
 walletTransactionId:int("walletTransactionId"),
 pointsTransactionId:int("pointsTransactionId"),
 kind:mysqlEnum("kind",["wallet","points_refund","points_clawback"]).notNull(),
 amount:decimal("amount",{precision:14,scale:0}).notNull(),
},t=>({
 eventFk:foreignKey({name:"authorAdjustmentClaims_event_fk",columns:[t.eventId],foreignColumns:[authorAdjustmentEvents.id]}).onDelete("restrict"),
 walletFk:foreignKey({name:"authorAdjustmentClaims_wallet_fk",columns:[t.walletTransactionId],foreignColumns:[walletTransactions.id]}).onDelete("restrict"),
 pointsFk:foreignKey({name:"authorAdjustmentClaims_points_fk",columns:[t.pointsTransactionId],foreignColumns:[pointsTransactions.id]}).onDelete("restrict"),
 walletUnique:uniqueIndex("authorAdjustmentClaims_wallet_unique").on(t.walletTransactionId),
 pointsUnique:uniqueIndex("authorAdjustmentClaims_points_unique").on(t.pointsTransactionId),
 eventIdx:index("authorAdjustmentClaims_event_idx").on(t.eventId),
 valid:check("authorAdjustmentClaims_check",sql`${t.amount}>0 AND ((${t.kind}='wallet' AND ${t.walletTransactionId} IS NOT NULL AND ${t.pointsTransactionId} IS NULL) OR (${t.kind}<>'wallet' AND ${t.walletTransactionId} IS NULL AND ${t.pointsTransactionId} IS NOT NULL))`),
}));
export const authorAdjustmentSettlementEntries=mysqlTable("authorAdjustmentSettlementEntries",{
 lineId:int("lineId").primaryKey(),
 settlementId:int("settlementId").notNull(),
},t=>({
 lineFk:foreignKey({name:"authorAdjustmentSettlementEntries_line_fk",columns:[t.lineId],foreignColumns:[authorAdjustmentLines.id]}).onDelete("restrict"),
 settlementFk:foreignKey({name:"authorAdjustmentSettlementEntries_settlement_fk",columns:[t.settlementId],foreignColumns:[authorSettlements.id]}).onDelete("restrict"),
 settlementIdx:index("authorAdjustmentSettlementEntries_settlement_idx").on(t.settlementId),
}));
