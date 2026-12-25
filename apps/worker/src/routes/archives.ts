/**
 * Read-only archive routes (spec §12.2).
 *
 * POST   /api/v1/archives     — atomically freeze current sheet + reset to blank
 * GET    /api/v1/archives     — list lightweight encrypted metadata + storage
 * GET    /api/v1/archives/:id — fetch one immutable archive (supports 304)
 * DELETE /api/v1/archives/:id — delete one archive and release unreferenced media
 *
 * Deliberately no PUT/PATCH: archives are strictly read-only.
 */

import { Hono } from "hono";

import type { AppBindings } from "../context.ts";
import { clientBucketKey, enforceRateLimit, rateLimitScale, requireAuth } from "../context.ts";
import { assertWriteRequestAllowed, touchSession } from "../auth/sessions.ts";
import { badRequest, notFound, preconditionRequired } from "../errors.ts";
import { loadDocument, normalizeEtag } from "../document/store.ts";
import {
  archiveEtagFor,
  archiveExistsForAccount,
  createArchiveAndReset,
  deleteArchive,
  getArchiveDetail,
  listArchives,
  parseArchiveCreate,
} from "../archive/store.ts";
import { nowMs } from "../util.ts";

const routes = new Hono<AppBindings>();

routes.post("/archives", async (c) => {
  const auth = await requireAuth(c);
  assertWriteRequestAllowed(c.req.raw, auth.via, c.env);
  if (auth.scope !== "active") {
    throw badRequest("active session required");
  }
  await enforceRateLimit(c, {
    bucketKey: await clientBucketKey(c, "archives:create"),
    limit: 30 * rateLimitScale(c.env),
    windowMs: 60_000,
  });

  const ifMatch = c.req.header("if-match");
  if (!ifMatch) throw preconditionRequired("If-Match is required");

  const row = await loadDocument(c.env, auth.accountId);
  if (!row) throw notFound("document not found");

  const parsed = await parseArchiveCreate(c.req.raw, auth.accountId, row.id);
  const result = await createArchiveAndReset(c.env, {
    accountId: auth.accountId,
    row,
    ifMatch,
    parsed,
    now: nowMs(),
  });

  await touchSession(c.env, auth);
  c.header("etag", result.document.etag);
  c.header("cache-control", "private, no-store");
  return c.json(
    {
      archive: result.archive,
      document: result.document,
    },
    result.replayed ? 200 : 201,
  );
});

routes.get("/archives", async (c) => {
  const auth = await requireAuth(c);
  if (auth.scope !== "active") {
    throw badRequest("active session required");
  }
  await touchSession(c.env, auth);
  const result = await listArchives(c.env, auth.accountId);
  c.header("cache-control", "private, no-store");
  return c.json(result);
});

function matchesIfNoneMatch(header: string, etag: string): boolean {
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  for (const part of trimmed.split(",")) {
    const token = part.trim();
    if (token === "*" || (token.length > 0 && normalizeEtag(token) === etag)) {
      return true;
    }
  }
  return false;
}

routes.get("/archives/:id", async (c) => {
  const auth = await requireAuth(c);
  if (auth.scope !== "active") {
    throw badRequest("active session required");
  }
  await touchSession(c.env, auth);

  const archiveId = c.req.param("id");
  const ifNoneMatch = c.req.header("if-none-match");
  if (ifNoneMatch) {
    const exists = await archiveExistsForAccount(c.env, auth.accountId, archiveId);
    if (!exists) throw notFound("archive not found");
    const etag = archiveEtagFor(archiveId);
    if (matchesIfNoneMatch(ifNoneMatch, etag)) {
      c.header("etag", etag);
      c.header("cache-control", "private, no-store");
      return c.body(null, 304);
    }
  }

  const archive = await getArchiveDetail(c.env, auth.accountId, archiveId);
  c.header("etag", archiveEtagFor(archive.archiveId));
  c.header("cache-control", "private, no-store");
  return c.json(archive);
});

routes.delete("/archives/:id", async (c) => {
  const auth = await requireAuth(c);
  assertWriteRequestAllowed(c.req.raw, auth.via, c.env);
  if (auth.scope !== "active") {
    throw badRequest("active session required");
  }
  await enforceRateLimit(c, {
    bucketKey: await clientBucketKey(c, "archives:delete"),
    limit: 60 * rateLimitScale(c.env),
    windowMs: 60_000,
  });

  await deleteArchive(c.env, {
    accountId: auth.accountId,
    archiveId: c.req.param("id"),
    now: nowMs(),
  });
  await touchSession(c.env, auth);
  c.header("cache-control", "private, no-store");
  return c.json({ ok: true });
});

export const archiveRoutes = routes;
