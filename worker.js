// Private Telegram <-> Gemini bot (Cloudflare Worker)
// Secrets: BOT_TOKEN, GEMINI_API_KEY, OWNER_ID, WEBHOOK_SECRET
// Optional: GEMINI_MODEL (variable), KV (KV binding, ZAROORI: chats yaad rakhne ke liye)

const G = "https://generativelanguage.googleapis.com";
const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const BACKUP_MODEL = "gemini-3.1-flash-lite";
const MAX_FILE = 20 * 1024 * 1024; // Telegram bot download limit
const seen = new Set();            // duplicate update rokne ke liye
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    // Ek baar kholo: https://<worker>/setup?key=WEBHOOK_SECRET
    if (url.pathname === "/setup") {
      if (!env.WEBHOOK_SECRET || url.searchParams.get("key") !== env.WEBHOOK_SECRET)
        return new Response("Forbidden", { status: 403 });
      const r = await tg(env, "setWebhook", {
        url: url.origin + "/webhook",
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"],
        max_connections: 2,
        drop_pending_updates: true,
      });
      await tg(env, "setMyCommands", { commands: [
        { command: "new", description: "Nayi chat" },
        { command: "chats", description: "Purani chats" },
        { command: "status", description: "Setup check" },
      ] });
      return Response.json(r);
    }

    if (req.method !== "POST" || url.pathname !== "/webhook") return new Response("OK");
    if (!env.WEBHOOK_SECRET || req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET)
      return new Response("Forbidden", { status: 403 });

    const update = await req.json().catch(() => null);
    const cb = update?.callback_query;
    if (cb) {
      if (String(cb.from.id) === String(env.OWNER_ID).trim()) await onButton(env, cb).catch((e) => console.log(e.message));
      return new Response("OK");
    }
    const msg = update?.message;
    if (!msg || msg.chat.type !== "private" || seen.has(update.update_id)) return new Response("OK");
    seen.add(update.update_id);
    if (seen.size > 200) seen.delete(seen.values().next().value);

    // LOCK: sirf owner
    if (!env.OWNER_ID) {
      await send(env, msg.chat.id, `Aapki Telegram ID: ${msg.from.id}\nIse OWNER_ID secret me save karo.`);
      return new Response("OK");
    }
    if (String(msg.from.id) !== String(env.OWNER_ID).trim()) return new Response("OK"); // chup-chaap ignore

    // await (waitUntil nahi): waitUntil response ke baad sirf 30 sec deta hai
    await handle(env, msg).catch((e) => console.log(e.stack || e.message));
    return new Response("OK");
  },
};

