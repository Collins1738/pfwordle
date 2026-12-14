require("dotenv").config();
const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const passport = require("passport");
const sharp = require("sharp");
const { getRandomWordOfLength, isValidWord, VALID_BY_LENGTH } = require("./words");
const { EMPLOYEE_MAP, ACTIVE_EMPLOYEE_FIRST_NAMES, loadEmployeeMap } = require("./names");
const { migrate, pool } = require("./db");
const { setupAuth, requireAuth } = require("./auth");
const { getDailyAvailability, isFridayDailyClosed, dailyClosedResponse } = require("./daily-cutoff");
const { isAdminEmail, requireAdminOrNotFound } = require("./admin-only");
const { canRevealDebugAnswer } = require("./debug-access");

// In-memory blur cache: key = "url|level" → Buffer
const blurCache = new Map();

// Get current date in America/New_York (ET) as YYYY-MM-DD
function getETDate(d = new Date()) {
  return d.toLocaleDateString("en-CA", { timeZone: "America/New_York" }); // en-CA gives YYYY-MM-DD
}

function calcScore(guessCount, maxGuesses, durationSeconds) {
  const perfect = 900;
  const deductPerGuess = Math.floor(perfect / maxGuesses);
  const base = Math.max(50, perfect - (guessCount - 1) * deductPerGuess);
  let timeBonus = 0;
  if (durationSeconds < 60)        timeBonus = 300;
  else if (durationSeconds < 300)  timeBonus = 200;
  else if (durationSeconds < 600)  timeBonus = 75;
  else if (durationSeconds < 1800) timeBonus = 25;
  return Math.min(1000, base + timeBonus);
}

// NFL season holidays — games on these dates are excluded from weekly/all-time calculations
const NFL_HOLIDAYS = [
  "2026-09-07", // Labor Day
  "2026-10-12", // Columbus Day / Indigenous Peoples' Day
  "2026-11-11", // Veterans Day
  "2026-11-26", // Thanksgiving
];

// Feature flag: "first" = first names only, "full" = full names (first + last)
const NAME_MODE = "first";

// All Permitflow names — no dictionary filter needed, we inject them into valid words.
// Populated in place by refreshPermitflowNames() once EMPLOYEE_MAP is loaded from the DB.
const PERMITFLOW_NAMES = [];

function refreshPermitflowNames() {
  const names = Object.keys(EMPLOYEE_MAP).filter(firstName => {
    const word = getAnswerWord(firstName);
    return word.length >= 3 && word.length <= 7;
  });
  PERMITFLOW_NAMES.splice(0, PERMITFLOW_NAMES.length, ...names);

  // Every active employee is a valid guess, even without an avatar. Only names
  // in PERMITFLOW_NAMES can be selected as answers.
  let validEmployeeGuesses = 0;
  for (const firstName of ACTIVE_EMPLOYEE_FIRST_NAMES) {
    if (!VALID_BY_LENGTH[firstName.length]) continue;
    VALID_BY_LENGTH[firstName.length].add(firstName);
    validEmployeeGuesses++;
  }

  console.log(`Loaded ${PERMITFLOW_NAMES.length} answer names and ${validEmployeeGuesses} employee guesses`);
}

function getAnswerWord(firstName) {
  if (NAME_MODE === "full") {
    const entry = EMPLOYEE_MAP[firstName];
    return entry.fullName.replace(/\s+/g, "").replace(/[^a-zA-Z]/g, "").toUpperCase();
  }
  return firstName;
}

// Seeded Fisher-Yates shuffle — deterministic for a given seed (integer).
// Returns a new shuffled copy of the array without mutating the original.
function seededShuffle(arr, seed) {
  const result = [...arr];
  let s = seed;
  for (let i = result.length - 1; i > 0; i--) {
    // LCG-based pseudo-random: constants from Numerical Recipes
    s = (s * 1664525 + 1013904223) & 0xffffffff;
    const j = Math.abs(s) % (i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

// Daily word: shuffle the name pool using the current year+month as seed,
// then walk through it by day-of-month. This avoids sequential alphabetical
// runs while remaining deterministic — everyone gets the same name each day.
function getDailyName() {
  if (!PERMITFLOW_NAMES.length) return null;
  const et = getETDate(); // YYYY-MM-DD in ET
  const [y, m, d] = et.split("-").map(Number);

  // Shuffle seed: year × 100 + month (resets every month)
  const shuffleSeed = y * 100 + m;
  const shuffled = seededShuffle(PERMITFLOW_NAMES, shuffleSeed);

  // Pick by day-of-month (1-indexed → 0-indexed)
  return shuffled[(d - 1) % shuffled.length];
}

function getEmployeeInfo(firstName) {
  return EMPLOYEE_MAP[firstName.toUpperCase()] || null;
}

const app = express();
app.use(cors({ origin: true, credentials: true }));
app.use(express.json());
app.use(passport.initialize());
setupAuth(app);


// In-memory game sessions: sessionId -> { word, guesses, status, wordLength }
const sessions = new Map();

function generateSessionId() {
  return Math.random().toString(36).slice(2, 10);
}

// GET /api/game/resume — restore an in-progress game for logged-in user
app.get("/api/game/resume", async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) return res.status(401).json({ error: "Unauthorized" });

  let userId;
  try {
    const jwt = require("jsonwebtoken");
    const decoded = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET || "dev-secret-change-me");
    userId = decoded.id;
  } catch { return res.status(401).json({ error: "Invalid token" }); }

  const today = getETDate();
  const { rows } = await pool.query(
    `SELECT g.*, array_agg(
       json_build_object('guess', gu.guess, 'result', gu.result)
       ORDER BY gu.id
     ) FILTER (WHERE gu.id IS NOT NULL) AS guesses
     FROM games g
     LEFT JOIN guesses gu ON gu.game_id = g.id
     WHERE g.user_id = $1 AND g.date = $2 AND g.mode = 'daily'
     GROUP BY g.id`,
    [userId, today]
  );

  if (!rows.length) {
    if (!getDailyAvailability().isOpen) return dailyClosedResponse(res);
    return res.json({ hasGame: false });
  }

  const game = rows[0];
  if (game.status === "playing" && !getDailyAvailability().isOpen) return dailyClosedResponse(res);
  const guessHistory = game.guesses || [];
  const word = game.word;
  const maxGuesses = 6;

  // Rebuild in-memory session
  const sessionId = generateSessionId();
  sessions.set(sessionId, {
    word,
    wordLength: word.length,
    guesses: guessHistory,
    status: game.status,
    maxGuesses,
    userId,
    gameId: game.id,
    mode: game.mode,
    startedAt: new Date(game.started_at).getTime(),
  });

  // Update session_id in DB
  await pool.query("UPDATE games SET session_id = $1 WHERE id = $2", [sessionId, game.id]);

  const empInfoResume = getEmployeeInfo(word);
  const avatarUrlResume = Array.isArray(empInfoResume) ? empInfoResume[0]?.avatarUrl : empInfoResume?.avatarUrl || "";

  res.json({
    hasGame: true,
    sessionId,
    wordLength: word.length,
    maxGuesses,
    status: game.status,
    startedAt: new Date(game.started_at).getTime(),
    guesses: guessHistory,
    avatarUrl: avatarUrlResume,
    employee: game.status !== "playing" ? empInfoResume : null,
    answer: game.status !== "playing" ? word : undefined,
    ...(game.status !== "playing" && game.duration_seconds != null ? { durationSeconds: game.duration_seconds } : {}),
    ...(game.status !== "playing" && game.score != null ? { score: game.score } : {}),
  });
});

