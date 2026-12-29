/**
 * Local encrypted draft cache (spec §6.4, §10.6, §9.6).
 *
 * IndexedDB holds only ciphertext and the latest unsynced draft per
 * accountId/documentId/scene: a tab, or words that have no sheet yet.
 * Plaintext and keys are never written to localStorage or sessionStorage.
 * Drafts are encrypted with a per-save `draftId` and separate
 * `txt/v1/draft-key` / `txt/v1/draft` purpose names.
 */

import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  deriveDraftKey,
  draftAad,
  randomBytes,
} from "../../../../packages/protocol/src/crypto.ts";
import { fromBase64Url, toBase64Url } from "../../../../packages/protocol/src/base64url.ts";
const DB_NAME = "txt-drafts";
const DB_VERSION = 1;
const STORE = "drafts";

export interface DraftRecord {
  accountId: string;
  documentId: string;
  tabId: string;
  draftId: string;
  keyVersion: number;
  nonce: string;
  ciphertext: string;
  baseEtag: string | null;
  /** The last of `mutationIds`: all that earlier versions wrote, and all that they read. */
  mutationId: string | null;
  /** Missing in drafts of earlier versions. */
  mutationIds?: string[];
  savedAt: number;
  provisional: boolean;
  /** The tab it was written in (see `claimTab`). Missing in drafts of earlier versions. */
  tab?: string;
  /** That tab could not hold its name: that nobody has it does not mean that the tab is closed. */
  unheld?: true;
}

/** So long the device may take for an answer. One that never comes counts as a refusal. */
const ANSWER_MS = 10_000;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE)) {
        database.createObjectStore(STORE, { keyPath: ["accountId", "documentId", "tabId"] });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("indexedDB open failed"));
  });
}

