/**
 * Lightweight i18n (spec §4.7).
 *
 * The Japanese string is the key: `t("閉じる")` returns it unchanged in
 * Japanese, and the English translation in English. This keeps a single
 * source of truth for strings (no duplicated key management) and keeps the
 * Japanese UI — and the tests written against it — byte-identical.
 *
 * Locale resolution order: the choice saved on this device wins; otherwise
 * the browser language decides (Japanese → ja, anything else → en). In
 * non-browser environments (unit tests, tooling) the default is Japanese.
 * Switching language persists the choice and reloads the page, so every
 * string — including ones computed at module load — follows the choice.
 */

export type Locale = "ja" | "en";

const STORAGE_KEY = "txt.locale";

const EN: Record<string, string> = {
  // Static shell / metadata
  "メールアドレスなしで、パスキーだけで使える、あなた専用の1枚のテキスト。本文と添付は端末で暗号化され、サーバーには暗号文だけが保存されます。":
    "A single sheet of text that's yours alone — no email address, just a passkey. Text and attachments are encrypted on your device; only ciphertext is stored on the server.",
  "txt — メールアドレスなしで、1枚のテキストを。": "txt — One sheet of text, no email address.",
  "パスキーだけで使える、あなた専用の1枚。本文と添付は端末で暗号化され、サーバーには暗号文だけが届きます。":
    "Yours alone, opened with just a passkey. Text and attachments are encrypted on your device; only ciphertext ever reaches the server.",
  "txt. — メールアドレスなしで、1枚のテキストを。": "txt. — One sheet of text, no email address.",
  "ここから書く。自動で保存されます。": "Write from here. It saves automatically.",
  テキスト: "Text",
  添付: "Attach",
  その他: "More",
  復旧キーで開く: "Open with a recovery key",
  復旧キー: "Recovery key",
  復旧キーを使う: "Use recovery key",
  スキップ: "Skip",
  閉じる: "Close",

  シート: "Sheets",
  メイン: "Main",
  追加シート: "Extra sheet",
  "追加シート {number}": "Extra sheet {number}",
  白紙のシート: "Blank sheet",
  白紙のシートを追加: "Add blank sheet",
  "追加 {count} / {limit} 枚 · 非表示 {hidden} 枚": "{count} / {limit} extra sheets · {hidden} hidden",
  "別のタブの下書きをこのタブに取り込みますか。": "Import the draft from another tab into this one?",
  共同編集の前に戻す: "Undo shared edits",
  共同編集の前に戻しますか: "Undo shared edits?",
  "共同編集用リンクを作ったときの内容に戻します。このシートの共有リンクは使えなくなります。": "Goes back to the content from when the edit link was made. This sheet's share links stop working.",
  "保存日時 {date} · {attachments}": "Saved {date} · {attachments}",
  この内容に戻す: "Restore this content",
  "シートを復元できませんでした。": "Couldn't restore the sheet.",
  "ほかに {count} 枚": "{count} more",
  "非表示 {count} 枚": "{count} hidden",
  "{sheet}。{line}。シートの一覧を開く": "{sheet}. {line}. Open the list of sheets",
  "↑ ↓ と Enter で開く · N で白紙": "↑ ↓ and Enter to open · N for a blank sheet",
  "このシートは、まだ白紙です。": "This sheet is still blank.",
  "追加は8枚まで（非表示も数えます）。空にしたシートはまた使えます。": "Up to 8 extra sheets, hidden ones included. A sheet you empty can be used again.",
  "追加は8枚まで（非表示も数えます）。白紙のシートが「整理」にあります。": "Up to 8 extra sheets, hidden ones included. There is a blank sheet under Organize.",
  "追加は8枚まで（非表示も数えます）。一覧に、共有したことのある白紙のシートがあります。": "Up to 8 extra sheets, hidden ones included. The list has a blank sheet that was shared before.",
  整理: "Organize",
  シートを整理: "Organize sheets",
  "オフにすると一覧から隠れます。本文は消えません。": "Switch a sheet off to hide it from the list. Nothing is deleted.",
  "ほかのシートへ移ると隠れます": "Hides once you leave it",
  いつも表示: "Always shown",
  このシートを削除: "Delete this sheet",
  "「{sheet}」を削除": "Delete “{sheet}”",
  "「{sheet}」（{tag}）を削除": "Delete “{sheet}” ({tag})",
  このシートを削除しますか: "Delete this sheet?",
  いま開いているシート: "Open now",
  一覧では非表示: "Hidden from the list",
  共有中: "Shared",
  "{date} に保存": "Saved {date}",
  "本文と添付は元に戻せません。共有リンクも使えなくなります。": "Its text and attachments can't be restored. Its share links stop working.",
  "共同編集の前に戻すための内容も消えます。": "The content from before shared editing is deleted too.",
  "メイン、ほかのシート、過去のバックアップは変わりません。": "Main, your other sheets and past backups stay as they are.",
  "このシートの内容は、いま開けません。": "This sheet's content can't be opened right now.",
  "確認のあとに内容が変わりました。もう一度確かめてください。": "It has changed since you looked. Please check it again.",
  "内容が変わったため、シートを削除しませんでした。": "The sheet has changed, so it wasn't deleted.",
  シートを削除しています: "Deleting the sheet",
  "「{sheet}」を削除しました。": "Deleted “{sheet}”.",
  "「{sheet}」（{tag}）を削除しました。": "Deleted “{sheet}” ({tag}).",
  "同名{total}枚の{number}枚目": "{number} of {total}",
  削除を確認中: "Checking whether it was deleted",
  "シートを削除できませんでした。もう一度お試しください。": "The sheet wasn't deleted. Please try again.",
  "シートを削除できたか、まだ確認できません。あとから削除されることがあります。": "Can't tell yet whether the sheet was deleted. It may still be deleted later.",
  "削除はもう送っています。一覧に戻っても取り消せません。": "The deletion has already been sent. Going back to the list doesn't cancel it.",
  一覧に戻る: "Back to the list",
  "「{sheet}」は、もうありません。": "“{sheet}” no longer exists.",
  "このシートは、もうありません。": "This sheet no longer exists.",
  "このシートは、ほかの画面で削除されました。": "This sheet was deleted on another screen.",
  "未同期の文は、この端末に残しています。": "Your unsynced text is still on this device.",
  "追加中の添付は残りません。": "Attachments that were being added were not kept.",
  "削除されたシートの添付は残りません。文だけを取り込めます。": "Attachments of the deleted sheet are not kept. Only the text can be added.",
  "シートが削除されたため、添付しませんでした。": "The sheet was deleted, so nothing was attached.",
  "ファイルを選んだシートが開いていないため、添付しませんでした。": "The sheet you chose files for isn't open, so nothing was attached.",
  "読み込めませんでした。通信を確認してください。": "Couldn't load this. Check your connection.",
  "シートの表示を変更できませんでした。通信を確認してください。": "Couldn't hide or show the sheet. Check your connection.",
  "シートを開けませんでした。": "Couldn't open the sheet.",
  "切り替える前に、このシートの同期を完了してください。": "Finish syncing this sheet before switching.",
  "このシートは、まだ同期されていません。通信を確認してください。": "This sheet isn't synced yet. Check your connection.",
  "共同編集の前の内容に戻しました。": "Back to the content from before shared editing.",

  共有されたメモ: "Shared note",
  追加シートとして取り込む: "Import as a sheet",
  取り込む: "Import",
  このシートを共有: "Share this sheet",
  "リンクを持つ人は、このシートを開けます。": "Anyone with the link can open this sheet.",
  "いまの内容は、あとで戻せるように残します。": "Keeps the current content so you can go back.",
  閲覧用リンクを作成: "Create view link",
  共同編集用リンクを作成: "Create edit link",
  "前のリンクは使えなくなります。": "The previous link stops working.",
  "前のリンクは使えなくなり、戻せる内容もいまの内容に変わります。": "The previous link stops working, and the content you can go back to becomes the current one.",
  "戻せる内容が、いまの内容に変わります。": "The content you can go back to becomes the current one.",
  閲覧用リンクを無効にする: "Turn off view link",
  共同編集用リンクを無効にする: "Turn off edit link",
  "リンクを無効にしました。": "Link turned off.",
  "リンクを無効にできませんでした。通信を確認してください。": "Couldn't turn off the link. Check your connection.",
  閲覧用リンク: "View link",
  共同編集用リンク: "Edit link",
  共有リンク: "Share link",
  "共有リンクの操作を完了できませんでした。": "Couldn't complete the share link operation.",
  "リンクを作れませんでした。もう一度お試しください。": "The link wasn't created. Please try again.",
  "リンクができたか、まだ確認できません。通信を確認してください。": "Can't tell yet whether the link was created. Check your connection.",
  閲覧専用: "Read only",
  共同編集: "Shared editing",
  "まだ送信できていません。もう一度押すと、この端末に残して閉じます。": "Not sent yet. Press again to close; your text stays on this device.",
  "共有リンクを確認してください。": "Check the share link.",
  "共有シートを開けませんでした。": "Couldn't open the shared sheet.",
  "リンクが有効か、通信と端末の時刻を確認してください。": "Check the link, your connection, and this device's clock.",

  // Gate / auth
  "メールアドレスなしで、1枚のテキストを。": "One sheet of text, no email address.",
  "パスキーで暗号化された、あなた専用の1枚です。本文と添付は端末で暗号化され、サーバーには暗号文だけが保存されます。":
    "A single sheet of your own, encrypted with a passkey. Text and attachments are encrypted on your device; only ciphertext is stored on the server.",
  もう一度試す: "Try again",
  はじめて使う: "Get started",
  やめる: "Cancel",
  続ける: "Continue",
  再試行: "Retry",
  パスキーで開く: "Open with a passkey",
  "パスキーを確認しています……": "Checking your passkey…",
  "パスキーを作成しています……": "Creating your passkey…",
  "この環境では、このパスキーで暗号化された内容を開けません。":
    "This environment can't open content encrypted with this passkey.",
  "別の対応パスキー、または復旧キーを使用してください。":
    "Use another supported passkey, or a recovery key.",
  別のパスキーを試す: "Try another passkey",
  "ロックしました。": "Locked.",
  "まだ保存できていない文があります": "Some text isn't saved yet",
  "送信も、この端末への保存もできませんでした。いまロックすると、この文は消えます。":
    "It couldn't be sent or kept on this device. If you lock now, that text is lost.",
  "ロックしない": "Don't lock",
  "消してロックする": "Lock and lose the text",
  接続できません: "Can't connect",
  "ネットワークを確認して、もう一度お試しください。": "Check your network and try again.",
  登録を完了してください: "Finish setting up",
  "パスキーは作成済みですが、準備が完了していません。":
    "Your passkey was created, but setup isn't complete yet.",
  "暗号化された内容を開くため、パスキーを確認します。":
    "We'll check your passkey to open the encrypted content.",
  うまくいきませんでした: "Something went wrong",
  "操作を完了できませんでした。": "The operation couldn't be completed.",
  "通信に失敗しました ({code}): {message}": "Communication failed ({code}): {message}",
  開けませんでした: "Couldn't open it",
  "{message}。データは変更していません。": "{message} Your data has not been changed.",
  "内容を開けません。データは変更していません。":
    "Couldn't open the content. Your data has not been changed.",

  // Recovery key
  "パスキーを失くしたときに、この1枚を開ける唯一の鍵です。":
    "It's the only key that can open this sheet if you lose your passkey.",
  "復旧キーは端末の外に保管してください。パスキーマネージャーと同じ場所だけに置くと、紛失時に同時に失われます。":
    "Keep your recovery key somewhere outside this device. If you store it only in the same place as your passkey manager, you could lose both at once.",
  復旧キーを保存してください: "Save your recovery key",
  保存しました: "I've saved it",
  あとで: "Later",
  コピー: "Copy",
  コピーしました: "Copied",
  選択しました: "Selected",
  ファイルに保存: "Save to a file",
  "復旧キーを入力してください。": "Enter your recovery key.",
  "復旧しています……": "Recovering…",
  "復旧が完了しました。": "Recovery complete.",
  "復旧キーの保存を確認できませんでした。「その他」の「パスキーとアカウント」から新しく作れます。":
    "Couldn't confirm that you saved the recovery key. You can make a new one under More, Passkeys and account.",

  // Editor / sync status / media
  "この画像を表示できません。": "This image can't be displayed.",
  "文書が更新されました。添付をやり直してください。":
    "The document was updated. Please attach again.",
  "添付に失敗しました: {message}": "Attach failed: {message}",
  取消: "Cancel",
  保存中: "Saving",
  同期済み: "Synced",
  "端末に保存済み・未同期": "Not synced, kept here",
  "文はこの画面にしかありません。閉じないでください。": "Your text is only on this screen. Please don't close it.",
  "{reason}文はこの画面にしかありません。閉じないでください。": "{reason} Your text is only on this screen. Please don't close it.",
  競合を確認してください: "Please review the conflict",
  再ログインが必要です: "You need to sign in again",
  読み込み中: "Loading",
  "文書を取得できません。": "Couldn't fetch the document.",
  読み込み中のメディア: "Loading media",
  "画像は100MBまでです。": "Images can be up to 100 MB.",
  "動画は10GBまでです。": "Videos can be up to 10 GB.",
  "音声は100MiBまでです。": "Audio can be up to 100 MiB.",
  "この形式のファイルは添付できません。": "This file type can't be attached.",
  "空のファイルは添付できません。": "Empty files can't be attached.",
  "暗号化したパートの長さが一致しません。": "The encrypted part length doesn't match.",
  "メディアを取得できません。": "Couldn't fetch the media.",
  "サーバーに接続できません。": "Couldn't connect to the server.",
  "参照の整合性が取れないため保存できません。": "Couldn't save: the references are inconsistent.",
  "本文の整合性が取れないため保存できません。": "Couldn't save: the content is inconsistent.",
  "再ログインが必要です。": "You need to sign in again.",

  // Conflict / draft dialogs
  この端末の内容: "On this device",
  サーバーの内容: "On the server",
  競合しています: "There's a conflict",
  編集して保存: "Edit and save",
  サーバーの内容を使う: "Use the server version",
  "競合があります。": "There's a conflict.",
  "添付情報の整合性を修復しました。": "Repaired the attachment references.",
  未確定の入力が残っています: "Unconfirmed input remains",
  未同期の入力が残っています: "Unsynced input remains",
  "前回の続きがあります。採用しますか。": "There's input left over from last time. Use it?",
  採用する: "Use it",
  破棄する: "Discard",
  "保存済みの下書きを読み込めませんでした。": "Couldn't load the saved draft.",

  // Vault / WebAuthn errors
  "このパスキー用の鍵が見つかりません。": "No key found for this passkey.",
  "復旧情報が見つかりません。": "No recovery information found.",
  "このアカウントのパスキー情報を取得できません。":
    "Couldn't fetch this account's passkey information.",
  "パスキーの操作が取り消されました。": "The passkey operation was cancelled.",
  "この環境ではパスキーを利用できません。": "Passkeys aren't available in this environment.",
  "パスキーの操作に失敗しました。": "The passkey operation failed.",
  "パスキーの作成が完了しませんでした。": "Passkey creation didn't complete.",
  "パスキーの操作が完了しませんでした。": "The passkey operation didn't complete.",

  // Passkeys and account
  パスキーとアカウント: "Passkeys and account",
  "今までの復旧キーは使えなくなります。": "The old one stops working.",
  復旧キーを更新: "Make a new recovery key",
  "30日間パスキーなしで開く": "No passkey for 30 days",
  この端末だけ: "This device only",
  次はパスキーで開く: "Ask for the passkey next time",
  "いまは {date} までパスキーなしで開けます。": "Opens without it until {date}.",
  "この端末では {date} までパスキーなしで開けます。": "This device opens without a passkey until {date}.",
  "次回はパスキーが必要です。": "You'll need your passkey next time.",
  ログアウト: "Log out",
  "ログアウトを確認できませんでした。": "Couldn't confirm the logout.",
  "このページは閉じましたが、サーバーではまだログインしたままかもしれません。通信を確認して、もう一度お試しください。":
    "This page is locked, but the server may still count you as logged in. Check your connection and try again.",
  もう一度ログアウト: "Log out again",
  "ログアウトしましたが、このページは開いたままです": "You're logged out, but this page is still open",
  "送信も、この端末への保存もできなかった文があります。ページを閉じると、この文は消えます。端末に保存できるようになったら、もう一度ログアウトしてください。":
    "Some text couldn't be sent or kept on this device. If you close the page, that text is lost. Once this device can keep it, log out again.",
  "送信も、この端末への保存もできなかった文があるため、このページは開いたままです。閉じると、この文は消えます。サーバーではまだログインしたままかもしれません。保存できるようになったら、もう一度ログアウトしてください。":
    "This page is still open because some text couldn't be sent or kept on this device. If you close it, that text is lost. The server may still count you as logged in. Once the text can be saved, log out again.",
  ページに戻る: "Back to the page",
  パスキーとログイン状況: "Passkeys and logins",
  パスキー: "Passkeys",
  "パスキー {number}": "Passkey {number}",
  "{date} 登録": "Added {date}",
  いま使用中: "in use now",
  無効にする: "Turn off",
  パスキーを無効にしますか: "Turn off this passkey?",
  "パスキーを無効にしました。": "Passkey turned off.",
  ログイン中: "Logged in",
  このブラウザー: "This browser",
  別のブラウザー: "Another browser",
  "{date} から": "Since {date}",
  "別のブラウザーをログアウトしました。": "The other browser is logged out.",
  "別のブラウザーをログアウトできませんでした。通信を確認してください。": "Couldn't log out the other browser. Check your connection.",
  "このパスキーでは今後開けなくなります。ほかのパスキーと復旧キーは変わりません。":
    "This passkey will no longer open the sheet. Your other passkeys and your recovery key are unchanged.",

  "本文が上限（1MiB）を超えているため保存できません。内容は端末に保持しています。":
    "The sheet is over the 1 MiB limit and can't be saved. Your text is kept on this device.",
  "本文が上限（1MiB）を超えているため保存できません。": "The sheet is over the 1 MiB limit and can't be saved.",

  // Rollback detection / recovery order
  "サーバーの内容が以前の版に戻されています。適用していません。この画面の内容は端末に退避しました。再読み込みして確認してください。":
    "The server returned an older version. It was not applied. What you see here has been kept on this device. Reload to review.",
  "サーバーの内容が以前の版に戻されています。適用していません。": "The server returned an older version. It was not applied.",
  "サーバーの内容が、この端末で以前に開いた版より古くなっています":
    "The server's copy is older than one this device has already opened",
  以前より古い内容です: "This is an older copy",
  この古い版を開く: "Open this older copy",
  "新しい復旧キーの保存を確認できなかったため、復旧を完了していません。今までの復旧キーは引き続き使えます。":
    "Recovery was not completed because the new recovery key was not confirmed as saved. Your current recovery key still works.",

  // "More" menu
  いまの1枚を保管して白紙にする: "Archive and start blank",
  過去のバックアップ: "Past backups",
  "{count}件": "{count}",
  読み取り専用: "Read-only",
  空のシートは保管できません: "Cannot archive an empty sheet",
  添付のアップロード中は実行できません: "Wait for attachment uploads to finish",
  "文字入力を確定してからやり直してください。": "Finish text composition and try again.",
  いまの1枚を保管して白紙にしますか: "Archive this sheet and start blank?",
  "いまの1枚を読み取り専用のバックアップとして保管し、新しい白紙にします。":
    "This sheet will be frozen as a read-only backup, and you'll start with a new blank sheet.",
  保管して白紙にする: "Archive and clear",
  "保管して新しい白紙にしました。": "Archived and reset to a blank sheet.",
  "保管できませんでした: {message}": "Couldn't archive: {message}",
  全文コピー: "Copy all",
  削除: "Delete",
  "過去のバックアップはまだありません。": "No past backups yet.",
  "「いまの1枚を保管して白紙にする」で、現在の内容を読み取り専用として保管できます。":
    "Use \"Archive and start blank\" to freeze your current sheet as a read-only backup.",
  "（添付のみ）": "(Attachments only)",
  "（本文なし）": "(No text)",
  "（読み込めません）": "(Unable to decrypt)",
  "{count}文字": "{count} chars",
  "添付 1件": "1 attachment",
  "添付 {count}件": "{count} attachments",
  "使用容量: {used} / {limit}": "Storage: {used} / {limit}",
  "{count} / {max} 件": "{count} / {max} backups",
  このバックアップを削除しますか: "Delete this backup?",
  "削除すると元に戻せません。このバックアップだけで使われている添付も削除対象になります。":
    "This cannot be undone. Attachments used only by this backup will also be scheduled for deletion.",
  "バックアップを削除しました。": "Backup deleted.",
  "バックアップを読み込めませんでした。": "Couldn't load the backup.",
  "コピーする本文がありません。": "No text to copy.",
  "コピーできませんでした。": "Couldn't copy.",
  別端末で保管して白紙に戻されました: "Archived and reset on another device",
  "別の端末またはタブで保管して白紙に戻されました。この画面の未保存内容を新しい白紙に書くか、破棄して白紙に合わせるか選んでください。":
    "This sheet was archived and reset to blank on another device or tab. Choose whether to write your unsaved changes onto the new blank sheet or discard them.",
  今の未保存内容を新しい白紙に書く: "Write my unsaved changes to the new blank sheet",
  破棄して白紙に合わせる: "Discard and match the blank sheet",
  "別端末で保管して白紙に戻されました。": "Archived and reset on another device.",
  今すぐロック: "Lock now",
  パスキーを追加: "Add a passkey",
  使い方: "How to use",
  "txt を紹介する": "Share txt",
  アカウントを削除: "Delete account",
  "リンクをコピーしました。": "Link copied.",
  "共有できませんでした。アドレスバーのURLを共有してください。":
    "Couldn't share. Please share the URL from the address bar.",
  "保持できませんでした: {message}": "Couldn't keep it on this device: {message}",
  "パスキーを追加しました。": "Passkey added.",
  アカウントを削除しますか: "Delete your account?",
  "本文・添付・鍵が削除され、元に戻せません。":
    "Your sheet, attachments and keys will be deleted and can't be restored.",
  削除する: "Delete",
  言語: "Language",

  // Onboarding
  すぐ書ける: "Just write",
  "タイトルも保存ボタンも要りません。自動で保存・同期され、白紙のシートも足せます。":
    "No titles, no save button. It saves and syncs automatically, and you can add blank sheets.",
  "メールアドレスもパスワードも要りません。指紋・顔・端末のロック解除などで開きます。":
    "No email address, no password. Open it with your fingerprint, face, or device unlock.",
  端末で暗号化: "Encrypted on your device",
  "本文と添付はこの端末で暗号化され、サーバーには暗号文だけが届きます。運営者も中身を読めません。":
    "Text and attachments are encrypted on this device; only ciphertext reaches the server. Not even the operator can read the contents.",
  復旧キーを控える: "Keep a recovery key",
  "パスキーを失くしたときに開ける唯一の鍵です。次の画面で表示されるので、パスキーとは別の場所に保存してください。":
    "It's the only key that can open your sheet if you lose your passkey. It appears on the next screen — store it somewhere separate from your passkey.",
  次へ: "Next",
  パスキーを作成: "Create a passkey",
  戻る: "Back",
  "ここから書く。": "Write from here.",
  空白も改行も: "Blank lines and breaks",
  "そのまま残る。": "stay exactly as written.",
  こんにちは: "Hello",
  わかった: "Got it",
  "写真・動画・音声を本文に入れる": "Add photos, videos and audio to your sheet",
  "ロック・パスキー・復旧キー・使い方": "Lock, passkeys, recovery key, and how to use",
  "メールアドレスなしで、1枚のテキストを。パスキーで開いて、端末で暗号化されるメモです。":
    "One sheet of text, no email address. A note opened with a passkey and encrypted on your device.",
};

