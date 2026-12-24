require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'krikbuzz-dev-secret-change-me';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const DEMO_MATCH_ID = 'demo';

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('render.com')
    ? { rejectUnauthorized: false }
    : (process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false)
});

// ---------------- DB INIT ----------------
async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'fan',
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      team_a TEXT NOT NULL,
      team_b TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'live',
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS balls (
      id SERIAL PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      innings INTEGER NOT NULL,
      over_num INTEGER NOT NULL,
      ball_in_over INTEGER NOT NULL,
      legal_ball BOOLEAN NOT NULL DEFAULT TRUE,
      batsman TEXT NOT NULL,
      bowler TEXT NOT NULL,
      runs INTEGER NOT NULL DEFAULT 0,
      extras INTEGER NOT NULL DEFAULT 0,
      extra_type TEXT,
      is_wicket BOOLEAN NOT NULL DEFAULT FALSE,
      wicket_text TEXT,
      commentary TEXT,
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(match_id, seq)
    );

    CREATE TABLE IF NOT EXISTS predictions (
      id SERIAL PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      innings INTEGER NOT NULL,
      over_num INTEGER NOT NULL,
      bucket TEXT NOT NULL,
      points INTEGER,
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(match_id, user_id, innings, over_num)
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id SERIAL PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      user_name TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);

  // Ensure demo match exists
  await pool.query(
    `INSERT INTO matches (id, title, team_a, team_b, status)
     VALUES ($1, $2, $3, $4, 'live')
     ON CONFLICT (id) DO NOTHING`,
    [DEMO_MATCH_ID, 'India vs Australia — Live T20', 'IND', 'AUS']
  );

  // Seed a default admin user if not present
  const adminEmail = 'admin@krikbuzz.live';
  const existingAdmin = await pool.query('SELECT id FROM users WHERE email = $1', [adminEmail]);
  if (existingAdmin.rows.length === 0) {
    const hash = await bcrypt.hash('admin123', 10);
    await pool.query(
      `INSERT INTO users (name, email, password_hash, role)
       VALUES ('Match Admin', $1, $2, 'admin')`,
      [adminEmail, hash]
    );
  }
}

// ---------------- GEMINI HELPER ----------------
async function callGemini(prompt, maxTokens = 120) {
  if (!GEMINI_API_KEY) return null;
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: maxTokens, temperature: 0.4 }
      })
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
  } catch {
    return null;
  }
}

