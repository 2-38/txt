/**
 * Links to a sheet on their way to the server (spec §22): one after the
 * other, so that the link the owner is shown is the one that works.
 */
import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import { ApiRequestError } from "../../apps/web/src/app/api.ts";
import { endLink, endsAll, linkBefore, LinkInDoubt, sendLink, ShareLinks } from "../../apps/web/src/app/share-links.ts";
import type { LinkBefore, LinkList } from "../../apps/web/src/app/share-links.ts";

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
    made: { id: url },
    make: async () => { started = true; await answer; server.push(url); return { id: url }; },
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
    expect(await second).toEqual({ id: "two" });
    expect(server).toEqual(["two"]);
  });

  it("spec: a link whose answer comes after its sheet was found deleted does not work", async () => {
    const links = new ShareLinks();
    const server: string[] = [];
    const [late, other] = [link("late", server), link("other", server)];
    const made = links.publish(SHEET, "read", late.make);
    const kept = links.publish("sheet-b", "read", other.make);
    await settle();
    links.forget(SHEET);
    await late.arrive();
    await other.arrive();
    expect(links.works(SHEET, "read", (await made)!)).toBe(false);
    expect(links.works("sheet-b", "read", (await kept)!)).toBe(true);
  });

  it("spec: a list without a sheet ends its links, shown or on their way, and leaves those of others", async () => {
    const links = new ShareLinks();
    const server: string[] = [];
    const shown = await links.publish(SHEET, "read", async () => ({ id: "shown" }));
    const kept = await links.publish("sheet-b", "read", async () => ({ id: "kept" }));
    const [late, next] = [link("late", server), link("next", server)];
    const made = links.publish(SHEET, "edit", late.make);
    const other = links.publish("sheet-b", "edit", next.make);
    await settle();
    links.keep(() => true);
    expect(links.works(SHEET, "read", shown!)).toBe(true);
    links.keep((id) => id === "sheet-b");
    await late.arrive();
    await next.arrive();
    expect(links.works(SHEET, "read", shown!)).toBe(false);
    expect(links.works(SHEET, "edit", (await made)!)).toBe(false);
    expect(links.works("sheet-b", "read", kept!)).toBe(true);
    expect(links.works("sheet-b", "edit", (await other)!)).toBe(true);
  });

  it("spec: a link works until another one of its kind, for its sheet, has replaced it", async () => {
    const links = new ShareLinks();
    const read = await links.publish(SHEET, "read", async () => ({ id: "read" }));
    const edit = await links.publish(SHEET, "edit", async () => ({ id: "edit" }));
    const other = await links.publish("sheet-b", "read", async () => ({ id: "other" }));
    for (const [sheet, mode, made] of [[SHEET, "read", read], [SHEET, "edit", edit], ["sheet-b", "read", other]] as const) {
      expect(links.works(sheet, mode, made!)).toBe(true);
    }
    const next = await links.publish(SHEET, "read", async () => ({ id: "next" }));
    expect(links.works(SHEET, "read", read!)).toBe(false);
    expect(links.works(SHEET, "read", next!)).toBe(true);
    expect(links.works(SHEET, "edit", edit!)).toBe(true);
  });

  it("spec: a request that was given up, or failed, replaces nothing", async () => {
    const links = new ShareLinks();
    const read = await links.publish(SHEET, "read", async () => ({ id: "read" }));
    expect(await links.publish(SHEET, "read", async () => null)).toBeNull();
    await expect(links.publish(SHEET, "read", async () => { throw new TypeError("offline"); })).rejects.toThrow("offline");
    expect(links.works(SHEET, "read", read!)).toBe(true);
  });

  it("spec: turning links off waits its turn as well, and ends them", async () => {
    const links = new ShareLinks();
    const server: string[] = [];
    const slow = link("read", server);
    const made = links.publish(SHEET, "read", slow.make);
    const edit = links.publish(SHEET, "edit", async () => ({ id: "edit" }));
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
    const made = await links.publish(SHEET, "read", async () => ({ id: "one", url: "https://txt.example/sheet/1#share-v1=key" }));
    expect(inspect(links, { depth: Infinity, showHidden: false })).not.toContain("share-v1");
    expect(links.works(SHEET, "read", made!)).toBe(true);
  });
});

