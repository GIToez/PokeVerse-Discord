import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PatchNotes } from "../../src/services/patchNotes/patchNotes.js";
import { silentLogger } from "../../src/utils/logger.js";
import { Metrics } from "../../src/utils/metrics.js";
import type { ChannelPurpose } from "../../src/utils/stateStore.js";
import { FakeChannels, makeStore, tempDir } from "../helpers/fakes.js";

const DRAFT = {
  id: "20261204-211500-e3bab81",
  title: "December 4, 2026",
  posts: ["📋 **PokeVerse Patch Notes**\n- Evolving no longer takes moves away.", "- The Buy Verse Orbs page shows PayPal's buttons."],
};

function setup(options: { review?: boolean; patchNotes?: boolean; newsRole?: string } = {}) {
  const dir = tempDir("pv-notes-");
  mkdirSync(join(dir, "inbox"), { recursive: true });
  const purposes: ChannelPurpose[] = ["announcements"];
  if (options.review !== false) purposes.push("patchNotesReview");
  if (options.patchNotes !== false) purposes.push("patchNotes");
  const channels = new FakeChannels(purposes);
  const store = makeStore();
  const pingRoles = options.newsRole
    ? { mention: async () => ({ content: `<@&${options.newsRole}>`, mentionRoleIds: [options.newsRole!] }) }
    : undefined;
  const notes = new PatchNotes({ enabled: true, dir, channels, store, logger: silentLogger, metrics: new Metrics(), pingRoles, now: () => 1_800_000_000_000 });
  const drop = (name: string, body: unknown) => writeFileSync(join(dir, "inbox", name), typeof body === "string" ? body : JSON.stringify(body));
  return { dir, channels, store, notes, drop };
}

