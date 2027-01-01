import {
  LEASE_HELD_CODE,
  LEASE_LOST_CODE,
  LEASE_REQUIRED_CODE,
  NOT_ADMIN_ERR_MSG,
  SESSION_LEGACY_UNSLOTTED_CODE,
  SESSION_REVOKED_CODE,
  SESSION_SLOT_PENDING_CODE,
  UNAUTHED_ERR_MSG,
} from '@shared/const';
import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { pendingProcedures } from "./shutdown";
import type { TrpcContext } from "./context";
import { safeErrorSummary } from "../../scripts/lib/safeErrorSummary.mjs";
import {
  GOOGLE_CONNECTION_REQUIRED_CODE,
  GOOGLE_CONNECTION_REQUIRED_MESSAGE,
  isBlockedByGoogleMigrationGate,
} from "./googleMigrationGate";
import {
  ACCOUNT_MERGED_RELOGIN_REQUIRED_CODE,
  ACCOUNT_MERGED_RELOGIN_REQUIRED_MESSAGE,
  isCompletedAccountMergeSource,
} from "./accountMergeSessionGate";

/** Shown to the client for any error that was not deliberately raised by application code. */
export const GENERIC_INTERNAL_ERROR_MESSAGE = "Unable to process this request at this time. Please try again.";

/**
 * Error codes whose messages are written by this application on purpose and
 * are safe to show a user (validation failures, auth failures, missing
 * records). Every other code - most importantly INTERNAL_SERVER_ERROR, which
 * is what an unhandled database exception becomes - has its message replaced
 * with a generic one.
 *
 * SERVICE_UNAVAILABLE is included because every existing caller of this code
 * (server/helpers/storageErrorHandler.ts, server/routers.ts's image/media
 * upload paths, server/services/slipFileUploadService.ts's payment-slip
 * upload path) throws it only for a deliberately classified, non-leaking
 * condition (storage not configured / storage temporarily unavailable) with
 * a fixed, hand-written Thai message - never a forwarded `.message`, stack
 * trace, or raw SDK/driver error. Before this was added, every one of those
 * messages was being silently replaced by GENERIC_INTERNAL_ERROR_MESSAGE
 * (the exact customer-visible symptom of the payment-slip-upload
 * regression this was fixed for) - see trpc.test.ts's regression coverage.
 * INTERNAL_SERVER_ERROR is deliberately NOT added: unlike SERVICE_UNAVAILABLE,
 * it is Node/tRPC's own default for any uncaught exception (including a raw
 * database error), so most of its current uses are NOT deliberately-safe
 * messages - keeping it excluded is what makes the generic-message fallback
 * meaningful at all.
 */
const CLIENT_SAFE_ERROR_CODES = new Set([
  "UNAUTHORIZED",
  "FORBIDDEN",
  "BAD_REQUEST",
  "NOT_FOUND",
  "CONFLICT",
  "TOO_MANY_REQUESTS",
  "PAYLOAD_TOO_LARGE",
  "UNPROCESSABLE_CONTENT",
  "PRECONDITION_FAILED",
  "METHOD_NOT_SUPPORTED",
  "SERVICE_UNAVAILABLE",
]);

/**
 * True when `message` carries one of drizzle/mysql's own unmistakable leak
 * signatures - not a general SQL-keyword scan (bare words like "select",
 * "update", or "delete" appear constantly in ordinary English messages,
 * e.g. "Please select a payment method" or "Please update your address",
 * and would false-positive there), but the specific literal markers
 * drizzle-orm actually emits:
 *
 *   Failed query: select `id`, `userId` from `dailyCheckins` where ...
 *   params: 2160001,1
 *
 * This exists as defense-in-depth for a real gap: several existing
 * catch blocks in server/routers.ts rethrow a caught error's own
 * `.message` wrapped in an allowlisted code, e.g.
 * `throw new TRPCError({ code: "BAD_REQUEST", message: error?.message })`.
 * If the caught error ever turns out to be a raw, unwrapped drizzle
 * exception (a DB error inside orderService.approvePayment/rejectPayment,
 * for instance) rather than the deliberately-thrown application error
 * those call sites assume, `sanitizeTrpcErrorShape` must not trust the
 * "safe" code blindly - the message itself needs to be checked too.
 */