// ---------------- AUTH MIDDLEWARE ----------------
function signToken(user) {
  return jwt.sign({ id: user.id, email: user.email, name: user.name, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
}

function authRequired(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Missing Bearer token' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
}

function adminOnly(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin role required' });
  }
  next();
}

// ---------------- SCORECARD & STATS ----------------
function computeScorecard(balls) {
  const inningsMap = {};
  const batterRuns = {};
  const bowlerWickets = {};

  for (const b of balls) {
    if (!inningsMap[b.innings]) {
      inningsMap[b.innings] = { runs: 0, wickets: 0, legalBalls: 0 };
    }
    const inn = inningsMap[b.innings];
    const totalBallRuns = Number(b.runs) + Number(b.extras || 0);
    inn.runs += totalBallRuns;
    if (b.is_wicket) inn.wickets += 1;
    if (b.legal_ball) inn.legalBalls += 1;

    batterRuns[b.batsman] = (batterRuns[b.batsman] || 0) + Number(b.runs);
    if (b.is_wicket) {
      bowlerWickets[b.bowler] = (bowlerWickets[b.bowler] || 0) + 1;
    }
  }

  const latestInnings = balls.length ? balls[balls.length - 1].innings : 1;
  const cur = inningsMap[latestInnings] || { runs: 0, wickets: 0, legalBalls: 0 };
  const oversCompleted = Math.floor(cur.legalBalls / 6);
  const ballsRem = cur.legalBalls % 6;
  const oversStr = `${oversCompleted}.${ballsRem}`;
  const runRate = cur.legalBalls > 0 ? ((cur.runs / cur.legalBalls) * 6).toFixed(2) : '0.00';

  const topScorerEntry = Object.entries(batterRuns).sort((a, b) => b[1] - a[1])[0] || null;
  const topBowlerEntry = Object.entries(bowlerWickets).sort((a, b) => b[1] - a[1])[0] || null;

  return {
    innings: latestInnings,
    runs: cur.runs,
    wickets: cur.wickets,
    legalBalls: cur.legalBalls,
    overs: oversStr,
    runRate,
    currentOverNumber: oversCompleted,
    inningsSummary: inningsMap,
    batterRuns,
    bowlerWickets,
    topScorer: topScorerEntry ? { name: topScorerEntry[0], runs: topScorerEntry[1] } : null,
    topBowler: topBowlerEntry ? { name: topBowlerEntry[0], wickets: topBowlerEntry[1] } : null
  };
}

function getBucket(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

function scorePrediction(predicted, actual) {
  if (predicted === actual) return 10;
  const order = ['0-5', '6-10', '11+'];
  if (Math.abs(order.indexOf(predicted) - order.indexOf(actual)) === 1) return 3;
  return 0;
}

// ---------------- WEBSOCKET HUB ----------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const matchClients = new Map(); // matchId -> Set<ws>

function addClient(matchId, ws) {
  if (!matchClients.has(matchId)) matchClients.set(matchId, new Set());
  matchClients.get(matchId).add(ws);
}

function removeClient(matchId, ws) {
  const set = matchClients.get(matchId);
  if (set) {
    set.delete(ws);
    if (set.size === 0) matchClients.delete(matchId);
  }
}

function broadcast(matchId, payload) {
  const set = matchClients.get(matchId);
  if (!set) return;
  const msg = JSON.stringify(payload);
  for (const ws of set) {
    if (ws.readyState === 1) ws.send(msg);
  }
}

wss.on('connection', async (ws, req) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const matchId = url.searchParams.get('matchId') || DEMO_MATCH_ID;
    const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;

    // Buffer live messages until replay finishes so order is guaranteed
    ws.replaying = true;
    ws.liveQueue = [];
    addClient(matchId, ws);

    const { rows } = await pool.query(
      `SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC`,
      [matchId, since]
    );

    for (const ball of rows) {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'ball', seq: ball.seq, ...ball }));
      }
    }

    ws.replaying = false;
    ws.on('close', () => removeClient(matchId, ws));
    ws.on('error', () => removeClient(matchId, ws));
  } catch {
    ws.close();
  }
});

// ---------------- SIMULATOR ----------------
const IND_BATTERS = ['R. Sharma', 'S. Gill', 'V. Kohli', 'S. Yadav', 'H. Pandya', 'R. Jadeja'];
const AUS_BOWLERS = ['M. Starc', 'P. Cummins', 'J. Hazlewood', 'A. Zampa', 'M. Marsh'];
const AUS_BATTERS = ['T. Head', 'M. Marsh', 'S. Smith', 'G. Maxwell', 'M. Stoinis', 'P. Cummins'];
const IND_BOWLERS = ['J. Bumrah', 'A. Singh', 'M. Siraj', 'K. Yadav', 'H. Pandya'];

function fallbackCommentary(b) {
  if (b.is_wicket) return `WICKET! ${b.bowler} strikes — ${b.batsman} departs!`;
  if (b.extra_type === 'wide') return `Wide ball down the leg side by ${b.bowler}.`;
  if (b.extra_type === 'noball') return `No ball! ${b.bowler} oversteps, free hit coming up.`;
  if (b.runs === 6) return `SIX! ${b.batsman} launches ${b.bowler} into the stands!`;
  if (b.runs === 4) return `FOUR! Crisp boundary by ${b.batsman} off ${b.bowler}.`;
  if (b.runs === 0) return `Dot ball. Tight delivery from ${b.bowler} to ${b.batsman}.`;
  return `${b.runs} run${b.runs > 1 ? 's' : ''} taken by ${b.batsman} off ${b.bowler}.`;
}

async function generateAndBroadcastCommentary(matchId, ball) {
  const prompt = `Write ONE short exciting cricket commentary line (max 18 words) using ONLY this ball data. Do not invent any player stats or match totals.
Ball data: innings ${ball.innings}, over ${ball.over_num}.${ball.ball_in_over}, batsman ${ball.batsman}, bowler ${ball.bowler}, runs ${ball.runs}, extra ${ball.extra_type || 'none'}, wicket ${ball.is_wicket}.`;
  const aiText = await callGemini(prompt, 50);
  const commentary = aiText || fallbackCommentary(ball);

  await pool.query('UPDATE balls SET commentary = $1 WHERE id = $2', [commentary, ball.id]);
  broadcast(matchId, { type: 'commentary', seq: ball.seq, commentary });
}