// GET /api/health — Railway healthcheck
app.get("/api/health", (req, res) => res.json({ ok: true }));

app.post("/api/preferences/sound-events", async (req, res) => {
  if (typeof req.body?.enabled !== "boolean") return res.status(400).json({ error: "enabled must be a boolean" });

  let userId = null;
  const authHeader = req.headers.authorization;
  if (authHeader) {
    if (!authHeader.startsWith("Bearer ")) return res.status(401).json({ error: "Unauthorized" });
    try {
      const jwt = require("jsonwebtoken");
      userId = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET || "dev-secret-change-me").id;
    } catch {
      return res.status(401).json({ error: "Invalid or expired token" });
    }
  }

  try {
    await pool.query("INSERT INTO sound_toggle_events (user_id, enabled) VALUES ($1, $2)", [userId, req.body.enabled]);
    res.sendStatus(204);
  } catch (err) {
    console.error("[sound-toggle]", err);
    res.status(500).json({ error: "Could not record sound preference change" });
  }
});



// GET /api/daily-availability — canonical server-side daily cutoff status
app.get("/api/daily-availability", (req, res) => res.json(getDailyAvailability()));

// POST /api/game/start — start a new game
app.post("/api/game/start", async (req, res) => {
  const sessionId = generateSessionId();
  const today = getETDate();
  const mode = req.body?.mode === "practice" ? "practice" : "daily";
  if (mode === "daily" && !getDailyAvailability().isOpen) return dailyClosedResponse(res);
  console.log(`[game/start] mode=${mode} hasAuth=${!!req.headers.authorization}`);
  let word;

  if (!PERMITFLOW_NAMES.length) return res.status(503).json({ error: "No employees loaded yet" });

  if (mode === "practice") {
    const randomFirst = PERMITFLOW_NAMES[Math.floor(Math.random() * PERMITFLOW_NAMES.length)];
    word = getAnswerWord(randomFirst);
  } else {
    word = getAnswerWord(getDailyName());
  }

  // If user is logged in, check if they already played today
  const authHeader = req.headers.authorization;
  let userId = null;
  if (authHeader?.startsWith("Bearer ")) {
    try {
      const jwt = require("jsonwebtoken");
      const decoded = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET || "dev-secret-change-me");
      userId = decoded.id;

      // Create/get game record
      let gameRes;
      if (mode === "daily") {
        gameRes = await pool.query(
          `INSERT INTO games (user_id, date, word, status, session_id, mode)
           VALUES ($1, $2, $3, 'playing', $4, 'daily')
           ON CONFLICT (user_id, date) WHERE mode = 'daily' DO UPDATE
             SET session_id = EXCLUDED.session_id, word = EXCLUDED.word
           RETURNING id, status, started_at`,
          [userId, today, word, sessionId]
        );
      } else {
        gameRes = await pool.query(
          `INSERT INTO games (user_id, date, word, status, session_id, mode)
           VALUES ($1, $2, $3, 'playing', $4, 'practice')
           RETURNING id, status, started_at`,
          [userId, today, word, sessionId]
        );
      }
      const gameId = gameRes.rows[0].id;
      sessions.set(sessionId, {
        word,
        wordLength: word.length,
        guesses: [],
        status: "playing",
        maxGuesses: 6,
        userId,
        gameId,
        mode,
        startedAt: new Date(gameRes.rows[0].started_at).getTime(),
      });
      const empInfo = getEmployeeInfo(word);
      const avatarUrl = Array.isArray(empInfo) ? empInfo[0]?.avatarUrl : empInfo?.avatarUrl || "";
      return res.json({ sessionId, wordLength: word.length, maxGuesses: 6, mode, avatarUrl, startedAt: new Date(gameRes.rows[0].started_at).getTime() });
    } catch (err) { console.error("[game/start] auth/db error:", err.message); /* fall through to anonymous */ }
  }

  const maxGuesses = 6;
  // Save anonymous practice games to DB (user_id = NULL, player shown as "Anonymous")
  let anonGameId = null;
  if (mode === "practice") {
    try {
      const anonRes = await pool.query(
        `INSERT INTO games (user_id, date, word, status, session_id, mode)
         VALUES (NULL, $1, $2, 'playing', $3, 'practice')
         RETURNING id, started_at`,
        [today, word, sessionId]
      );
      anonGameId = anonRes.rows[0].id;
    } catch (e) { console.error("[game/start] anon practice save error:", e.message); }
  }
  const startedAt = Date.now();
  sessions.set(sessionId, { word, wordLength: word.length, guesses: [], status: "playing", maxGuesses, gameId: anonGameId, startedAt, mode });
  const empInfoAnon = getEmployeeInfo(word);
  const avatarUrlAnon = Array.isArray(empInfoAnon) ? empInfoAnon[0]?.avatarUrl : empInfoAnon?.avatarUrl || "";
  res.json({ sessionId, wordLength: word.length, maxGuesses, avatarUrl: avatarUrlAnon, startedAt });
});