async function handle(env, msg) {
  const chat = msg.chat.id;
  const text = (msg.text || msg.caption || "").trim();

  if (text === "/start")
    return send(env, chat, "👋 Ready! Text, photo, voice, PDF ya chhota video bhejo.\nNeeche ke buttons se nayi ya purani chat kholo.", MENU);
  if (!env.KV) return send(env, chat, "⚠️ Memory band hai. Worker me KV binding 'KV' naam se jodo.");
  if (text === "/new" || text === "➕ New Chat") {
    const ix = await getIndex(env, chat);
    ix.active = Date.now().toString(36);
    await env.KV.put(`idx:${chat}`, JSON.stringify(ix));
    return send(env, chat, "🆕 Nayi chat shuru. Sawal pucho.", MENU);
  }
  if (text === "/chats" || text === "📂 Chats") return showChats(env, chat);
  if (text === "/status")
    return send(env, chat, `✅ Bot chalu\nModel: ${env.GEMINI_MODEL || DEFAULT_MODEL}\nMemory: ${env.KV ? "ON" : "OFF"}\nGemini key: ${env.GEMINI_API_KEY ? "set" : "MISSING"}`);

  const file = pickFile(msg);
  if (!file && !text) return send(env, chat, "⚠️ Ye message type support nahi hai. Text, photo, video, voice ya PDF bhejo.");
  if (file?.error) return send(env, chat, file.error);

  // ---- Progress bar ----
  const started = Date.now();
  const signal = AbortSignal.timeout(50000);
  let pct = 10, label = "📨 Message mil gaya", edits = 0, shown = "";
  const first = await send(env, chat, bar(pct, label));
  const id = first.result?.message_id;

  let queue = Promise.resolve(); // edits ek ke baad ek, aage-peeche nahi
  const edit = (t, force = false) => (queue = queue.then(async () => {
    if (!id || t === shown || (!force && edits >= 28)) return; // free plan: 50 subrequests
    edits++;
    let r = await tg(env, "editMessageText", { chat_id: chat, message_id: id, text: t });
    if (!r.ok && r.error_code === 429 && force) {
      await sleep((r.parameters?.retry_after || 2) * 1000);
      r = await tg(env, "editMessageText", { chat_id: chat, message_id: id, text: t });
    }
    if (r.ok) shown = t;
    else if (force) await send(env, chat, t);
  }).catch(() => {}));

  let frame = 0;
  let ticker = setInterval(() => {
    pct = Math.min(pct + 7, 90);
    edit(bar(pct, label, frame++));
  }, 2000);
  const stopTicker = () => { clearInterval(ticker); ticker = null; };

  try {
    tg(env, "sendChatAction", { chat_id: chat, action: "typing" }).catch(() => {});
    const ix = await getIndex(env, chat);
    const chatId = ix.active;
    const key = `c:${chat}:${chatId}`;
    const history = (await env.KV.get(key, "json")) || [];
    const parts = [];

    if (file) {
      label = "⬇️ File upload ho rahi hai";
      await edit(bar((pct = 25), label));
      parts.push({ fileData: await uploadFile(env, file, signal) });
    }
    parts.push({ text: text || "Is file ko dekho/suno aur short me batao." });

    label = "🧠 Gemini soch raha hai";
    await edit(bar((pct = Math.max(pct, 45)), label));

    const userTurn = { role: "user", parts, t: Date.now() };
    // Gemini ko pichle 30 sawal-jawab. Uploaded files 48 ghante me expire hoti hain
    const contents = [...history.slice(-60), userTurn].map((m) => ({
      role: m.role,
      parts: m.parts.map((p) => (p.fileData && Date.now() - m.t > 47 * 3600e3 ? { text: "[purani file, ab available nahi]" } : p)),
    }));
    let answer = "", lastEdit = 0, cut = false;

    for await (const chunk of ask(env, contents, signal)) {
      if (chunk.cut) { cut = true; continue; }
      answer += chunk.text;
      if (ticker) stopTicker();
      if (Date.now() - lastEdit > 2000) {
        lastEdit = Date.now();
        edit(answer.slice(0, 3900) + " ▌"); // typing cursor
      }
    }
    stopTicker();
    if (!answer.trim()) throw new Fail("Gemini ne khali jawab diya (safety block ho sakta hai). Sawal badal ke bhejo.");

    const sec = ((Date.now() - started) / 1000).toFixed(1);
    const chunks = split(answer + (cut ? "\n\n✂️ Jawab lamba tha, 'aage batao' likho." : "") + `\n\n⚡ ${sec}s`);
    await edit(chunks[0], true);
    for (const c of chunks.slice(1)) await send(env, chat, c);

    // Permanent save (koi expiry nahi)
    try {
      const saved = [...history, userTurn, { role: "model", parts: [{ text: answer }], t: Date.now() }].slice(-200);
      await env.KV.put(key, JSON.stringify(saved));
      const old = ix.list.find((c) => c.id === chatId);
      const item = { id: chatId, title: old?.title || (text || "📎 File chat").slice(0, 35) };
      ix.list = [item, ...ix.list.filter((c) => c.id !== chatId)].slice(0, 30);
      await env.KV.put(`idx:${chat}`, JSON.stringify(ix));
    } catch (e) {
      console.log("KV", e.message);
      await send(env, chat, "⚠️ Jawab aa gaya, par memory me save nahi hua.");
    }
  } catch (e) {
    stopTicker();
    console.log(e.stack || e.message);
    await edit(errorText(e), true);
  }
}

const MENU = { keyboard: [["➕ New Chat", "📂 Chats"]], resize_keyboard: true, is_persistent: true };

async function getIndex(env, chat) {
  return (await env.KV.get(`idx:${chat}`, "json")) || { active: "main", list: [] };
}

async function showChats(env, chat) {
  const ix = await getIndex(env, chat);
  if (!ix.list.length) return send(env, chat, "Abhi koi saved chat nahi hai.");
  return send(env, chat, "📂 Recent chats (✅ = abhi wali)", {
    inline_keyboard: ix.list.slice(0, 10).map((c) => [
      { text: (c.id === ix.active ? "✅ " : "💬 ") + c.title, callback_data: "o:" + c.id },
      { text: "🗑", callback_data: "d:" + c.id },
    ]),
  });
}

async function onButton(env, cb) {
  const chat = cb.message.chat.id;
  const [action, id] = cb.data.split(":");
  const ix = await getIndex(env, chat);
  const item = ix.list.find((c) => c.id === id);
  await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
  if (!item) return send(env, chat, "Ye chat ab nahi hai.");

  if (action === "d") {
    ix.list = ix.list.filter((c) => c.id !== id);
    if (ix.active === id) ix.active = Date.now().toString(36);
    await env.KV.delete(`c:${chat}:${id}`);
  } else ix.active = id;
  await env.KV.put(`idx:${chat}`, JSON.stringify(ix));
  if (action === "d") return send(env, chat, `🗑 Delete ho gayi: ${item.title}`);

  const h = (await env.KV.get(`c:${chat}:${id}`, "json")) || [];
  const last = h.at(-1)?.parts[0]?.text || "";
  return send(env, chat, `✅ Chat khul gayi: ${item.title}\n\nAakhri jawab:\n${last.slice(0, 500)}\n\nAage likho 👇`);
}