function storedLocale(): Locale | null {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return value === "ja" || value === "en" ? value : null;
  } catch {
    return null;
  }
}

function detectLocale(): Locale {
  if (typeof window === "undefined") return "ja";
  const saved = storedLocale();
  if (saved) return saved;
  const languages =
    typeof navigator !== "undefined" ? (navigator.languages ?? [navigator.language]) : [];
  const first = languages.find((entry) => typeof entry === "string" && entry.length > 0);
  return first && first.toLowerCase().startsWith("ja") ? "ja" : "en";
}

let current: Locale = detectLocale();

/** The active UI locale. */
export function getLocale(): Locale {
  return current;
}

/** BCP 47 tag for date/time formatting that follows the UI language. */
export function localeTag(): string {
  return current === "ja" ? "ja-JP" : "en-US";
}

/**
 * Translates a Japanese source string. `{name}` placeholders are filled
 * from `params`. In Japanese the source is returned as-is (after filling).
 */
export function t(source: string, params?: Record<string, string>): string {
  let text = current === "en" ? (EN[source] ?? source) : source;
  if (params) {
    for (const [name, value] of Object.entries(params)) {
      text = text.replaceAll(`{${name}}`, () => value);
    }
  }
  return text;
}

/**
 * Persists the chosen locale on this device and reloads so every string,
 * including module-level ones, is rendered in the new language.
 */
