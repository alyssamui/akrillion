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

let state = {
  phase: "LOBBY", // LOBBY | QUESTION | REVEAL | FINISHED
  roundIndex: -1,
  timeLeft: 25,
  players: {}, // playerId -> { id, name, online, score, lastAnswer, lastRejected, lastPoints, lastTier }
};

const PER_ROUND = 7;
let timer = null;

// Each phone keeps a private key so it can reclaim its player after a disconnect.
// The key is never broadcast; other players only see the public id.
const sessions = new Map(); // key -> playerId
const activeSocket = new Map(); // playerId -> socket.id currently in control

function findMatch(question, answer) {
  const raw = String(answer || "")
    .trim()
    .toLowerCase();
  return question.answers.find(
    (a) =>
      a.canonical.toLowerCase() === raw ||
      (a.aliases && a.aliases.some((alias) => alias.toLowerCase() === raw)),
  );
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

// Lower case, without spaces or punctuation: "Table-top" equals "tabletop".
const squash = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

// True if `typed` is the start of the full name ("tabletop", "tabletop sim").
// Later words on their own ("simulator") are too broad to count.
function isShortFor(typed, name) {
  const short = squash(typed);
  const full = squash(name);
  return short.length >= 5 && short !== full && full.startsWith(short);
}

// The full name to offer, or null if nothing is close or it's a toss-up.
function findSuggestion(question, answer) {
  const typed = squash(String(answer || ""));
  let best = null;
  let bestScore = Infinity;
  let tied = false;

  question.answers.forEach((entry) => {
    [entry.canonical, ...(entry.aliases || [])].forEach((term) => {
      const target = squash(term);
      // Longer words allow more typos; 3 letters or fewer must be exact.
      const allowed = target.length <= 3 ? 0 : target.length <= 7 ? 1 : 2;
      const distance = typoDistance(typed, target);
      let score = distance <= allowed ? distance : Infinity;
      // A shortened name counts too, but ranks behind a one-letter typo.
      if (isShortFor(String(answer), term)) score = Math.min(score, 1.5);
      if (score === Infinity) return;

      if (score < bestScore) {
        best = entry;
        bestScore = score;
        tied = false;
      } else if (score === bestScore && entry !== best) {
        tied = true;
      }
    });
  });

  return best && !tied ? best.canonical : null;
}

function clearRound(p) {
  p.lastAnswer = "";
  p.lastRejected = "";
  p.lastPoints = 0;
  p.lastTier = "";
}

function broadcastState() {
  const currentQ =
    state.roundIndex >= 0 && state.roundIndex < questions.length
      ? {
          prompt: questions[state.roundIndex].prompt,
          answers:
            state.phase === "REVEAL" ? questions[state.roundIndex].answers : [],
        }
      : null;

  io.emit("stateUpdate", {
    phase: state.phase,
    roundIndex: state.roundIndex,
    totalRounds: questions.length,
    perRound: PER_ROUND,
    timeLeft: state.timeLeft,
    question: currentQ,
    players: Object.values(state.players).sort((a, b) => b.score - a.score),
  });
}

function endRound() {
  clearInterval(timer);
  state.phase = "REVEAL";
  const currentQ = questions[state.roundIndex];

  Object.values(state.players).forEach((p) => {
    // A valid alias still counts if time ran out before they confirmed it.
    if (!p.lastAnswer && findMatch(currentQ, p.lastRejected)) {
      p.lastAnswer = p.lastRejected;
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
  broadcastState();

  socket.on("join", (name) => {
    const cleanName = String(name || "")
      .trim()
      .slice(0, 18);
    if (!cleanName || state.players[socket.data.playerId]) return;
    const id = randomUUID();
    const newKey = randomUUID();
    state.players[id] = { id, name: cleanName, online: true, score: 0 };
    clearRound(state.players[id]);
    sessions.set(newKey, id);
    attach(socket, newKey);
    broadcastState();
  });

  socket.on("submitAnswer", (answer, reply) => {
    if (typeof reply !== "function") return;
    const p = state.players[socket.data.playerId];
    if (state.phase !== "QUESTION" || !p || p.lastAnswer) {
      return reply({ ok: false });
    }

    const text = String(answer || "")
      .trim()
      .slice(0, 60);
    const question = questions[state.roundIndex];
    const match = findMatch(question, text);
    // Aliases ("tts") are corrected to the full answer before they're sent.
    if (!match || text.toLowerCase() !== match.canonical.toLowerCase()) {
      p.lastRejected = text;
      const suggestion = match
        ? match.canonical
        : findSuggestion(question, text);
      return reply({ ok: false, suggestion });
    }

    p.lastAnswer = text;
    reply({ ok: true });
    broadcastState();
  });

  socket.on("nextRound", () => {
    clearInterval(timer);

    // After every 7th question, pause on the round standings.
    const next = state.roundIndex + 1;
    if (
      state.phase === "REVEAL" &&
      next % PER_ROUND === 0 &&
      next < questions.length
    ) {
      state.phase = "ROUND_OVER";
      broadcastState();
      return;
    }
    // New round: bank each score and start again from the surface.
    if (state.phase === "ROUND_OVER") {
      Object.values(state.players).forEach((p) => {
        p.banked = (p.banked || 0) + p.score;
        p.score = 0;
      });
    }

    state.roundIndex++;
    if (state.roundIndex >= questions.length) {
      state.phase = "FINISHED";
      broadcastState();
      return;
    }

    state.phase = "QUESTION";
    state.timeLeft = 25;
    Object.values(state.players).forEach(clearRound);

    broadcastState();

    timer = setInterval(() => {
      state.timeLeft--;
      if (state.timeLeft <= 0) {
        endRound();
      } else {
        io.emit("timerTick", state.timeLeft);
      }
    }, 1000);
  });

  socket.on("endGame", () => {
    if (!["QUESTION", "REVEAL", "ROUND_OVER"].includes(state.phase)) return;
    clearInterval(timer);
    // A question still being answered isn't scored.
    if (state.phase === "QUESTION")
      Object.values(state.players).forEach(clearRound);
    state.phase = "FINISHED";
    broadcastState();
  });

  socket.on("hostOverride", ({ playerId, points }) => {
    const p = state.players[playerId];
    if (!p) return;
    p.score += points;
    p.lastPoints += points;
    p.lastTier = `Host Bonus (+${points})`;
    broadcastState();
  });

  socket.on("resetGame", () => {
    clearInterval(timer);
    state.phase = "LOBBY";
    state.roundIndex = -1;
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
