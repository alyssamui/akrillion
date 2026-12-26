// Counts which websites people link to in your Discord server and writes one
// Krillion question to discord-links.json. Runs on its own.
// Needs Node 18+. No packages to install.
//
//   DISCORD_TOKEN  your bot's token (required)
//   GUILD_ID       server ID (only needed if the bot is in more than one server)
//   DAYS           how far back to read (default 1825, about 5 years)

const fs = require("fs");

const TOKEN = process.env.DISCORD_TOKEN;
const SINCE = Date.now() - Number(process.env.DAYS || 5 * 365) * 86400000;
const MIN_USES = 2; // sites linked only once are mostly junk

// name | domains that count as it | other things a player might type
const SITES = [
  ["YouTube", "youtube.com youtu.be", "yt"],
  ["YouTube Music", "music.youtube.com", "yt music"],
  ["Twitter", "twitter.com x.com t.co vxtwitter.com fxtwitter.com fixupx.com fixvx.com", "x"],
  ["Bluesky", "bsky.app", "blue sky"],
  ["Tenor", "tenor.com", ""],
  ["Giphy", "giphy.com", ""],
  ["Discord", "discord.com discord.gg discordapp.com discordapp.net", ""],
  ["Reddit", "reddit.com redd.it rxddit.com vxreddit.com", ""],
  ["TikTok", "tiktok.com vxtiktok.com tnktok.com", "tik tok"],
  ["Instagram", "instagram.com ddinstagram.com kkinstagram.com", "insta,ig"],
  ["Facebook", "facebook.com fb.watch", "fb"],
  ["Twitch", "twitch.tv", ""],
  ["Steam", "steampowered.com steamcommunity.com s.team", ""],
  ["Imgur", "imgur.com", ""],
  ["Spotify", "spotify.com spotify.link", ""],
  ["SoundCloud", "soundcloud.com", "sound cloud"],
  ["Apple Music", "music.apple.com", ""],
  ["Google Docs", "docs.google.com", "docs,google sheets,google slides"],
  ["Google Forms", "forms.gle", "forms"],
  ["Google Drive", "drive.google.com", "drive"],
  ["Google Maps", "maps.google.com maps.app.goo.gl", "maps"],
  ["Google", "google.com share.google", ""],
  ["Amazon", "amazon.com a.co amzn.to", ""],
  ["Wikipedia", "wikipedia.org", "wiki"],
  ["GitHub", "github.com github.io", "git hub"],
  ["Medal", "medal.tv", "medal tv"],
  ["Streamable", "streamable.com", ""],
  ["Gyazo", "gyazo.com", ""],
  ["op.gg", "op.gg", "opgg"],
  ["Fandom", "fandom.com", "fandom wiki"],
  ["New York Times", "nytimes.com", "nyt,ny times,wordle"],
];
const DOMAINS = new Map(SITES.flatMap(([name, domains]) => domains.split(" ").map((d) => [d, name])));
const ALIASES = new Map(SITES.map(([name, , more]) => [name, more.split(",").filter(Boolean)]));

// "https://store.steampowered.com/app/1" -> "Steam". Unlisted sites keep their domain.
function siteName(link) {
  let host;
  try { host = new URL(link).hostname.toLowerCase().replace(/^www\.|\.$/g, ""); } catch { return ""; }
  if (!/\.[a-z]{2,}$/.test(host)) return ""; // IP addresses, localhost, typos
  const parts = host.split(".");
  // Longest match first, so docs.google.com wins over google.com.
  for (let i = 0; i < parts.length - 1; i++) {
    const known = DOMAINS.get(parts.slice(i).join("."));
    if (known) return known;
  }
  const short = parts.length > 2 && /^(co|com|org|net|ac|gov)$/.test(parts.at(-2)) ? 3 : 2;
  return parts.slice(-short).join(".");
}

// Every site in one message, counted once each.
const sitesIn = (content) =>
  [...new Set((content.match(/https?:\/\/[^\s<>()|]+/gi) || []).map(siteName).filter(Boolean))];

// Most linked = Plankton. Exactly one answer, the least linked, is One in a Krillion.
const TIERS = [[0.1, 10, "Plankton"], [0.3, 30, "Schooler"], [0.6, 60, "Rare"], [1, 85, "Deep Cut"]];

