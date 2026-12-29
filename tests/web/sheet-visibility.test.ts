/**
 * Hiding and showing sheets (spec §21): the server is told one change after
 * the other, whichever page they were made on, and in the end it holds what
 * the page shows.
 */
import { describe, expect, it } from "vitest";

import { SheetVisibility } from "../../apps/web/src/app/sheet-visibility.ts";

function harness(ids: string[] = ["a", "b"]) {
  /** What the page shows, what the server holds, and what it was told, in order. */
  const shown = new Map(ids.map((id) => [id, false]));
  const server = new Map(ids.map((id) => [id, false]));
  const told: string[] = [];
  const waiting: Array<(how?: "fail") => void> = [];
  let failures = 0;
  const reasons: Array<[string, unknown]> = [];
  const visibility = new SheetVisibility({
    send: (id, hidden) => new Promise<void>((resolve, reject) => {
      told.push(`${id}:${hidden ? "hide" : "show"}`);
      waiting.push((how) => {
        if (how === "fail") { reject(new TypeError("offline")); return; }
        server.set(id, hidden);
        resolve();
      });
    }),
    show: (id, hidden) => { shown.set(id, hidden); },
    failed: (id, error) => { failures += 1; reasons.push([id, error]); },
  });
  const settle = () => new Promise<void>((resolve) => { setTimeout(resolve); });
  return {
    reasons,
    visibility, shown, server, told, settle,
    toggle: (id: string) => visibility.change(id, !shown.get(id)),
    /** The oldest request that is on its way gets its answer. */
    async answer(how?: "fail") { waiting.shift()!(how); await settle(); },
    onItsWay: () => waiting.length,
    failures: () => failures,
  };
}

describe("hiding and showing sheets", () => {
  it("spec: a change is shown at once, and the next one waits until it has arrived", async () => {
    const h = harness();
    h.toggle("a");
    expect(h.shown.get("a")).toBe(true);
    h.toggle("a");
    expect(h.shown.get("a")).toBe(false);
    await h.settle();
    expect(h.told).toEqual(["a:hide"]);
    await h.answer();
    expect(h.told).toEqual(["a:hide", "a:show"]);
    await h.answer();
    expect(h.server.get("a")).toBe(false);
    expect(h.shown.get("a")).toBe(false);
  });

  it("spec: only the last word of several quick changes is told", async () => {
    const h = harness();
    h.toggle("b"); // keeps the queue busy
    for (let n = 0; n < 5; n++) h.toggle("a");
    await h.answer();
    await h.answer();
    await h.settle();
    expect(h.told).toEqual(["b:hide", "a:hide"]);
    expect(h.server.get("a")).toBe(h.shown.get("a"));
    expect(h.onItsWay()).toBe(0);
  });

  it("spec: a change that failed is taken back and said, together with what was changed on top of it", async () => {
    const h = harness();
    h.toggle("a");
    await h.answer("fail");
    expect(h.shown.get("a")).toBe(false);
    expect(h.failures()).toBe(1);
    expect(h.reasons).toEqual([["a", new TypeError("offline")]]);
    h.toggle("a");
    await h.answer();
    expect(h.server.get("a")).toBe(true);
    expect(h.failures()).toBe(1);
  });

  it("spec: a list the server made before it knew of the change does not undo it on the page", async () => {
    const h = harness();
    h.toggle("a");
    await h.settle();
    h.shown.set("a", false); // the older list arrives
    h.visibility.keep((id) => h.shown.get(id));
    expect(h.shown.get("a")).toBe(true);
    await h.answer();
    expect(h.shown.get("a")).toBe(true);
    // Known to the server: from now on its list is right, also about another device.
    h.shown.set("a", false);
    h.visibility.keep((id) => h.shown.get(id));
    expect(h.shown.get("a")).toBe(false);
  });

  it("spec: when the session ends, nothing more is told, shown or taken back", async () => {
    const h = harness();
    h.toggle("a");
    h.toggle("b");
    await h.settle();
    h.visibility.end();
    h.shown.clear();
    await h.answer("fail");
    expect(h.told).toEqual(["a:hide"]);
    expect(h.shown.size).toBe(0);
    expect(h.failures()).toBe(0);
    h.visibility.keep(() => false);
    expect(h.shown.size).toBe(0);

    // The next session starts from the list it reads.
    h.shown.set("a", false);
    h.toggle("a");
    await h.settle();
    expect(h.told).toEqual(["a:hide", "a:hide"]);
    await h.answer();
    expect(h.server.get("a")).toBe(true);
  });

  it("spec: a request of the session before is not overtaken by one of the next", async () => {
    const h = harness();
    h.toggle("a");
    await h.settle();
    h.visibility.end();
    h.shown.set("a", false);
    h.toggle("a");
    h.toggle("a");
    h.toggle("a");
    await h.settle();
    expect(h.told).toEqual(["a:hide"]);
    await h.answer();
    await h.answer();
    expect(h.server.get("a")).toBe(true);
    expect(h.shown.get("a")).toBe(true);
  });

  it("spec: a sheet that is deleted takes its changes along, and nothing is said about them", async () => {
    const h = harness();
    h.toggle("a");
    h.toggle("b"); // waits for the first one
    await h.settle();
    for (const id of ["a", "b"]) {
      h.visibility.forget(id);
      h.shown.delete(id);
    }
    await h.answer("fail"); // the server does not know it any more
    expect(h.failures()).toBe(0);
    expect(h.told).toEqual(["a:hide"]);
    h.visibility.keep(() => false);
    expect(h.shown.size).toBe(0);
  });
});
