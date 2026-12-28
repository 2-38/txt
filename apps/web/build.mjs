/**
 * Web build: bundles the app entry and copies static assets.
 *
 * Spec §2/§16: no framework. HTML/CSS/JS plus the minimal ProseMirror set.
 * The output directory is what the Worker serves through the ASSETS binding.
 */

import esbuild from "esbuild";
import fs from "node:fs/promises";
import path from "node:path";

import { renderStaticHeaders } from "../worker/src/security-headers.ts";

const root = path.dirname(new URL(import.meta.url).pathname);
const dist = path.join(root, "dist");

await fs.rm(dist, { recursive: true, force: true });
await fs.mkdir(dist, { recursive: true });

const common = {
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
  sourcemap: false,
  outdir: path.join(dist, "assets"),
  entryNames: "[name].[hash]",
  assetNames: "assets/[name].[hash]",
  metafile: true,
  legalComments: "none",
  define: {
    "process.env.NODE_ENV": '"production"',
  },
};

// The app is split: the gate (auth, onboarding, crypto) loads first and the
// editor engine arrives as its own chunk, fetched while the gate is on screen.
const app = await esbuild.build({
  ...common,
  entryPoints: { app: path.join(root, "src/app/main.ts") },
  splitting: true,
  chunkNames: "chunk.[hash]",
});

// Workers are self-contained files: the Service Worker is also served from
// `/sw.js`, where a relative import of a shared chunk would not resolve.
const workers = await esbuild.build({
  ...common,
  entryPoints: {
    "sw": path.join(root, "src/app/service-worker.ts"),
    "crypto-worker": path.join(root, "src/app/crypto-worker.ts"),
  },
  splitting: false,
});

// One stylesheet for the browser: the cloth of the entrance has its own source
// file, and its pictures get hashed names like the bundles.
await esbuild.build({
  entryPoints: { styles: path.join(root, "static/styles.css") },
  bundle: true,
  minifyWhitespace: true,
  outdir: dist,
  assetNames: "assets/[name].[hash]",
  loader: { ".webp": "file" },
});

const result = { metafile: { outputs: { ...app.metafile.outputs, ...workers.metafile.outputs } } };

// The Service Worker must be reachable at a stable, unhashed path.
const swEntry = Object.keys(result.metafile.outputs).find((file) => /[/\\]sw\.[A-Z0-9]+\.js$/.test(file));
const cryptoWorkerEntry = Object.keys(result.metafile.outputs).find((file) =>
  /[/\\]crypto-worker\.[A-Z0-9]+\.js$/.test(file),
);
const appEntry = Object.keys(result.metafile.outputs).find((file) =>
  /[/\\]app\.[A-Z0-9]+\.js$/.test(file),
);
if (!swEntry || !appEntry || !cryptoWorkerEntry) {
  throw new Error("build: expected bundles were not produced");
}

const swOutput = path.basename(swEntry);
const cryptoWorkerOutput = path.basename(cryptoWorkerEntry);
const appOutput = path.basename(appEntry);

await fs.copyFile(path.join(dist, "assets", swOutput), path.join(dist, "sw.js"));

for (const name of [
  "index.html",
  "manifest.webmanifest",
  "icon.svg",
  // Share card and crawler files (spec §14).
  "og.png",
  "apple-touch-icon.png",
  "robots.txt",
]) {
  await fs.copyFile(path.join(root, "static", name), path.join(dist, name));
}

// `_headers` is a template: the header values have one source of truth, shared
// with the Worker (spec §14).
const headersTemplate = await fs.readFile(path.join(root, "static", "_headers"), "utf8");
await fs.writeFile(path.join(dist, "_headers"), renderStaticHeaders(headersTemplate));

// index.html references the hashed app bundle and the crypto worker URL.
const html = await fs.readFile(path.join(dist, "index.html"), "utf8");
const replaced = html
  .replace("__APP_BUNDLE__", `assets/${appOutput}`)
  .replace("__CRYPTO_WORKER__", `assets/${cryptoWorkerOutput}`);
await fs.writeFile(path.join(dist, "index.html"), replaced);

const total = Object.entries(result.metafile.outputs).reduce(
  (sum, [, output]) => sum + (output.bytes ?? 0),
  0,
);
console.log(`web build complete: ${Object.keys(result.metafile.outputs).length} bundles, ${(total / 1024).toFixed(1)} KiB`);