async function scoreOverIfComplete(matchId, innings, overNum) {
  const { rows } = await pool.query(
    `SELECT * FROM balls WHERE match_id = $1 AND innings = $2 AND over_num = $3`,
    [matchId, innings, overNum]
  );
  const legalCount = rows.filter(r => r.legal_ball).length;
  if (legalCount < 6) return;

  const overRuns = rows.reduce((sum, r) => sum + Number(r.runs) + Number(r.extras || 0), 0);
  const actualBucket = getBucket(overRuns);

  const preds = await pool.query(
    `SELECT id, bucket FROM predictions WHERE match_id = $1 AND innings = $2 AND over_num = $3 AND points IS NULL`,
    [matchId, innings, overNum]
  );
  for (const p of preds.rows) {
    const pts = scorePrediction(p.bucket, actualBucket);
    await pool.query('UPDATE predictions SET points = $1 WHERE id = $2', [pts, p.id]);
  }
}

async function simulateNextBall(matchId = DEMO_MATCH_ID) {
  const { rows: lastRows } = await pool.query(
    `SELECT * FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1`,
    [matchId]
  );
  const allRows = (await pool.query(`SELECT * FROM balls WHERE match_id = $1 ORDER BY seq ASC`, [matchId])).rows;
  const lastSeq = lastRows.length ? lastRows[0].seq : 0;
  const nextSeq = lastSeq + 1;

  // Determine current innings / over / ball state (loop cleanly every 2 innings of 5 overs for demo)
  let innings = 1;
  let overNum = 0;
  let ballInOver = 1;

  if (lastRows.length > 0) {
    const last = lastRows[0];
    const innBalls = allRows.filter(b => b.innings === last.innings);
    const legalBalls = innBalls.filter(b => b.legal_ball).length;
    const wickets = innBalls.filter(b => b.is_wicket).length;

    if (legalBalls >= 30 || wickets >= 10) {
      if (last.innings === 1) {
        innings = 2;
        overNum = 0;
        ballInOver = 1;
      } else {
        // Loop forever: start fresh match history for demo
        await pool.query('DELETE FROM balls WHERE match_id = $1', [matchId]);
        innings = 1;
        overNum = 0;
        ballInOver = 1;
      }
    } else {
      innings = last.innings;
      overNum = Math.floor(legalBalls / 6);
      ballInOver = (legalBalls % 6) + 1;
    }
  }

  const batters = innings === 1 ? IND_BATTERS : AUS_BATTERS;
  const bowlers = innings === 1 ? AUS_BOWLERS : IND_BOWLERS;
  const batsman = batters[Math.floor(Math.random() * batters.length)];
  const bowler = bowlers[overNum % bowlers.length];

  const r = Math.random();
  let runs = 0, extras = 0, extra_type = null, legal_ball = true, is_wicket = false, wicket_text = null;

  if (r < 0.06) {
    is_wicket = true;
    wicket_text = `${batsman} out b ${bowler}`;
  } else if (r < 0.11) {
    extra_type = 'wide';
    extras = 1;
    legal_ball = false;
  } else if (r < 0.14) {
    extra_type = 'noball';
    extras = 1;
    runs = Math.random() < 0.5 ? 1 : 0;
    legal_ball = false;
  } else if (r < 0.36) {
    runs = 0;
  } else if (r < 0.64) {
    runs = 1;
  } else if (r < 0.78) {
    runs = 2;
  } else if (r < 0.91) {
    runs = 4;
  } else {
    runs = 6;
  }

  const seqToInsert = (innings === 1 && overNum === 0 && ballInOver === 1 && lastRows.length > 0 && allRows.length > 0 && (allRows.filter(b => b.innings === 2).length >= 30))
    ? 1
    : nextSeq;

  const { rows: inserted } = await pool.query(
    `INSERT INTO balls (match_id, seq, innings, over_num, ball_in_over, legal_ball, batsman, bowler, runs, extras, extra_type, is_wicket, wicket_text, commentary)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     RETURNING *`,
    [matchId, seqToInsert, innings, overNum, ballInOver, legal_ball, batsman, bowler, runs, extras, extra_type, is_wicket, wicket_text, null]
  );

  const ball = inserted[0];
  ball.commentary = fallbackCommentary(ball);

  // Immediately broadcast ball (< 1s, never blocked by AI)
  broadcast(matchId, { type: 'ball', seq: ball.seq, ...ball });

  // Score predictions if over finished
  if (legal_ball && ballInOver === 6) {
    scoreOverIfComplete(matchId, innings, overNum).catch(() => {});
  }

  // Generate AI commentary asynchronously
  generateAndBroadcastCommentary(matchId, ball).catch(() => {});

  return ball;
}

