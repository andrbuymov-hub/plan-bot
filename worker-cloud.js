/** Облачный бот: webhook + cron 18:00 / 9:00 + память чата с ИИ (Workers AI + D1). */
const MORNING = "Всем доброе утро, господа!\nХорошего рабочего дня";

const EXTRACT_PROMPT =
  "Ты — фильтр памяти рабочей группы в мессенджере. Выдели из сообщения ТОЛЬКО конкретные важные факты: " +
  "даты и сроки, адреса и объекты, номера телефонов и договоров, договорённости и назначения (кто что обещал), " +
  "задачи и изменения планов. НЕ сохраняй: приветствия, шутки, эмоции, вопросы, обсуждения, общую болтовню. " +
  "Если важных фактов нет — ответь ровно одним словом: НЕТ. " +
  "Иначе выведи каждый факт ОТДЕЛЬНОЙ строкой, где строка — самодостаточная запись со всеми деталями: " +
  "кто, что, когда (дата полностью), где (адрес полностью). Не разрывай один факт на несколько строк " +
  "и не отрывай дату или адрес от остального факта. Используй только слова из сообщения, ничего не додумывай. " +
  "Без нумерации и пояснений.";

const ANSWER_PROMPT =
  "Ты — бот-помощник в рабочем чате. Тебе даны: ПАМЯТЬ (важные факты из переписки) и ПОСЛЕДНИЕ СООБЩЕНИЯ. " +
  "Отвечай на вопрос кратко (1-4 предложения), по-русски, только на основе этой информации. " +
  "Если информации нет — так и скажи: «В памяти этого нет». Не выдумывай.";

// Дневной лимит извлечения фактов (бесплатный тариф Workers AI ~10k нейронов/день)
const EXTRACT_DAILY_LIMIT = 300;
const MESSAGES_KEEP = 20000;

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json();
}

async function send(env, chatId, text, topicId) {
  const body = { chat_id: chatId, text };
  if (topicId) body.message_thread_id = Number(topicId);
  const res = await tg(env, "sendMessage", body);
  return res && res.ok ? res.result : null; // { message_id, ... }
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else q = false;
      } else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || (c === "\r" && text[i + 1] === "\n")) {
      if (c === "\r") i++;
      row.push(field); field = "";
      rows.push(row); row = [];
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

async function getPlan(env, dateStr) {
  const url = `https://docs.google.com/spreadsheets/d/${env.SHEET_ID}/gviz/tq?tqx=out:csv&gid=${env.SHEET_GID}`;
  const csv = await (await fetch(url)).text();
  const rows = parseCsv(csv);
  const items = [];
  for (let r = 0; r < rows.length; r++) {
    for (let c = 0; c < rows[r].length; c++) {
      if (rows[r][c] !== dateStr) continue;
      const addrCol = c + 1;
      for (let rr = r + 1; rr < rows.length; rr++) {
        const names = (rows[rr][c] || "").trim();
        if (/^\d{2}\.\d{2}\.\d{4}$/.test(names)) break;
        const addr = (rows[rr][addrCol] || "").trim();
        if (!names && !addr) continue;
        items.push({ names, addr });
      }
      return { date: dateStr, items };
    }
  }
  return { date: dateStr, items };
}

function buildPlain(plan) {
  const lines = [`На ${plan.date}`];
  for (const it of plan.items) {
    if (it.names && it.addr) lines.push(`${it.names} - ${it.addr}`);
    else if (it.names) lines.push(it.names);
    else if (it.addr) lines.push(it.addr);
  }
  if (lines.length === 1) lines.push("(нет данных в таблице)");
  return lines.join("\n");
}

function dateStrIn(tz, offsetMs = 0) {
  const fmt = new Intl.DateTimeFormat("ru-RU", { timeZone: tz, day: "2-digit", month: "2-digit", year: "numeric" });
  const p = fmt.formatToParts(new Date(Date.now() + offsetMs));
  const d = Object.fromEntries(p.filter(x => x.type !== "literal").map(x => [x.type, x.value]));
  return `${d.day}.${d.month}.${d.year}`;
}

function tomorrowStr(tz) {
  return dateStrIn(tz, 86400000);
}

function todayKey(tz) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
}

