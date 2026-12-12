import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { PLUGIN_CAPABILITIES, PLUGIN_PERMISSION_SCOPES, PLUGIN_SCOPE_CONSENT_COPY, PLUGIN_V1_ENABLED_CAPABILITIES } from "../controlPlane";
import {
  CATALOG_DRAFT_TOOL_JSON_SCHEMAS,
  CATALOG_DRAFT_TOOL_SCHEMAS,
  CatalogEpisodeBatchCreateArgsSchema,
  CatalogEpisodeCreateArgsSchema,
  CatalogEpisodeDraftFieldsSchema,
  CatalogEpisodeUpdateArgsSchema,
  CatalogNovelCreateArgsSchema,
  CatalogNovelUpdateArgsSchema,
  PLUGIN_CATALOG_DRAFT_BATCH_MAX_EPISODES,
  PLUGIN_CATALOG_DRAFT_BATCH_MAX_TOTAL_CHARS,
  PLUGIN_CATALOG_DRAFT_CONTENT_MAX_CHARS,
  PLUGIN_CATALOG_DRAFT_TITLE_MAX_CHARS,
  catalogDraftBatchTotalChars,
  catalogDraftIdempotencyKeyForm,
  catalogDraftPayloadSha256,
} from "./catalogDraft";

// Unit coverage of the 002C argument schemas, the JSON Schema derived from
// them and the idempotency fingerprint. No database is touched: these pin
// WHAT a draft write can carry before any authorization or lock is involved.

const DRAFT_TOOLS = Object.keys(CATALOG_DRAFT_TOOL_SCHEMAS);

const KEY = "draft-novel-0001";
const REVISION = "a".repeat(64);

const episode = { episodeNumber: "1", title: "ตอนที่ 1" };

const valid: Record<string, Record<string, unknown>> = {
  "catalog.novel.create_draft": { title: "นิยายใหม่", idempotencyKey: KEY },
  "catalog.novel.update_draft": { novelId: 9, expectedRevision: REVISION, title: "นิยายใหม่", idempotencyKey: KEY },
  "catalog.episode.create_draft": { novelId: 9, ...episode, idempotencyKey: KEY },
  "catalog.episode.update_draft": { episodeId: 41, expectedRevision: REVISION, title: "ตอนที่ 1 ใหม่", idempotencyKey: KEY },
  "catalog.episode.batch_create_drafts": { novelId: 9, episodes: [episode], idempotencyKey: KEY },
};

