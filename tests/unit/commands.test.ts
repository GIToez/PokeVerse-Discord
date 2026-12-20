import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCommandDefinitions } from "../../src/commands/definitions.js";
import { CommandRouter, type CommandInput } from "../../src/commands/router.js";
import { parseArgs } from "../../src/cli.js";
import type { ActivityLog } from "../../src/services/activity/activityLog.js";
import { GeoIp } from "../../src/services/activity/geoip.js";
import { BridgeRequestError } from "../../src/integrations/pokeverse/bridgeClient.js";
import { Announcer } from "../../src/services/announcements/announcer.js";
import { ArtworkResolver } from "../../src/services/pokemon/artwork.js";
import { PokemonAutocomplete } from "../../src/services/pokemon/pokemonLookup.js";
import { StatusService } from "../../src/services/status/statusService.js";
import { ChannelSetup } from "../../src/setup/channelSetup.js";
import { DeliveryQueue } from "../../src/utils/deliveryQueue.js";
import { silentLogger } from "../../src/utils/logger.js";
import { Metrics } from "../../src/utils/metrics.js";
import { LinkCommands } from "../../src/commands/linkCommands.js";
import { isPrivateCommand } from "../../src/commands/router.js";
import { LinkService, type LinkChange } from "../../src/services/linking/linkService.js";
import { PatchNotes } from "../../src/services/patchNotes/patchNotes.js";
import { DEV_GUILD, FakeChannels, FakeGame, FakeGuild, FakeLinkApi, LINKED_USER, makeConfig, makeStore, TRAINER, tempDir } from "../helpers/fakes.js";
import { writeMmdb } from "../helpers/mmdb.js";

const ADMIN = "700000000000000001";
const MEMBER = "700000000000000002";

function setup(overrides: Record<string, string> = {}, artworkDir?: string, withLinking = false, activity?: ActivityLog) {
  const config = makeConfig(overrides);
  const store = makeStore(config);
  const game = new FakeGame();
  const channels = new FakeChannels();
  const metrics = new Metrics();
  const guild = new FakeGuild();
  const queue = new DeliveryQueue({ name: "a", maxSize: 10, maxAttempts: 1, retryDelayMs: 1, logger: silentLogger, metrics });
  const links = new FakeLinkApi();
  const linkChanges: LinkChange[] = [];
  const service = new LinkService({
    config: { verifiedRoleName: "Verified Trainer", premiumRoleEnabled: true, premiumRoleName: "Ace Trainer", staffRoles: [], nicknameSync: true, resyncMinutes: 0 },
    links,
    guild: () => guild,
    store,
    logger: silentLogger,
    metrics,
    onChange: (change) => linkChanges.push(change),
  });
  const linking = withLinking
    ? {
        commands: new LinkCommands({ links, service, roleNames: { verified: "Verified Trainer", premium: "Ace Trainer" }, logger: silentLogger, metrics }),
        service,
        api: links,
      }
    : undefined;
  const announcer = new Announcer({ broadcasts: true, maxEventAgeSeconds: 600, channels, queue, logger: silentLogger, metrics });
  const status = new StatusService({ game, channels, store, refreshSeconds: 60, logger: silentLogger, metrics });
  const router = new CommandRouter({
    config,
    game,
    artwork: new ArtworkResolver(artworkDir),
    autocomplete: new PokemonAutocomplete(game),
    status,
    setup: new ChannelSetup(store, silentLogger),
    announcer,
    store,
    guild: () => guild,
    queueSizes: () => ({ chat: 0 }),
    logger: silentLogger,
    metrics,
    linking,
    activity,
    patchNotes: new PatchNotes({ enabled: true, dir: tempDir("pv-notes-"), channels, store, logger: silentLogger, metrics }),
  });
  const run = (commandName: string, options: Record<string, string> = {}, extra: Partial<CommandInput> = {}) =>
    router.handle({
      commandName,
      options,
      guildId: DEV_GUILD,
      user: { id: MEMBER, displayName: "Member", roleIds: [], manageGuild: false },
      ...extra,
    });
  return { config, store, game, channels, guild, router, run, metrics, links, linkChanges };
}

const adminUser = { id: ADMIN, displayName: "Admin", roleIds: [], manageGuild: true };