describe("a link whose answer was lost", () => {
  const LINK = { id: "new", url: "https://txt.example/sheet/new#share-v1=key" };
  const lost = async (): Promise<never> => { throw new TypeError("Failed to fetch"); };
  const there = (...ids: string[]) => async () => ({ ids });

  it("spec: is the link if the server has it, and is said not to be made if not", async () => {
    expect(await sendLink(LINK, lost, there("other", "new"), 0)).toBe(LINK);
    const missing = await sendLink(LINK, lost, there("other"), 0).catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(LinkInDoubt);
    expect(missing).toMatchObject({ message: "リンクを作れませんでした。もう一度お試しください。", link: null });
  });

  it("spec: stays in doubt while nobody can be asked, and can be asked for again", async () => {
    const doubt = await sendLink(LINK, lost, lost, 0).catch((error: unknown) => error) as LinkInDoubt<typeof LINK>;
    expect(doubt.message).toBe("リンクができたか、まだ確認できません。通信を確認してください。");
    expect(doubt.link).toBe(LINK);
    let sent = 0;
    expect(await sendLink(doubt.link!, null, there("new"), 0)).toBe(LINK);
    expect(await sendLink(LINK, async () => { sent += 1; }, lost, 0)).toBe(LINK);
    expect(sent).toBe(1); // an answer needs no second look
  });

  it("spec: names the link it takes the place of, so that one sent long ago cannot end a newer one", async () => {
    let current: string | null = "first";
    let ended = 0;
    const send = (id: string) => async ({ replaces, ended: known }: LinkBefore) => {
      if (current !== replaces || replaces === null && known !== ended) throw new ApiRequestError(412, "PRECONDITION_FAILED", "links changed");
      current = id;
    };
    const list = async (): Promise<LinkList> => ({
      modes: current ? ["edit", "read"] : ["edit"], ids: current ? ["other", current] : ["other"], ended: { read: ended, edit: 7 },
    });
    let arrive!: () => Promise<void>;
    const late = await sendLink({ id: "late" }, async () => {
      const before = await linkBefore("read", list);
      arrive = () => send("late")(before);
      return lost();
    }, list, 0).catch((error: unknown) => error);
    expect(late).toBeInstanceOf(LinkInDoubt);
    await send("shown")(await linkBefore("read", list));
    await expect(arrive()).rejects.toMatchObject({ status: 412 });
    expect(current).toBe("shown");
    // There is none, and then there is none again.
    [current, ended] = [null, 1];
    const first = await linkBefore("read", list);
    expect(first).toEqual({ replaces: null, ended: 1 });
    await send("next")(first);
    [current, ended] = [null, 2];
    await expect(send("late")(first)).rejects.toMatchObject({ status: 412 });
    expect(current).toBeNull();
  });

  it("spec: is shown when the server refuses it because it is there already", async () => {
    const refused = new ApiRequestError(412, "PRECONDITION_FAILED", "links changed");
    const refuse = async (): Promise<never> => { throw refused; };
    expect(await sendLink(LINK, refuse, there("other", "new"), 0)).toBe(LINK);
    await expect(sendLink(LINK, refuse, there("other"), 0)).rejects.toBe(refused);
    // Nobody can be asked: neither made nor refused, and it can be asked for again.
    expect(await sendLink(LINK, refuse, lost, 0).catch((error: unknown) => error)).toMatchObject({ name: "LinkInDoubt", link: LINK });
    const other = new ApiRequestError(422, "UNPROCESSABLE", "invalid share");
    await expect(sendLink(LINK, async () => { throw other; }, there("new"), 0)).rejects.toBe(other);
  });

  it("spec: a server of the version before does not say which links there are, and is told nothing about them", async () => {
    const earlier = async (): Promise<LinkList> => ({ modes: ["read"] });
    expect(await linkBefore("read", earlier)).toEqual({});
    expect(await linkBefore("edit", earlier)).toEqual({});
    expect(await linkBefore("edit", async () => ({ modes: ["read"], ids: ["one"], ended: { read: 0, edit: 3 } }))).toEqual({ replaces: null, ended: 3 });
    const refused = new ApiRequestError(412, "PRECONDITION_FAILED", "sheet changed");
    await expect(sendLink(LINK, async () => { throw refused; }, earlier, 0)).rejects.toBe(refused);
    expect(await sendLink(LINK, lost, earlier, 0).catch((error: unknown) => error)).toMatchObject({ name: "LinkInDoubt", link: LINK });
  });

  it("a refusal of the server is an answer, a breakdown of it is none", async () => {
    const refused = new ApiRequestError(412, "PRECONDITION_FAILED", "sheet changed");
    await expect(sendLink(LINK, async () => { throw refused; }, there("other"), 0)).rejects.toBe(refused);
    const broken = async (): Promise<never> => { throw new ApiRequestError(502, "HTTP_ERROR", "bad gateway"); };
    expect(await sendLink(LINK, broken, there("new"), 0)).toBe(LINK);
  });

  it("spec: turning a link off names it, so that a request that comes late does not end a newer one", async () => {
    const sent: Array<string | undefined> = [];
    const send = async (id?: string) => { sent.push(id); };
    await endLink("read", async () => ({ modes: ["edit", "read"], ids: ["one", "two"] }), send);
    expect(sent).toEqual(["two"]);
    // There is none any more: that is what was asked for.
    await endLink("read", async () => ({ modes: ["edit"], ids: ["one"] }), send);
    expect(sent).toEqual(["two"]);
    // A server of the version before does not name them.
    await endLink("read", async () => ({ modes: ["read"] }), send);
    expect(sent).toEqual(["two", undefined]);
    await expect(endLink("read", lost, send)).rejects.toThrow("Failed to fetch");
    expect(sent).toHaveLength(2);
  });

  it("spec: a link that was turned off without an answer is off when the list says so, and is not shown later when nobody can tell", async () => {
    let ids = ["one"];
    const list = async () => ({ modes: ids.map(() => "read"), ids });
    await endLink("read", list, async () => { ids = []; return lost(); }, 0);
    // Another one has taken its place: the sheet can still be read with a link.
    ids = ["one"];
    await expect(endLink("read", list, async () => { ids = ["two"]; return lost(); }, 0)).rejects.toBeInstanceOf(LinkInDoubt);
    // It is still there: the request may arrive after the look at the list.
    ids = ["one"];
    await expect(endLink("read", list, lost, 0)).rejects.toBeInstanceOf(LinkInDoubt);
    await expect(endLink("read", async () => ({ modes: ["read"] }), lost, 0)).rejects.toBeInstanceOf(LinkInDoubt);
    // The server refuses: that is an answer.
    const refused = new ApiRequestError(412, "PRECONDITION_FAILED", "links changed");
    let looks = 0;
    await expect(endLink("read", async () => { looks += 1; return list(); }, async () => { throw refused; }, 0)).rejects.toBeInstanceOf(LinkInDoubt);
    expect(looks).toBe(1);
    const invalid = new ApiRequestError(422, "UNPROCESSABLE", "invalid share");
    await expect(endLink("read", list, async () => { throw invalid; }, 0)).rejects.toBe(invalid);

    const links = new ShareLinks();
    const made = await links.publish(SHEET, "read", async () => ({ id: "read" }));
    const end = (then: () => Promise<{ modes: string[]; ids?: string[] }>) => {
      let asked = 0;
      return links.end(SHEET, ["read"], () => endLink("read", () => (asked += 1) === 1 ? list() : then(), lost, 0)).catch((error: unknown) => error);
    };
    // Nothing was sent, or it was refused: the link is what it was.
    await expect(links.end(SHEET, ["read"], () => endLink("read", lost, lost, 0))).rejects.toBeInstanceOf(TypeError);
    await expect(links.end(SHEET, ["read"], () => endLink("read", list, async () => { throw invalid; }, 0))).rejects.toBe(invalid);
    expect(links.works(SHEET, "read", made!)).toBe(true);
    expect(await end(lost)).toBeInstanceOf(LinkInDoubt);
    expect(links.works(SHEET, "read", made!)).toBe(false);
    const still = await links.publish(SHEET, "read", async () => ({ id: "still" }));
    expect(await end(list)).toBeInstanceOf(LinkInDoubt);
    expect(links.works(SHEET, "read", still!)).toBe(false);
    // Another one has taken its place: not everything is off, but this one is dead.
    const next = await links.publish(SHEET, "read", async () => ({ id: "next" }));
    expect(await end(async () => ({ modes: ["read"], ids: ["two"] }))).toBeInstanceOf(LinkInDoubt);
    expect(links.works(SHEET, "read", next!)).toBe(false);
    const last = await links.publish(SHEET, "read", async () => ({ id: "last" }));
    await expect(links.end(SHEET, ["read"], () => endLink("read", list, async () => { throw refused; }, 0))).rejects.toBeInstanceOf(LinkInDoubt);
    expect(links.works(SHEET, "read", last!)).toBe(false);
  });

  it("spec: a link is not shown later when a newer one of its kind may have taken its place", async () => {
    const links = new ShareLinks();
    const read = await links.publish(SHEET, "read", async () => ({ id: "read" }));
    const edit = await links.publish(SHEET, "edit", async () => ({ id: "edit" }));
    const refused = new ApiRequestError(412, "PRECONDITION_FAILED", "sheet changed");
    await expect(links.publish(SHEET, "read", () => sendLink(LINK, async () => { throw refused; }, there("read"), 0))).rejects.toBe(refused);
    expect(links.works(SHEET, "read", read!)).toBe(true);
    // Not there yet, or nobody can tell: it may still arrive.
    await expect(links.publish(SHEET, "read", () => sendLink(LINK, lost, there("read"), 0))).rejects.toBeInstanceOf(LinkInDoubt);
    expect(links.works(SHEET, "read", read!)).toBe(false);
    expect(links.works(SHEET, "edit", edit!)).toBe(true);
    const found = await links.publish(SHEET, "read", () => sendLink(LINK, null, there("new"), 0));
    expect(links.works(SHEET, "read", found!)).toBe(true);
  });

  it("spec: a link that is not in the list any more is not shown later, whoever ended it", async () => {
    const links = new ShareLinks();
    const refused = new ApiRequestError(412, "PRECONDITION_FAILED", "links changed");
    const refuse = async (): Promise<never> => { throw refused; };
    const look = (modes: string[], ids?: string[]) => async () => links.seen(SHEET, { modes, ids });
    const make = async (id: string) => (await links.publish(SHEET, "read", async () => ({ id })))!;
    const edit = await links.publish(SHEET, "edit", async () => ({ id: "edit" }));
    const other = await links.publish("sheet-b", "read", async () => ({ id: "other" }));

    // The sheet has changed, the links have not.
    const read = await make("read");
    await expect(links.publish(SHEET, "read", () => sendLink(LINK, refuse, look(["edit", "read"], ["edit", "read"]), 0))).rejects.toBe(refused);
    expect(links.works(SHEET, "read", read)).toBe(true);
    // Another tab has replaced it.
    await expect(links.publish(SHEET, "read", () => sendLink(LINK, refuse, look(["edit", "read"], ["edit", "elsewhere"]), 0))).rejects.toBe(refused);
    expect(links.works(SHEET, "read", read)).toBe(false);
    expect(links.works(SHEET, "edit", edit!)).toBe(true);
    expect(links.works("sheet-b", "read", other!)).toBe(true);

    // Another tab has put the sheet back, and then this one is refused.
    const next = await make("next");
    const back = (list: () => Promise<unknown>) => links.end(SHEET, ["read", "edit"], () => endsAll(refuse, list, "failed"));
    await expect(back(lost)).rejects.toBe(refused);
    await expect(back(look(["edit", "read"], ["edit", "next"]))).rejects.toBe(refused);
    expect(links.works(SHEET, "read", next)).toBe(true);
    await expect(back(look([], []))).rejects.toBe(refused);
    expect(links.works(SHEET, "read", next)).toBe(false);
    expect(links.works(SHEET, "edit", edit!)).toBe(false);

    // A server of the version before says the kinds only.
    const last = await make("last");
    links.seen(SHEET, { modes: ["read"] });
    expect(links.works(SHEET, "read", last)).toBe(true);
    links.seen(SHEET, { modes: ["edit"] });
    expect(links.works(SHEET, "read", last)).toBe(false);
  });

  it("spec: no link is shown later when the sheet may have been put back", async () => {
    const links = new ShareLinks();
    const made = await links.publish(SHEET, "edit", async () => ({ id: "edit" }));
    const refused = new ApiRequestError(412, "PRECONDITION_FAILED", "sheet changed");
    const back = (send: () => Promise<unknown>) => links.end(SHEET, ["read", "edit"], () => endsAll(send, there("edit"), "failed")).catch((error: unknown) => error);
    expect(await back(async () => { throw refused; })).toBe(refused);
    expect(links.works(SHEET, "edit", made!)).toBe(true);
    expect(await back(lost)).toMatchObject({ name: "LinkInDoubt", message: "failed", link: null });
    expect(links.works(SHEET, "edit", made!)).toBe(false);
    expect(await endsAll(async () => "done", lost, "failed")).toBe("done");
  });
});