async function eveningJob(env, dry = false) {
  const chat = env.CHAT_PLANNING_ID;
  if (!chat) return "no planning chat";
  const dateStr = tomorrowStr(env.TIMEZONE || "Asia/Novokuznetsk");
  // дедуп: чтобы cron CF + локальный батник / ручной запуск не задвоили план
  const key = `plan_sent:${dateStr}`;
  if (!dry && (await env.CONFIG_KV.get(key))) return `evening: план на ${dateStr} уже отправлен`;
  const plan = await getPlan(env, dateStr);
  const text = buildPlain(plan);
  if (dry) return `[dry-run] ${dateStr} → chat ${chat} topic ${env.PLANNING_TOPIC_ID || "-"}:\n${text}`;
  await send(env, chat, text, env.PLANNING_TOPIC_ID);
  await env.CONFIG_KV.put(key, new Date().toISOString(), { expirationTtl: 172800 });
  return `evening ok ${dateStr}`;
}

async function morningJob(env, dry = false) {
  const chat = env.CHAT_MORNING_ID;
  if (!chat) return "no morning chat";
  const tz = env.TIMEZONE || "Asia/Novokuznetsk";
  const wd = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(new Date());
  if (wd === "Sat" || wd === "Sun") return "weekend skip";
  const key = `morning_sent:${todayKey(tz)}`;
  if (!dry && (await env.CONFIG_KV.get(key))) return `morning: сегодня уже отправлено`;
  if (dry) return `[dry-run] ${MORNING} → chat ${chat} topic ${env.MORNING_TOPIC_ID || "-"}`;
  await send(env, chat, MORNING, env.MORNING_TOPIC_ID);
  await env.CONFIG_KV.put(key, new Date().toISOString(), { expirationTtl: 172800 });
  return "morning ok";
}

// ===== РЭУ Кемерово: сообщение Карине о бригадах на дату =====
// Формат блока неизменен: имена, чистый адрес, вк+домофоны, чердак\подвал, 10-17.
// Берём только бригады с адресом «улица + номер дома» (НВКЗ/Шерегеш и т.п. пропускаем).
const REU_GREETING = "Кариночка, привет!";
const REU_CHANGED = "Кариночка у нас поменялось -";
const REU_FIXED = ["вк+домофоны", "чердак\\подвал", "10-17"];

function reuTargetDate(tz) {
  const wd = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(new Date());
  if (wd === "Sat" || wd === "Sun") return null;
  // не день в день: сегодня шлём ЗАВТРАШНИЕ адреса, в пятницу — на понедельник
  return dateStrIn(tz, (wd === "Fri" ? 3 : 1) * 86400000);
}

function cleanAddr(addr) {
  return addr
    .replace(/\([^)]*\)/g, " ")   // пометки в скобках
    .replace(/\+.*/g, " ")        // всё после «+»
    .replace(/\?+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .replace(/[,;:.-]+$/, "")
    .trim();
}

function isStreetAddr(addr) {
  return /\d/.test(addr) && /[а-яёa-z]{3,}/i.test(addr);
}

function buildReuMessage(plan) {
  const blocks = [];
  for (const it of plan.items) {
    const names = (it.names || "").trim();
    const addr = cleanAddr(it.addr || "");
    if (!names || !addr || !isStreetAddr(addr)) continue;
    blocks.push([names, addr, ...REU_FIXED].join("\n"));
  }
  if (!blocks.length) return "";
  return `${REU_GREETING}\nна ${plan.date}\n\n` + blocks.join("\n\n");
}

async function reuSendJob(env, dry = false, dateOverride) {
  const chat = env.REU_CHAT_ID;
  if (!chat && !dry) return "нет чата РЭУ (зайдите в чат «Вопросы РЭУ Кемерово» и напишите /setreu)";
  const tz = env.TIMEZONE || "Asia/Novokuznetsk";
  const dateStr = dateOverride || reuTargetDate(tz);
  if (!dateStr) return "weekend skip";
  const plan = await getPlan(env, dateStr);
  const text = buildReuMessage(plan);
  if (!text) return `РЭУ: на ${dateStr} бригад с адресами нет — не отправляю`;
  if (dry) return `[dry-run] ${dateStr} → chat ${chat || "не задан"}:\n${text}`;
  const sent = await send(env, chat, text, env.REU_TOPIC_ID);
  await env.CONFIG_KV.put(`reu_msg:${dateStr}`, text, { expirationTtl: 432000 });
  if (sent && sent.message_id) {
    await env.CONFIG_KV.put(`reu_msgid:${dateStr}`, String(sent.message_id), { expirationTtl: 432000 });
  }
  return `reu ok ${dateStr}`;
}