describe("/trainer", () => {
  it("shows real public data from the game", async () => {
    const { run, game } = setup();
    const response = await run("trainer", { name: "  Red   Trainer " });
    expect(response.ephemeral).toBe(false);
    const embed = response.message.embeds![0]!;
    expect(embed.title).toBe("Red Trainer");
    expect(embed.author?.name).toBe("Trainer Card · 🟢 Online");
    const fields = Object.fromEntries(embed.fields!.map((field) => [field.name, field.value]));
    expect(fields).toMatchObject({ Level: "**25**", Vocation: "Trainer", Guild: "None" });
    expect(fields.Collection).toContain("Caught **12**");
    expect(fields.Battles).toContain("Duels **3** won");
    expect(fields.Achievements).toBe("`▰▱▱▱▱▱▱▱▱▱` 2 / 40\n🏅 First Catch\n🏅 Explorer");
    expect(fields.Badges).toBeUndefined();
    expect(game.calls).toEqual(["trainer.lookup"]);
  });

  it("shows the Trainer Card with the chosen vocation, badges and the favorite's artwork", async () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "25.png"), "png");
    const { run, game } = setup({}, dir);
    game.trainers.set("red trainer", {
      ...TRAINER,
      online: false,
      vocation: "Ranger",
      mastery: "Blaze Starter",
      card: {
        title: "Field Ranger",
        about: "Tracking legends\nacross Kanto.",
        since: 1760000000,
        vocation: { key: "ranger", name: "Ranger", rank: 3, maxRank: 5, title: "Area Ranger" },
        favorite: { name: "Pikachu", level: 25, sex: "male", number: 25 },
        trophies: [{ name: "Shiny Gyarados", level: 45, sex: "female", number: 130, shiny: true }],
        playTime: 93784,
        dex: { seen: 40, total: 386 },
        badges: [{ region: "Kanto", earned: ["Boulder", "Cascade"], total: 8 }],
        hidden: [],
      },
    });
    const response = await run("trainer", { name: "Red Trainer" });
    const embed = response.message.embeds![0]!;
    expect(embed.author?.name).toBe("Trainer Card · ⚫ Offline");
    expect(embed.description).toBe("***Field Ranger***\n> Tracking legends\n> across Kanto.");
    expect(embed.color).toBe(0x16a34a);
    expect(embed.thumbnail).toEqual({ url: "attachment://pokemon-25.png" });
    expect(embed.footer?.text).toBe("Played 1d 2h 3m · Trainer since");
    expect(embed.timestamp).toBe(new Date(1760000000 * 1000).toISOString());
    const fields = Object.fromEntries(embed.fields!.map((field) => [field.name, field.value]));
    expect(fields.Vocation).toBe("🧭 Ranger\n★★★☆☆ Area Ranger\nMastery: Blaze Starter");
    expect(fields.Badges).toBe("Kanto\n`▰▰▱▱▱▱▱▱` 2 / 8");
    expect(fields.Collection).toContain("Pokédex `▰▱▱▱▱▱▱▱▱▱` 40 / 386");
    expect(fields.Favorite).toBe("**Pikachu** Lv 25 ♂");
    expect(fields.Trophies).toBe("✨ **Shiny Gyarados** Lv 45 ♀");
  });

  it("keeps what the trainer made private off the card", async () => {
    const { run, game } = setup();
    game.trainers.set("red trainer", {
      ...TRAINER,
      card: { title: "Pokemon Trainer", hidden: ["playTime", "stats", "trophies"], trophies: [] },
    });
    const embed = (await run("trainer", { name: "Red Trainer" })).message.embeds![0]!;
    const fields = Object.fromEntries(embed.fields!.map((field) => [field.name, field.value]));
    expect(fields.Collection).toBe("*Private*");
    expect(fields.Trophies).toBe("*Private*");
    expect(embed.footer).toBeUndefined();
  });

  it("shows staff with their group and never whether they are online", async () => {
    const { run, game } = setup();
    game.trainers.set("staff trainer", { ...TRAINER, name: "Staff Trainer", online: false, staff: "Gamemaster" });
    const response = await run("trainer", { name: "Staff Trainer" });
    const embed = response.message.embeds![0]!;
    expect(embed.author?.name).toBe("Trainer Card · Staff");
    expect(embed.description).toContain("🛡️ **PokeVerse Staff** · Gamemaster");
  });

  it("handles not found, invalid names and an offline game", async () => {
    const { run, game } = setup();
    expect((await run("trainer", { name: "Nobody" })).message.embeds![0]!.description).toBe('No trainer named "Nobody" was found.');
    expect((await run("trainer", { name: "x;DROP TABLE" })).message.content).toMatch(/letters, spaces/);
    expect(game.calls).toEqual(["trainer.lookup"]);
    game.connected = false;
    const offline = await run("trainer", { name: "Red Trainer" });
    expect(offline.ephemeral).toBe(true);
    expect(offline.message.content).toMatch(/offline/);
  });

  it("rate limits lookups per user", async () => {
    const { run } = setup();
    for (let i = 0; i < 5; i++) {
      await run("trainer", { name: "Red Trainer" });
    }
    expect((await run("trainer", { name: "Red Trainer" })).message.content).toMatch(/too quickly/);
  });
});

