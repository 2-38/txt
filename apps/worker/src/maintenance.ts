/**
 * Scheduled maintenance (spec §5.3, §11.8, §15).
 *
 * - Cleans stale pending accounts (24h).
 * - Purges expired and long-revoked sessions.
 * - Removes unreferenced ready media after the 24h grace period.
 * - Retries unfinished/cancelled multipart cleanup.
 * - Finishes account deletion by removing ciphertext objects.
 *
 * Note: the grace period exists for cleanup/conflict/undo safety, not as a
 * trash can. A failed R2 delete is retried rather than silently dropped.
 */

import type { Env } from "./types.ts";
import { nowMs } from "./util.ts";
import { finalizeDeletion } from "./media/store.ts";

const MEDIA_BATCH = 25;

export async function runMaintenance(env: Env, _event?: ScheduledController): Promise<void> {
  const now = nowMs();

  await cleanStalePendingAccounts(env, now);
  await cleanExpiredChallenges(env, now);
  await purgeDeadCredentials(env, now);
  await cleanUnreferencedMedia(env, now);
  await cleanStaleUploads(env, now);
  await finishAccountDeletions(env, now);
}

async function cleanStalePendingAccounts(env: Env, now: number): Promise<void> {
  const cutoff = now - 24 * 60 * 60 * 1000;
  const stale = await env.DB.prepare(
    `SELECT id FROM accounts WHERE status = 'pending' AND created_at < ?1 LIMIT 50`,
  )
    .bind(cutoff)
    .all<{ id: string }>();
  for (const account of stale.results ?? []) {
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM key_envelopes WHERE account_id = ?1`).bind(account.id),
      env.DB.prepare(`DELETE FROM challenges WHERE account_id = ?1`).bind(account.id),
      env.DB.prepare(`DELETE FROM sessions WHERE account_id = ?1`).bind(account.id),
      env.DB.prepare(`DELETE FROM credentials WHERE account_id = ?1`).bind(account.id),
      env.DB.prepare(`DELETE FROM accounts WHERE id = ?1 AND status = 'pending'`).bind(account.id),
    ]);
  }
}

async function cleanExpiredChallenges(env: Env, now: number): Promise<void> {
  await env.DB.prepare(`DELETE FROM challenges WHERE expires_at < ?1`)
    .bind(now - 60 * 60 * 1000)
    .run();
  await env.DB.prepare(`DELETE FROM rate_limits WHERE window_start < ?1`)
    .bind(now - 24 * 60 * 60 * 1000)
    .run();
}

/**
 * Token hashes that can never authorize anything again are not kept: an
 * expired or long-revoked session and an operation record past its expiry
 * only add to what a database copy reveals (spec §14). Recently revoked rows
 * stay for a day so a session list read right after a revocation is still
 * coherent.
 */
async function purgeDeadCredentials(env: Env, now: number): Promise<void> {
  const dayAgo = now - 24 * 60 * 60 * 1000;
  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM sessions
        WHERE absolute_expires_at < ?1 OR idle_expires_at < ?1
           OR (revoked_at IS NOT NULL AND revoked_at < ?2)`,
    ).bind(now, dayAgo),
    env.DB.prepare(`DELETE FROM operations WHERE expires_at IS NOT NULL AND expires_at < ?1`).bind(now),
  ]);
}