function pickFile(m) {
  const f = m.photo?.at(-1) || m.video || m.video_note || m.animation || m.voice || m.audio || m.document;
  if (!f) return null;
  const mime = m.photo ? "image/jpeg"
    : m.video_note || m.animation ? "video/mp4"
    : m.voice ? f.mime_type || "audio/ogg"
    : f.mime_type || (m.video ? "video/mp4" : "application/octet-stream");
  if (!/^(image|video|audio|text)\/|^application\/pdf$/.test(mime))
    return { error: `⚠️ ${mime} file support nahi hai. Photo, video, audio, PDF ya text file bhejo.` };
  if (f.file_size > MAX_FILE)
    return { error: `⚠️ File ${(f.file_size / 1048576).toFixed(1)}MB ki hai. Limit 20MB hai. Video trim/compress karke bhejo.` };
  return { id: f.file_id, mime };
}

// Telegram se seedha Gemini me stream (memory aur CPU dono bachte hain)
async function uploadFile(env, file, signal) {
  const info = await tg(env, "getFile", { file_id: file.id });
  if (!info.ok) throw new Fail("Telegram se file nahi mili: " + info.description);
  const size = info.result.file_size;
  const src = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${info.result.file_path}`, { signal });
  if (!src.ok) throw new Fail("File download fail. Dobara bhejo.");

  const auth = { "x-goog-api-key": env.GEMINI_API_KEY };
  const start = await fetch(`${G}/upload/v1beta/files`, {
    method: "POST", signal,
    headers: {
      ...auth,
      "Content-Type": "application/json",
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(size),
      "X-Goog-Upload-Header-Content-Type": file.mime,
    },
    body: JSON.stringify({ file: { display_name: "telegram" } }),
  });
  const uploadUrl = start.headers.get("x-goog-upload-url");
  if (!uploadUrl) throw new Fail("Gemini upload shuru nahi hua", start.status);

  const up = await fetch(uploadUrl, {
    method: "POST", signal,
    headers: { "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" },
    body: src.body.pipeThrough(new FixedLengthStream(size)),
  });
  if (!up.ok) throw new Fail("Gemini upload fail", up.status);
  let f = (await up.json()).file;

  for (let i = 0; f.state === "PROCESSING" && i < 8; i++) { // video process hota hai
    await sleep(2500);
    f = await (await fetch(`${G}/v1beta/${f.name}`, { headers: auth, signal })).json();
  }
  if (f.state !== "ACTIVE") throw new Fail("Video process nahi ho paya. Chhota video bhejo.");
  return { fileUri: f.uri, mimeType: file.mime };
}

async function* ask(env, contents, signal) {
  const main = env.GEMINI_MODEL || DEFAULT_MODEL;
  let res;
  for (const model of [main, main, BACKUP_MODEL]) { // retry, phir backup
    res = await fetch(`${G}/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
      method: "POST", signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: "User ki bhasha (Hinglish ho to Hinglish) me saaf, chhota jawab do. Markdown symbols mat use karo." }] },
        contents,
        generationConfig: { maxOutputTokens: 4096 },
      }),
    });
    if (res.ok || ![429, 500, 503].includes(res.status)) break;
    await res.body?.cancel();
    await sleep(1500);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Fail(body.error?.message || "Gemini error", res.status);
  }

  let buf = "";
  for await (const piece of res.body.pipeThrough(new TextDecoderStream())) {
    buf += piece;
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const c = JSON.parse(line.slice(5)).candidates?.[0];
      const t = (c?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
      if (t) yield { text: t };
      if (c?.finishReason === "MAX_TOKENS") yield { cut: true };
    }
  }
}

class Fail extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

function errorText(e) {
  const known = {
    400: "Request galat hai: API key ya file check karo.",
    401: "Gemini API key galat hai.",
    403: "API key ko permission nahi hai (ya purani file expire ho gayi, /new bhejo).",
    404: "Model nahi mila. GEMINI_MODEL check karo.",
    429: "Gemini limit khatam. 1 minute ruko. Fir bhi aaye to daily limit khatam hai (AI Studio me dekho).",
    500: "Gemini server me dikkat. Thodi der me bhejo.",
    503: "Gemini abhi busy hai. Thodi der me bhejo.",
  };
  const why = e.name === "TimeoutError" || e.name === "AbortError"
    ? "Time out (50 sec). Chhota sawal ya chhota video bhejo."
    : known[e.status] || e.message;
  return `❌ Nahi ho paya\n\n${why}${e.status ? `\n\nCode: ${e.status}\nDetail: ${String(e.message).slice(0, 300)}` : ""}`;
}

function bar(pct, label, frame = 0) {
  const n = Math.round(pct / 10);
  return `${"⏳⌛"[frame % 2]} ${label}${".".repeat((frame % 3) + 1)}\n${"🟩".repeat(n)}${"⬜".repeat(10 - n)} ${pct}%`;
}

function split(t, max = 4000) {
  const out = [];
  while (t.length > max) {
    let i = t.lastIndexOf("\n", max);
    if (i < max / 2) i = max;
    out.push(t.slice(0, i));
    t = t.slice(i).trimStart();
  }
  out.push(t);
  return out;
}

async function tg(env, method, body) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    return await r.json();
  } catch (e) {
    return { ok: false, description: e.message };
  }
}

const send = (env, chat_id, text, reply_markup) => tg(env, "sendMessage", { chat_id, text, reply_markup });