async function reuCheckJob(env, dry = false) {
  const chat = env.REU_CHAT_ID;
  if (!chat && !dry) return "нет чата РЭУ";
  const tz = env.TIMEZONE || "Asia/Novokuznetsk";
  const dateStr = reuTargetDate(tz);
  if (!dateStr) return "weekend skip";
  const key = `reu_msg:${dateStr}`;
  const plan = await getPlan(env, dateStr);
  const text = buildReuMessage(plan);
  if (!text) return `РЭУ: на ${dateStr} бригад с адресами нет`;
  const prev = await env.CONFIG_KV.get(key);
  if (prev === text) return "РЭУ: без изменений";
  let out;
  if (prev) out = `${REU_CHANGED}\n\nБЫЛО:\n${prev}\n\nСТАЛО:\n${text}`;
  else out = `${REU_CHANGED}\n\nСТАЛО:\n${text}`;
  if (dry) return `[dry-run]\n${out}`;
  await send(env, chat, out, env.REU_TOPIC_ID);
  await env.CONFIG_KV.put(key, text, { expirationTtl: 432000 });
  return `reu change sent ${dateStr}`;
}

// ===== Обьекты строительства домофонии: «заведите пожалуйста» по новым адресам =====
// Бот помнит переписку чата объектов (с момента подключения). Если адреса из плана
// на дату в чате никто не упоминал — просит завести объект, адрес дословно из таблицы.
function objAddrKey(addr) {
  const words = cleanAddr(addr).toLowerCase().replace(/ё/g, "е").split(/[^0-9a-zа-я]+/).filter(Boolean);
  let house = "";
  for (let i = words.length - 1; i >= 0; i--) {
    if (/\d/.test(words[i])) { house = words[i]; break; }
  }
  const stop = new Set(["г", "город", "кемерово", "ул", "улица", "пр", "проспект", "прт", "д", "дом", "к", "корп", "корпус", "мкр", "микрорайон", "пос", "б", "бул", "бульвар", "пер", "переулок"]);
  const stems = [...new Set(words.filter(w => !/\d/.test(w) && w.length >= 5 && !stop.has(w)).map(w => w.slice(0, 5)))].sort();
  return { house, stems };
}

async function objMissing(env, chatId, dateStr) {
  const plan = await getPlan(env, dateStr);
  // «базовые» адреса (уже заведённые до подключения бота) не запрашиваем никогда
  const base = new Set(JSON.parse((await env.CONFIG_KV.get("obj_base")) || "[]"));
  const out = [];
  const seen = new Set();
  for (const it of plan.items) {
    const raw = (it.addr || "").trim();
    if (!it.names || !raw || !isStreetAddr(cleanAddr(raw))) continue;
    const key = objAddrKey(raw);
    if (!key.house || !key.stems.length) continue;
    const dedup = key.house + "|" + key.stems.join(",");
    if (seen.has(dedup) || base.has(dedup)) continue;
    seen.add(dedup);
    let known = false;
    if (chatId) {
      // «заведён» = в памяти чата встречались номер дома и улица из адреса
      const r = await env.DB.prepare(
        "SELECT text_s FROM messages WHERE chat_id = ? AND text_s LIKE ? LIMIT 30"
      ).bind(chatId, `%${key.house}%`).all();
      for (const row of (r.results || [])) {
        if (key.stems.some(st => row.text_s.includes(st))) { known = true; break; }
      }
    }
    if (!known) out.push({ raw, key });
  }
  return out;
}

async function objSendJob(env, dry = false, dateOverride) {
  const chat = env.OBJ_CHAT_ID;
  if (!chat && !dry) return "нет чата объектов (/setobj в чате «Обьекты строительства домофонии»)";
  const tz = env.TIMEZONE || "Asia/Novokuznetsk";
  const dateStr = dateOverride || reuTargetDate(tz);
  if (!dateStr) return "weekend skip";
  const missing = await objMissing(env, chat, dateStr);
  if (!missing.length) return `Объекты: на ${dateStr} все адреса уже есть в памяти чата`;
  const text = "заведите пожалуйста\n" + missing.map(m => m.raw).join("\n");
  if (dry) return `[dry-run] ${dateStr} → chat ${chat || "не задан"}:\n${text}`;
  const sent = await send(env, chat, text);
  const reqKey = `obj_req:${dateStr}`;
  const req = JSON.parse((await env.CONFIG_KV.get(reqKey)) || "[]");
  for (const m of missing) if (!req.includes(m.key.house)) req.push(m.key.house);
  await env.CONFIG_KV.put(reqKey, JSON.stringify(req), { expirationTtl: 432000 });
  // запрошенные адреса запоминаем навсегда — не дублируем каждый день
  await rememberObjBase(env, missing);
  if (sent && sent.message_id) {
    await env.CONFIG_KV.put(`obj_msgid:${dateStr}`, String(sent.message_id), { expirationTtl: 432000 });
  }
  return `obj ok ${dateStr}: запрошено адресов — ${missing.length}`;
}

