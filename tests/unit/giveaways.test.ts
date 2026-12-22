import { describe, expect, it } from "vitest";
import { parsePrizeSpec } from "../../src/config/schema.js";
import { BridgeRequestError, BridgeUnavailableError } from "../../src/integrations/pokeverse/bridgeClient.js";
import type { GiveawayApi, GiveawayEntryRules, GiveawayNotice, GiveawayNoticeEvent, GiveawayPrizeSpec } from "../../src/integrations/pokeverse/gameApi.js";
import type {
  GiveawayAnnounceResult,
  GiveawayAwardResult,
  GiveawayCheckResult,
  GiveawayClaimResult,
  GiveawayPendingResult,
  GiveawayPrizeResult,
  GiveawayRules,
} from "../../src/integrations/pokeverse/protocol.js";
import { GiveawayCommands } from "../../src/commands/giveawayCommands.js";
import { Giveaways, parseDuration, type GiveawaysConfig } from "../../src/services/giveaways/giveaways.js";
import { silentLogger } from "../../src/utils/logger.js";
import { Metrics } from "../../src/utils/metrics.js";
import type { GiveawayRecord } from "../../src/utils/stateStore.js";
import { envelope, FakeChannels, FakeGuild, makeStore } from "../helpers/fakes.js";

const T0 = 1_800_000_000_000;
const HOUR_MS = 3_600_000;
const VERIFIED_ROLE = "300000000000000001";
const users = ["400000000000000001", "400000000000000002", "400000000000000003", "400000000000000004"] as const;

interface Player {
  linkedAt: number;
  level: number;
  days: number;
  staff?: boolean;
  account: string;
  ip: string;
}

/** The game side: links, entry checks and a ledger that pays each winner once. */
class FakeGiveawayApi implements GiveawayApi {
  connected = true;
  readonly players = new Map<string, Player>();
  readonly ledger = new Map<string, GiveawayAwardResult & { user: string; account: string }>();
  readonly calls: string[] = [];
  readonly pendingPrizes = new Map<string, string[]>();

  private guard(name: string): void {
    this.calls.push(name);
    if (!this.connected) {
      throw new BridgeUnavailableError();
    }
  }

  async rules(): Promise<GiveawayRules> {
    this.guard("rules");
    return { minLevel: 20, minDays: 3, maxOrbs: 500, maxItems: 100, currency: "Verse Orbs" };
  }

  async prize(prize: GiveawayPrizeSpec): Promise<GiveawayPrizeResult> {
    this.guard("prize");
    if (prize.kind === "orbs") {
      if (prize.amount > 500) {
        throw new BridgeRequestError("invalid_prize", "Verse Orbs must be a whole number from 1 to 500");
      }
      return { kind: "orbs", amount: prize.amount, itemId: 0, name: "Verse Orb", text: `${prize.amount} Verse Orbs` };
    }
    if (prize.item !== "rare candy") {
      throw new BridgeRequestError("invalid_prize", "there is no item by that name or id that players can carry");
    }
    return { kind: "item", amount: prize.amount, itemId: 14463, name: "rare candy", text: `${prize.amount}x rare candy` };
  }

  async check(discordUserId: string, rules: GiveawayEntryRules): Promise<GiveawayCheckResult> {
    this.guard(`check ${discordUserId}`);
    const player = this.players.get(discordUserId);
    if (!player) {
      return { eligible: false, reason: "not_linked" };
    }
    const keys = { accountKey: player.account, ipKey: player.ip, level: player.level, days: player.days, linkedAt: player.linkedAt };
    if (rules.linkedBefore !== undefined && player.linkedAt > rules.linkedBefore) {
      return { eligible: false, reason: "linked_late", ...keys };
    }
    if (player.staff) {
      return { eligible: false, reason: "staff", ...keys };
    }
    if (player.level < (rules.minLevel ?? 20)) {
      return { eligible: false, reason: "level", ...keys };
    }
    if (player.days < (rules.minDays ?? 3)) {
      return { eligible: false, reason: "days", ...keys };
    }
    return { eligible: true, ...keys };
  }

