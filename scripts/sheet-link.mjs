#!/usr/bin/env node
import { stdin, stdout, stderr } from "node:process";
import { createSheetLink, MAX_LINK_TEXT_BYTES } from "../packages/protocol/src/sheet-link.ts";

try {
  const chunks = [];
  let length = 0;
  for await (const chunk of stdin) {
    length += chunk.length;
    if (length > MAX_LINK_TEXT_BYTES) throw new RangeError();
    chunks.push(chunk);
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  const origin = new URL(process.env.TXT_SHEET_ORIGIN ?? "https://txt.2-38.com");
  if (origin.origin !== "https://txt.2-38.com" &&
      !(origin.protocol === "http:" && ["localhost", "127.0.0.1"].includes(origin.hostname))) {
    throw new Error();
  }
  stdout.write(await createSheetLink(origin.origin, text) + "\n");
} catch {
  stderr.write("Could not create link. Provide 1–4096 bytes of UTF-8 text on stdin and a supported origin.\n");
  process.exitCode = 1;
}
