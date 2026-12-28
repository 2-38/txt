/**
 * Links to a sheet on their way to the server (spec §22): one after the
 * other, so that the link the owner is shown is the one that works.
 */
import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import { ShareLinks } from "../../apps/web/src/app/share-links.ts";

const SHEET = "sheet-a";
const settle = () => new Promise<void>((resolve) => { setTimeout(resolve); });

/** A link whose request is on its way until `arrive` is called. */
function link(url: string, server: string[]) {
  let arrive!: (how?: "fail") => void;
  let started = false;
  const answer = new Promise<void>((resolve, reject) => {
    arrive = (how) => { if (how === "fail") reject(new TypeError("offline")); else resolve(); };
  });
  return {
    made: { url },
    make: async () => { started = true; await answer; server.push(url); return { url }; },
    arrive: async (how?: "fail") => { arrive(how); await settle(); },
    isOnItsWay: () => started,
  };
}

describe("links on their way", () => {
  it("spec: the second request leaves when the first one has arrived, whatever became of it", async () => {
    const links = new ShareLinks();
    const server: string[] = [];
    const [one, two] = [link("one", server), link("two", server)];
    const first = links.publish(SHEET, "read", one.make).catch(() => "failed");
    const second = links.publish(SHEET, "read", two.make);
    await settle();
    expect(one.isOnItsWay()).toBe(true);
    expect(two.isOnItsWay()).toBe(false);
    await one.arrive("fail");
    expect(await first).toBe("failed");
    expect(two.isOnItsWay()).toBe(true);
    await two.arrive();
    expect(await second).toEqual({ url: "two" });
    expect(server).toEqual(["two"]);
  });

  it("spec: a link works until another one of its kind, for its sheet, has replaced it", async () => {
    const links = new ShareLinks();
    const read = await links.publish(SHEET, "read", async () => ({ url: "read" }));
    const edit = await links.publish(SHEET, "edit", async () => ({ url: "edit" }));
    const other = await links.publish("sheet-b", "read", async () => ({ url: "other" }));
    for (const [sheet, mode, made] of [[SHEET, "read", read], [SHEET, "edit", edit], ["sheet-b", "read", other]] as const) {
      expect(links.works(sheet, mode, made!)).toBe(true);
    }
    const next = await links.publish(SHEET, "read", async () => ({ url: "next" }));
    expect(links.works(SHEET, "read", read!)).toBe(false);
    expect(links.works(SHEET, "read", next!)).toBe(true);
    expect(links.works(SHEET, "edit", edit!)).toBe(true);
  });

  it("spec: a request that was given up, or failed, replaces nothing", async () => {
    const links = new ShareLinks();
    const read = await links.publish(SHEET, "read", async () => ({ url: "read" }));
    expect(await links.publish(SHEET, "read", async () => null)).toBeNull();
    await expect(links.publish(SHEET, "read", async () => { throw new TypeError("offline"); })).rejects.toThrow("offline");
    expect(links.works(SHEET, "read", read!)).toBe(true);
  });

  it("spec: turning links off waits its turn as well, and ends them", async () => {
    const links = new ShareLinks();
    const server: string[] = [];
    const slow = link("read", server);
    const made = links.publish(SHEET, "read", slow.make);
    const edit = links.publish(SHEET, "edit", async () => ({ url: "edit" }));
    const off = links.end(SHEET, ["read"], async () => { server.push("off"); });
    await settle();
    expect(server).toEqual([]);
    await slow.arrive();
    await off;
    expect(server).toEqual(["read", "off"]);
    expect(links.works(SHEET, "read", (await made)!)).toBe(false);
    expect(links.works(SHEET, "edit", (await edit)!)).toBe(true);
    await expect(links.end(SHEET, ["edit"], async () => { throw new TypeError("offline"); })).rejects.toThrow("offline");
    expect(links.works(SHEET, "edit", (await edit)!)).toBe(true);
  });

  it("spec: no link is kept: the key of the sheet is in it, and this outlives a lock", async () => {
    const links = new ShareLinks();
    const made = await links.publish(SHEET, "read", async () => ({ url: "https://txt.example/sheet/1#share-v1=key" }));
    expect(inspect(links, { depth: Infinity, showHidden: false })).not.toContain("share-v1");
    expect(links.works(SHEET, "read", made!)).toBe(true);
  });
});