function buildQuestion(counts) {
  const ranked = [...counts].filter(([, n]) => n >= MIN_USES).sort((a, b) => b[1] - a[1]);
  let firstOfCount = 0;
  const answers = ranked.map(([name, uses], i) => {
    if (uses !== ranked[firstOfCount][1]) firstOfCount = i;
    const [, points, tier] = i === ranked.length - 1
      ? [1, 100, "One in a Krillion"]
      : TIERS.find(([upTo]) => firstOfCount / (ranked.length - 1) < upTo);
    // "newegg.com" can also be typed as "newegg".
    const bare = !ALIASES.has(name) && name.includes(".") ? [name.split(".")[0]] : [];
    return { canonical: name, aliases: [...(ALIASES.get(name) || []), ...bare], points, tier, uses };
  });
  // Two sites can share a bare name (example.com, example.org): the first keeps it.
  const taken = new Set(answers.map((a) => a.canonical.toLowerCase()));
  for (const a of answers) {
    a.aliases = a.aliases.filter((x) => !taken.has(x.toLowerCase()) && taken.add(x.toLowerCase()));
  }
  return { round: "Hoo Haa Discord", prompt: "Name a website people share links from", answers };
}

async function api(path, attempt = 1) {
  for (;;) {
    let res;
    try {
      res = await fetch(`https://discord.com/api/v10${path}`, {
        headers: { Authorization: `Bot ${TOKEN}`, "User-Agent": "DiscordBot (krillion-stats, 1.0)" },
      });
    } catch (error) {
      res = { ok: false, status: 503, error };
    }
    // A dropped connection or a Discord hiccup: try again, a little later each time.
    if (res.status >= 500 && attempt <= 8) {
      await new Promise((r) => setTimeout(r, attempt * 2000));
      return api(path, attempt + 1);
    }
    if (res.status === 429) {
      const { retry_after } = await res.json();
      await new Promise((r) => setTimeout(r, retry_after * 1000 + 250));
      continue;
    }
    if (!res.ok) throw Object.assign(new Error(`Discord ${res.status} on ${path}`), { status: res.status });
    return res.json();
  }
}

async function main() {
  if (!TOKEN) throw new Error("Set DISCORD_TOKEN to your bot's token first.");
  const guilds = await api("/users/@me/guilds");
  const guild = process.env.GUILD_ID ? guilds.find((g) => g.id === process.env.GUILD_ID) : guilds[0];
  if (!guild) throw new Error("The bot isn't in that server. Invite it first.");
  if (guilds.length > 1 && !process.env.GUILD_ID) {
    throw new Error(`Set GUILD_ID to one of: ${guilds.map((g) => `${g.name} = ${g.id}`).join(", ")}`);
  }

  const channels = (await api(`/guilds/${guild.id}/channels`)).filter((c) => [0, 2, 5].includes(c.type));
  const threads = (await api(`/guilds/${guild.id}/threads/active`)).threads || [];
  const counts = new Map();
  let total = 0, withText = 0;

  for (const channel of [...channels, ...threads]) {
    let before = "", pages = 0;
    try {
      for (;;) {
        const batch = await api(`/channels/${channel.id}/messages?limit=100${before}`);
        for (const m of batch) {
          if (m.author.bot || Date.parse(m.timestamp) < SINCE) continue;
          total++;
          if (m.content) withText++;
          for (const site of sitesIn(m.content || "")) counts.set(site, (counts.get(site) || 0) + 1);
        }
        if (batch.length < 100 || Date.parse(batch.at(-1).timestamp) < SINCE) break;
        before = `&before=${batch.at(-1).id}`;
        if (++pages % 50 === 0) console.log(`  #${channel.name}: back to ${batch.at(-1).timestamp.slice(0, 10)}`);
      }
      console.log(`Read #${channel.name} (${total} messages so far)`);
    } catch (error) {
      if (error.status !== 403) throw error;
      console.log(`Skipped #${channel.name}: the bot can't see it.`);
    }
  }

  if (total && !withText) {
    console.log("WARNING: every message came back empty. Turn on Message Content Intent for the bot.");
  }
  const question = buildQuestion(counts);
  if (question.answers.length < 5) throw new Error(`Only ${question.answers.length} sites found, too few for a question.`);
  fs.writeFileSync("discord-links.json", JSON.stringify(question, null, 2));
  console.log("\nLinks per site:");
  for (const a of question.answers) console.log(`  ${String(a.uses).padStart(6)}  ${a.canonical}  (${a.tier})`);
  console.log(`\nWrote ${question.answers.length} answers from ${total} messages to discord-links.json`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