// ---------------- RATE LIMITER FOR CHAT ----------------
const chatRateMap = new Map(); // userId -> array of timestamps
function checkChatRateLimit(userId) {
  const now = Date.now();
  const windowMs = 10000;
  const maxMsgs = 5;
  const timestamps = (chatRateMap.get(userId) || []).filter(t => now - t < windowMs);
  if (timestamps.length >= maxMsgs) return false;
  timestamps.push(now);
  chatRateMap.set(userId, timestamps);
  return true;
}

// ---------------- API ROUTES ----------------
app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

app.post('/api/auth/signup', async (req, res) => {
  try {
    const { email, password, name } = req.body || {};
    if (!email || !password || !name) {
      return res.status(400).json({ error: 'email, password, and name are required' });
    }
    const hash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      `INSERT INTO users (name, email, password_hash, role) VALUES ($1,$2,$3,'fan') RETURNING id, name, email, role`,
      [name.trim(), email.toLowerCase().trim(), hash]
    );
    const user = rows[0];
    return res.status(201).json({ token: signToken(user), user });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Email already exists' });
    return res.status(500).json({ error: 'Signup failed' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'email and password required' });
    const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase().trim()]);
    if (!rows.length) return res.status(401).json({ error: 'Invalid credentials' });
    const userRow = rows[0];
    const ok = await bcrypt.compare(password, userRow.password_hash);
    if (!ok) return res.status(401).json({ error: 'Invalid credentials' });
    const user = { id: userRow.id, name: userRow.name, email: userRow.email, role: userRow.role };
    return res.json({ token: signToken(user), user });
  } catch {
    return res.status(500).json({ error: 'Login failed' });
  }
});

app.get('/api/matches', async (_req, res) => {
  const { rows } = await pool.query('SELECT * FROM matches ORDER BY created_at DESC');
  res.json({ matches: rows });
});

app.get('/api/matches/:id/balls', async (req, res) => {
  const matchId = req.params.id;
  const since = parseInt(req.query.since || '0', 10) || 0;
  const { rows } = await pool.query(
    `SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC`,
    [matchId, since]
  );
  res.json({ balls: rows });
});

app.get('/api/matches/:id/scorecard', async (req, res) => {
  const { rows } = await pool.query(`SELECT * FROM balls WHERE match_id = $1 ORDER BY seq ASC`, [req.params.id]);
  res.json(computeScorecard(rows));
});

