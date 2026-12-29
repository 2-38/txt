**English** · [日本語](./README.ja.md)

<p align="center">
  <img src="./apps/web/static/og.png" width="640" alt="txt — One sheet of text, no email address.">
</p>

<h1 align="center">txt</h1>

<p align="center">
  One sheet of text, no email address. Opened with a passkey, encrypted on your device.
</p>

<p align="center">
  <a href="https://txt.2-38.com"><img src="https://img.shields.io/badge/website-txt.2--38.com-black" alt="Website"></a>
  <img src="https://img.shields.io/badge/spec-1.5-blue" alt="Spec 1.5">
  <img src="https://img.shields.io/badge/auth-passkey%20only-green" alt="Passkey only">
  <img src="https://img.shields.io/badge/encryption-E2EE-brightgreen" alt="E2EE">
</p>

**txt** is a memo at [txt.2-38.com](https://txt.2-38.com). It opens directly to your main sheet. Text and attachments (photos, videos, audio) are encrypted in your browser before anything leaves the device, so the server only ever stores ciphertext.

The implementation standard is [`spec.md`](./spec.md) (spec version 1.5, Web-only). This repository implements **the Web app and the server (Worker) only** — it works in desktop and mobile browsers, with no native app to install. Development rules live in [`AGENTS.md`](./AGENTS.md).

## ✨ Features

- 📄 **Main and extra sheets** — saved and synced automatically, with no titles or folders to manage. The page-with-a-plus button at the bottom adds a blank sheet; the sheet name beside it opens the list to switch. The eight-sheet limit includes hidden sheets; hide, show or delete sheets under **Organize**
- 🔑 **Passkey only** — no email address, phone number, or password; sign in with a discoverable passkey (fingerprint, face, or device unlock)
- 🔐 **End-to-end encrypted** — a passkey PRF output derives a key-encryption key that wraps a random VaultKey; the server never receives plaintext, file names, MIME types, PRF output, or keys
- 🖼️ **Encrypted attachments** — photos, videos, and audio are encrypted per-file in chunks and streamed back with Range support
- 🌐 **Japanese / English UI** — the interface follows your browser language on first run and can be switched any time from the **More** menu; your choice is kept on the device
- 📱 **Responsive** — desktop and mobile browsers, including Apple-device WebAuthn/PRF and an encrypted-media Service Worker

## Import and share sheets

With Node.js 24 or later, run `node scripts/sheet-link.mjs < memo.txt` to generate an import link from 1–4096 bytes of UTF-8 text. An agent can hand the link to the recipient, who can preview the text and choose **Import as a sheet** to add an editable copy to their account.

From an extra sheet, choose **More → Share this sheet** to create a view or edit link. Editors collaborate on the same sheet and choose what to keep if edits conflict. Creating or replacing an edit link saves a checkpoint of the owner-verified text and attachments. The owner can preview and restore it from **More → Undo shared edits**, which turns off the existing links. The owner adds attachments and can also turn off either link under **Share this sheet**. Anyone holding the link has its assigned permissions.

## 🔐 How the encryption works

| Layer | What happens |
| --- | --- |
| Passkey (WebAuthn + PRF) | The PRF output never leaves the device |
| Key encryption key (KEK) | Derived from the PRF output with HKDF |
| VaultKey | A random 32-byte key, stored on the server only wrapped by the KEK |
| Document & media | Encrypted client-side (AES-GCM); the server stores ciphertext in D1 / private R2 |
| Recovery key | A `TXT1.`-format key shown once at registration — the only way back if every passkey is lost |

Sessions are Cookie-only. Saves use ETag compare-and-swap with mutation IDs, so two devices never silently overwrite each other — a conflict is surfaced and decided by you.

> [!NOTE]
> The server cannot verify plaintext. All content validation happens on the client, and the server is written to not trust it.

## 🧱 Architecture

| Area | Implementation |
| --- | --- |
| Host / WebAuthn RP ID | `txt.2-38.com` |
| Server | Cloudflare Workers + Hono |
| Data | D1 (credentials, ciphertext, sync state), private R2 (encrypted attachments) |
| Sign-in | Discoverable passkeys — no email, phone, or password |
| Encryption | Client-side E2EE: VaultKey wrapped by a PRF-derived KEK |
| Web | HTML/CSS/JavaScript + a minimal ProseMirror set |
| Save & sync | Conditional HTTP updates (ETag) / short-interval polling / BroadcastChannel assist |

```
apps/
  web/          # editor, WebAuthn/PRF, crypto worker, media Service Worker, sync
  worker/       # Hono routing, auth, D1, R2, cleanup, security headers
packages/
  protocol/     # encoding, HKDF/AES-GCM contract, key derivation, document model, test vectors
migrations/     # D1 schema
tests/
  protocol/     # crypto contract known-answer tests
  editor/       # document model and media insertion rules
  worker/       # Worker integration tests (real D1/R2 bindings)
  e2e/          # real-browser E2E (CDP virtual authenticators + PRF)
config/         # wrangler config for local development
scripts/        # dev server launcher, production smoke test
```

## 🚀 Development

Use Node.js 24 LTS. If you use Node.js 22, Wrangler requires version 22.19.0 or later.

```bash
npm ci

# Local development (build -> D1 migrations -> wrangler dev)
npm run dev            # http://localhost:8799

# Verification
npm run check          # typecheck + protocol/editor/web/security tests + Worker tests
npm run build          # build the Web app
npm run test:e2e       # real-browser E2E (needs the dev server running)

# Production
# Migrations first: the new Worker may need them. One that drops what the live Worker still uses comes after the deploy.
npx wrangler d1 migrations apply txt --remote    # apply pending D1 migrations (not part of deploy)
npm run deploy                                   # build + deploy the Worker
bash scripts/smoke-prod.sh
```

> [!TIP]
> `npm run dev` builds and starts the server together on purpose: `wrangler dev` fixes its asset manifest at startup, so building first and restarting avoids hashed-filename mismatches (a `500` on `/`).

## ✅ Implemented, and the honest limits

Implemented (spec §16 phases 1–3, plus i18n in 1.4):

- **Groundwork verified first**: Japanese IME composition state machine, media, Undo, PRF/crypto formats, chunked-ciphertext Range delivery
- **Web foundation**: registration, recovery, sessions, encrypted documents, the shared document model, CAS, encrypted drafts (IndexedDB)
- **Web complete**: attachments, conflicts, cleanup, security, public surface
- **Browsers**: responsive mobile UI, Apple-device WebAuthn/PRF, encrypted-media Service Worker, Apple touch icon
- **Onboarding & look**: a four-slide intro from "Get started", one-time hints after registration, an empty-state hint, an orange cloth that hangs at the entrance and lifts when the sheet opens, a centered 720px column on wide screens, animation that never moves the editing surface, `prefers-reduced-motion` support
- **Sharing & search**: OGP / `summary_large_image` share cards (generated with `npm run brand:images`), search indexing allowed with `robots.txt`, and **More → Share txt** (shares the app URL only, never the sheet)
- **i18n**: Japanese/English UI with browser-language detection and a manual switch (spec §4.7)

Verified behaviour includes: passkey registration (residentKey required / UV required / attestation none) with real PRF output, VaultKey wrap/unwrap, recovery-key generation and verification, ETag-conditional document saves with idempotent mutation-ID retries and distinct 412/409/422 handling, chunk-encrypted attachments with `Range`/`HEAD`/`206`/`416` delivery while referenced, syncing only confirmed snapshots during IME composition, and cleanup of unreferenced media after a 24-hour grace period.

Not yet done — stated plainly:

- **Manual testing with real IMEs (§17.1/§17.2)**: automated tests cover composition event ordering and the state machine, but real macOS/Windows/iOS IMEs, flick input, and live conversion are unverified on hardware.
- **512 MiB video seeking on hardware (§17.5)**: chunk encryption and Range delivery are verified; real large-file playback on devices is not.
- **Independent security review (§6.3)**: not done. The crypto container is an application-specific design, not an audited standard format.
- **Manual passkey testing on production accounts**: automated E2E uses Chromium virtual authenticators; interoperability with real passkeys (1Password, Apple Passwords, …) is unverified.

## ⚠️ Security notes

- The server never receives plaintext, file names, MIME types, PRF output, VaultKey, or fileKeys.
- `toJSON()` output is never sent as-is (it would leak PRF results); DTOs are assembled field by field for signature verification only.
- No plaintext or keys in `localStorage` / `sessionStorage` (IndexedDB holds encrypted drafts only; `localStorage` keeps only two non-content values: the UI-language choice and, per document, the revision number used for rollback detection).
- API, ciphertext, and decrypted responses are `private, no-store`; only hashed static assets are cached long-term.

## 📄 License

[MIT](LICENSE)

## Feedback & Feature Requests

Both humans and AI agents can submit bug reports or feature requests through the unified intake (please do not include personal data, secrets, or credentials):

- Guide & API spec: https://kan.2-38.com/en/feedback
- Agent skill: https://kan.2-38.com/SKILL.md
- Public MCP: `https://kan.2-38.com/mcp` (`get_feedback_challenge` → `submit_feedback` with `project: "kandotrun/txt"`)
