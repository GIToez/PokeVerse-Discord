import { describe, expect, it } from "vitest";
import type { LeaderboardApi } from "../../src/integrations/pokeverse/gameApi.js";
import type { LeaderboardBoard, LeaderboardPayout, LeaderboardResult } from "../../src/integrations/pokeverse/protocol.js";
import { Leaderboards, renderBoard, renderPayout, youText } from "../../src/services/leaderboards/leaderboards.js";
import { silentLogger } from "../../src/utils/logger.js";
import { Metrics } from "../../src/utils/metrics.js";
import { FakeChannels, FakeGuild, makeStore } from "../helpers/fakes.js";

const T0 = Date.UTC(2026, 11, 21, 12, 0, 0);
const WEEK = 1797465600;
const ROLE = "300000000000000009";
const ASH = "400000000000000001";
const MISTY = "400000000000000002";

function board(key: LeaderboardBoard, entries: Array<[string, number, string?]>): LeaderboardResult {
  const weekly = key.startsWith("week_");
  return {
    board: key,
    title: key,
    unit: key === "trainers" ? "Level" : "Catches",
    entries: entries.map(([name, value, user], i) => ({ rank: i + 1, name, value, discordUserId: user, extra: key === "trainers" ? "Ace Trainer" : undefined })),
    total: entries.length,
    ...(weekly ? { weekStart: WEEK, weekEnd: WEEK + 604800, prizes: ["1 Verse Orb, 2 rare candy, 10 ultra ball", "1 rare candy, 5 ultra ball", "3 ultra ball"] } : {}),
  };
}

class FakeApi implements LeaderboardApi {
  connected = true;
  boards = new Map<string, LeaderboardResult>();
  payoutResult: LeaderboardPayout = { weekStart: WEEK - 604800, weekEnd: WEEK, boards: [] };
  payouts = 0;

  async get(key: LeaderboardBoard, discordUserId?: string): Promise<LeaderboardResult> {
    const result = this.boards.get(key) ?? board(key, []);
    return discordUserId ? { ...result, you: { rank: 37, name: "Brock", value: 412, gap: 18 } } : result;
  }

  async payout(): Promise<LeaderboardPayout> {
    this.payouts += 1;
    return this.payoutResult;
  }
}

function setup() {
  let now = T0;
  const api = new FakeApi();
  const channels = new FakeChannels(["leaderboards"]);
  const guild = new FakeGuild();
  const store = makeStore();
  store.update((state) => {
    state.roles.champion = ROLE;
  });
  const leaderboards = new Leaderboards({ api, guild: () => guild, channels, store, logger: silentLogger, metrics: new Metrics(),
    refreshMinutes: 30, now: () => now });
  return { api, channel: channels.channel("leaderboards"), guild, store, leaderboards, advance: (ms: number) => { now += ms; } };
}

describe("leaderboard rendering", () => {
  it("shows the top with medals, the extra and the movement since yesterday", () => {
    const embed = renderBoard(board("trainers", [["Ash", 112, ASH], ["Misty", 108], ["Brock", 105]]),
      { previous: { Misty: 1, Ash: 3 }, now: T0 });
    expect(embed.title).toBe("🏆 Top Trainers");
    expect(embed.description).toBe([
      `🥇 **Ash** (<@${ASH}>) — Lv 112 · Ace Trainer ▲2`,
      "🥈 **Misty** — Lv 108 · Ace Trainer ▼1",
      "🥉 **Brock** — Lv 105 · Ace Trainer 🆕",
    ].join("\n"));
  });

  it("shows a weekly board's end, prizes and last week's champion", () => {
    const embed = renderBoard(board("week_catches", []), { lastWinner: "Misty", now: T0 });
    expect(embed.description).toContain(`Ends <t:${WEEK + 604800}:R>`);
    expect(embed.description).toContain("🥇 1 Verse Orb, 2 Rare Candy, 10 Ultra Ball");
    expect(embed.description).toContain("Nobody yet this week. Be the first!");
    expect(embed.footer?.text).toContain("Last week's champion: Misty");
  });

  it("tells the asker their place", () => {
    expect(youText({ ...board("week_catches", []), you: { rank: 37, name: "Brock", value: 412, gap: 18 } }))
      .toBe("You're **#37** with 412 catches (Brock), 18 behind #36.");
    expect(youText({ ...board("week_catches", []), you: { rank: 0, name: "" } })).toBe("You're not on this board yet.");
    expect(youText(board("week_catches", []))).toContain("/link");
  });

  it("posts nothing for a week without winners", () => {
    expect(renderPayout({ weekStart: WEEK, weekEnd: WEEK + 604800, boards: [{ board: "week_catches", title: "x", unit: "Catches", winners: [] }] })).toBeUndefined();
  });
});

