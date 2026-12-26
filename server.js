const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const fs = require("fs");
const { randomUUID } = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static("public"));

const questions = JSON.parse(fs.readFileSync("./questions.json", "utf8"));

// Questions sharing a "round" name, listed together, make one round the host can
// pick. A file without names is split into rounds of 7.
const rounds = [];
questions.forEach((q, i) => {
  const last = rounds[rounds.length - 1];
  const name = q.round || `Round ${Math.floor(i / 7) + 1}`;
  if (last?.name === name) last.size++;
  else rounds.push({ name, start: i, size: 1 });
});

// Without stats.html beside this file the stats button never appears.
const statsRound = fs.existsSync("./stats.html")
  ? rounds.findIndex((r) => /discord/i.test(r.name))
  : -1;
const statsOpen = () =>
  statsRound >= 0 &&
  state.played.includes(statsRound) &&
  (state.phase === "ROUND_OVER" || state.phase === "FINISHED");

let state = {
  phase: "LOBBY", // LOBBY | QUESTION | REVEAL | FINISHED
  roundIndex: -1, // the question being played
  current: -1, // the round being played
  played: [], // rounds started this game, in order
  log: [], // one entry per scored question, for the host's review
  timeLeft: 25,
  countdown: 0, // seconds to read the question before the clock starts
  players: {}, // playerId -> { id, name, online, score, lastAnswer, lastRejected, lastPoints, lastTier }
};

const COUNTDOWN = 3;
const HOST_AWARDS = [10, 30, 60, 85, 100];

// Set HOST_PASSWORD on Render. Without it a random one is printed in the logs,
// so the host controls are never left open.
const HOST_PASSWORD = process.env.HOST_PASSWORD || randomUUID().slice(0, 8);
if (!process.env.HOST_PASSWORD) console.log(`Host password: ${HOST_PASSWORD}`);

// Run a host action only for a socket that has given the password.
function hostOnly(socket, event, handler) {
  socket.on(event, (data) => {
    if (socket.data.isHost) handler(data);
  });
}
let timer = null;

// Each phone keeps a private key so it can reclaim its player after a disconnect.
// The key is never broadcast; other players only see the public id.
const sessions = new Map(); // key -> playerId
const activeSocket = new Map(); // playerId -> socket.id currently in control

// ---- Answer matching ----

// UK spellings treated the same as US ones.
const SPELLINGS = {
  favourite: "favorite",
  colour: "color",
  grey: "gray",
  centre: "center",
  theatre: "theater",
};

// "Matches" -> "match", "parties" -> "party", "games" -> "game".
function singular(word) {
  word = SPELLINGS[word] || word;
  if (word.length <= 3 || /(ss|us|is)$/.test(word)) return word;
  if (word.length > 4 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (/(ch|sh|x|ss)es$/.test(word)) return word.slice(0, -2);
  return word.endsWith("s") ? word.slice(0, -1) : word;
}

// Ignore capitals, accents, punctuation, plurals and a leading "the", "a" or "an".
// + and # are kept so that "C++" and "C#" stay different.
function normalize(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{N}+#]+/gu, " ")
    .trim()
    .replace(/^(the|an|a) /, "")
    .split(" ")
    .map(singular)
    .join(" ");
}

const termsOf = (entry) => [entry.canonical, ...(entry.aliases || [])];

// An exact answer or alias. Exact spelling wins ("Portals" is not "Portal"),
// then full answers are checked before any alias.
function findMatch(question, answer) {
  const find = (clean) => {
    const typed = clean(answer);
    if (!typed) return undefined;
    return (
      question.answers.find((a) => clean(a.canonical) === typed) ||
      question.answers.find((a) =>
        (a.aliases || []).some((x) => clean(x) === typed),
      )
    );
  };
  // Emojis match with or without a skin tone or the invisible "emoji style" mark.
  const exact = (text) =>
    String(text || "")
      .replace(/[\uFE0F\u{1F3FB}-\u{1F3FF}]/gu, "")
      .trim()
      .toLowerCase();
  return find(exact) || find(normalize);
}

// Number of typos between two words: a wrong, missing, extra or swapped letter.
function typoDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i][j - 1] + 1,
        d[i - 1][j - 1] + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