async function rememberObjBase(env, missing) {
  const base = new Set(JSON.parse((await env.CONFIG_KV.get("obj_base")) || "[]"));
  let grew = false;
  for (const m of missing) {
    const k = m.key.house + "|" + m.key.stems.join(",");
    if (!base.has(k)) { base.add(k); grew = true; }
  }
  if (grew) await env.CONFIG_KV.put("obj_base", JSON.stringify([...base]));
}

async function objCheckJob(env, dry = false) {
  const chat = env.OBJ_CHAT_ID;
  if (!chat && !dry) return "нет чата объектов";
  const tz = env.TIMEZONE || "Asia/Novokuznetsk";
  const dateStr = reuTargetDate(tz);
  if (!dateStr) return "weekend skip";
  const missing = await objMissing(env, chat, dateStr);
  if (!missing.length) return "Объекты: без изменений";
  const reqKey = `obj_req:${dateStr}`;
  const req = new Set(JSON.parse((await env.CONFIG_KV.get(reqKey)) || "[]"));
  const fresh = missing.filter(m => !req.has(m.key.house));
  if (!fresh.length) return "Объекты: новых адресов нет";
  const text = "заведите пожалуйста\n" + fresh.map(m => m.raw).join("\n");
  if (dry) return `[dry-run] ${dateStr}:\n${text}`;
  const sent = await send(env, chat, text);
  for (const m of fresh) req.add(m.key.house);
  await env.CONFIG_KV.put(reqKey, JSON.stringify([...req]), { expirationTtl: 432000 });
  // запрошенные адреса запоминаем навсегда — не дублируем каждый день
  await rememberObjBase(env, fresh);
  if (sent && sent.message_id) {
    await env.CONFIG_KV.put(`obj_msgid:${dateStr}`, String(sent.message_id), { expirationTtl: 432000 });
  }
  return `obj check ok ${dateStr}: +${fresh.length} адрес(ов)`;
}

// ===== Память чата =====

function displayName(from) {
  if (!from) return "неизвестный";
  if (from.username) return "@" + from.username;
  return from.first_name || String(from.id);
}

// Llama-3.1-8b-instruct-fp8 отключили в Cloudflare ~19.11.2026, поэтому
// цепочка: если модель отвалилась (депрекация) — автоматически берём следующую
const AI_FALLBACKS = [
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "@cf/zai-org/glm-4.7-flash",
  "@cf/meta/llama-4-scout-17b-16e-instruct",
];
let workingModel = null; // кэш удачной модели на жизнь изолята

async function aiRun(env, messages, maxTokens) {
  const primary = env.AI_MODEL || AI_FALLBACKS[0];
  const chain = workingModel
    ? [...new Set([workingModel, primary, ...AI_FALLBACKS])]
    : [...new Set([primary, ...AI_FALLBACKS])];
  for (const model of chain) {
    try {
      const res = await env.AI.run(model, { messages, max_tokens: maxTokens });
      // разные модели отдают ответ в разных форматах
      const text = (res && (res.response || (res.choices && res.choices[0] && res.choices[0].message && res.choices[0].message.content))) || "";
      const out = String(text).trim();
      if (out) {
        if (model !== workingModel) console.log("aiRun switched to model:", model);
        workingModel = model;
        return out;
      }
    } catch (e) {
      console.error(`aiRun ${model} failed:`, (e && e.message) || e);
    }
  }
  return "";
}