describe("/pokemon", () => {
  it("shows species data with artwork from the game assets", async () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "19.png"), "png");
    const { run } = setup({}, dir);
    const response = await run("pokemon", { name: "rattata" });
    const embed = response.message.embeds![0]!;
    expect(embed.title).toBe("#019 Rattata");
    expect(embed.thumbnail).toEqual({ url: "attachment://pokemon-19.png" });
    expect(response.message.files).toHaveLength(1);
    const fields = Object.fromEntries(embed.fields!.map((field) => [field.name, field.value]));
    expect(fields.Type).toBe("Normal");
    expect(embed.color).toBe(0xa8a77a);
    expect(fields["Base stats"]).toContain("Attack: **56**");
    expect(fields["Base stats"]).not.toContain("Energy");
    expect(fields.Evolutions).toBe("Rattata -> Raticate (level 20)");
  });

  it("suggests names when not found and autocompletes", async () => {
    const { run, router, game } = setup();
    const response = await run("pokemon", { name: "Rat" });
    expect(response.message.embeds![0]!.description).toContain("Did you mean: Rattata, Raticate?");
    expect(await router.autocomplete("pokemon", "name", "ra")).toEqual([
      { name: "Rattata", value: "Rattata" },
      { name: "Raticate", value: "Raticate" },
      { name: "Raichu", value: "Raichu" },
    ]);
    const before = game.calls.length;
    await router.autocomplete("pokemon", "name", "ra");
    expect(game.calls.length).toBe(before);
    game.connected = false;
    expect(await router.autocomplete("pokemon", "name", "bu")).toEqual([]);
  });
});

describe("/server", () => {
  it("returns the live status embed", async () => {
    const { run } = setup();
    const response = await run("server");
    const fields = Object.fromEntries(response.message.embeds![0]!.fields!.map((field) => [field.name, field.value]));
    expect(fields.Status).toBe("Online");
    expect(fields["Players online"]).toBe("3 / 1000");
  });

  it("shows offline when the bridge is down", async () => {
    const { run, game } = setup();
    game.connected = false;
    const fields = Object.fromEntries((await run("server")).message.embeds![0]!.fields!.map((field) => [field.name, field.value]));
    expect(fields.Status).toBe("Offline");
  });
});