// A rough "how it sounds" key: the first letter, then the main consonants.
function soundKey(text) {
  const s = text
    .replace(/ /g, "")
    .replace(/ph/g, "f")
    .replace(/ght/g, "t")
    .replace(/ck|c|q/g, "k")
    .replace(/z/g, "s");
  return (
    s.slice(0, 1) +
    s
      .slice(1)
      .replace(/[aeiouyh]/g, "")
      .replace(/(.)\1+/g, "$1")
  );
}

const letters = (text) => [...text].sort().join("");
const digits = (text) => text.replace(/\D/g, "");
const sortWords = (text) => text.split(" ").sort().join(" ");
const dropSmallWords = (text) =>
  text
    .split(" ")
    .filter((w) => !["the", "a", "an", "of"].includes(w))
    .join(" ");

// Same words in another order, a missing "the"/"of", or one extra word ("my minecraft").
function isRewording(typed, target) {
  const words = typed.split(" ");
  if (words.length < 2) return false;
  if (target.includes(" ") && sortWords(typed) === sortWords(target))
    return true;
  const trimmed = dropSmallWords(typed);
  if (trimmed.length >= 6 && trimmed === dropSmallWords(target)) return true;
  return (
    words.length <= 3 &&
    target.length >= 5 &&
    !target.includes(" ") &&
    !digits(typed) &&
    (words[0] === target || words[words.length - 1] === target)
  );
}

// One typo in each of up to two words ("leage of legend"). Infinity if it doesn't fit.
function wordByWordTypos(typed, target) {
  const a = typed.split(" ");
  const b = target.split(" ");
  if (a.length < 2 || a.length !== b.length || digits(typed + target))
    return Infinity;
  let changed = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    const shortest = Math.min(a[i].length, b[i].length);
    if (shortest <= 3 || (shortest <= 5 && a[i][0] !== b[i][0]))
      return Infinity;
    if (typoDistance(a[i], b[i]) > 1) return Infinity;
    changed++;
  }
  return changed >= 1 && changed <= 2 ? changed : Infinity;
}

// Typos across the whole answer. Longer answers allow two.
function wholeTypos(typed, target) {
  const shortest = Math.min(typed.length, target.length);
  const longest = Math.max(typed.length, target.length);
  const allowed = shortest >= 7 || (longest >= 7 && shortest >= 6) ? 2 : 1;
  if (longest - shortest > allowed) return Infinity;
  const distance = typoDistance(typed, target);
  if (distance > allowed) return Infinity;
  // Two typos also need the same first letter, sound or set of letters.
  const alike =
    typed[0] === target[0] ||
    soundKey(typed) === soundKey(target) ||
    letters(typed) === letters(target);
  return distance === 2 && !alike ? Infinity : distance;
}

// True if `typed` is the start of the full name and has at least its whole first
// word ("tabletop", "tabletop sim"). "table" or "simulator" are too little.
function isShortFor(typed, target) {
  const short = typed.replace(/ /g, "");
  const full = target.replace(/ /g, "");
  const firstWord = target.split(" ")[0];
  return (
    short.length >= 5 &&
    short !== full &&
    short.startsWith(firstWord) &&
    full.startsWith(short)
  );
}

// The full name to offer, or null if nothing is close. The player confirms it with Enter.
function findSuggestion(question, answer) {
  const typed = normalize(answer);
  if (typed.length <= 3) return null;

  // Reworded answers come first.
  for (const entry of question.answers) {
    if (termsOf(entry).some((term) => isRewording(typed, normalize(term)))) {
      return entry.canonical;
    }
  }

  // Then the closest typo or shortened name; a tie goes to the one listed first.
  let best = null;
  let bestScore = Infinity;
  for (const entry of question.answers) {
    for (const term of termsOf(entry)) {
      const target = normalize(term);
      if (target.length <= 3 || digits(typed) !== digits(target)) continue;
      let score = Math.min(
        wordByWordTypos(typed, target),
        wholeTypos(typed, target),
      );
      if (isShortFor(typed, target)) score = Math.min(score, 1.5);
      if (score < bestScore) {
        best = entry;
        bestScore = score;
      }
    }
  }
  return best ? best.canonical : null;
}