describe("002C argument schemas", () => {
  it("every 002C tool has a schema and a JSON Schema, and the registry holds no draft tool without one", () => {
    const draftCapabilities = Object.keys(PLUGIN_CAPABILITIES).filter(
      name => PLUGIN_CAPABILITIES[name as keyof typeof PLUGIN_CAPABILITIES].effect === "MUTATION" && name.startsWith("catalog.")
    );
    expect(DRAFT_TOOLS.sort()).toEqual(draftCapabilities.sort());
    expect(Object.keys(CATALOG_DRAFT_TOOL_JSON_SCHEMAS).sort()).toEqual(DRAFT_TOOLS.sort());
    for (const name of DRAFT_TOOLS) {
      expect(PLUGIN_V1_ENABLED_CAPABILITIES as readonly string[], name).toContain(name);
    }
  });

  it("accepts the valid arguments of each tool and drops nothing that was sent", () => {
    for (const name of DRAFT_TOOLS) {
      const schema = CATALOG_DRAFT_TOOL_SCHEMAS[name as keyof typeof CATALOG_DRAFT_TOOL_SCHEMAS];
      const parsed = schema.safeParse(valid[name]);
      expect(parsed.success, name).toBe(true);
    }
  });

  it("carries a draft's own fields only - never publication, sale mode, a file, or an actor / account / owner selector", () => {
    const forbidden = [
      "isPublished",
      "publishedAt",
      "firstPublishedAt",
      "publicationStatus",
      "saleMode",
      "fileUrl",
      "coverImageUrl",
      "userId",
      "actorUserId",
      "authorUserId",
      "ownerUserId",
      "author",
      "slug",
      "wordCount",
    ];
    const propertyNames = new Set<string>();
    for (const schema of [
      CatalogNovelCreateArgsSchema,
      CatalogNovelUpdateArgsSchema,
      CatalogEpisodeCreateArgsSchema,
      CatalogEpisodeUpdateArgsSchema,
      CatalogEpisodeBatchCreateArgsSchema,
      CatalogEpisodeDraftFieldsSchema,
    ]) {
      for (const key of Object.keys(schema.shape)) propertyNames.add(key);
    }
    for (const name of forbidden) expect(propertyNames.has(name), name).toBe(false);
    // Nothing can smuggle one in either: every object is closed.
    expect(CatalogNovelCreateArgsSchema.safeParse({ ...valid["catalog.novel.create_draft"], publicationStatus: "published" }).success).toBe(false);
    expect(CatalogEpisodeCreateArgsSchema.safeParse({ ...valid["catalog.episode.create_draft"], isPublished: true }).success).toBe(false);
    expect(CatalogEpisodeUpdateArgsSchema.safeParse({ ...valid["catalog.episode.update_draft"], authorUserId: 7 }).success).toBe(false);
    expect(
      CatalogEpisodeBatchCreateArgsSchema.safeParse({ novelId: 9, episodes: [{ ...episode, saleMode: "package" }], idempotencyKey: KEY }).success
    ).toBe(false);
  });

  it("requires the idempotency key on every tool, and shapes it: 8-255 characters out of letters, digits and . _ : -", () => {
    for (const name of DRAFT_TOOLS) {
      const { idempotencyKey: _key, ...withoutKey } = valid[name];
      const schema = CATALOG_DRAFT_TOOL_SCHEMAS[name as keyof typeof CATALOG_DRAFT_TOOL_SCHEMAS];
      expect(schema.safeParse(withoutKey).success, `${name} without a key`).toBe(false);
    }
    for (const bad of ["", "short", "has space", "thai-ไทย", "line\nbreak", "x".repeat(256), "quote\"key"]) {
      expect(CatalogNovelCreateArgsSchema.safeParse({ ...valid["catalog.novel.create_draft"], idempotencyKey: bad }).success, bad).toBe(false);
    }
    expect(CatalogNovelCreateArgsSchema.safeParse({ ...valid["catalog.novel.create_draft"], idempotencyKey: "a.b_C:9-x" }).success).toBe(true);
    expect(CatalogNovelCreateArgsSchema.safeParse({ ...valid["catalog.novel.create_draft"], idempotencyKey: "x".repeat(255) }).success).toBe(true);
  });

  it("requires expectedRevision on both updates, as the 64-hex digest the read tools return", () => {
    for (const name of ["catalog.novel.update_draft", "catalog.episode.update_draft"]) {
      const { expectedRevision: _revision, ...withoutRevision } = valid[name];
      const schema = CATALOG_DRAFT_TOOL_SCHEMAS[name as keyof typeof CATALOG_DRAFT_TOOL_SCHEMAS];
      expect(schema.safeParse(withoutRevision).success, `${name} without a revision`).toBe(false);
      for (const bad of ["", "a".repeat(63), "A".repeat(64), "g".repeat(64), REVISION + "0", 7, null]) {
        expect(schema.safeParse({ ...valid[name], expectedRevision: bad }).success, `${name} with ${String(bad)}`).toBe(false);
      }
    }
  });

  it("requires the id of the novel or episode the write is about - the caller never names an account", () => {
    const create = CatalogEpisodeCreateArgsSchema.safeParse({ ...episode, idempotencyKey: KEY });
    expect(create.success).toBe(false);
    const update = CatalogEpisodeUpdateArgsSchema.safeParse({ ...valid["catalog.episode.update_draft"], episodeId: 0 });
    expect(update.success).toBe(false);
    expect(CatalogNovelUpdateArgsSchema.safeParse({ ...valid["catalog.novel.update_draft"], novelId: 1.5 }).success).toBe(false);
  });

  it("bounds a title, a description and one episode's text, and keeps the price a decimal string", () => {
    expect(CatalogNovelCreateArgsSchema.safeParse({ ...valid["catalog.novel.create_draft"], title: " " }).success).toBe(false);
    expect(
      CatalogNovelCreateArgsSchema.safeParse({ ...valid["catalog.novel.create_draft"], title: "x".repeat(PLUGIN_CATALOG_DRAFT_TITLE_MAX_CHARS + 1) }).success
    ).toBe(false);
    expect(CatalogEpisodeCreateArgsSchema.safeParse({ ...valid["catalog.episode.create_draft"], content: "x".repeat(PLUGIN_CATALOG_DRAFT_CONTENT_MAX_CHARS) }).success).toBe(true);
    expect(
      CatalogEpisodeCreateArgsSchema.safeParse({ ...valid["catalog.episode.create_draft"], content: "x".repeat(PLUGIN_CATALOG_DRAFT_CONTENT_MAX_CHARS + 1) }).success
    ).toBe(false);
    // The schema bounds the SHAPE of a price; whether it may be 0 is decided per write (free or not).
    for (const price of ["45", "45.5", "45.50", "0", "0.00"]) {
      expect(CatalogEpisodeCreateArgsSchema.safeParse({ ...valid["catalog.episode.create_draft"], price }).success, price).toBe(true);
    }
    for (const price of ["-1.00", "1,000", "abc", "1.234", "123456789.00", ""]) {
      expect(CatalogEpisodeCreateArgsSchema.safeParse({ ...valid["catalog.episode.create_draft"], price }).success, price).toBe(false);
    }
  });

  it("takes the content format the website knows, and a positive sort order", () => {
    for (const format of ["plain_text", "markdown", "html"]) {
      expect(CatalogEpisodeCreateArgsSchema.safeParse({ ...valid["catalog.episode.create_draft"], contentFormat: format }).success, format).toBe(true);
    }
    expect(CatalogEpisodeCreateArgsSchema.safeParse({ ...valid["catalog.episode.create_draft"], contentFormat: "pdf" }).success).toBe(false);
    expect(CatalogEpisodeCreateArgsSchema.safeParse({ ...valid["catalog.episode.create_draft"], sortOrder: 1 }).success).toBe(true);
    for (const sortOrder of [0, -1, 1.5]) {
      expect(CatalogEpisodeCreateArgsSchema.safeParse({ ...valid["catalog.episode.create_draft"], sortOrder }).success, String(sortOrder)).toBe(false);
    }
  });

  it("bounds a batch: 1 to 20 closed items, each shaped like catalog.episode.create_draft", () => {
    const batch = (count: number) => ({
      novelId: 9,
      episodes: Array.from({ length: count }, (_, index) => ({ ...episode, episodeNumber: String(index + 1) })),
      idempotencyKey: KEY,
    });
    expect(CatalogEpisodeBatchCreateArgsSchema.safeParse(batch(0)).success).toBe(false);
    expect(CatalogEpisodeBatchCreateArgsSchema.safeParse(batch(1)).success).toBe(true);
    expect(CatalogEpisodeBatchCreateArgsSchema.safeParse(batch(PLUGIN_CATALOG_DRAFT_BATCH_MAX_EPISODES)).success).toBe(true);
    expect(CatalogEpisodeBatchCreateArgsSchema.safeParse(batch(PLUGIN_CATALOG_DRAFT_BATCH_MAX_EPISODES + 1)).success).toBe(false);
    // An item carries no novelId and no key of its own: the batch is ONE write.
    expect(
      CatalogEpisodeBatchCreateArgsSchema.safeParse({ ...batch(1), episodes: [{ ...episode, novelId: 10 }] }).success
    ).toBe(false);
    expect(
      CatalogEpisodeBatchCreateArgsSchema.safeParse({ ...batch(1), episodes: [{ ...episode, idempotencyKey: KEY }] }).success
    ).toBe(false);
  });

  it("derives a closed tools/list inputSchema from each argument schema, naming exactly what is required", () => {
    type JsonSchema = { type: string; additionalProperties: boolean; required: string[]; properties: Record<string, Record<string, unknown>> };
    const required: Record<string, string[]> = {
      "catalog.novel.create_draft": ["idempotencyKey", "title"],
      "catalog.novel.update_draft": ["expectedRevision", "idempotencyKey", "novelId"],
      "catalog.episode.create_draft": ["episodeNumber", "idempotencyKey", "novelId", "title"],
      "catalog.episode.update_draft": ["episodeId", "expectedRevision", "idempotencyKey"],
      "catalog.episode.batch_create_drafts": ["episodes", "idempotencyKey", "novelId"],
    };
    for (const name of DRAFT_TOOLS) {
      const schema = CATALOG_DRAFT_TOOL_JSON_SCHEMAS[name as keyof typeof CATALOG_DRAFT_TOOL_JSON_SCHEMAS] as unknown as JsonSchema;
      expect(schema.type, name).toBe("object");
      expect(schema.additionalProperties, name).toBe(false);
      expect([...schema.required].sort(), name).toEqual(required[name]);
      // Every property is described - the model reads these.
      for (const [property, definition] of Object.entries(schema.properties)) {
        expect(typeof definition.description, `${name}.${property}`).toBe("string");
      }
      expect(JSON.stringify(schema), name).not.toContain("$schema");
    }
    const key = (CATALOG_DRAFT_TOOL_JSON_SCHEMAS["catalog.novel.create_draft"].properties as Record<string, Record<string, unknown>>).idempotencyKey;
    expect(key.minLength).toBe(8);
    expect(key.maxLength).toBe(255);
    const revision = (CATALOG_DRAFT_TOOL_JSON_SCHEMAS["catalog.novel.update_draft"].properties as Record<string, Record<string, unknown>>).expectedRevision;
    expect(revision.pattern).toBe("^[0-9a-f]{64}$");
    const batch = CATALOG_DRAFT_TOOL_JSON_SCHEMAS["catalog.episode.batch_create_drafts"];
    const episodesSchema = (batch.properties as Record<string, Record<string, unknown>>).episodes;
    expect(episodesSchema.minItems).toBe(1);
    expect(episodesSchema.maxItems).toBe(PLUGIN_CATALOG_DRAFT_BATCH_MAX_EPISODES);
    expect((episodesSchema.items as { additionalProperties: boolean }).additionalProperties).toBe(false);
    expect(Object.keys((episodesSchema.items as { properties: Record<string, unknown> }).properties).sort()).toEqual(
      Object.keys(CatalogEpisodeDraftFieldsSchema.shape).sort()
    );
  });
});

