# Commands

## Slash commands

All commands work only in the configured server (`DISCORD_GUILD_ID`). Errors, "not found"
and rate-limit replies are only visible to the person who used the command; results of
`/trainer`, `/pokemon` and `/server` are public. Account commands and `/pokeverse` always
reply privately.

### `/trainer name:<character>`

The trainer's Trainer Card from the game: the displayed title and About text, level, the
chosen vocation with its rank (and mastery), guild, online state, badges per region,
Pokédex progress, Pokemon caught (total, unique, shiny), duels, players defeated,
tournaments won, the favorite Pokemon (its artwork is the thumbnail), trophy Pokemon, play
time, "Trainer since" and achievements (count plus up to 5 recent, never secret ones). The
color is the vocation's.

- What the trainer made private on their card (play time, statistics, trophies) is left out.
- Game servers from before the Trainer Card only send the profile without the card fields.

- Only existing, non-deleted characters of this world. Staff characters show a PokeVerse
  Staff badge with their staff group and never whether they are online (game servers from
  before this report them as "not found").
- Names: letters, spaces, apostrophes and dashes, 2-30 characters.
- The game answers from live data for online characters and from the database for offline
  ones. The bot never queries the database itself.

### `/pokemon name:<species>`

Species data from the game's own Pokemon definitions: Pokedex number, generation, types,
base stats, description, evolutions, moves with levels, abilities, special abilities,
and whether it is shiny, legendary and catchable. Artwork is the game client's picture
`<dex>.png` from `POKEMON_ARTWORK_DIR` (omitted when the folder is not configured).

- Autocomplete suggests up to 25 names from the game (prefix matches first).
- `Shiny Bulbasaur` works too. Unknown names get "Did you mean" suggestions.

`/trainer` and `/pokemon` share a limit of 5 lookups per user per 10 seconds.

### `/server`

Current status: online/offline, players online, uptime, last restart. The same data is
kept up to date in the `#server-status` message.

### Account commands

Available while `LINKING_ENABLED=true` (default). Every reply is private, and every request
acts only for the Discord user who ran the command. When the game server is offline, or runs
a build without account linking, the commands say so and change nothing. See
[ACCOUNT_LINKING.md](ACCOUNT_LINKING.md).

| Command | Effect |
| --- | --- |
| `/link code:<code>` | Links your Discord account to the game account that requested the code with `!discord link`. Gives Verified Trainer (and Ace Trainer with premium time) and sets your server nickname to your main character. 5 attempts per 10 minutes per user. |
| `/unlink` | Asks for confirmation (Unlink / Cancel buttons, valid 60 seconds, only for you), then removes the link, both roles and the nickname the bot set. |
| `/account` | Linked since, main character, number of characters, premium days, and whether your roles and nickname are in sync. Never shows account numbers or IP addresses. |
| `/characters` | Your characters on this world with level, class, main and online tags. |
| `/main character:<name>` | Choose your main character (autocomplete lists only your own). Updates the nickname. |
| `/sync` | Re-reads the link from the game and fixes roles and nickname now. 2 per minute. |
| `/pings` | Only with ping roles on (`PING_ROLES_ENABLED=true`, default; works without account linking too). A private panel with an on/off button for each ping role: Event Pings, Tournament Pings, Shiny Pings, Legendary Pings, News Pings, Server Pings. The buttons only work for you. |
| `/booster` | Only with `BOOSTER_REWARDS_ENABLED=true`. Your current boost streak, the weeks paid, Soul Coins received, when the next week is due and the server's boosts and level. Also picks up a boost the bot has not seen yet. |