function clearRound(p) {
  p.lastAnswer = "";
  p.lastRejected = "";
  p.draft = ""; // what is in their answer box, sent if time runs out
  p.lastPoints = 0;
  p.lastTier = "";
  p.bonus = 0;
}

function broadcastState() {
  const currentQ = questions[state.roundIndex]
    ? { prompt: questions[state.roundIndex].prompt }
    : null;
  const round = rounds[state.current];

  io.emit("stateUpdate", {
    phase: state.phase,
    roundIndex: state.roundIndex,
    rounds: rounds.map((r, i) => ({
      name: r.name,
      played: state.played.includes(i),
      reviewable: state.log.some((q) => q.roundId === i),
    })),
    stats: statsOpen(),
    roundName: round?.name ?? "",
    dive: round ? state.roundIndex - round.start : 0,
    roundSize: round?.size ?? 0,
    playedSizes: state.played.map((i) => rounds[i].size),
    timeLeft: state.timeLeft,
    countdown: state.countdown,
    question: currentQ,
    // lastRejected and draft stay on the server, and answers stay hidden until the reveal.
    players: Object.values(state.players)
      .sort((a, b) => b.score - a.score)
      .map(({ lastRejected, draft, ...p }) => ({
        ...p,
        locked: Boolean(p.lastAnswer),
        lastAnswer: state.phase === "QUESTION" ? "" : p.lastAnswer,
      })),
  });
}

function endRound() {
  clearInterval(timer);
  state.phase = "REVEAL";
  const currentQ = questions[state.roundIndex];

  Object.values(state.players).forEach((p) => {
    // Time ran out: send what's in their box, with any typo fix applied.
    if (!p.lastAnswer && p.draft) {
      p.lastAnswer =
        findMatch(currentQ, p.draft)?.canonical ||
        findSuggestion(currentQ, p.draft) ||
        "";
      if (!p.lastAnswer) p.lastRejected = p.draft;
    }
    // A valid alias they tried earlier still counts.
    if (!p.lastAnswer) {
      p.lastAnswer = findMatch(currentQ, p.lastRejected)?.canonical || "";
    }
    const match = p.lastAnswer && findMatch(currentQ, p.lastAnswer);

    if (match) {
      p.lastPoints = match.points;
      p.lastTier = match.tier;
      p.score += match.points;
    } else if (p.lastRejected) {
      // Never found a listed answer: show the last try so the host can override.
      p.lastAnswer = p.lastRejected;
      p.lastPoints = 0;
      p.lastTier = "Unlisted (Host can override)";
    } else {
      p.lastPoints = 0;
      p.lastTier = "No Answer";
    }
    p.history.push(p.lastPoints); // one entry per question, for "Copy result"
  });

  state.log.push({
    index: state.roundIndex,
    roundId: state.current,
    round: rounds[state.current].name,
    dive: state.roundIndex - rounds[state.current].start,
    results: Object.values(state.players).map((p) => ({
      id: p.id,
      name: p.name,
      answer: p.lastAnswer,
      points: p.lastPoints,
      tier: p.lastTier,
    })),
  });

  broadcastState();
}

function attach(socket, key) {
  const player = state.players[sessions.get(key)];
  if (!player) return false;
  socket.data.playerId = player.id;
  activeSocket.set(player.id, socket.id);
  player.online = true;
  socket.emit("session", { key, id: player.id });
  return true;
}