  async award(giveawayId: string, discordUserId: string, prize: GiveawayPrizeSpec, _title: string, deliver: "main" | "hold"): Promise<GiveawayAwardResult> {
    this.guard(`award ${discordUserId}`);
    const player = this.players.get(discordUserId);
    if (!player) {
      throw new BridgeRequestError("not_linked", "not linked");
    }
    const stored = this.ledger.get(`${giveawayId}:${discordUserId}`);
    if (stored) {
      return { ...stored, awarded: false };
    }
    if ([...this.ledger.entries()].some(([key, row]) => key.startsWith(`${giveawayId}:`) && row.account === player.account)) {
      throw new BridgeRequestError("already_won", "already won");
    }
    const text = prize.kind === "orbs" ? `${prize.amount} Verse Orbs` : `${prize.amount}x ${prize.item}`;
    const result: GiveawayAwardResult = prize.kind === "orbs"
      ? { awarded: true, status: "paid", text }
      : deliver === "main"
        ? { awarded: true, status: "delivered", character: `Main of ${discordUserId.slice(-1)}`, text }
        : { awarded: true, status: "pending", text };
    this.ledger.set(`${giveawayId}:${discordUserId}`, { ...result, user: discordUserId, account: player.account });
    return result;
  }

  async pending(discordUserId: string): Promise<GiveawayPendingResult> {
    this.guard("pending");
    if (!this.players.has(discordUserId)) {
      throw new BridgeRequestError("not_linked", "not linked");
    }
    return { prizes: (this.pendingPrizes.get(discordUserId) ?? []).map((text, id) => ({ id, giveawayId: "g1", title: "Test", text })) };
  }

  async claim(discordUserId: string, character: string): Promise<GiveawayClaimResult> {
    this.guard("claim");
    if (character !== "Ash") {
      throw new BridgeRequestError("not_found", "no character");
    }
    const delivered = this.pendingPrizes.get(discordUserId) ?? [];
    this.pendingPrizes.delete(discordUserId);
    return { character: "Ash", delivered, waiting: 0 };
  }

  readonly notices: { event: GiveawayNoticeEvent | "sync"; ids: string[]; notice?: GiveawayNotice }[] = [];
  noticesSupported = true;

  async announce(event: GiveawayNoticeEvent, giveaway: GiveawayNotice): Promise<GiveawayAnnounceResult> {
    this.guard(`announce ${event}`);
    if (!this.noticesSupported) {
      throw new BridgeRequestError("unknown_method", "unknown method");
    }
    this.notices.push({ event, ids: [giveaway.id], notice: giveaway });
    return { told: 3 };
  }

  async syncNotices(open: GiveawayNotice[]): Promise<GiveawayAnnounceResult> {
    this.guard("sync");
    this.notices.push({ event: "sync", ids: open.map((giveaway) => giveaway.id) });
    return { told: 0 };
  }

  winners(giveawayId: string): string[] {
    return [...this.ledger.entries()].filter(([key]) => key.startsWith(`${giveawayId}:`)).map(([, row]) => row.user);
  }
}

function setup(config: Partial<GiveawaysConfig> = {}) {
  let now = T0;
  const guild = new FakeGuild();
  const store = makeStore();
  store.update((state) => {
    state.roles.verified = VERIFIED_ROLE;
  });
  const channels = new FakeChannels(["giveaways"]);
  const api = new FakeGiveawayApi();
  const ended: GiveawayRecord[] = [];
  let roll = 0;
  const giveaways = new Giveaways({
    config: { boosterEntries: 1, itemDelivery: "main", ping: true, holiday: undefined, milestone: undefined, ...config },
    api, guild: () => guild, channels, store, logger: silentLogger, metrics: new Metrics(),
    onEnded: (giveaway) => ended.push(structuredClone(giveaway)),
    now: () => now,
    random: () => roll,
    postRefreshMs: 0,
  });
  const link = (user: string, overrides: Partial<Player> = {}) => {
    api.players.set(user, { linkedAt: Math.floor(T0 / 1000) - 86_400, level: 30, days: 5, account: `acct-${user}`, ip: `ip-${user}`, ...overrides });
  };
  const channel = channels.channel("giveaways");
  const start = async (overrides: Partial<Parameters<Giveaways["create"]>[0]> = {}) => {
    const result = await giveaways.create({
      kind: "timed", source: "staff", title: "Weekend giveaway", prize: { kind: "orbs", amount: 25 }, winners: 1,
      durationMs: 24 * HOUR_MS, ping: true, createdBy: "admin", ...overrides,
    });
    if (!result.ok) {
      throw new Error(result.error);
    }
    return result.giveaway;
  };
  return {
    guild, store, channel, api, giveaways, ended, link, start,
    advance: (ms: number) => {
      now += ms;
    },
    setRoll: (value: number) => {
      roll = value;
    },
    record: (id: string) => store.get().giveaways[id]!,
  };
}