describe("leaderboards", () => {
  it("posts a message per board, then edits them in place", async () => {
    const { api, channel, leaderboards, store } = setup();
    api.boards.set("trainers", board("trainers", [["Ash", 112]]));
    await leaderboards.tick();
    expect(channel.sent).toHaveLength(8);
    expect(Object.keys(store.get().leaderboards.posts)).toHaveLength(8);
    await leaderboards.tick();
    expect(channel.sent).toHaveLength(8);
    expect(channel.edits).toHaveLength(8);
  });

  it("keeps yesterday's ranks for the arrows", async () => {
    const { api, channel, leaderboards, advance } = setup();
    api.boards.set("trainers", board("trainers", [["Ash", 112], ["Misty", 108]]));
    await leaderboards.tick();
    advance(24 * 3600_000);
    api.boards.set("trainers", board("trainers", [["Misty", 113], ["Ash", 112]]));
    await leaderboards.tick();
    const trainers = channel.edits.find((edit) => edit.message.embeds![0]!.title === "🏆 Top Trainers")!;
    expect(trainers.message.embeds![0]!.description).toContain("**Misty** — Lv 113 · Ace Trainer ▲1");
  });

  it("posts the week's winners once and moves the Weekly Champion role", async () => {
    const { api, channel, guild, leaderboards, store } = setup();
    const ash = guild.addMember(ASH);
    const misty = guild.addMember(MISTY);
    misty.roleIds.push(ROLE);
    store.update((state) => {
      state.leaderboards.champions = [MISTY];
    });
    api.payoutResult = {
      weekStart: WEEK - 604800, weekEnd: WEEK,
      boards: [{ board: "week_catches", title: "Catches this week", unit: "Catches", winners: [
        { place: 1, name: "Ash", value: 90, discordUserId: ASH, prizes: [
          { text: "1 Verse Orb", status: "paid" }, { text: "2x rare candy", status: "delivered", character: "Ash" }] },
        { place: 2, name: "Misty", value: 70, discordUserId: MISTY, prizes: [{ text: "1x rare candy", status: "delivered", character: "Misty" }] },
      ] }],
    };
    await leaderboards.tick();
    const post = channel.sent[0]!.message;
    expect(post.mentionUserIds).toEqual([ASH, MISTY]);
    expect(post.content).toContain(`🥇 <@${ASH}> **Ash** — 90 catches: 1 Verse Orb, 2x Rare Candy`);
    expect(post.content).toContain("PC inbox");
    expect(ash.roleIds).toContain(ROLE);
    expect(misty.roleIds).not.toContain(ROLE);
    expect(store.get().leaderboards.lastWinners).toEqual({ week_catches: "Ash" });
    await leaderboards.tick();
    expect(channel.sent.filter((sent) => sent.message.content?.includes("Weekly leaderboard winners"))).toHaveLength(1);
  });

  it("answers /leaderboard with the asker's place", async () => {
    const { leaderboards } = setup();
    const message = await leaderboards.lookup("week_catches", ASH);
    expect(message.embeds![0]!.description).toContain("You're **#37** with 412 catches");
  });

  it("waits while the game is offline", async () => {
    const { api, channel, leaderboards } = setup();
    api.connected = false;
    await leaderboards.tick();
    expect(channel.sent).toHaveLength(0);
    expect(api.payouts).toBe(0);
  });
});
