/**
 * What stands in the tray, in which order and with which words (spec §4.6,
 * §21): plain data in, plain data out. What a row does is handed in.
 */

import type { ShareMode } from "../../../../packages/protocol/src/sheet-share.ts";
import type { CredentialSummary, SessionSummary } from "./api.ts";
import { localeTag, t } from "./i18n.ts";
import type { Locale } from "./i18n.ts";
import type { SheetEntry } from "./sheet-names.ts";
import { paragraph } from "./tray.ts";
import type { TrayItem, TrayPage, TrayRow } from "./tray.ts";

/** The row of main, and `openSheet` when main is open. */
export const MAIN = "main";

const day = (value: number): string => new Date(value).toLocaleDateString(localeTag());

export interface SheetListState {
  /** Oldest first, hidden ones included; as it was when the list was opened. */
  entries: readonly SheetEntry[];
  limit: number;
  openSheet: string;
  /** null: not read yet. */
  nameOf(id: string): string | null;
  isBlank(id: string): boolean;
}

export function sheetName(names: Pick<SheetListState, "nameOf" | "isBlank">, id: string): Pick<TrayRow, "label" | "icon"> {
  return { label: names.nameOf(id), icon: names.isBlank(id) ? "blank" : "sheet" };
}

/** A sheet in the list. */
export function sheetRow(state: Pick<SheetListState, "openSheet" | "nameOf" | "isBlank">, id: string, choose: (id: string) => void): TrayRow {
  const name = id === MAIN ? { label: t("メイン"), icon: "sheet" } as const : sheetName(state, id);
  return {
    ...name, id, oneLine: true, run: () => choose(id),
    ...(id === state.openSheet ? { current: true, mark: "check" } : {}),
  };
}

export function sheetsPage(state: SheetListState, act: {
  choose(id: string): void;
  organize(): void;
  blank(): void;
}): TrayPage {
  const row = (id: string): TrayRow => sheetRow(state, id, act.choose);
  const extra = state.entries.filter(({ id, hidden }) => !hidden || id === state.openSheet);
  return {
    id: "sheets",
    title: t("シート"),
    action: state.entries.length > 0 ? { label: t("整理"), run: act.organize } : undefined,
    list: extra.length > 0 ? extra.map(({ id }) => row(id)) : undefined,
    // Always at the same place, right above the button that opened the list.
    foot: [row(MAIN)],
    keys: t("↑ ↓ と Enter で開く · N で白紙"),
    shortcut: { code: "KeyN", run: act.blank },
  };
}

export const COUNT_ID = "sheet-count";

export function sheetCount({ entries, limit }: Pick<SheetListState, "entries" | "limit">): string {
  return t("追加 {count} / {limit} 枚 · 非表示 {hidden} 枚", {
    count: String(entries.length),
    limit: String(limit),
    hidden: String(entries.filter(({ hidden }) => hidden).length),
  });
}

/** A switch: on means "in the list". */
export function sheetSwitch(id: string, hidden: boolean, openSheet: string): Partial<TrayRow> {
  return { checked: !hidden, muted: hidden, hint: hidden && id === openSheet ? t("ほかのシートへ移ると隠れます") : undefined };
}

export function organizePage(state: SheetListState, act: { back(): void; toggle(id: string): void }): TrayPage {
  return {
    id: "organize",
    title: t("シートを整理"),
    back: act.back,
    note: t("オフにすると一覧から隠れます。本文は消えません。"),
    list: state.entries.map(({ id, hidden }) => ({
      ...sheetName(state, id), ...sheetSwitch(id, hidden, state.openSheet), id, oneLine: true, run: () => act.toggle(id),
    })),
    foot: [
      { label: t("メイン"), icon: "sheet", end: t("いつも表示") },
      { id: COUNT_ID, lead: sheetCount(state) },
    ],
  };
}