// POST /api/game/:sessionId/guess
app.post("/api/game/:sessionId/guess", async (req, res) => {
  const { sessionId } = req.params;
  const { guess } = req.body;

  if (!guess || typeof guess !== "string") {
    return res.status(400).json({ error: "guess is required" });
  }

  const upperGuess = guess.toUpperCase().trim();
  const session = sessions.get(sessionId);

  if (!session) return res.status(404).json({ error: "Game session not found" });
  if (session.mode === "daily" && !getDailyAvailability().isOpen) return dailyClosedResponse(res);
  if (session.status !== "playing") return res.status(400).json({ error: "Game is already over" });
  if (upperGuess.length !== session.wordLength) {
    return res.status(400).json({ error: `Guess must be ${session.wordLength} letters` });
  }
  if (!isValidWord(upperGuess)) {
    return res.status(400).json({ error: "Not a valid word" });
  }
  if (session.guesses.length >= session.maxGuesses) {
    return res.status(400).json({ error: "No more guesses allowed" });
  }

  const result = evaluateGuess(upperGuess, session.word);
  session.guesses.push({ guess: upperGuess, result });

  const won = upperGuess === session.word;
  const lost = !won && session.guesses.length >= session.maxGuesses;

  if (won) session.status = "won";
  if (lost) session.status = "lost";

  // Compute duration + score once, before any async DB ops, so they're consistent
  const finalDurationSeconds = session.status !== "playing" && session.startedAt
    ? Math.round((Date.now() - session.startedAt) / 1000)
    : null;
  const finalScore = session.status === "won" && finalDurationSeconds != null
    ? calcScore(session.guesses.length, session.maxGuesses, finalDurationSeconds)
    : session.status === "won" ? calcScore(session.guesses.length, session.maxGuesses, 99999)
    : 0;

  // Persist to DB if logged-in game
  if (session.gameId) {
    try {
      await pool.query(
        "INSERT INTO guesses (game_id, guess, result) VALUES ($1, $2, $3)",
        [session.gameId, upperGuess, JSON.stringify(result)]
      );
      if (session.status !== "playing") {
        await pool.query(
          `UPDATE games SET status = $1, guess_count = $2, duration_seconds = $3, completed_at = NOW(), score = $5
           WHERE id = $4`,
          [session.status, session.guesses.length, finalDurationSeconds, session.gameId, finalScore]
        );
      }
    } catch (e) { console.error("DB save error:", e.message); }
  }

  const employee = session.status !== "playing" ? getEmployeeInfo(session.word) : null;

  res.json({
    guess: upperGuess,
    result,
    guessNumber: session.guesses.length,
    status: session.status,
    ...(session.status !== "playing" ? { answer: session.word } : {}),
    ...(employee ? { employee } : {}),
    ...(finalDurationSeconds != null ? { durationSeconds: finalDurationSeconds } : {}),
    ...(session.status !== "playing" ? { score: finalScore } : {}),
  });
});

// GET /api/game/:sessionId
app.get("/api/game/:sessionId", (req, res) => {
  const session = sessions.get(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });
  const empInfo = getEmployeeInfo(session.word);
  const avatarUrl = Array.isArray(empInfo) ? empInfo[0]?.avatarUrl : empInfo?.avatarUrl || "";
  res.json({
    guesses: session.guesses,
    guessCount: session.guesses.length,
    maxGuesses: session.maxGuesses,
    wordLength: session.wordLength,
    status: session.status,
    startedAt: session.startedAt,
    avatarUrl,
    ...(session.status !== "playing" ? { answer: session.word, employee: empInfo } : {}),
  });
});

// DELETE /api/dev/reset-daily — dev only, deletes today's daily game for current user
app.delete("/api/dev/reset-daily", requireAuth, async (req, res) => {
  if (process.env.NODE_ENV === "production") return res.status(403).json({ error: "Not allowed in production" });
  const today = getETDate();
  await pool.query("DELETE FROM games WHERE user_id = $1 AND date = $2 AND mode = 'daily'", [req.user.id, today]);
  res.json({ ok: true });
});

// GET /api/game/:sessionId/debug — dev only
app.get("/api/game/:sessionId/debug", (req, res) => {
  const session = sessions.get(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });
  if (!canRevealDebugAnswer(session.mode)) {
    return res.status(404).json({ error: "Not found" });
  }
  res.json({ answer: session.word, wordLength: session.wordLength });
});

// GET /api/avatar?url=... — proxy Slack avatars (CDN requires auth)
const https = require("https");
const http = require("http"); // eslint-disable-line no-redeclare
app.get("/api/avatar", (req, res) => {
  const url = req.query.url;
  if (!url || !url.startsWith("http")) return res.status(400).end();
  const lib = url.startsWith("https") ? https : http;
  lib.get(url, (upstream) => {
    res.set("Content-Type", upstream.headers["content-type"] || "image/jpeg");
    res.set("Cache-Control", "public, max-age=86400");
    upstream.pipe(res);
  }).on("error", () => res.status(502).end());
});

// Server-side blur helpers
// Image is resized to 72px (2x for retina) before blurring so Sharp sigma ≈ CSS blur px on 36px display
// Old CSS values by guess: 0→6px, 1→8px, 2→4px, 3→3px, 4→2px, 5→1px
// We double them since we render at 72px: multiply by 2 and add a bit for server-side feel
const BLUR_SIGMAS = [0, 3, 5, 8, 10, 18]; // index = level (0=clear, 5=most blurred)
// level mapping: 0 guesses→5, 1→5, 2→4, 3→3, 4→2, 5→1
const BLUR_LEVELS_BY_GUESS = [5, 5, 4, 3, 2, 1]; // guess count → blur level