describe("giveaway prize and duration parsing", () => {
  it("reads Verse Orbs and items", () => {
    expect(parsePrizeSpec("25 orbs")).toEqual({ kind: "orbs", amount: 25 });
    expect(parsePrizeSpec("1 Verse Orb")).toEqual({ kind: "orbs", amount: 1 });
    expect(parsePrizeSpec("3 rare candy")).toEqual({ kind: "item", amount: 3, item: "rare candy" });
    expect(parsePrizeSpec("5x ultra ball")).toEqual({ kind: "item", amount: 5, item: "ultra ball" });
    expect(parsePrizeSpec("2 xylophone")).toEqual({ kind: "item", amount: 2, item: "xylophone" });
    expect(parsePrizeSpec("orbs")).toBeUndefined();
    expect(parsePrizeSpec("0 orbs")).toBeUndefined();
  });

  it("reads durations", () => {
    expect(parseDuration("30m")).toBe(30 * 60_000);
    expect(parseDuration("1d12h")).toBe(36 * HOUR_MS);
    expect(parseDuration("2w")).toBe(14 * 24 * HOUR_MS);
    expect(parseDuration("soon")).toBeUndefined();
    expect(parseDuration("12")).toBeUndefined();
  });
});

describe("giveaways", () => {
  it("posts a giveaway with an Enter button and pings the Verified Trainer role", async () => {
    const { start, channel, record } = setup();
    const giveaway = await start();
    const post = channel.sent[0]!.message;
    expect(post.mentionRoleIds).toEqual([VERIFIED_ROLE]);
    expect(post.content).toContain(`<@&${VERIFIED_ROLE}>`);
    expect(post.buttons).toEqual([{ customId: `giveaway:enter:${giveaway.id}`, label: "Enter", style: "primary" }]);
    const text = post.embeds![0]!.description!;
    expect(text).toContain("25 Verse Orbs");
    expect(text).toContain("level 20+");
    expect(text).toContain("3+ different days");
    expect(text).toContain("Server boosters get 2 entries");
    expect(record(giveaway.id)).toMatchObject({ minLevel: 20, minDays: 3, status: "open", messageId: channel.sent[0]!.id });
    expect(giveaway.id).toMatch(/^[A-Za-z0-9]{1,64}$/);
  });

  it("refuses prizes the game refuses, and starts nothing without the channel or the game", async () => {
    const { giveaways, api } = setup();
    const base = { kind: "timed" as const, source: "staff" as const, title: "T", winners: 1, durationMs: HOUR_MS, ping: false, createdBy: "a" };
    expect(await giveaways.create({ ...base, prize: { kind: "item", amount: 1, item: "excalibur" } }))
      .toEqual({ ok: false, error: "The game refused the prize: there is no item by that name or id that players can carry." });
    expect((await giveaways.create({ ...base, prize: { kind: "orbs", amount: 1 }, durationMs: 1000 })).ok).toBe(false);
    api.connected = false;
    expect((await giveaways.create({ ...base, prize: { kind: "orbs", amount: 1 } })).ok).toBe(false);
  });

  it("explains why a member can't enter", async () => {
    const { start, giveaways, link } = setup();
    const giveaway = await start();
    expect(await giveaways.enter(giveaway.id, users[0])).toContain("`!discord link`");
    link(users[0], { level: 12 });
    expect(await giveaways.enter(giveaway.id, users[0])).toBe("You need a character at level 20 or higher to enter (your highest is 12).");
    link(users[0], { days: 1 });
    expect(await giveaways.enter(giveaway.id, users[0])).toContain("played on 3 different days");
    link(users[0], { staff: true });
    expect(await giveaways.enter(giveaway.id, users[0])).toBe("Staff accounts can't enter giveaways.");
    link(users[0], { linkedAt: Math.floor(T0 / 1000) + 60 });
    expect(await giveaways.enter(giveaway.id, users[0])).toContain("linked after this giveaway started");
  });

  it("enters linked members once, gives boosters an extra entry and keeps one entry per game account", async () => {
    const { start, giveaways, link, guild, record, channel } = setup();
    const giveaway = await start();
    link(users[0]);
    link(users[1]);
    link(users[2], { account: `acct-${users[0]}` });
    guild.addMember(users[1]).premiumSince = T0 - HOUR_MS;
    expect(await giveaways.enter(giveaway.id, users[0])).toContain("You're in!");
    expect(await giveaways.enter(giveaway.id, users[0])).toContain("already in, with 1 entry");
    expect(await giveaways.enter(giveaway.id, users[1])).toContain("2 entries, thanks for boosting");
    expect(await giveaways.enter(giveaway.id, users[2])).toBe("Your game account already entered this giveaway with another Discord account.");
    expect(Object.fromEntries(Object.entries(record(giveaway.id).entries).map(([user, entry]) => [user, entry.weight])))
      .toEqual({ [users[0]]: 1, [users[1]]: 2 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await giveaways.idle();
    expect(channel.edits.at(-1)!.message.embeds![0]!.description).toContain("**Entries:** 2");
  });

  it("draws the winners at the end, skips a second winner from the same IP and announces them", async () => {
    const { start, giveaways, link, api, advance, channel, ended, record } = setup();
    const giveaway = await start({ winners: 2 });
    link(users[0]);
    link(users[1], { ip: `ip-${users[0]}` });
    link(users[2]);
    for (const user of users.slice(0, 3)) {
      await giveaways.enter(giveaway.id, user);
    }
    await giveaways.tick();
    expect(api.winners(giveaway.id)).toEqual([]);
    advance(24 * HOUR_MS);
    await giveaways.tick();
    // random 0 always takes the first entry left: users 0, then 1 (same IP: skipped), then 2
    expect(api.winners(giveaway.id)).toEqual([users[0], users[2]]);
    expect(record(giveaway.id).status).toBe("ended");
    const edit = channel.edits.at(-1)!.message;
    expect(edit.buttons).toEqual([]);
    expect(edit.embeds![0]!.description).toContain(`<@${users[0]}>, <@${users[2]}>`);
    const announcement = channel.sent.at(-1)!.message;
    expect(announcement.mentionUserIds).toEqual([users[0], users[2]]);
    expect(announcement.content).toContain("You won **25 Verse Orbs**");
    expect(announcement.content).toContain("already on your account");
    expect(ended).toHaveLength(1);
    expect(await giveaways.enter(giveaway.id, users[3])).toBe("This giveaway has ended.");
  });

  it("weights the draw by entries", async () => {
    const { start, giveaways, link, guild, advance, api, setRoll } = setup();
    const giveaway = await start();
    link(users[0]);
    link(users[1]);
    guild.addMember(users[1]).premiumSince = T0;
    await giveaways.enter(giveaway.id, users[0]);
    await giveaways.enter(giveaway.id, users[1]);
    // 3 tickets: [user 0][user 1][user 1]; 0.5 * 3 = 1.5 lands on user 1
    setRoll(0.5);
    advance(24 * HOUR_MS);
    await giveaways.tick();
    expect(api.winners(giveaway.id)).toEqual([users[1]]);
  });

  it("checks winners again at the draw and waits for the game when it is offline", async () => {
    const { start, giveaways, link, api, advance, record } = setup();
    const giveaway = await start();
    link(users[0]);
    link(users[1]);
    await giveaways.enter(giveaway.id, users[0]);
    await giveaways.enter(giveaway.id, users[1]);
    api.players.delete(users[0]);
    advance(24 * HOUR_MS);
    api.connected = false;
    await giveaways.tick();
    expect(record(giveaway.id).status).toBe("open");
    api.connected = true;
    await giveaways.tick();
    expect(api.winners(giveaway.id)).toEqual([users[1]]);
  });

  it("drops: the first eligible members win at once, one per household, then it closes", async () => {
    const { start, giveaways, link, api, channel, record, ended } = setup();
    const giveaway = await start({ kind: "drop", winners: 2, prize: { kind: "item", amount: 3, item: "rare candy" } });
    expect(channel.sent[0]!.message.buttons![0]!.label).toBe("Claim");
    link(users[0]);
    link(users[1], { ip: `ip-${users[0]}` });
    link(users[2]);
    link(users[3]);
    expect(await giveaways.enter(giveaway.id, users[0])).toBe("You won **3x rare candy**! It was sent to Main of 1's PC inbox.");
    expect(await giveaways.enter(giveaway.id, users[0])).toContain("You already won this one");
    expect(await giveaways.enter(giveaway.id, users[1])).toContain("same place already won");
    expect(await giveaways.enter(giveaway.id, users[2])).toContain("You won");
    expect(await giveaways.enter(giveaway.id, users[3])).toBe("This giveaway has ended.");
    expect(api.winners(giveaway.id)).toEqual([users[0], users[2]]);
    expect(record(giveaway.id).status).toBe("ended");
    expect(channel.sent.at(-1)!.message.content).toContain("main character's PC inbox");
    expect(ended).toHaveLength(1);
  });

  it("holds item prizes for /claim when asked to", async () => {
    const { start, giveaways, link, advance, channel } = setup({ itemDelivery: "hold" });
    const giveaway = await start({ prize: { kind: "item", amount: 2, item: "rare candy" } });
    link(users[0]);
    await giveaways.enter(giveaway.id, users[0]);
    advance(24 * HOUR_MS);
    await giveaways.tick();
    expect(channel.sent.at(-1)!.message.content).toContain("use `/claim` here");
  });

  it("rerolls an ended giveaway and cancels an open one", async () => {
    const { start, giveaways, link, api, advance, channel } = setup();
    const giveaway = await start();
    link(users[0]);
    link(users[1]);
    await giveaways.enter(giveaway.id, users[0]);
    await giveaways.enter(giveaway.id, users[1]);
    expect(await giveaways.reroll(giveaway.id, 1)).toEqual({ ok: false, error: "Only an ended giveaway with a draw can be rerolled." });
    advance(24 * HOUR_MS);
    await giveaways.end(giveaway.id);
    const result = await giveaways.reroll(giveaway.id, 1);
    expect(result.ok && result.winners.map((winner) => winner.userId)).toEqual([users[1]]);
    expect(channel.sent.at(-1)!.message.content).toContain(`New winner for **Weekend giveaway**: <@${users[1]}>`);
    expect(api.winners(giveaway.id)).toEqual([users[0], users[1]]);

    const other = await start({ title: "Other" });
    const cancelled = await giveaways.cancel(other.id, "admin");
    expect(cancelled?.status).toBe("cancelled");
    expect(channel.edits.at(-1)!.message.embeds![0]!.description).toContain("**Cancelled:**");
    expect(await giveaways.enter(other.id, users[0])).toBe("This giveaway has ended.");
  });

  it("starts one giveaway when a holiday starts", async () => {
    const { giveaways, channel, store } = setup({ holiday: { prize: { kind: "orbs", amount: 25 }, winners: 3, hours: 48 } });
    const event = envelope({
      kind: "announcement", category: "event", title: "Christmas", text: "Christmas has started!",
      calendar: { key: "christmas:2026", id: "christmas", state: "started", type: "holiday" },
    }).event;
    giveaways.onAnnouncement(event);
    giveaways.onAnnouncement(event);
    giveaways.onAnnouncement({ ...event, calendar: { ...event.calendar!, key: "weekend:1", type: "server" } });
    await giveaways.idle();
    const list = Object.values(store.get().giveaways);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ title: "Christmas giveaway", source: "holiday", winners: 3, endsAt: T0 + 48 * HOUR_MS });
    expect(channel.sent).toHaveLength(1);
  });

  it("celebrates member milestones, not the count it starts at", async () => {
    const { giveaways, guild, store } = setup({ milestone: { every: 100, prize: { kind: "orbs", amount: 50 }, winners: 5, hours: 48 } });
    guild.memberTotal = 250;
    await giveaways.checkMilestone();
    expect(Object.keys(store.get().giveaways)).toHaveLength(0);
    guild.memberTotal = 299;
    await giveaways.checkMilestone();
    expect(Object.keys(store.get().giveaways)).toHaveLength(0);
    guild.memberTotal = 301;
    await giveaways.checkMilestone();
    expect(Object.values(store.get().giveaways).map((giveaway) => giveaway.title)).toEqual(["300 members celebration"]);
    await giveaways.checkMilestone();
    expect(Object.keys(store.get().giveaways)).toHaveLength(1);
  });

  it("/claim lists waiting prizes and sends them to a character", async () => {
    const { giveaways, link, api } = setup();
    expect(await giveaways.claim(users[0], undefined)).toContain("`!discord link`");
    link(users[0]);
    expect(await giveaways.claim(users[0], undefined)).toContain("no giveaway prizes waiting");
    api.pendingPrizes.set(users[0], ["2x rare candy"]);
    expect(await giveaways.claim(users[0], undefined)).toContain("- 2x rare candy (Test)");
    expect(await giveaways.claim(users[0], "Misty")).toBe("That isn't one of the characters on your linked account.");
    expect(await giveaways.claim(users[0], "Ash")).toBe("Sent to Ash's PC inbox: 2x rare candy.");
  });
});