export function morePage(state: {
  main: boolean;
  /** Why this sheet cannot be archived now. */
  archiveBlocked?: string;
  backups: number;
  canUndoSharing: boolean;
  importWaiting: boolean;
  locale: Locale;
}, act: Record<
  "import" | "archive" | "backups" | "share" | "undoSharing" | "lock" | "account" | "language" | "help" | "introduce",
  () => void
>): TrayPage {
  const sheet: TrayRow[] = state.main
    ? [
      { icon: "archive", label: t("いまの1枚を保管して白紙にする"), disabled: state.archiveBlocked !== undefined, hint: state.archiveBlocked, run: act.archive },
      { id: "backups", icon: "history", label: t("過去のバックアップ"), end: backupCount(state.backups), mark: "next", run: act.backups },
    ]
    : [
      { icon: "link", label: t("このシートを共有"), mark: "next", run: act.share },
      ...(state.canUndoSharing ? [{ icon: "undo", label: t("共同編集の前に戻す"), mark: "next", run: act.undoSharing } as const] : []),
    ];
  return {
    id: "more",
    title: t("その他"),
    list: [
      ...(state.importWaiting ? [{ icon: "add", label: t("追加シートとして取り込む"), run: act.import } as const] : []),
      ...sheet,
      "-",
      { icon: "lock", label: t("今すぐロック"), run: act.lock },
      { icon: "person", label: t("パスキーとアカウント"), mark: "next", run: act.account },
      "-",
      { icon: "globe", label: t("言語"), end: LANGUAGES[state.locale].label, mark: "next", run: act.language },
      { icon: "help", label: t("使い方"), run: act.help },
      { icon: "share", label: t("txt を紹介する"), run: act.introduce },
    ],
  };
}

export function backupCount(count: number): string | undefined {
  return count > 0 ? t("{count}件", { count: String(count) }) : undefined;
}

const LANGUAGES: Record<Locale, { letter: string; label: string }> = {
  ja: { letter: "あ", label: "日本語" },
  en: { letter: "A", label: "English" },
};

export function languagePage(locale: Locale, act: { back(): void; choose(locale: Locale): void }): TrayPage {
  return {
    id: "language",
    title: t("言語"),
    back: act.back,
    list: (["ja", "en"] as const).map((code) => ({
      ...LANGUAGES[code], lang: code, run: () => act.choose(code), ...(code === locale ? { current: true, mark: "check" } : {}),
    })),
  };
}

/**
 * The passkey row is an action, not a switch: the app keeps the key again at
 * the next unlock, so a switch set to "off" would be on again (spec §6.4).
 */
export function keepRow(keptUntil: number | null | undefined, act: { keep(): void; forget(): void }): TrayRow {
  const row = { id: "keep", icon: "device" } as const;
  if (keptUntil === undefined) return { ...row, label: null, run: () => undefined };
  return keptUntil === null
    ? { ...row, label: t("30日間パスキーなしで開く"), hint: t("この端末だけ"), run: act.keep }
    : { ...row, label: t("次はパスキーで開く"), hint: t("いまは {date} までパスキーなしで開けます。", { date: day(keptUntil) }), run: act.forget };
}

export function accountPage(keep: TrayRow, act: Record<
  "back" | "addPasskey" | "rotateRecovery" | "logins" | "logout" | "deleteAccount", () => void
>): TrayPage {
  return {
    id: "account",
    title: t("パスキーとアカウント"),
    back: act.back,
    list: [
      { icon: "key", label: t("パスキーを追加"), run: act.addPasskey },
      { icon: "refresh", label: t("復旧キーを更新"), hint: t("今までの復旧キーは使えなくなります。"), run: act.rotateRecovery },
      { icon: "browser", label: t("パスキーとログイン状況"), mark: "next", run: act.logins },
      keep,
      "-",
      { icon: "logout", label: t("ログアウト"), run: act.logout },
      { icon: "trash", label: t("アカウントを削除"), danger: true, run: act.deleteAccount },
    ],
  };
}

export function loginsFrame(back: () => void): TrayPage {
  return { id: "logins", title: t("パスキーとログイン状況"), back };
}