describe("patch notes", () => {
  it("sends a new draft to the review channel with Post and Discard, and nothing to players", async () => {
    const { notes, channels, store, drop, dir } = setup();
    drop(`${DRAFT.id}.json`, DRAFT);
    await notes.scan();

    const review = channels.channel("patchNotesReview");
    expect(review.contents().slice(0, 2)).toEqual(DRAFT.posts);
    const control = review.sent[2]!.message;
    expect(control.content).toContain("December 4, 2026");
    expect(control.buttons?.map((button) => button.customId)).toEqual([`patchnotes:post:${DRAFT.id}`, `patchnotes:discard:${DRAFT.id}`]);
    expect(channels.channel("patchNotes").sent).toHaveLength(0);
    expect(store.get().patchNotes[DRAFT.id]?.status).toBe("review");
    expect(readdirSync(join(dir, "inbox"))).toEqual([]);
    expect(existsSync(join(dir, "done", `${DRAFT.id}.json`))).toBe(true);

    // A second scan, or the same draft again, does not post it twice.
    drop(`${DRAFT.id}.json`, DRAFT);
    await notes.scan();
    expect(review.sent).toHaveLength(3);
  });

  it("posts in #patch-notes only when an admin presses Post, once", async () => {
    const { notes, channels, store, drop } = setup();
    drop("a.json", DRAFT);
    await notes.scan();

    const denied = await notes.handleClick({ customId: `patchnotes:post:${DRAFT.id}`, userName: "Player", isAdmin: false });
    expect(denied.update).toBeUndefined();
    expect(denied.notice).toMatch(/only bot admins/i);
    expect(channels.channel("patchNotes").sent).toHaveLength(0);

    const posted = await notes.handleClick({ customId: `patchnotes:post:${DRAFT.id}`, userName: "Neonyo", isAdmin: true });
    expect(channels.channel("patchNotes").contents()).toEqual(DRAFT.posts);
    expect(posted.update?.content).toContain("posted");
    expect(posted.update?.content).toContain("Neonyo");
    expect(posted.update?.buttons).toEqual([]);
    expect(store.get().patchNotes[DRAFT.id]).toMatchObject({ status: "posted", decidedBy: "Neonyo" });

    const again = await notes.handleClick({ customId: `patchnotes:post:${DRAFT.id}`, userName: "Neonyo", isAdmin: true });
    expect(again.notice).toMatch(/already posted/);
    expect(channels.channel("patchNotes").sent).toHaveLength(2);
  });

  it("pings News Pings with the first posted message, and only in #patch-notes", async () => {
    const { notes, channels, drop } = setup({ newsRole: "555" });
    drop("a.json", DRAFT);
    await notes.scan();
    expect(channels.channel("patchNotesReview").sent.every((item) => !item.message.mentionRoleIds?.length)).toBe(true);

    await notes.handleClick({ customId: `patchnotes:post:${DRAFT.id}`, userName: "Neonyo", isAdmin: true });
    const sent = channels.channel("patchNotes").sent;
    expect(sent).toHaveLength(2);
    expect(sent[0]!.message.content).toBe(`<@&555>\n${DRAFT.posts[0]}`);
    expect(sent[0]!.message.mentionRoleIds).toEqual(["555"]);
    expect(sent[1]!.message.mentionRoleIds).toBeUndefined();
  });

  it("posts the ping on its own when the first message is full", async () => {
    const { notes, channels, drop } = setup({ newsRole: "555" });
    const full = { ...DRAFT, posts: ["x".repeat(2000), DRAFT.posts[1]] };
    drop("a.json", full);
    await notes.scan();
    await notes.handleClick({ customId: `patchnotes:post:${DRAFT.id}`, userName: "Neonyo", isAdmin: true });
    expect(channels.channel("patchNotes").contents()).toEqual(["<@&555>", ...full.posts]);
  });

  it("posts once when Post is pressed twice at the same time", async () => {
    const { notes, channels, drop } = setup();
    drop("a.json", DRAFT);
    await notes.scan();
    const click = { customId: `patchnotes:post:${DRAFT.id}`, userName: "Neonyo", isAdmin: true };
    await Promise.all([notes.handleClick(click), notes.handleClick(click)]);
    expect(channels.channel("patchNotes").sent).toHaveLength(2);
  });

  it("Discard posts nothing", async () => {
    const { notes, channels, store, drop } = setup();
    drop("a.json", DRAFT);
    await notes.scan();
    const answer = await notes.handleClick({ customId: `patchnotes:discard:${DRAFT.id}`, userName: "Neonyo", isAdmin: true });
    expect(answer.update?.content).toContain("discarded");
    expect(store.get().patchNotes[DRAFT.id]?.status).toBe("discarded");
    const later = await notes.handleClick({ customId: `patchnotes:post:${DRAFT.id}`, userName: "Neonyo", isAdmin: true });
    expect(later.notice).toMatch(/discarded/);
    expect(channels.channel("patchNotes").sent).toHaveLength(0);
  });

  it("falls back to #game-announcements when #patch-notes is missing", async () => {
    const { notes, channels, drop } = setup({ patchNotes: false });
    drop("a.json", DRAFT);
    await notes.scan();
    await notes.handleClick({ customId: `patchnotes:post:${DRAFT.id}`, userName: "Neonyo", isAdmin: true });
    expect(channels.channel("announcements").contents()).toEqual(DRAFT.posts);
  });

  it("keeps a draft in the inbox until the review channel exists", async () => {
    const { notes, drop, dir, store } = setup({ review: false });
    drop("a.json", DRAFT);
    await notes.scan();
    expect(readdirSync(join(dir, "inbox"))).toEqual(["a.json"]);
    expect(store.get().patchNotes).toEqual({});
  });

  it("sets aside drafts that are not valid", async () => {
    const { notes, channels, drop, dir } = setup();
    drop("broken.json", "{not json");
    drop("long.json", { ...DRAFT, id: "x", posts: ["a".repeat(2001)] });
    await notes.scan();
    expect(channels.channel("patchNotesReview").sent).toHaveLength(0);
    expect(readdirSync(join(dir, "done")).sort()).toEqual(["broken.json.invalid", "long.json.invalid"]);
  });
});
