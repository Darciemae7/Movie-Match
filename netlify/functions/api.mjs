// Movie Match API — rooms, swipes and matches (Netlify Blobs) + TMDB proxy.
import { getStore } from "@netlify/blobs";

const TMDB = "https://api.themoviedb.org/3";
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

const store = () => getStore({ name: "movie-match", consistency: "strong" });

async function tmdb(path, params = {}) {
  const key = process.env.TMDB_API_KEY;
  if (!key) throw Object.assign(new Error("NO_KEY"), { status: 500 });
  const url = new URL(TMDB + path);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
  }
  const headers = { accept: "application/json" };
  // Accept either a v3 API key or a v4 "read access token".
  if (key.length > 40) headers.authorization = `Bearer ${key}`;
  else url.searchParams.set("api_key", key);
  const r = await fetch(url, { headers });
  if (!r.ok) throw Object.assign(new Error(`TMDB error ${r.status}`), { status: 502 });
  return r.json();
}

function dateRange() {
  const now = new Date();
  const lte = now.toISOString().slice(0, 10);
  const from = new Date(now);
  from.setFullYear(now.getFullYear() - 10);
  return { gte: from.toISOString().slice(0, 10), lte };
}

function slimMovie(m) {
  return {
    id: m.id,
    title: String(m.title || "").slice(0, 200),
    year: String(m.year || m.release_date || "").slice(0, 4),
    poster: (m.poster_path || m.poster || null) && String(m.poster_path || m.poster).slice(0, 100),
    overview: String(m.overview || "").slice(0, 1200),
    rating: typeof m.vote_average === "number" ? Math.round(m.vote_average * 10) / 10
      : typeof m.rating === "number" ? m.rating : null,
    genre_ids: Array.isArray(m.genre_ids) ? m.genre_ids.slice(0, 10) : [],
  };
}

