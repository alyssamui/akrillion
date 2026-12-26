// Turns your Discord server's message history into Krillion questions.
// Needs Node 18+. No packages to install. Writes discord-questions.json.
//
//   DISCORD_TOKEN  your bot's token (required)
//   GUILD_ID       server ID (only needed if the bot is in more than one server)
//   FRIEND_ID      your friend's user ID, to add "a word John says a lot"
//   DAYS           how far back to read (default 1825, about 5 years)
//
// Also writes tiers.html: open it to see every answer and its tier.
//
// Optional games.txt beside this script adds games, one per line:
//   Deep Rock Galactic = drg, deep rock

const fs = require("fs");

const TOKEN = process.env.DISCORD_TOKEN;
const SINCE = Date.now() - Number(process.env.DAYS || 5 * 365) * 86400000;

const STOPWORDS = new Set(
  (
    "that this with have just like what your youre from they them then there their about would could should " +
    "when where which because been were will dont cant didnt doesnt isnt thats theres really yeah also " +
    "some more than into only even still being over much very here want know think going gonna wanna " +
    "good well right make time need back https"
  ).split(" "),
);

// Games to look for: "Name = nickname, nickname".
const GAMES = `
Valorant = val, valo
League of Legends = league, lol
Lethal Company = lethal
Tabletop Simulator = tts, tabletop
Minecraft = mc
Fortnite = fort
Overwatch = ow
Counter-Strike = cs, csgo, cs2
Apex Legends = apex
Rocket League = rl
Among Us
Phasmophobia = phasmo
Grand Theft Auto = gta, gta5, gtav
Call of Duty = cod, warzone
Rainbow Six Siege = siege, r6
Terraria
Stardew Valley = stardew
Valheim
Rust
ARK = ark survival
Sea of Thieves = sot
Dead by Daylight = dbd
Marvel Rivals = rivals
Helldivers = helldivers 2, hd2
Palworld
REPO = r.e.p.o
PEAK
Content Warning
Raft
Destiny = destiny 2
Elden Ring
Monster Hunter = mhw, wilds
Deep Rock Galactic = drg
Left 4 Dead = l4d, l4d2
Fall Guys
Jackbox
Gartic Phone = gartic
Geoguessr = geoguesser
Chess
Roblox
`;