async function cleanUnreferencedMedia(env: Env, now: number): Promise<void> {
  const graceMs = Number(env.MEDIA_GRACE_MS) || 24 * 60 * 60 * 1000;
  const cutoff = now - graceMs;
  // Also what an earlier run has claimed here and R2 did not give up then: its
  // bytes still count as used. An upload that is cleaned up has an expiry
  // instead, holds a reservation, and is left to `cleanStaleUploads`.
  const rows = await env.DB.prepare(
    `SELECT m.id, m.object_key, m.account_id, m.cipher_bytes, m.state FROM media m
      WHERE (m.state = 'ready' OR (m.state = 'deleting' AND m.expires_at IS NULL AND m.reservation_held = 0))
        AND m.unreferenced_at IS NOT NULL AND m.unreferenced_at < ?1
        AND NOT EXISTS (SELECT 1 FROM document_media dm WHERE dm.media_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM archive_media am WHERE am.media_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM sheet_media sm WHERE sm.media_id = m.id)
          AND NOT EXISTS (SELECT 1 FROM sheet_recovery_media sr WHERE sr.media_id = m.id)
      LIMIT ?2`,
  )
    .bind(cutoff, MEDIA_BATCH)
    .all<{ id: string; object_key: string; account_id: string; cipher_bytes: number; state: string }>();

  for (const media of rows.results ?? []) {
    // Re-confirm inside a transaction: a re-reference (live document or
    // archive) that succeeded first must win, and such an object is never deleted.
    const stillUnreferenced = await env.DB.prepare(
      `SELECT 1 FROM media m
        WHERE m.id = ?1 AND m.state = ?2 AND m.unreferenced_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM document_media dm WHERE dm.media_id = m.id)
          AND NOT EXISTS (SELECT 1 FROM archive_media am WHERE am.media_id = m.id)
          AND NOT EXISTS (SELECT 1 FROM sheet_media sm WHERE sm.media_id = m.id)
          AND NOT EXISTS (SELECT 1 FROM sheet_recovery_media sr WHERE sr.media_id = m.id)`,
    )
      .bind(media.id, media.state)
      .first();
    if (!stillUnreferenced) continue;

    const claimed = await env.DB.prepare(
      `UPDATE media SET state = 'deleting'
        WHERE id = ?1 AND state = ?2 AND unreferenced_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM document_media dm WHERE dm.media_id = media.id)
          AND NOT EXISTS (SELECT 1 FROM archive_media am WHERE am.media_id = media.id)
          AND NOT EXISTS (SELECT 1 FROM sheet_media sm WHERE sm.media_id = media.id)
          AND NOT EXISTS (SELECT 1 FROM sheet_recovery_media sr WHERE sr.media_id = media.id)`,
    )
      .bind(media.id, media.state)
      .run();
    if ((claimed.meta.changes ?? 0) !== 1) continue;

    try {
      await env.MEDIA.delete(media.object_key);
    } catch {
      // Retry on the next run; the row stays in `deleting` until R2 confirms.
      continue;
    }
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM document_media WHERE media_id = ?1`).bind(media.id),
      env.DB.prepare(`DELETE FROM archive_media WHERE media_id = ?1`).bind(media.id),
      // Counted off once: another run may have got here with the same row.
      env.DB.prepare(
        `UPDATE storage_usage SET used_bytes = MAX(used_bytes - ?2, 0)
          WHERE account_id = ?1 AND EXISTS (SELECT 1 FROM media WHERE id = ?3 AND state = 'deleting')`,
      ).bind(media.account_id, media.cipher_bytes, media.id),
      env.DB.prepare(`DELETE FROM media WHERE id = ?1 AND state = 'deleting'`).bind(media.id),
    ]);
  }
}

async function cleanStaleUploads(env: Env, now: number): Promise<void> {
  const rows = await env.DB.prepare(
    `SELECT id, object_key, account_id, cipher_bytes, state, upload_id FROM media
      WHERE state IN ('creating','uploading','completing','deleting')
        AND (expires_at IS NOT NULL AND expires_at < ?1)
      LIMIT ?2`,
  )
    .bind(now, MEDIA_BATCH)
    .all<{
      id: string;
      object_key: string;
      account_id: string;
      cipher_bytes: number;
      state: string;
      upload_id: string | null;
    }>();

  for (const media of rows.results ?? []) {
    if (media.state !== "deleting") {
      // The live state/expiry claim retains quota, including legacy active rows.
      const claimed = await env.DB.prepare(
        `UPDATE media SET state = 'deleting', reservation_held = 1
          WHERE id = ?1 AND account_id = ?2
            AND state IN ('creating','uploading','completing')
            AND expires_at IS NOT NULL AND expires_at < ?3`,
      ).bind(media.id, media.account_id, now).run();
      if ((claimed.meta.changes ?? 0) !== 1) continue;
    } else {
      // Legacy deleting rows may already be released; never normalize their flag.
      const retry = await env.DB.prepare(
        `SELECT 1 FROM media WHERE id = ?1 AND account_id = ?2
          AND state = 'deleting' AND expires_at IS NOT NULL AND expires_at < ?3`,
      ).bind(media.id, media.account_id, now).first();
      if (!retry) continue;
    }
    await finalizeDeletion(env, media);
  }
}

/**
 * Objects removed per page (D1 binds at most 100 values per statement), and
 * pages per account per run.
 */
const DELETE_PAGE = 90;
const DELETE_PAGES_PER_RUN = 40;

/**
 * Removes every ciphertext object of one deleting account, a page at a time.
 * A media row is deleted only after R2 confirmed its object is gone, so a
 * row always stands for bytes that may still exist. Returns whether nothing
 * is left; a failure or an exhausted budget leaves the rest for the next run.
 */
async function purgeAccountMedia(env: Env, accountId: string): Promise<boolean> {
  for (let page = 0; page < DELETE_PAGES_PER_RUN; page++) {
    const media = await env.DB.prepare(
      `SELECT id, object_key, upload_id FROM media WHERE account_id = ?1 LIMIT ?2`,
    )
      .bind(accountId, DELETE_PAGE)
      .all<{ id: string; object_key: string; upload_id: string | null }>();
    const rows = media.results ?? [];
    if (rows.length === 0) return true;

    try {
      for (const row of rows) {
        if (!row.upload_id) continue;
        try {
          await env.MEDIA.resumeMultipartUpload(row.object_key, row.upload_id).abort();
        } catch (error) {
          // 10024 (NoSuchUpload) proves the multipart bytes are already gone;
          // anything else cannot, so the row must survive for a retry.
          if (!(error instanceof Error) || !/\(10024\)\s*$/.test(error.message)) throw error;
        }
      }
      await env.MEDIA.delete(rows.map((row) => row.object_key));
    } catch {
      return false;
    }

    const ids = rows.map((row) => row.id);
    const marks = ids.map((_, index) => `?${index + 2}`).join(",");
    await env.DB.batch([
      env.DB.prepare(
        `DELETE FROM document_media WHERE media_id IN (${marks})
            AND document_id IN (SELECT id FROM documents WHERE account_id = ?1)`,
      ).bind(accountId, ...ids),
      env.DB.prepare(
        `DELETE FROM archive_media WHERE media_id IN (${marks})
            AND document_id IN (SELECT id FROM documents WHERE account_id = ?1)`,
      ).bind(accountId, ...ids),
      env.DB.prepare(`DELETE FROM media WHERE account_id = ?1 AND id IN (${marks})`).bind(accountId, ...ids),
    ]);
  }
  return false;
}

async function finishAccountDeletions(env: Env, _now: number): Promise<void> {
  const accounts = await env.DB.prepare(
    `SELECT id FROM accounts WHERE status = 'deleting' LIMIT 10`,
  ).all<{ id: string }>();

  for (const account of accounts.results ?? []) {
    if (!(await purgeAccountMedia(env, account.id))) continue;

    // No media row is left, so no ciphertext object is left. The account row
    // goes last, and only if it is still deleting and still has no media.
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM archive_media WHERE document_id IN (
          SELECT id FROM documents WHERE account_id = ?1)`).bind(account.id),
      env.DB.prepare(`DELETE FROM document_archives WHERE account_id = ?1
          AND NOT EXISTS (SELECT 1 FROM media WHERE account_id = ?1)`).bind(account.id),
      env.DB.prepare(`DELETE FROM document_media WHERE document_id IN (
          SELECT id FROM documents WHERE account_id = ?1)`).bind(account.id),
      env.DB.prepare(`DELETE FROM documents WHERE account_id = ?1
          AND NOT EXISTS (SELECT 1 FROM media WHERE account_id = ?1)`).bind(account.id),
      env.DB.prepare(`DELETE FROM key_envelopes WHERE account_id = ?1`).bind(account.id),
      env.DB.prepare(`DELETE FROM recovery WHERE account_id = ?1`).bind(account.id),
      env.DB.prepare(`DELETE FROM credentials WHERE account_id = ?1`).bind(account.id),
      env.DB.prepare(`DELETE FROM sessions WHERE account_id = ?1`).bind(account.id),
      env.DB.prepare(`DELETE FROM operations WHERE account_id = ?1`).bind(account.id),
      env.DB.prepare(`DELETE FROM storage_usage WHERE account_id = ?1
          AND NOT EXISTS (SELECT 1 FROM media WHERE account_id = ?1)`).bind(account.id),
      env.DB.prepare(`DELETE FROM accounts WHERE id = ?1 AND status = 'deleting'
          AND NOT EXISTS (SELECT 1 FROM media WHERE account_id = ?1)`).bind(account.id),
    ]);
  }
}