async function saveMessage(env, msg) {
  try {
    const text = msg.text || "";
    await env.DB.prepare(
      `INSERT OR REPLACE INTO messages (chat_id, msg_id, user_id, username, first_name, text, text_s, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      msg.chat.id, msg.message_id, (msg.from && msg.from.id) || 0,
      (msg.from && msg.from.username) || "", displayName(msg.from),
      text, text.toLowerCase(), Math.floor(Date.now() / 1000)
    ).run();
    // изредка подрезаем историю, чтобы база не росла бесконечно
    if (Math.random() < 0.02) {
      await env.DB.prepare(
        `DELETE FROM messages WHERE id NOT IN (SELECT id FROM messages ORDER BY id DESC LIMIT ${MESSAGES_KEEP})`
      ).run();
    }
  } catch (e) {
    console.error("saveMessage:", e);
  }
}

async function getBotUid(env) {
  let uid = await env.CONFIG_KV.get("bot_uid");
  if (!uid) {
    const me = await tg(env, "getMe", {});
    if (!me || !me.ok) return null;
    uid = String(me.result.id);
    await env.CONFIG_KV.put("bot_uid", uid);
  }
  return Number(uid);
}

async function isReplyToBot(env, msg) {
  const r = msg.reply_to_message;
  if (!r || !r.from) return false;
  const botUid = await getBotUid(env);
  return botUid !== null && r.from.id === botUid;
}

async function extractFacts(env, msg) {
  const text = (msg.text || "").trim();
  // шум пропускаем без запроса к ИИ
  if (text.length < 12) return;
  // дневной лимит ИИ-вызовов
  const key = `ai_cnt:${todayKey("UTC")}`;
  const cnt = Number((await env.CONFIG_KV.get(key)) || 0);
  if (cnt >= EXTRACT_DAILY_LIMIT) return;
  await env.CONFIG_KV.put(key, String(cnt + 1), { expirationTtl: 172800 });
  try {
    const out = await aiRun(env, [
      { role: "system", content: EXTRACT_PROMPT },
      { role: "user", content: `Автор: ${displayName(msg.from)}\nСообщение: ${text}` },
    ], 250);
    if (!out) return;
    const author = displayName(msg.from);
    const now = Math.floor(Date.now() / 1000);
    for (const line of out.split("\n").map(s => s.trim()).filter(Boolean).slice(0, 3)) {
      if (/^(нет|no)/i.test(line)) continue;
      const fact = line.slice(0, 300);
      await env.DB.prepare(
        "INSERT INTO facts (chat_id, fact, fact_s, source, ts) VALUES (?, ?, ?, ?, ?)"
      ).bind(msg.chat.id, fact, fact.toLowerCase(), author, now).run();
    }
  } catch (e) {
    console.error("extractFacts:", e);
  }
}

async function relevantFacts(env, chatId, question) {
  const words = [...new Set((question.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []).slice(0, 6))];
  let byWords = [];
  if (words.length) {
    const likes = words.map(() => "fact_s LIKE ?").join(" OR ");
    const r = await env.DB.prepare(
      `SELECT id, fact, source, ts FROM facts WHERE chat_id = ? AND (${likes}) ORDER BY id DESC LIMIT 25`
    ).bind(chatId, ...words.map(w => `%${w}%`)).all();
    byWords = r.results || [];
  }
  const r2 = await env.DB.prepare(
    "SELECT id, fact, source, ts FROM facts WHERE chat_id = ? ORDER BY id DESC LIMIT 15"
  ).bind(chatId).all();
  const seen = new Set();
  const out = [];
  for (const f of [...byWords, ...(r2.results || [])]) {
    if (!seen.has(f.id)) { seen.add(f.id); out.push(f); }
  }
  return out.slice(0, 30);
}

async function recentMessages(env, chatId, limit) {
  const r = await env.DB.prepare(
    "SELECT first_name, text, ts FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?"
  ).bind(chatId, limit).all();
  return (r.results || []).reverse();
}

function fmtTs(ts) {
  return new Date(ts * 1000).toLocaleString("ru-RU", { timeZone: "Asia/Novokuznetsk", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

async function answerQuestion(env, msg) {
  const botName = (env.BOT_USERNAME || "Vafikk_bot").toLowerCase();
  const question = (msg.text || "")
    .replace(new RegExp("@" + botName, "gi"), "")
    .replace(/^\/ask\S*\s*/i, "")
    .trim();
  if (!question) return;
  try {
    const [facts, recent] = await Promise.all([
      relevantFacts(env, msg.chat.id, question),
      recentMessages(env, msg.chat.id, 20),
    ]);
    let context = "";
    if (facts.length) {
      context += "ПАМЯТЬ (факты из переписки):\n" + facts.map(f => `- [${fmtTs(f.ts)}] ${f.fact} (${f.source})`).join("\n") + "\n\n";
    }
    if (recent.length) {
      context += "ПОСЛЕДНИЕ СООБЩЕНИЯ:\n" + recent.map(m => `[${fmtTs(m.ts)}] ${m.first_name}: ${m.text}`).join("\n").slice(0, 3000) + "\n\n";
    }
    const answer = await aiRun(env, [
      { role: "system", content: ANSWER_PROMPT },
      { role: "user", content: (context || "Память пока пуста.\n\n") + "Вопрос: " + question },
    ], 300);
    await send(env, msg.chat.id, answer || "Не смог сформулировать ответ, попробуй ещё раз.", msg.message_thread_id);
  } catch (e) {
    console.error("answerQuestion:", e);
    await send(env, msg.chat.id, "⚠️ Ошибка при обработке вопроса, попробуй ещё раз.", msg.message_thread_id).catch(() => {});
  }
}

// Любое некомандное сообщение: сохранить → ответить или вытащить факты
async function processUpdate(env, msg) {
  const text = (msg.text || "").trim();
  if (text.startsWith("/")) {
    await handleCmd(env, msg);
    return;
  }
  if (!text) return; // стикеры, фото и прочее — не запоминаем
  await saveMessage(env, msg);
  const mentioned = text.toLowerCase().includes("@" + (env.BOT_USERNAME || "Vafikk_bot").toLowerCase());
  const replyingToBot = await isReplyToBot(env, msg);
  // служебные ответы («1», «тест») на сообщения бота не порождают ИИ-ответ
  if (replyingToBot && ["1", "тест", "."].includes(text.toLowerCase())) return;
  if (mentioned || replyingToBot) {
    await answerQuestion(env, msg);
    return;
  }
  await extractFacts(env, msg);
}

async function handleCmd(env, msg) {
  const text = msg.text || "";
  if (!text.startsWith("/")) return;
  const chatId = msg.chat.id;
  const topic = msg.message_thread_id;
  const cmd = text.split(/\s/)[0].split("@")[0].toLowerCase();
  const reply = (t) => send(env, chatId, t, topic);

  if (cmd === "/setplanning") {
    await env.CONFIG_KV.put("planning_chat_id", String(chatId));
    if (topic) await env.CONFIG_KV.put("planning_topic_id", String(topic));
    return reply(`Планирование: chat ${chatId}${topic ? ` topic ${topic}` : ""}`);
  }
  if (cmd === "/setmorning") {
    await env.CONFIG_KV.put("morning_chat_id", String(chatId));
    if (topic) await env.CONFIG_KV.put("morning_topic_id", String(topic));
    return reply(`Утро: chat ${chatId}${topic ? ` topic ${topic}` : ""}`);
  }
  if (cmd === "/setreu") {
    await env.CONFIG_KV.put("reu_chat_id", String(chatId));
    if (topic) await env.CONFIG_KV.put("reu_topic_id", String(topic));
    return reply(`РЭУ: chat ${chatId}${topic ? ` topic ${topic}` : ""}`);
  }
  if (cmd === "/setobj") {
    await env.CONFIG_KV.put("obj_chat_id", String(chatId));
    return reply(`Объекты: chat ${chatId}`);
  }
  if (cmd === "/delobj") {
    const tz = env.TIMEZONE || "Asia/Novokuznetsk";
    const argDate = text.split(/\s/).slice(1).join(" ").trim();
    const dateStr = /^\d{2}\.\d{2}\.\d{4}$/.test(argDate) ? argDate : reuTargetDate(tz);
    if (!dateStr) return reply("Выходной — сообщение не отправлялось");
    const mid = await env.CONFIG_KV.get(`obj_msgid:${dateStr}`);
    if (!mid) return reply(`Нет сохранённого номера сообщения на ${dateStr}`);
    const r = await tg(env, "deleteMessage", { chat_id: Number(env.OBJ_CHAT_ID), message_id: Number(mid) });
    await env.CONFIG_KV.delete(`obj_msgid:${dateStr}`);
    return reply(r && r.ok ? `Удалил сообщение на ${dateStr}` : `Не смог удалить: ${(r && r.description) || "ошибка"}`);
  }
  if (cmd === "/reu") {
    // превью сообщения Карине на дату (по умолчанию — на ту, что ушла бы сегодня)
    const tz = env.TIMEZONE || "Asia/Novokuznetsk";
    const argDate = text.split(/\s/).slice(1).join(" ").trim();
    const dateStr = /^\d{2}\.\d{2}\.\d{4}$/.test(argDate) ? argDate : (reuTargetDate(tz) || dateStrIn(tz, 0));
    const plan = await getPlan(env, dateStr);
    return reply(buildReuMessage(plan) || `РЭУ: на ${dateStr} бригад с адресами нет`);
  }
  if (cmd === "/delreu") {
    // удалить сообщение РЭУ за дату (по умолчанию — актуальную для сегодня)
    const tz = env.TIMEZONE || "Asia/Novokuznetsk";
    const argDate = text.split(/\s/).slice(1).join(" ").trim();
    const dateStr = /^\d{2}\.\d{2}\.\d{4}$/.test(argDate) ? argDate : reuTargetDate(tz);
    if (!dateStr) return reply("Выходной — сообщение не отправлялось");
    const mid = await env.CONFIG_KV.get(`reu_msgid:${dateStr}`);
    if (!mid) return reply(`Нет сохранённого номера сообщения на ${dateStr}`);
    const r = await tg(env, "deleteMessage", { chat_id: Number(env.REU_CHAT_ID), message_id: Number(mid) });
    await env.CONFIG_KV.delete(`reu_msgid:${dateStr}`);
    return reply(r && r.ok ? `Удалил сообщение на ${dateStr}` : `Не смог удалить: ${(r && r.description) || "ошибка"}`);
  }
  if (cmd === "/chatid") {
    return reply(`chat ${chatId}${topic ? ` topic ${topic}` : ""}`);
  }
  if (cmd === "/planplain") {
    const plan = await getPlan(env, tomorrowStr(env.TIMEZONE || "Asia/Novokuznetsk"));
    return reply(buildPlain(plan));
  }
  if (cmd === "/ask") {
    return answerQuestion(env, msg);
  }
  if (cmd === "/find" || cmd === "/найди") {
    const q = text.split(/\s/).slice(1).join(" ").trim().toLowerCase();
    if (!q) return reply("Использование: /найди слово");
    const r = await env.DB.prepare(
      "SELECT first_name, text, ts FROM messages WHERE chat_id = ? AND text_s LIKE ? ORDER BY id DESC LIMIT 10"
    ).bind(chatId, `%${q}%`).all();
    if (!r.results || !r.results.length) return reply("В памяти ничего не нашлось.");
    return reply(r.results.reverse().map(m => `[${fmtTs(m.ts)}] ${m.first_name}: ${m.text}`).join("\n").slice(0, 3500));
  }
  if (cmd === "/facts" || cmd === "/факты") {
    const r = await env.DB.prepare(
      "SELECT id, fact, ts FROM facts WHERE chat_id = ? ORDER BY id DESC LIMIT 10"
    ).bind(chatId).all();
    if (!r.results || !r.results.length) return reply("Память пока пуста.");
    return reply(r.results.reverse().map(f => `${f.id}) [${fmtTs(f.ts)}] ${f.fact}`).join("\n").slice(0, 3500));
  }
  if (cmd === "/forget" || cmd === "/забыть") {
    const arg = text.split(/\s/).slice(1).join(" ").trim();
    if (!arg) return reply("Использование: /забыть N (номер факта) или /забыть всё");
    if (arg.toLowerCase() === "всё" || arg.toLowerCase() === "все") {
      await env.DB.prepare("DELETE FROM facts WHERE chat_id = ?").bind(chatId).run();
      return reply("Память очищена.");
    }
    const id = Number(arg);
    if (!Number.isInteger(id)) return reply("Нужно число — номер факта (см. /факты) или «всё».");
    await env.DB.prepare("DELETE FROM facts WHERE chat_id = ? AND id = ?").bind(chatId, id).run();
    return reply(`Факт ${id} удалён (если существовал).`);
  }
}

async function loadEnv(env) {
  const e = { ...env };
  const kv = env.CONFIG_KV;
  if (!kv) return e;
  const pc = await kv.get("planning_chat_id");
  const mc = await kv.get("morning_chat_id");
  const pt = await kv.get("planning_topic_id");
  const mt = await kv.get("morning_topic_id");
  const rc = await kv.get("reu_chat_id");
  const rt = await kv.get("reu_topic_id");
  const oc = await kv.get("obj_chat_id");
  if (pc) e.CHAT_PLANNING_ID = pc;
  if (mc) e.CHAT_MORNING_ID = mc;
  if (pt) e.PLANNING_TOPIC_ID = pt;
  if (mt) e.MORNING_TOPIC_ID = mt;
  if (rc) e.REU_CHAT_ID = rc;
  if (rt) e.REU_TOPIC_ID = rt;
  if (oc) e.OBJ_CHAT_ID = oc;
  return e;
}

export default {
  async scheduled(event, env) {
    const e = await loadEnv(env);
    if (event.cron === "0 11 * * *") await eveningJob(e);
    if (event.cron === "0 2 * * 1-5") await morningJob(e);
    // 07-11 UTC = 14-18 Кемерово: в 14:00 отправки РЭУ и объектов, дальше каждый час проверка изменений
    if (event.cron === "0 7-11 * * *") {
      const h = Number(new Intl.DateTimeFormat("en-GB", {
        timeZone: e.TIMEZONE || "Asia/Novokuznetsk", hour: "2-digit", hour12: false,
      }).format(new Date()));
      if (h === 14) {
        await reuSendJob(e);
        await objSendJob(e);
      } else if (h >= 15 && h <= 18) {
        await reuCheckJob(e);
        await objCheckJob(e);
      }
    }
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/" ) return new Response("plan-bot cloud ok");

    if (request.method === "POST" && url.pathname === `/webhook/${env.BOT_TOKEN}`) {
      const data = await request.json();
      const msg = data.message || data.edited_message;
      if (msg) {
        const e = await loadEnv(env);
        // отвечаем Telegram мгновенно, вся работа — в фоне (иначе ретраи вебхука задвоят ответы)
        ctx.waitUntil(processUpdate(e, msg).catch(err => console.error("processUpdate:", err)));
        // запоминаем номер пересланного оригинала (для разового удаления сообщений бота)
        const fwd = msg.forward_from_message_id || (msg.forward_origin && msg.forward_origin.message_id);
        if (fwd) {
          ctx.waitUntil(env.CONFIG_KV.put("fwd_orig_msg_id", String(fwd), { expirationTtl: 86400 }).catch(() => {}));
        }
        // и сырой апдейт чата РЭУ — для диагностики (ответ на сообщение бота несёт его номер)
        if (String(msg.chat.id) === String(e.REU_CHAT_ID || "-214524208")) {
          ctx.waitUntil(env.CONFIG_KV.put("last_update_raw", JSON.stringify(data).slice(0, 4000), { expirationTtl: 1800 }).catch(() => {}));
        }
      }
      // бота добавили в чат с «РЭУ» или «Обьекты… домофонии» в названии — запоминаем id
      const mcm = data.my_chat_member;
      if (mcm && mcm.chat) {
        const title = mcm.chat.title || "";
        if (/РЭУ/i.test(title)) {
          ctx.waitUntil(env.CONFIG_KV.put("reu_chat_id", String(mcm.chat.id)).catch(() => {}));
        }
        if (/об[ъь]ект/i.test(title) && /домофон/i.test(title)) {
          ctx.waitUntil(env.CONFIG_KV.put("obj_chat_id", String(mcm.chat.id)).catch(() => {}));
        }
      }
      return new Response("ok");
    }

    const dry = url.searchParams.get("dry") === "1";
    const dryDate = url.searchParams.get("date") || undefined;
    if (url.pathname === "/cron/evening" && request.headers.get("Authorization") === `Bearer ${env.CRON_SECRET}`) {
      return new Response(await eveningJob(await loadEnv(env), dry));
    }
    if (url.pathname === "/cron/morning" && request.headers.get("Authorization") === `Bearer ${env.CRON_SECRET}`) {
      return new Response(await morningJob(await loadEnv(env), dry));
    }
    if (url.pathname === "/cron/reu" && request.headers.get("Authorization") === `Bearer ${env.CRON_SECRET}`) {
      return new Response(await reuSendJob(await loadEnv(env), dry, dryDate));
    }
    if (url.pathname === "/cron/reu-check" && request.headers.get("Authorization") === `Bearer ${env.CRON_SECRET}`) {
      return new Response(await reuCheckJob(await loadEnv(env), dry));
    }
    if (url.pathname === "/cron/obj" && request.headers.get("Authorization") === `Bearer ${env.CRON_SECRET}`) {
      return new Response(await objSendJob(await loadEnv(env), dry, dryDate));
    }
    if (url.pathname === "/cron/obj-check" && request.headers.get("Authorization") === `Bearer ${env.CRON_SECRET}`) {
      return new Response(await objCheckJob(await loadEnv(env), dry));
    }

    // диагностика ИИ: какая модель реально отвечает (Bearer CRON_SECRET)
    if (url.pathname === "/ai-test" && request.headers.get("Authorization") === `Bearer ${env.CRON_SECRET}`) {
      const e = await loadEnv(env);
      const out = await aiRun(e, [
        { role: "system", content: "Ты — полезный бот-помощник. Отвечай по-русски, кратко." },
        { role: "user", content: "Скажи одним коротким предложением, что ты на связи и готов отвечать на вопросы рабочего чата." },
      ], 120);
      return new Response(JSON.stringify({ ok: Boolean(out), model: workingModel || env.AI_MODEL || AI_FALLBACKS[0], output: out }, null, 2), { headers: { "Content-Type": "application/json; charset=utf-8" } });
    }

    return new Response("not found", { status: 404 });
  },
};