const cleanCode = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
const cleanId = (s) => String(s || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
const cleanName = (s) => String(s || "").trim().slice(0, 30) || "Someone";

async function getMembers(s, code) {
  const { blobs } = await s.list({ prefix: `${code}/user/` });
  const users = await Promise.all(blobs.map((b) => s.get(b.key, { type: "json" })));
  return users.filter(Boolean);
}

function computeMatches(users) {
  if (users.length < 2) return [];
  const [first, ...rest] = users;
  const out = [];
  for (const [id, movie] of Object.entries(first.likes || {})) {
    if (rest.every((u) => u.likes && u.likes[id])) {
      const t = Math.max(movie.t || 0, ...rest.map((u) => u.likes[id].t || 0));
      out.push({ ...movie, t });
    }
  }
  return out.sort((a, b) => b.t - a.t);
}

async function roomExists(s, code) {
  return Boolean(await s.get(`${code}/meta`, { type: "json" }));
}

async function joinRoom(s, code, userId, name) {
  const key = `${code}/user/${userId}`;
  const existing = await s.get(key, { type: "json" });
  if (existing) {
    if (existing.name !== name) await s.setJSON(key, { ...existing, name });
    return;
  }
  const members = await getMembers(s, code);
  if (members.length >= 2) throw Object.assign(new Error("This room already has two people in it."), { status: 409 });
  await s.setJSON(key, { id: userId, name, likes: {}, seen: [] });
}

export default async (req) => {
  const url = new URL(req.url);
  const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  const method = req.method;

  try {
    const body = method === "POST" ? await req.json().catch(() => ({})) : {};

    // GET /api/genres
    if (parts[0] === "genres" && method === "GET") {
      const d = await tmdb("/genre/movie/list", { language: "en-GB" });
      return json({ genres: d.genres || [] });
    }

    // GET /api/movies?genre=&page=
    if (parts[0] === "movies" && method === "GET") {
      const { gte, lte } = dateRange();
      const page = Math.min(Math.max(parseInt(url.searchParams.get("page") || "1", 10) || 1, 1), 500);
      const genre = (url.searchParams.get("genre") || "").replace(/[^0-9]/g, "");
      const d = await tmdb("/discover/movie", {
        language: "en-GB",
        sort_by: "popularity.desc",
        include_adult: "false",
        include_video: "false",
        "primary_release_date.gte": gte,
        "primary_release_date.lte": lte,
        "vote_count.gte": "150",
        with_genres: genre,
        page,
      });
      return json({
        page: d.page,
        total_pages: Math.min(d.total_pages || 1, 500),
        results: (d.results || []).filter((m) => m.poster_path).map(slimMovie),
      });
    }

    if (parts[0] !== "rooms") return json({ error: "Not found" }, 404);
    const s = store();

    // POST /api/rooms  -> create
    if (parts.length === 1 && method === "POST") {
      const userId = cleanId(body.userId);
      if (!userId) return json({ error: "Missing user" }, 400);
      let code = "";
      for (let i = 0; i < 10; i++) {
        code = Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join("");
        if (!(await roomExists(s, code))) break;
      }
      await s.setJSON(`${code}/meta`, { created: Date.now() });
      await joinRoom(s, code, userId, cleanName(body.name));
      return json({ code });
    }

    const code = cleanCode(parts[1]);
    if (!code || !(await roomExists(s, code))) return json({ error: "Room not found. Check the code." }, 404);
    const action = parts[2];

    // POST /api/rooms/:code/join
    if (action === "join" && method === "POST") {
      const userId = cleanId(body.userId);
      if (!userId) return json({ error: "Missing user" }, 400);
      await joinRoom(s, code, userId, cleanName(body.name));
      return json({ ok: true, code });
    }

    // GET /api/rooms/:code?userId=
    if (!action && method === "GET") {
      const userId = cleanId(url.searchParams.get("userId"));
      const [members, watched] = await Promise.all([
        getMembers(s, code),
        s.get(`${code}/watched`, { type: "json" }),
      ]);
      const me = members.find((m) => m.id === userId);
      return json({
        code,
        members: members.map((m) => ({ id: m.id, name: m.name })),
        matches: computeMatches(members),
        watched: watched || [],
        seen: me ? me.seen || [] : [],
        joined: Boolean(me),
      });
    }

    // POST /api/rooms/:code/swipe {userId, movie, like}
    if (action === "swipe" && method === "POST") {
      const userId = cleanId(body.userId);
      const key = `${code}/user/${userId}`;
      const me = await s.get(key, { type: "json" });
      if (!me) return json({ error: "Join the room first" }, 403);
      const movie = slimMovie(body.movie || {});
      if (!movie.id) return json({ error: "Missing movie" }, 400);
      const id = String(movie.id);
      me.seen = Array.from(new Set([...(me.seen || []), movie.id]));
      me.likes = me.likes || {};
      if (body.like) me.likes[id] = { ...movie, t: Date.now() };
      else delete me.likes[id];
      await s.setJSON(key, me);

      let match = null;
      if (body.like) {
        const others = (await getMembers(s, code)).filter((m) => m.id !== userId);
        if (others.length && others.every((o) => o.likes && o.likes[id])) match = me.likes[id];
      }
      return json({ ok: true, match });
    }

    // POST /api/rooms/:code/watched {movieId, watched}
    if (action === "watched" && method === "POST") {
      const movieId = Number(body.movieId);
      if (!movieId) return json({ error: "Missing movie" }, 400);
      const list = new Set((await s.get(`${code}/watched`, { type: "json" })) || []);
      if (body.watched) list.add(movieId);
      else list.delete(movieId);
      await s.setJSON(`${code}/watched`, [...list]);
      return json({ ok: true, watched: [...list] });
    }

    return json({ error: "Not found" }, 404);
  } catch (err) {
    if (err.message === "NO_KEY") {
      return json({ error: "The TMDB_API_KEY environment variable isn't set in Netlify yet.", code: "NO_KEY" }, 500);
    }
    return json({ error: err.message || "Something went wrong" }, err.status || 500);
  }
};

export const config = { path: "/api/*" };