async function tx<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  let isLate = false;
  let transaction: IDBTransaction | undefined;
  const run = async (): Promise<T> => {
    const database = await openDatabase();
    try {
      // Given up by now: an old draft must not land after a newer one.
      if (isLate) throw noAnswer();
      return await new Promise((resolve, reject) => {
        const begun = transaction = database.transaction(STORE, mode);
        const request = fn(begun.objectStore(STORE));
        begun.oncomplete = () => resolve(request.result);
        begun.onabort = () => reject(begun.error ?? new Error("indexedDB transaction aborted"));
      });
    } finally {
      database.close();
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      isLate = true;
      try {
        transaction?.abort();
      } catch {
        // It has just been finished; then it is merely done once more.
      }
      reject(noAnswer());
    }, ANSWER_MS);
  });
  try {
    return await Promise.race([run(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

const noAnswer = (): Error => new Error("indexedDB does not answer");

/* ------------------------------------------------------------------ */
/* Which tab this is                                                   */
/* ------------------------------------------------------------------ */

const TAB_KEY = "txt-tab-id";
/** So long the page before a reload may still hold the name of this tab. */
const RELOAD_MS = 1_000;
/** Where nobody can say which tabs are open, a draft at rest for so long is not being written. */
const REST_MS = 60_000;

const lockName = (tab: string): string => `txt-tab:${tab}`;

/** Identity used to key the draft: tab-scoped so tabs never clobber each other. */
export function tabId(): string {
  if (nameHere) return nameHere;
  try {
    const kept = sessionStorage.getItem(TAB_KEY);
    if (kept) return kept;
  } catch {
    // The browser keeps nothing for this page.
  }
  return renameTab();
}

/** The name, where the browser does not keep it: it lasts as long as the page. */
let nameHere: string | null = null;

function renameTab(): string {
  const value = crypto.randomUUID();
  try {
    sessionStorage.setItem(TAB_KEY, value);
    nameHere = null;
  } catch {
    nameHere = value;
  }
  return value;
}

/** This tab's name is held; what comes of it gives it free again. */
let claim: Promise<() => void> | null = null;
/** The browser did not let this tab hold a name. */
let isUnheld = false;

/**
 * Holds this tab's name for as long as its text is on the page. The browser
 * gives it free when the page is gone, however that came about, and keeps it
 * for a tab that is only frozen: so another tab can tell whose drafts nobody
 * is writing any more (spec §10.6). A duplicated tab comes with the name of
 * the first one and gets another. `anew`: under a new name in any case.
 */
export async function claimTab(anew = false): Promise<void> {
  if (anew) {
    releaseTab();
    renameTab();
  }
  claim ??= holdName(tabId()).then(async (free) => {
    const letGo = free ?? await holdName(renameTab()) ?? nothing;
    isUnheld = letGo === nothing;
    return letGo;
  });
  await claim;
}

/** The text is off the page (a lock): what is left of it on this device may be taken up in another tab. */
export function releaseTab(): void {
  void claim?.then((letGo) => letGo());
  claim = null;
}

/** This tab's name, for its drafts. While it is in doubt, the old one may be a duplicated tab's by now. */
async function settledTab(): Promise<string> {
  if (claim) await claim;
  return tabId();
}

const nothing = (): void => undefined;

/** null: another page has it. */
function holdName(tab: string): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    if (!navigator.locks) {
      resolve(nothing);
      return;
    }
    const wait = new AbortController();
    setTimeout(() => wait.abort(), RELOAD_MS); // of no effect once it is held
    navigator.locks.request(lockName(tab), { signal: wait.signal }, () => new Promise<void>((release) => { resolve(release); }))
      .catch(() => resolve(wait.signal.aborted ? null : nothing));
  });
}

/** The tabs that have text on their page; null where the browser cannot tell. */
async function openTabs(): Promise<Set<string | undefined> | null> {
  try {
    const { held = [], pending = [] } = await navigator.locks.query();
    return new Set([...held, ...pending].map(({ name }) => name));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Drafts                                                              */
/* ------------------------------------------------------------------ */

/** `sceneId`: where exactly. Otherwise it is this tab's own place, whatever its name is by then; `scope` begins it. */
interface DraftPlace {
  sceneId?: string;
  scope?: "shared:";
}

/** A lock wipes the key where it is. Nothing is sealed, and nothing judged unreadable, with what is left then. */
function assertUnlocked(vaultKey: Uint8Array): void {
  if (!vaultKey.some((byte) => byte !== 0)) throw new Error("locked");
}

/** Lends `work` the key as it is now, whatever a lock does to it meanwhile, and wipes the copy in any case. */
async function withKey<T>(vaultKey: Uint8Array, work: (key: Uint8Array) => Promise<T>): Promise<T> {
  assertUnlocked(vaultKey);
  const key = vaultKey.slice();
  try {
    return await work(key);
  } finally {
    key.fill(0);
  }
}

export async function saveDraft(options: {
  vaultKey: Uint8Array;
  accountId: string;
  documentId: string;
  plaintextDocument: string;
  baseEtag: string | null;
  mutationIds: string[];
  keyVersion: number;
  provisional: boolean;
} & DraftPlace): Promise<void> {
  assertUnlocked(options.vaultKey);
  const draftId = crypto.randomUUID();
  // Read once: the tab may get another name while this is being encrypted, and
  // a draft that is kept under another name than it was sealed for never opens.
  const naming = settledTab();
  // Before anything is waited for: all that is needed of the VaultKey is taken
  // from it here, and a lock may wipe it from then on.
  const draftKey = await deriveDraftKey(
    options.vaultKey,
    draftId,
    options.accountId,
    options.documentId,
    options.keyVersion,
  );
  let tab: string;
  let sceneId: string;
  const nonce = randomBytes(12);
  let ciphertext: Uint8Array;
  try {
    tab = await naming;
    sceneId = options.sceneId ?? (options.scope ?? "") + tab;
    ciphertext = await aesGcmEncrypt(
      draftKey,
      nonce,
      new TextEncoder().encode(options.plaintextDocument),
      draftAad(options.accountId, options.documentId, sceneId, 1),
    );
  } finally {
    draftKey.fill(0);
  }
  const record: DraftRecord = {
    accountId: options.accountId,
    documentId: options.documentId,
    tabId: sceneId,
    draftId,
    keyVersion: options.keyVersion,
    nonce: toBase64Url(nonce),
    ciphertext: toBase64Url(ciphertext),
    baseEtag: options.baseEtag,
    mutationId: options.mutationIds.at(-1) ?? null,
    mutationIds: options.mutationIds,
    savedAt: Date.now(),
    provisional: options.provisional,
    tab,
    ...(isUnheld ? { unheld: true } : {}),
  };
  await tx("readwrite", (store) => store.put(record));
}

export interface Draft {
  sceneId: string;
  draftId: string;
  documentJson: string;
  baseEtag: string | null;
  /** The saves that were sent from its base and never answered: any of them may have arrived. */
  mutationIds: string[];
  savedAt: number;
  provisional: boolean;
}

export function loadDraft(options: {
  vaultKey: Uint8Array;
  accountId: string;
  documentId: string;
  keyVersion: number;
} & DraftPlace): Promise<Draft | null> {
  return withKey(options.vaultKey, (vaultKey) => readDraft({ ...options, vaultKey }));
}

async function readDraft(options: Parameters<typeof loadDraft>[0]): Promise<Draft | null> {
  const sceneId = options.sceneId ?? (options.scope ?? "") + await settledTab();
  const record = await tx<DraftRecord | undefined>("readonly", (store) =>
    store.get([options.accountId, options.documentId, sceneId]),
  );
  if (!record) return null;
  const draft = await openDraft(record, options.vaultKey);
  // A draft that cannot be decrypted is discarded rather than silently
  // treated as an empty document (spec §6.3). One of another key version
  // may still open some day.
  if (!draft && record.keyVersion === options.keyVersion) await clearDraft({ ...options, sceneId, draftId: record.draftId });
  return draft;
}

/** What a tab left behind that has it on its page no more. */
export interface LeftDraft extends Draft {
  /** False: the browser cannot tell whether that tab is really gone. */
  gone: boolean;
}

/**
 * The drafts of one document that no page is writing any more, newest first
 * (spec §10.6). `scope` begins the scenes they are kept under; without one
 * they are those of whole tabs, this one excepted. What does not open is left
 * alone: nobody has seen it.
 */
export function loadLeftDrafts(options: {
  vaultKey: Uint8Array;
  accountId: string;
  documentId: string;
  scope: "" | "shared:" | "blank:";
}): Promise<LeftDraft[]> {
  return withKey(options.vaultKey, (vaultKey) => readLeftDrafts({ ...options, vaultKey }));
}

async function readLeftDrafts(options: Parameters<typeof loadLeftDrafts>[0]): Promise<LeftDraft[]> {
  const { accountId, documentId, scope, vaultKey } = options;
  const range = IDBKeyRange.bound([accountId, documentId, scope], [accountId, documentId, `${scope}\uffff`]);
  const [records, open] = await Promise.all([
    tx<DraftRecord[]>("readonly", (store) => store.getAll(range)),
    openTabs(),
  ]);
  const left = records.flatMap((record) => {
    if (record.tabId === scope + tabId() || (!scope && record.tabId.includes(":"))) return [];
    const gone = record.tab !== undefined && !record.unheld && open !== null;
    const isLeft = record.tab === tabId() || (gone ? !open.has(lockName(record.tab!)) : Date.now() - record.savedAt > REST_MS);
    return isLeft ? [{ record, gone }] : [];
  }).sort((a, b) => b.record.savedAt - a.record.savedAt);
  const drafts: LeftDraft[] = [];
  for (const { record, gone } of left) {
    const draft = await openDraft(record, vaultKey);
    if (draft) drafts.push({ ...draft, gone });
  }
  return drafts;
}

/** The documents that tabs have left something for on this device; what is no tab's own is kept elsewhere. */
export async function draftedDocuments(accountId: string): Promise<string[]> {
  const keys = await tx("readonly", (store) => store.getAllKeys(IDBKeyRange.bound([accountId], [accountId, []]))) as string[][];
  return [...new Set(keys.flatMap(([, documentId, sceneId]) => (documentId && !sceneId?.includes(":") ? [documentId] : [])))];
}

async function openDraft(record: DraftRecord, vaultKey: Uint8Array): Promise<Draft | null> {
  const { accountId, documentId, tabId: sceneId, draftId, keyVersion } = record;
  try {
    const draftKey = await deriveDraftKey(vaultKey, draftId, accountId, documentId, keyVersion);
    let plaintext: Uint8Array;
    try {
      plaintext = await aesGcmDecrypt(
        draftKey,
        fromBase64Url(record.nonce),
        fromBase64Url(record.ciphertext),
        draftAad(accountId, documentId, sceneId, 1),
      );
    } finally {
      draftKey.fill(0);
    }
    return {
      sceneId,
      draftId,
      documentJson: new TextDecoder().decode(plaintext),
      baseEtag: record.baseEtag,
      mutationIds: record.mutationIds ?? (record.mutationId ? [record.mutationId] : []),
      savedAt: record.savedAt,
      provisional: record.provisional,
    };
  } catch {
    return null;
  }
}

export async function clearDraft(options: {
  accountId: string;
  documentId: string;
  /** Only while it is still this one: its tab may have come back and written on. */
  draftId?: string;
} & DraftPlace): Promise<void> {
  const key = [options.accountId, options.documentId, options.sceneId ?? (options.scope ?? "") + await settledTab()];
  await tx("readwrite", (store): IDBRequest => {
    if (options.draftId === undefined) return store.delete(key);
    const kept: IDBRequest<DraftRecord | undefined> = store.get(key);
    kept.onsuccess = () => { if (kept.result?.draftId === options.draftId) store.delete(key); };
    return kept;
  });
}

/** Removes every draft for an account (used when it is deleted). */
export async function clearAccountDrafts(accountId: string): Promise<void> {
  await tx("readwrite", (store) => store.delete(IDBKeyRange.bound([accountId], [accountId, []])));
}