export function setLocale(locale: Locale): void {
  if (locale === current) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    // Storage may be unavailable (private mode); the reload still applies
    // the in-memory choice for this session only if we skip persistence —
    // but a reload would lose it, so just update in place instead.
    current = locale;
    return;
  }
  window.location.reload();
}

/**
 * Localizes the static shell: `<html lang>`, meta/OG descriptions, and the
 * fixed labels baked into index.html. Runs once at app startup, before the
 * gate is shown. In Japanese this is a no-op (the shell ships in Japanese).
 */
export function applyStaticLocale(): void {
  if (current === "ja" || typeof document === "undefined") return;
  document.documentElement.lang = "en";
  const setMeta = (selector: string, value: string) => {
    document.querySelector(selector)?.setAttribute("content", value);
  };
  setMeta('meta[name="description"]', t("メールアドレスなしで、パスキーだけで使える、あなた専用の1枚のテキスト。本文と添付は端末で暗号化され、サーバーには暗号文だけが保存されます。"));
  setMeta('meta[property="og:title"]', t("txt — メールアドレスなしで、1枚のテキストを。"));
  setMeta('meta[property="og:description"]', t("パスキーだけで使える、あなた専用の1枚。本文と添付は端末で暗号化され、サーバーには暗号文だけが届きます。"));
  setMeta('meta[property="og:image:alt"]', t("txt. — メールアドレスなしで、1枚のテキストを。"));
  setMeta('meta[property="og:locale"]', "en_US");

  const setText = (selector: string, value: string) => {
    const node = document.querySelector(selector);
    if (node) node.textContent = value;
  };
  const setAttr = (selector: string, name: string, value: string) => {
    document.querySelector(selector)?.setAttribute(name, value);
  };
  setText("#link-title", t("共有されたメモ"));
  setText("#link-import", t("追加シートとして取り込む"));
  setText("#link-close", t("閉じる"));
  setText(".empty-hint", t("ここから書く。自動で保存されます。"));
  setAttr("#attach-button", "title", t("添付"));
  setAttr("#attach-button", "aria-label", t("添付"));
  setAttr("#add-button", "title", t("白紙のシートを追加"));
  setAttr("#add-button", "aria-label", t("白紙のシートを追加"));
  setText("#leave-button span", t("閉じる"));
  setAttr("#more-button", "title", t("その他"));
  setAttr("#more-button", "aria-label", t("その他"));
  setText(".gate-details summary", t("復旧キーで開く"));
  const recoveryLabel = document.querySelector(".gate-details .field span");
  if (recoveryLabel) recoveryLabel.textContent = t("復旧キー");
  setText("#recovery-submit", t("復旧キーを使う"));
  setText("#intro-skip", t("スキップ"));
  setAttr("#archives-back", "title", t("戻る"));
  setAttr("#archives-back", "aria-label", t("戻る"));
  setAttr("#archives-close", "title", t("閉じる"));
  setAttr("#archives-close", "aria-label", t("閉じる"));
}