const tidy = (text) =>
  text
    .toLowerCase()
    .replace(/['’.]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

function loadGames() {
  const extra = fs.existsSync("games.txt")
    ? fs.readFileSync("games.txt", "utf8")
    : "";
  const games = new Map(); // name -> nicknames
  for (const line of `${GAMES}\n${extra}`.split("\n")) {
    const [name, nicknames = ""] = line.split("=").map((x) => x.trim());
    if (!name) continue;
    const more = nicknames
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    games.set(name, [...new Set([...(games.get(name) || []), ...more])]);
  }
  return games;
}

// Which games a message is asking people to play. `roles` maps role ID to name.
function gamesAskedFor(content, games, roles) {
  // Pinged roles count as their name, so "@Valorant tonight?" works.
  const pinged = [...content.matchAll(/<@&(\d+)>/g)].map(
    ([, id]) => roles.get(id) || "",
  );
  const text = ` ${tidy(`${content.replace(/https?:\S+|<[^>]*>/g, " ")} ${pinged.join(" ")}`)} `;
  const found = [...games].filter(([name, nicknames]) =>
    [name, ...nicknames].some((n) => text.includes(` ${tidy(n)} `)),
  );
  if (!found.length) return [];
  const invite =
    pinged.length > 0 ||
    / (wanna|wana|want to|anyone|any1|anybody|who wants|whos|who is|down for|down to|dtp|hop on|get on|lets|yall) /.test(
      text,
    ) ||
    (content.trim().endsWith("?") &&
      (/ play /.test(text) || text.trim().split(" ").length <= 3));
  return invite ? found.map(([name]) => name) : [];
}

async function api(path, attempt = 1) {
  for (;;) {
    let res;
    try {
      res = await fetch(`https://discord.com/api/v10${path}`, {
        headers: {
          Authorization: `Bot ${TOKEN}`,
          "User-Agent": "DiscordBot (krillion-stats, 1.0)",
        },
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
      // Discord says to slow down: wait as long as it asks.
      const { retry_after } = await res.json();
      await new Promise((r) => setTimeout(r, retry_after * 1000 + 250));
      continue;
    }
    if (!res.ok)
      throw Object.assign(new Error(`Discord ${res.status} on ${path}`), {
        status: res.status,
      });
    return res.json();
  }
}

const add = (map, key, n = 1) => map.set(key, (map.get(key) || 0) + n);

// A short message like "holy shit" or "LMAOOO!!", tidied so repeats count together.
// Returns "" for longer messages and ones with links, mentions or custom emojis.
function shortMessage(content) {
  if (content.length > 40 || /https?:|<|^[!/.$?]/.test(content)) return "";
  const text = content
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/(\p{L})\1{2,}/gu, "$1")
    .trim();
  return text && text.split(" ").length <= 4 ? text : "";
}

// Normal emojis, with names players can type instead of the picture.
const EMOJI_NAMES = new Map(
  Object.entries({
    "😂": "joy",
    "🤣": "rofl",
    "😭": "sob",
    "💀": "skull",
    "🔥": "fire",
    "👍": "thumbs up,+1",
    "👎": "thumbs down,-1",
    "❤️": "heart,red heart",
    "😔": "pensive",
    "😢": "cry",
    "😄": "smile",
    "😆": "laughing",
    "😅": "sweat smile",
    "🙂": "slight smile",
    "🙃": "upside down",
    "😉": "wink",
    "😊": "blush",
    "😍": "heart eyes",
    "🥰": "smiling hearts",
    "😘": "kissing heart",
    "😎": "sunglasses,cool",
    "🤔": "thinking",
    "🤨": "raised eyebrow",
    "😐": "neutral face",
    "😑": "expressionless",
    "🙄": "rolling eyes",
    "😏": "smirk",
    "😳": "flushed",
    "🥺": "pleading",
    "😤": "triumph",
    "😡": "rage",
    "😠": "angry",
    "🤬": "cursing",
    "😱": "scream",
    "😨": "fearful",
    "😴": "sleeping",
    "🤮": "vomiting",
    "🤡": "clown",
    "💩": "poop",
    "👻": "ghost",
    "👀": "eyes",
    "🙏": "pray",
    "👏": "clap",
    "🙌": "raised hands",
    "🤝": "handshake",
    "👋": "wave",
    "👌": "ok hand",
    "✌️": "peace",
    "🤞": "crossed fingers",
    "💪": "muscle",
    "🫡": "salute",
    "🤷": "shrug",
    "🤦": "facepalm",
    "🎉": "tada,party",
    "🎂": "birthday,cake",
    "✅": "check",
    "❌": "x,cross",
    "⭐": "star",
    "✨": "sparkles",
    "💯": "100,hundred",
    "💔": "broken heart",
    "🗿": "moai",
    "🍆": "eggplant",
    "🐸": "frog",
    "🦐": "shrimp",
    "😈": "smiling imp",
    "🤓": "nerd",
    "😬": "grimacing",
    "🫠": "melting",
    "🥲": "smiling tear",
    "😩": "weary",
    "😫": "tired",
    "🤯": "exploding head",
    "😮": "open mouth",
  }).map(([emoji, names]) => [emoji.replace(/\uFE0F/g, ""), names.split(",")]),
);

const segmenter = new Intl.Segmenter();

// The normal emojis in a message. Skin tones count as the same emoji.
function normalEmojis(text) {
  return [...segmenter.segment(text)]
    .map((s) => s.segment.replace(/[\u{1F3FB}-\u{1F3FF}]/gu, ""))
    .filter((g) =>
      /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|\p{Regional_Indicator}{2}|\uFE0F\u20E3/u.test(
        g,
      ),
    );
}

// Long lists only keep the most used answers, so the One in a Krillion answer is
// picked from further down: something said 3 to 5 times, if there is one.
function rarePicks(tail) {
  const usable = tail.filter(
    ([name, count]) => count >= 3 && !/(\p{L})\1\1|(ha){2}/u.test(name),
  );
  const rare = usable.filter(([, count]) => count <= 5);
  // Longer ones tend to be more distinctive than "ok then".
  if (rare.length) return rare.sort((a, b) => b[0].length - a[0].length);
  return usable.sort((a, b) => a[1] - b[1]);
}

// Most common = Plankton. Exactly one answer, the rarest, is One in a Krillion.
const TIERS = [
  [0.1, 10, "Plankton"],
  [0.3, 30, "Schooler"],
  [0.6, 60, "Rare"],
  [1, 85, "Deep Cut"],
];

function question(prompt, counts, limit = Infinity, nicknames = new Map()) {
  const all = [...counts].sort((a, b) => b[1] - a[1]);
  const ranked = all.slice(0, limit);
  const picks = rarePicks(all.slice(limit));
  if (picks.length) {
    ranked.push(picks[0]);
    const others = picks
      .slice(1, 9)
      .map(([name, count]) => `${name} (${count})`);
    if (others.length)
      console.log(
        `"${prompt}": krillion is ${picks[0][0]}. Other rare choices: ${others.join(", ")}`,
      );
  }
  if (ranked.length < 5) {
    console.log(`Skipped "${prompt}": only ${ranked.length} answers found.`);
    return null;
  }
  let firstOfCount = 0;
  const answers = ranked.map(([name, count], i) => {
    if (count !== ranked[firstOfCount][1]) firstOfCount = i;
    // Ties share a tier, except that only the last answer gets the top one.
    const [, points, tier] =
      i === ranked.length - 1
        ? [1, 100, "One in a Krillion"]
        : TIERS.find(([upTo]) => firstOfCount / (ranked.length - 1) < upTo);
    const joined = name.replace(/[_\-\s]/g, "");
    const extra =
      nicknames.get(name) || nicknames.get(name.replace(/\uFE0F/g, "")) || [];
    const aliases = [
      ...new Set([...extra, ...(joined !== name ? [joined] : [])]),
    ];
    return { canonical: name, aliases, points, tier, uses: count };
  });
  return { prompt, answers };
}

// A page listing every question's answers by tier.
function tierPage(questions) {
  const esc = (text) =>
    String(text).replace(
      /[&<>"]/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
    );
  const tiers = [
    ["One in a Krillion", 100, "#ffd166"],
    ["Deep Cut", 85, "#9d7bff"],
    ["Rare", 60, "#ff5252"],
    ["Schooler", 30, "#4de3ff"],
    ["Plankton", 10, "#8fa3c4"],
  ];
  const cards = questions
    .map((q, i) => {
      const rows = tiers
        .map(([tier, points, color]) => {
          const chips = q.answers
            .filter((a) => a.tier === tier)
            .map(
              (a) =>
                `<li>${esc(a.canonical)}${a.uses ? ` <small>${a.uses.toLocaleString("en-US")}</small>` : ""}</li>`,
            )
            .join("");
          return chips
            ? `<div class="tier" style="--c:${color}"><h3>${tier} <small>${points} pts</small></h3><ul>${chips}</ul></div>`
            : "";
        })
        .join("");
      return `<section id="q${i + 1}"><h2>${i + 1}. ${esc(q.prompt)}</h2>${rows}</section>`;
    })
    .join("");
  const links = questions
    .map((q, i) => `<a href="#q${i + 1}">${i + 1}</a>`)
    .join("");
  return `<title>Hoo Haa answer key</title>
<style>
:root{color-scheme:dark}
body{margin:0;background:#06121f;color:#e8f4ff;font:16px/1.4 ui-monospace,monospace}
main{max-width:900px;margin:0 auto;padding-block:16px;padding-inline:16px}
h1,h2{color:#4de3ff;margin:0 0 8px}h3{color:var(--c);margin:0;font-size:1em}small{color:#8fa3c4;font-weight:400}
nav{display:flex;flex-wrap:wrap;gap:8px}nav a{color:#4de3ff;border:1px solid #24405c;padding:4px 12px;text-decoration:none}
section{margin-top:32px}
.tier{border:1px solid var(--c);padding:8px 10px;margin-top:8px}
ul{list-style:none;display:flex;flex-wrap:wrap;gap:6px;padding:0;margin:6px 0 0}
li{background:#0d2238;padding:2px 8px;overflow-wrap:anywhere;min-width:0}
</style>
<main><h1>Hoo Haa answer key</h1><p>Spoilers. The small number is how many times it was used.</p><nav>${links}</nav>${cards}</main>`;
}

async function main() {
  if (!TOKEN) throw new Error("Set DISCORD_TOKEN to your bot's token first.");

  const guilds = await api("/users/@me/guilds");
  const guild = process.env.GUILD_ID
    ? guilds.find((g) => g.id === process.env.GUILD_ID)
    : guilds[0];
  if (!guild) throw new Error("The bot isn't in that server. Invite it first.");
  if (guilds.length > 1 && !process.env.GUILD_ID) {
    throw new Error(
      `Set GUILD_ID to one of: ${guilds.map((g) => `${g.name} = ${g.id}`).join(", ")}`,
    );
  }

  // The server's own emojis; normal emojis are counted as well.
  // "Sadge" and "sadge" count as one answer.
  const spelling = new Map(),
    emojiNames = new Map();
  for (const e of await api(`/guilds/${guild.id}/emojis`)) {
    if (!spelling.has(e.name.toLowerCase()))
      spelling.set(e.name.toLowerCase(), e.name);
    emojiNames.set(e.id, spelling.get(e.name.toLowerCase()));
  }
  const channels = (await api(`/guilds/${guild.id}/channels`)).filter((c) =>
    [0, 2, 5].includes(c.type),
  );
  const threads =
    (await api(`/guilds/${guild.id}/threads/active`)).threads || [];

  const emojis = new Map(),
    reactions = new Map(),
    busy = new Map(),
    people = new Map(),
    words = new Map(),
    phrases = new Map();
  let total = 0,
    withText = 0;
  const games = loadGames(),
    asked = new Map();
  const roles = new Map(
    (await api(`/guilds/${guild.id}/roles`)).map((r) => [r.id, r.name]),
  );

  for (const channel of [...channels, ...threads]) {
    let before = "",
      pages = 0;
    try {
      for (;;) {
        const batch = await api(
          `/channels/${channel.id}/messages?limit=100${before}`,
        );
        for (const m of batch) {
          if (Date.parse(m.timestamp) < SINCE) continue;
          for (const r of m.reactions || []) {
            if (emojiNames.has(r.emoji.id))
              add(reactions, emojiNames.get(r.emoji.id), r.count);
            else if (!r.emoji.id)
              for (const e of normalEmojis(r.emoji.name))
                add(reactions, e, r.count);
          }
          if (m.author.bot) continue;
          total++;
          if (m.content) withText++;
          if (channel.type === 0 || channel.type === 2 || channel.type === 5)
            add(busy, channel.name);
          add(people, m.author.global_name || m.author.username);
          for (const game of gamesAskedFor(m.content, games, roles))
            add(asked, game);
          const phrase = shortMessage(m.content);
          if (phrase) add(phrases, phrase);
          for (const e of normalEmojis(m.content)) add(emojis, e);
          for (const [, id] of m.content.matchAll(/<a?:\w+:(\d+)>/g)) {
            if (emojiNames.has(id)) add(emojis, emojiNames.get(id));
          }
          if (m.author.id === process.env.FRIEND_ID) {
            const text = m.content
              .toLowerCase()
              .replace(/https?:\S+|<[^>]*>/g, " ")
              .replace(/['’]/g, "");
            for (const word of text.match(/\p{L}{4,}/gu) || []) {
              if (!STOPWORDS.has(word)) add(words, word);
            }
          }
        }
        if (batch.length < 100 || Date.parse(batch.at(-1).timestamp) < SINCE)
          break;
        before = `&before=${batch.at(-1).id}`;
        // Years of history take a while, so show how far it has got.
        if (++pages % 50 === 0)
          console.log(
            `  #${channel.name}: back to ${batch.at(-1).timestamp.slice(0, 10)}`,
          );
      }
      console.log(`Read #${channel.name} (${total} messages so far)`);
    } catch (error) {
      if (error.status !== 403) throw error;
      console.log(`Skipped #${channel.name}: the bot can't see it.`);
    }
  }

  if (total && !withText) {
    console.log(
      "WARNING: every message came back empty. Turn on Message Content Intent for the bot.",
    );
  }

  const questions = [
    // Said at least 3 times, so one-off messages don't become answers.
    question(
      "Name a short message people send all the time",
      new Map([...phrases].filter(([, n]) => n >= 3)),
      100,
    ),
    question("Name a game people ask others to play", asked, 100, games),
    question("Name an emoji used in the server", emojis, Infinity, EMOJI_NAMES),
    question(
      "Name an emoji people react with in the server",
      reactions,
      Infinity,
      EMOJI_NAMES,
    ),
    question("Name a channel in the server", busy),
    question("Name someone who chats in the server", people),
    process.env.FRIEND_ID &&
      question("Name a word John says a lot", words, 100),
  ].filter(Boolean);

  fs.writeFileSync(
    "discord-questions.json",
    JSON.stringify(questions, null, 2),
  );
  fs.writeFileSync(
    "tiers.html",
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">\n${tierPage(questions)}`,
  );
  console.log(
    `\nWrote ${questions.length} questions from ${total} messages to discord-questions.json and tiers.html`,
  );
}

module.exports = { question, tierPage, normalEmojis };

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