describe("/pokeverse (admin)", () => {
  it("is denied to regular members", async () => {
    const { run, guild } = setup();
    const response = await run("pokeverse", {}, { subcommand: "setup" });
    expect(response.message.content).toMatch(/not allowed/);
    expect(guild.created).toHaveLength(0);
  });

  it("allows Manage Server when no admin list is configured, otherwise only listed users/roles", async () => {
    const open = setup();
    expect(open.router.isAdmin(adminUser)).toBe(true);
    const restricted = setup({ DISCORD_ADMIN_USER_IDS: "700000000000000009", DISCORD_ADMIN_ROLE_IDS: "800000000000000001" });
    expect(restricted.router.isAdmin(adminUser)).toBe(false);
    expect(restricted.router.isAdmin({ ...adminUser, id: "700000000000000009", manageGuild: false })).toBe(true);
    expect(restricted.router.isAdmin({ ...adminUser, roleIds: ["800000000000000001"], manageGuild: false })).toBe(true);
  });

  it("runs setup and reports the result", async () => {
    const { run, guild } = setup();
    const response = await run("pokeverse", {}, { subcommand: "setup", user: adminUser });
    expect(response.ephemeral).toBe(true);
    expect(response.message.embeds![0]!.description).toContain("Everything is ready.");
    expect(guild.created).toHaveLength(8);
  });

  it("changes the catch mode persistently", async () => {
    const { run, store } = setup();
    await run("pokeverse", { mode: "shiny_legendary_only" }, { subcommand: "catches", user: adminUser });
    expect(store.get().catchMode).toBe("shiny_legendary_only");
    expect((await run("pokeverse", { mode: "bogus" }, { subcommand: "catches", user: adminUser })).message.content).toMatch(/Unknown/);
  });

  it("reassigns channels and posts announcements", async () => {
    const { run, store, guild, channels } = setup();
    guild.add({ id: "900000000000000001", name: "my-status", kind: "text", parentId: null });
    const response = await run("pokeverse", { purpose: "serverStatus", channel: "900000000000000001" }, { subcommand: "channel", user: adminUser });
    expect(response.message.embeds![0]!.description).toContain("<#900000000000000001>");
    expect(store.getChannelId("serverStatus")).toBe("900000000000000001");

    await run("pokeverse", { category: "event", text: "Shiny weekend!", title: "Weekend" }, { subcommand: "announce", user: adminUser });
    expect(channels.channel("announcements").sent[0]!.message.embeds![0]!.title).toBe("Event: Weekend");
  });

  it("shows diagnostics", async () => {
    const { run } = setup();
    const response = await run("pokeverse", {}, { subcommand: "status", user: adminUser });
    const text = response.message.embeds![0]!.description!;
    expect(text).toContain("Profile: **development**");
    expect(text).toContain("Game bridge: **connected**");
    expect(text).toContain("Catch announcements: **all**");
  });

  it("shows the GeoIP database, its age, and an unreadable database", async () => {
    const dir = tempDir();
    const fresh = join(dir, "dbip-city-lite.mmdb");
    writeMmdb(fresh, [], "DBIP-City-Lite", Math.floor(Date.now() / 1000) - 5 * 86400);
    const old = join(dir, "old.mmdb");
    writeMmdb(old, [], "DBIP-City-Lite", 1_700_000_000);
    const status = async (geo: GeoIp, overrides: Record<string, string> = {}) => {
      const { run } = setup(overrides, undefined, false, { geo } as unknown as ActivityLog);
      return (await run("pokeverse", {}, { subcommand: "status", user: adminUser })).message.embeds![0]!.description!;
    };
    expect(await status(GeoIp.open(fresh, silentLogger))).toMatch(/GeoIP \*\*DBIP-City-Lite \(\d{4}-\d{2}-\d{2}\)\*\*/);
    expect(await status(GeoIp.open(old, silentLogger))).toContain("DBIP-City-Lite (2023-11-14), outdated (over 60 days old)");
    expect(await status(GeoIp.disabled())).toContain("GeoIP **off**");
    expect(await status(GeoIp.open(join(dir, "missing.mmdb"), silentLogger), { GEOIP_DATABASE: join(dir, "missing.mmdb") }))
      .toContain("GeoIP **off (the database can't be read)**");
  });
});

describe("command safety", () => {
  it("ignores other guilds and maps bridge errors", async () => {
    const { run, game } = setup();
    expect((await run("trainer", { name: "Red Trainer" }, { guildId: "100000000000000555" })).message.content).toMatch(/configured server/);
    game.lookupTrainer = async () => {
      throw new BridgeRequestError("invalid_params", "invalid trainer name");
    };
    expect((await run("trainer", { name: "Red Trainer" })).message.content).toBe("That name is not valid.");
    game.lookupTrainer = async () => {
      throw new Error("boom");
    };
    expect((await run("trainer", { name: "Red Trainer" })).message.content).toMatch(/Something went wrong/);
  });

  it("builds valid command definitions with a restricted admin command", () => {
    const definitions = buildCommandDefinitions();
    expect(definitions.map((command) => command.name)).toEqual(["trainer", "pokemon", "server", "pokeverse", "link", "unlink", "account", "characters", "main", "sync"]);
    expect(buildCommandDefinitions({ linking: false }).map((command) => command.name)).toEqual(["trainer", "pokemon", "server", "pokeverse"]);
    expect(buildCommandDefinitions({ linking: true, boosters: true }).map((command) => command.name).at(-1)).toBe("booster");
    const admin = definitions.find((command) => command.name === "pokeverse")!;
    expect(admin.default_member_permissions).toBe((1n << 5n).toString());
    const pokemon = definitions.find((command) => command.name === "pokemon")!;
    expect((pokemon.options![0] as { autocomplete?: boolean }).autocomplete).toBe(true);
    expect(JSON.stringify(definitions)).not.toMatch(/trade|gts|market|battle/i);
  });

  it("parses CLI arguments", () => {
    expect(parseArgs([])).toMatchObject({ command: "start", profile: undefined });
    expect(parseArgs(["setup", "--profile", "production", "--config-dir=/x"])).toMatchObject({ command: "setup", profile: "production", configDir: "/x" });
    expect(() => parseArgs(["--nope"])).toThrow(/Unknown argument/);
  });
});