| `/leaderboard board:<board>` | Only with `LEADERBOARDS_ENABLED=true`. The board (Top Trainers, Pokédex, Shiny Hunters, Duelists, Battle Tower, or this week's Catches, Shinies, Quests) privately, with your own place: "You're #37 with 412 catches, 18 behind #36" (linked accounts). Shares the lookup limit. |
| `/claim [character]` | Only with `GIVEAWAYS_ENABLED=true`. Without a character: the giveaway item prizes waiting for you. With one (autocomplete lists your characters): sends them to that character's PC inbox. In game, `!claim` sends them to the character that types it. |

### `/giveaway` (admins)

Visible to members with **Manage Server** by default; only bot admins can use it. Replies are private.

| Subcommand | What it does |
| --- | --- |
| `start title prize [winners] [duration] [min_level] [min_days] [ping]` | Posts a giveaway in `#giveaways` with an **Enter** button. Winners (default 1) are drawn when it ends (`duration` like `30m`, `12h`, `3d`; default 24h). The prize is `25 orbs` (Verse Orbs) or `3 rare candy` (count and item name); the game checks it. `min_level` and `min_days` replace the game's defaults (`discordBridgeGiveawayMinLevel`, `...MinDays`). `ping` (default `GIVEAWAY_PING`) pings the Verified Trainer role. |
| `drop ...` | The same options; the button is **Claim** and the first `winners` eligible members win at once. |
| `end id` | Ends a giveaway now; a timed one draws its winners. |
| `reroll id [count]` | Draws more winners (default 1) for an ended giveaway, from the entries that did not win. |
| `cancel id` | Stops an open giveaway without a draw (prizes already won in a drop stay won). |
| `list` | The giveaways of the last 30 days with their ids, entries and state. |

The `id` option autocompletes. See [Giveaways](DISCORD_CONFIGURATION.md#giveaways) for the rules.

### `/pokeverse` (admins)

Visible to members with **Manage Server** by default; see
[DISCORD_CONFIGURATION.md](DISCORD_CONFIGURATION.md#admin-access). Replies are private.

| Subcommand | Effect |
| --- | --- |
| `setup` | Create missing channels (including the private `Admin Logs` / `#player-activity`) and the Verified Trainer / Ace Trainer / staff roles, adopt existing ones by name (never one with Administrator), report missing permissions and whether `#player-activity` is private. Never deletes channels or roles. On existing channels it only replaces an earlier default topic and adds missing permissions to the bot's own overwrite. |
| `status` | Profile, bridge connection, catch mode, chat and spawn settings, activity log and linking state, queue sizes, channel/permission/privacy report, counters. |
| `channel purpose:<feature> channel:<#channel>` | Use an existing text channel for a feature (stored in the state file). |
| `catches mode:<mode>` | `all`, `rare_only` (shiny, legendary, the game's rare catches and `CATCH_RARE_SPECIES`), `shiny_legendary_only`, `off`. Stored in the state file and takes effect immediately. |
| `announce category:<news|event|maintenance> text:<text> [title] [ping]` | Post an announcement in `#game-announcements` with your display name. Pings News Pings, Event Pings or Server Pings (maintenance); `ping:False` posts it quietly. |
| `unlink user_id:<Discord user ID>` | Recovery: remove the link of a Discord user (for example someone who lost their Discord account), with their roles. Logged with the admin's ID. |

## CLI

```
node dist/bot.cjs <command> [--profile development|production] [--config-dir <folder>]
```

The packages wrap this: `start-discord-dev.bat` (Windows, development) and
`start-discord.sh` (Linux, production).

| Command | Effect |
| --- | --- |
| `start` (default) | Run the bot. |
| `setup` | Log in, create or repair the channels, exit. |
| `check-config` | Validate the `.env` file without connecting anywhere. Never prints secrets. |
| `check-bridge` | Connect to the game bridge, authenticate, print the server status. |
| `register-commands` | Register the slash commands in the configured guild. `start` does this too. |
| `invite` | Print the invite link with the minimum permissions. |
| `help` | Usage. |

Exit codes: `0` success, `1` runtime error (for example Discord rejected the token, bridge
unreachable for `check-bridge`), `2` configuration error.

## In-game

Messages in **Game-Chat** are relayed to `#game-chat` and Discord messages appear there as
`[Discord] Name: text`. GM `/b` broadcasts and `/shutdown` warnings are posted to
`#game-announcements`.

`!discord` (or `/discord`) manages the account link. Replies are only shown to the player.

| Command | Effect |
| --- | --- |
| `!discord link` | Shows a one-time code (also in a popup), valid 10 minutes. Then type `/link code:<code>` in Discord. Refused while the account is already linked. |
| `!discord status` | Whether the account is linked, and since when. |
| `!discord unlink` | Asks to type `!discord unlink confirm` within 60 seconds, then removes the link. Logging in to the game is the proof of ownership, so this is also how a player recovers from a lost Discord account. |
| `!discord help` | Usage. |
