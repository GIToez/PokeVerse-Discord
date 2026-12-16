import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, describeConfig, isLoopbackHost, loadConfig } from "../../src/config/load.js";
import { parseEnvFile } from "../../src/config/envFile.js";
import { StateStore } from "../../src/utils/stateStore.js";
import { BASE_ENV, DEV_GUILD, PROD_GUILD, makeConfig, tempDir, writeEnv } from "../helpers/fakes.js";

function problemsOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (error) {
    if (error instanceof ConfigError) {
      return error.problems;
    }
    throw error;
  }
  throw new Error("expected a ConfigError");
}

describe("configuration", () => {
  it("loads the development profile with development defaults", () => {
    const config = makeConfig();
    expect(config.profile).toBe("development");
    expect(config.catches.mode).toBe("all");
    expect(config.autoSetup).toBe(true);
    expect(config.log.format).toBe("pretty");
    expect(config.bridge).toMatchObject({ host: "127.0.0.1", port: 7199 });
    expect(config.stateFile.endsWith(join("data", "state.development.json"))).toBe(true);
    expect(config.spawns.sources).toEqual(new Set(["spawn", "script", "rare", "fishing", "headbutt"]));
  });

  it("uses production defaults only with explicit confirmation", () => {
    const problems = problemsOf(() => makeConfig({ DISCORD_GUILD_ID: PROD_GUILD }, "production"));
    expect(problems.join(" ")).toMatch(/POKEVERSE_CONFIRM_PRODUCTION=yes/);

    const config = makeConfig({ DISCORD_GUILD_ID: PROD_GUILD, POKEVERSE_CONFIRM_PRODUCTION: "yes" }, "production");
    expect(config.catches.mode).toBe("rare_only");
    expect(config.autoSetup).toBe(false);
    expect(config.log.format).toBe("json");
    expect(config.stateFile.endsWith("state.production.json")).toBe(true);
  });

  it("refuses a file whose profile does not match the selected profile", () => {
    const dir = tempDir();
    writeEnv(dir, "development", { ...BASE_ENV, POKEVERSE_PROFILE: "production", POKEVERSE_CONFIRM_PRODUCTION: "yes" });
    const problems = problemsOf(() => loadConfig({ profile: "development", configDir: dir, env: {} }));
    expect(problems.join(" ")).toMatch(/selected profile is "development"/);
  });

  it("never falls back from development to the production file", () => {
    const dir = tempDir();
    writeEnv(dir, "production", { ...BASE_ENV, POKEVERSE_PROFILE: "production", POKEVERSE_CONFIRM_PRODUCTION: "yes" });
    expect(() => loadConfig({ configDir: dir, env: {} })).toThrow(/\.env\.development/);
  });

  it("selects the profile from POKEVERSE_PROFILE but cannot override the file's profile", () => {
    const dir = tempDir();
    writeEnv(dir, "development", BASE_ENV);
    const config = loadConfig({ configDir: dir, env: { POKEVERSE_PROFILE: "development", CATCH_MODE: "off" } });
    expect(config.catches.mode).toBe("off");
    expect(() => loadConfig({ configDir: dir, env: { POKEVERSE_PROFILE: "staging" } })).toThrow(ConfigError);
  });

  it("rejects the production guild in development", () => {
    const problems = problemsOf(() => makeConfig({ DISCORD_GUILD_ID: PROD_GUILD, PRODUCTION_GUILD_ID: PROD_GUILD }));
    expect(problems.join(" ")).toMatch(/production guild/);
  });

  it("requires a loopback bridge in development", () => {
    expect(problemsOf(() => makeConfig({ BRIDGE_HOST: "51.68.1.2" })).join(" ")).toMatch(/loopback/);
    expect(problemsOf(() => makeConfig({ BRIDGE_ALLOW_REMOTE: "true" })).join(" ")).toMatch(/not allowed in development/);
    expect(isLoopbackHost("127.0.0.2")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
  });

  it("reports placeholder tokens, short secrets and invalid ids", () => {
    const problems = problemsOf(() =>
      makeConfig({ DISCORD_TOKEN: "paste-the-development-bot-token-here", BRIDGE_SECRET: "short", DISCORD_GUILD_ID: "abc" }),
    );
    expect(problems.some((line) => line.startsWith("DISCORD_TOKEN"))).toBe(true);
    expect(problems.some((line) => line.startsWith("BRIDGE_SECRET"))).toBe(true);
    expect(problems.some((line) => line.startsWith("DISCORD_GUILD_ID"))).toBe(true);
  });

  it("validates enums, numbers and booleans", () => {
    expect(problemsOf(() => makeConfig({ CATCH_MODE: "everything" }))[0]).toMatch(/CATCH_MODE/);
    expect(problemsOf(() => makeConfig({ CHAT_MAX_LENGTH: "999" }))[0]).toMatch(/between 1 and 255/);
    expect(problemsOf(() => makeConfig({ CHAT_ENABLED: "maybe" }))[0]).toMatch(/true or false/);
    expect(problemsOf(() => makeConfig({ SPAWN_SOURCES: "spawn,raid" }))[0]).toMatch(/SPAWN_SOURCES/);
    expect(problemsOf(() => makeConfig({ SPAWN_SHINY_LEGENDARY_ROUTE: "both" }))[0]).toMatch(/SPAWN_SHINY_LEGENDARY_ROUTE/);
  });

  it("parses lists and keeps secrets out of describeConfig", () => {
    const config = makeConfig({ DISCORD_ADMIN_USER_IDS: "300000000000000001, 300000000000000002", CATCH_RARE_SPECIES: "Dratini, Lapras" });
    expect(config.discord.adminUserIds).toEqual(["300000000000000001", "300000000000000002"]);
    expect(config.catches.rareSpecies).toEqual(new Set(["dratini", "lapras"]));
    const described = JSON.stringify(describeConfig(config));
    expect(described).not.toContain(config.discord.token);
    expect(described).not.toContain(config.bridge.secret);
    expect(described).toContain(DEV_GUILD);
  });

  it("keeps state files separate per profile", () => {
    const dir = tempDir();
    const file = join(dir, "state.json");
    new StateStore(file, "development").update((state) => {
      state.channels.gameChat = "1";
    });
    expect(() => new StateStore(file, "production")).toThrow(/belongs to profile "development"/);
    expect(new StateStore(file, "development").getChannelId("gameChat")).toBe("1");
  });
});

describe("env file parser", () => {
  it("handles comments, quotes, BOM, CRLF and Windows paths", () => {
    const parsed = parseEnvFile(
      '\uFEFFA=1\r\n# comment\r\nB="two words"\r\nC=\'x # y\'\r\nD=value # trailing\r\nE=C:\\PokeVerse\\pictures\r\nexport F=f\r\n',
    );
    expect(parsed).toEqual({ A: "1", B: "two words", C: "x # y", D: "value", E: "C:\\PokeVerse\\pictures", F: "f" });
  });

  it("reports the line of invalid entries", () => {
    expect(() => parseEnvFile("A=1\nnot a pair\n")).toThrow(/line 2/);
  });
});

describe("activity log and linking configuration", () => {
  it("has safe Phase 2 defaults when the keys are absent (production .env written by pokeverse-ctl)", () => {
    const config = makeConfig({ DISCORD_ADMIN_USER_IDS: "700000000000000001", DISCORD_ADMIN_ROLE_IDS: "700000000000000009" });
    expect(config.activity).toMatchObject({
      enabled: true,
      viewerRoleIds: ["700000000000000009"],
      viewerUserIds: ["700000000000000001"],
      ipMode: "full",
      retentionDays: 30,
      geoipDatabase: undefined,
    });
    expect(config.activity.file.endsWith(join("data", "activity.development.json"))).toBe(true);
    expect(config.linking).toEqual({
      enabled: true,
      verifiedRoleName: "Verified Trainer",
      premiumRoleEnabled: true,
      premiumRoleName: "Ace Trainer",
      staffRoles: [
        { groupId: 2, name: "Tutor" },
        { groupId: 3, name: "Senior Tutor" },
        { groupId: 4, name: "Gamemaster" },
        { groupId: 5, name: "Community Manager" },
        { groupId: 6, name: "God" },
      ],
      staffRooms: true,
      staffChat: true,
      nicknameSync: true,
      resyncMinutes: 15,
      membersIntent: false,
    });
    expect(describeConfig(config)).toMatchObject({ activityLog: { ip: "full", retentionDays: 30, geoip: false } });
  });

  it("uses explicit activity viewers instead of the admin lists", () => {
    const config = makeConfig({ DISCORD_ADMIN_USER_IDS: "700000000000000001", ACTIVITY_LOG_VIEWER_ROLE_IDS: "700000000000000005" });
    expect(config.activity.viewerRoleIds).toEqual(["700000000000000005"]);
    expect(config.activity.viewerUserIds).toEqual([]);
  });

  it("validates Phase 2 settings", () => {
    const problems = problemsOf(() =>
      makeConfig({ ACTIVITY_LOG_IP: "everyone", ACTIVITY_RETENTION_DAYS: "0", ACTIVITY_LOG_VIEWER_ROLE_IDS: "staff", LINK_RESYNC_MINUTES: "-1" }),
    ).join(" ");
    expect(problems).toMatch(/ACTIVITY_LOG_IP/);
    expect(problems).toMatch(/ACTIVITY_RETENTION_DAYS/);
    expect(problems).toMatch(/ACTIVITY_LOG_VIEWER_ROLE_IDS/);
    expect(problems).toMatch(/LINK_RESYNC_MINUTES/);
    const custom = makeConfig({ ACTIVITY_LOG_IP: "masked", ACTIVITY_RETENTION_DAYS: "7", GEOIP_DATABASE: "geo/GeoLite2-City.mmdb", LINKING_ENABLED: "false" });
    expect(custom.activity.ipMode).toBe("masked");
    expect(custom.activity.retentionDays).toBe(7);
    expect(custom.activity.geoipDatabase!.endsWith(join("geo", "GeoLite2-City.mmdb"))).toBe(true);
    expect(custom.linking.enabled).toBe(false);
    expect(describeConfig(custom)).toMatchObject({ linking: false });
  });

  it("turns booster rewards on by default, only with account linking", () => {
    expect(makeConfig().boosters).toEqual({ enabled: true, reminders: true, mention: true });
    expect(describeConfig(makeConfig())).toMatchObject({ boosterRewards: { reminders: true, mention: true } });
    expect(makeConfig({ BOOSTER_REWARDS_ENABLED: "false" }).boosters.enabled).toBe(false);
    expect(makeConfig({ BOOSTER_REWARDS_ENABLED: "true", BOOSTER_MENTION: "false" }).boosters).toEqual({ enabled: true, reminders: true, mention: false });
    expect(makeConfig({ BOOSTER_REWARDS_ENABLED: "true", LINKING_ENABLED: "false" }).boosters.enabled).toBe(false);
  });

  it("parses and validates the staff group roles", () => {
    const config = makeConfig({ STAFF_ROLE_NAMES: " 4 = Game Master , 2=Helper" });
    expect(config.linking.staffRoles).toEqual([{ groupId: 2, name: "Helper" }, { groupId: 4, name: "Game Master" }]);
    expect(describeConfig(config)).toMatchObject({ linking: { roles: ["Verified Trainer", "Ace Trainer", "Helper (game group 2)", "Game Master (game group 4)"] } });
    expect(makeConfig({ STAFF_ROLES_ENABLED: "false" }).linking.staffRoles).toEqual([]);
    expect(makeConfig({ STAFF_ROLES_ENABLED: "false" }).linking.staffRooms).toBe(false);
    expect(makeConfig({ STAFF_ROOMS_ENABLED: "false" }).linking.staffRooms).toBe(false);
    expect(makeConfig({ STAFF_ROOMS_ENABLED: "false" }).linking.staffChat).toBe(false);
    expect(makeConfig({ STAFF_CHAT_ENABLED: "false" }).linking).toMatchObject({ staffRooms: true, staffChat: false });
    expect(makeConfig({ LINKING_ENABLED: "false" }).linking.staffRooms).toBe(false);
    for (const value of ["1=Player", "2=Tutor,2=Other", "2=Tutor,3=Tutor", "Tutor", "2="]) {
      expect(problemsOf(() => makeConfig({ STAFF_ROLE_NAMES: value }))[0]).toMatch(/STAFF_ROLE_NAMES/);
    }
  });
});