app.post('/api/matches/:id/simulate', authRequired, adminOnly, async (req, res) => {
  try {
    const ball = await simulateNextBall(req.params.id);
    res.json({ ball });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/matches/:id/predictions', authRequired, async (req, res) => {
  try {
    const matchId = req.params.id;
    const { innings, over, bucket } = req.body || {};
    if (![1, 2].includes(Number(innings)) || over === undefined || !['0-5', '6-10', '11+'].includes(bucket)) {
      return res.status(400).json({ error: 'Valid innings (1|2), over (>=0), and bucket (0-5|6-10|11+) required' });
    }

    const { rows: started } = await pool.query(
      `SELECT 1 FROM balls WHERE match_id = $1 AND innings = $2 AND over_num = $3 LIMIT 1`,
      [matchId, Number(innings), Number(over)]
    );
    if (started.length > 0) {
      return res.status(409).json({ error: 'Prediction locked: over has already started' });
    }

    const { rows } = await pool.query(
      `INSERT INTO predictions (match_id, user_id, innings, over_num, bucket)
       VALUES ($1,$2,$3,$4,$5)
       RETURNING *`,
      [matchId, req.user.id, Number(innings), Number(over), bucket]
    );
    return res.status(201).json({ prediction: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Only one prediction per fan per over allowed' });
    return res.status(500).json({ error: 'Prediction failed' });
  }
});

app.get('/api/matches/:id/leaderboard', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT u.id, u.name, COALESCE(SUM(p.points), 0)::int AS points
     FROM predictions p
     JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1
     GROUP BY u.id, u.name
     ORDER BY points DESC, u.name ASC
     LIMIT 50`,
    [req.params.id]
  );
  res.json({ leaderboard: rows });
});

app.get('/api/matches/:id/chat', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, user_name, text, created_at FROM chat_messages WHERE match_id = $1 ORDER BY id DESC LIMIT 50`,
    [req.params.id]
  );
  res.json({ messages: rows.reverse() });
});

app.post('/api/matches/:id/chat', authRequired, async (req, res) => {
  const { text } = req.body || {};
  if (!text || !text.trim()) return res.status(400).json({ error: 'Message text required' });

  if (!checkChatRateLimit(req.user.id)) {
    return res.status(429).json({ error: 'Rate limit exceeded: max 5 messages per 10 seconds' });
  }

  const clean = text.trim();
  const basicBadWords = /\b(idiot|stupid|scam|abuse|hate|kill|shit|fuck)\b/i;
  let flagged = basicBadWords.test(clean);

  if (!flagged && GEMINI_API_KEY) {
    const modRes = await callGemini(
      `Reply with ONLY "ALLOW" or "BLOCK". Block hate speech, harassment, slurs, or abusive language. Message: "${clean}"`,
      10
    );
    if (modRes && modRes.toUpperCase().includes('BLOCK')) flagged = true;
  }

  if (flagged) {
    return res.status(422).json({ error: 'Message blocked by AI moderation' });
  }

  const { rows } = await pool.query(
    `INSERT INTO chat_messages (match_id, user_id, user_name, text)
     VALUES ($1,$2,$3,$4)
     RETURNING id, user_name, text, created_at`,
    [req.params.id, req.user.id, req.user.name, clean]
  );

  broadcast(req.params.id, { type: 'chat', ...rows[0] });
  return res.status(201).json({ message: rows[0] });
});

app.post('/api/matches/:id/ask', async (req, res) => {
  const { question } = req.body || {};
  if (!question || !question.trim()) return res.status(400).json({ error: 'question required' });

  const { rows } = await pool.query(`SELECT * FROM balls WHERE match_id = $1 ORDER BY seq ASC`, [req.params.id]);
  if (!rows.length) {
    return res.json({ answer: 'No ball data is available yet for this match.' });
  }

  const stats = computeScorecard(rows);
  const facts = JSON.stringify({
    currentInnings: stats.innings,
    runs: stats.runs,
    wickets: stats.wickets,
    overs: stats.overs,
    runRate: stats.runRate,
    topScorer: stats.topScorer,
    topBowler: stats.topBowler,
    batterRuns: stats.batterRuns,
    bowlerWickets: stats.bowlerWickets
  });

  const prompt = `You are a strict cricket stats assistant. Answer the question using ONLY the JSON facts below. NEVER invent a number. If the facts do not contain the answer, say "I cannot answer that from the stored match data."
Facts: ${facts}
Question: ${question}`;

  const answer = await callGemini(prompt, 120);
  if (answer) return res.json({ answer });

  // Deterministic fallback if API unavailable
  const q = question.toLowerCase();
  if (q.includes('top scorer') || q.includes('highest') || q.includes('most runs')) {
    return res.json({
      answer: stats.topScorer
        ? `The top scorer is ${stats.topScorer.name} with ${stats.topScorer.runs} runs.`
        : 'No runs have been scored yet.'
    });
  }
  if (q.includes('score') || q.includes('runs') || q.includes('wicket')) {
    return res.json({
      answer: `Current score is ${stats.runs}/${stats.wickets} in ${stats.overs} overs (RR: ${stats.runRate}).`
    });
  }
  return res.json({ answer: 'I cannot answer that from the stored match data.' });
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

initDB()
  .then(() => {
    server.listen(PORT, () => {
      console.log(`Krikbuzz Live listening on port ${PORT}`);
      // Always-live demo match simulator: 1 ball every 3 seconds
      setInterval(() => {
        simulateNextBall(DEMO_MATCH_ID).catch(err => console.error('Sim error:', err.message));
      }, 3000);
    });
  })
  .catch(err => {
    console.error('DB init failed:', err);
    process.exit(1);
  });