describe("account linking commands", () => {
  it("routes the linking commands only when linking is enabled", async () => {
    const off = setup();
    expect((await off.run("account")).message.content).toBe("Unknown command.");
    const on = setup({}, undefined, true);
    on.links.link(MEMBER);
    const response = await on.run("account");
    expect(response.ephemeral).toBe(true);
    expect(response.message.embeds![0]!.title).toBe("Your PokeVerse account");
  });

  it("marks admin and linking replies as private", () => {
    for (const name of ["pokeverse", "link", "unlink", "account", "characters", "main", "sync", "booster"]) {
      expect(isPrivateCommand(name)).toBe(true);
    }
    for (const name of ["trainer", "pokemon", "server"]) {
      expect(isPrivateCommand(name)).toBe(false);
    }
  });

  it("lets admins remove a link for recovery", async () => {
    const { run, links, linkChanges } = setup({}, undefined, true);
    links.link(LINKED_USER);
    expect((await run("pokeverse", { user_id: LINKED_USER }, { subcommand: "unlink" })).message.content).toMatch(/only for PokeVerse admins|not allowed|permission/i);
    expect(links.accounts.has(LINKED_USER)).toBe(true);
    expect((await run("pokeverse", { user_id: "abc" }, { subcommand: "unlink", user: adminUser })).message.content).toMatch(/17-20 digits/);
    const done = await run("pokeverse", { user_id: LINKED_USER }, { subcommand: "unlink", user: adminUser });
    expect(done.message.embeds![0]!.description).toMatch(/is unlinked/);
    expect(links.accounts.has(LINKED_USER)).toBe(false);
    const again = await run("pokeverse", { user_id: LINKED_USER }, { subcommand: "unlink", user: adminUser });
    expect(again.message.embeds![0]!.description).toMatch(/has no linked game account/);
    expect(linkChanges).toMatchObject([{ action: "unlinked", discordUserId: LINKED_USER, source: "admin", by: adminUser.id }]);
    expect((await setup().run("pokeverse", { user_id: LINKED_USER }, { subcommand: "unlink", user: adminUser })).message.content).toMatch(/disabled/);
  });

  it("handles unlink buttons only in the configured guild", async () => {
    const { router, links } = setup({}, undefined, true);
    links.link(MEMBER);
    const user = { id: MEMBER, displayName: "Member", roleIds: [], manageGuild: false };
    const expires = Math.floor(Date.now() / 1000) + 60;
    expect((await router.handleComponent({ customId: `unlink:confirm:${MEMBER}:${expires}`, guildId: "100000000000000555", user })).message.content).toMatch(/configured server/);
    expect((await router.handleComponent({ customId: "other:thing", guildId: DEV_GUILD, user })).message.content).toMatch(/no longer active/);
    links.connected = false;
    expect((await router.handleComponent({ customId: `unlink:confirm:${MEMBER}:${expires}`, guildId: DEV_GUILD, user })).message.content).toMatch(/offline/);
    links.connected = true;
    links.failNext.push("internal");
    expect((await router.handleComponent({ customId: `unlink:confirm:${MEMBER}:${expires}`, guildId: DEV_GUILD, user })).message.content).toMatch(/Something went wrong/);
    expect(links.accounts.has(MEMBER)).toBe(true);
  });

  it("answers patch notes buttons privately and leaves the review post alone unless it changes", async () => {
    const { router, store } = setup({ DISCORD_ADMIN_USER_IDS: ADMIN });
    store.update((state) => {
      state.patchNotes["r1"] = { title: "Today", posts: ["hello"], status: "review", channelId: "1", controlMessageId: "2", reviewMessageIds: [], createdAt: 0 };
    });
    const member = { id: MEMBER, displayName: "Member", roleIds: [], manageGuild: false };
    const denied = await router.handleComponent({ customId: "patchnotes:post:r1", guildId: DEV_GUILD, user: member });
    expect(denied.keepMessage).toBe(true);
    expect(denied.notice).toMatch(/only bot admins/i);
    const posted = await router.handleComponent({ customId: "patchnotes:post:r1", guildId: DEV_GUILD, user: { ...adminUser, manageGuild: false } });
    expect(posted.keepMessage).toBe(false);
    expect(posted.message.content).toMatch(/posted/);
    expect(posted.message.buttons).toEqual([]);
  });

  it("autocompletes /main from the user's own characters only", async () => {
    const { router, links } = setup({}, undefined, true);
    links.link(MEMBER);
    expect(await router.autocomplete("main", "character", "blue", MEMBER)).toEqual([{ name: "Blue Trainer (level 10)", value: "Blue Trainer" }]);
    expect(await router.autocomplete("main", "character", "", "700000000000000003")).toEqual([]);
    links.connected = false;
    expect(await router.autocomplete("main", "character", "", MEMBER)).toEqual([]);
  });
});