io.on("connection", (socket) => {
  const key = socket.handshake.auth?.key;
  // A key we don't recognise means the server restarted: ask for a new name.
  if (key && !attach(socket, key)) socket.emit("session", null);
  socket.data.isHost = socket.handshake.auth?.hostKey === HOST_PASSWORD;
  socket.emit("host", socket.data.isHost);
  broadcastState();

  socket.on("hostLogin", (password, reply) => {
    if (typeof reply !== "function") return;
    socket.data.isHost = password === HOST_PASSWORD;
    reply({ ok: socket.data.isHost });
  });

  socket.on("join", (name, reply) => {
    if (typeof name !== "string" || state.players[socket.data.playerId]) return;
    const cleanName = name.replace(/\s+/g, " ").trim().slice(0, 18);
    if (!cleanName) return;
    const taken = Object.values(state.players).some(
      (p) => p.name.toLowerCase() === cleanName.toLowerCase(),
    );
    if (taken) {
      if (typeof reply === "function")
        reply({ error: "That name is taken. Try another." });
      return;
    }
    const id = randomUUID();
    const newKey = randomUUID();
    state.players[id] = {
      id,
      name: cleanName,
      online: true,
      score: 0,
      // A late joiner scores 0 for the questions they missed, so their results line up.
      history: state.log.map(() => 0),
    };
    clearRound(state.players[id]);
    sessions.set(newKey, id);
    attach(socket, newKey);
    broadcastState();
  });

  socket.on("draft", (data) => {
    const p = state.players[socket.data.playerId];
    if (state.phase !== "QUESTION" || !p || p.lastAnswer) return;
    if (data?.round !== state.roundIndex || typeof data.text !== "string")
      return;
    p.draft = data.text.trim().slice(0, 60);
  });

  socket.on("submitAnswer", (answer, reply) => {
    if (typeof reply !== "function" || typeof answer !== "string") return;
    const p = state.players[socket.data.playerId];
    if (state.phase !== "QUESTION" || !p || p.lastAnswer) {
      return reply({ ok: false });
    }
    if (state.countdown > 0) return reply({ ok: false, wait: true });

    const text = answer.trim().slice(0, 60);
    const question = questions[state.roundIndex];
    const match = findMatch(question, text);
    // Aliases ("tts") are corrected to the full answer before they're sent.
    if (!match || normalize(text) !== normalize(match.canonical)) {
      p.lastRejected = text;
      const suggestion = match
        ? match.canonical
        : findSuggestion(question, text);
      return reply({ ok: false, suggestion });
    }

    p.lastAnswer = match.canonical;
    reply({ ok: true });

    // Don't wait out the clock once everyone who's connected has locked in.
    const waiting = Object.values(state.players).some(
      (x) => x.online && !x.lastAnswer,
    );
    if (waiting) broadcastState();
    else endRound();
  });

  hostOnly(socket, "nextRound", (seen) => {
    // Ignore a press made from an out-of-date screen (e.g. two hosts at once).
    if (seen?.phase !== state.phase || seen?.roundIndex !== state.roundIndex)
      return;
    if (!["LOBBY", "REVEAL", "ROUND_OVER"].includes(state.phase)) return;
    clearInterval(timer);

    if (state.phase === "REVEAL") {
      const round = rounds[state.current];
      if (state.roundIndex + 1 < round.start + round.size) {
        state.roundIndex++;
      } else {
        // Round done: show standings, or finish if every round has been played.
        const left = rounds.some((_, i) => !state.played.includes(i));
        state.phase = left ? "ROUND_OVER" : "FINISHED";
        broadcastState();
        return;
      }
    } else {
      // From the lobby or the standings the host says which round to play.
      const picked = rounds[seen.round];
      if (!picked) return;
      // New round: bank each score and start again from the surface.
      if (state.phase === "ROUND_OVER") {
        Object.values(state.players).forEach((p) => {
          p.banked = (p.banked || 0) + p.score;
          p.score = 0;
        });
      }
      state.current = seen.round;
      state.played.push(seen.round);
      state.roundIndex = picked.start;
    }

    state.phase = "QUESTION";
    state.timeLeft = 25;
    state.countdown = COUNTDOWN;
    Object.values(state.players).forEach(clearRound);

    broadcastState();

    timer = setInterval(() => {
      if (state.countdown > 0) {
        state.countdown--;
        broadcastState();
        return;
      }
      state.timeLeft--;
      if (state.timeLeft <= 0) {
        endRound();
      } else {
        io.emit("timerTick", state.timeLeft);
      }
    }, 1000);
  });

  hostOnly(socket, "endGame", () => {
    if (!["QUESTION", "REVEAL", "ROUND_OVER"].includes(state.phase)) return;
    clearInterval(timer);
    // A question still being answered isn't scored.
    if (state.phase === "QUESTION")
      Object.values(state.players).forEach(clearRound);
    state.phase = "FINISHED";
    broadcastState();
  });

  hostOnly(socket, "hostOverride", (data) => {
    const { playerId, points } = data || {};
    if (state.phase !== "REVEAL" || !HOST_AWARDS.includes(points)) return;
    const p = Object.values(state.players).find((x) => x.id === playerId);
    if (!p) return;
    // One award per question: another replaces it, the same one again removes it.
    if (!p.bonus) p.baseTier = p.lastTier;
    const bonus = p.bonus === points ? 0 : points;
    p.score += bonus - (p.bonus || 0);
    p.lastPoints += bonus - (p.bonus || 0);
    p.bonus = bonus;
    p.lastTier = bonus ? `Host Bonus (+${bonus})` : p.baseTier;
    p.history[p.history.length - 1] = bonus || p.lastPoints;
    const result = state.log.at(-1)?.results.find((r) => r.id === p.id);
    if (result)
      Object.assign(result, { points: p.lastPoints, tier: p.lastTier });
    broadcastState();
  });

  // The server stats slideshow, for the host only. It gives away Discord answers,
  // so it stays outside public/ and waits for the Discord round to be played.
  socket.on("stats", (reply) => {
    if (!socket.data.isHost || typeof reply !== "function" || !statsOpen())
      return;
    try {
      reply(fs.readFileSync("./stats.html", "utf8"));
    } catch (error) {
      console.log(`Could not read stats.html: ${error.message}`);
    }
  });

  // Every question played so far, with what each diver said and the listed answers.
  socket.on("review", (reply) => {
    if (!socket.data.isHost || typeof reply !== "function") return;
    if (!["ROUND_OVER", "FINISHED"].includes(state.phase)) return;
    reply(
      state.log.map(({ index, ...entry }) => {
        const tiers = new Map(); // points -> { tier, points, names }
        questions[index].answers.forEach((a) => {
          if (!tiers.has(a.points))
            tiers.set(a.points, { tier: a.tier, points: a.points, names: [] });
          tiers.get(a.points).names.push(a.canonical);
        });
        return {
          ...entry,
          prompt: questions[index].prompt,
          tiers: [...tiers.values()].sort((a, b) => b.points - a.points), // rarest first
        };
      }),
    );
  });

  hostOnly(socket, "resetGame", () => {
    clearInterval(timer);
    state.phase = "LOBBY";
    state.roundIndex = -1;
    state.current = -1;
    state.played = [];
    state.log = [];
    state.timeLeft = 25;
    Object.values(state.players).forEach((p) => {
      // A new expedition drops anyone who has left.
      if (!p.online) {
        delete state.players[p.id];
        activeSocket.delete(p.id);
        sessions.forEach((id, k) => id === p.id && sessions.delete(k));
        return;
      }
      p.score = 0;
      p.banked = 0;
      p.history = [];
      clearRound(p);
    });
    broadcastState();
  });

  socket.on("disconnect", () => {
    const p = state.players[socket.data.playerId];
    // Ignore a stale connection closing after the phone has already reconnected.
    if (!p || activeSocket.get(p.id) !== socket.id) return;
    p.online = false;
    broadcastState();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () =>
  console.log(`Krillion server running on port ${PORT}`),
);