describe("002C idempotency fingerprint", () => {
  const args = {
    novelId: 9,
    episodeNumber: "12",
    title: "ตอนที่ 12",
    content: "เนื้อหา 👍🏽",
    isFree: false,
    price: "45.00",
    idempotencyKey: KEY,
  };

  it("is a sha256 hex digest that does not depend on the order the arguments were sent in", () => {
    const digest = catalogDraftPayloadSha256(args);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    const reordered = Object.fromEntries(Object.entries(args).reverse());
    expect(catalogDraftPayloadSha256(reordered)).toBe(digest);
    expect(catalogDraftPayloadSha256({ ...args, price: "45.01" })).not.toBe(digest);
    expect(catalogDraftPayloadSha256({ ...args, content: `${args.content} ` })).not.toBe(digest);
  });

  it("leaves the idempotency key itself out - the key names the write, it is not part of what was written", () => {
    expect(catalogDraftPayloadSha256({ ...args, idempotencyKey: "another-key-0002" })).toBe(catalogDraftPayloadSha256(args));
  });

  it("is stable for text and nested batches", () => {
    const batch = { novelId: 9, episodes: [episode, { episodeNumber: "2", title: "b" }], idempotencyKey: KEY };
    expect(catalogDraftPayloadSha256(batch)).toBe(catalogDraftPayloadSha256(JSON.parse(JSON.stringify(batch))));
    expect(catalogDraftPayloadSha256({ ...batch, episodes: [...batch.episodes].reverse() })).not.toBe(catalogDraftPayloadSha256(batch));
  });

  it("is taken over the PARSED arguments: two requests that differ only in surrounding whitespace of a trimmed field are one write", () => {
    const parsed = CatalogEpisodeCreateArgsSchema.parse(args);
    const padded = CatalogEpisodeCreateArgsSchema.parse({ ...args, title: `  ${args.title}  `, episodeNumber: ` ${args.episodeNumber} ` });
    expect(catalogDraftPayloadSha256(padded)).toBe(catalogDraftPayloadSha256(parsed));
  });

  it("compares a key without regard to case, so two spellings are one key on every engine", () => {
    expect(catalogDraftIdempotencyKeyForm("Draft-Novel-0001")).toBe(catalogDraftIdempotencyKeyForm("draft-novel-0001"));
  });

  it("counts a batch's text in UTF-16 code units", () => {
    // "วรรณ" is four code units; "👍🏽" is four too (two code points, each a surrogate pair).
    expect(catalogDraftBatchTotalChars([{ content: "abc" }, {}, { content: "วรรณ" }, { content: "👍🏽" }])).toBe(11);
    expect(catalogDraftBatchTotalChars([{ content: "x".repeat(PLUGIN_CATALOG_DRAFT_BATCH_MAX_TOTAL_CHARS + 1) }])).toBe(
      PLUGIN_CATALOG_DRAFT_BATCH_MAX_TOTAL_CHARS + 1
    );
  });
});

describe("002C scopes", () => {
  const draftTools = Object.keys(PLUGIN_CAPABILITIES).filter(name => DRAFT_TOOLS.includes(name));

  it("the five writes sit behind the two write scopes, each declared in the registry with consent copy", () => {
    for (const name of draftTools) {
      const scope = PLUGIN_CAPABILITIES[name as keyof typeof PLUGIN_CAPABILITIES].requiredScope;
      expect(["catalog:write", "episode:write"], name).toContain(scope);
      expect(PLUGIN_PERMISSION_SCOPES, name).toContain(scope);
    }
    for (const scope of ["catalog:write", "episode:write"]) {
      expect(PLUGIN_SCOPE_CONSENT_COPY[scope as "catalog:write" | "episode:write"].label.length).toBeGreaterThan(0);
      expect(PLUGIN_SCOPE_CONSENT_COPY[scope as "catalog:write" | "episode:write"].detail.length).toBeGreaterThan(0);
    }
  });
});