export function loginsPage(state: {
  credentials: readonly CredentialSummary[];
  sessions: readonly SessionSummary[];
  currentCredential: string;
}, act: { back(): void; turnOff(credentialId: string): void; logOut(sid: string): void }): TrayPage {
  const { credentials, sessions } = state;
  return {
    ...loginsFrame(act.back),
    list: [
      { lead: t("パスキー") },
      ...credentials.map(({ credentialId, createdAt }, index): TrayItem => ({
        icon: "key",
        label: t("パスキー {number}", { number: String(index + 1) }),
        hint: t("{date} 登録", { date: day(createdAt) }) + (credentialId === state.currentCredential ? ` · ${t("いま使用中")}` : ""),
        // With a single passkey there is nothing that may be turned off.
        action: credentials.length > 1 ? { label: t("無効にする"), run: () => act.turnOff(credentialId) } : undefined,
      })),
      "-",
      { lead: t("ログイン中") },
      ...sessions.map(({ sid, isCurrent, createdAt }): TrayItem => ({
        icon: "browser",
        label: isCurrent ? t("このブラウザー") : t("別のブラウザー"),
        hint: t("{date} から", { date: day(createdAt) }),
        id: sid,
        action: isCurrent ? undefined : { label: t("ログアウト"), run: () => act.logOut(sid) },
      })),
    ],
  };
}

export function shareFrame(back: () => void): TrayPage {
  return { id: "share", title: t("このシートを共有"), back, note: t("リンクを持つ人は、このシートを開けます。") };
}

/** The row that turns a link off. */
export const offRow = (mode: ShareMode): string => `off-${mode}`;

/** `kept`: the content from before shared editing can be put back. */
export function sharePage(modes: readonly ShareMode[], kept: boolean, act: {
  back(): void; publish(mode: ShareMode): void; turnOff(mode: ShareMode): void;
}): TrayPage {
  // A new edit link also replaces what can be put back (spec §22): nobody may find that out afterwards.
  const editing = modes.includes("edit")
    ? t("前のリンクは使えなくなり、戻せる内容もいまの内容に変わります。")
    : kept ? t("戻せる内容が、いまの内容に変わります。") : t("いまの内容は、あとで戻せるように残します。");
  const off = modes.map((mode): TrayItem => ({
    id: offRow(mode),
    icon: "unlink",
    label: mode === "read" ? t("閲覧用リンクを無効にする") : t("共同編集用リンクを無効にする"),
    run: () => act.turnOff(mode),
  }));
  return {
    ...shareFrame(act.back),
    list: [
      {
        icon: "eye", label: t("閲覧用リンクを作成"), run: () => act.publish("read"),
        hint: modes.includes("read") ? t("前のリンクは使えなくなります。") : undefined,
      },
      { icon: "pen", label: t("共同編集用リンクを作成"), hint: editing, run: () => act.publish("edit") },
      ...(off.length > 0 ? ["-" as const, ...off] : []),
    ],
  };
}

export function linkFrame(mode: ShareMode, back: () => void): TrayPage {
  return { id: "link", title: mode === "read" ? t("閲覧用リンク") : t("共同編集用リンク"), back };
}

export function linkPage(mode: ShareMode, url: string, act: { back(): void; copy(): void; close(): void }): TrayPage {
  const field = document.createElement("input");
  field.className = "link-field";
  field.type = "text";
  field.readOnly = true;
  field.value = url;
  field.setAttribute("aria-label", t("共有リンク"));
  return {
    ...linkFrame(mode, act.back),
    body: [field],
    buttons: [
      { label: t("コピー"), icon: "copy", run: act.copy },
      { label: t("閉じる"), tone: "secondary", run: act.close },
    ],
  };
}

/** A question: what will happen, the action, and below it the button that changes nothing. */
export function askPage(question: {
  title: string;
  body: string | Node[];
  confirm: string;
  danger?: boolean;
}, act: { back?(): void; confirm(): void; cancel(): void }): TrayPage {
  return {
    id: "ask",
    title: question.title,
    back: act.back,
    body: typeof question.body === "string" ? [paragraph(question.body)] : question.body,
    buttons: [
      { label: question.confirm, tone: question.danger ? "danger" : undefined, run: act.confirm },
      { label: t("やめる"), tone: "secondary", run: act.cancel },
    ],
  };
}