describe("giveaway commands", () => {
  const admin = { id: "500000000000000001", displayName: "Admin", roleIds: [], manageGuild: true };

  function commands() {
    const context = setup();
    return { ...context, commands: new GiveawayCommands({ giveaways: context.giveaways, ping: true, logger: silentLogger, metrics: new Metrics() }) };
  }

  it("starts giveaways from /giveaway start and explains bad input", async () => {
    const { commands: giveaway, channel } = commands();
    const input = (options: Record<string, string>) => ({ commandName: "giveaway", subcommand: "start", options, user: admin, guildId: "1" });
    let reply = await giveaway.handleAdmin(input({ title: "Hi", prize: "lots" }));
    expect(reply.message.embeds![0]!.description).toContain("`25 orbs`");
    reply = await giveaway.handleAdmin(input({ title: "Hi", prize: "25 orbs", duration: "forever" }));
    expect(reply.message.embeds![0]!.description).toContain("`30m`");
    reply = await giveaway.handleAdmin(input({ title: "Hi", prize: "25 orbs", winners: "2", duration: "2h", ping: "false" }));
    expect(reply.message.embeds![0]!.description).toContain("Started **Hi**");
    expect(channel.sent[0]!.message.mentionRoleIds).toBeUndefined();
    reply = await giveaway.handleAdmin({ ...input({}), subcommand: "list" });
    expect(reply.message.embeds![0]!.description).toContain("**Hi**: 25 Verse Orbs, 0 entries");
  });

  it("answers the Enter button privately", async () => {
    const { commands: giveaway, start, link } = commands();
    const record = await start();
    link(users[0]);
    const answer = await giveaway.handleComponent({ customId: `giveaway:enter:${record.id}`, user: { ...admin, id: users[0] }, guildId: "1" });
    expect(answer.keepMessage).toBe(true);
    expect(answer.notice).toContain("You're in!");
  });
});