export function looksLikeRawDatabaseError(message: unknown): boolean {
  if (typeof message !== "string" || message.length === 0) return false;
  if (/failed\s+query/i.test(message)) return true;
  if (/\bparams\s*:/i.test(message)) return true;
  // drizzle/mysql render identifiers backtick-quoted - a SQL keyword
  // immediately followed by a backtick is not something a hand-written
  // English message would ever produce.
  if (/\b(select|insert|update|delete|create|alter|drop)\s*`/i.test(message)) return true;
  // A raw connection string, with or without embedded credentials.
  if (/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s'"]+@/i.test(message)) return true;
  return false;
}

/**
 * Sanitizes one tRPC error shape before it is serialized to the client.
 *
 * Exported so the exact function wired into `errorFormatter` below can be
 * unit-tested directly (errorFormatter only runs inside the HTTP adapter,
 * not for direct callers).
 *
 * - Intentional application errors (auth, validation, not-found, ...) keep
 *   their message, which is written by this codebase for the user - UNLESS
 *   the message itself looks like a raw drizzle/mysql exception (see
 *   looksLikeRawDatabaseError), in which case it is treated exactly like an
 *   unexpected error regardless of its code. A "safe" code is not, by
 *   itself, proof the message was hand-written by application code.
 * - Everything else - notably INTERNAL_SERVER_ERROR, which is what an
 *   unhandled drizzle/mysql exception normally becomes - is replaced with a
 *   generic message. drizzle embeds the failing SQL and its bound
 *   parameters in the error message, so passing it through leaks schema
 *   shape and user data.
 * - A stack trace is never shipped, for any code.
 * - `cause` is never copied into the response.
 */
export function sanitizeTrpcErrorShape(shape: any, error: { code: string }, logger: Pick<Console, "error"> = console): any {
  const causeCode = (error as any)?.cause?.code;
  const safeCauseCode =
    causeCode === "CHECKOUT_MAINTENANCE" || causeCode === "SLIP_PAYMENT_MAINTENANCE"
      ? causeCode
      : undefined;
  // Lets the client distinguish "you must connect Google" from any other
  // FORBIDDEN (e.g. NOT_ADMIN_ERR_MSG) without parsing the human-readable
  // (Thai, UI-owned) message text - see googleMigrationGate.ts. Never
  // carries anything beyond this one fixed literal - no userId, email, or
  // Google sub is ever attached to this error's cause.
  const safeAuthGateCode =
    causeCode === GOOGLE_CONNECTION_REQUIRED_CODE ||
    causeCode === ACCOUNT_MERGED_RELOGIN_REQUIRED_CODE ||
    causeCode === SESSION_SLOT_PENDING_CODE ||
    causeCode === SESSION_LEGACY_UNSLOTTED_CODE ||
    causeCode === LEASE_HELD_CODE ||
    causeCode === LEASE_LOST_CODE ||
    causeCode === LEASE_REQUIRED_CODE ||
    causeCode === SESSION_REVOKED_CODE
      ? causeCode
      : undefined;
  const safeShape = {
    ...shape,
    data: { ...shape?.data, stack: undefined, maintenanceCode: safeCauseCode, authGateCode: safeAuthGateCode },
  };

  const rawMessage = shape?.message ?? (error as any)?.message;
  const isSafeCode = CLIENT_SAFE_ERROR_CODES.has(error.code);
  const isDisguisedDatabaseError = looksLikeRawDatabaseError(rawMessage);

  if (isSafeCode && !isDisguisedDatabaseError) {
    return safeShape;
  }

  // Unexpected failure (or a database error disguised behind a "safe"
  // code): keep the real diagnostic server-side only, in sanitized form
  // (code/errno/sqlState plus the underlying driver message, never SQL
  // text or bound parameters).
  logger.error(
    `[trpc] ${error.code}${isDisguisedDatabaseError ? " (raw DB error behind an allowlisted code)" : ""} on unexpected error: ${safeErrorSummary(error)}`
  );

  return {
    ...safeShape,
    message: GENERIC_INTERNAL_ERROR_MESSAGE,
    data: {
      ...safeShape.data,
      message: GENERIC_INTERNAL_ERROR_MESSAGE,
    },
  };
}

// Global tRPC error sanitization. Previously there was no errorFormatter at
// all, so an unhandled database exception was serialized to the browser with
// drizzle's full message - including "Failed query: select ... from
// dailyCheckins" and "params: <real user ids>". Applying this centrally
// (rather than per-procedure) covers every current and future procedure by
// construction.
const t = initTRPC.context<TrpcContext>().create({
  transformer: superjson,
  errorFormatter: ({ shape, error }) => sanitizeTrpcErrorShape(shape, error),
});

export const router = t.router;
const trackedProcedure = t.procedure.use(({ next }) => pendingProcedures.run(() => next()));
export const publicProcedure = trackedProcedure;

const requireUser = t.middleware(async opts => {
  const { ctx, next } = opts;

  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  }

  // R8B-4E — belt-and-suspenders terminal guard: ctx.authSession is decided
  // upstream (resolveRegistryRow's floor + last-read assertions), so a
  // terminal row can never legitimately reach here. This in-memory check
  // costs no query and makes the floor explicit on EVERY user-bearing chain
  // — both authenticatedProcedure (whose slot gate below only names
  // pending_choice) and the sessionSelfProcedure allowlist (list/resolve/
  // logout), which deliberately has no slot gate.
  if (ctx.authSession && (ctx.authSession.status === "revoked" || ctx.authSession.status === "superseded")) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This session is no longer active - please sign in again.",
      cause: { code: SESSION_REVOKED_CODE },
    });
  }

  return next({
    ctx: {
      ...ctx,
      user: ctx.user,
    },
  });
});

/**
 * Requires only that a real session is attached (ctx.user is non-null) -
 * NOT the mandatory Google-migration gate below. This is the procedure
 * type for the small, explicit allowlist of things a signed-in-but-not-yet-
 * Google-connected user must still be able to call: auth.googleConnected
 * (the query the gate itself depends on - it would be a deadlock if this
 * were gated), auth.logout, auth.me, and any admin-only procedure (see
 * routers.ts's local adminProcedure, which is now built on THIS, not on
 * protectedProcedure below, specifically so an admin action is never
 * blocked by a customer-facing migration gate).
 */
// R2/F4 (exact pending allowlist): the pending gate lives on
 // authenticatedProcedure itself so EVERY business chain (protected,
 // admin, authorCatalog/authorContent, payments-admin, nqa-admin,
 // merge-aware) is covered architecturally. The session-management
 // allowlist (auth.sessions.*) is built on sessionSelfProcedure below —
 // same auth, no session gate — because a pending_choice session must
 // still be able to list and resolve its own chooser. auth.me/auth.logout
 // are publicProcedure and unaffected.
// R2 Reader Session Controls (C1/F4): the pending gate lives on
// authenticatedProcedure itself so EVERY business chain (protected,
// admin, authorCatalog/authorContent, payments-admin, nqa-admin,
// merge-aware) is covered architecturally. The session-management
// allowlist (auth.sessions.*) is built on sessionSelfProcedure below —
// same auth, no session gate — because a pending_choice session must
// still be able to list and resolve its own chooser. auth.me/auth.logout
// are publicProcedure and unaffected. unslotted_legacy is deliberately
// NOT blocked at any gate: it keeps its non-reading rights and is
// enforced by the per-surface paid predicate instead.
const requireSessionSlotResolved = t.middleware(async opts => {
  const { next } = opts;
  if (
    process.env.READER_SESSION_CONTROLS === "true" &&
    opts.ctx.authSession?.status === "pending_choice"
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Choose a session to sign out before continuing.",
      cause: { code: SESSION_SLOT_PENDING_CODE },
    });
  }
  // R8B-4E — explicit terminal rejection on the slot-gated chain too (the
  // requireUser guard already covers it on every chain; kept here so this
  // gate's contract names all three non-servable statuses outright).
  if (
    opts.ctx.authSession &&
    (opts.ctx.authSession.status === "revoked" || opts.ctx.authSession.status === "superseded")
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This session is no longer active - please sign in again.",
      cause: { code: SESSION_REVOKED_CODE },
    });
  }
  // Pure gate: throws for pending_choice/terminal, otherwise passes the ctx through.
  return next();
});

export const authenticatedProcedure = trackedProcedure
  .use(requireUser)
  .use(requireSessionSlotResolved);

// Allowlist chain: identical auth (requireUser) WITHOUT the pending gate.
export const sessionSelfProcedure = trackedProcedure.use(requireUser);

const requireAccountMergeSessionCurrent = t.middleware(async opts => {
  const { ctx, next } = opts;
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  }
  if (await isCompletedAccountMergeSource(ctx.user)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: ACCOUNT_MERGED_RELOGIN_REQUIRED_MESSAGE,
      cause: { code: ACCOUNT_MERGED_RELOGIN_REQUIRED_CODE },
    });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

/**
 * Authenticated procedure that deliberately bypasses the Google-connection
 * migration gate but still refuses a stale Source session after a completed
 * Advanced Account Merge. Recovery customer mutations use this surface so a
 * merged Source cannot create/cancel requests while auth status/logout remain
 * reachable for the explicit re-login UX.
 */
export const mergeAwareAuthenticatedProcedure = authenticatedProcedure.use(requireAccountMergeSessionCurrent);

const requireGoogleMigrationComplete = t.middleware(async opts => {
  const { ctx, next } = opts;

  // Unreachable in practice - this middleware is only ever chained after
  // authenticatedProcedure's requireUser (see protectedProcedure below),
  // which already guarantees ctx.user is non-null. Kept as an explicit
  // check (rather than a non-null assertion) purely so TypeScript can
  // prove it below without one - t.middleware is defined standalone, so
  // its own inferred ctx type doesn't know about whatever it's later
  // chained onto. This runs BEFORE the admin bypass right below, so an
  // admin's own account still has to be authenticated exactly like any
  // other user - the bypass only ever skips the Google-connection check,
  // never the authentication requirement itself.
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  }

  // Admins bypass the Google-connection migration gate entirely. This is
  // a SEPARATE case from adminProcedure below (built on
  // authenticatedProcedure, so an admin-only procedure never reaches this
  // middleware at all) - this instead covers an admin's own account
  // calling an ORDINARY protectedProcedure-gated endpoint (wallet,
  // points, profile, reading a member-only episode, ...), which every
  // signed-in user, admin included, can still do. Without this, an admin
  // who happened to have no linked Google identity yet would see
  // GOOGLE_CONNECTION_REQUIRED_MESSAGE on those ordinary endpoints even
  // though isBlockedByGoogleMigrationGate's own docstring assumed that
  // could never happen. Does not touch AUTH_REQUIRE_GOOGLE_CONNECTION,
  // does not weaken adminProcedure's own role check below, and does not
  // change anything for a role: "user" account, which still goes through
  // isBlockedByGoogleMigrationGate exactly as before.
  if (ctx.user.role === "admin") {
    return next({ ctx: { ...ctx, user: ctx.user } });
  }

  // isBlockedByGoogleMigrationGate itself no-ops (returns false, no
  // database read) whenever the gate isn't active, so this is a zero-cost
  // no-op in manus/google mode.
  if (await isBlockedByGoogleMigrationGate(ctx.user)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: GOOGLE_CONNECTION_REQUIRED_MESSAGE,
      cause: { code: GOOGLE_CONNECTION_REQUIRED_CODE },
    });
  }

  // Re-asserts ctx.user (already non-null here, narrowed by
  // authenticatedProcedure's requireUser) the same way requireUser itself
  // does - without this, TypeScript's inference for this middleware's
  // output context widens ctx.user back to nullable for every downstream
  // protectedProcedure, which is exactly the class of error this narrowing
  // trick exists to prevent (a compile-time guarantee, not just a runtime
  // check, that a protectedProcedure handler can use ctx.user.id directly).
  return next({ ctx: { ...ctx, user: ctx.user } });
});

/**
 * The procedure type for ordinary signed-in "business actions" (bookshelf,
 * wallet, points, orders, payments, purchases, wishlist, reading a
 * member-only episode, editing profile data, ...). Built on
 * authenticatedProcedure (auth + session gate already applied upstream) plus
 * the mandatory Google-migration gate - so EVERY router that already used
 * protectedProcedure is covered by this central middleware automatically,
 * with no per-router edits needed. Anything that must remain reachable
 * even while a user is gated (see authenticatedProcedure's docstring) must
 * use authenticatedProcedure instead, never this one.
 */
export const protectedProcedure = mergeAwareAuthenticatedProcedure.use(requireGoogleMigrationComplete);

export const adminProcedure = authenticatedProcedure.use(
  t.middleware(async opts => {
    const { ctx, next } = opts;

    if (!ctx.user || ctx.user.role !== 'admin') {
      throw new TRPCError({ code: "FORBIDDEN", message: NOT_ADMIN_ERR_MSG });
    }

    return next({
      ctx: {
        ...ctx,
        user: ctx.user,
      },
    });
  }),
);

/**
 * Author-or-admin catalog procedures. This is a separate guard from
 * adminProcedure. Platform, payment, user, and Workspace routes stay on
 * adminProcedure and still reject every author.
 *
 * Admins take the same session shape they already had. Authors additionally
 * fail closed when their session is a completed account-merge Source.
 */
export const authorContentProcedure = authenticatedProcedure.use(
  t.middleware(async opts => {
    const { ctx, next } = opts;
    if (!ctx.user || (ctx.user.role !== "admin" && ctx.user.role !== "author")) {
      throw new TRPCError({ code: "FORBIDDEN", message: NOT_ADMIN_ERR_MSG });
    }
    if (await isCompletedAccountMergeSource(ctx.user)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: ACCOUNT_MERGED_RELOGIN_REQUIRED_MESSAGE,
        cause: { code: ACCOUNT_MERGED_RELOGIN_REQUIRED_CODE },
      });
    }
    return next({
      ctx: {
        ...ctx,
        user: ctx.user,
      },
    });
  }),
);