describe("spec: a link whose turn-off or deletion is still under way", () => {
  const pause = <T>() => {
    let go!: (value: T) => void;
    let fail!: (error: unknown) => void;
    const answer = new Promise<T>((resolve, reject) => { go = resolve; fail = reject; });
    return { answer, go, fail };
  };

  it("is undecided from the moment that is asked for, queued or sent, and only for its own kind and sheet", async () => {
    const links = new ShareLinks();
    const [publish, end] = [pause<{ id: string }>(), pause<void>()];
    const link = links.publish(SHEET, "read", () => publish.answer);
    const ended = links.end(SHEET, ["read"], () => end.answer);
    publish.go({ id: "read" });
    const made = (await link)!;
    expect(links.works(SHEET, "read", made)).toBe(true);
    expect(links.isUndecided(SHEET, "read")).toBe(true);
    expect(links.isUndecided(SHEET, "edit")).toBe(false);
    expect(links.isUndecided("sheet-b", "read")).toBe(false);
    end.go();
    await ended;
    expect(links.isUndecided(SHEET, "read")).toBe(false);
    expect(links.works(SHEET, "read", made)).toBe(false);
  });

  it("works on when that was refused, or did not end it", async () => {
    const links = new ShareLinks();
    const made = (await links.publish(SHEET, "read", async () => ({ id: "read" })))!;
    const refusal = pause<void>();
    const refused = links.end(SHEET, ["read", "edit"], () => refusal.answer).catch((error: unknown) => error);
    expect(links.isUndecided(SHEET, "read")).toBe(true);
    refusal.fail(new ApiRequestError(400, "BAD_REQUEST", "refused"));
    expect(await refused).toBeInstanceOf(ApiRequestError);
    expect(links.isUndecided(SHEET, "read")).toBe(false);
    // The sheet was written on: it stays, and its links with it.
    expect(await links.end(SHEET, ["read", "edit"], async () => "changed", (outcome) => outcome !== "changed")).toBe("changed");
    expect(links.works(SHEET, "read", made)).toBe(true);
    // Or the look at the list, still in its turn, finds that another page has ended it.
    await links.end(SHEET, ["read", "edit"], async () => { links.seen(SHEET, { modes: [], ids: [] }); return "changed"; }, (outcome) => outcome !== "changed");
    expect(links.works(SHEET, "read", made)).toBe(false);
  });

  it("goes with a sheet that is found to be gone, and no other does", async () => {
    const links = new ShareLinks();
    const made = (await links.publish(SHEET, "read", async () => ({ id: "a" })))!;
    const other = (await links.publish("sheet-b", "read", async () => ({ id: "b" })))!;
    links.forget(SHEET);
    expect(links.works(SHEET, "read", made)).toBe(false);
    expect(links.works("sheet-b", "read", other)).toBe(true);
  });
});