async function fetchUrl(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https") ? https : http;
    lib.get(url, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        return fetchUrl(res.headers.location, redirects - 1).then(resolve).catch(reject);
      }
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    }).on("error", reject);
  });
}

async function fetchAndBlur(avatarUrl, level) {
  const cacheKey = `${avatarUrl}|${level}`;
  if (blurCache.has(cacheKey)) return blurCache.get(cacheKey);

  const imageBuffer = await fetchUrl(avatarUrl);

  const sigma = BLUR_SIGMAS[level] || 0;
  // Resize to 72px (2× retina) so sigma values are consistent regardless of source image size
  const base = sharp(imageBuffer).resize(72, 72, { fit: "cover" });
  const processed = sigma > 0
    ? await base.blur(sigma).jpeg({ quality: 80 }).toBuffer()
    : await base.jpeg({ quality: 85 }).toBuffer();

  if (blurCache.size >= 500) blurCache.delete(blurCache.keys().next().value);
  blurCache.set(cacheKey, processed);
  return processed;
}

// GET /api/avatar/session/:sessionId — serves the avatar at the correct blur level
// for the current game state. No url or level params accepted from client.
app.get("/api/avatar/session/:sessionId", async (req, res) => {
  const session = sessions.get(req.params.sessionId);
  if (!session || !session.word) return res.status(404).end();

  const empInfo = getEmployeeInfo(session.word);
  const avatarUrl = Array.isArray(empInfo) ? empInfo[0]?.avatarUrl : empInfo?.avatarUrl;
  if (!avatarUrl) return res.status(404).end();

  // Determine blur level:
  // - g=done only returns unblurred if game is actually over — prevents mid-game cheating
  // - otherwise always blur based on guess count
  const guessCount = session.guesses.length;
  let level;
  if (req.query.g === "done" && session.status !== "playing") {
    level = 0;
  } else {
    level = BLUR_LEVELS_BY_GUESS[guessCount] ?? 1;
  }

  try {
    const buf = await fetchAndBlur(avatarUrl, level);
    res.set("Content-Type", "image/jpeg");
    res.set("Cache-Control", "no-store"); // don't cache session responses — level changes per guess
    res.send(buf);
  } catch (e) {
    console.error("[avatar/session] error:", e.message);
    res.status(502).end();
  }
});

// GET /api/employees — full roster, hidden from non-admin/dev users
app.get("/api/employees", requireAdminOrNotFound, async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT * FROM employees WHERE active = true ORDER BY name");
    const employees = [];
    const seen = new Set();
    for (const row of rows) {
      const name = row.name || row.rippling_name;
      if (!name || (row.email && seen.has(row.email))) continue;
      if (row.email) seen.add(row.email);
      employees.push({
        name,
        email: row.email || "",
        title: row.title || "",
        department: row.department || "",
        slackTitle: row.slack_title || "",
        avatarUrl: row.avatar_url || "",
      });
    }
    employees.sort((a, b) => a.name.localeCompare(b.name));
    res.json(employees);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function evaluateGuess(guess, target) {
  const result = Array(target.length).fill(null).map((_, i) => ({
    letter: guess[i],
    status: "absent",
  }));

  const targetLetters = target.split("");
  const guessLetters = guess.split("");

  guessLetters.forEach((letter, i) => {
    if (letter === targetLetters[i]) {
      result[i].status = "correct";
      targetLetters[i] = null;
    }
  });

  guessLetters.forEach((letter, i) => {
    if (result[i].status === "correct") return;
    const idx = targetLetters.indexOf(letter);
    if (idx !== -1) {
      result[i].status = "present";
      targetLetters[idx] = null;
    }
  });

  return result;
}

// GET /api/admin/games — all games (daily + practice), admin only
const SYNC_SECRET = process.env.SYNC_SECRET || null;

// Middleware: allow either admin JWT or SYNC_SECRET bearer token
function requireSyncAuth(req, res, next) {
  const header = req.headers.authorization || "";
  if (SYNC_SECRET && header === `Bearer ${SYNC_SECRET}`) return next();
  // Fall back to JWT admin check
  try {
    const jwt = require("jsonwebtoken");
    const decoded = jwt.verify(header.slice(7), process.env.JWT_SECRET || "dev-secret-change-me");
    if (isAdminEmail(decoded.email)) { req.user = decoded; return next(); }
  } catch {}
  return res.status(401).json({ error: "Unauthorized" });
}

// POST /api/admin/sync-rippling — upload Rippling CSV and sync employees table
const multer = require("multer");
const { readCSV } = require("../scripts/lib/csv");
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });

app.post("/api/admin/sync-rippling", requireSyncAuth, upload.single("roster"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded. Send CSV as multipart field 'roster'" });
  const csvText = req.file.buffer.toString("utf8");
  // Write to temp file so readCSV can parse it
  const os = require("os");
  const tmpPath = require("path").join(os.tmpdir(), `rippling-${Date.now()}.csv`);
  require("fs").writeFileSync(tmpPath, csvText);
  let rows;
  try { rows = readCSV(tmpPath).filter(r => r["Employee"]); }
  catch (e) { return res.status(400).json({ error: `CSV parse error: ${e.message}` }); }
  finally { try { require("fs").unlinkSync(tmpPath); } catch {} }

  if (rows.length === 0) return res.status(400).json({ error: "No employees parsed — aborting" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const names = [];
    for (const row of rows) {
      const ripplingName = row["Employee"];
      const tenure = parseInt(row["Tenure (Months)"], 10);
      names.push(ripplingName);
      await client.query(
        `INSERT INTO employees (name, rippling_name, title, tenure_months, active)
         VALUES ($1, $1, $2, $3, true)
         ON CONFLICT (rippling_name) DO UPDATE SET
           title = EXCLUDED.title, tenure_months = EXCLUDED.tenure_months,
           active = true, updated_at = NOW()`,
        [ripplingName, row["Title"] || null, Number.isNaN(tenure) ? null : tenure]
      );
    }
    const deactivated = await client.query(
      `UPDATE employees SET active = false, updated_at = NOW()
       WHERE active = true AND NOT (rippling_name = ANY($1::text[]))
       RETURNING rippling_name`,
      [names]
    );
    await client.query("COMMIT");

    // Reload the in-memory employee map
    await loadEmployeeMap(pool);
    refreshPermitflowNames();

    const summary = { upserted: rows.length, deactivated: deactivated.rowCount, deactivatedNames: deactivated.rows.map(r => r.rippling_name) };
    console.log(`[sync-rippling] ${summary.upserted} upserted, ${summary.deactivated} deactivated`);
    res.json({ ok: true, ...summary });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("[sync-rippling] error:", e.message);
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// POST /api/admin/sync-roster — run roster.csv enrichment sync (no upload, uses bundled roster.csv)
app.post("/api/admin/sync-roster", requireSyncAuth, async (req, res) => {
  const rosterPath = path.join(__dirname, "roster.csv");
  if (!fs.existsSync(rosterPath)) return res.status(500).json({ error: "roster.csv not found on server" });

  const RIPPLING_NAME_OVERRIDES = {
    "Sam Lam": "Samuel Lam", "Bill Finn": "William Finn", "Jake Mendys": "Jacob Mendys",
    "Matt Diesner": "Matthew Diesner", "Katie Weinmann": "Katherine Weinmann",
    "Angie Mora": "Angie Resendiz Mora", "Ejaz Farook": "Ahmed Ejaz Hussain Farook",
    "Alex Fabian": "Fabian Fabian", "Megan Park": "Megan Park Jayanti", "Alyssa Tuman": "Alyssa Kamimoto",
  };
  const escapeLike = (s) => s.replace(/[\\%_]/g, c => "\\" + c);
  const rows = readCSV(rosterPath).filter(r => r.name);
  const counts = { email: 0, name: 0, inserted: 0, skipped: 0 };
  const insertedNames = [];
  const seenEmails = new Set();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const row of rows) {
      const email = row.email || null;
      if (email && seenEmails.has(email)) { counts.skipped++; continue; }
      if (email) seenEmails.add(email);
      const fields = [row.name, email, row.department || null, row.manager || null, row.slack_display_name || null, row.slack_title || null, row.avatar_url || null];
      let match = null;
      if (email) { const r = await client.query("SELECT id FROM employees WHERE email = $1", [email]); if (r.rows[0]) match = { id: r.rows[0].id, by: "email" }; }
      if (!match) { const r = await client.query("SELECT id FROM employees WHERE rippling_name = $1", [row.name]); if (r.rows[0]) match = { id: r.rows[0].id, by: "name" }; }
      if (!match) { const r = await client.query("SELECT id FROM employees WHERE name ILIKE $1 ORDER BY active DESC, id LIMIT 1", [escapeLike(row.name)]); if (r.rows[0]) match = { id: r.rows[0].id, by: "name" }; }
      if (match) {
        const rn = RIPPLING_NAME_OVERRIDES[row.name] || null;
        await client.query(`UPDATE employees SET name=$1,email=$2,department=$3,manager=$4,slack_display_name=$5,slack_title=$6,avatar_url=$7,${rn ? "rippling_name=$9," : ""}updated_at=NOW() WHERE id=$8`, rn ? [...fields, match.id, rn] : [...fields, match.id]);
        counts[match.by]++;
      } else {
        const rn = RIPPLING_NAME_OVERRIDES[row.name] || row.name;
        await client.query(`INSERT INTO employees(name,email,department,manager,slack_display_name,slack_title,avatar_url,rippling_name)VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(rippling_name) DO UPDATE SET name=EXCLUDED.name,email=EXCLUDED.email,department=EXCLUDED.department,manager=EXCLUDED.manager,slack_display_name=EXCLUDED.slack_display_name,slack_title=EXCLUDED.slack_title,avatar_url=EXCLUDED.avatar_url,updated_at=NOW()`, [...fields, rn]);
        counts.inserted++;
        insertedNames.push(row.name);
      }
    }
    await client.query("COMMIT");
    await loadEmployeeMap(pool);
    refreshPermitflowNames();
    console.log(`[sync-roster] ${counts.email} by email, ${counts.name} by name, ${counts.inserted} new`);
    res.json({ ok: true, ...counts, insertedNames });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("[sync-roster] error:", e.message);
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

app.get("/api/admin/games", requireAuth, async (req, res) => {
  if (!isAdminEmail(req.user.email)) {
    return res.status(403).json({ error: "Forbidden" });
  }
  const { mode, date, limit = 200, offset = 0 } = req.query;
  const conditions = [];
  const params = [];
  if (mode) { params.push(mode); conditions.push(`g.mode = $${params.length}`); }
  if (date) { params.push(date); conditions.push(`g.date = $${params.length}`); }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  params.push(parseInt(limit, 10), parseInt(offset, 10));
  try {
    const { rows } = await pool.query(
      `SELECT
         g.id, g.date, g.mode, g.word, g.status,
         g.guess_count, g.duration_seconds, g.score,
         g.started_at, g.completed_at,
         COALESCE(u.name, 'Anonymous') AS player_name,
         u.email AS player_email, u.avatar_url AS player_avatar,
         COALESCE(
           json_agg(
             json_build_object('guess', gu.guess, 'result', gu.result, 'guessed_at', gu.guessed_at)
             ORDER BY gu.id
           ) FILTER (WHERE gu.id IS NOT NULL),
           '[]'
         ) AS guesses
       FROM games g
       LEFT JOIN users u ON u.id = g.user_id
       LEFT JOIN guesses gu ON gu.game_id = g.id
       ${where}
       GROUP BY g.id, u.name, u.email, u.avatar_url
       ORDER BY g.started_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    const { rows: countRows } = await pool.query(
      `SELECT COUNT(*) FROM games g ${where}`,
      params.slice(0, params.length - 2)
    );
    res.json({ games: rows, total: parseInt(countRows[0].count, 10) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/leaderboard/daily — today's leaderboard
app.get("/api/leaderboard/daily", async (req, res) => {
  const today = getETDate();
  try {
    const { rows } = await pool.query(
      `SELECT u.name, u.avatar_url, g.id AS game_id, g.guess_count, g.duration_seconds, g.status, g.score, g.word,
              COALESCE(json_agg(json_build_object('guess', gu.guess, 'result', gu.result) ORDER BY gu.id) FILTER (WHERE gu.id IS NOT NULL), '[]') AS guesses,
              e.name AS employee_full_name,
              COALESCE(e.slack_title, e.title) AS employee_title,
              e.department AS employee_department,
              e.tenure_months AS employee_tenure_months
       FROM games g
       JOIN users u ON u.id = g.user_id
       LEFT JOIN employees e ON e.email = u.email OR (e.email IS NULL AND e.name = u.name)
       LEFT JOIN guesses gu ON gu.game_id = g.id
       WHERE g.date = $1 AND g.mode = 'daily' AND g.status IN ('won', 'lost')
       GROUP BY u.name, u.avatar_url, g.id, g.guess_count, g.duration_seconds, g.status, g.word,
                e.name, e.slack_title, e.title, e.department, e.tenure_months
       ORDER BY g.score DESC, g.guess_count ASC, g.duration_seconds ASC
       LIMIT 50`,
      [today]
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/leaderboard/hall-of-fame — top 3 per week, oldest first
app.get("/api/leaderboard/hall-of-fame", async (req, res) => {
  try {
    // For each Mon–Fri week that has completed games, find the top scorer
    // week_start = the Monday of that week (ISO date string)
    const now = new Date();
    const todayET = getETDate(now);
    const fridayDailyClosed = isFridayDailyClosed(now);
    const { rows } = await pool.query(
      `WITH week_scores AS (
         SELECT
           u.name,
           u.avatar_url,
           (g.date - ((EXTRACT(DOW FROM g.date)::int + 6) % 7) * INTERVAL '1 day')::date AS week_start,
           COALESCE(SUM(g.score), 0) AS total_score,
           COUNT(*) FILTER (WHERE g.status = 'won') AS wins,
           COUNT(*) AS played,
           COALESCE(SUM(g.guess_count), 0) AS total_guesses,
           SUM(g.duration_seconds) AS total_duration_seconds
         FROM games g
         JOIN users u ON u.id = g.user_id
         WHERE g.mode = 'daily'
           AND g.status IN ('won', 'lost')
           AND EXTRACT(DOW FROM g.date) BETWEEN 1 AND 5
           AND g.date != ALL($2::date[])
         GROUP BY u.id, u.name, u.avatar_url, week_start
       ),
       week_meta AS (
         -- count distinct game days per week (to filter stubs)
         SELECT
           (g.date - ((EXTRACT(DOW FROM g.date)::int + 6) % 7) * INTERVAL '1 day')::date AS week_start,
           COUNT(DISTINCT g.date) AS days_in_week
         FROM games g
         WHERE g.mode = 'daily'
           AND g.status IN ('won', 'lost')
           AND EXTRACT(DOW FROM g.date) BETWEEN 1 AND 5
           AND g.date != ALL($2::date[])
         GROUP BY 1
       ),
       valid_weeks AS (
         -- only weeks whose Friday daily has closed AND at least 2 game days existed
         SELECT wm.week_start FROM week_meta wm
         WHERE wm.days_in_week >= 2
           AND ((wm.week_start + INTERVAL '4 days')::date < $1::date
             OR ((wm.week_start + INTERVAL '4 days')::date = $1::date AND $3::boolean))
       ),
       ranked AS (
         SELECT ws.*,
           ROW_NUMBER() OVER (PARTITION BY ws.week_start ORDER BY ws.total_score DESC, ws.total_guesses ASC, ws.total_duration_seconds ASC) AS rn
         FROM week_scores ws
         JOIN valid_weeks vw ON ws.week_start = vw.week_start
       )
       SELECT name, avatar_url, week_start, total_score, wins, played, total_guesses, rn
       FROM ranked
       WHERE rn <= 3
       ORDER BY week_start ASC, rn ASC`,
      [todayET, NFL_HOLIDAYS, fridayDailyClosed]
    );
    // Group by week, each week has gold/silver/bronze entries
    const weekMap = new Map();
    for (const r of rows) {
      const week_start = r.week_start instanceof Date
        ? r.week_start.toISOString().slice(0, 10)
        : String(r.week_start).slice(0, 10);
      if (!weekMap.has(week_start)) weekMap.set(week_start, { week_start, entries: [] });
      weekMap.get(week_start).entries.push({
        name: r.name,
        avatar_url: r.avatar_url,
        total_score: r.total_score,
        wins: r.wins,
        played: r.played,
        total_guesses: r.total_guesses,
        rank: Number(r.rn), // 1=gold, 2=silver, 3=bronze
      });
    }
    res.json([...weekMap.values()]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/leaderboard/medals — gold/silver/bronze counts per user across all completed weeks
app.get("/api/leaderboard/medals", async (req, res) => {
  try {
    const now = new Date();
    const todayET = getETDate(now);
    const fridayDailyClosed = isFridayDailyClosed(now);
    const { rows } = await pool.query(
      `WITH week_scores AS (
         SELECT
           u.id AS user_id,
           u.name,
           u.email,
           (g.date - ((EXTRACT(DOW FROM g.date)::int + 6) % 7) * INTERVAL '1 day')::date AS week_start,
           COALESCE(SUM(g.score), 0) AS total_score,
           COALESCE(SUM(g.guess_count), 0) AS total_guesses,
           SUM(g.duration_seconds) AS total_duration_seconds
         FROM games g
         JOIN users u ON u.id = g.user_id
         WHERE g.mode = 'daily'
           AND g.status IN ('won', 'lost')
           AND EXTRACT(DOW FROM g.date) BETWEEN 1 AND 5
           AND g.date != ALL($2::date[])
         GROUP BY u.id, u.name, u.email, week_start
       ),
       week_meta AS (
         SELECT
           (g.date - ((EXTRACT(DOW FROM g.date)::int + 6) % 7) * INTERVAL '1 day')::date AS week_start,
           COUNT(DISTINCT g.date) AS days_in_week
         FROM games g
         WHERE g.mode = 'daily'
           AND g.status IN ('won', 'lost')
           AND EXTRACT(DOW FROM g.date) BETWEEN 1 AND 5
           AND g.date != ALL($2::date[])
         GROUP BY 1
       ),
       valid_weeks AS (
         SELECT week_start FROM week_meta
         WHERE days_in_week >= 2
           AND ((week_start + INTERVAL '4 days')::date < $1::date
             OR ((week_start + INTERVAL '4 days')::date = $1::date AND $3::boolean))
       ),
       ranked AS (
         SELECT ws.user_id, ws.name, ws.email,
           ROW_NUMBER() OVER (PARTITION BY ws.week_start ORDER BY ws.total_score DESC, ws.total_guesses ASC, ws.total_duration_seconds ASC) AS rn
         FROM week_scores ws
         JOIN valid_weeks vw ON ws.week_start = vw.week_start
       )
       SELECT
         name, email,
         COUNT(*) FILTER (WHERE rn = 1) AS gold,
         COUNT(*) FILTER (WHERE rn = 2) AS silver,
         COUNT(*) FILTER (WHERE rn = 3) AS bronze
       FROM ranked
       GROUP BY user_id, name, email
       HAVING COUNT(*) FILTER (WHERE rn <= 3) > 0
       ORDER BY gold DESC, silver DESC, bronze DESC`,
      [todayET, NFL_HOLIDAYS, fridayDailyClosed]
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/leaderboard/alltime — all-time leaderboard
app.get("/api/leaderboard/alltime", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.name, u.avatar_url,
              COUNT(*) FILTER (WHERE g.status = 'won') AS wins,
              COUNT(*) FILTER (WHERE g.status = 'lost') AS losses,
              ROUND(AVG(g.guess_count) FILTER (WHERE g.status = 'won'), 1) AS avg_guesses,
              COUNT(*) AS total_games
       FROM games g JOIN users u ON u.id = g.user_id
       WHERE g.mode = 'daily' AND g.status IN ('won', 'lost')
         AND EXTRACT(DOW FROM g.date) BETWEEN 1 AND 5
         AND g.date != ALL($1::date[])
       GROUP BY u.id, u.name, u.avatar_url
       ORDER BY wins DESC, avg_guesses ASC
       LIMIT 50`,
      [NFL_HOLIDAYS]
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function getCurrentWeekBounds() {
  // Get Monday–Friday of current week in ET
  // All arithmetic done in UTC to avoid timezone shift when converting back via getETDate()
  const todayET = getETDate();
  const [ty, tm, td] = todayET.split("-").map(Number);
  const nowUTC = new Date(Date.UTC(ty, tm - 1, td));
  const day = nowUTC.getUTCDay(); // 0=Sun, 1=Mon...
  const mondayOffset = day === 0 ? -6 : 1 - day;
  const mondayUTC = new Date(Date.UTC(ty, tm - 1, td + mondayOffset));
  const fridayUTC = new Date(Date.UTC(ty, tm - 1, td + mondayOffset + 4));
  const mondayStr = mondayUTC.toISOString().slice(0, 10);
  const fridayStr = fridayUTC.toISOString().slice(0, 10);
  return { todayET, mondayStr, fridayStr };
}

async function getWeeklyLeaderboard(limit) {
  const { todayET, mondayStr, fridayStr } = getCurrentWeekBounds();
  const { rows } = await pool.query(
    `SELECT u.name, u.avatar_url,
            COALESCE(SUM(g.score), 0) AS total_score,
            COUNT(*) FILTER (WHERE g.status = 'won') AS wins,
            COUNT(*) AS played,
            COALESCE(SUM(g.guess_count), 0) AS total_guesses,
            SUM(g.duration_seconds) AS total_duration_seconds,
            e.name AS employee_full_name,
            COALESCE(e.slack_title, e.title) AS employee_title,
            e.department AS employee_department,
            e.tenure_months AS employee_tenure_months
     FROM games g
     JOIN users u ON u.id = g.user_id
     LEFT JOIN employees e ON e.email = u.email OR (e.email IS NULL AND e.name = u.name)
     WHERE g.mode = 'daily'
       AND g.date >= $1 AND g.date <= $2
       AND g.status IN ('won', 'lost')
       AND g.date != ALL($3::date[])
     GROUP BY u.id, u.name, u.avatar_url, e.name, e.slack_title, e.title, e.department, e.tenure_months
     ORDER BY total_score DESC, total_guesses ASC, total_duration_seconds ASC
     LIMIT $4`,
    [mondayStr, fridayStr, NFL_HOLIDAYS, limit]
  );
  return { todayET, mondayStr, fridayStr, rows };
}

// GET /api/leaderboard/weekly — Mon–Fri current week, ranked by total score
app.get("/api/leaderboard/weekly", async (req, res) => {
  try {
    const { rows } = await getWeeklyLeaderboard(50);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/leaderboard/weekly/top3 — public, bot-friendly current-week podium
app.get("/api/leaderboard/weekly/top3", async (req, res) => {
  try {
    const { todayET, mondayStr, fridayStr, rows } = await getWeeklyLeaderboard(3);
    res.json({
      weekStart: mondayStr,
      weekEnd: fridayStr,
      asOf: todayET,
      leaders: rows.map((row, index) => ({
        rank: index + 1,
        name: row.name,
        totalScore: Number(row.total_score),
        wins: Number(row.wins),
        played: Number(row.played),
      })),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/stats/weekly-history — user's position in each past completed week
app.get("/api/stats/weekly-history", requireAuth, async (req, res) => {
  try {
    const now = new Date();
    const todayET = getETDate(now);
    const fridayDailyClosed = isFridayDailyClosed(now);
    const { rows } = await pool.query(
      `WITH week_scores AS (
         SELECT
           u.id AS user_id,
           u.name,
           u.avatar_url,
           (g.date - ((EXTRACT(DOW FROM g.date)::int + 6) % 7) * INTERVAL '1 day')::date AS week_start,
           COALESCE(SUM(g.score), 0) AS total_score,
           COUNT(*) FILTER (WHERE g.status = 'won') AS wins,
           COUNT(*) AS played,
           COALESCE(SUM(g.guess_count), 0) AS total_guesses,
           SUM(g.duration_seconds) AS total_duration_seconds
         FROM games g
         JOIN users u ON u.id = g.user_id
         WHERE g.mode = 'daily'
           AND g.status IN ('won', 'lost')
           AND EXTRACT(DOW FROM g.date) BETWEEN 1 AND 5
           AND g.date != ALL($3::date[])
         GROUP BY u.id, u.name, u.avatar_url, week_start
       ),
       week_meta AS (
         SELECT
           (g.date - ((EXTRACT(DOW FROM g.date)::int + 6) % 7) * INTERVAL '1 day')::date AS week_start,
           COUNT(DISTINCT g.date) AS days_in_week
         FROM games g
         WHERE g.mode = 'daily'
           AND g.status IN ('won', 'lost')
           AND EXTRACT(DOW FROM g.date) BETWEEN 1 AND 5
           AND g.date != ALL($3::date[])
         GROUP BY 1
       ),
       valid_weeks AS (
         SELECT week_start FROM week_meta
         WHERE days_in_week >= 2
           AND ((week_start + INTERVAL '4 days')::date < $2::date
             OR ((week_start + INTERVAL '4 days')::date = $2::date AND $4::boolean))
       ),
       ranked AS (
         SELECT ws.*,
           RANK() OVER (PARTITION BY ws.week_start ORDER BY ws.total_score DESC, ws.total_guesses ASC, ws.total_duration_seconds ASC) AS rank,
           COUNT(*) OVER (PARTITION BY ws.week_start) AS total_players
         FROM week_scores ws
         JOIN valid_weeks vw ON ws.week_start = vw.week_start
       )
       SELECT week_start, name, avatar_url, total_score, wins, played, total_guesses, rank, total_players
       FROM ranked
       WHERE user_id = $1
       ORDER BY week_start ASC`,
      [req.user.id, todayET, NFL_HOLIDAYS, fridayDailyClosed]
    );
    res.json(rows.map(r => ({
      ...r,
      week_start: r.week_start instanceof Date
        ? r.week_start.toISOString().slice(0, 10)
        : String(r.week_start).slice(0, 10),
    })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/stats — personal stats for logged-in user
app.get("/api/stats", requireAuth, async (req, res) => {
  const mode = req.query.mode === "practice" ? "practice" : "daily";
  try {
    const { rows } = await pool.query(
      `SELECT
         COUNT(*) AS total_games,
         COUNT(*) FILTER (WHERE status = 'won') AS wins,
         COUNT(*) FILTER (WHERE status = 'lost') AS losses,
         ROUND(AVG(guess_count) FILTER (WHERE status = 'won'), 1) AS avg_guesses
       FROM games WHERE user_id = $1 AND mode = $2`,
      [req.user.id, mode]
    );

    // Guess distribution (1–8)
    const { rows: dist } = await pool.query(
      `SELECT guess_count, COUNT(*) AS count
       FROM games WHERE user_id = $1 AND status = 'won' AND mode = $2
       GROUP BY guess_count ORDER BY guess_count`,
      [req.user.id, mode]
    );

    // Streak: only meaningful for daily mode
    const { rows: winDays } = await pool.query(
      `SELECT DISTINCT date FROM games
       WHERE user_id = $1 AND status = 'won' AND mode = $2
       ORDER BY date DESC`,
      [req.user.id, mode]
    );

    let currentStreak = 0, maxStreak = 0, streak = 0;
    const today = getETDate();
    const [ety, etm, etd] = today.split("-").map(Number);
    const yDate = new Date(ety, etm - 1, etd - 1);
    const yesterday = getETDate(yDate);

    if (winDays.length > 0) {
      const dates = winDays.map(r => r.date.toISOString?.().slice(0, 10) ?? r.date);
      // Current streak
      let prev = null;
      for (let i = 0; i < dates.length; i++) {
        const d = dates[i];
        if (i === 0) {
          if (d !== today && d !== yesterday) break; // streak broken
          streak = 1;
        } else {
          const prevDate = new Date(prev);
          const curDate = new Date(d);
          const diffDays = Math.round((prevDate - curDate) / 86400000);
          if (diffDays === 1) { streak++; }
          else break;
        }
        prev = d;
      }
      currentStreak = streak;

      // Max streak
      streak = 1;
      for (let i = 1; i < dates.length; i++) {
        const prevDate = new Date(dates[i - 1]);
        const curDate = new Date(dates[i]);
        const diffDays = Math.round((prevDate - curDate) / 86400000);
        if (diffDays === 1) { streak++; }
        else { maxStreak = Math.max(maxStreak, streak); streak = 1; }
      }
      maxStreak = Math.max(maxStreak, streak);
    }

    const total = parseInt(rows[0].total_games);
    const wins = parseInt(rows[0].wins);
    res.json({
      played: total,
      wins,
      winPct: total > 0 ? Math.round((wins / total) * 100) : 0,
      currentStreak,
      maxStreak,
      avgGuesses: rows[0].avg_guesses,
      distribution: dist,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Serve built React client in production
const clientBuild = path.join(__dirname, "../client/dist");
if (fs.existsSync(clientBuild)) {
  app.use(express.static(clientBuild));
  app.get("/*splat", (req, res) => {
    res.sendFile(path.join(clientBuild, "index.html"));
  });
}

const PORT = process.env.PORT || 3001;

// Run DB migrations and load the employee roster before accepting requests
(async () => {
  try {
    await migrate();
  } catch (e) {
    console.error(e);
  }
  await loadEmployeeMap(pool);
  refreshPermitflowNames();
  app.listen(PORT, () => console.log(`Wordle server running on port ${PORT}`));
})();