describe("in-game giveaway notices", () => {
  it("tells the game when a giveaway starts, ends soon and ends", async () => {
    const t = setup();
    t.link(users[0]);
    const giveaway = await t.start();
    expect(t.api.notices).toEqual([{ event: "start", ids: [giveaway.id], notice: {
      id: giveaway.id, title: "Weekend giveaway", prize: "25 Verse Orbs", kind: "timed",
      endsAt: Math.floor(giveaway.endsAt / 1000), minLevel: 20,
    } }]);
    await t.giveaways.enter(giveaway.id, users[0]);
    t.advance(22 * HOUR_MS);
    await t.giveaways.tick();
    expect(t.api.notices).toHaveLength(1);
    t.advance(HOUR_MS + 60_000);
    await t.giveaways.tick();
    await t.giveaways.tick();
    expect(t.api.notices.map((notice) => notice.event)).toEqual(["start", "reminder"]);
    t.advance(HOUR_MS);
    await t.giveaways.tick();
    expect(t.api.notices.map((notice) => notice.event)).toEqual(["start", "reminder", "end"]);
    expect(t.api.calls.indexOf("announce end")).toBeGreaterThan(t.api.calls.indexOf(`award ${users[0]}`));
  });

  it("skips the reminder for a short giveaway and tells of a cancel", async () => {
    const t = setup();
    const giveaway = await t.start({ durationMs: 2 * HOUR_MS });
    t.advance(90 * 60_000);
    await t.giveaways.tick();
    await t.giveaways.cancel(giveaway.id, "admin");
    expect(t.api.notices.map((notice) => notice.event)).toEqual(["start", "cancel"]);
  });

  it("sends the open giveaways again after a reconnect", async () => {
    const t = setup();
    const open = await t.start();
    const cancelled = await t.start();
    await t.giveaways.cancel(cancelled.id, "admin");
    await t.giveaways.syncGame();
    expect(t.api.notices.at(-1)).toEqual({ event: "sync", ids: [open.id] });
  });

  it("still runs the giveaway when the game has no notices", async () => {
    const t = setup();
    t.api.noticesSupported = false;
    t.link(users[0]);
    const giveaway = await t.start();
    await t.giveaways.enter(giveaway.id, users[0]);
    t.advance(25 * HOUR_MS);
    await t.giveaways.tick();
    expect(t.record(giveaway.id).status).toBe("ended");
    expect(t.api.winners(giveaway.id)).toEqual([users[0]]);
  });
});
