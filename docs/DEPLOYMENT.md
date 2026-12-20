# Deployment (production)

Nothing in this repository deploys automatically or connects to production. CI only builds
the packages. A production deployment is a manual, deliberate step by a server
administrator.

## Development and production are separate

| | Development | Production |
| --- | --- | --- |
| Discord application / token | Development bot | Separate production bot |
| Discord server | Development guild | Production guild |
| Config file | `.env.development` | `.env.production` |
| Selection | default, or `--profile development` | `--profile production` (the Linux start script) |
| Extra guard | Refuses `PRODUCTION_GUILD_ID` and non-loopback bridges | Requires `POKEVERSE_CONFIRM_PRODUCTION=yes` |
| State file | `data/state.development.json` | `data/state.production.json` |
| Automatic channel setup | on | off (`setup` once, explicitly) |
| Catch mode default | `all` | `rare_only` |
| Logs | pretty | JSON |
| Package | `PokeVerse-Discord-Dev-Windows` | `PokeVerse-Discord-Linux-Production` |

The profile in the file must match the selected profile; the bot never falls back from one
file to the other. Packages never contain `.env` files, `config.local.lua`, state files or
any token: the packaging script fails if it finds one.

## Requirements

- Linux x64 server where the game server runs (the bridge listens on `127.0.0.1`).
- The game server built with the bridge patches
  ([integrations/pokeverse-game](../integrations/pokeverse-game/README.md)).
- A production Discord application set up as in
  [DISCORD_CONFIGURATION.md](DISCORD_CONFIGURATION.md), invited to the production server.
- Outbound HTTPS/WebSocket access to Discord. No inbound ports.

## Install

1. Download the `PokeVerse-Discord-Linux-Production` artifact of a reviewed commit and
   extract it to `/opt/pokeverse-discord`. Node.js is included (`node/bin/node`).
2. Create a dedicated user and give it the folder:

   ```bash
   sudo useradd --system --home /opt/pokeverse-discord pokeverse
   sudo mkdir -p /opt/pokeverse-discord/data /opt/pokeverse-discord/logs
   sudo chown -R pokeverse:pokeverse /opt/pokeverse-discord
   ```

3. Configure:

   ```bash
   cd /opt/pokeverse-discord
   sudo -u pokeverse cp .env.production.example .env.production
   sudo chmod 600 .env.production
   ```

   Set `DISCORD_TOKEN`, `DISCORD_APPLICATION_ID`, `DISCORD_GUILD_ID`, admin IDs,
   `BRIDGE_SECRET`, `POKEMON_ARTWORK_DIR` and `POKEVERSE_CONFIRM_PRODUCTION=yes`.
   Packages built with `PV_ARTWORK_DIR=<game>/core/client-legacy/data/images/pictures`
   carry the pictures in `artwork/`, and the game's deployment then sets
   `POKEMON_ARTWORK_DIR=artwork` by itself.

4. Game side: in `config.local.lua` next to the server's `config.lua` (mode 600, owned by
   the game user):

   ```lua
   discordBridgeEnabled = true
   discordBridgeSecret = "<same value as BRIDGE_SECRET>"
   ```

   Restart the game server in a maintenance window.

5. Verify and create the channels once:

   ```bash
   sudo -u pokeverse ./start-discord.sh check-config
   sudo -u pokeverse ./start-discord.sh check-bridge
   sudo -u pokeverse ./start-discord.sh invite        # if the bot is not in the server yet
   sudo -u pokeverse ./start-discord.sh setup
   ```

6. Run it as a service with the reviewed `pokeverse-discord.service.example`
   (hardened: `NoNewPrivileges`, `ProtectSystem=strict`, write access only to `data/` and
   `logs/`):

   ```bash
   sudo cp pokeverse-discord.service.example /etc/systemd/system/pokeverse-discord.service
   sudo systemctl daemon-reload && sudo systemctl enable --now pokeverse-discord
   journalctl -u pokeverse-discord -f
   ```

## Operations

- **Updating**: stop the service, replace `bot/`, `node/` and the scripts, keep
  `.env.production`, `data/` and `logs/`, start the service.
- **Game restarts** do not need a bot restart; the bot reconnects and updates the status.
  Restart and save warnings show as a countdown in the `#server-status` message, not as
  posts in `#game-announcements`.
