import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import { WebSocketServer, WebSocket } from "ws";
import { createServer } from "http";
import dotenv from "dotenv";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CACHE_FILE = path.join(process.cwd(), 'matches_cache.json');

async function startServer() {
  const app = express();
  const httpServer = createServer(app);
  const PORT = 3000;

  app.use(express.json());

  // WebSocket Server
  const wss = new WebSocketServer({ server: httpServer, path: '/ws-api' });
  const clients = new Map<WebSocket, Set<string>>();

  wss.on('connection', (ws) => {
    console.log('New WebSocket connection');
    clients.set(ws, new Set());

    ws.on('message', (message) => {
      try {
        const data = JSON.parse(message.toString());
        
        if (data.type === 'SUBSCRIBE') {
          const matchIds = data.matchIds || [];
          clients.set(ws, new Set(matchIds));
          console.log(`Client subscribed to ${matchIds.length} matches`);
        }

        if (data.type === 'MATCH_EVENT') {
          const { matchId, event, details } = data;
          console.log(`Match Event: ${matchId} - ${event}`);
          
          wss.clients.forEach((client) => {
            if (client.readyState === WebSocket.OPEN) {
              const subscriptions = clients.get(client);
              if (subscriptions?.has(matchId)) {
                client.send(JSON.stringify({ type: 'NOTIFICATION', matchId, event, details }));
              }
            }
          });
        }
      } catch (e) {
        console.error('WS Message error:', e);
      }
    });

    ws.on('close', () => {
      clients.delete(ws);
      console.log('WebSocket connection closed');
    });
  });

  // Load cache from file on startup
  let cachedMatches: any[] = [];
  let lastFetchDate: string | null = null;
  let lastUpdateTime: string | null = null;

  if (fs.existsSync(CACHE_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
      cachedMatches = data.matches || [];
      lastFetchDate = data.date || null;
      lastUpdateTime = data.updatedAt || null;
      console.log(`Loaded ${cachedMatches.length} matches from persistent cache`);
    } catch (e) {
      console.error("Failed to load cache file:", e);
    }
  }

  // Health check
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  // Helper: generate pseudo-random odds from match ID
  const generateOdds = (id: number) => {
    const seed = id % 100;
    const home = 1.1 + (seed / 20);
    const away = 1.1 + ((100 - seed) / 20);
    const draw = 2.5 + ((seed % 30) / 10);
    return {
      home: Number(home.toFixed(2)),
      draw: Number(draw.toFixed(2)),
      away: Number(away.toFixed(2))
    };
  };

  // ─── DATA SOURCE 1: SportAPI ───────────────────────────────────────
  async function fetchFromSportAPI(): Promise<any[]> {
    const today = new Date().toISOString().split('T')[0];
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const sportApiKey = process.env.SPORTAPI_KEY || 'sk_live_66d682e5d99b0128981ab459d4062d04f13f1cc9';

    const fetchDate = async (date: string) => {
      const response = await fetch(`https://sportapi.ai/api/fixtures/date/${date}`, {
        headers: {
          'Authorization': `Bearer ${sportApiKey}`,
          'Accept': 'application/json'
        }
      });
      if (!response.ok) return [];
      const data = await response.json();
      return Array.isArray(data.data) ? data.data : [];
    };

    const [todayData, tomorrowData] = await Promise.all([
      fetchDate(today),
      fetchDate(tomorrow)
    ]);

    const rawData = [...todayData, ...tomorrowData];
    if (!Array.isArray(rawData)) return [];

    return rawData.map((item: any) => {
      const matchId = item.id || Math.floor(Math.random() * 1000000);
      const odds = item.odds || generateOdds(matchId);
      const totalImpliedProb = (1 / odds.home) + (1 / odds.draw) + (1 / odds.away);
      const winProbabilities = {
        home: Math.round(((1 / odds.home) / totalImpliedProb) * 100),
        draw: Math.round(((1 / odds.draw) / totalImpliedProb) * 100),
        away: Math.round(((1 / odds.away) / totalImpliedProb) * 100)
      };

      return {
        id: String(matchId),
        homeTeam: item.home_team || 'Unknown',
        awayTeam: item.away_team || 'Unknown',
        time: item.datetime ? new Date(item.datetime).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' }) : '00:00',
        isoDate: item.datetime ? new Date(item.datetime).toISOString() : new Date().toISOString(),
        league: item.league_name || 'Unknown League',
        score: (item.status === 'FT' || item.status === 'LIVE' || item.status === 'HT') ? `${item.home_score || 0}-${item.away_score || 0}` : undefined,
        minute: item.status === 'LIVE' ? `${item.minute || 0}'` : undefined,
        source: 'SportAPI',
        confidence: 100,
        odds,
        winProbabilities
      };
    });
  }

  // ─── DATA SOURCE 2: Gemini AI Search (Google Search Grounding) ────
  async function fetchFromGeminiSearch(): Promise<any[]> {
    const geminiApiKey = process.env.GEMINI_API_KEY;
    if (!geminiApiKey) {
      console.warn("GEMINI_API_KEY not set, skipping Gemini search fallback");
      return [];
    }

    const { GoogleGenAI } = await import("@google/genai");
    const ai = new GoogleGenAI({ apiKey: geminiApiKey });

    const now = new Date();
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const dateStr = now.toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', year: 'numeric', weekday: 'long' });
    const tomorrowStr = tomorrow.toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', year: 'numeric', weekday: 'long' });
    const timeStr = now.toLocaleTimeString('tr-TR');

    const prompt = `Bugün (${dateStr}) ve Yarın (${tomorrowStr}) oynanacak/oynanan futbol maçlarını bul.
Şu kaynaklardan bak:
- mackolik.com/canli-sonuclar
- sofascore.com
- flashscore.com

Şu anki yerel saat: ${timeStr}.

KURALLAR:
- Sadece CANLI veya henüz BAŞLAMAMIŞ maçları getir. Bitmiş maçları getirme.
- La Liga, Eredivisie, Premier League, Serie A, Bundesliga, Süper Lig, Ligue 1, UEFA, hazırlık maçları gibi TÜM ligleri dahil et.
- Gerçek maçlar olsun, hayali maç uydurma.
- Her maçın gerçek saatini yaz.
- CANLI maçlarda güncel skoru ve dakikayı ekle.

JSON dizisi döndür. Her eleman şu alanları içersin:
{
  "id": "benzersiz_numara",
  "homeTeam": "Ev sahibi takım",
  "awayTeam": "Deplasman takımı",
  "time": "HH:MM",
  "isoDate": "ISO 8601 tarih",
  "league": "Lig adı",
  "score": "skor (canli ise)",
  "minute": "dakika (canli ise)",
  "source": "Gemini Search",
  "confidence": 85,
  "odds": { "home": 1.5, "draw": 3.5, "away": 5.0 },
  "winProbabilities": { "home": 55, "draw": 25, "away": 20 }
}`;

    try {
      console.log("Fetching matches via Gemini AI Search...");
      const response = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: prompt,
        config: {
          systemInstruction: "Sen profesyonel bir canlı skor ve spor veri sağlayıcısısın. Google Search kullanarak CANLI maçların skorlarını ve dakikalarını anlık bulursun. Sadece JSON döndür.",
          tools: [{ googleSearch: {} }],
          responseMimeType: "application/json",
        },
      });

      const text = response.text;
      if (!text) return [];
      const jsonStr = text.replace(/```json|```/g, "").trim();
      const rawMatches = JSON.parse(jsonStr);
      
      if (!Array.isArray(rawMatches)) return [];

      return rawMatches.map((m: any) => ({
        id: m.id || String(Math.floor(Math.random() * 9000000) + 1000000),
        homeTeam: m.homeTeam || 'Unknown',
        awayTeam: m.awayTeam || 'Unknown',
        time: m.time || '00:00',
        isoDate: m.isoDate || new Date().toISOString(),
        league: m.league || 'Unknown League',
        score: m.score || undefined,
        minute: m.minute || undefined,
        source: 'Gemini Search',
        confidence: m.confidence || 85,
        odds: m.odds ? {
          home: Number(m.odds.home) || 1.5,
          draw: Number(m.odds.draw) || 3.5,
          away: Number(m.odds.away) || 5.0
        } : generateOdds(Number(m.id) || Math.floor(Math.random() * 100)),
        winProbabilities: m.winProbabilities ? {
          home: Number(m.winProbabilities.home) || 33,
          draw: Number(m.winProbabilities.draw) || 33,
          away: Number(m.winProbabilities.away) || 34
        } : { home: 33, draw: 33, away: 34 }
      }));
    } catch (error) {
      console.error("Gemini Search fetch failed:", error);
      return [];
    }
  }

  // ─── COMBINED FETCH: Merge all sources, deduplicate ────────────────
  async function fetchAllMatches(): Promise<any[]> {
    const results = await Promise.allSettled([
      fetchFromSportAPI(),
      fetchFromGeminiSearch()
    ]);

    let allMatches: any[] = [];

    results.forEach((result, idx) => {
      const sourceName = idx === 0 ? 'SportAPI' : 'Gemini Search';
      if (result.status === 'fulfilled' && result.value.length > 0) {
        console.log(`  ✓ ${sourceName}: ${result.value.length} matches`);
        allMatches.push(...result.value);
      } else {
        const reason = result.status === 'rejected' ? result.reason : 'empty';
        console.log(`  ✗ ${sourceName}: ${reason}`);
      }
    });

    // Deduplicate: if two sources return the same match, prefer the one with higher confidence
    const seen = new Map<string, any>();
    allMatches.forEach(match => {
      // Create a fuzzy key from team names (lowercase, sorted)
      const key = [match.homeTeam, match.awayTeam]
        .map((t: string) => t.toLowerCase().trim())
        .sort()
        .join('|');

      const existing = seen.get(key);
      if (!existing || (match.confidence || 0) > (existing.confidence || 0)) {
        seen.set(key, match);
      }
    });

    const deduplicated = Array.from(seen.values());

    // Filter out finished matches (more than 2 hours ago)
    const now = Date.now();
    return deduplicated.filter((m: any) => {
      const matchTime = new Date(m.isoDate).getTime();
      return (now - matchTime) < (120 * 60 * 1000);
    });
  }

  // ─── API ROUTES ───────────────────────────────────────────────────
  app.get("/api/matches", async (req, res) => {
    const today = new Date().toISOString().split('T')[0];
    const force = req.query.force === 'true';
    
    if (!force && lastFetchDate === today && cachedMatches.length > 0) {
      return res.json({ matches: cachedMatches, source: 'cache', updatedAt: lastUpdateTime });
    }

    try {
      console.log(`Fetching matches from all sources...`);
      const filtered = await fetchAllMatches();
      
      if (filtered.length > 0) {
        cachedMatches = filtered;
        lastFetchDate = today;
        lastUpdateTime = new Date().toISOString();

        // Save to persistent cache
        try {
          fs.writeFileSync(CACHE_FILE, JSON.stringify({ matches: cachedMatches, date: lastFetchDate, updatedAt: lastUpdateTime }, null, 2));
        } catch (e) { console.error("Cache save fail:", e); }

        return res.json({ matches: filtered, source: 'multi-source', updatedAt: lastUpdateTime });
      }
    } catch (e) {
      console.error("Multi-source fetch failed:", e);
    }

    if (lastFetchDate === today && cachedMatches.length > 0) {
      return res.json({ matches: cachedMatches, source: 'cache', updatedAt: lastUpdateTime });
    }
    res.json({ matches: [], source: 'none' });
  });

  app.post("/api/matches", (req, res) => {
    const { matches } = req.body;
    const today = new Date().toISOString().split('T')[0];
    const now = new Date().toISOString();
    
    if (matches && Array.isArray(matches)) {
      cachedMatches = matches;
      lastFetchDate = today;
      lastUpdateTime = now;
      try {
        fs.writeFileSync(CACHE_FILE, JSON.stringify({ matches: cachedMatches, date: lastFetchDate, updatedAt: lastUpdateTime }, null, 2));
      } catch (e) { console.error("Cache save fail:", e); }
      return res.json({ success: true, updatedAt: now });
    }
    res.status(400).json({ error: "Invalid matches data" });
  });

  // ─── BACKGROUND LIVE SYNC ─────────────────────────────────────────
  setInterval(async () => {
    if (wss.clients.size === 0) return;
    try {
      // For live sync, only use SportAPI (fast, doesn't burn Gemini quota)
      const liveData = await fetchFromSportAPI();
      if (liveData.length === 0) return;
      
      let changedMatches: any[] = [];
      liveData.forEach((newMatch) => {
        const oldMatch = cachedMatches.find(m => m.id === newMatch.id);
        if (!oldMatch) {
          changedMatches.push(newMatch);
          return;
        }
        if (oldMatch.score !== newMatch.score || oldMatch.minute !== newMatch.minute) {
          changedMatches.push(newMatch);
        }
      });
      
      if (changedMatches.length > 0) {
        const payload = JSON.stringify({ type: 'LIVE_SYNC', matches: changedMatches });
        wss.clients.forEach((client) => {
          if (client.readyState === WebSocket.OPEN) {
            client.send(payload);
          }
        });
        
        liveData.forEach(m => {
          const idx = cachedMatches.findIndex(c => c.id === m.id);
          if (idx !== -1) cachedMatches[idx] = m;
          else cachedMatches.push(m);
        });
        lastUpdateTime = new Date().toISOString();
      }
    } catch (e) {
      console.error("Interval sync error:", e);
    }
  }, 15000);

  // ─── VITE MIDDLEWARE ───────────────────────────────────────────────
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