- **Bot restarts** do not affect the game; events during the outage are queued by the game
  (up to `discordBridgeQueueSize`) and stale ones are dropped.
- **Rotating the bridge secret**: change it in both files, restart the game and the bot.
- **Rotating the Discord token**: reset it in the Developer Portal, update `.env.production`,
  restart the bot.
- **Bot on another machine**: keep the bridge on `127.0.0.1` and use an SSH tunnel; only if
  that is impossible, use a private network with `discordBridgeAllowRemote = true` /
  `BRIDGE_ALLOW_REMOTE=true` and a firewall. Never expose port 7199 to the internet.
- **Monitoring**: `/pokeverse status` shows the bridge connection, queue sizes, dropped
  messages, missing permissions, the activity log settings and whether `#player-activity`
  is private.

## Player activity and account linking (Phase 2)

New settings, all optional, with these defaults when they are not in `.env.production`
(the game's `pokeverse-ctl` does not write them):

| Key | Default | Meaning |
| --- | --- | --- |
| `ACTIVITY_LOG_ENABLED` | `true` | Private Admin Logs category with `#player-activity` |
| `ACTIVITY_LOG_VIEWER_ROLE_IDS` / `_USER_IDS` | empty = the admin IDs | Who can see the channel |
| `ACTIVITY_LOG_IP` | `full` | `full`, `masked` or `hidden` |
| `ACTIVITY_RETENTION_DAYS` | `30` | Records and posted messages are deleted afterwards |
| `ACTIVITY_FILE` | `data/activity.production.json` | Session records (no IPs, no account ids) |
| `GEOIP_DATABASE` | empty (off) | Local MaxMind-format database, see [PRIVACY.md](PRIVACY.md). `pokeverse-ctl discord geoip` downloads DB-IP City Lite and sets it; a monthly timer refreshes the file and the bot reloads it within an hour |
| `LINKING_ENABLED` | `true` | `/link` and the account commands |
| `VERIFIED_ROLE_NAME` | `Verified Trainer` | Role for linked members |
| `PREMIUM_ROLE_ENABLED` / `PREMIUM_ROLE_NAME` | `true` / `Ace Trainer` | Role while the account has premium time |
| `STAFF_ROLES_ENABLED` / `STAFF_ROLE_NAMES` | `true` / `2=Tutor,3=Senior Tutor,4=Gamemaster,5=Community Manager,6=God` | Role of the highest in-game staff group among the account's characters |
| `STAFF_ROOMS_ENABLED` / `STAFF_CHAT_ENABLED` | `true` / `true` | `#tutor-room` and `#gm-room`, relayed with the in-game Counselor and Staff channels |
| `NICKNAME_SYNC` | `true` | Server nickname = main character |
| `LINK_RESYNC_MINUTES` | `15` | Periodic check of all links (premium expiry, in-game unlinks) |
| `BUG_REPORTS_ENABLED` | `true` | `#bug-reports` forum, one post per in-game bug report |
| `PLAYER_REPORTS_ENABLED` | `true` | Private `#player-reports` forum in Admin Logs (same viewers as `#player-activity`) |
| `REPORT_MENTION_REPORTER` | `true` | Ping the linked reporter on their bug report's post |
| `REPORT_TAG_SYNC` | `true` | A status tag picked on Discord changes the report in the game |
| `BOOSTER_REWARDS_ENABLED` | `true` | Soul Coin rewards for server boosters in `#booster-rewards` (needs `LINKING_ENABLED`) |
| `BOOSTER_REMINDERS` | `true` | Remind an unlinked booster once to link their account |
| `BOOSTER_MENTION` | `true` | Ping the booster on their reward post |
| `LEADERBOARDS_ENABLED` | `true` | `#leaderboards` and `/leaderboard` (the weekly prizes also need giveaways on in the game) |
| `LEADERBOARD_REFRESH_MINUTES` | `30` | How often the board posts are updated (and a finished week paid) |
| `LEADERBOARD_CHAMPION_ROLE` | `Weekly Champion` | The role the weekly boards' #1s get for the week (empty: none) |
| `GIVEAWAYS_ENABLED` | `true` | Giveaways in `#giveaways`, `/giveaway`, `/claim` (needs `LINKING_ENABLED` and a game server with the `giveaway.*` requests) |
| `GIVEAWAY_BOOSTER_ENTRIES` | `1` | Extra draw entries for server boosters (0 for none) |
| `GIVEAWAY_ITEM_DELIVERY` | `main` | Item prizes go to the winner's main character (`main`) or wait for `/claim` (`hold`) |
| `GIVEAWAY_PING` | `true` | New giveaways ping the Verified Trainer role (staff can choose per giveaway) |
| `GIVEAWAY_HOLIDAY_PRIZE` | `25 orbs` | A giveaway when a holiday starts in the game calendar (`<count> orbs`, `<count> <item>`, or `none`) |
| `GIVEAWAY_HOLIDAY_WINNERS` / `_HOURS` | `3` / `48` | Its winners and how long it runs |
| `GIVEAWAY_MILESTONE_EVERY` | `100` | A giveaway every this many Discord members (0: never) |
| `GIVEAWAY_MILESTONE_PRIZE` | `50 orbs` | Its prize (or `none`) |
| `GIVEAWAY_MILESTONE_WINNERS` / `_HOURS` | `5` / `48` | Its winners and how long it runs |
| `DISCORD_MEMBERS_INTENT` | `false` | Instant role restore on rejoin; needs Server Members Intent in the Developer Portal |

Steps for an existing production install:

1. Game: build and deploy the Phase 2 patches. The `discord_account_links` table is created
   by the existing `pokeverse-extensions.sql` step (`CREATE TABLE IF NOT EXISTS`); no
   other table changes. The new `config.lua` settings default to on but do nothing while
   `discordBridgeEnabled = false`. Set `discordBridgeSessionIps = false` to never send IPs.
2. Discord: give the bot role **Manage Roles** and **Manage Nicknames** (the `invite`
   command prints the new URL), and move the bot role **above** Verified Trainer and Ace
   Trainer. Do not give it Administrator.
3. Bot: production has `AUTO_SETUP=false`, so run `./start-discord.sh setup` once after the
   update. It creates Admin Logs, `#player-activity` (private to the viewer IDs) and the two
   roles, and changes nothing else. Until then no activity is posted and the account
   commands report that the roles are not set up.
4. Check `/pokeverse status`: `#player-activity` must be reported as private. If anyone else
   can see it, the bot posts nothing there.

Either side can be updated first: a Phase 1 game simply has no activity or linking, and a
Phase 1 bot ignores the new events (see [GAME_INTEGRATION.md](GAME_INTEGRATION.md#compatibility)).

**Merging this repository's `main` updates production**: the game's "Live server" workflow
builds the production bot from PokeVerse-Discord `main` at its next deploy. Merge only when
the game side and the Discord role steps above are ready.

Recovery and retention procedures (lost Discord account, wrong link, removing a player's
data) are in [ACCOUNT_LINKING.md](ACCOUNT_LINKING.md) and [PRIVACY.md](PRIVACY.md).

## Before the first production deployment

- Merge the game Phase 2 patches into the game repository (review first).
- Run the manual Discord checklist in [TESTING.md](TESTING.md) in the development guild.
- Review the legendary list and the default catch mode for the production community.
- Decide on log retention for `logs/bot-production.log` (the bot does not rotate it; use
  logrotate with `copytruncate`).

## Patch notes

The game's deployment writes a draft for players (from the "Players" section of each pull
request since the last deployment) to `data/patch-notes/inbox/<release>.json`. Within a minute
the bot posts it in the private `#patch-notes-review` channel with **Post** and **Discard**
buttons; only bot admins (`DISCORD_ADMIN_USER_IDS` / `DISCORD_ADMIN_ROLE_IDS`) can press them.
Post publishes the messages in `#patch-notes` (or `#game-announcements` if `#patch-notes` is
missing), the first one pinging the **News Pings** role (when ping roles are on). Nothing reaches
players without that click. Handled drafts move to
`data/patch-notes/done/`.

| Key | Default | Meaning |
| --- | --- | --- |
| `PATCH_NOTES_ENABLED` | `true` | The two channels and the review |
| `PATCH_NOTES_DIR` | `data/patch-notes` | Where drafts arrive (`inbox/`) |

Production doesn't create channels by itself: run the setup once (Live server → `discord-setup`)
to add `#patch-notes` and `#patch-notes-review`. Until then drafts wait in the inbox.

Draft format: `{"id": "<release>", "title": "December 4, 2026", "posts": ["...", "..."]}`,
1 to 10 posts of at most 2,000 characters each.
