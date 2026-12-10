var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __require = /* @__PURE__ */ ((x2) => typeof require !== "undefined" ? require : typeof Proxy !== "undefined" ? new Proxy(x2, {
  get: (a, b) => (typeof require !== "undefined" ? require : a)[b]
}) : x2)(function(x2) {
  if (typeof require !== "undefined") return require.apply(this, arguments);
  throw Error('Dynamic require of "' + x2 + '" is not supported');
});
var __esm = (fn, res, err2) => function __init() {
  if (err2) throw err2[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err2 = [e], e;
  }
};
var __commonJS = (cb, mod) => function __require2() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// src/db.js
var require_db = __commonJS({
  "src/db.js"(exports, module) {
    "use strict";
    function initSchema2(db) {
      db.exec(`
    CREATE TABLE IF NOT EXISTS trainers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, alias TEXT, telegram_id TEXT UNIQUE,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, message_key TEXT UNIQUE NOT NULL, original_text TEXT NOT NULL,
      received_at TEXT NOT NULL, original_at TEXT, origin_user_id TEXT, origin_name TEXT,
      trainer_id TEXT REFERENCES trainers(id), type TEXT NOT NULL DEFAULT 'unknown',
      review TEXT NOT NULL DEFAULT 'pending', outcome TEXT, task_id INTEGER, candidate_id INTEGER,
      draft TEXT, card_id INTEGER UNIQUE, pending_view TEXT, card_view TEXT, revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY, trainer_id TEXT NOT NULL REFERENCES trainers(id), title TEXT NOT NULL,
      due_at TEXT, status TEXT NOT NULL DEFAULT 'waiting', last_reply_id INTEGER,
      last_reminder_for TEXT, due_draft TEXT
    );
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS confirmed_replies ON messages(task_id,type,review);
    CREATE TRIGGER IF NOT EXISTS refresh_request_card AFTER UPDATE OF status,last_reply_id ON tasks
    WHEN NEW.status IS NOT OLD.status OR NEW.last_reply_id IS NOT OLD.last_reply_id
    BEGIN
      UPDATE messages SET pending_view='{}', revision=revision+1
      WHERE id=NEW.id AND card_id IS NOT NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS refresh_detached_card AFTER UPDATE OF task_id,candidate_id ON messages
    WHEN NEW.type='reply' AND NEW.card_id IS NOT NULL AND
      ((OLD.task_id IS NOT NULL AND NEW.task_id IS NULL) OR
       (OLD.candidate_id IS NOT NULL AND NEW.candidate_id IS NULL))
    BEGIN
      UPDATE messages SET pending_view='{}', revision=revision+1 WHERE id=NEW.id;
    END;
  `);
      transaction(db, () => {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('trainers') WHERE name='active'").get()) {
          db.exec("ALTER TABLE trainers ADD COLUMN active INTEGER NOT NULL DEFAULT 1");
        }
        if (!db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='card_view'").get()) {
          db.exec("ALTER TABLE messages ADD COLUMN card_view TEXT");
        }
      });
    }
    function openDb(filename = ":memory:") {
      const { DatabaseSync } = __require("node:sqlite");
      const db = new DatabaseSync(filename);
      db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
      initSchema2(db);
      return db;
    }
    function transaction(db, work) {
      if (typeof db.transaction === "function") {
        return db.transaction(work);
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = work();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
    function readDirectory(trainers) {
      if (!Array.isArray(trainers)) throw new Error("Expected an array of trainers");
      const directory = /* @__PURE__ */ new Map();
      for (const trainer of trainers) {
        if (typeof trainer?.id !== "string" || !/^[\w-]{1,24}$/.test(trainer.id) || directory.has(trainer.id) || typeof trainer.name !== "string" || !trainer.name.trim()) {
          throw new Error("Each trainer needs a name and a unique 1\u201324 character ASCII ID");
        }
        const identity = trainer.telegram_id;
        if (identity != null && (!(typeof identity === "string" || typeof identity === "number") || !/^[1-9]\d*$/.test(String(identity)) || !Number.isSafeInteger(Number(identity)))) {
          throw new Error(`Invalid Telegram user ID for trainer ${trainer.id}`);
        }
        if (trainer.alias != null && typeof trainer.alias !== "string") throw new Error(`Invalid alias for ${trainer.id}`);
        directory.set(trainer.id, { ...trainer, telegram_id: identity == null ? null : String(identity) });
      }
      return directory;
    }
    function loadTrainers2(db, trainers) {
      const directory = readDirectory(trainers);
      const upsert = db.prepare(`INSERT INTO trainers(id,name,alias,telegram_id) VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,alias=excluded.alias,telegram_id=excluded.telegram_id,active=1
    WHERE trainers.active=0 OR trainers.name IS NOT excluded.name OR trainers.alias IS NOT excluded.alias
       OR trainers.telegram_id IS NOT excluded.telegram_id`);
      transaction(db, () => {
        const retire = db.prepare("UPDATE trainers SET active=0, telegram_id=NULL WHERE id=?");
        for (const row of db.prepare("SELECT id, telegram_id FROM trainers WHERE active=1").all()) {
          const next = directory.get(row.id);
          if (!next || next.telegram_id !== row.telegram_id) {
            retire.run(row.id);
          }
        }
        for (const trainer of directory.values()) {
          upsert.run(trainer.id, trainer.name, trainer.alias || null, trainer.telegram_id);
        }
      });
    }
    module.exports = { openDb, initSchema: initSchema2, transaction, loadTrainers: loadTrainers2 };
  }
});

// src/archive.js
var require_archive = __commonJS({
  "src/archive.js"(exports, module) {
    "use strict";
    function authorized2(update, config) {
      const query = update?.callback_query;
      const message = query ? query.message : update?.message;
      const actor = query ? query.from : message?.from;
      return message?.chat?.type === "private" && Number.isSafeInteger(actor?.id) && Number.isSafeInteger(message.chat.id) && String(actor.id) === String(config.coordinatorId) && String(message.chat.id) === String(config.chatId);
    }
    function timestamp(seconds) {
      if (!Number.isSafeInteger(seconds)) return null;
      const date = new Date(seconds * 1e3);
      return Number.isFinite(date.getTime()) ? date.toISOString() : null;
    }
    function archive(db, message) {
      const origin = message?.forward_origin;
      const text = message?.text ?? message?.caption;
      const receivedAt = timestamp(message?.date);
      if (!origin || typeof text !== "string" || !text.length || !receivedAt || !Number.isSafeInteger(message.message_id) || !Number.isSafeInteger(message.chat?.id)) {
        return void 0;
      }
      const sender = origin.type === "user" ? origin.sender_user : void 0;
      const senderName = sender ? [sender.first_name, sender.last_name].filter(Boolean).join(" ") : origin.sender_user_name;
      const key = `${message.chat.id}:${message.message_id}`;
      db.prepare(`INSERT INTO messages
    (id, message_key, original_text, received_at, original_at, origin_user_id, origin_name)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(message_key) DO NOTHING`).run(
        message.message_id,
        key,
        text,
        receivedAt,
        timestamp(origin.date),
        sender?.id == null ? null : String(sender.id),
        senderName || null
      );
      return db.prepare("SELECT * FROM messages WHERE message_key = ?").get(key);
    }
    module.exports = { authorized: authorized2, archive };
  }
});

// src/trainers.js
var require_trainers = __commonJS({
  "src/trainers.js"(exports, module) {
    function identify(db, message, config) {
      const origin = message.origin_user_id;
      if (!origin || String(origin) === String(config.coordinatorId)) return null;
      const trainers = db.prepare("SELECT id FROM trainers WHERE active=1 AND telegram_id = ? LIMIT 2").all(String(origin));
      return trainers.length === 1 ? trainers[0].id : null;
    }
    function aliasKey(value) {
      return String(value ?? "").normalize("NFKC").trim().replace(/^#/, "").replace(/[\u0610-\u061a\u0640\u064b-\u065f\u0670]/gu, "").replace(/[أإآٱ]/gu, "\u0627").replace(/[_\s]+/gu, " ").trim().toLowerCase();
    }
    function trainerChoices(db, alias) {
      const rows = db.prepare("SELECT id, name, alias, telegram_id FROM trainers WHERE active=1 ORDER BY name, id").all();
      if (alias == null) return rows;
      const key = aliasKey(alias);
      if (!key) return [];
      return rows.filter((row) => key === aliasKey(row.alias) || key === aliasKey(row.name));
    }
    function trainerLabel(db, id) {
      return db.prepare("SELECT name FROM trainers WHERE id = ?").get(id ?? null)?.name ?? "\u063A\u064A\u0631 \u0645\u062D\u062F\u062F";
    }
    module.exports = { identify, trainerChoices, trainerLabel };
  }
});

// src/assignments.js
var require_assignments = __commonJS({
  "src/assignments.js"(exports, module) {
    "use strict";
    function analysisText(text) {
      return (text ?? "").normalize("NFKC").replace(/[\u064b-\u065f\u0670\u0640]/gu, "").replace(/\s+/gu, " ").trim();
    }
    var politeRequest = /^(?:يرجى|الرجاء|برجاء|نرجو|من فضلك|لو سمحت)\s+/u;
    var requestAction = /^(?:[اإأ]رسال|[اإأ]رسل|ابعث|[إا]عداد|تحضير|تجهيز|تقديم|تسليم|زودني)\s+/u;
    function classify(text) {
      const copy = analysisText(text);
      if (/^(?:ملاحظة|للعلم|للتذكير)(?:$|[\s:،])/u.test(copy)) return "note";
      if (politeRequest.test(copy) || requestAction.test(copy)) return "request";
      if (/[؟?]/u.test(copy) || /^(?:أي|اي|هل|متى|كيف|ماذا|شو|وين)\s/u.test(copy)) return "reply";
      if (/^(?:(?:ما|لم|لسه ما)\s+)?(?:تم|يتم|[أا]رسلت|[أا]نجزت|سلمت)(?:\s|$|[.!،])/u.test(copy)) return "reply";
      return "unknown";
    }
    function ensureTask(db, message) {
      if (message.type !== "request" || !message.trainer_id) return;
      const text = analysisText(message.original_text);
      const title = text.replace(politeRequest, "").replace(requestAction, "").trim() || text || "\u062A\u0643\u0644\u064A\u0641";
      db.prepare("INSERT INTO tasks (id, trainer_id, title) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING").run(message.id, message.trainer_id, title);
      db.prepare("UPDATE messages SET task_id = ?, review = 'recorded' WHERE id = ?").run(message.id, message.id);
      return db.prepare("SELECT * FROM tasks WHERE id = ?").get(message.id);
    }
    module.exports = { classify, ensureTask };
  }
});

// src/dates.js
var require_dates = __commonJS({
  "src/dates.js"(exports, module) {
    var jerusalem = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Asia/Jerusalem",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23"
    });
    var DAY = 864e5;
    function shiftDay(day2, offset) {
      return new Date(Date.parse(day2 + "T00:00:00Z") + offset * DAY).toISOString().slice(0, 10);
    }
    function instants(day2, hour2, minute) {
      const local = day2 + "T" + String(hour2).padStart(2, "0") + ":" + String(minute).padStart(2, "0");
      const wall = Date.parse(local + ":00Z");
      const matches = /* @__PURE__ */ new Set();
      for (const sample of [wall - DAY, wall + DAY]) {
        const asLocal = jerusalem.format(sample).replace(" ", "T");
        const offset = Date.parse(asLocal + ":00Z") - sample;
        const candidate = wall - offset;
        if (jerusalem.format(candidate).replace(" ", "T") === local) {
          matches.add(new Date(candidate).toISOString());
        }
      }
      return [...matches].sort();
    }
    function normalize(text) {
      return text.replace(/[٠-٩]/g, (n) => String(n.charCodeAt(0) - 1632)).replace(/[۰-۹]/g, (n) => String(n.charCodeAt(0) - 1776)).replace(/[\u064b-\u065f\u0670ـ]/g, "").replace(/[أإآ]/g, "\u0627");
    }
    function calendarDay(text, anchor) {
      const iso = text.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
      const arabic = text.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
      if (iso || arabic) {
        const [, year, month, day2] = iso || [null, arabic[3], arabic[2], arabic[1]];
        const value = year + "-" + month.padStart(2, "0") + "-" + day2.padStart(2, "0");
        const stamp = Date.parse(value + "T00:00:00Z");
        return Number.isFinite(stamp) && new Date(stamp).toISOString().startsWith(value) ? value : null;
      }
      if (/بعد\s+(?:بكرا|بكرة|غد)/.test(text)) return shiftDay(anchor, 2);
      if (/بكرا|بكرة|غدا/.test(text)) return shiftDay(anchor, 1);
      if (/اليوم/.test(text)) return anchor;
      const weekdays = ["\u0627\u0644\u0627\u062D\u062F", "\u0627\u0644\u0627\u062B\u0646\u064A\u0646", "\u0627\u0644\u062B\u0644\u0627\u062B\u0627\u0621", "\u0627\u0644\u0627\u0631\u0628\u0639\u0627\u0621", "\u0627\u0644\u062E\u0645\u064A\u0633", "\u0627\u0644\u062C\u0645\u0639\u0629", "\u0627\u0644\u0633\u0628\u062A"];
      const weekday = weekdays.findIndex((word) => text.includes(word));
      if (weekday < 0) return null;
      const currentDay = (/* @__PURE__ */ new Date(anchor + "T00:00:00Z")).getUTCDay();
      return shiftDay(anchor, (weekday + 7 - currentDay) % 7);
    }
    function finish(draft) {
      if (draft.day && draft.period && draft.hour !== null) {
        let hour2 = draft.hour;
        if (draft.period === "am") hour2 %= 12;
        if (draft.period === "pm") hour2 = hour2 % 12 + 12;
        const matches = instants(draft.day, hour2, draft.minute);
        if (matches.length === 1) return { dueAt: matches[0], draft: null };
        const alternatives = matches.length ? matches : [
          ...instants(draft.day, hour2 - 1, draft.minute),
          ...instants(draft.day, hour2 + 1, draft.minute)
        ];
        return { dueAt: null, draft: { ...draft, alternatives, repeated: matches.length > 1 } };
      }
      return { dueAt: null, draft };
    }
    function startDue(anchorIso) {
      const anchor = Date.parse(anchorIso);
      if (!Number.isFinite(anchor)) return { dueAt: null, draft: null };
      const page = jerusalem.format(anchor).slice(0, 10);
      return { dueAt: null, draft: { page, day: null, hour: null, minute: 0, period: null } };
    }
    function enterDueTime(draft, text) {
      if (!draft?.day || draft.alternatives || draft.hour !== null || typeof text !== "string") return null;
      const clock = normalize(text.trim()).match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
      if (!clock) return null;
      return finish({ ...draft, hour: Number(clock[1]), minute: Number(clock[2]), period: "24h" });
    }
    function parseDue(text, anchorIso) {
      const anchorTime = Date.parse(anchorIso);
      if (!Number.isFinite(anchorTime)) return { dueAt: null, draft: null };
      const anchor = jerusalem.format(anchorTime).slice(0, 10);
      const normalized = normalize(text);
      const day2 = calendarDay(normalized, anchor);
      const clock = normalized.match(/الساع[ةه]\s*(\d{1,2})(?::(\d{2}))?(?![\d:])/) || normalized.match(/\b(\d{1,2}):(\d{2})\b/);
      let period = null;
      if (/صباح|فجرا/.test(normalized)) period = "am";
      else if (/مساء|عصرا|ظهرا|ليلا/.test(normalized)) period = "pm";
      if (!clock) {
        if (period) return finish({ page: anchor, day: day2, hour: null, minute: 0, period });
        if (day2) return finish({ page: anchor, day: day2, hour: 23, minute: 59, period: "24h" });
        return { dueAt: null, draft: null };
      }
      const hour2 = Number(clock[1]);
      const minute = Number(clock[2] || 0);
      if (hour2 > 23 || minute > 59) return { dueAt: null, draft: null };
      if (hour2 === 0 || hour2 > 12) period = "24h";
      return finish({ page: anchor, day: day2, hour: hour2, minute, period });
    }
    function duePrompt(draft) {
      if (!draft) return { text: "", options: [] };
      if (draft.alternatives) {
        const options = draft.alternatives.map((iso, i2) => ({
          label: jerusalem.format(new Date(iso)) + (draft.repeated ? i2 ? " (\u0627\u0644\u062B\u0627\u0646\u064A\u0629)" : " (\u0627\u0644\u0623\u0648\u0644\u0649)" : ""),
          value: "dst" + i2
        }));
        return { text: "\u062A\u062A\u063A\u064A\u0631 \u0627\u0644\u0633\u0627\u0639\u0629 \u0641\u064A \u0647\u0630\u0627 \u0627\u0644\u064A\u0648\u0645. \u0627\u062E\u062A\u0631 \u0627\u0644\u062A\u0648\u0642\u064A\u062A \u0627\u0644\u0645\u0642\u0635\u0648\u062F", options };
      }
      if (!draft.day) {
        const options = Array.from({ length: 7 }, (_, i2) => {
          const day2 = shiftDay(draft.page, i2);
          return { label: day2, value: day2 };
        });
        options.push({ label: "\u0627\u0644\u0623\u0633\u0628\u0648\u0639 \u0627\u0644\u062A\u0627\u0644\u064A", value: "w" + shiftDay(draft.page, 7) });
        return { text: "\u0641\u064A \u0623\u064A \u064A\u0648\u0645 \u064A\u062D\u064A\u0646 \u0627\u0644\u0645\u0648\u0639\u062F\u061F", options };
      }
      if (draft.hour === null && draft.period) {
        const options = Array.from({ length: 12 }, (_, i2) => {
          const hour2 = draft.period === "pm" ? i2 + 12 : i2;
          return { label: String(hour2).padStart(2, "0") + ":00", value: "h" + hour2 };
        });
        return { text: "\u0641\u064A \u0623\u064A \u0633\u0627\u0639\u0629 \u064A\u062D\u064A\u0646 \u0627\u0644\u0645\u0648\u0639\u062F\u061F \u064A\u0645\u0643\u0646\u0643 \u0627\u0644\u0631\u062F \u0639\u0644\u0649 \u0627\u0644\u0628\u0637\u0627\u0642\u0629 \u0628\u0648\u0642\u062A \u062F\u0642\u064A\u0642 \u0645\u062B\u0644 17:30.", options };
      }
      return {
        text: draft.hour === null ? "\u0627\u062E\u062A\u0631 \u0627\u0644\u0641\u062A\u0631\u0629 \u0623\u0648 \u0631\u062F\u0651 \u0639\u0644\u0649 \u0627\u0644\u0628\u0637\u0627\u0642\u0629 \u0628\u0648\u0642\u062A \u062F\u0642\u064A\u0642 \u0645\u062B\u0644 17:30." : "\u0641\u064A \u0623\u064A \u0641\u062A\u0631\u0629 \u064A\u062D\u064A\u0646 \u0627\u0644\u0645\u0648\u0639\u062F\u061F",
        options: [{ label: "\u0635\u0628\u0627\u062D\u064B\u0627", value: "am" }, { label: "\u0645\u0633\u0627\u0621\u064B", value: "pm" }]
      };
    }
    function clarifyDue(draft, value) {
      if (!draft || !duePrompt(draft).options.some((option) => option.value === value)) {
        return { dueAt: null, draft };
      }
      if (draft.alternatives) return { dueAt: draft.alternatives[Number(value.slice(3))], draft: null };
      if (value.startsWith("w")) return { dueAt: null, draft: { ...draft, page: value.slice(1) } };
      if (!draft.day) return finish({ ...draft, day: value });
      if (value.startsWith("h")) return finish({ ...draft, hour: Number(value.slice(1)), period: "24h" });
      return finish({ ...draft, period: value });
    }
    module.exports = { parseDue, duePrompt, clarifyDue, startDue, enterDueTime };
  }
});

// src/replies.js
var require_replies = __commonJS({
  "src/replies.js"(exports, module) {
    "use strict";
    function replyOutcome(text) {
      const words = text.normalize("NFKC").replace(/[\u064B-\u065F\u0670ـ]/gu, "").replace(/[أإآ]/gu, "\u0627").replace(/\s+/gu, " ").trim();
      if (/(?:^|[^\p{L}])(?:ما|لم|لن|مش|مو|لا|لسه|لسا|لسى|لمّا)(?=$|[^\p{L}])/u.test(words) || /[؟?]/u.test(words)) return "followup";
      const completion = /(?:^|[^\p{L}])(?:تم (?:ال)?(?:ارسال|تسليم|انجاز|رفع)|ارسلت|بعثت|سلمت|انجزت)(?=$|[^\p{L}])/u;
      return completion.test(words) ? "done" : "followup";
    }
    function candidates(db, trainerId) {
      return db.prepare(`
    SELECT * FROM tasks WHERE trainer_id = ?
    ORDER BY (status = 'done'), id DESC
  `).all(trainerId ?? null);
    }
    function prepareReply(db, message) {
      const reply = db.prepare("SELECT * FROM messages WHERE id = ? AND type = 'reply'").get(message.id);
      if (!reply || reply.review === "confirmed") return reply;
      const options = candidates(db, reply.trainer_id);
      const candidate = options.find((task) => task.id === reply.candidate_id) || options[0];
      return db.prepare(`
    UPDATE messages SET outcome = ?, review = 'pending', candidate_id = ?
    WHERE id = ? RETURNING *
  `).get(replyOutcome(reply.original_text), candidate?.id ?? null, reply.id);
    }
    function recompute(db, taskId) {
      if (taskId == null) return;
      const replies = db.prepare(`
    SELECT id, outcome FROM messages
    WHERE type = 'reply' AND review = 'confirmed' AND task_id = ?
    ORDER BY received_at DESC, id DESC
  `).all(taskId);
      let status = "waiting";
      if (replies.length) status = replies.some((reply) => reply.outcome === "done") ? "done" : "following";
      db.prepare("UPDATE tasks SET status = ?, last_reply_id = ? WHERE id = ?").run(status, replies[0]?.id ?? null, taskId);
    }
    function confirmReply(db, messageId, taskId) {
      const reply = db.prepare("SELECT * FROM messages WHERE id = ? AND type = 'reply'").get(messageId);
      if (!reply || !db.prepare("SELECT id FROM tasks WHERE id = ? AND trainer_id = ?").get(taskId, reply.trainer_id)) return void 0;
      const confirmed = db.prepare(`
    UPDATE messages SET review = 'confirmed', task_id = ?, candidate_id = ?, outcome = ?
    WHERE id = ? RETURNING *
  `).get(taskId, taskId, replyOutcome(reply.original_text), reply.id);
      if (reply.task_id !== taskId) recompute(db, reply.task_id);
      recompute(db, taskId);
      return confirmed;
    }
    module.exports = { replyOutcome, candidates, prepareReply, confirmReply, recompute };
  }
});

// src/labels.js
var require_labels = __commonJS({
  "src/labels.js"(exports, module) {
    "use strict";
    var statuses = { waiting: "\u0628\u0627\u0646\u062A\u0638\u0627\u0631 \u0627\u0644\u0631\u062F", following: "\u0642\u064A\u062F \u0627\u0644\u0645\u062A\u0627\u0628\u0639\u0629", done: "\u0623\u0628\u0644\u063A \u0628\u0627\u0644\u0625\u0646\u062C\u0627\u0632" };
    var types = { unknown: "\u063A\u064A\u0631 \u0645\u062D\u062F\u062F", request: "\u062A\u0643\u0644\u064A\u0641", reply: "\u0631\u062F", note: "\u0645\u0644\u0627\u062D\u0638\u0629" };
    module.exports = { statuses, types };
  }
});

// src/cards.js
var require_cards = __commonJS({
  "src/cards.js"(exports, module) {
    "use strict";
    var { trainerChoices, trainerLabel } = require_trainers();
    var { candidates } = require_replies();
    var { duePrompt } = require_dates();
    var { statuses, types } = require_labels();
    var local = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Asia/Jerusalem",
      dateStyle: "short",
      timeStyle: "short"
    });
    function renderCard(db, m, view = {}) {
      const draft = m.draft ? JSON.parse(m.draft) : null;
      const trainer = draft ? draft.trainer_id : m.trainer_id;
      const type = draft ? draft.type : m.type;
      const link = draft ? draft.task_id : m.task_id ?? m.candidate_id;
      const task = link == null ? null : db.prepare("SELECT * FROM tasks WHERE id=?").get(link);
      const pages = m.original_text.match(/[\s\S]{1,1500}/gu) || [""];
      const textPage = Math.min(Math.max(view.textPage || 0, 0), pages.length - 1);
      const lines = [
        `\u0631\u0633\u0627\u0644\u0629 #${m.id} \xB7 ${types[type]}`,
        pages[textPage],
        "\u0627\u0644\u0645\u062F\u0631\u0628: " + trainerLabel(db, trainer)
      ];
      const rows = [];
      const button = (label, action, value = "") => ({
        text: label,
        callback_data: [m.id, m.revision, action, value].join(":")
      });
      if (pages.length > 1) {
        lines.push(`\u0627\u0644\u0646\u0635 \xB7 \u0635\u0641\u062D\u0629 ${textPage + 1} \u0645\u0646 ${pages.length}`);
        const nav = [];
        if (textPage > 0) nav.push(button("\u0627\u0644\u0646\u0635 \u0627\u0644\u0633\u0627\u0628\u0642", "text", String(textPage - 1)));
        if (textPage + 1 < pages.length) nav.push(button("\u0628\u0642\u064A\u0629 \u0627\u0644\u0646\u0635", "text", String(textPage + 1)));
        rows.push(nav);
      }
      if (!trainer) {
        if (m.origin_name && !m.origin_user_id) lines.push("\u0627\u0633\u0645 \u0627\u0644\u0645\u0635\u062F\u0631 \u0627\u0644\u0645\u0642\u062A\u0631\u062D: " + m.origin_name);
        lines.push("\u062D\u062F\u0651\u062F \u0627\u0644\u0645\u062F\u0631\u0628 \u0627\u0644\u0645\u0639\u0646\u064A\u060C \u0623\u0648 \u0631\u062F\u0651 \u0639\u0644\u0649 \u0647\u0630\u0647 \u0627\u0644\u0628\u0637\u0627\u0642\u0629 \u0628\u0648\u0633\u0645 \u0627\u0644\u0645\u062F\u0631\u0628.");
      }
      if (task) {
        lines.push(
          `\u0627\u0644\u062A\u0643\u0644\u064A\u0641 #${task.id}: ${task.title.slice(0, 300)}`,
          statuses[task.status],
          "\u0627\u0644\u0645\u0648\u0639\u062F: " + (task.due_at ? local.format(new Date(task.due_at)) : "\u063A\u064A\u0631 \u0645\u062D\u062F\u062F")
        );
        if (task.last_reply_id != null) {
          const reply = db.prepare("SELECT original_text FROM messages WHERE id=?").get(task.last_reply_id);
          if (reply) lines.push("\u0622\u062E\u0631 \u0631\u062F\u0651 \u0645\u0624\u0643\u0651\u062F: " + reply.original_text.slice(0, 300));
        }
      }
      if (draft) lines.push("\u0631\u0627\u062C\u0650\u0639 \u0627\u0644\u062A\u0639\u062F\u064A\u0644 \u062B\u0645 \u0623\u0643\u0651\u062F\u0647 \u0644\u062A\u0637\u0628\u064A\u0642\u0647.");
      else if (type === "reply") lines.push(m.review === "confirmed" ? "\u062A\u0645 \u062A\u0623\u0643\u064A\u062F \u0627\u0644\u0631\u0628\u0637" : "\u0628\u0627\u0646\u062A\u0638\u0627\u0631 \u0627\u0644\u062A\u0623\u0643\u064A\u062F");
      if (type === "reply" && !task) lines.push("\u0644\u0627 \u064A\u0648\u062C\u062F \u062A\u0643\u0644\u064A\u0641 \u0645\u062D\u062F\u062F \u0644\u0644\u0631\u0628\u0637.");
      if (view.notice) lines.push(view.notice);
      const menu = view.menu || (!trainer ? "trainers" : type === "unknown" ? "types" : "");
      if (menu === "trainers" || menu === "tasks") {
        const people = menu === "trainers";
        const choices = people ? trainerChoices(db, view.alias) : candidates(db, trainer).filter((t) => t.id !== m.id);
        const page = Math.max(0, Math.min(view.page || 0, Math.ceil(choices.length / 8) - 1));
        for (const item of choices.slice(page * 8, page * 8 + 8)) {
          rows.push([button(
            people ? `${item.name} (${item.id})` : `#${item.id} ${item.title.slice(0, 45)}`,
            people ? "person" : "target",
            item.id
          )]);
        }
        if (!choices.length) lines.push(people ? "\u0644\u0645 \u064A\u064F\u0639\u062B\u0631 \u0639\u0644\u0649 \u0645\u062F\u0631\u0628 \u0645\u0637\u0627\u0628\u0642." : "\u0644\u0627 \u062A\u0648\u062C\u062F \u062A\u0643\u0644\u064A\u0641\u0627\u062A \u0644\u0647\u0630\u0627 \u0627\u0644\u0645\u062F\u0631\u0628.");
        const nav = [];
        if (page) nav.push(button("\u0627\u0644\u0633\u0627\u0628\u0642", menu + "Page", String(page - 1)));
        if ((page + 1) * 8 < choices.length) nav.push(button("\u0627\u0644\u062A\u0627\u0644\u064A", menu + "Page", String(page + 1)));
        if (nav.length) rows.push(nav);
      }
      if (menu === "types") rows.push(["request", "reply", "note"].map((key) => button(types[key], "type", key)));
      if (draft) {
        if (m.type === "request" && (type !== m.type || trainer !== m.trainer_id)) {
          lines.push("\u0633\u062A\u062D\u062A\u0627\u062C \u0631\u062F\u0648\u062F \u0647\u0630\u0627 \u0627\u0644\u062A\u0643\u0644\u064A\u0641 \u0625\u0644\u0649 \u062A\u0623\u0643\u064A\u062F \u0631\u0628\u0637 \u062C\u062F\u064A\u062F.");
        }
        rows.push([button(type === "reply" && task ? "\u062A\u0623\u0643\u064A\u062F \u0627\u0644\u0631\u0628\u0637 \u0648\u0627\u0644\u062A\u0639\u062F\u064A\u0644" : "\u062A\u0623\u0643\u064A\u062F \u0627\u0644\u062A\u0639\u062F\u064A\u0644", "apply"), button("\u0625\u0644\u063A\u0627\u0621", "cancel")]);
      } else if (type === "reply" && m.review !== "confirmed" && task) {
        rows.push([button("\u062A\u0623\u0643\u064A\u062F \u0627\u0644\u0631\u0628\u0637", "confirm", task.id)]);
      }
      if (type === "reply" && trainer) rows.push([button("\u0627\u062E\u062A\u064A\u0627\u0631 \u062A\u0643\u0644\u064A\u0641 \u0622\u062E\u0631", "tasks")]);
      if (task?.due_draft && type === "request" && !draft) {
        const prompt = duePrompt(JSON.parse(task.due_draft));
        lines.push(prompt.text);
        for (const option of prompt.options) rows.push([button(option.label, "due", option.value)]);
      } else if (task && !task.due_at && type === "request" && !draft) {
        rows.push([button("\u062A\u062D\u062F\u064A\u062F \u0627\u0644\u0645\u0648\u0639\u062F", "startDue")]);
      }
      rows.push([button("\u062A\u0639\u062F\u064A\u0644 \u0627\u0644\u0645\u062F\u0631\u0628", "trainers"), button("\u062A\u0639\u062F\u064A\u0644 \u0627\u0644\u0646\u0648\u0639", "types")]);
      return { text: lines.join("\n").slice(0, 4096), reply_markup: { inline_keyboard: rows } };
    }
    module.exports = { renderCard };
  }
});

// src/corrections.js
var require_corrections = __commonJS({
  "src/corrections.js"(exports, module) {
    "use strict";
    var { candidates, confirmReply, prepareReply, recompute } = require_replies();
    var { ensureTask } = require_assignments();
    function getMessage(db, id) {
      return db.prepare("SELECT * FROM messages WHERE id = ?").get(id);
    }
    function stageCorrection(db, messageId, changes) {
      const message = getMessage(db, messageId);
      if (!message) return;
      const draft = message.draft ? JSON.parse(message.draft) : {
        trainer_id: message.trainer_id,
        type: message.type,
        task_id: message.type === "reply" ? message.task_id ?? message.candidate_id : null
      };
      if ("trainer_id" in changes) {
        if (!db.prepare("SELECT id FROM trainers WHERE id = ? AND active=1").get(changes.trainer_id)) return;
        draft.trainer_id = changes.trainer_id;
      }
      if ("type" in changes) {
        if (!["request", "reply", "note"].includes(changes.type)) return;
        draft.type = changes.type;
      }
      if (draft.type === "reply") {
        const choices = candidates(db, draft.trainer_id).filter((task) => task.id !== messageId);
        if ("task_id" in changes) {
          if (!choices.some((task) => task.id === changes.task_id)) return;
          draft.task_id = changes.task_id;
        } else if (!choices.some((task) => task.id === draft.task_id)) {
          draft.task_id = choices[0]?.id ?? null;
        }
      } else {
        draft.task_id = null;
      }
      db.prepare("UPDATE messages SET draft = ? WHERE id = ?").run(JSON.stringify(draft), messageId);
      return draft;
    }
    function commitCorrection(db, messageId) {
      const message = getMessage(db, messageId);
      if (!message?.draft) return message;
      const draft = JSON.parse(message.draft);
      if (draft.trainer_id !== message.trainer_id && draft.trainer_id != null && !db.prepare("SELECT 1 FROM trainers WHERE id=? AND active=1").get(draft.trainer_id)) {
        db.prepare("UPDATE messages SET draft=NULL WHERE id=?").run(messageId);
        return getMessage(db, messageId);
      }
      if (draft.task_id != null) {
        const target = db.prepare("SELECT trainer_id FROM tasks WHERE id = ?").get(draft.task_id);
        if (!target || target.trainer_id !== draft.trainer_id) {
          stageCorrection(db, messageId, {});
          return getMessage(db, messageId);
        }
      }
      if (message.type === "request" && (draft.type !== "request" || draft.trainer_id !== message.trainer_id)) {
        db.prepare(`UPDATE messages SET task_id = NULL, review = 'pending'
      WHERE type = 'reply' AND task_id = ?`).run(messageId);
        db.prepare("UPDATE messages SET candidate_id = NULL WHERE candidate_id = ?").run(messageId);
        if (draft.type === "request") {
          db.prepare("UPDATE tasks SET trainer_id = ? WHERE id = ?").run(draft.trainer_id, messageId);
          recompute(db, messageId);
        } else {
          db.prepare("DELETE FROM tasks WHERE id = ?").run(messageId);
        }
      }
      db.prepare("UPDATE messages SET trainer_id = ?, type = ?, candidate_id = ?, draft = NULL WHERE id = ?").run(draft.trainer_id, draft.type, draft.task_id, messageId);
      if (draft.type === "reply" && draft.task_id != null) {
        return confirmReply(db, messageId, draft.task_id);
      }
      const review = draft.type === "note" && draft.trainer_id ? "recorded" : "pending";
      db.prepare("UPDATE messages SET task_id = NULL, outcome = NULL, review = ? WHERE id = ?").run(review, messageId);
      if (message.type === "reply" && message.task_id != null) recompute(db, message.task_id);
      if (draft.type === "request") ensureTask(db, getMessage(db, messageId));
      if (draft.type === "reply") return prepareReply(db, getMessage(db, messageId));
      return getMessage(db, messageId);
    }
    module.exports = { stageCorrection, commitCorrection };
  }
});

// node_modules/write-excel-file/modules/export/convertFileContentToUint8ArrayUniversal.js
function convertFileContentToUint8Array(fileContent) {
  if (fileContent instanceof Blob) {
    return blobToUint8Array(fileContent);
  }
  throw new Error("Unsupported file content type. Expected a `Blob`");
}
function blobToUint8Array(blob) {
  return blob.arrayBuffer().then(function(arrayBuffer) {
    return new Uint8Array(arrayBuffer);
  });
}
var init_convertFileContentToUint8ArrayUniversal = __esm({
  "node_modules/write-excel-file/modules/export/convertFileContentToUint8ArrayUniversal.js"() {
  }
});

// node_modules/fflate/esm/index.mjs
import { createRequire } from "module";
function deflate(data, opts, cb) {
  if (!cb)
    cb = opts, opts = {};
  if (typeof cb != "function")
    err(7);
  return cbify(data, opts, [
    bDflt
  ], function(ev) {
    return pbf(deflateSync(ev.data[0], ev.data[1]));
  }, 0, cb);
}
function deflateSync(data, opts) {
  return dopt(data, opts || {}, 0, 0);
}
function strToU8(str, latin1) {
  if (latin1) {
    var ar_1 = new u8(str.length);
    for (var i2 = 0; i2 < str.length; ++i2)
      ar_1[i2] = str.charCodeAt(i2);
    return ar_1;
  }
  if (te)
    return te.encode(str);
  var l = str.length;
  var ar = new u8(str.length + (str.length >> 1));
  var ai = 0;
  var w = function(v) {
    ar[ai++] = v;
  };
  for (var i2 = 0; i2 < l; ++i2) {
    if (ai + 5 > ar.length) {
      var n = new u8(ai + 8 + (l - i2 << 1));
      n.set(ar);
      ar = n;
    }
    var c = str.charCodeAt(i2);
    if (c < 128 || latin1)
      w(c);
    else if (c < 2048)
      w(192 | c >> 6), w(128 | c & 63);
    else if (c > 55295 && c < 57344)
      c = 65536 + ((c & 1023) << 10) | str.charCodeAt(++i2) & 1023, w(240 | c >> 18), w(128 | c >> 12 & 63), w(128 | c >> 6 & 63), w(128 | c & 63);
    else
      w(224 | c >> 12), w(128 | c >> 6 & 63), w(128 | c & 63);
  }
  return slc(ar, 0, ai);
}
function zip(data, opts, cb) {
  if (!cb)
    cb = opts, opts = {};
  if (typeof cb != "function")
    err(7);
  var r = /* @__PURE__ */ Object.create(null);
  fltn(data, "", r, opts);
  var k = Object.keys(r);
  var lft = k.length, o = 0, tot = 0;
  var slft = lft, files2 = new Array(lft);
  var term = [];
  var tAll = function() {
    for (var i3 = 0; i3 < term.length; ++i3)
      term[i3]();
  };
  var cbd = function(a, b) {
    mt(function() {
      cb(a, b);
    });
  };
  mt(function() {
    cbd = cb;
  });
  var cbf = function() {
    var out = new u8(tot + zfl(slft, o)), oe = o, cdl = tot - o;
    for (var i3 = 0; i3 < slft; ++i3) {
      var f = files2[i3];
      try {
        out.set(f.c, wzh(out, f.o, f, f.f, f.u, f.c.length, -1));
        o = wzh(out, o, f, f.f, f.u, f.c.length, f.o, f.m);
      } catch (e) {
        return cbd(e, null);
      }
    }
    wzf(out, o, 0, files2.length, cdl, oe);
    cbd(null, out);
  };
  if (!lft)
    cbf();
  var _loop_1 = function(i3) {
    var fn = k[i3];
    var _a2 = r[fn], file = _a2[0], p = _a2[1];
    var c = crc(), size = file.length;
    c.p(file);
    var f = strToU8(fn), s = f.length;
    var com = p.comment, m = com && strToU8(com), ms = m ? m.length : 0;
    var exl;
    var compression = p.level == 0 ? 0 : 8;
    var cbl = function(e, d) {
      if (e) {
        i3 = slft;
        tAll();
        cbd(e, null);
      } else {
        var l = d.length;
        files2[i3] = mrg(p, {
          size,
          crc: c.d(),
          c: d,
          f,
          m,
          u: s != fn.length || m && com.length != ms,
          o,
          compression
        });
        var linc = 30 + s + exl + z64es(size, l, -1) + l;
        tot += linc + 46 + s + exl + z64es(size, l, o) + ms;
        o += linc;
        if (!--lft)
          cbf();
      }
    };
    try {
      exl = exfl(p.extra);
      if (s > 65535)
        err(11);
      if (ms > 65535)
        err(15);
      if (!compression)
        cbl(null, file);
      else if (size < 16e4)
        mt(function() {
          try {
            cbl(null, deflateSync(file, p));
          } catch (e) {
            cbl(e, null);
          }
        });
      else
        term.push(deflate(file, p, cbl));
    } catch (e) {
      cbl(e, null);
    }
    out_i_1 = i3;
  };
  var out_i_1;
  for (var i2 = 0; i2 < slft; ++i2) {
    _loop_1(i2);
    i2 = out_i_1;
  }
  return tAll;
}
var require2, _a, Worker, isMarkedAsUntransferable, workerAdd, wk, u8, u16, i32, fleb, fdeb, clim, freb, _a, fl, revfl, _b, fd, revfd, rev, x, i, hMap, flt, i, i, i, i, fdt, i, flm, fdm, shft, slc, ec, err, wbits, wbits16, hTree, ln, lc, clen, wfblk, wblk, deo, et, dflt, crct, crc, dopt, mrg, wcln, ch, wrkr, bDflt, pbf, cbify, wbytes, wbytes8, fltn, te, td, tds, exfl, z64es, wzh, zfl, wzf, mt;
var init_esm = __esm({
  "node_modules/fflate/esm/index.mjs"() {
    require2 = createRequire("/");
    workerAdd = ";var __w=require('worker_threads');__w.parentPort.on('message',function(m){onmessage({data:m})}),postMessage=function(m,t){__w.parentPort.postMessage(m,t)},close=process.exit;self=global";
    try {
      _a = require2("worker_threads"), Worker = _a.Worker, isMarkedAsUntransferable = _a.isMarkedAsUntransferable;
    } catch (e) {
    }
    wk = Worker ? function(c, _, msg, cb) {
      var done = false;
      var w = new Worker(c + workerAdd, { eval: true }).on("error", function(e) {
        return cb(e, null);
      }).on("message", function(m) {
        return cb(null, m);
      }).on("exit", function(c2) {
        if (c2 && !done)
          cb(new Error("exited with code " + c2), null);
      });
      w.postMessage(msg);
      w.postMessage = function(msg2, transfer) {
        if (isMarkedAsUntransferable && transfer)
          transfer = transfer.filter(function(t) {
            return !isMarkedAsUntransferable(t);
          });
        Worker.prototype.postMessage.call(w, msg2, transfer);
      };
      w.terminate = function() {
        done = true;
        return Worker.prototype.terminate.call(w);
      };
      return w;
    } : function(_, __, ___, cb) {
      setImmediate(function() {
        return cb(new Error("async operations unsupported - update to Node 12+ (or Node 10-11 with the --experimental-worker CLI flag)"), null);
      });
      var NOP = function() {
      };
      return {
        terminate: NOP,
        postMessage: NOP
      };
    };
    u8 = Uint8Array;
    u16 = Uint16Array;
    i32 = Int32Array;
    fleb = new u8([
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      1,
      1,
      1,
      1,
      2,
      2,
      2,
      2,
      3,
      3,
      3,
      3,
      4,
      4,
      4,
      4,
      5,
      5,
      5,
      5,
      0,
      /* unused */
      0,
      0,
      /* impossible */
      0
    ]);
    fdeb = new u8([
      0,
      0,
      0,
      0,
      1,
      1,
      2,
      2,
      3,
      3,
      4,
      4,
      5,
      5,
      6,
      6,
      7,
      7,
      8,
      8,
      9,
      9,
      10,
      10,
      11,
      11,
      12,
      12,
      13,
      13,
      /* unused */
      0,
      0
    ]);
    clim = new u8([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);
    freb = function(eb, start) {
      var b = new u16(31);
      for (var i2 = 0; i2 < 31; ++i2) {
        b[i2] = start += 1 << eb[i2 - 1];
      }
      var r = new i32(b[30]);
      for (var i2 = 1; i2 < 30; ++i2) {
        for (var j = b[i2]; j < b[i2 + 1]; ++j) {
          r[j] = j - b[i2] << 5 | i2;
        }
      }
      return { b, r };
    };
    _a = freb(fleb, 2);
    fl = _a.b;
    revfl = _a.r;
    fl[28] = 258, revfl[258] = 28;
    _b = freb(fdeb, 0);
    fd = _b.b;
    revfd = _b.r;
    rev = new u16(32768);
    for (i = 0; i < 32768; ++i) {
      x = (i & 43690) >> 1 | (i & 21845) << 1;
      x = (x & 52428) >> 2 | (x & 13107) << 2;
      x = (x & 61680) >> 4 | (x & 3855) << 4;
      rev[i] = ((x & 65280) >> 8 | (x & 255) << 8) >> 1;
    }
    hMap = (function(cd, mb, r) {
      var s = cd.length;
      var i2 = 0;
      var l = new u16(mb);
      for (; i2 < s; ++i2) {
        if (cd[i2])
          ++l[cd[i2] - 1];
      }
      var le = new u16(mb);
      for (i2 = 1; i2 < mb; ++i2) {
        le[i2] = le[i2 - 1] + l[i2 - 1] << 1;
      }
      var co;
      if (r) {
        co = new u16(1 << mb);
        var rvb = 15 - mb;
        for (i2 = 0; i2 < s; ++i2) {
          if (cd[i2]) {
            var sv = i2 << 4 | cd[i2];
            var r_1 = mb - cd[i2];
            var v = le[cd[i2] - 1]++ << r_1;
            for (var m = v | (1 << r_1) - 1; v <= m; ++v) {
              co[rev[v] >> rvb] = sv;
            }
          }
        }
      } else {
        co = new u16(s);
        for (i2 = 0; i2 < s; ++i2) {
          if (cd[i2]) {
            co[i2] = rev[le[cd[i2] - 1]++] >> 15 - cd[i2];
          }
        }
      }
      return co;
    });
    flt = new u8(288);
    for (i = 0; i < 144; ++i)
      flt[i] = 8;
    for (i = 144; i < 256; ++i)
      flt[i] = 9;
    for (i = 256; i < 280; ++i)
      flt[i] = 7;
    for (i = 280; i < 288; ++i)
      flt[i] = 8;
    fdt = new u8(32);
    for (i = 0; i < 32; ++i)
      fdt[i] = 5;
    flm = /* @__PURE__ */ hMap(flt, 9, 0);
    fdm = /* @__PURE__ */ hMap(fdt, 5, 0);
    shft = function(p) {
      return (p + 7) / 8 | 0;
    };
    slc = function(v, s, e) {
      if (s == null || s < 0)
        s = 0;
      if (e == null || e > v.length)
        e = v.length;
      return new u8(v.subarray(s, e));
    };
    ec = [
      "unexpected EOF",
      "invalid block type",
      "invalid length/literal",
      "invalid distance",
      "stream finished",
      "no stream handler",
      ,
      // determined by compression function
      "no callback",
      "invalid UTF-8 data",
      "invalid extra field",
      "date not in range 1980-2099",
      "filename too long",
      "stream finishing",
      "invalid zip data",
      // determined by unknown compression method
      "comment too long"
    ];
    err = function(ind, msg, nt) {
      var e = new Error(msg || ec[ind]);
      e.code = ind;
      if (Error.captureStackTrace)
        Error.captureStackTrace(e, err);
      if (!nt)
        throw e;
      return e;
    };
    wbits = function(d, p, v) {
      v <<= p & 7;
      var o = p / 8 | 0;
      d[o] |= v;
      d[o + 1] |= v >> 8;
    };
    wbits16 = function(d, p, v) {
      v <<= p & 7;
      var o = p / 8 | 0;
      d[o] |= v;
      d[o + 1] |= v >> 8;
      d[o + 2] |= v >> 16;
    };
    hTree = function(d, mb) {
      var t = [];
      for (var i2 = 0; i2 < d.length; ++i2) {
        if (d[i2])
          t.push({ s: i2, f: d[i2] });
      }
      var s = t.length;
      var t2 = t.slice();
      if (s <= 1) {
        var c = s && t[0].s;
        var v = new u8(c + 1);
        v[c] = 1;
        return { t: v, l: 1 };
      }
      t.sort(function(a, b) {
        return a.f - b.f;
      });
      t.push({ s: -1, f: 25001 });
      var l = t[0], r = t[1], i0 = 0, i1 = 1, i22 = 2;
      t[0] = { s: -1, f: l.f + r.f, l, r };
      while (i1 != s - 1) {
        l = t[t[i0].f < t[i22].f ? i0++ : i22++];
        r = t[i0 != i1 && t[i0].f < t[i22].f ? i0++ : i22++];
        t[i1++] = { s: -1, f: l.f + r.f, l, r };
      }
      var maxSym = t2[0].s;
      for (var i2 = 1; i2 < s; ++i2) {
        if (t2[i2].s > maxSym)
          maxSym = t2[i2].s;
      }
      var tr = new u16(maxSym + 1);
      var mbt = ln(t[i1 - 1], tr, 0);
      if (mbt > mb) {
        var i2 = 0, dt = 0;
        var lft = mbt - mb, cst = 1 << lft;
        t2.sort(function(a, b) {
          return tr[b.s] - tr[a.s] || a.f - b.f;
        });
        for (; i2 < s; ++i2) {
          var i2_1 = t2[i2].s;
          if (tr[i2_1] > mb) {
            dt += cst - (1 << mbt - tr[i2_1]);
            tr[i2_1] = mb;
          } else
            break;
        }
        dt >>= lft;
        while (dt > 0) {
          var i2_2 = t2[i2].s;
          if (tr[i2_2] < mb)
            dt -= 1 << mb - tr[i2_2]++ - 1;
          else
            ++i2;
        }
        for (; i2 >= 0 && dt; --i2) {
          var i2_3 = t2[i2].s;
          if (tr[i2_3] == mb) {
            --tr[i2_3];
            ++dt;
          }
        }
        mbt = mb;
      }
      return { t: new u8(tr), l: mbt };
    };
    ln = function(n, l, d) {
      return n.s == -1 ? Math.max(ln(n.l, l, d + 1), ln(n.r, l, d + 1)) : l[n.s] = d;
    };
    lc = function(c) {
      var s = c.length;
      while (s && !c[--s])
        ;
      var cl = new u16(++s);
      var cli = 0, cln = c[0], cls = 1;
      var w = function(v) {
        cl[cli++] = v;
      };
      for (var i2 = 1; i2 <= s; ++i2) {
        if (c[i2] == cln && i2 != s)
          ++cls;
        else {
          if (!cln && cls > 2) {
            for (; cls > 138; cls -= 138)
              w(32754);
            if (cls > 2) {
              w(cls > 10 ? cls - 11 << 5 | 28690 : cls - 3 << 5 | 12305);
              cls = 0;
            }
          } else if (cls > 3) {
            w(cln), --cls;
            for (; cls > 6; cls -= 6)
              w(8304);
            if (cls > 2)
              w(cls - 3 << 5 | 8208), cls = 0;
          }
          while (cls--)
            w(cln);
          cls = 1;
          cln = c[i2];
        }
      }
      return { c: cl.subarray(0, cli), n: s };
    };
    clen = function(cf, cl) {
      var l = 0;
      for (var i2 = 0; i2 < cl.length; ++i2)
        l += cf[i2] * cl[i2];
      return l;
    };
    wfblk = function(out, pos, dat) {
      var s = dat.length;
      var o = shft(pos + 2);
      out[o] = s;
      out[o + 1] = s >> 8;
      out[o + 2] = out[o] ^ 255;
      out[o + 3] = out[o + 1] ^ 255;
      for (var i2 = 0; i2 < s; ++i2)
        out[o + i2 + 4] = dat[i2];
      return (o + 4 + s) * 8;
    };
    wblk = function(dat, out, final, syms, lf, df, eb, li, bs, bl, p) {
      wbits(out, p++, final);
      ++lf[256];
      var _a2 = hTree(lf, 15), dlt = _a2.t, mlb = _a2.l;
      var _b2 = hTree(df, 15), ddt = _b2.t, mdb = _b2.l;
      var _c = lc(dlt), lclt = _c.c, nlc = _c.n;
      var _d = lc(ddt), lcdt = _d.c, ndc = _d.n;
      var lcfreq = new u16(19);
      for (var i2 = 0; i2 < lclt.length; ++i2)
        ++lcfreq[lclt[i2] & 31];
      for (var i2 = 0; i2 < lcdt.length; ++i2)
        ++lcfreq[lcdt[i2] & 31];
      var _e = hTree(lcfreq, 7), lct = _e.t, mlcb = _e.l;
      var nlcc = 19;
      for (; nlcc > 4 && !lct[clim[nlcc - 1]]; --nlcc)
        ;
      var flen = bl + 5 << 3;
      var ftlen = clen(lf, flt) + clen(df, fdt) + eb;
      var dtlen = clen(lf, dlt) + clen(df, ddt) + eb + 14 + 3 * nlcc + clen(lcfreq, lct) + 2 * lcfreq[16] + 3 * lcfreq[17] + 7 * lcfreq[18];
      if (bs >= 0 && flen <= ftlen && flen <= dtlen)
        return wfblk(out, p, dat.subarray(bs, bs + bl));
      var lm, ll, dm, dl;
      wbits(out, p, 1 + (dtlen < ftlen)), p += 2;
      if (dtlen < ftlen) {
        lm = hMap(dlt, mlb, 0), ll = dlt, dm = hMap(ddt, mdb, 0), dl = ddt;
        var llm = hMap(lct, mlcb, 0);
        wbits(out, p, nlc - 257);
        wbits(out, p + 5, ndc - 1);
        wbits(out, p + 10, nlcc - 4);
        p += 14;
        for (var i2 = 0; i2 < nlcc; ++i2)
          wbits(out, p + 3 * i2, lct[clim[i2]]);
        p += 3 * nlcc;
        var lcts = [lclt, lcdt];
        for (var it = 0; it < 2; ++it) {
          var clct = lcts[it];
          for (var i2 = 0; i2 < clct.length; ++i2) {
            var len = clct[i2] & 31;
            wbits(out, p, llm[len]), p += lct[len];
            if (len > 15)
              wbits(out, p, clct[i2] >> 5 & 127), p += clct[i2] >> 12;
          }
        }
      } else {
        lm = flm, ll = flt, dm = fdm, dl = fdt;
      }
      for (var i2 = 0; i2 < li; ++i2) {
        var sym = syms[i2];
        if (sym > 255) {
          var len = sym >> 18 & 31;
          wbits16(out, p, lm[len + 257]), p += ll[len + 257];
          if (len > 7)
            wbits(out, p, sym >> 23 & 31), p += fleb[len];
          var dst = sym & 31;
          wbits16(out, p, dm[dst]), p += dl[dst];
          if (dst > 3)
            wbits16(out, p, sym >> 5 & 8191), p += fdeb[dst];
        } else {
          wbits16(out, p, lm[sym]), p += ll[sym];
        }
      }
      wbits16(out, p, lm[256]);
      return p + ll[256];
    };
    deo = /* @__PURE__ */ new i32([65540, 131080, 131088, 131104, 262176, 1048704, 1048832, 2114560, 2117632]);
    et = /* @__PURE__ */ new u8(0);
    dflt = function(dat, lvl, plvl, pre, post, st) {
      var s = st.z == null ? dat.length : st.z;
      var o = new u8(pre + s + 5 * (1 + Math.ceil(s / 7e3)) + post);
      var w = o.subarray(pre, o.length - post);
      var lst = st.l;
      var pos = (st.r || 0) & 7, wi = st.w || 0;
      if (lvl) {
        if (pos)
          w[0] = st.r >> 3;
        var opt = deo[lvl - 1];
        var n = opt >> 13, c = opt & 8191;
        var msk_1 = (1 << plvl) - 1;
        var prev = st.p || new u16(32768), head = st.h || new u16(msk_1 + 1);
        var bs1_1 = Math.ceil(plvl / 3), bs2_1 = 2 * bs1_1;
        var hsh = function(i3) {
          return (dat[i3] ^ dat[i3 + 1] << bs1_1 ^ dat[i3 + 2] << bs2_1) & msk_1;
        };
        var syms = new i32(25e3);
        var lf = new u16(288), df = new u16(32);
        var lc_1 = 0, eb = 0, i2 = st.i || 0, li = 0, bs = wi;
        for (; i2 + 2 < s; ++i2) {
          var hv = hsh(i2);
          var imod = i2 & 32767, pimod = head[hv];
          prev[imod] = pimod;
          head[hv] = imod;
          if (wi <= i2) {
            var rem = s - i2;
            if ((lc_1 > 7e3 || li > 24576) && (rem > 423 || !lst)) {
              pos = wblk(dat, w, 0, syms, lf, df, eb, li, bs, i2 - bs, pos);
              li = lc_1 = eb = 0, bs = i2;
              for (var j = 0; j < 286; ++j)
                lf[j] = 0;
              for (var j = 0; j < 30; ++j)
                df[j] = 0;
            }
            var l = 2, d = 0, ch_1 = c, dif = imod - pimod & 32767;
            if (rem > 2 && hv == hsh(i2 - dif)) {
              var maxn = Math.min(n, rem) - 1;
              var maxd = Math.min(32767, i2);
              var ml = Math.min(258, rem);
              while (dif <= maxd && --ch_1 && imod != pimod) {
                if (dat[i2 + l] == dat[i2 + l - dif]) {
                  var nl = 0;
                  for (; nl < ml && dat[i2 + nl] == dat[i2 + nl - dif]; ++nl)
                    ;
                  if (nl > l) {
                    l = nl, d = dif;
                    if (nl > maxn)
                      break;
                    var mmd = Math.min(dif, nl - 2);
                    var md = 0;
                    for (var j = 0; j < mmd; ++j) {
                      var ti = i2 - dif + j & 32767;
                      var pti = prev[ti];
                      var cd = ti - pti & 32767;
                      if (cd > md)
                        md = cd, pimod = ti;
                    }
                  }
                }
                imod = pimod, pimod = prev[imod];
                dif += imod - pimod & 32767;
              }
            }
            if (d) {
              syms[li++] = 268435456 | revfl[l] << 18 | revfd[d];
              var lin = revfl[l] & 31, din = revfd[d] & 31;
              eb += fleb[lin] + fdeb[din];
              ++lf[257 + lin];
              ++df[din];
              wi = i2 + l;
              ++lc_1;
            } else {
              syms[li++] = dat[i2];
              ++lf[dat[i2]];
            }
          }
        }
        for (i2 = Math.max(i2, wi); i2 < s; ++i2) {
          syms[li++] = dat[i2];
          ++lf[dat[i2]];
        }
        pos = wblk(dat, w, lst, syms, lf, df, eb, li, bs, i2 - bs, pos);
        if (!lst) {
          st.r = pos & 7 | w[pos / 8 | 0] << 3;
          pos -= 7;
          st.h = head, st.p = prev, st.i = i2;
        }
      } else {
        var z = Math.max(s, wi + lst);
        for (var i2 = wi; i2 < z; i2 += 65535) {
          var e = i2 + 65535;
          if (e >= s) {
            w[pos / 8 | 0] = lst;
            e = s;
          }
          pos = wfblk(w, pos + 1, dat.subarray(i2, e));
        }
        st.i = s;
      }
      return slc(o, 0, pre + shft(pos) + post);
    };
    crct = /* @__PURE__ */ (function() {
      var t = new Int32Array(256);
      for (var i2 = 0; i2 < 256; ++i2) {
        var c = i2, k = 9;
        while (--k)
          c = (c & 1 && -306674912) ^ c >>> 1;
        t[i2] = c;
      }
      return t;
    })();
    crc = function() {
      var c = -1;
      return {
        p: function(d) {
          var cr = c;
          for (var i2 = 0; i2 < d.length; ++i2)
            cr = crct[cr & 255 ^ d[i2]] ^ cr >>> 8;
          c = cr;
        },
        d: function() {
          return ~c;
        }
      };
    };
    dopt = function(dat, opt, pre, post, st) {
      if (!st) {
        st = { l: 1 };
        if (opt.dictionary) {
          var dict = opt.dictionary.subarray(-32768);
          var newDat = new u8(dict.length + dat.length);
          newDat.set(dict);
          newDat.set(dat, dict.length);
          dat = newDat;
          st.w = dict.length;
        }
      }
      return dflt(dat, opt.level == null ? 6 : opt.level, opt.mem == null ? st.l ? Math.ceil(Math.max(8, Math.min(13, Math.log(dat.length))) * 1.5) : 20 : 12 + opt.mem, pre, post, st);
    };
    mrg = function(a, b) {
      var o = {};
      for (var k in a)
        o[k] = a[k];
      for (var k in b)
        o[k] = b[k];
      return o;
    };
    wcln = function(fn, fnStr, td2) {
      var dt = fn();
      var st = fn.toString();
      var ks = st.slice(st.indexOf("[") + 1, st.lastIndexOf("]")).replace(/\s+/g, "").split(",");
      for (var i2 = 0; i2 < dt.length; ++i2) {
        var v = dt[i2], k = ks[i2];
        if (typeof v == "function") {
          fnStr += ";" + k + "=";
          var st_1 = v.toString();
          if (v.prototype) {
            if (st_1.indexOf("[native code]") != -1) {
              var spInd = st_1.indexOf(" ", 8) + 1;
              fnStr += st_1.slice(spInd, st_1.indexOf("(", spInd));
            } else {
              fnStr += st_1;
              for (var t in v.prototype)
                fnStr += ";" + k + ".prototype." + t + "=" + v.prototype[t].toString();
            }
          } else
            fnStr += st_1;
        } else
          td2[k] = v;
      }
      return fnStr;
    };
    ch = [];
    wrkr = function(fns, init, exec, id, cb) {
      if (!ch[id]) {
        var fnStr = "", td_1 = {};
        for (var i2 = 0; i2 < fns.length; ++i2)
          fnStr = wcln(fns[i2], fnStr, td_1);
        ch[id] = { c: fnStr, e: td_1 };
      }
      var td2 = mrg({}, ch[id].e);
      return wk(ch[id].c + ";$x$=" + exec.toString() + ";onmessage=function(e){for(var k in e.data)self[k]=e.data[k];" + init + "}", id, td2, cb);
    };
    bDflt = function() {
      return [u8, u16, i32, fleb, fdeb, clim, revfl, revfd, flm, flt, fdm, fdt, rev, deo, et, hMap, wbits, wbits16, hTree, ln, lc, clen, wfblk, wblk, shft, slc, dflt, dopt, deflateSync, pbf];
    };
    pbf = function(msg) {
      return postMessage(msg, [msg.buffer]);
    };
    cbify = function(dat, opts, fns, exec, id, cb) {
      var w = wrkr(fns, "onmessage=$x$", exec, id, function(err2, dat2) {
        w.terminate();
        cb(err2, dat2);
      });
      w.postMessage([dat, opts], opts.consume ? [dat.buffer] : []);
      return function() {
        w.terminate();
      };
    };
    wbytes = function(d, b, v) {
      for (; v; ++b)
        d[b] = v, v >>>= 8;
    };
    wbytes8 = function(d, b, v) {
      for (; v; ++b)
        v -= d[b] = v % 256, v /= 256;
    };
    fltn = function(d, p, t, o) {
      for (var k in d) {
        var val = d[k], n = p + k, op = o;
        if (Array.isArray(val))
          op = mrg(o, val[1]), val = val[0];
        if (ArrayBuffer.isView(val))
          t[n] = [val, op];
        else {
          t[n += "/"] = [new u8(0), op];
          fltn(val, n, t, o);
        }
      }
    };
    te = typeof TextEncoder != "undefined" && /* @__PURE__ */ new TextEncoder();
    td = typeof TextDecoder != "undefined" && /* @__PURE__ */ new TextDecoder();
    tds = 0;
    try {
      td.decode(et, { stream: true });
      tds = 1;
    } catch (e) {
    }
    exfl = function(ex) {
      var le = 0;
      if (ex) {
        for (var k in ex) {
          var l = ex[k].length;
          le += l + 4;
        }
      }
      if (le > 65535)
        err(9);
      return le;
    };
    z64es = function(su, sc, lh) {
      return Math.max(su, sc, lh) > 4294967295 ? lh < 0 ? 20 : 28 : 0;
    };
    wzh = function(d, b, f, fn, u, c, ce, co) {
      var fl2 = fn.length, col = co && co.length;
      var ex = f.extra, su = f.size;
      if (ex && ex[1])
        err(9);
      wbytes(d, b, ce >= 0 ? 33639248 : 67324752), b += 4;
      if (ce >= 0)
        d[b++] = 20, d[b++] = f.os;
      d[b] = 20, b += 2;
      d[b++] = f.flag << 1 | (c < 0 && 8), d[b++] = u && 8;
      d[b++] = f.compression, d[b++] = f.compression >> 8;
      var dt = new Date(f.mtime == null ? Date.now() : f.mtime), y = dt.getFullYear() - 1980;
      if (y < 0 || y > 119)
        err(10);
      wbytes(d, b, y << 25 | dt.getMonth() + 1 << 21 | dt.getDate() << 16 | dt.getHours() << 11 | dt.getMinutes() << 5 | dt.getSeconds() >> 1), b += 4;
      if (c >= 0) {
        var z64s = z64es(su, c, ce);
        if (z64s) {
          var z64e = new u8(z64s - 4);
          ex = mrg(ex || {}, { 1: z64e });
          wbytes8(z64e, 0, su);
          wbytes8(z64e, 8, c);
          if (ce >= 0) {
            wbytes8(z64e, 16, ce);
            ce = 4294967295;
          }
          su = c = 4294967295;
        }
        wbytes(d, b, f.crc);
        wbytes(d, b + 4, c);
        wbytes(d, b + 8, su);
      }
      wbytes(d, b + 12, fl2);
      wbytes(d, b + 14, exfl(ex)), b += 16;
      if (ce >= 0) {
        wbytes(d, b, col);
        wbytes(d, b + 6, f.attrs);
        wbytes(d, b + 10, ce), b += 14;
      }
      d.set(fn, b);
      b += fl2;
      for (var k in ex) {
        var exf = ex[k], l = exf.length;
        wbytes(d, b, +k);
        wbytes(d, b + 2, l);
        d.set(exf, b + 4), b += 4 + l;
      }
      if (col)
        d.set(co, b), b += col;
      return b;
    };
    zfl = function(c, e) {
      return c > 65535 || e > 4294967295 ? 98 : 22;
    };
    wzf = function(o, b, p, c, d, e) {
      if (c > 65535 || e > 4294967295) {
        wbytes(o, b, 101075792);
        o[b + 4] = 44;
        o[b + 12] = o[b + 14] = 45;
        wbytes8(o, b + 24, c);
        wbytes8(o, b + 32, c);
        wbytes8(o, b + 40, d);
        wbytes8(o, b + 48, e);
        wbytes(o, b + 56, 117853008);
        wbytes8(o, b + 64, b + p);
        o[b + 72] = 1;
        c = 65535, d = e = 4294967295, b += 76;
      }
      wbytes(o, b, 101010256);
      wbytes(o, b + 8, c);
      wbytes(o, b + 10, c);
      wbytes(o, b + 12, d);
      wbytes(o, b + 16, e);
    };
    mt = typeof queueMicrotask == "function" ? queueMicrotask : typeof setTimeout == "function" ? setTimeout : function(fn) {
      fn();
    };
  }
});

// node_modules/write-excel-file/modules/zip/zipToArrayBuffer.js
function zipToArrayBuffer(files2) {
  return zipAsync(files2).then(function(uint8Array) {
    return uint8Array.buffer;
  });
}
function zipAsync(files2) {
  return new Promise(function(resolve, reject) {
    zip(files2, function(error, archive) {
      if (error) {
        reject(error);
      } else {
        resolve(archive);
      }
    });
  });
}
var init_zipToArrayBuffer = __esm({
  "node_modules/write-excel-file/modules/zip/zipToArrayBuffer.js"() {
    init_esm();
  }
});

// node_modules/write-excel-file/modules/export/convertFilesContentToUint8Arrays.js
function convertFilesContentToUint8Arrays(files2, convertFileContentToUint8Array2) {
  var convertedFiles = {};
  return Promise.all(Object.keys(files2).map(function(key) {
    if (files2[key] instanceof Uint8Array) {
      convertedFiles[key] = files2[key];
    } else if (typeof files2[key] === "string") {
      convertedFiles[key] = convertStringToUint8Array(files2[key]);
    } else {
      return convertFileContentToUint8Array2(files2[key]).then(function(uint8Array) {
        convertedFiles[key] = uint8Array;
      });
    }
  })).then(function() {
    return convertedFiles;
  });
}
function convertStringToUint8Array(string) {
  return strToU8(string);
}
var init_convertFilesContentToUint8Arrays = __esm({
  "node_modules/write-excel-file/modules/export/convertFilesContentToUint8Arrays.js"() {
    init_esm();
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/features/getAdditionalContent.js
function _createForOfIteratorHelperLoose(r, e) {
  var t = "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (t) return (t = t.call(r)).next.bind(t);
  if (Array.isArray(r) || (t = _unsupportedIterableToArray(r)) || e && r && "number" == typeof r.length) {
    t && (r = t);
    var o = 0;
    return function() {
      return o >= r.length ? { done: true } : { done: false, value: r[o++] };
    };
  }
  throw new TypeError("Invalid attempt to iterate non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray(r, a) : void 0;
  }
}
function _arrayLikeToArray(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function getAdditionalContent(fileName, features, sheetOptions, properties) {
  var content = "";
  for (var _iterator = _createForOfIteratorHelperLoose(features), _step; !(_step = _iterator()).done; ) {
    var feature = _step.value;
    var transform4 = feature.files && feature.files.transform && feature.files.transform[fileName];
    if (transform4 && transform4.insert) {
      var insertedContent = transform4.insert(sheetOptions, properties);
      if (insertedContent) {
        content += insertedContent;
      }
    }
  }
  return content;
}
var init_getAdditionalContent = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/features/getAdditionalContent.js"() {
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/features/transformContent.js
function _createForOfIteratorHelperLoose2(r, e) {
  var t = "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (t) return (t = t.call(r)).next.bind(t);
  if (Array.isArray(r) || (t = _unsupportedIterableToArray2(r)) || e && r && "number" == typeof r.length) {
    t && (r = t);
    var o = 0;
    return function() {
      return o >= r.length ? { done: true } : { done: false, value: r[o++] };
    };
  }
  throw new TypeError("Invalid attempt to iterate non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray2(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray2(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray2(r, a) : void 0;
  }
}
function _arrayLikeToArray2(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function transformContent(content, fileName, features, sheetOptions, properties) {
  for (var _iterator = _createForOfIteratorHelperLoose2(features), _step; !(_step = _iterator()).done; ) {
    var feature = _step.value;
    var transform4 = feature.files && feature.files.transform && feature.files.transform[fileName];
    if (transform4 && transform4.transform) {
      content = transform4.transform(content, sheetOptions, properties);
    }
  }
  return content;
}
var init_transformContent = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/features/transformContent.js"() {
  }
});

// node_modules/write-excel-file/modules/xml/escapeXmlSpecialCharacters.js
function escapeXmlSpecialCharacters(string, _ref) {
  var isAttributeValue = _ref.isAttributeValue;
  string = replaceAll(string, "&", "&amp;");
  string = replaceAll(string, ">", "&gt;");
  string = replaceAll(string, "<", "&lt;");
  if (isAttributeValue) {
    string = replaceAll(string, "'", "&apos;");
    string = replaceAll(string, '"', "&quot;");
  }
  return string;
}
function replaceAll(string, replacedSubstring, replacementSubstring) {
  if (string.replaceAll) {
    return string.replaceAll(replacedSubstring, replacementSubstring);
  }
  return string.replace(new RegExp(replacedSubstring, "g"), replacementSubstring);
}
var init_escapeXmlSpecialCharacters = __esm({
  "node_modules/write-excel-file/modules/xml/escapeXmlSpecialCharacters.js"() {
  }
});

// node_modules/write-excel-file/modules/xml/removeInvalidXmlCharacters.js
function removeInvalidXmlCharacters(string) {
  string = string.replace(INVALID_CHARACTERS, "");
  string = string.replace(DISCOURAGED_CHARACTERS, "");
  return string;
}
var INVALID_CHARACTERS, DISCOURAGED_CHARACTERS;
var init_removeInvalidXmlCharacters = __esm({
  "node_modules/write-excel-file/modules/xml/removeInvalidXmlCharacters.js"() {
    INVALID_CHARACTERS = /((?:[\0-\x08\x0B\f\x0E-\x1F\uFFFD\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]))/g;
    DISCOURAGED_CHARACTERS = new RegExp("([\\x7F-\\x84]|[\\x86-\\x9F]|[\\uFDD0-\\uFDEF]|(?:\\uD83F[\\uDFFE\\uDFFF])|(?:\\uD87F[\\uDFFE\\uDFFF])|(?:\\uD8BF[\\uDFFE\\uDFFF])|(?:\\uD8FF[\\uDFFE\\uDFFF])|(?:\\uD93F[\\uDFFE\\uDFFF])|(?:\\uD97F[\\uDFFE\\uDFFF])|(?:\\uD9BF[\\uDFFE\\uDFFF])|(?:\\uD9FF[\\uDFFE\\uDFFF])|(?:\\uDA3F[\\uDFFE\\uDFFF])|(?:\\uDA7F[\\uDFFE\\uDFFF])|(?:\\uDABF[\\uDFFE\\uDFFF])|(?:\\uDAFF[\\uDFFE\\uDFFF])|(?:\\uDB3F[\\uDFFE\\uDFFF])|(?:\\uDB7F[\\uDFFE\\uDFFF])|(?:\\uDBBF[\\uDFFE\\uDFFF])|(?:\\uDBFF[\\uDFFE\\uDFFF])(?:[\\0-\\t\\x0B\\f\\x0E-\\u2027\\u202A-\\uD7FF\\uE000-\\uFFFF]|[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]|[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?:[^\\uD800-\\uDBFF]|^)[\\uDC00-\\uDFFF]))", "g");
  }
});

// node_modules/write-excel-file/modules/xml/sanitizeAttributeValue.js
function sanitizeAttributeValue(attributeValue) {
  if (typeof attributeValue !== "string") {
    throw new TypeError("Argument must be a string");
  }
  attributeValue = removeInvalidXmlCharacters(attributeValue);
  return escapeXmlSpecialCharacters(attributeValue, {
    isAttributeValue: true
  });
}
var init_sanitizeAttributeValue = __esm({
  "node_modules/write-excel-file/modules/xml/sanitizeAttributeValue.js"() {
    init_escapeXmlSpecialCharacters();
    init_removeInvalidXmlCharacters();
  }
});

// node_modules/write-excel-file/modules/xml/sanitizeAttributeName.js
function sanitizeAttributeName(attributeName) {
  if (typeof attributeName !== "string") {
    throw new TypeError("Argument must be a string");
  }
  attributeName = removeInvalidXmlCharacters(attributeName);
  return attributeName.replace(/[^a-zA-Z_0-9-.:]/g, "").replace(/^[^a-zA-Z_]+/, "");
}
var init_sanitizeAttributeName = __esm({
  "node_modules/write-excel-file/modules/xml/sanitizeAttributeName.js"() {
    init_removeInvalidXmlCharacters();
  }
});

// node_modules/write-excel-file/modules/xml/getAttributesString.js
function getAttributesString(attributes) {
  return Object.keys(attributes).map(function(name) {
    return "".concat(sanitizeAttributeName(name), '="').concat(sanitizeAttributeValue(String(attributes[name])), '"');
  }).reduce(function(combined, part) {
    return combined + " " + part;
  }, "");
}
var init_getAttributesString = __esm({
  "node_modules/write-excel-file/modules/xml/getAttributesString.js"() {
    init_sanitizeAttributeName();
    init_sanitizeAttributeValue();
  }
});

// node_modules/write-excel-file/modules/xml/getOpeningTagMarkup.js
function getOpeningTagMarkup(tagName, attributes) {
  return "<" + tagName + (attributes ? getAttributesString(attributes) : "") + ">";
}
var init_getOpeningTagMarkup = __esm({
  "node_modules/write-excel-file/modules/xml/getOpeningTagMarkup.js"() {
    init_getAttributesString();
  }
});

// node_modules/write-excel-file/modules/xml/getClosingTagMarkup.js
function getClosingTagMarkup(tagName) {
  return "</" + tagName + ">";
}
var init_getClosingTagMarkup = __esm({
  "node_modules/write-excel-file/modules/xml/getClosingTagMarkup.js"() {
  }
});

// node_modules/write-excel-file/modules/xml/getSelfClosingTagMarkup.js
function getSelfClosingTagMarkup(tagName, attributes) {
  return getOpeningTagMarkup(tagName, attributes).slice(0, -1) + "/>";
}
var init_getSelfClosingTagMarkup = __esm({
  "node_modules/write-excel-file/modules/xml/getSelfClosingTagMarkup.js"() {
    init_getOpeningTagMarkup();
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/features/getElementXml.js
function _createForOfIteratorHelperLoose3(r, e) {
  var t = "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (t) return (t = t.call(r)).next.bind(t);
  if (Array.isArray(r) || (t = _unsupportedIterableToArray3(r)) || e && r && "number" == typeof r.length) {
    t && (r = t);
    var o = 0;
    return function() {
      return o >= r.length ? { done: true } : { done: false, value: r[o++] };
    };
  }
  throw new TypeError("Invalid attempt to iterate non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray3(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray3(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray3(r, a) : void 0;
  }
}
function _arrayLikeToArray3(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function getElementXml(fileName, tagName, attributes, innerXml, index, properties, sheetOptionsOrSheetsOptions, features) {
  for (var _iterator = _createForOfIteratorHelperLoose3(features), _step; !(_step = _iterator()).done; ) {
    var feature = _step.value;
    var transform4 = feature.files && feature.files.transform && feature.files.transform[fileName];
    if (transform4 && transform4.transformElementAttributes) {
      attributes = transform4.transformElementAttributes(tagName, attributes || NO_ATTRIBUTES, index, sheetOptionsOrSheetsOptions, properties);
    }
  }
  if (innerXml) {
    return getOpeningTagMarkup(tagName, attributes) + innerXml + getClosingTagMarkup(tagName);
  } else {
    return getSelfClosingTagMarkup(tagName, attributes);
  }
}
var NO_ATTRIBUTES;
var init_getElementXml = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/features/getElementXml.js"() {
    init_getOpeningTagMarkup();
    init_getClosingTagMarkup();
    init_getSelfClosingTagMarkup();
    NO_ATTRIBUTES = {};
  }
});

// node_modules/write-excel-file/modules/xlsx/files/workbook.xml.js
function generateWorkbookXml(_ref) {
  var sheetIdsAndNames = _ref.sheetIdsAndNames, features = _ref.features, sheetsOptions = _ref.sheetsOptions;
  var tag = function tag2(tagName, attributes, innerXml, index) {
    return getElementXml("xl/workbook.xml", tagName, attributes, innerXml, index, EMPTY_OBJECT, sheetsOptions, features);
  };
  var xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:mx="http://schemas.microsoft.com/office/mac/excel/2008/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:mv="urn:schemas-microsoft-com:mac:vml" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:x14ac="http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main">' + // The order of elements is dictated by the XLSX spec.
  //
  // <workbookPr/>
  tag("workbookPr") + // <bookViews/>
  tag("bookViews", null, tag("workbookView", null, null, 0)) + // <sheets/>
  tag("sheets", null, sheetIdsAndNames.map(function(_ref2, i2) {
    var sheetId = _ref2.sheetId, sheetName = _ref2.sheetName;
    return tag("sheet", {
      "r:id": "rId".concat(sheetId),
      sheetId,
      name: sheetName
    }, null, i2);
  }).join("")) + // <definedNames/>
  tag("definedNames") + // <calcPr/>
  tag("calcPr") + // Apply any plugins that insert additional content to this XML.
  getAdditionalContent("xl/workbook.xml", features, sheetsOptions) + "</workbook>";
  xml = transformContent(xml, "xl/workbook.xml", features, sheetsOptions);
  return xml;
}
var EMPTY_OBJECT;
var init_workbook_xml = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/workbook.xml.js"() {
    init_getAdditionalContent();
    init_transformContent();
    init_getElementXml();
    EMPTY_OBJECT = {};
  }
});

// node_modules/write-excel-file/modules/xlsx/files/workbook.xml.rels.js
function generateWorkbookXmlRels(_ref) {
  var sheetIds = _ref.sheetIds, features = _ref.features, sheetsOptions = _ref.sheetsOptions;
  var xml = '<?xml version="1.0" ?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + sheetIds.map(function(id) {
    return '<Relationship Id="rId'.concat(id, '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet').concat(id, '.xml"/>');
  }).join("") + '<Relationship Id="rId'.concat(sheetIds.length + 1, '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>') + '<Relationship Id="rId'.concat(sheetIds.length + 2, '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>') + // Apply any plugins that insert additional content to this XML.
  getAdditionalContent("xl/_rels/workbook.xml.rels", features, sheetsOptions) + "</Relationships>";
  xml = transformContent(xml, "xl/_rels/workbook.xml.rels", features, sheetsOptions);
  return xml;
}
var init_workbook_xml_rels = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/workbook.xml.rels.js"() {
    init_getAdditionalContent();
    init_transformContent();
  }
});

// node_modules/write-excel-file/modules/xlsx/files/rels.js
function generateRelsXml(_ref) {
  var features = _ref.features, sheetsOptions = _ref.sheetsOptions;
  var xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId-workbook-1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' + // Apply any plugins that insert additional content to this XML.
  getAdditionalContent("_rels/.rels", features, sheetsOptions) + "</Relationships>";
  xml = transformContent(xml, "_rels/.rels", features, sheetsOptions);
  return xml;
}
var init_rels = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/rels.js"() {
    init_getAdditionalContent();
    init_transformContent();
  }
});

// node_modules/write-excel-file/modules/xlsx/files/[Content_Types].xml.js
function generateContentTypesXml(_ref) {
  var sheetIds = _ref.sheetIds, features = _ref.features, sheetsOptions = _ref.sheetsOptions;
  var xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default ContentType="application/xml" Extension="xml"/><Default ContentType="application/vnd.openxmlformats-package.relationships+xml" Extension="rels"/><Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml" PartName="/xl/workbook.xml"/><Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml" PartName="/xl/sharedStrings.xml"/><Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml" PartName="/xl/styles.xml"/>' + sheetIds.map(function(sheetId) {
    return '<Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml" PartName="/xl/worksheets/sheet'.concat(sheetId, '.xml"/>');
  }).join("") + sheetIds.map(function(sheetId) {
    return getDrawingContentTypeXml(sheetId);
  }).join("") + // Apply any plugins that insert additional content to this XML.
  getAdditionalContent("[Content_Types].xml", features, sheetsOptions) + "</Types>";
  xml = transformContent(xml, "[Content_Types].xml", features, sheetsOptions);
  return xml;
}
function getDrawingContentTypeXml(sheetId) {
  return '<Override ContentType="application/vnd.openxmlformats-officedocument.drawing+xml" PartName="/xl/drawings/drawing'.concat(sheetId, '.xml"/>');
}
var init_Content_Types_xml = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/[Content_Types].xml.js"() {
    init_getAdditionalContent();
    init_transformContent();
  }
});

// node_modules/write-excel-file/modules/xlsx/files/drawing.xml.js
function generateDrawingXml(_ref) {
  var sheetIndex = _ref.sheetIndex, sheetId = _ref.sheetId, sheetOptions = _ref.sheetOptions, features = _ref.features;
  var xml = DRAWING_XML_START + // Apply any plugins that insert additional content to this XML.
  getAdditionalContent("xl/drawings/drawing{id}.xml", features, sheetOptions, {
    sheetIndex,
    sheetId
  }) + DRAWING_XML_END;
  xml = transformContent(xml, "xl/drawings/drawing{id}.xml", features, sheetOptions, {
    sheetIndex,
    sheetId
  });
  return xml;
}
var DRAWING_XML_START, DRAWING_XML_END;
var init_drawing_xml = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/drawing.xml.js"() {
    init_getAdditionalContent();
    init_transformContent();
    DRAWING_XML_START = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">';
    DRAWING_XML_END = "</xdr:wsDr>";
  }
});

// node_modules/write-excel-file/modules/xlsx/files/drawing.xml.rels.js
function generateDrawingXmlRels(_ref) {
  var sheetIndex = _ref.sheetIndex, sheetId = _ref.sheetId, sheetOptions = _ref.sheetOptions, features = _ref.features;
  var xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + // Apply any plugins that insert additional content to this XML.
  getAdditionalContent("xl/drawings/_rels/drawing{id}.xml.rels", features, sheetOptions, {
    sheetIndex,
    sheetId
  }) + "</Relationships>";
  xml = transformContent(xml, "xl/drawings/_rels/drawing{id}.xml.rels", features, sheetOptions, {
    sheetIndex,
    sheetId
  });
  return xml;
}
var init_drawing_xml_rels = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/drawing.xml.rels.js"() {
    init_getAdditionalContent();
    init_transformContent();
  }
});

// node_modules/write-excel-file/modules/xlsx/files/sheet.xml/sheetViews.js
function generateSheetViews(tag, viewProperties, sheetIndex) {
  if (!hasView(viewProperties)) {
    return "";
  }
  var showGridLines = viewProperties.showGridLines, rightToLeft = viewProperties.rightToLeft, zoomScale = viewProperties.zoomScale;
  var sheetViewAttributes = {
    tabSelected: sheetIndex === 0 ? 1 : 0,
    // The first sheet is selected by default.
    workbookViewId: 0
  };
  if (showGridLines === false) {
    sheetViewAttributes.showGridLines = false;
  }
  if (rightToLeft) {
    sheetViewAttributes.rightToLeft = 1;
  }
  if (typeof zoomScale === "number") {
    sheetViewAttributes.zoomScale = Math.round(zoomScale * 100);
  }
  var sheetViewXml = tag("sheetView", sheetViewAttributes, null, 0);
  return tag("sheetViews", null, sheetViewXml);
}
function hasView(_ref) {
  var showGridLines = _ref.showGridLines, rightToLeft = _ref.rightToLeft, zoomScale = _ref.zoomScale;
  return showGridLines === false || rightToLeft || typeof zoomScale === "number";
}
var init_sheetViews = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/sheet.xml/sheetViews.js"() {
  }
});

// node_modules/write-excel-file/modules/xlsx/files/sheet.xml/column.js
function generateColumnDescription(tag, column, index) {
  if (!column) {
    return "";
  }
  var width = column.width;
  if (!width) {
    return "";
  }
  var columnNumber = index + 1;
  var attributes = {
    min: columnNumber,
    max: columnNumber,
    width,
    customWidth: 1
  };
  return tag("col", attributes, null, index);
}
var init_column = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/sheet.xml/column.js"() {
  }
});

// node_modules/write-excel-file/modules/xlsx/files/sheet.xml/columns.js
function generateColumnsDescription(tag, columns) {
  if (columns) {
    var columnsXml = columns.map(function(column, index) {
      return generateColumnDescription(tag, column, index);
    }).join("");
    if (columnsXml) {
      return tag("cols", null, columnsXml);
    }
  }
  return "";
}
var init_columns = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/sheet.xml/columns.js"() {
    init_column();
  }
});

// node_modules/write-excel-file/modules/xml/sanitizeTextContent.js
function sanitizeTextContent(textContent) {
  if (typeof textContent !== "string") {
    throw new TypeError("Argument must be a string");
  }
  textContent = removeInvalidXmlCharacters(textContent);
  return escapeXmlSpecialCharacters(textContent, {
    isAttributeValue: false
  });
}
var init_sanitizeTextContent = __esm({
  "node_modules/write-excel-file/modules/xml/sanitizeTextContent.js"() {
    init_escapeXmlSpecialCharacters();
    init_removeInvalidXmlCharacters();
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/getCellAddress.js
function getCellAddress(rowIndex, columnIndex) {
  return "".concat(getColumnLetter(columnIndex)).concat(rowIndex + 1);
}
function getColumnLetter(columnIndex) {
  if (typeof columnIndex !== "number") {
    return "";
  }
  var prefix = Math.floor(columnIndex / LETTERS_COUNT);
  var letter = String.fromCharCode(97 + columnIndex % LETTERS_COUNT).toUpperCase();
  if (prefix === 0) {
    return letter;
  }
  return getColumnLetter(prefix - 1) + letter;
}
var LETTERS_COUNT;
var init_getCellAddress = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/getCellAddress.js"() {
    LETTERS_COUNT = 26;
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/convertDateToSerialNumber.js
function convertDateToSerialNumber(date) {
  return date.getTime() / day + daysBeforeUnixEpoch;
}
var daysBeforeUnixEpoch, hour, day;
var init_convertDateToSerialNumber = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/convertDateToSerialNumber.js"() {
    daysBeforeUnixEpoch = 70 * 365 + 19;
    hour = 60 * 60 * 1e3;
    day = 24 * hour;
  }
});

// node_modules/write-excel-file/modules/xlsx/files/sheet.xml/cell.js
function _slicedToArray(r, e) {
  return _arrayWithHoles(r) || _iterableToArrayLimit(r, e) || _unsupportedIterableToArray4(r, e) || _nonIterableRest();
}
function _nonIterableRest() {
  throw new TypeError("Invalid attempt to destructure non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray4(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray4(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray4(r, a) : void 0;
  }
}
function _arrayLikeToArray4(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function _iterableToArrayLimit(r, l) {
  var t = null == r ? null : "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (null != t) {
    var e, n, i2, u, a = [], f = true, o = false;
    try {
      if (i2 = (t = t.call(r)).next, 0 === l) {
        if (Object(t) !== t) return;
        f = false;
      } else for (; !(f = (e = i2.call(t)).done) && (a.push(e.value), a.length !== l); f = true) ;
    } catch (r2) {
      o = true, n = r2;
    } finally {
      try {
        if (!f && null != t["return"] && (u = t["return"](), Object(u) !== u)) return;
      } finally {
        if (o) throw n;
      }
    }
    return a;
  }
}
function _arrayWithHoles(r) {
  if (Array.isArray(r)) return r;
}
function generateCell(tag, _ref, index, rowIndex) {
  var value = _ref.value, type = _ref.type, cellStyleId = _ref.cellStyleId, findOrCreateSharedString = _ref.findOrCreateSharedString;
  if (value === null) {
    if (cellStyleId === void 0) {
      return "";
    }
  }
  var cellAttributes = {
    r: getCellAddress(rowIndex, index)
  };
  if (cellStyleId !== void 0) {
    cellAttributes.s = String(cellStyleId);
  }
  if (value === null) {
    return tag("c", cellAttributes, null, index);
  }
  if (type === Date && cellStyleId === void 0) {
    throw new Error("No `format` was specified for a `Date` value in a cell in row ".concat(rowIndex + 1, " column ").concat(index + 1, ". Either specify a `format` for this cell or specify a default global one by passing `dateFormat` option to `writeXlsxFile()` function"));
  }
  var valueTextContent = getValueTextContent(type, value, findOrCreateSharedString);
  var typeAttribute = getTypeAttribute(type);
  if (typeAttribute) {
    cellAttributes.t = typeAttribute;
  }
  var _getOpeningAndClosing = getOpeningAndClosingTags(type), _getOpeningAndClosing2 = _slicedToArray(_getOpeningAndClosing, 2), valueOpeningTags = _getOpeningAndClosing2[0], valueClosingTags = _getOpeningAndClosing2[1];
  var cellXml = valueOpeningTags + valueTextContent + valueClosingTags;
  return tag("c", cellAttributes, cellXml, index);
}
function getTypeAttribute(type) {
  switch (type) {
    case String:
      return "s";
    // I don't know why did I comment out the use of "inlineStr" XLSX type.
    // Perhaps there were some issues with it. Or perhaps there weren't and everyone else just uses "s".
    // // "inlineStr" type is used instead of "s" to avoid creating a "shared strings" index.
    // return 'inlineStr'
    case Number:
      return;
    case Date:
      return;
    case Boolean:
      return "b";
    case "Formula":
      return;
    default:
      throw new Error("Unknown type: ".concat(type && type.name || type));
  }
}
function getValueTextContent(type, value, findOrCreateSharedString) {
  switch (type) {
    case String:
      if (typeof value !== "string") {
        throw new Error("Invalid cell value: ".concat(value, ". Expected a string"));
      }
      return findOrCreateSharedString(value);
    case Number:
      if (typeof value !== "number") {
        throw new Error("Invalid cell value: ".concat(value, ". Expected a number"));
      }
      return String(value);
    case Date:
      if (!(value instanceof Date)) {
        throw new Error("Invalid cell value: ".concat(value, ". Expected a Date"));
      }
      return String(convertDateToSerialNumber(value));
    case Boolean:
      if (typeof value !== "boolean") {
        throw new Error("Invalid cell value: ".concat(value, ". Expected a boolean"));
      }
      return value ? "1" : "0";
    case "Formula":
      if (typeof value !== "string") {
        throw new Error("Invalid cell value: ".concat(value, ". Expected a string"));
      }
      return sanitizeTextContent(value);
    default:
      throw new Error("Unknown type: ".concat(type && type.name || type));
  }
}
function getOpeningAndClosingTags(type) {
  var openingTags = getOpeningTags(type);
  var closingTags = openingTags.replace(TAG_BRACKET_LEFT_REGEXP, "</");
  return [openingTags, closingTags];
}
function getOpeningTags(type) {
  switch (type) {
    // case 'inlineStr':
    //   return '<is><t>'
    case "Formula":
      return "<f>";
    default:
      return "<v>";
  }
}
var TAG_BRACKET_LEFT_REGEXP;
var init_cell = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/sheet.xml/cell.js"() {
    init_sanitizeTextContent();
    init_getCellAddress();
    init_convertDateToSerialNumber();
    TAG_BRACKET_LEFT_REGEXP = /</g;
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/hasAlignment.js
function hasAlignment(_ref) {
  var align = _ref.align, alignVertical = _ref.alignVertical, textRotation = _ref.textRotation, indent = _ref.indent, wrap = _ref.wrap;
  return Boolean(align || alignVertical || typeof textRotation === "number" || indent || wrap);
}
var init_hasAlignment = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/hasAlignment.js"() {
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/hasBorder.js
function hasBorder(_ref) {
  var borderColor = _ref.borderColor, borderStyle = _ref.borderStyle, leftBorderColor = _ref.leftBorderColor, leftBorderStyle = _ref.leftBorderStyle, rightBorderColor = _ref.rightBorderColor, rightBorderStyle = _ref.rightBorderStyle, topBorderColor = _ref.topBorderColor, topBorderStyle = _ref.topBorderStyle, bottomBorderColor = _ref.bottomBorderColor, bottomBorderStyle = _ref.bottomBorderStyle;
  return Boolean(borderColor || borderStyle || leftBorderColor || leftBorderStyle || rightBorderColor || rightBorderStyle || topBorderColor || topBorderStyle || bottomBorderColor || bottomBorderStyle);
}
var init_hasBorder = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/hasBorder.js"() {
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/hasFill.js
function hasFill(_ref) {
  var backgroundColor = _ref.backgroundColor, fillPatternStyle = _ref.fillPatternStyle, fillPatternColor = _ref.fillPatternColor;
  return Boolean(backgroundColor || fillPatternStyle && fillPatternColor);
}
var init_hasFill = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/hasFill.js"() {
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/hasFont.js
function hasFont(_ref) {
  var fontFamily = _ref.fontFamily, fontSize = _ref.fontSize, fontWeight = _ref.fontWeight, fontStyle = _ref.fontStyle, textDecoration = _ref.textDecoration, textColor = _ref.textColor;
  return Boolean(fontFamily || typeof fontSize === "number" || fontWeight || fontStyle || textDecoration && Object.keys(textDecoration).length > 0 || textColor);
}
var init_hasFont = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/hasFont.js"() {
  }
});

// node_modules/write-excel-file/modules/xlsx/files/sheet.xml/helpers/getCellStyleProperties.js
function getCellStyleProperties(cell, features) {
  var align = cell.align, alignVertical = cell.alignVertical, textRotation = cell.textRotation, indent = cell.indent, wrap = cell.wrap, fontFamily = cell.fontFamily, fontSize = cell.fontSize, fontWeight = cell.fontWeight, fontStyle = cell.fontStyle, textDecoration = cell.textDecoration, textColor = cell.textColor, backgroundColor = cell.backgroundColor, fillPatternStyle = cell.fillPatternStyle, fillPatternColor = cell.fillPatternColor, borderColor = cell.borderColor, borderStyle = cell.borderStyle, leftBorderColor = cell.leftBorderColor, leftBorderStyle = cell.leftBorderStyle, rightBorderColor = cell.rightBorderColor, rightBorderStyle = cell.rightBorderStyle, topBorderColor = cell.topBorderColor, topBorderStyle = cell.topBorderStyle, bottomBorderColor = cell.bottomBorderColor, bottomBorderStyle = cell.bottomBorderStyle;
  if (hasAlignment({
    align,
    alignVertical,
    textRotation,
    indent,
    wrap
  }) || hasFont({
    fontFamily,
    fontSize,
    fontWeight,
    fontStyle,
    textDecoration,
    textColor
  }) || hasFill({
    backgroundColor,
    fillPatternStyle,
    fillPatternColor
  }) || hasBorder({
    borderColor,
    borderStyle,
    leftBorderColor,
    leftBorderStyle,
    rightBorderColor,
    rightBorderStyle,
    topBorderColor,
    topBorderStyle,
    bottomBorderColor,
    bottomBorderStyle
  })) {
    return omitUndefinedProperties({
      // alignment
      align,
      alignVertical,
      textRotation,
      indent,
      wrap,
      // font
      fontFamily,
      fontSize,
      fontWeight,
      fontStyle,
      textDecoration,
      textColor,
      // fill
      backgroundColor,
      fillPatternStyle,
      fillPatternColor,
      // border
      borderColor,
      borderStyle,
      leftBorderColor,
      leftBorderStyle,
      rightBorderColor,
      rightBorderStyle,
      topBorderColor,
      topBorderStyle,
      bottomBorderColor,
      bottomBorderStyle
    });
  }
}
function omitUndefinedProperties(object) {
  var filteredObject = {};
  for (var key in object) {
    if (object[key] !== void 0) {
      filteredObject[key] = object[key];
    }
  }
  return filteredObject;
}
var init_getCellStyleProperties = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/sheet.xml/helpers/getCellStyleProperties.js"() {
    init_hasAlignment();
    init_hasBorder();
    init_hasFill();
    init_hasFont();
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/isObject.js
function isObject(object) {
  return object !== void 0 && object !== null && object.constructor === objectConstructor;
}
var objectConstructor;
var init_isObject = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/isObject.js"() {
    objectConstructor = {}.constructor;
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/isCellObject.js
function isCellObject(cell) {
  return isObject(cell);
}
var init_isCellObject = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/isCellObject.js"() {
    init_isObject();
  }
});

// node_modules/write-excel-file/modules/xlsx/files/sheet.xml/row.js
function _typeof(o) {
  "@babel/helpers - typeof";
  return _typeof = "function" == typeof Symbol && "symbol" == typeof Symbol.iterator ? function(o2) {
    return typeof o2;
  } : function(o2) {
    return o2 && "function" == typeof Symbol && o2.constructor === Symbol && o2 !== Symbol.prototype ? "symbol" : typeof o2;
  }, _typeof(o);
}
function ownKeys(e, r) {
  var t = Object.keys(e);
  if (Object.getOwnPropertySymbols) {
    var o = Object.getOwnPropertySymbols(e);
    r && (o = o.filter(function(r2) {
      return Object.getOwnPropertyDescriptor(e, r2).enumerable;
    })), t.push.apply(t, o);
  }
  return t;
}
function _objectSpread(e) {
  for (var r = 1; r < arguments.length; r++) {
    var t = null != arguments[r] ? arguments[r] : {};
    r % 2 ? ownKeys(Object(t), true).forEach(function(r2) {
      _defineProperty(e, r2, t[r2]);
    }) : Object.getOwnPropertyDescriptors ? Object.defineProperties(e, Object.getOwnPropertyDescriptors(t)) : ownKeys(Object(t)).forEach(function(r2) {
      Object.defineProperty(e, r2, Object.getOwnPropertyDescriptor(t, r2));
    });
  }
  return e;
}
function _defineProperty(e, r, t) {
  return (r = _toPropertyKey(r)) in e ? Object.defineProperty(e, r, { value: t, enumerable: true, configurable: true, writable: true }) : e[r] = t, e;
}
function _toPropertyKey(t) {
  var i2 = _toPrimitive(t, "string");
  return "symbol" == _typeof(i2) ? i2 : i2 + "";
}
function _toPrimitive(t, r) {
  if ("object" != _typeof(t) || !t) return t;
  var e = t[Symbol.toPrimitive];
  if (void 0 !== e) {
    var i2 = e.call(t, r || "default");
    if ("object" != _typeof(i2)) return i2;
    throw new TypeError("@@toPrimitive must return a primitive value.");
  }
  return ("string" === r ? String : Number)(t);
}
function _createForOfIteratorHelperLoose4(r, e) {
  var t = "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (t) return (t = t.call(r)).next.bind(t);
  if (Array.isArray(r) || (t = _unsupportedIterableToArray5(r)) || e && r && "number" == typeof r.length) {
    t && (r = t);
    var o = 0;
    return function() {
      return o >= r.length ? { done: true } : { done: false, value: r[o++] };
    };
  }
  throw new TypeError("Invalid attempt to iterate non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray5(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray5(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray5(r, a) : void 0;
  }
}
function _arrayLikeToArray5(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function generateRow(tag, row, index, parameters) {
  var rowHeight;
  for (var _iterator = _createForOfIteratorHelperLoose4(row), _step; !(_step = _iterator()).done; ) {
    var cell = _step.value;
    if (isCellObject(cell)) {
      if (cell.height) {
        if (rowHeight === void 0 || rowHeight < cell.height) {
          rowHeight = cell.height;
        }
      }
    }
  }
  var rowIndex = index;
  var rowCellsXml = row.map(function(cell2, index2) {
    return getCellXml(tag, cell2, index2, rowIndex, parameters);
  }).join("");
  var rowAttributes = {
    r: index + 1
  };
  if (rowHeight) {
    rowAttributes.ht = rowHeight;
    rowAttributes.customHeight = 1;
  }
  return tag("row", rowAttributes, rowCellsXml, index);
}
function getCellXml(tag, cell, index, rowIndex, _ref) {
  var findOrCreateCellStyle = _ref.findOrCreateCellStyle, findOrCreateSharedString = _ref.findOrCreateSharedString, hasDefaultFont = _ref.hasDefaultFont, dateFormat = _ref.dateFormat, features = _ref.features;
  if (cell === void 0 || cell === null) {
    return "";
  }
  var cellObject = isCellObject(cell) ? cell : {
    value: cell
  };
  var cellStyleProperties = getCellStyleProperties(cellObject, features);
  var type = cellObject.type, value = cellObject.value, format = cellObject.format;
  if (isEmpty(value)) {
    value = null;
  } else {
    if (type === void 0) {
      type = detectValueType(value);
      if (type === void 0) {
        type = String;
        value = String(value);
      }
    }
  }
  if (format) {
    if (type !== Date && type !== Number && type !== String && type !== "Formula") {
      throw new Error('`format` "'.concat(format, '" was specified on a cell of type `').concat(type, '`. `format` could only be specified on a cell of type `Date`, `Number`, `String` or `"Formula"`.'));
    }
    if (type === String && format !== "@") {
      throw new Error('`format` "'.concat(format, '" was specified on a cell of type `String`. The only supported `format` for a cell of type `String` is "@".'));
    }
  } else {
    if (type === Date) {
      format = dateFormat;
    }
  }
  var hasFormat = Boolean(format);
  var hasCellStyle = Boolean(cellStyleProperties);
  var cellStyleId;
  if (hasDefaultFont || hasFormat || hasCellStyle) {
    cellStyleId = findOrCreateCellStyle(_objectSpread({
      format
    }, cellStyleProperties));
  }
  return generateCell(tag, {
    value,
    type,
    cellStyleId,
    findOrCreateSharedString
  }, index, rowIndex);
}
function isEmpty(value) {
  return value === void 0 || value === null || value === "";
}
function detectValueType(value) {
  switch (_typeof(value)) {
    case "string":
      return String;
    case "number":
      return Number;
    case "boolean":
      return Boolean;
    default:
      if (value instanceof Date) {
        return Date;
      }
  }
}
var init_row = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/sheet.xml/row.js"() {
    init_cell();
    init_getCellStyleProperties();
    init_isCellObject();
  }
});

// node_modules/write-excel-file/modules/xlsx/files/sheet.xml/sheetData.js
function generateSheetData(tag, sheetData, parameters) {
  var sheetDataXml = sheetData.map(function(row, index) {
    return generateRow(tag, row, index, parameters);
  }).join("");
  return tag("sheetData", null, sheetDataXml);
}
var init_sheetData = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/sheet.xml/sheetData.js"() {
    init_row();
  }
});

// node_modules/write-excel-file/modules/xlsx/files/sheet.xml/processMergedCells.js
function processMergedCells(sheetData, features) {
  var mergedCells = [];
  var _cloneSheetData = function cloneSheetData() {
    sheetData = sheetData.slice();
    var i2 = 0;
    while (i2 < sheetData.length) {
      sheetData[i2] = sheetData[i2].slice();
      i2++;
    }
    _cloneSheetData = function cloneSheetData2() {
      return sheetData;
    };
    return sheetData;
  };
  var rowIndex = 0;
  while (rowIndex < sheetData.length) {
    var row = sheetData[rowIndex];
    var columnIndex = 0;
    while (columnIndex < row.length) {
      var cell = row[columnIndex];
      if (cell) {
        var _cell$rowSpan = cell.rowSpan, rowSpan = _cell$rowSpan === void 0 ? 1 : _cell$rowSpan;
        var columnSpan = typeof cell.span === "number" ? cell.span : cell.columnSpan;
        if (typeof columnSpan !== "number") {
          columnSpan = 1;
        }
        if (columnSpan > 1 || rowSpan > 1) {
          processSpanningCells(sheetData, rowIndex, columnIndex, columnSpan, rowSpan, _cloneSheetData, features);
          mergedCells.push([[rowIndex, columnIndex], [rowIndex + (rowSpan ? rowSpan - 1 : 0), columnIndex + (columnSpan ? columnSpan - 1 : 0)]]);
        }
      }
      columnIndex++;
    }
    rowIndex++;
  }
  return {
    sheetData,
    mergedCells
  };
}
function processSpanningCells(sheetData, rowIndex, columnIndex, columnSpan, rowSpan, cloneSheetData, features) {
  var cellStyleProperties = getCellStyleProperties(sheetData[rowIndex][columnIndex], features);
  if (cellStyleProperties) {
    sheetData = cloneSheetData();
  }
  var i2 = rowIndex;
  while (i2 <= rowIndex + (rowSpan - 1)) {
    var j = columnIndex;
    while (j <= columnIndex + (columnSpan - 1)) {
      var cell = sheetData[i2][j];
      if (i2 > rowIndex || j > columnIndex) {
        if (cell !== null && cell !== void 0) {
          throw new Error("[write-excel-file] When using `columnSpan` or `rowSpan` parameters, all hidden overlapped cells should be represented by `null`s or `undefined`s. Cell at row ".concat(rowIndex + 1, " and column ").concat(columnIndex + 1, " is configured with `columnSpan` ").concat(columnSpan, " and `rowSpan` ").concat(rowSpan, ". Cell at row ").concat(i2 + 1, " and column ").concat(j + 1, " is neither `null` nor `undefined`: ").concat(JSON.stringify(cell)));
        }
        if (cellStyleProperties) {
          sheetData[i2][j] = cellStyleProperties;
        }
      }
      j++;
    }
    i2++;
  }
}
var init_processMergedCells = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/sheet.xml/processMergedCells.js"() {
    init_getCellStyleProperties();
  }
});

// node_modules/write-excel-file/modules/xlsx/files/sheet.xml/mergedCellsDescription.js
function _slicedToArray2(r, e) {
  return _arrayWithHoles2(r) || _iterableToArrayLimit2(r, e) || _unsupportedIterableToArray6(r, e) || _nonIterableRest2();
}
function _nonIterableRest2() {
  throw new TypeError("Invalid attempt to destructure non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray6(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray6(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray6(r, a) : void 0;
  }
}
function _arrayLikeToArray6(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function _iterableToArrayLimit2(r, l) {
  var t = null == r ? null : "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (null != t) {
    var e, n, i2, u, a = [], f = true, o = false;
    try {
      if (i2 = (t = t.call(r)).next, 0 === l) {
        if (Object(t) !== t) return;
        f = false;
      } else for (; !(f = (e = i2.call(t)).done) && (a.push(e.value), a.length !== l); f = true) ;
    } catch (r2) {
      o = true, n = r2;
    } finally {
      try {
        if (!f && null != t["return"] && (u = t["return"](), Object(u) !== u)) return;
      } finally {
        if (o) throw n;
      }
    }
    return a;
  }
}
function _arrayWithHoles2(r) {
  if (Array.isArray(r)) return r;
}
function generateMergedCellsDescription(tag, mergedCells) {
  if (mergedCells.length === 0) {
    return "";
  }
  var mergeCellsXml = mergedCells.map(function(_ref, index) {
    var _ref2 = _slicedToArray2(_ref, 2), from = _ref2[0], to = _ref2[1];
    var ref = getCellAddress(from[0], from[1]) + ":" + getCellAddress(to[0], to[1]);
    return tag("mergeCell", {
      ref
    }, null, index);
  }).join("");
  return tag("mergeCells", {
    count: mergedCells.length
  }, mergeCellsXml);
}
var init_mergedCellsDescription = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/sheet.xml/mergedCellsDescription.js"() {
    init_getCellAddress();
  }
});

// node_modules/write-excel-file/modules/xlsx/files/sheet.xml/pageMargins.js
function generatePageMargins(tag, _ref) {
  var orientation = _ref.orientation;
  if (orientation) {
    var marginLeft = 0.7;
    var marginRight = 0.7;
    var marginTop = 0.75;
    var marginBottom = 0.75;
    var header = 0.3;
    var footer = 0.3;
    return tag("pageMargins", {
      left: marginLeft,
      right: marginRight,
      top: marginTop,
      bottom: marginBottom,
      header,
      footer
    });
  }
  return "";
}
var init_pageMargins = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/sheet.xml/pageMargins.js"() {
  }
});

// node_modules/write-excel-file/modules/xlsx/files/sheet.xml/pageSetup.js
function generatePageSetup(tag, _ref) {
  var orientation = _ref.orientation;
  if (orientation) {
    var paperSize = 9;
    return tag("pageSetup", {
      paperSize,
      orientation: sanitizeAttributeValue(orientation)
    });
  }
  return "";
}
var init_pageSetup = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/sheet.xml/pageSetup.js"() {
    init_sanitizeAttributeValue();
  }
});

// node_modules/write-excel-file/modules/xlsx/files/sheet.xml/drawingReference.js
function generateDrawingReference(tag) {
  return tag("drawing", {
    "r:id": "rId-drawing-1"
  });
}
var init_drawingReference = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/sheet.xml/drawingReference.js"() {
  }
});

// node_modules/write-excel-file/modules/xlsx/files/sheet.xml/sheet.xml.js
function generateSheetXml(sheetXmlParameters, features) {
  var sheetData_ = sheetXmlParameters.sheetData, sheetOptions = sheetXmlParameters.sheetOptions, sheetIndex = sheetXmlParameters.sheetIndex, sheetId = sheetXmlParameters.sheetId, hasDefaultFont = sheetXmlParameters.hasDefaultFont, findOrCreateCellStyle = sheetXmlParameters.findOrCreateCellStyle, findOrCreateSharedString = sheetXmlParameters.findOrCreateSharedString;
  var columns = sheetOptions.columns, dateFormat = sheetOptions.dateFormat, orientation = sheetOptions.orientation, showGridLines = sheetOptions.showGridLines, rightToLeft = sheetOptions.rightToLeft, zoomScale = sheetOptions.zoomScale;
  var _processMergedCells = processMergedCells(sheetData_, {
    features
  }), sheetData = _processMergedCells.sheetData, mergedCells = _processMergedCells.mergedCells;
  var tagFunctionProperties = {
    sheetIndex,
    sheetId
  };
  var tag = function tag2(tagName, attributes, innerXml, index) {
    return getElementXml("xl/worksheets/sheet{id}.xml", tagName, attributes, innerXml, index, tagFunctionProperties, sheetOptions, features);
  };
  var xml = '<?xml version="1.0" ?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:mv="urn:schemas-microsoft-com:mac:vml" xmlns:mx="http://schemas.microsoft.com/office/mac/excel/2008/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:x14ac="http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main">' + // The order of elements is dictated by the XLSX spec.
  //
  // `<sheetViews/>`
  generateSheetViews(tag, {
    showGridLines,
    rightToLeft,
    zoomScale
  }, sheetIndex) + // `<cols/>`
  generateColumnsDescription(tag, columns) + // `<sheetData/>`
  generateSheetData(tag, sheetData, {
    findOrCreateCellStyle,
    findOrCreateSharedString,
    hasDefaultFont,
    dateFormat,
    features
  }) + // `<mergeCells/>`
  generateMergedCellsDescription(tag, mergedCells) + // `<pageMargins/>`
  generatePageMargins(tag, {
    orientation
  }) + // `<pageSetup/>`
  generatePageSetup(tag, {
    orientation
  }) + // `<drawing/>`
  generateDrawingReference(tag) + // Apply any plugins that insert additional content to this XML.
  getAdditionalContent("xl/worksheets/sheet{id}.xml", features, sheetOptions, {
    sheetIndex,
    sheetId
  }) + "</worksheet>";
  xml = transformContent(xml, "xl/worksheets/sheet{id}.xml", features, sheetOptions, {
    sheetIndex,
    sheetId
  });
  return xml;
}
var init_sheet_xml = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/sheet.xml/sheet.xml.js"() {
    init_sheetViews();
    init_columns();
    init_sheetData();
    init_processMergedCells();
    init_mergedCellsDescription();
    init_pageMargins();
    init_pageSetup();
    init_drawingReference();
    init_getAdditionalContent();
    init_transformContent();
    init_getElementXml();
  }
});

// node_modules/write-excel-file/modules/xlsx/files/sheet.xml.rels.js
function generateSheetXmlRels(_ref) {
  var sheetIndex = _ref.sheetIndex, sheetId = _ref.sheetId, sheetOptions = _ref.sheetOptions, features = _ref.features;
  var xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + // Each sheet has at most one "drawing", so a globally-unique drawing ID is assumed to be the sheet ID.
  getDrawingRelationshipXml(sheetId) + // Apply any plugins that insert additional content to this XML.
  getAdditionalContent("xl/worksheets/_rels/sheet{id}.xml.rels", features, sheetOptions, {
    sheetIndex,
    sheetId
  }) + "</Relationships>";
  xml = transformContent(xml, "xl/worksheets/_rels/sheet{id}.xml.rels", features, sheetOptions, {
    sheetIndex,
    sheetId
  });
  return xml;
}
function getDrawingRelationshipXml(sheetId) {
  return '<Relationship Id="rId-drawing-1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing'.concat(sheetId, '.xml"/>');
}
var init_sheet_xml_rels = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/sheet.xml.rels.js"() {
    init_getAdditionalContent();
    init_transformContent();
  }
});

// node_modules/write-excel-file/modules/xlsx/files/sharedStrings.xml.js
function _createForOfIteratorHelperLoose5(r, e) {
  var t = "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (t) return (t = t.call(r)).next.bind(t);
  if (Array.isArray(r) || (t = _unsupportedIterableToArray7(r)) || e && r && "number" == typeof r.length) {
    t && (r = t);
    var o = 0;
    return function() {
      return o >= r.length ? { done: true } : { done: false, value: r[o++] };
    };
  }
  throw new TypeError("Invalid attempt to iterate non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray7(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray7(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray7(r, a) : void 0;
  }
}
function _arrayLikeToArray7(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function generateSharedStringsXml(sharedStrings) {
  var xml = '<?xml version="1.0"?>';
  xml += '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">';
  for (var _iterator = _createForOfIteratorHelperLoose5(sharedStrings), _step; !(_step = _iterator()).done; ) {
    var string = _step.value;
    var attributes = string.trim().length === string.length ? "" : ' xml:space="preserve"';
    xml += "<si><t".concat(attributes, ">");
    xml += sanitizeTextContent(string);
    xml += "</t></si>";
  }
  xml += "</sst>";
  return xml;
}
var init_sharedStrings_xml = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/sharedStrings.xml.js"() {
    init_sanitizeTextContent();
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/getXlsxColorForHexColor.js
function getXlsxColorForHexColor(color) {
  if (color[0] !== "#") {
    throw new Error('Color "'.concat(color, '" must start with a "#"'));
  }
  return "FF".concat(color.slice("#".length).toUpperCase());
}
var init_getXlsxColorForHexColor = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/getXlsxColorForHexColor.js"() {
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/getFillXml.js
function getFillXml(fill) {
  var _ref = arguments.length > 1 && arguments[1] !== void 0 ? arguments[1] : {}, conditionalFormatting = _ref.conditionalFormatting;
  var backgroundColor = fill.backgroundColor, fillPatternStyle = fill.fillPatternStyle, fillPatternColor = fill.fillPatternColor;
  var isSolidFill = !fillPatternStyle || fillPatternStyle === "solid";
  if (!hasFill(fill)) {
    return '<fill><patternFill patternType="none"/></fill>';
  }
  var xml = "<fill>";
  xml += '<patternFill patternType="'.concat(isSolidFill ? "solid" : fillPatternStyle, '">');
  xml += '<fgColor rgb="'.concat(sanitizeAttributeValue(getXlsxColorForHexColor(isSolidFill ? backgroundColor : fillPatternColor)), '"/>');
  xml += "<bgColor ".concat(isSolidFill && !conditionalFormatting ? 'indexed="64"' : 'rgb="' + sanitizeAttributeValue(getXlsxColorForHexColor(backgroundColor)) + '"', "/>");
  xml += "</patternFill>";
  xml += "</fill>";
  return xml;
}
var init_getFillXml = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/getFillXml.js"() {
    init_sanitizeAttributeValue();
    init_getXlsxColorForHexColor();
    init_hasFill();
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/getBorderXml.js
function getBorderXml(_ref) {
  var borderColor = _ref.borderColor, borderStyle = _ref.borderStyle, leftBorderColor = _ref.leftBorderColor, leftBorderStyle = _ref.leftBorderStyle, rightBorderColor = _ref.rightBorderColor, rightBorderStyle = _ref.rightBorderStyle, topBorderColor = _ref.topBorderColor, topBorderStyle = _ref.topBorderStyle, bottomBorderColor = _ref.bottomBorderColor, bottomBorderStyle = _ref.bottomBorderStyle;
  var left = {
    style: leftBorderStyle || borderStyle,
    color: leftBorderColor || borderColor
  };
  var right = {
    style: rightBorderStyle || borderStyle,
    color: rightBorderColor || borderColor
  };
  var top = {
    style: topBorderStyle || borderStyle,
    color: topBorderColor || borderColor
  };
  var bottom = {
    style: bottomBorderStyle || borderStyle,
    color: bottomBorderColor || borderColor
  };
  var xml = "<border>";
  xml += getSideBorderXml("left", left);
  xml += getSideBorderXml("right", right);
  xml += getSideBorderXml("top", top);
  xml += getSideBorderXml("bottom", bottom);
  xml += "<diagonal/>";
  xml += "</border>";
  return xml;
}
function getSideBorderXml(side, _ref2) {
  var style = _ref2.style, color = _ref2.color;
  if (color && !style) {
    style = "thin";
  }
  var hasChildren = Boolean(color);
  return "<".concat(side) + (style ? ' style="'.concat(sanitizeAttributeValue(style), '"') : "") + (hasChildren ? ">" : "/>") + (color ? '<color rgb="'.concat(sanitizeAttributeValue(getXlsxColorForHexColor(color)), '"/>') : "") + (hasChildren ? "</".concat(side, ">") : "");
}
var init_getBorderXml = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/getBorderXml.js"() {
    init_sanitizeAttributeValue();
    init_getXlsxColorForHexColor();
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/getFontXml.js
function getFontXml(font) {
  var _ref = arguments.length > 1 && arguments[1] !== void 0 ? arguments[1] : {}, isDefaultGenericFont = _ref.isDefaultGenericFont;
  var fontFamily = font.fontFamily, fontSize = font.fontSize, fontWeight = font.fontWeight, fontStyle = font.fontStyle, textDecoration = font.textDecoration, textColor = font.textColor;
  var xml = "<font>";
  if (fontFamily) {
    xml += '<name val="'.concat(sanitizeAttributeValue(fontFamily), '"/>');
  }
  if (typeof fontSize === "number") {
    xml += '<sz val="'.concat(fontSize, '"/>');
  }
  xml += '<family val="2"/>';
  if (!(fontFamily || typeof fontSize === "number")) {
    xml += '<scheme val="minor"/>';
  }
  if (fontWeight === "bold") {
    xml += "<b/>";
  }
  if (fontStyle === "italic") {
    xml += "<i/>";
  }
  if (textDecoration) {
    if (textDecoration.strikethrough) {
      xml += "<strike/>";
    }
    if (textDecoration.underline) {
      xml += "<u/>";
    } else if (textDecoration.doubleUnderline) {
      xml += '<u val="double"/>';
    }
  }
  if (textColor) {
    xml += '<color rgb="'.concat(sanitizeAttributeValue(getXlsxColorForHexColor(textColor)), '"/>');
  } else {
    xml += '<color theme="1"/>';
  }
  xml += "</font>";
  return xml;
}
var init_getFontXml = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/getFontXml.js"() {
    init_sanitizeAttributeValue();
    init_getXlsxColorForHexColor();
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/getAlignmentXml.js
function getAlignmentXml(_ref) {
  var align = _ref.align, alignVertical = _ref.alignVertical, textRotation = _ref.textRotation, indent = _ref.indent, wrap = _ref.wrap;
  return "<alignment" + (align ? ' horizontal="'.concat(sanitizeAttributeValue(align), '"') : "") + (alignVertical ? ' vertical="'.concat(sanitizeAttributeValue(alignVertical), '"') : "") + (textRotation ? ' textRotation="'.concat(getTextRotation(validateTextRotation(textRotation)), '"') : "") + (indent ? ' indent="'.concat(sanitizeAttributeValue(String(indent)), '"') : "") + (wrap ? ' wrapText="1"' : "") + "/>";
}
function validateTextRotation(textRotation) {
  if (!(textRotation >= -90 && textRotation <= 90)) {
    throw new Error("Unsupported text rotation angle: ".concat(textRotation, ". Values from -90 to 90 are supported."));
  }
  return textRotation;
}
function getTextRotation(textRotation) {
  if (textRotation < 0) {
    return 90 - textRotation;
  }
  return textRotation;
}
var init_getAlignmentXml = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/getAlignmentXml.js"() {
    init_sanitizeAttributeValue();
  }
});

// node_modules/write-excel-file/modules/xlsx/initializeStyles.js
function _typeof2(o) {
  "@babel/helpers - typeof";
  return _typeof2 = "function" == typeof Symbol && "symbol" == typeof Symbol.iterator ? function(o2) {
    return typeof o2;
  } : function(o2) {
    return o2 && "function" == typeof Symbol && o2.constructor === Symbol && o2 !== Symbol.prototype ? "symbol" : typeof o2;
  }, _typeof2(o);
}
function ownKeys2(e, r) {
  var t = Object.keys(e);
  if (Object.getOwnPropertySymbols) {
    var o = Object.getOwnPropertySymbols(e);
    r && (o = o.filter(function(r2) {
      return Object.getOwnPropertyDescriptor(e, r2).enumerable;
    })), t.push.apply(t, o);
  }
  return t;
}
function _objectSpread2(e) {
  for (var r = 1; r < arguments.length; r++) {
    var t = null != arguments[r] ? arguments[r] : {};
    r % 2 ? ownKeys2(Object(t), true).forEach(function(r2) {
      _defineProperty2(e, r2, t[r2]);
    }) : Object.getOwnPropertyDescriptors ? Object.defineProperties(e, Object.getOwnPropertyDescriptors(t)) : ownKeys2(Object(t)).forEach(function(r2) {
      Object.defineProperty(e, r2, Object.getOwnPropertyDescriptor(t, r2));
    });
  }
  return e;
}
function _defineProperty2(e, r, t) {
  return (r = _toPropertyKey2(r)) in e ? Object.defineProperty(e, r, { value: t, enumerable: true, configurable: true, writable: true }) : e[r] = t, e;
}
function _toPropertyKey2(t) {
  var i2 = _toPrimitive2(t, "string");
  return "symbol" == _typeof2(i2) ? i2 : i2 + "";
}
function _toPrimitive2(t, r) {
  if ("object" != _typeof2(t) || !t) return t;
  var e = t[Symbol.toPrimitive];
  if (void 0 !== e) {
    var i2 = e.call(t, r || "default");
    if ("object" != _typeof2(i2)) return i2;
    throw new TypeError("@@toPrimitive must return a primitive value.");
  }
  return ("string" === r ? String : Number)(t);
}
function initializeStyles(defaultFont) {
  var formats = [];
  var formatIdByFormat = {};
  var styles = [];
  var stylesIndex = {};
  var fonts = [];
  var fontIdByFontKey = {};
  var fills = [];
  var fillIdByFillKey = {};
  var borders = [];
  var borderIdByBorderKey = {};
  var defaultFontId = fonts.length;
  fontIdByFontKey[getKey(defaultFont)] = defaultFontId;
  fonts.push(defaultFont || {});
  var defaultFill = {};
  fillIdByFillKey[getKey(defaultFill)] = fills.length;
  fills.push(defaultFill);
  var defaultBorder = {};
  borderIdByBorderKey[getKey(defaultBorder)] = borders.length;
  borders.push(defaultBorder);
  var gray125Fill = {
    gray125: true
  };
  fills.push(gray125Fill);
  function findOrCreateCellStyle(cellStyle) {
    var format = cellStyle.format, align = cellStyle.align, alignVertical = cellStyle.alignVertical, textRotation = cellStyle.textRotation, indent = cellStyle.indent, wrap = cellStyle.wrap, fontFamily = cellStyle.fontFamily, fontSize = cellStyle.fontSize, fontWeight = cellStyle.fontWeight, fontStyle = cellStyle.fontStyle, textDecoration = cellStyle.textDecoration, textColor = cellStyle.textColor, backgroundColor = cellStyle.backgroundColor, fillPatternStyle = cellStyle.fillPatternStyle, fillPatternColor = cellStyle.fillPatternColor, borderColor = cellStyle.borderColor, borderStyle = cellStyle.borderStyle, leftBorderColor = cellStyle.leftBorderColor, leftBorderStyle = cellStyle.leftBorderStyle, rightBorderColor = cellStyle.rightBorderColor, rightBorderStyle = cellStyle.rightBorderStyle, topBorderColor = cellStyle.topBorderColor, topBorderStyle = cellStyle.topBorderStyle, bottomBorderColor = cellStyle.bottomBorderColor, bottomBorderStyle = cellStyle.bottomBorderStyle;
    var font = {
      fontFamily,
      fontSize,
      fontWeight,
      fontStyle,
      textDecoration,
      textColor
    };
    var fill = {
      backgroundColor,
      fillPatternStyle,
      fillPatternColor
    };
    var border = {
      borderColor,
      borderStyle,
      leftBorderColor,
      leftBorderStyle,
      rightBorderColor,
      rightBorderStyle,
      topBorderColor,
      topBorderStyle,
      bottomBorderColor,
      bottomBorderStyle
    };
    var alignment = {
      align,
      alignVertical,
      textRotation,
      indent,
      wrap
    };
    var formatKey = getKey(format);
    var fontKey = getKey(font);
    var fillKey = getKey(fill);
    var borderKey = getKey(border);
    var styleKey = getKey(cellStyle);
    var addStyle = function addStyle2() {
      var formatId;
      if (format) {
        formatId = formatIdByFormat[formatKey];
        if (formatId === void 0) {
          formatId = FORMAT_ID_STARTS_FROM + formats.length;
          formatIdByFormat[formatKey] = formatId;
          formats.push(format);
        }
      }
      var fontId;
      if (hasFont(font)) {
        fontId = fontIdByFontKey[fontKey];
        if (fontId === void 0) {
          fontId = fonts.length;
          fontIdByFontKey[fontKey] = fontId;
          fonts.push(_objectSpread2(_objectSpread2({}, font), {}, {
            fontSize: font.fontSize || defaultFont && defaultFont.fontSize,
            fontFamily: font.fontFamily || defaultFont && defaultFont.fontFamily
          }));
        }
      } else if (defaultFont) {
        fontId = defaultFontId;
      }
      var fillId;
      if (hasFill(fill)) {
        fillId = fillIdByFillKey[fillKey];
        if (fillId === void 0) {
          fillId = fills.length;
          fillIdByFillKey[fillKey] = fillId;
          fills.push({
            backgroundColor,
            fillPatternStyle,
            fillPatternColor
          });
        }
      }
      var borderId;
      if (hasBorder(border)) {
        borderId = borderIdByBorderKey[borderKey];
        if (borderId === void 0) {
          borderId = borders.length;
          borderIdByBorderKey[borderKey] = borderId;
          borders.push(border);
        }
      }
      var styleId = styles.length;
      stylesIndex[styleKey] = styleId;
      styles.push({
        formatId,
        fontId,
        fillId,
        borderId,
        alignment
      });
      return styleId;
    };
    if (stylesIndex[styleKey] !== void 0) {
      return stylesIndex[styleKey];
    }
    return addStyle();
  }
  findOrCreateCellStyle({});
  return {
    getCellStyles: function getCellStyles() {
      return {
        formats,
        styles,
        fonts,
        fills,
        borders
      };
    },
    findOrCreateCellStyle
  };
}
function getKey(object) {
  return JSON.stringify(object);
}
var FORMAT_ID_STARTS_FROM;
var init_initializeStyles = __esm({
  "node_modules/write-excel-file/modules/xlsx/initializeStyles.js"() {
    init_hasFont();
    init_hasFill();
    init_hasBorder();
    FORMAT_ID_STARTS_FROM = 100;
  }
});

// node_modules/write-excel-file/modules/xlsx/files/styles.xml.js
function _createForOfIteratorHelperLoose6(r, e) {
  var t = "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (t) return (t = t.call(r)).next.bind(t);
  if (Array.isArray(r) || (t = _unsupportedIterableToArray8(r)) || e && r && "number" == typeof r.length) {
    t && (r = t);
    var o = 0;
    return function() {
      return o >= r.length ? { done: true } : { done: false, value: r[o++] };
    };
  }
  throw new TypeError("Invalid attempt to iterate non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray8(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray8(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray8(r, a) : void 0;
  }
}
function _arrayLikeToArray8(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function generateStylesXml(cellStyles, sheetsOptions, features) {
  var formats = cellStyles.formats, styles = cellStyles.styles, fonts = cellStyles.fonts, fills = cellStyles.fills, borders = cellStyles.borders;
  var xml = '<?xml version="1.0" ?>';
  xml += '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">';
  if (formats.length > 0) {
    xml += '<numFmts count="'.concat(formats.length, '">');
    for (var i2 = 0; i2 < formats.length; i2++) {
      xml += '<numFmt numFmtId="'.concat(FORMAT_ID_STARTS_FROM + i2, '" formatCode="').concat(sanitizeAttributeValue(formats[i2]), '"/>');
    }
    xml += "</numFmts>";
  }
  xml += '<fonts count="'.concat(fonts.length, '">');
  for (var _iterator = _createForOfIteratorHelperLoose6(fonts), _step; !(_step = _iterator()).done; ) {
    var font = _step.value;
    xml += getFontXml(font);
  }
  xml += "</fonts>";
  xml += '<fills count="'.concat(fills.length, '">');
  for (var _iterator2 = _createForOfIteratorHelperLoose6(fills), _step2; !(_step2 = _iterator2()).done; ) {
    var fill = _step2.value;
    if (fill.gray125) {
      xml += "<fill>";
      xml += '<patternFill patternType="gray125"/>';
      xml += "</fill>";
    } else {
      xml += getFillXml(fill);
    }
  }
  xml += "</fills>";
  xml += '<borders count="'.concat(borders.length, '">');
  for (var _iterator3 = _createForOfIteratorHelperLoose6(borders), _step3; !(_step3 = _iterator3()).done; ) {
    var border = _step3.value;
    xml += getBorderXml(border);
  }
  xml += "</borders>";
  xml += '<cellXfs count="'.concat(styles.length, '">');
  for (var _iterator4 = _createForOfIteratorHelperLoose6(styles), _step4; !(_step4 = _iterator4()).done; ) {
    var cellStyle = _step4.value;
    var fontId = cellStyle.fontId, fillId = cellStyle.fillId, borderId = cellStyle.borderId, alignment = cellStyle.alignment, formatId = cellStyle.formatId;
    xml += "<xf " + [
      formatId === void 0 ? void 0 : 'numFmtId="'.concat(formatId, '" applyNumberFormat="1"'),
      fontId === void 0 ? void 0 : 'fontId="'.concat(fontId, '" applyFont="1"'),
      fillId === void 0 ? void 0 : 'fillId="'.concat(fillId, '" applyFill="1"'),
      borderId === void 0 ? void 0 : 'borderId="'.concat(borderId, '" applyBorder="1"'),
      hasAlignment(alignment) ? 'applyAlignment="1"' : void 0
      // 'xfId="0"'
    ].filter(function(_) {
      return _;
    }).join(" ") + ">" + // Possible horizontal alignment values:
    //  left, center, right, fill, justify, center_across, distributed.
    // Possible vertical alignment values:
    //  top, vcenter, bottom, vjustify, vdistributed.
    // https://xlsxwriter.readthedocs.io/format.html#set_align
    (hasAlignment(alignment) ? getAlignmentXml(alignment) : "") + "</xf>";
  }
  xml += "</cellXfs>";
  xml += getAdditionalContent("xl/styles.xml", features, sheetsOptions);
  xml += "</styleSheet>";
  xml = transformContent(xml, "xl/styles.xml", features, sheetsOptions);
  return xml;
}
var init_styles_xml = __esm({
  "node_modules/write-excel-file/modules/xlsx/files/styles.xml.js"() {
    init_sanitizeAttributeValue();
    init_getFillXml();
    init_getBorderXml();
    init_getFontXml();
    init_hasAlignment();
    init_getAlignmentXml();
    init_getAdditionalContent();
    init_transformContent();
    init_initializeStyles();
  }
});

// node_modules/write-excel-file/modules/xml/findElementsNonRecursive_.js
function findElementsNonRecursive_(xml) {
  var _ref = arguments.length > 1 && arguments[1] !== void 0 ? arguments[1] : {}, tagName = _ref.tagName, stopAfterFirstMatch = _ref.stopAfterFirstMatch;
  var openingTagRegExp = new RegExp(getOpeningTagRegExpPattern(tagName), stopAfterFirstMatch ? void 0 : "g");
  var results = [];
  var openingTagMatch;
  while ((openingTagMatch = openingTagRegExp.exec(xml)) !== null) {
    var openingTag = openingTagMatch[0];
    var openingTagName = tagName || openingTagMatch[1];
    var attributes = {};
    var attributeRegExp = new RegExp('\\s+([^\\s=>]+)(?:="([^\\s=>]+)")', "g");
    var attributeMatch = void 0;
    while ((attributeMatch = attributeRegExp.exec(openingTag)) !== null) {
      attributes[attributeMatch[1]] = attributeMatch[2];
    }
    var result = {
      tagName: openingTagName,
      // openingTagMarkup: openingTag,
      openingTagStartIndex: openingTagMatch.index,
      openingTagEndIndex: openingTagMatch.index + openingTag.length - 1,
      openingTagAttributes: attributes,
      selfClosingTag: false,
      // closingTagMarkup: undefined,
      closingTagStartIndex: void 0,
      closingTagEndIndex: void 0
    };
    if (openingTag[openingTag.length - 2] === "/") {
      result.selfClosingTag = true;
    } else {
      var closingTagPosition = findClosingTagPosition(xml, result.openingTagEndIndex + 1, openingTagName);
      if (!closingTagPosition) {
        throw new Error("Invalid XML: opening tag was found but closing tag was not: </".concat(openingTagName, ">"));
      }
      result.closingTagStartIndex = closingTagPosition[0];
      result.closingTagEndIndex = closingTagPosition[1];
    }
    results.push(result);
    if (stopAfterFirstMatch) {
      break;
    }
    if (result.selfClosingTag) {
      openingTagRegExp.lastIndex = result.openingTagEndIndex + 1;
    } else {
      openingTagRegExp.lastIndex = result.closingTagEndIndex + 1;
    }
  }
  return results;
}
function findClosingTagPosition(xml, startFromIndex, tagName) {
  var openingOrClosingTagRegExp = new RegExp("<(/)?" + tagName + "(?:\\s+[^>]+|/)?>", "g");
  openingOrClosingTagRegExp.lastIndex = startFromIndex;
  var nestingLevel = 0;
  var openingOrClosingTagMatch;
  while ((openingOrClosingTagMatch = openingOrClosingTagRegExp.exec(xml)) !== null) {
    var openingOrClosingTag = openingOrClosingTagMatch[0];
    var closingTagMarker = openingOrClosingTagMatch[1];
    if (closingTagMarker) {
      if (nestingLevel > 0) {
        nestingLevel--;
      } else {
        return [openingOrClosingTagMatch.index, openingOrClosingTagMatch.index + openingOrClosingTag.length - 1];
      }
    } else {
      nestingLevel++;
    }
  }
}
function getOpeningTagRegExpPattern(tagName) {
  return "<" + (tagName || "([^\\s/>]+)") + "(?:\\s+[^>]+|/)?>";
}
var init_findElementsNonRecursive = __esm({
  "node_modules/write-excel-file/modules/xml/findElementsNonRecursive_.js"() {
  }
});

// node_modules/write-excel-file/modules/xml/findElement.js
function findElement(xml, tagName) {
  var elements = findElementsNonRecursive_(xml, {
    tagName,
    stopAfterFirstMatch: true
  });
  return elements[0];
}
var init_findElement = __esm({
  "node_modules/write-excel-file/modules/xml/findElement.js"() {
    init_findElementsNonRecursive();
  }
});

// node_modules/write-excel-file/modules/xml/setMarkupInsideElement.js
function setMarkupInsideElement(xml, element, replacementXml) {
  if (replacementXml) {
    if (element.selfClosingTag) {
      return xml.slice(0, element.openingTagEndIndex - "/".length) + ">" + replacementXml + "</" + element.tagName + ">" + xml.slice(element.openingTagEndIndex + 1);
    }
    return xml.slice(0, element.openingTagEndIndex + 1) + replacementXml + xml.slice(element.closingTagStartIndex);
  } else {
    if (element.selfClosingTag) {
      return xml;
    }
    return xml.slice(0, element.openingTagEndIndex) + "/>" + xml.slice(element.closingTagEndIndex + 1);
  }
}
var init_setMarkupInsideElement = __esm({
  "node_modules/write-excel-file/modules/xml/setMarkupInsideElement.js"() {
  }
});

// node_modules/write-excel-file/modules/xml/appendMarkupInsideElement.js
function appendMarkupInsideElement(xml, element, addedXml) {
  if (element.selfClosingTag) {
    return setMarkupInsideElement(xml, element, addedXml);
  }
  return xml.slice(0, element.closingTagStartIndex) + addedXml + xml.slice(element.closingTagStartIndex);
}
var init_appendMarkupInsideElement = __esm({
  "node_modules/write-excel-file/modules/xml/appendMarkupInsideElement.js"() {
    init_setMarkupInsideElement();
  }
});

// node_modules/write-excel-file/modules/xml/getMarkupInsideElement.js
function getMarkupInsideElement(xml, element) {
  if (element.selfClosingTag) {
    return "";
  }
  return xml.substring(element.openingTagEndIndex + 1, element.closingTagStartIndex);
}
var init_getMarkupInsideElement = __esm({
  "node_modules/write-excel-file/modules/xml/getMarkupInsideElement.js"() {
  }
});

// node_modules/write-excel-file/modules/xml/applyEnclosingElementOffset.js
function applyEnclosingElementOffset(element, enclosingElement) {
  var enclosingElementOffset = enclosingElement.openingTagEndIndex + 1;
  element.openingTagStartIndex += enclosingElementOffset;
  element.openingTagEndIndex += enclosingElementOffset;
  if (!element.selfClosingTag) {
    element.closingTagStartIndex += enclosingElementOffset;
    element.closingTagEndIndex += enclosingElementOffset;
  }
}
var init_applyEnclosingElementOffset = __esm({
  "node_modules/write-excel-file/modules/xml/applyEnclosingElementOffset.js"() {
  }
});

// node_modules/write-excel-file/modules/xml/getChildElements.js
function _createForOfIteratorHelperLoose7(r, e) {
  var t = "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (t) return (t = t.call(r)).next.bind(t);
  if (Array.isArray(r) || (t = _unsupportedIterableToArray9(r)) || e && r && "number" == typeof r.length) {
    t && (r = t);
    var o = 0;
    return function() {
      return o >= r.length ? { done: true } : { done: false, value: r[o++] };
    };
  }
  throw new TypeError("Invalid attempt to iterate non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray9(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray9(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray9(r, a) : void 0;
  }
}
function _arrayLikeToArray9(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function getChildElements(xml, element) {
  var children = findElementsNonRecursive_(getMarkupInsideElement(xml, element));
  for (var _iterator = _createForOfIteratorHelperLoose7(children), _step; !(_step = _iterator()).done; ) {
    var child = _step.value;
    applyEnclosingElementOffset(child, element);
  }
  return children;
}
var init_getChildElements = __esm({
  "node_modules/write-excel-file/modules/xml/getChildElements.js"() {
    init_getMarkupInsideElement();
    init_applyEnclosingElementOffset();
    init_findElementsNonRecursive();
  }
});

// node_modules/write-excel-file/modules/xml/prependMarkupInsideElement.js
function prependMarkupInsideElement(xml, element, addedXml) {
  if (element.selfClosingTag) {
    return setMarkupInsideElement(xml, element, addedXml);
  }
  return xml.slice(0, element.openingTagEndIndex + 1) + addedXml + xml.slice(element.openingTagEndIndex + 1);
}
var init_prependMarkupInsideElement = __esm({
  "node_modules/write-excel-file/modules/xml/prependMarkupInsideElement.js"() {
    init_setMarkupInsideElement();
  }
});

// node_modules/write-excel-file/modules/xml/insertElementMarkupAccordingToOrderOfSiblings.js
function _createForOfIteratorHelperLoose8(r, e) {
  var t = "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (t) return (t = t.call(r)).next.bind(t);
  if (Array.isArray(r) || (t = _unsupportedIterableToArray10(r)) || e && r && "number" == typeof r.length) {
    t && (r = t);
    var o = 0;
    return function() {
      return o >= r.length ? { done: true } : { done: false, value: r[o++] };
    };
  }
  throw new TypeError("Invalid attempt to iterate non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray10(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray10(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray10(r, a) : void 0;
  }
}
function _arrayLikeToArray10(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function insertElementMarkupAccordingToOrderOfSiblings(xml, elementMarkup, orderOfSiblings) {
  for (var _len = arguments.length, parentElementTagNames = new Array(_len > 3 ? _len - 3 : 0), _key = 3; _key < _len; _key++) {
    parentElementTagNames[_key - 3] = arguments[_key];
  }
  if (parentElementTagNames.length === 0) {
    throw new Error("At least one parent element tag name is required");
  }
  parentElementTagNames = parentElementTagNames.slice().reverse();
  var parentElement;
  var _loop = function _loop3() {
    var parentElementTagName = _step.value;
    if (parentElement) {
      parentElement = getChildElements(xml, parentElement).find(function(_) {
        return _.tagName === parentElementTagName;
      });
    } else {
      parentElement = findElement(xml, parentElementTagName);
    }
    if (!parentElement) {
      throw new Error("Element not found: <".concat(parentElementTagName, ">"));
    }
  };
  for (var _iterator = _createForOfIteratorHelperLoose8(parentElementTagNames), _step; !(_step = _iterator()).done; ) {
    _loop();
  }
  var elementTagNameMatch = elementMarkup.match(TAG_NAME_REG_EXP);
  if (!elementTagNameMatch) {
    throw new Error("Couldn't extract tag name from markup: ".concat(elementMarkup));
  }
  var elementTagName = elementTagNameMatch[1];
  if (!orderOfSiblings || orderOfSiblings.length < 2) {
    return appendMarkupInsideElement(xml, parentElement, elementMarkup);
  }
  var children = getChildElements(xml, parentElement);
  if (children.length === 0) {
    return appendMarkupInsideElement(xml, parentElement, elementMarkup);
  }
  var elementTagNameOrder = orderOfSiblings.indexOf(elementTagName);
  if (elementTagNameOrder < 0) {
    return appendMarkupInsideElement(xml, parentElement, elementMarkup);
  }
  var tagNamesBeforeElement = orderOfSiblings.slice(0, elementTagNameOrder).reverse();
  var _loop2 = function _loop22() {
    var tagName = _step2.value;
    var precedingElement = children.find(function(_) {
      return _.tagName === tagName;
    });
    if (precedingElement) {
      return {
        v: xml.slice(0, precedingElement.selfClosingTag ? precedingElement.openingTagEndIndex + 1 : precedingElement.closingTagEndIndex + 1) + elementMarkup + xml.slice(precedingElement.selfClosingTag ? precedingElement.openingTagEndIndex + 1 : precedingElement.closingTagEndIndex + 1)
      };
    }
  }, _ret;
  for (var _iterator2 = _createForOfIteratorHelperLoose8(tagNamesBeforeElement), _step2; !(_step2 = _iterator2()).done; ) {
    _ret = _loop2();
    if (_ret) return _ret.v;
  }
  return prependMarkupInsideElement(xml, parentElement, elementMarkup);
}
var TAG_NAME_REG_EXP;
var init_insertElementMarkupAccordingToOrderOfSiblings = __esm({
  "node_modules/write-excel-file/modules/xml/insertElementMarkupAccordingToOrderOfSiblings.js"() {
    init_findElement();
    init_findElementsNonRecursive();
    init_appendMarkupInsideElement();
    init_getChildElements();
    init_prependMarkupInsideElement();
    TAG_NAME_REG_EXP = new RegExp(getOpeningTagRegExpPattern());
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/orderOfSiblings.js
var orderOfSiblings_default;
var init_orderOfSiblings = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/orderOfSiblings.js"() {
    orderOfSiblings_default = {
      // This is what Google AI returned for a search query: "xlsx workbook.xml elements order".
      // They say, this order is defined in `CT_Workbook` schema of ECMA-376 specification.
      "xl/workbook.xml": [["workbook", [
        "workbookPr",
        // (Workbook Properties)
        "bookViews",
        // (Book Views)
        "sheets",
        // (List of sheets)
        "pivotCaches",
        // (If applicable)
        "definedNames",
        // (Named ranges)
        "calcPr"
        // (Calculation properties)
      ]]],
      // This is what Google AI returned for a search query: "xlsx styles.xml elements order".
      // They say, this order is defined in `CT_Stylesheet` schema of ECMA-376 specification.
      "xl/styles.xml": [["styleSheet", [
        "numFmts",
        // Defines custom number formats.
        "fonts",
        // Contains font definitions (font name, size, color).
        "fills",
        // Defines cell background colors/patterns.
        "borders",
        // Defines cell borders.
        "cellStyleXfs",
        // Master cell styles (usually style 0 is "Normal").
        "cellXfs",
        // Actual cell formatting definitions (<xf>) referenced by cells.
        "cellStyles",
        // Connects named styles to cellStyleXfs.
        "dxfs",
        // Differential formats (conditional formatting).
        "tableStyles"
        // Table-specific styles.
      ]]],
      // This is what Google AI returned for a search query: "xlsx sheet.xml elements order".
      // They say, this order is defined in `CT_Worksheet` schema of ECMA-376 specification.
      "xl/worksheets/sheet{id}.xml": [["worksheet", [
        "sheetPr",
        // Sheet properties (e.g., tab color, filter configurations).
        "dimension",
        // Defines the range of used cells (e.g., ref="A1:C10").
        "sheetViews",
        // View settings like freeze panes, zoom level, and whether the sheet is selected.
        "sheetFormatPr",
        // Default row height and column width properties.
        "cols",
        // Defines column-specific properties (width, hidden status).
        "sheetData",
        // (Required) The main container for cell data, rows, and values.
        "sheetCalcPr",
        // Calculation properties.
        "sheetProtection",
        // Sheet-level security and locked status.
        "protectedRanges",
        // Specific ranges that are protected.
        "scenarios",
        // Worksheet scenarios.
        "autoFilter",
        // Filter range definitions.
        "sortState",
        // Current sort information.
        "dataConsolidate",
        // Data consolidation settings.
        "customSheetViews",
        // Custom view settings.
        "mergeCells",
        // Defines ranges of merged cells.
        "phoneticPr",
        // Phonetic information properties.
        "conditionalFormatting",
        // Rules for formatting based on cell values.
        "dataValidations",
        // Data entry rules and dropdowns.
        "hyperlinks",
        // Links to external sites or other sheet locations.
        "printOptions",
        // Defines specific printing preferences, such as centering, gridlines, and headings.
        "pageMargins",
        // Defines the white space between the worksheet data and the edges of the printed page.
        "pageSetup",
        // Printing and layout settings.
        "headerFooter",
        // Sheet header and footer content.
        "rowBreaks",
        // Manual page breaks.
        "colBreaks",
        // Manual page breaks.
        "drawing",
        // References to graphics or charts (points to drawing.xml).
        "legacyDrawing",
        // References to legacy objects like comments or form controls.
        "picture",
        // Background image properties.
        "oleObjects",
        // Embedded OLE objects.
        "controls",
        // Form or ActiveX controls.
        "tableParts",
        // Links to defined Excel tables within the sheet.
        "extLst"
        // Extension list for future-proofing and custom metadata.
      ]]]
    };
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/getOrderOfSiblings.js
function getOrderOfSiblings(fileName) {
  var orderOfSiblings = orderOfSiblings_default[fileName];
  if (!orderOfSiblings) {
    return;
  }
  for (var _len = arguments.length, parentTagNames = new Array(_len > 1 ? _len - 1 : 0), _key = 1; _key < _len; _key++) {
    parentTagNames[_key - 1] = arguments[_key];
  }
  if (parentTagNames.length === 0) {
    throw new Error("At least one parent element tag name is required");
  }
  var _loop = function _loop2() {
    var tagName = _parentTagNames[_i];
    var orderOfSiblingsMatchingElement = orderOfSiblings.find(function(element) {
      if (Array.isArray(element)) {
        return element[0] === tagName;
      } else {
        return element === tagName;
      }
    });
    if (!orderOfSiblingsMatchingElement) {
      return {
        v: void 0
      };
    }
    if (Array.isArray(orderOfSiblingsMatchingElement)) {
      orderOfSiblings = orderOfSiblingsMatchingElement[1];
    } else {
      return {
        v: void 0
      };
    }
  }, _ret;
  for (var _i = 0, _parentTagNames = parentTagNames; _i < _parentTagNames.length; _i++) {
    _ret = _loop();
    if (_ret) return _ret.v;
  }
  if (orderOfSiblings) {
    return orderOfSiblings.map(function(element) {
      if (Array.isArray(element)) {
        return element[0];
      } else {
        return element;
      }
    });
  }
}
var init_getOrderOfSiblings = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/getOrderOfSiblings.js"() {
    init_orderOfSiblings();
  }
});

// node_modules/write-excel-file/modules/xlsx/features/conditionalFormatting.js
function _createForOfIteratorHelperLoose9(r, e) {
  var t = "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (t) return (t = t.call(r)).next.bind(t);
  if (Array.isArray(r) || (t = _unsupportedIterableToArray11(r)) || e && r && "number" == typeof r.length) {
    t && (r = t);
    var o = 0;
    return function() {
      return o >= r.length ? { done: true } : { done: false, value: r[o++] };
    };
  }
  throw new TypeError("Invalid attempt to iterate non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray11(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray11(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray11(r, a) : void 0;
  }
}
function _arrayLikeToArray11(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function getConditionalFormattingRulesXml(conditionalFormattingRules) {
  var xml = "";
  var i2 = 0;
  for (var _iterator = _createForOfIteratorHelperLoose9(conditionalFormattingRules), _step; !(_step = _iterator()).done; ) {
    var conditionalFormattingRule = _step.value;
    var _conditionalFormattin = conditionalFormattingRule.cellRange, from = _conditionalFormattin.from, to = _conditionalFormattin.to, _conditionalFormattin2 = conditionalFormattingRule.condition, formula = _conditionalFormattin2.formula, operator = _conditionalFormattin2.operator, value = _conditionalFormattin2.value, value2 = _conditionalFormattin2.value2;
    var cellRange = getCellAddress(from.row - 1, from.column - 1) + ":" + getCellAddress(to.row - 1, to.column - 1);
    xml += '<conditionalFormatting sqref="'.concat(cellRange, '">');
    var priority = i2 + 1;
    var dxfId = conditionalFormattingRule._globalIndex;
    if (formula) {
      xml += '<cfRule type="expression" dxfId="'.concat(dxfId, '" priority="').concat(priority, '">');
      xml += "<formula>".concat(sanitizeTextContent(formula), "</formula>");
      xml += "</cfRule>";
    } else if (operator) {
      xml += '<cfRule type="cellIs" operator="'.concat(getXlsxOperatorName(operator), '" dxfId="').concat(dxfId, '" priority="').concat(priority, '">');
      xml += "<formula>".concat(sanitizeTextContent(formatValue(value)), "</formula>");
      if (getXlsxOperatorName(operator) === "between") {
        xml += "<formula>".concat(sanitizeTextContent(formatValue(value2)), "</formula>");
      }
      xml += "</cfRule>";
    } else {
      throw new Error("Invalid conditional formatting rule:\n".concat(JSON.stringify(conditionalFormattingRule, null, 2)));
    }
    xml += "</conditionalFormatting>";
    i2++;
  }
  return xml;
}
function formatValue(value) {
  if (typeof value === "string") {
    return '"' + value + '"';
  }
  return String(value);
}
function getXlsxOperatorName(operator) {
  switch (operator) {
    case "<":
      return "lessThan";
    case ">":
      return "greaterThan";
    case "<=":
      return "lessThanOrEqual";
    case ">=":
      return "greaterThanOrEqual";
    case "=":
      return "equal";
    case "!=":
      return "notEqual";
    case "...":
      return "between";
    default:
      throw new Error("Unknown conditional formatting operator: ".concat(operator));
  }
}
function getConditionalFormattingStylesXml(sheetsConditionalFormatting) {
  var totalConditionalFormattingRulesCount = 0;
  for (var _iterator2 = _createForOfIteratorHelperLoose9(sheetsConditionalFormatting), _step2; !(_step2 = _iterator2()).done; ) {
    var conditionalFormattingOfSheet = _step2.value;
    if (conditionalFormattingOfSheet) {
      totalConditionalFormattingRulesCount += conditionalFormattingOfSheet.length;
    }
  }
  var xml = "";
  xml += '<dxfs count="'.concat(totalConditionalFormattingRulesCount, '">');
  for (var _iterator3 = _createForOfIteratorHelperLoose9(sheetsConditionalFormatting), _step3; !(_step3 = _iterator3()).done; ) {
    var _conditionalFormattingOfSheet = _step3.value;
    if (_conditionalFormattingOfSheet) {
      for (var _iterator4 = _createForOfIteratorHelperLoose9(_conditionalFormattingOfSheet), _step4; !(_step4 = _iterator4()).done; ) {
        var conditionalFormattingRule = _step4.value;
        var _conditionalFormattin3 = conditionalFormattingRule.style, fontFamily = _conditionalFormattin3.fontFamily, fontSize = _conditionalFormattin3.fontSize, fontWeight = _conditionalFormattin3.fontWeight, fontStyle = _conditionalFormattin3.fontStyle, textDecoration = _conditionalFormattin3.textDecoration, textColor = _conditionalFormattin3.textColor, backgroundColor = _conditionalFormattin3.backgroundColor, fillPatternStyle = _conditionalFormattin3.fillPatternStyle, fillPatternColor = _conditionalFormattin3.fillPatternColor, borderColor = _conditionalFormattin3.borderColor, borderStyle = _conditionalFormattin3.borderStyle, leftBorderColor = _conditionalFormattin3.leftBorderColor, leftBorderStyle = _conditionalFormattin3.leftBorderStyle, rightBorderColor = _conditionalFormattin3.rightBorderColor, rightBorderStyle = _conditionalFormattin3.rightBorderStyle, topBorderColor = _conditionalFormattin3.topBorderColor, topBorderStyle = _conditionalFormattin3.topBorderStyle, bottomBorderColor = _conditionalFormattin3.bottomBorderColor, bottomBorderStyle = _conditionalFormattin3.bottomBorderStyle;
        xml += "<dxf>";
        var font = {
          fontFamily,
          fontSize,
          fontWeight,
          fontStyle,
          textDecoration,
          textColor
        };
        if (hasFont(font)) {
          if (fontFamily) {
            throw new Error("Conditional formatting can't be used to override font family");
          }
          if (typeof fontSize === "number") {
            throw new Error("Conditional formatting can't be used to override font size");
          }
          xml += getFontXml(font);
        }
        var fill = {
          backgroundColor,
          fillPatternStyle,
          fillPatternColor
        };
        if (hasFill(fill)) {
          xml += getFillXml(fill, {
            conditionalFormatting: true
          });
        }
        var border = {
          borderColor,
          borderStyle,
          leftBorderColor,
          leftBorderStyle,
          rightBorderColor,
          rightBorderStyle,
          topBorderColor,
          topBorderStyle,
          bottomBorderColor,
          bottomBorderStyle
        };
        if (hasBorder(border)) {
          xml += getBorderXml(border);
        }
        xml += "</dxf>";
      }
    }
  }
  xml += "</dxfs>";
  return xml;
}
var conditionalFormatting_default;
var init_conditionalFormatting = __esm({
  "node_modules/write-excel-file/modules/xlsx/features/conditionalFormatting.js"() {
    init_sanitizeTextContent();
    init_insertElementMarkupAccordingToOrderOfSiblings();
    init_hasFill();
    init_getFillXml();
    init_hasBorder();
    init_getBorderXml();
    init_hasFont();
    init_getFontXml();
    init_getCellAddress();
    init_getOrderOfSiblings();
    conditionalFormatting_default = {
      files: {
        transform: {
          "xl/worksheets/sheet{id}.xml": {
            // For some weird reason, Excel 2007 demands `<conditionalFormatting/>` element to go before `<drawing/>` element.
            // Because `<drawing/>` element is added before any of the `insert()`s of any features,
            // this feature has to use a `transform()` function instead of an `insert()` function.
            transform: function transform(xml, sheetOptions, _ref) {
              var sheetIndex = _ref.sheetIndex, sheetId = _ref.sheetId;
              var conditionalFormatting = sheetOptions.conditionalFormatting;
              if (conditionalFormatting) {
                var conditionalFormattingRulesXml = getConditionalFormattingRulesXml(conditionalFormatting);
                return insertElementMarkupAccordingToOrderOfSiblings(xml, conditionalFormattingRulesXml, getOrderOfSiblings("xl/worksheets/sheet{id}.xml", "worksheet"), "worksheet");
              }
              return xml;
            }
          },
          "xl/styles.xml": {
            insert: function insert(sheetsOptions) {
              var sheetsConditionalFormatting = sheetsOptions.map(function(sheetOptions) {
                return sheetOptions.conditionalFormatting;
              });
              if (sheetsConditionalFormatting.some(Boolean)) {
                return getConditionalFormattingStylesXml(sheetsConditionalFormatting);
              }
            }
          }
        }
      }
    };
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/getFileExtensionForContentType.js
function getFileExtensionForContentType(contentType) {
  if (!contentType) {
    throw new Error("`contentType` is required");
  }
  var extension = contentType.toLowerCase().replace(/.*\//, "");
  if (!extension) {
    throw new Error("Unsupported `contentType`: " + contentType);
  }
  return extension;
}
var init_getFileExtensionForContentType = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/getFileExtensionForContentType.js"() {
  }
});

// node_modules/write-excel-file/modules/xlsx/features/images.js
function _typeof3(o) {
  "@babel/helpers - typeof";
  return _typeof3 = "function" == typeof Symbol && "symbol" == typeof Symbol.iterator ? function(o2) {
    return typeof o2;
  } : function(o2) {
    return o2 && "function" == typeof Symbol && o2.constructor === Symbol && o2 !== Symbol.prototype ? "symbol" : typeof o2;
  }, _typeof3(o);
}
function _createForOfIteratorHelperLoose10(r, e) {
  var t = "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (t) return (t = t.call(r)).next.bind(t);
  if (Array.isArray(r) || (t = _unsupportedIterableToArray12(r)) || e && r && "number" == typeof r.length) {
    t && (r = t);
    var o = 0;
    return function() {
      return o >= r.length ? { done: true } : { done: false, value: r[o++] };
    };
  }
  throw new TypeError("Invalid attempt to iterate non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _toConsumableArray(r) {
  return _arrayWithoutHoles(r) || _iterableToArray(r) || _unsupportedIterableToArray12(r) || _nonIterableSpread();
}
function _nonIterableSpread() {
  throw new TypeError("Invalid attempt to spread non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray12(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray12(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray12(r, a) : void 0;
  }
}
function _iterableToArray(r) {
  if ("undefined" != typeof Symbol && null != r[Symbol.iterator] || null != r["@@iterator"]) return Array.from(r);
}
function _arrayWithoutHoles(r) {
  if (Array.isArray(r)) return _arrayLikeToArray12(r);
}
function _arrayLikeToArray12(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function ownKeys3(e, r) {
  var t = Object.keys(e);
  if (Object.getOwnPropertySymbols) {
    var o = Object.getOwnPropertySymbols(e);
    r && (o = o.filter(function(r2) {
      return Object.getOwnPropertyDescriptor(e, r2).enumerable;
    })), t.push.apply(t, o);
  }
  return t;
}
function _objectSpread3(e) {
  for (var r = 1; r < arguments.length; r++) {
    var t = null != arguments[r] ? arguments[r] : {};
    r % 2 ? ownKeys3(Object(t), true).forEach(function(r2) {
      _defineProperty3(e, r2, t[r2]);
    }) : Object.getOwnPropertyDescriptors ? Object.defineProperties(e, Object.getOwnPropertyDescriptors(t)) : ownKeys3(Object(t)).forEach(function(r2) {
      Object.defineProperty(e, r2, Object.getOwnPropertyDescriptor(t, r2));
    });
  }
  return e;
}
function _defineProperty3(e, r, t) {
  return (r = _toPropertyKey3(r)) in e ? Object.defineProperty(e, r, { value: t, enumerable: true, configurable: true, writable: true }) : e[r] = t, e;
}
function _toPropertyKey3(t) {
  var i2 = _toPrimitive3(t, "string");
  return "symbol" == _typeof3(i2) ? i2 : i2 + "";
}
function _toPrimitive3(t, r) {
  if ("object" != _typeof3(t) || !t) return t;
  var e = t[Symbol.toPrimitive];
  if (void 0 !== e) {
    var i2 = e.call(t, r || "default");
    if ("object" != _typeof3(i2)) return i2;
    throw new TypeError("@@toPrimitive must return a primitive value.");
  }
  return ("string" === r ? String : Number)(t);
}
function getContentTypesXml(sheetsImages) {
  var imagesFromAllSheets = sheetsImages.reduce(function(all, images) {
    return [].concat(_toConsumableArray(all), _toConsumableArray(images || []));
  }, []);
  var xml = "";
  for (var _iterator = _createForOfIteratorHelperLoose10(getFileExtensionContentTypes(imagesFromAllSheets)), _step; !(_step = _iterator()).done; ) {
    var _step$value = _step.value, fileExtension = _step$value.fileExtension, contentType = _step$value.contentType;
    xml += '<Default Extension="'.concat(fileExtension, '" ContentType="').concat(contentType, '"/>');
  }
  return xml;
}
function getFileExtensionContentTypes(images) {
  var fileExtensionContentTypes = [];
  var addFileExtensionContentType = function addFileExtensionContentType2(image2) {
    var fileExtension = getFileExtensionForContentType(image2.contentType);
    var existingFileExtensionContentType = fileExtensionContentTypes.find(function(_) {
      return _.fileExtension === fileExtension;
    });
    if (!existingFileExtensionContentType) {
      fileExtensionContentTypes.push({
        fileExtension,
        contentType: image2.contentType
      });
    }
  };
  for (var _iterator2 = _createForOfIteratorHelperLoose10(images), _step2; !(_step2 = _iterator2()).done; ) {
    var image = _step2.value;
    addFileExtensionContentType(image);
  }
  return fileExtensionContentTypes;
}
function getImageFileName(image, _ref4) {
  var sheetIndex = _ref4.sheetIndex, imageIndex = _ref4.imageIndex;
  var sheetNumber = sheetIndex + 1;
  var imageNumber = imageIndex + 1;
  return "sheet".concat(sheetNumber, "-image").concat(imageNumber, ".").concat(getFileExtensionForContentType(image.contentType));
}
function getImagesDrawingXml(_ref5) {
  var images = _ref5.images;
  var xml = "";
  var i2 = 0;
  var _loop = function _loop2() {
    var image = _step3.value;
    var imageId = i2 + 1;
    var pxToEmu = function pxToEmu2(px) {
      return pxToEmu_(px, image.dpi);
    };
    xml += "<xdr:oneCellAnchor>";
    xml += "<xdr:from>";
    xml += "<xdr:col>".concat(image.anchor.column - 1, "</xdr:col>");
    xml += "<xdr:colOff>".concat(typeof image.offsetX === "number" ? pxToEmu(image.offsetX) : 0, "</xdr:colOff>");
    xml += "<xdr:row>".concat(image.anchor.row - 1, "</xdr:row>");
    xml += "<xdr:rowOff>".concat(typeof image.offsetY === "number" ? pxToEmu(image.offsetY) : 0, "</xdr:rowOff>");
    xml += "</xdr:from>";
    xml += '<xdr:ext cx="'.concat(pxToEmu(image.width), '" cy="').concat(pxToEmu(image.height), '"/>');
    xml += "<xdr:pic>";
    xml += "<xdr:nvPicPr>";
    xml += '<xdr:cNvPr id="'.concat(imageId, '" name="').concat(image.title ? sanitizeAttributeValue(image.title) : "Picture " + imageId, '" descr="').concat(image.description ? sanitizeAttributeValue(image.description) : "", '"/>');
    xml += "<xdr:cNvPicPr>";
    xml += '<a:picLocks noChangeAspect="1"/>';
    xml += "</xdr:cNvPicPr>";
    xml += "</xdr:nvPicPr>";
    xml += "<xdr:blipFill>";
    xml += '<a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rId-image-'.concat(imageId, '" cstate="print"/>');
    xml += "<a:stretch>";
    xml += "<a:fillRect/>";
    xml += "</a:stretch>";
    xml += "</xdr:blipFill>";
    xml += "<xdr:spPr>";
    xml += '<a:prstGeom prst="rect">';
    xml += "<a:avLst/>";
    xml += "</a:prstGeom>";
    xml += "</xdr:spPr>";
    xml += "</xdr:pic>";
    xml += "<xdr:clientData/>";
    xml += "</xdr:oneCellAnchor>";
    i2++;
  };
  for (var _iterator3 = _createForOfIteratorHelperLoose10(images), _step3; !(_step3 = _iterator3()).done; ) {
    _loop();
  }
  return xml;
}
function getImagesDrawingXmlRels(_ref6) {
  var images = _ref6.images, sheetIndex = _ref6.sheetIndex;
  return images.map(function(image, i2) {
    var imageId = i2 + 1;
    return '<Relationship Id="rId-image-'.concat(imageId, '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/').concat(getImageFileName(image, {
      sheetIndex,
      imageIndex: i2
    }), '"/>');
  }).join("");
}
function pxToEmu_(px, imageDpi) {
  var displayDpi = DEFAULT_DISPLAY_DPI;
  return Math.round(px * 9525 * (DEFAULT_DISPLAY_DPI / displayDpi) * (DEFAULT_IMAGE_DPI / imageDpi));
}
var images_default, DEFAULT_DISPLAY_DPI, DEFAULT_IMAGE_DPI;
var init_images = __esm({
  "node_modules/write-excel-file/modules/xlsx/features/images.js"() {
    init_sanitizeAttributeValue();
    init_getFileExtensionForContentType();
    images_default = {
      files: {
        transform: {
          "[Content_Types].xml": {
            insert: function insert2(sheetsOptions) {
              var sheetsImages = sheetsOptions.map(function(sheetOptions) {
                return sheetOptions.images;
              });
              if (sheetsImages.some(Boolean)) {
                return getContentTypesXml(sheetsImages);
              }
            }
          },
          "xl/drawings/drawing{id}.xml": {
            insert: function insert3(sheetOptions, _ref) {
              var sheetIndex = _ref.sheetIndex, sheetId = _ref.sheetId;
              var images = sheetOptions.images;
              if (images) {
                return getImagesDrawingXml({
                  images
                });
              }
            }
          },
          "xl/drawings/_rels/drawing{id}.xml.rels": {
            insert: function insert4(sheetOptions, _ref2) {
              var sheetIndex = _ref2.sheetIndex, sheetId = _ref2.sheetId;
              var images = sheetOptions.images;
              if (images) {
                return getImagesDrawingXmlRels({
                  images,
                  sheetIndex
                });
              }
            }
          }
        },
        write: {
          files: function files(sheetsOptions, _ref3) {
            var read = _ref3.read;
            var sheetsImages = sheetsOptions.map(function(sheetOptions) {
              return sheetOptions.images;
            });
            if (sheetsImages.some(Boolean)) {
              return sheetsImages.map(function(images, sheetIndex) {
                if (images) {
                  return images.reduce(function(imagesContent, image, imageIndex) {
                    return _objectSpread3(_objectSpread3({}, imagesContent), {}, _defineProperty3({}, "xl/media/".concat(getImageFileName(image, {
                      sheetIndex,
                      imageIndex
                    })), image.content));
                  }, {});
                }
                return {};
              }).reduce(function(allImagesContent, sheetImagesContent) {
                return _objectSpread3(_objectSpread3({}, allImagesContent), sheetImagesContent);
              }, {});
            }
          }
        }
      }
    };
    DEFAULT_DISPLAY_DPI = 96;
    DEFAULT_IMAGE_DPI = 96;
  }
});

// node_modules/write-excel-file/modules/xml/replaceElement.js
function replaceElement(xml, element, replacementXml) {
  if (element.selfClosingTag) {
    return xml.slice(0, element.openingTagStartIndex) + replacementXml + xml.slice(element.openingTagEndIndex + 1);
  }
  return xml.slice(0, element.openingTagStartIndex) + replacementXml + xml.slice(element.closingTagEndIndex + 1);
}
var init_replaceElement = __esm({
  "node_modules/write-excel-file/modules/xml/replaceElement.js"() {
  }
});

// node_modules/write-excel-file/modules/xml/findElementInsideElement.js
function findElementInsideElement(xml, tagName, enclosingElement) {
  var element = findElement(getMarkupInsideElement(xml, enclosingElement), tagName);
  if (element) {
    applyEnclosingElementOffset(element, enclosingElement);
    return element;
  }
}
var init_findElementInsideElement = __esm({
  "node_modules/write-excel-file/modules/xml/findElementInsideElement.js"() {
    init_findElement();
    init_getMarkupInsideElement();
    init_applyEnclosingElementOffset();
  }
});

// node_modules/write-excel-file/modules/xlsx/features/stickyRowsOrColumns.js
function hasStickyRowsOrColumns(sheetOptions) {
  return Boolean(sheetOptions.stickyRowsCount) || Boolean(sheetOptions.stickyColumnsCount);
}
var stickyRowsOrColumns_default;
var init_stickyRowsOrColumns = __esm({
  "node_modules/write-excel-file/modules/xlsx/features/stickyRowsOrColumns.js"() {
    init_findElement();
    init_replaceElement();
    init_prependMarkupInsideElement();
    init_appendMarkupInsideElement();
    init_getOpeningTagMarkup();
    init_getClosingTagMarkup();
    init_getSelfClosingTagMarkup();
    init_findElementInsideElement();
    init_insertElementMarkupAccordingToOrderOfSiblings();
    init_getCellAddress();
    init_getOrderOfSiblings();
    stickyRowsOrColumns_default = {
      files: {
        transform: {
          "xl/worksheets/sheet{id}.xml": {
            transform: function transform2(xml, sheetOptions, _ref) {
              var sheetIndex = _ref.sheetIndex, sheetId = _ref.sheetId;
              if (hasStickyRowsOrColumns(sheetOptions)) {
                var stickyRowsCount = sheetOptions.stickyRowsCount, stickyColumnsCount = sheetOptions.stickyColumnsCount;
                var paneAttributes = {
                  // The vertical position of the split, in 1/20th of a point (twips),
                  // or, when frozen, the number of visible rows in the top pane(s).
                  ySplit: stickyRowsCount || 0,
                  // The horizontal position of the split, in 1/20th of a point (twips),
                  // or, when frozen, the number of visible columns in the left pane(s).
                  xSplit: stickyColumnsCount || 0,
                  // The visible cell in the top-left corner of the bottom-right pane.
                  topLeftCell: getCellAddress(stickyRowsCount || 0, stickyColumnsCount || 0),
                  // `activePane` defines which pane is active in a "split" or "frozen" `state`.
                  // Possible values: "bottomLeft", "bottomRight", "topLeft", "topRight".
                  activePane: "bottomRight",
                  // `state: "frozen"` indicates that the panes are frozen, meaning the split area
                  // (usually top rows or leftmost columns) remains fixed while the rest of the sheet scrolls.
                  // Other possible values:
                  // "split" — Indicates that the window is split into separate panes that can be scrolled independently, but are not locked in place.
                  // "frozenSplit" — A combination used in specific scenarios (often by Excel itself) to manage complex freezing.
                  state: "frozen"
                };
                var sheetViewElement = findElement(xml, "sheetView");
                if (sheetViewElement) {
                  var paneElement = findElementInsideElement(xml, "pane", sheetViewElement);
                  var paneXml = getSelfClosingTagMarkup("pane", paneAttributes);
                  if (paneElement) {
                    xml = replaceElement(xml, paneElement, paneXml);
                  } else {
                    xml = appendMarkupInsideElement(xml, sheetViewElement, paneXml);
                  }
                } else {
                  var sheetViewsElement = findElement(xml, "sheetViews");
                  if (sheetViewsElement) {
                    throw new Error("xl/worksheets/sheet".concat(sheetId, ".xml: <sheetViews/> element exists but it doesn't contain any <sheetView/> elements"));
                  }
                  var sheetViewAttributes = {
                    tabSelected: sheetIndex === 0 ? 1 : 0,
                    // The first sheet is selected by default.
                    workbookViewId: 0
                  };
                  var sheetViewsXml = getOpeningTagMarkup("sheetViews") + getOpeningTagMarkup("sheetView", sheetViewAttributes) + getSelfClosingTagMarkup("pane", paneAttributes) + getClosingTagMarkup("sheetView", sheetViewAttributes) + getClosingTagMarkup("sheetViews");
                  var worksheetElement = findElement(xml, "worksheet");
                  xml = prependMarkupInsideElement(xml, worksheetElement, sheetViewsXml);
                }
              }
              return xml;
            }
          },
          "xl/workbook.xml": {
            transform: function transform3(xml, sheetsOptions) {
              if (sheetsOptions.some(hasStickyRowsOrColumns)) {
                var workbookViewElement = findElement(xml, "workbookView");
                if (!workbookViewElement) {
                  var bookViewsElement = findElement(xml, "bookViews");
                  if (bookViewsElement) {
                    throw new Error("xl/workbook.xml: <bookViews/> element exists but it doesn't contain any <workbookView/> elements");
                  }
                  return insertElementMarkupAccordingToOrderOfSiblings(xml, "<bookViews><workbookView/></bookViews>", getOrderOfSiblings("xl/workbook.xml", "workbook"), "workbook");
                }
              }
              return xml;
            }
          }
        }
      }
    };
  }
});

// node_modules/write-excel-file/modules/xlsx/getFeatures.js
function getFeatures(customFeatures) {
  var features = [];
  features.push(conditionalFormatting_default);
  features.push(images_default);
  features.push(stickyRowsOrColumns_default);
  if (customFeatures) {
    customFeatures.forEach(validateFeature);
    features = features.concat(customFeatures);
  }
  return features;
}
function validateFeature(feature) {
  if (feature.files && feature.files.transform) {
    for (var _i = 0, _Object$keys = Object.keys(feature.files.transform); _i < _Object$keys.length; _i++) {
      var key = _Object$keys[_i];
      if (TRANSFORMABLE_FILES.indexOf(key) < 0) {
        throw new Error("Unknown file to transform: ".concat(key));
      }
    }
  }
}
var TRANSFORMABLE_FILES;
var init_getFeatures = __esm({
  "node_modules/write-excel-file/modules/xlsx/getFeatures.js"() {
    init_conditionalFormatting();
    init_images();
    init_stickyRowsOrColumns();
    TRANSFORMABLE_FILES = ["[Content_Types].xml", "_rels/.rels", "xl/styles.xml", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/worksheets/sheet{id}.xml", "xl/worksheets/_rels/sheet{id}.xml.rels", "xl/drawings/drawing{id}.xml", "xl/drawings/_rels/drawing{id}.xml.rels"];
  }
});

// node_modules/write-excel-file/modules/xlsx/validateSheetData.js
function _createForOfIteratorHelperLoose11(r, e) {
  var t = "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (t) return (t = t.call(r)).next.bind(t);
  if (Array.isArray(r) || (t = _unsupportedIterableToArray13(r)) || e && r && "number" == typeof r.length) {
    t && (r = t);
    var o = 0;
    return function() {
      return o >= r.length ? { done: true } : { done: false, value: r[o++] };
    };
  }
  throw new TypeError("Invalid attempt to iterate non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray13(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray13(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray13(r, a) : void 0;
  }
}
function _arrayLikeToArray13(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function validateSheetData(data) {
  if (!Array.isArray(data)) {
    throw new TypeError("Expected sheet data to be an array of rows");
  }
  for (var _iterator = _createForOfIteratorHelperLoose11(data), _step; !(_step = _iterator()).done; ) {
    var row = _step.value;
    if (Array.isArray(row)) {
      return;
    } else {
      throw new Error("Expected each sheet data row to be an array");
    }
  }
}
var init_validateSheetData = __esm({
  "node_modules/write-excel-file/modules/xlsx/validateSheetData.js"() {
  }
});

// node_modules/write-excel-file/modules/xlsx/initializeSharedStrings.js
function initializeSharedStrings() {
  var sharedStrings = [];
  var sharedStringIdByString = {};
  return {
    getSharedStrings: function getSharedStrings() {
      return sharedStrings;
    },
    findOrCreateSharedString: function findOrCreateSharedString(string) {
      var id = sharedStringIdByString[string];
      if (id === void 0) {
        id = sharedStrings.length;
        sharedStringIdByString[string] = id;
        sharedStrings.push(string);
      }
      return id;
    }
  };
}
var init_initializeSharedStrings = __esm({
  "node_modules/write-excel-file/modules/xlsx/initializeSharedStrings.js"() {
  }
});

// node_modules/write-excel-file/modules/xlsx/validateSheetName.js
function validateSheetName(sheetName) {
  if (!sheetName) {
    throw new Error("Sheet name can't be empty");
  }
  if (sheetName.length > 31) {
    throw new Error('Sheet name "'.concat(sheetName, `" can't be longer than 31 characters`));
  }
  if (ILLEGAL_CHARACTERS_IN_SHEET_NAME.test(sheetName)) {
    throw new Error('Sheet name "'.concat(sheetName, '" contains illegal characters: []/\\:*?'));
  }
}
var ILLEGAL_CHARACTERS_IN_SHEET_NAME;
var init_validateSheetName = __esm({
  "node_modules/write-excel-file/modules/xlsx/validateSheetName.js"() {
    ILLEGAL_CHARACTERS_IN_SHEET_NAME = /[\[\]\/\\:*?]+/;
  }
});

// node_modules/write-excel-file/modules/xlsx/initializeSheets.js
function _createForOfIteratorHelperLoose12(r, e) {
  var t = "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (t) return (t = t.call(r)).next.bind(t);
  if (Array.isArray(r) || (t = _unsupportedIterableToArray14(r)) || e && r && "number" == typeof r.length) {
    t && (r = t);
    var o = 0;
    return function() {
      return o >= r.length ? { done: true } : { done: false, value: r[o++] };
    };
  }
  throw new TypeError("Invalid attempt to iterate non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray14(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray14(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray14(r, a) : void 0;
  }
}
function _arrayLikeToArray14(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function initializeSheets(sheetsData, sheetsOptions, globalOptions) {
  var _initializeSharedStri = initializeSharedStrings(), getSharedStrings = _initializeSharedStri.getSharedStrings, findOrCreateSharedString = _initializeSharedStri.findOrCreateSharedString;
  var defaultFont = getDefaultFont(globalOptions);
  var _initializeStyles = initializeStyles(defaultFont), getCellStyles = _initializeStyles.getCellStyles, findOrCreateCellStyle = _initializeStyles.findOrCreateCellStyle;
  var sheetNames = sheetsOptions.map(function(sheetOptions) {
    return sheetOptions.sheet;
  });
  for (var _iterator = _createForOfIteratorHelperLoose12(sheetNames), _step; !(_step = _iterator()).done; ) {
    var sheetName = _step.value;
    validateSheetName(sheetName);
  }
  var sheetXmlParameters = [];
  var sheetIndex = 0;
  while (sheetIndex < sheetNames.length) {
    sheetXmlParameters.push({
      sheetData: sheetsData[sheetIndex],
      sheetOptions: sheetsOptions[sheetIndex],
      sheetIndex,
      sheetId: getSheetId(sheetIndex),
      hasDefaultFont: Boolean(defaultFont),
      // hasDefaultFont: Boolean(sheetsDefaultFonts[sheetIndex]),
      // findOrCreateCellStyle: (style) => findOrCreateCellStyle(style, sheetIndex),
      findOrCreateCellStyle,
      findOrCreateSharedString
    });
    sheetIndex++;
  }
  return {
    sheets: sheetNames.map(function(sheetName2, _i) {
      var sheetIndex2 = _i;
      return {
        sheetId: getSheetId(sheetIndex2),
        sheetName: sheetName2,
        sheetXmlParameters: sheetXmlParameters[sheetIndex2]
      };
    }),
    getSharedStrings,
    getCellStyles
  };
}
function getSheetId(sheetIndex) {
  return String(sheetIndex + 1);
}
function getDefaultFont(globalOptions) {
  var fontFamily = globalOptions.fontFamily, fontSize = globalOptions.fontSize;
  if (fontFamily || typeof fontSize === "number") {
    return {
      fontFamily,
      fontSize
    };
  }
}
var init_initializeSheets = __esm({
  "node_modules/write-excel-file/modules/xlsx/initializeSheets.js"() {
    init_initializeStyles();
    init_initializeSharedStrings();
    init_validateSheetName();
  }
});

// node_modules/write-excel-file/modules/getSheetData/getSheetData.js
function getSheetData(objects, columns) {
  var headerRow;
  if (columns.some(function(column) {
    return column.header;
  })) {
    headerRow = columns.map(function(_ref) {
      var header = _ref.header;
      return header || null;
    });
  }
  return (headerRow ? [headerRow] : []).concat(objects.map(function(object, objectIndex) {
    return columns.map(function(_ref2) {
      var cell = _ref2.cell;
      return cell(object, objectIndex);
    });
  }));
}
var init_getSheetData = __esm({
  "node_modules/write-excel-file/modules/getSheetData/getSheetData.js"() {
  }
});

// node_modules/write-excel-file/modules/xlsx/helpers/features/getWrittenFiles.js
function _typeof4(o) {
  "@babel/helpers - typeof";
  return _typeof4 = "function" == typeof Symbol && "symbol" == typeof Symbol.iterator ? function(o2) {
    return typeof o2;
  } : function(o2) {
    return o2 && "function" == typeof Symbol && o2.constructor === Symbol && o2 !== Symbol.prototype ? "symbol" : typeof o2;
  }, _typeof4(o);
}
function ownKeys4(e, r) {
  var t = Object.keys(e);
  if (Object.getOwnPropertySymbols) {
    var o = Object.getOwnPropertySymbols(e);
    r && (o = o.filter(function(r2) {
      return Object.getOwnPropertyDescriptor(e, r2).enumerable;
    })), t.push.apply(t, o);
  }
  return t;
}
function _objectSpread4(e) {
  for (var r = 1; r < arguments.length; r++) {
    var t = null != arguments[r] ? arguments[r] : {};
    r % 2 ? ownKeys4(Object(t), true).forEach(function(r2) {
      _defineProperty4(e, r2, t[r2]);
    }) : Object.getOwnPropertyDescriptors ? Object.defineProperties(e, Object.getOwnPropertyDescriptors(t)) : ownKeys4(Object(t)).forEach(function(r2) {
      Object.defineProperty(e, r2, Object.getOwnPropertyDescriptor(t, r2));
    });
  }
  return e;
}
function _defineProperty4(e, r, t) {
  return (r = _toPropertyKey4(r)) in e ? Object.defineProperty(e, r, { value: t, enumerable: true, configurable: true, writable: true }) : e[r] = t, e;
}
function _toPropertyKey4(t) {
  var i2 = _toPrimitive4(t, "string");
  return "symbol" == _typeof4(i2) ? i2 : i2 + "";
}
function _toPrimitive4(t, r) {
  if ("object" != _typeof4(t) || !t) return t;
  var e = t[Symbol.toPrimitive];
  if (void 0 !== e) {
    var i2 = e.call(t, r || "default");
    if ("object" != _typeof4(i2)) return i2;
    throw new TypeError("@@toPrimitive must return a primitive value.");
  }
  return ("string" === r ? String : Number)(t);
}
function _createForOfIteratorHelperLoose13(r, e) {
  var t = "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (t) return (t = t.call(r)).next.bind(t);
  if (Array.isArray(r) || (t = _unsupportedIterableToArray15(r)) || e && r && "number" == typeof r.length) {
    t && (r = t);
    var o = 0;
    return function() {
      return o >= r.length ? { done: true } : { done: false, value: r[o++] };
    };
  }
  throw new TypeError("Invalid attempt to iterate non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray15(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray15(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray15(r, a) : void 0;
  }
}
function _arrayLikeToArray15(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function getWrittenFiles(features, sheetsOptions, _ref) {
  var read = _ref.read;
  var writtenFiles = {};
  for (var _iterator = _createForOfIteratorHelperLoose13(features), _step; !(_step = _iterator()).done; ) {
    var feature = _step.value;
    if (feature.files && feature.files.write) {
      if (feature.files.write.files) {
        var files2 = feature.files.write.files(sheetsOptions, {
          read
        });
        if (files2) {
          writtenFiles = _objectSpread4(_objectSpread4({}, writtenFiles), files2);
        }
      }
    }
  }
  return writtenFiles;
}
var init_getWrittenFiles = __esm({
  "node_modules/write-excel-file/modules/xlsx/helpers/features/getWrittenFiles.js"() {
  }
});

// node_modules/write-excel-file/modules/xlsx/generateXlsxFileContents.js
function _typeof5(o) {
  "@babel/helpers - typeof";
  return _typeof5 = "function" == typeof Symbol && "symbol" == typeof Symbol.iterator ? function(o2) {
    return typeof o2;
  } : function(o2) {
    return o2 && "function" == typeof Symbol && o2.constructor === Symbol && o2 !== Symbol.prototype ? "symbol" : typeof o2;
  }, _typeof5(o);
}
function ownKeys5(e, r) {
  var t = Object.keys(e);
  if (Object.getOwnPropertySymbols) {
    var o = Object.getOwnPropertySymbols(e);
    r && (o = o.filter(function(r2) {
      return Object.getOwnPropertyDescriptor(e, r2).enumerable;
    })), t.push.apply(t, o);
  }
  return t;
}
function _objectSpread5(e) {
  for (var r = 1; r < arguments.length; r++) {
    var t = null != arguments[r] ? arguments[r] : {};
    r % 2 ? ownKeys5(Object(t), true).forEach(function(r2) {
      _defineProperty5(e, r2, t[r2]);
    }) : Object.getOwnPropertyDescriptors ? Object.defineProperties(e, Object.getOwnPropertyDescriptors(t)) : ownKeys5(Object(t)).forEach(function(r2) {
      Object.defineProperty(e, r2, Object.getOwnPropertyDescriptor(t, r2));
    });
  }
  return e;
}
function _defineProperty5(e, r, t) {
  return (r = _toPropertyKey5(r)) in e ? Object.defineProperty(e, r, { value: t, enumerable: true, configurable: true, writable: true }) : e[r] = t, e;
}
function _toPropertyKey5(t) {
  var i2 = _toPrimitive5(t, "string");
  return "symbol" == _typeof5(i2) ? i2 : i2 + "";
}
function _toPrimitive5(t, r) {
  if ("object" != _typeof5(t) || !t) return t;
  var e = t[Symbol.toPrimitive];
  if (void 0 !== e) {
    var i2 = e.call(t, r || "default");
    if ("object" != _typeof5(i2)) return i2;
    throw new TypeError("@@toPrimitive must return a primitive value.");
  }
  return ("string" === r ? String : Number)(t);
}
function _objectWithoutProperties(e, t) {
  if (null == e) return {};
  var o, r, i2 = _objectWithoutPropertiesLoose(e, t);
  if (Object.getOwnPropertySymbols) {
    var n = Object.getOwnPropertySymbols(e);
    for (r = 0; r < n.length; r++) o = n[r], -1 === t.indexOf(o) && {}.propertyIsEnumerable.call(e, o) && (i2[o] = e[o]);
  }
  return i2;
}
function _objectWithoutPropertiesLoose(r, e) {
  if (null == r) return {};
  var t = {};
  for (var n in r) if ({}.hasOwnProperty.call(r, n)) {
    if (-1 !== e.indexOf(n)) continue;
    t[n] = r[n];
  }
  return t;
}
function _createForOfIteratorHelperLoose14(r, e) {
  var t = "undefined" != typeof Symbol && r[Symbol.iterator] || r["@@iterator"];
  if (t) return (t = t.call(r)).next.bind(t);
  if (Array.isArray(r) || (t = _unsupportedIterableToArray16(r)) || e && r && "number" == typeof r.length) {
    t && (r = t);
    var o = 0;
    return function() {
      return o >= r.length ? { done: true } : { done: false, value: r[o++] };
    };
  }
  throw new TypeError("Invalid attempt to iterate non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.");
}
function _unsupportedIterableToArray16(r, a) {
  if (r) {
    if ("string" == typeof r) return _arrayLikeToArray16(r, a);
    var t = {}.toString.call(r).slice(8, -1);
    return "Object" === t && r.constructor && (t = r.constructor.name), "Map" === t || "Set" === t ? Array.from(r) : "Arguments" === t || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(t) ? _arrayLikeToArray16(r, a) : void 0;
  }
}
function _arrayLikeToArray16(r, a) {
  (null == a || a > r.length) && (a = r.length);
  for (var e = 0, n = Array(a); e < a; e++) n[e] = r[e];
  return n;
}
function generateXlsxFileContents(arg1, arg2, arg3) {
  var _getArguments = getArguments(arg1, arg2, arg3), sheetsDataAndOptions = _getArguments.sheets, options = _getArguments.options;
  var sheetsData = sheetsDataAndOptions.map(function(sheet) {
    return sheet.data;
  });
  var sheetsOptions = sheetsDataAndOptions.map(function(sheet) {
    return sheet.options;
  });
  sheetsOptions = setSheetNames(sheetsOptions);
  sheetsOptions = setConditionalFormattingRulesGlobalIndexes(sheetsOptions);
  var features = getFeatures(options.features);
  var files2 = {};
  var readFile = function readFile2(path) {
    return files2[path];
  };
  var writeFiles = function writeFiles2(filesToWrite) {
    for (var _i = 0, _Object$keys = Object.keys(filesToWrite); _i < _Object$keys.length; _i++) {
      var path = _Object$keys[_i];
      validateFilePath(path);
      validateFileContent(path, filesToWrite[path]);
      files2[path] = filesToWrite[path];
    }
  };
  var _initializeSheets = initializeSheets(sheetsData, sheetsOptions, options), sheets = _initializeSheets.sheets, getSharedStrings = _initializeSheets.getSharedStrings, getCellStyles = _initializeSheets.getCellStyles;
  files2["[Content_Types].xml"] = generateContentTypesXml({
    sheetIds: sheets.map(function(_) {
      return _.sheetId;
    }),
    features,
    sheetsOptions
  });
  files2["_rels/.rels"] = generateRelsXml({
    features,
    sheetsOptions
  });
  files2["xl/_rels/workbook.xml.rels"] = generateWorkbookXmlRels({
    sheetIds: sheets.map(function(_) {
      return _.sheetId;
    }),
    features,
    sheetsOptions
  });
  files2["xl/workbook.xml"] = generateWorkbookXml({
    sheetIdsAndNames: sheets.map(function(_ref) {
      var sheetId2 = _ref.sheetId, sheetName = _ref.sheetName;
      return {
        sheetId: sheetId2,
        sheetName
      };
    }),
    features,
    sheetsOptions
  });
  var sheetIndex = 0;
  for (var _iterator = _createForOfIteratorHelperLoose14(sheets), _step; !(_step = _iterator()).done; ) {
    var _step$value = _step.value, sheetId = _step$value.sheetId, sheetXmlParameters = _step$value.sheetXmlParameters;
    var sheetOptions = sheetsOptions[sheetIndex];
    files2["xl/worksheets/sheet".concat(sheetId, ".xml")] = generateSheetXml(sheetXmlParameters, features);
    files2["xl/worksheets/_rels/sheet".concat(sheetId, ".xml.rels")] = generateSheetXmlRels({
      sheetIndex,
      sheetId,
      sheetOptions,
      features
    });
    files2["xl/drawings/drawing".concat(sheetId, ".xml")] = generateDrawingXml({
      sheetIndex,
      sheetId,
      sheetOptions,
      features
    });
    files2["xl/drawings/_rels/drawing".concat(sheetId, ".xml.rels")] = generateDrawingXmlRels({
      sheetIndex,
      sheetId,
      sheetOptions,
      features
    });
    sheetIndex++;
  }
  writeFiles(getWrittenFiles(features, sheetsOptions, {
    read: readFile
  }));
  files2["xl/styles.xml"] = generateStylesXml(getCellStyles(), sheetsOptions, features);
  files2["xl/sharedStrings.xml"] = generateSharedStringsXml(getSharedStrings());
  removeUnusedDrawings(files2, sheets);
  return files2;
}
function removeUnusedDrawings(files2, sheets) {
  for (var _iterator2 = _createForOfIteratorHelperLoose14(sheets), _step2; !(_step2 = _iterator2()).done; ) {
    var sheetId = _step2.value.sheetId;
    if (files2["xl/drawings/drawing".concat(sheetId, ".xml")] === DRAWING_XML_START + DRAWING_XML_END) {
      delete files2["xl/drawings/drawing".concat(sheetId, ".xml")];
      delete files2["xl/drawings/_rels/drawing".concat(sheetId, ".xml.rels")];
      if (!removeSubstring(files2, "xl/worksheets/sheet".concat(sheetId, ".xml"), generateDrawingReference(getSelfClosingTagMarkup))) {
        throw new Error(COULD_NOT_REMOVE_UNUSED_DRAWINGS);
      }
      removeSubstring(files2, "xl/worksheets/_rels/sheet".concat(sheetId, ".xml.rels"), getDrawingRelationshipXml(sheetId));
      removeSubstring(files2, "[Content_Types].xml", getDrawingContentTypeXml(sheetId));
    }
  }
}
function removeSubstring(files2, key, substring) {
  if (!files2[key]) {
    throw new Error("File not found: ".concat(key));
  }
  if (files2[key].indexOf(substring) < 0) {
    throw new Error('Substring "'.concat(substring, '" not found in "').concat(key, '"'));
  }
  var stringBeforeRemoval = files2[key];
  var stringAfterRemoval = stringBeforeRemoval.replace(substring, "");
  files2[key] = stringAfterRemoval;
  return stringBeforeRemoval !== stringAfterRemoval;
}
function validateFilePath(path) {
  if (path[0] === "/") {
    throw new Error("File path must not start with a slash (/)");
  }
}
function validateFileContent(path, content) {
  if (!content) {
    throw new Error("File `content` not specified: ".concat(path));
  }
}
function getArguments(arg1, arg2, arg3) {
  if (Array.isArray(arg1)) {
    if (arg1.length === 0 || Array.isArray(arg1[0])) {
      validateSheetData(arg1);
      if (Array.isArray(arg1[0]) && arg1.length > 0 && Array.isArray(arg1[0][0])) {
        throw new Error("In order to write multiple sheets, pass an array of sheet objects");
      }
      return {
        sheets: [{
          data: arg1,
          options: arg2 || {}
        }],
        options: arg3 || {}
      };
    } else if (isObject(arg1[0])) {
      if (isObject(arg2) && Array.isArray(arg2.schema)) {
        throw new Error("`schema` parameter was removed, use `columns` parameter instead");
      }
      if (isObject(arg2) && Array.isArray(arg2.columns)) {
        return getArguments(getSheetData(arg1, arg2.columns), arg2, arg3);
      }
      return {
        sheets: arg1.map(function(_ref2) {
          var data = _ref2.data, options = _objectWithoutProperties(_ref2, _excluded);
          if (!data) {
            throw new Error("`data` property is required for each sheet");
          }
          validateSheetData(data);
          return {
            data,
            options: options || {}
          };
        }),
        options: arg2 || {}
      };
    } else {
      throw new Error("Invalid first argument: must be either sheet data \u2014 an array of arrays \u2014 or an array of sheet objects");
    }
  } else {
    throw new Error("Invalid first argument: must be an array");
  }
}
function setSheetNames(sheetsOptions) {
  return sheetsOptions.map(function(sheetOptions, sheetIndex) {
    return _objectSpread5(_objectSpread5({}, sheetOptions), {}, {
      sheet: sheetOptions.sheet || "Sheet".concat(sheetIndex + 1)
    });
  });
}
function setConditionalFormattingRulesGlobalIndexes(sheetsOptions) {
  var globalIndex = 0;
  return sheetsOptions.map(function(sheetOptions) {
    return _objectSpread5(_objectSpread5({}, sheetOptions), {}, {
      conditionalFormatting: sheetOptions.conditionalFormatting && sheetOptions.conditionalFormatting.map(function(conditionalFormattingRule) {
        return _objectSpread5(_objectSpread5({}, conditionalFormattingRule), {}, {
          // `++` operator returns the value before the increment.
          _globalIndex: globalIndex++
        });
      })
    });
  });
}
var _excluded, COULD_NOT_REMOVE_UNUSED_DRAWINGS;
var init_generateXlsxFileContents = __esm({
  "node_modules/write-excel-file/modules/xlsx/generateXlsxFileContents.js"() {
    init_workbook_xml();
    init_workbook_xml_rels();
    init_rels();
    init_Content_Types_xml();
    init_drawing_xml();
    init_drawing_xml_rels();
    init_sheet_xml();
    init_drawingReference();
    init_sheet_xml_rels();
    init_sharedStrings_xml();
    init_styles_xml();
    init_getFeatures();
    init_validateSheetData();
    init_initializeSheets();
    init_getSheetData();
    init_getWrittenFiles();
    init_isObject();
    init_getSelfClosingTagMarkup();
    _excluded = ["data"];
    COULD_NOT_REMOVE_UNUSED_DRAWINGS = "Couldn't remove unused drawings";
  }
});

// node_modules/write-excel-file/modules/export/writeXlsxFileUniversal.js
function writeXlsxFile(arg1, arg2, arg3) {
  return {
    toBlob: function toBlob() {
      return generateXlsxFileAsync(arg1, arg2, arg3, convertFileContentToUint8Array);
    }
  };
}
function generateXlsxFile(arg1, arg2, arg3, convertFileContentToUint8Array2, createZipArchiveAsArrayBuffer, isAsyncZip) {
  var files2 = generateXlsxFileContents(arg1, arg2, arg3);
  return convertFilesContentToUint8Arrays(files2, convertFileContentToUint8Array2).then(function(files3) {
    var result = createZipArchiveAsArrayBuffer(files3);
    if (isAsyncZip) {
      return result.then(function(result2) {
        return convertArrayBufferToBlob(result2);
      });
    } else {
      return convertArrayBufferToBlob(result);
    }
  });
}
function convertArrayBufferToBlob(arrayBuffer) {
  return new Blob([arrayBuffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  });
}
function generateXlsxFileAsync(arg1, arg2, arg3, convertFileContentToUint8Array2) {
  return generateXlsxFile(arg1, arg2, arg3, convertFileContentToUint8Array2, zipToArrayBuffer, true);
}
var init_writeXlsxFileUniversal = __esm({
  "node_modules/write-excel-file/modules/export/writeXlsxFileUniversal.js"() {
    init_convertFileContentToUint8ArrayUniversal();
    init_zipToArrayBuffer();
    init_convertFilesContentToUint8Arrays();
    init_generateXlsxFileContents();
  }
});

// node_modules/write-excel-file/universal/index.js
var universal_exports = {};
__export(universal_exports, {
  default: () => writeXlsxFile,
  getSheetData: () => getSheetData
});
var init_universal = __esm({
  "node_modules/write-excel-file/universal/index.js"() {
    init_writeXlsxFileUniversal();
    init_getSheetData();
  }
});

// src/archive-export.js
var require_archive_export = __commonJS({
  "src/archive-export.js"(exports, module) {
    "use strict";
    var { types } = require_labels();
    var jerusalem = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Asia/Jerusalem",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23"
    });
    function localTimestamp(iso) {
      return iso ? jerusalem.format(new Date(iso)) : null;
    }
    async function writeWorkbook(sheetName, columns, rows) {
      const { default: writeExcelFile } = await Promise.resolve().then(() => (init_universal(), universal_exports));
      const header = columns.map((column) => ({ value: column.header, fontWeight: "bold" }));
      const values = rows.map((row) => columns.map((column) => row[column.key] ?? null));
      const blob = await writeExcelFile([header, ...values], {
        sheet: sheetName,
        rightToLeft: true,
        stickyRowsCount: 1,
        columns: columns.map((column) => ({ width: column.width }))
      }).toBlob();
      return Buffer.from(await blob.arrayBuffer());
    }
    var archiveColumns = [
      { header: "\u0645\u0639\u0631\u0651\u0641 \u0627\u0644\u0631\u0633\u0627\u0644\u0629", key: "message_key", width: 23 },
      { header: "\u0627\u0644\u0646\u0635 \u0627\u0644\u0623\u0635\u0644\u064A \u0623\u0648 \u062A\u0639\u0644\u064A\u0642 \u0627\u0644\u0645\u0631\u0641\u0642", key: "original_text", width: 65 },
      { header: "\u0648\u0642\u062A \u0627\u0644\u062A\u062D\u0648\u064A\u0644 (\u0627\u0644\u0642\u062F\u0633)", key: "received_at", width: 23 },
      { header: "\u0648\u0642\u062A \u0627\u0644\u0631\u0633\u0627\u0644\u0629 \u0627\u0644\u0623\u0635\u0644\u064A\u0629 (\u0627\u0644\u0642\u062F\u0633)", key: "original_at", width: 25 },
      { header: "\u0627\u0644\u0645\u062F\u0631\u0628", key: "trainer_name", width: 23 },
      { header: "\u0646\u0648\u0639 \u0627\u0644\u0631\u0633\u0627\u0644\u0629", key: "type", width: 16 },
      { header: "\u062D\u0627\u0644\u0629 \u0627\u0644\u0645\u0631\u0627\u062C\u0639\u0629", key: "review", width: 25 },
      { header: "\u0631\u0642\u0645 \u0627\u0644\u062A\u0643\u0644\u064A\u0641 \u0627\u0644\u0645\u0631\u062A\u0628\u0637", key: "task_id", width: 20 }
    ];
    function reviewLabel(message) {
      if (message.review === "confirmed") return "\u0645\u0624\u0643\u062F";
      if (message.review === "recorded") return "\u0645\u0633\u062C\u0651\u0644";
      if (!message.trainer_id) return "\u0628\u0627\u0646\u062A\u0638\u0627\u0631 \u062A\u062D\u062F\u064A\u062F \u0627\u0644\u0645\u062F\u0631\u0628";
      if (message.type === "reply") return "\u0628\u0627\u0646\u062A\u0638\u0627\u0631 \u0627\u0644\u062A\u0623\u0643\u064A\u062F";
      return "\u0628\u0627\u0646\u062A\u0638\u0627\u0631 \u0627\u0644\u0645\u0631\u0627\u062C\u0639\u0629";
    }
    function archiveWorkbook(db) {
      const messages = db.prepare(`SELECT m.*, t.name AS trainer_name FROM messages m
    LEFT JOIN trainers t ON t.id=m.trainer_id ORDER BY m.received_at, m.id`).all();
      const rows = messages.map((message) => ({
        ...message,
        received_at: localTimestamp(message.received_at),
        original_at: localTimestamp(message.original_at),
        type: types[message.type],
        review: reviewLabel(message)
      }));
      return writeWorkbook("\u0623\u0631\u0634\u064A\u0641 \u0627\u0644\u0631\u0633\u0627\u0626\u0644", archiveColumns, rows);
    }
    module.exports = { archiveWorkbook, writeWorkbook, localTimestamp };
  }
});

// src/exports.js
var require_exports = __commonJS({
  "src/exports.js"(exports, module) {
    "use strict";
    var { archiveWorkbook, writeWorkbook, localTimestamp } = require_archive_export();
    var { statuses } = require_labels();
    var trackingColumns = [
      { header: "\u0645\u0639\u0631\u0651\u0641 \u0627\u0644\u062A\u0643\u0644\u064A\u0641", key: "id", width: 16 },
      { header: "\u0627\u0644\u0639\u0646\u0648\u0627\u0646", key: "title", width: 45 },
      { header: "\u0627\u0644\u0645\u062F\u0631\u0628", key: "name", width: 24 },
      { header: "\u0627\u0644\u0645\u0648\u0639\u062F (\u0627\u0644\u0642\u062F\u0633)", key: "due_at", width: 23 },
      { header: "\u0627\u0644\u062D\u0627\u0644\u0629", key: "status", width: 21 },
      { header: "\u0622\u062E\u0631 \u0631\u062F \u0645\u0624\u0643\u0651\u062F", key: "last_reply", width: 65 }
    ];
    function trackingWorkbook(db) {
      const tasks = db.prepare(`
    SELECT t.id, t.title, tr.name, t.due_at, t.status, reply.original_text AS last_reply
    FROM tasks t JOIN trainers tr ON tr.id = t.trainer_id
    LEFT JOIN messages reply ON reply.id = t.last_reply_id AND reply.task_id = t.id
      AND reply.type = 'reply' AND reply.review = 'confirmed'
    ORDER BY t.id
  `).all();
      const rows = tasks.map((task) => ({
        ...task,
        due_at: localTimestamp(task.due_at),
        status: statuses[task.status]
      }));
      return writeWorkbook("\u0645\u062A\u0627\u0628\u0639\u0629 \u0627\u0644\u062A\u0643\u0644\u064A\u0641\u0627\u062A", trackingColumns, rows);
    }
    function markDirty(db) {
      db.prepare(`INSERT INTO settings(key, value) VALUES ('export_pending', '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`).run();
    }
    async function exportPending2(db, upload) {
      const pending = db.prepare("SELECT value FROM settings WHERE key = 'export_pending'").get();
      if (!pending) return;
      const [archive, tracking] = await Promise.all([archiveWorkbook(db), trackingWorkbook(db)]);
      await upload("\u0623\u0631\u0634\u064A\u0641 \u0627\u0644\u0631\u0633\u0627\u0626\u0644.xlsx", archive);
      await upload("\u0645\u062A\u0627\u0628\u0639\u0629 \u0627\u0644\u062A\u0643\u0644\u064A\u0641\u0627\u062A.xlsx", tracking);
      db.prepare("DELETE FROM settings WHERE key = 'export_pending' AND value = ?").run(pending.value);
    }
    module.exports = { markDirty, exportPending: exportPending2 };
  }
});

// src/bot.js
var require_bot = __commonJS({
  "src/bot.js"(exports, module) {
    "use strict";
    var { archive, authorized: authorized2 } = require_archive();
    var { trainerChoices, identify } = require_trainers();
    var { classify, ensureTask } = require_assignments();
    var { parseDue, clarifyDue, startDue, enterDueTime } = require_dates();
    var { renderCard } = require_cards();
    var { confirmReply, prepareReply } = require_replies();
    var { stageCorrection, commitCorrection } = require_corrections();
    var { transaction } = require_db();
    var { markDirty } = require_exports();
    var byId = (db, id) => db.prepare("SELECT * FROM messages WHERE id=?").get(id);
    function saveDue(db, taskId, result) {
      db.prepare("UPDATE tasks SET due_at=?, due_draft=? WHERE id=?").run(
        result.dueAt,
        result.draft ? JSON.stringify(result.draft) : null,
        taskId
      );
    }
    function resolve(db, m) {
      if (m.type === "reply") prepareReply(db, m);
      if (m.type === "note") db.prepare("UPDATE messages SET review=? WHERE id=?").run(m.trainer_id ? "recorded" : "pending", m.id);
      if (m.type === "request" && m.trainer_id) {
        ensureTask(db, m);
        const task = db.prepare("SELECT * FROM tasks WHERE id=?").get(m.id);
        if (!task.due_at && !task.due_draft) saveDue(db, m.id, parseDue(m.original_text, m.original_at || m.received_at));
      }
    }
    function change(db, m, field, value) {
      if (m.draft || m.task_id != null || m.type === "reply" && m.candidate_id != null) {
        stageCorrection(db, m.id, { [field]: value });
      } else {
        const column = field === "type" ? "type" : "trainer_id";
        db.prepare(`UPDATE messages SET ${column}=? WHERE id=?`).run(value, m.id);
        resolve(db, byId(db, m.id));
      }
    }
    function act(db, m, action, value, now) {
      const view = m.card_view ? JSON.parse(m.card_view) : {};
      if (action === "text") return { ...view, textPage: Number(value) || 0 };
      if (action === "trainersPage" || action === "tasksPage") return { ...view, page: Number(value) || 0 };
      if (["trainers", "tasks", "types"].includes(action)) return { menu: action, page: Number(value) || 0 };
      switch (action) {
        case "person":
          if (db.prepare("SELECT 1 FROM trainers WHERE id=? AND active=1").get(value)) change(db, m, "trainer_id", value);
          break;
        case "type":
          if (["request", "reply", "note"].includes(value)) change(db, m, "type", value);
          break;
        case "target":
          stageCorrection(db, m.id, { task_id: Number(value) });
          break;
        case "apply":
          if (m.draft) resolve(db, commitCorrection(db, m.id));
          break;
        case "cancel":
          db.prepare("UPDATE messages SET draft=NULL WHERE id=?").run(m.id);
          break;
        case "confirm":
          if (!m.draft && m.review !== "confirmed" && m.candidate_id === Number(value)) confirmReply(db, m.id, Number(value));
          break;
        case "startDue":
          if (m.type === "request" && m.task_id === m.id && !m.draft) {
            const task = db.prepare("SELECT due_at,due_draft FROM tasks WHERE id=?").get(m.id);
            if (task && !task.due_at && !task.due_draft) saveDue(db, m.id, startDue(now.toISOString()));
          }
          break;
        case "due": {
          const task = db.prepare("SELECT due_draft FROM tasks WHERE id=?").get(m.id);
          if (m.type === "request" && !m.draft && task?.due_draft) saveDue(db, m.id, clarifyDue(JSON.parse(task.due_draft), value));
          break;
        }
        default:
          return {};
      }
      markDirty(db);
      return {};
    }
    function queueCard(db, id, view = {}) {
      db.prepare("UPDATE messages SET revision=revision+1, pending_view=? WHERE id=?").run(JSON.stringify(view), id);
      return id;
    }
    function route(db, update, config, now) {
      const query = update.callback_query;
      if (query) {
        const m2 = db.prepare("SELECT * FROM messages WHERE card_id=?").get(query.message.message_id);
        const [id, rev2, action, value] = String(query.data).split(":");
        if (!m2 || String(m2.id) !== id || String(m2.revision) !== rev2) return;
        return queueCard(db, m2.id, act(db, m2, action, value, now));
      }
      const message = update.message;
      if (!message.forward_origin && typeof message.text === "string" && message.reply_to_message) {
        const m2 = db.prepare("SELECT * FROM messages WHERE card_id=?").get(message.reply_to_message.message_id);
        if (!m2) return;
        const hashtag = /^#\S/u.test(message.text);
        let due;
        if (!hashtag && m2.type === "request" && !m2.draft) {
          const task = db.prepare("SELECT due_draft FROM tasks WHERE id=?").get(m2.id);
          if (task?.due_draft) due = enterDueTime(JSON.parse(task.due_draft), message.text);
        }
        if (!due && !hashtag) return;
        const prefix = hashtag ? "hashtag:" : "card_reply:";
        const applied = db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES(?,'1')").run(prefix + message.chat.id + ":" + message.message_id);
        if (!applied.changes) return;
        if (due) {
          saveDue(db, m2.id, due);
          markDirty(db);
          return queueCard(db, m2.id);
        }
        const matches = trainerChoices(db, message.text);
        if (matches.length !== 1) return queueCard(db, m2.id, { menu: "trainers", alias: message.text });
        change(db, m2, "trainer_id", matches[0].id);
        markDirty(db);
        return queueCard(db, m2.id);
      }
      const m = archive(db, message);
      if (!m) return;
      if (m.revision > 0) return m.pending_view != null ? m.id : void 0;
      db.prepare("UPDATE messages SET type=?, trainer_id=? WHERE id=?").run(classify(m.original_text), identify(db, m, config), m.id);
      resolve(db, byId(db, m.id));
      markDirty(db);
      return queueCard(db, m.id);
    }
    async function deliverCard2(db, api, id) {
      const m = byId(db, id);
      if (m.pending_view == null) return;
      const card = renderCard(db, m, JSON.parse(m.pending_view));
      const cardId = await api.card(m.card_id, card);
      db.prepare("UPDATE messages SET card_id=?, card_view=pending_view, pending_view=NULL WHERE id=? AND revision=?").run(cardId, id, m.revision);
    }
    async function handleUpdate2(db, update, config, api, now = /* @__PURE__ */ new Date()) {
      if (!authorized2(update, config)) return false;
      const id = transaction(db, () => route(db, update, config, now));
      if (update.callback_query) await api.answer(update.callback_query.id);
      if (id != null) await deliverCard2(db, api, id);
      return true;
    }
    module.exports = { handleUpdate: handleUpdate2, deliverCard: deliverCard2 };
  }
});

// src/summary.js
var require_summary = __commonJS({
  "src/summary.js"(exports, module) {
    "use strict";
    var { statuses } = require_labels();
    var localClock = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Jerusalem",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23"
    });
    function summaryPages(db) {
      const rows = db.prepare(`
    SELECT tasks.trainer_id, trainers.name, tasks.title, tasks.status
    FROM tasks JOIN trainers ON trainers.id = tasks.trainer_id
    WHERE tasks.status IN ('waiting', 'following')
    ORDER BY trainers.name, tasks.trainer_id, tasks.id
  `).all();
      let body = "\u0645\u0644\u062E\u0635 \u0627\u0644\u062A\u0643\u0644\u064A\u0641\u0627\u062A \u0627\u0644\u0645\u0641\u062A\u0648\u062D\u0629";
      let trainerId;
      for (const row of rows) {
        if (trainerId !== row.trainer_id) {
          body += "\n\n" + row.name;
          trainerId = row.trainer_id;
        }
        body += `
\u2022 ${row.title} \u2014 ${statuses[row.status]}`;
      }
      if (rows.length === 0) body += "\n\u0644\u0627 \u062A\u0648\u062C\u062F \u062A\u0643\u0644\u064A\u0641\u0627\u062A \u0645\u0641\u062A\u0648\u062D\u0629.";
      const pages = [];
      const limit = 4096;
      while (body.length > limit) {
        let cut = body.lastIndexOf("\n", limit);
        if (cut <= 0) {
          cut = limit;
          if (/[\uD800-\uDBFF]/u.test(body.charAt(cut - 1))) cut--;
        }
        pages.push(body.slice(0, cut));
        body = body.slice(cut).replace(/^\n/, "");
      }
      if (body) pages.push(body);
      return pages;
    }
    async function sendSummary2(db, now, send) {
      const local = Object.fromEntries(localClock.formatToParts(now).map(({ type, value }) => [type, value]));
      const date = [local.year, local.month, local.day].join("-");
      const previous = db.prepare("SELECT value FROM settings WHERE key = 'daily_summary'").get();
      let progress = previous ? JSON.parse(previous.value) : null;
      const save = db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('daily_summary', ?)");
      if (progress?.date !== date) {
        if (local.hour !== "17" || local.minute !== "00") return;
        progress = { date, pages: summaryPages(db), next: 0 };
        save.run(JSON.stringify(progress));
      }
      if (!progress.pages) return;
      while (progress.next < progress.pages.length) {
        await send(progress.pages[progress.next]);
        progress.next++;
        const complete = progress.next === progress.pages.length;
        save.run(JSON.stringify(complete ? { date } : progress));
      }
    }
    module.exports = { sendSummary: sendSummary2 };
  }
});

// src/reminders.js
var require_reminders = __commonJS({
  "src/reminders.js"(exports, module) {
    "use strict";
    async function sendReminders2(db, now, send) {
      const due = db.prepare(`
    SELECT t.id, t.title, t.due_at, r.name AS trainer
    FROM tasks t JOIN trainers r ON r.id = t.trainer_id
    WHERE t.status IN ('waiting', 'following')
      AND t.due_at <= ? AND t.last_reminder_for IS NOT t.due_at
    ORDER BY t.due_at, t.id
  `).all(now.toISOString());
      const markSent = db.prepare("UPDATE tasks SET last_reminder_for = ? WHERE id = ? AND due_at = ?");
      const failures = [];
      for (const task of due) {
        try {
          const text = `\u062D\u0627\u0646 \u0645\u0648\u0639\u062F \u062A\u0643\u0644\u064A\u0641 ${task.trainer} (#${task.id})
${task.title}`;
          await send(text.length > 4096 ? text.slice(0, 4095).replace(/[\uD800-\uDBFF]$/u, "") + "\u2026" : text);
        } catch (error) {
          failures.push(error);
          continue;
        }
        markSent.run(task.due_at, task.id, task.due_at);
      }
      if (failures.length) throw new AggregateError(failures, "\u062A\u0639\u0630\u0651\u0631 \u0625\u0631\u0633\u0627\u0644 \u0628\u0639\u0636 \u0627\u0644\u062A\u0630\u0643\u064A\u0631\u0627\u062A");
    }
    module.exports = { sendReminders: sendReminders2 };
  }
});

// cloudflare/worker.js
import { DurableObject } from "cloudflare:workers";

// config/trainers.example.json
var trainers_example_default = [
  { id: "ahmad", name: "\u0623\u062D\u0645\u062F", alias: "\u0623\u062D\u0645\u062F", telegram_id: null },
  { id: "mohammad", name: "\u0645\u062D\u0645\u062F", alias: "\u0645\u062D\u0645\u062F", telegram_id: null }
];

// cloudflare/worker.js
var import_db = __toESM(require_db());
var import_bot = __toESM(require_bot());
var import_archive = __toESM(require_archive());
var import_summary = __toESM(require_summary());
var import_reminders = __toESM(require_reminders());
var import_exports = __toESM(require_exports());
var deletedCard = /* @__PURE__ */ Symbol("deleted Telegram card");
function createDoDb(storage) {
  const sql = storage.sql;
  return {
    exec(query) {
      const cleaned = query.replace(/PRAGMA\s+journal_mode\s*=\s*WAL\s*;?/gi, "").replace(/PRAGMA\s+busy_timeout\s*=\s*\d+\s*;?/gi, "");
      if (cleaned.trim()) sql.exec(cleaned);
    },
    prepare(query) {
      return {
        get(...params) {
          return sql.exec(query, ...params).toArray()[0];
        },
        all(...params) {
          return sql.exec(query, ...params).toArray();
        },
        run(...params) {
          const cursor = sql.exec(query, ...params);
          return { changes: cursor.rowsWritten ?? 0 };
        }
      };
    },
    transaction(work) {
      return storage.transactionSync(work);
    }
  };
}
function telegramApi(token, chatId) {
  const baseUrl = `https://api.telegram.org/bot${token}`;
  async function post(method, body, ignorable) {
    let res;
    try {
      res = await fetch(`${baseUrl}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15e3)
      });
    } catch {
      throw new Error(`Telegram ${method}: connection failed`);
    }
    const data = await res.json().catch(() => null);
    if (data?.ok) return data.result;
    const description = String(data?.description || "");
    if (res.status === 400 && method === "editMessageText" && /message to edit not found/i.test(description)) {
      return deletedCard;
    }
    if (res.status === 400 && ignorable?.test(description)) return;
    throw new Error(`Telegram ${method}: HTTP ${res.status} ${description}`);
  }
  return {
    async card(id, card) {
      if (id != null) {
        const edited = await post("editMessageText", { chat_id: chatId, message_id: id, ...card }, /message is not modified/i);
        if (edited !== deletedCard) return id;
      }
      const sent = await post("sendMessage", { chat_id: chatId, ...card });
      return sent.message_id;
    },
    async answer(queryId) {
      await post("answerCallbackQuery", { callback_query_id: queryId }, /query is too old|query ID is invalid/i);
    },
    async send(text) {
      await post("sendMessage", { chat_id: chatId, text });
    },
    async sendDocument(filename, buffer) {
      const form = new FormData();
      form.append("chat_id", chatId);
      form.append("document", new Blob([buffer], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      }), filename);
      const res = await fetch(`${baseUrl}/sendDocument`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(3e4)
      });
      const data = await res.json().catch(() => null);
      if (!data?.ok) {
        throw new Error(`Telegram sendDocument: HTTP ${res.status}`);
      }
    }
  };
}
async function getMicrosoftAccessToken(env) {
  const body = new URLSearchParams({
    client_id: env.MS_CLIENT_ID,
    client_secret: env.MS_CLIENT_SECRET,
    refresh_token: env.MS_REFRESH_TOKEN,
    grant_type: "refresh_token",
    scope: "Files.ReadWrite offline_access"
  });
  const res = await fetch("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(15e3)
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.access_token) {
    throw new Error(`Microsoft OAuth token refresh failed: HTTP ${res.status}`);
  }
  return data.access_token;
}
function createUploader(env, tgApi) {
  if (env.MS_CLIENT_ID && env.MS_CLIENT_SECRET && env.MS_REFRESH_TOKEN) {
    let cachedToken = null;
    return async (filename, buffer) => {
      if (!cachedToken) cachedToken = await getMicrosoftAccessToken(env);
      const path = ["\u0645\u062A\u0627\u0628\u0639\u0629 \u0627\u0644\u0645\u062F\u0631\u0628\u064A\u0646", filename].map(encodeURIComponent).join("/");
      const res = await fetch(`https://graph.microsoft.com/v1.0/me/drive/root:/${path}:/content`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${cachedToken}`,
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        },
        body: buffer,
        signal: AbortSignal.timeout(3e4)
      });
      if (!res.ok) {
        throw new Error(`OneDrive upload failed: HTTP ${res.status}`);
      }
    };
  }
  if (env.EXPORT_TO_TELEGRAM === "1") {
    return (filename, buffer) => tgApi.sendDocument(filename, buffer);
  }
  return async () => {
  };
}
function parseTrainers(env) {
  if (env.TRAINERS_JSON) {
    return JSON.parse(env.TRAINERS_JSON);
  }
  return trainers_example_default;
}
function getConfig(env) {
  const coordinatorId = String(env.COORDINATOR_TELEGRAM_ID || "").trim();
  const chatId = String(env.COORDINATOR_CHAT_ID || coordinatorId).trim();
  const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!token) throw new Error("Missing TELEGRAM_BOT_TOKEN secret");
  if (!/^\d+$/.test(coordinatorId) || !/^\d+$/.test(chatId) || chatId !== coordinatorId) {
    throw new Error("Set COORDINATOR_TELEGRAM_ID (and COORDINATOR_CHAT_ID) to the same positive private Telegram ID");
  }
  return { coordinatorId, chatId, token };
}
var TrainerTrackerDO = class extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.db = createDoDb(ctx.storage);
    this.initialized = false;
  }
  ensureReady(trainers) {
    if (!this.initialized) {
      (0, import_db.initSchema)(this.db);
      this.initialized = true;
    }
    (0, import_db.loadTrainers)(this.db, trainers);
  }
  async process({ update, scheduledTime }) {
    const config = getConfig(this.env);
    if (update !== void 0 && !(0, import_archive.authorized)(update, config)) {
      return { ok: true, ignored: true };
    }
    this.ensureReady(parseTrainers(this.env));
    const tgApi = telegramApi(config.token, config.chatId);
    const api = {
      ...tgApi,
      upload: createUploader(this.env, tgApi)
    };
    const now = scheduledTime ? new Date(scheduledTime) : /* @__PURE__ */ new Date();
    const errors = [];
    const attempt = async (action) => {
      try {
        await action();
      } catch (error) {
        errors.push(error);
      }
    };
    if (update !== void 0) {
      await attempt(() => (0, import_bot.handleUpdate)(this.db, update, config, api, now));
    } else {
      await attempt(() => (0, import_summary.sendSummary)(this.db, now, api.send));
      await attempt(() => (0, import_reminders.sendReminders)(this.db, now, api.send));
    }
    if (update === void 0 || !errors.length) {
      for (const message of this.db.prepare("SELECT id FROM messages WHERE pending_view IS NOT NULL ORDER BY id").all()) {
        await attempt(() => (0, import_bot.deliverCard)(this.db, api, message.id));
      }
    }
    await attempt(() => (0, import_exports.exportPending)(this.db, api.upload));
    if (errors.length) throw errors[0];
    return { ok: true };
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/update") {
      const update = await request.json();
      const result = await this.process({ update });
      return Response.json(result);
    }
    if (url.pathname === "/tick") {
      const body = await request.json().catch(() => ({}));
      const result = await this.process({ scheduledTime: body.scheduledTime });
      return Response.json(result);
    }
    return new Response("Not found", { status: 404 });
  }
};
var worker_default = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return Response.json({
        ok: true,
        service: "trainer-tracking",
        configured: Boolean(env.TELEGRAM_BOT_TOKEN && env.COORDINATOR_TELEGRAM_ID)
      });
    }
    if (request.method === "POST" && url.pathname === "/webhook") {
      if (env.TELEGRAM_WEBHOOK_SECRET) {
        const header = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
        if (header !== env.TELEGRAM_WEBHOOK_SECRET) {
          return new Response("Unauthorized", { status: 401 });
        }
      }
      const update = await request.json();
      const stub = env.TRACKER.get(env.TRACKER.idFromName("default"));
      const res = await stub.fetch("https://tracker/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(update)
      });
      return new Response(res.body, { status: res.status, headers: res.headers });
    }
    if (request.method === "POST" && url.pathname === "/tick") {
      if (env.TELEGRAM_WEBHOOK_SECRET) {
        const auth = request.headers.get("Authorization");
        if (auth !== `Bearer ${env.TELEGRAM_WEBHOOK_SECRET}`) {
          return new Response("Unauthorized", { status: 401 });
        }
      }
      const stub = env.TRACKER.get(env.TRACKER.idFromName("default"));
      const res = await stub.fetch("https://tracker/tick", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scheduledTime: Date.now() })
      });
      return new Response(res.body, { status: res.status, headers: res.headers });
    }
    if (request.method === "POST" && url.pathname === "/setup-webhook") {
      if (env.TELEGRAM_WEBHOOK_SECRET) {
        const auth = request.headers.get("Authorization");
        if (auth !== `Bearer ${env.TELEGRAM_WEBHOOK_SECRET}`) {
          return new Response("Unauthorized", { status: 401 });
        }
      }
      if (!env.TELEGRAM_BOT_TOKEN) {
        return Response.json({ ok: false, error: "Missing TELEGRAM_BOT_TOKEN" }, { status: 400 });
      }
      const webhookUrl = `${url.origin}/webhook`;
      const payload = {
        url: webhookUrl,
        allowed_updates: ["message", "callback_query"],
        ...env.TELEGRAM_WEBHOOK_SECRET ? { secret_token: env.TELEGRAM_WEBHOOK_SECRET } : {}
      };
      const tgRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const data = await tgRes.json();
      return Response.json(data, { status: tgRes.ok ? 200 : 502 });
    }
    return new Response("Not found", { status: 404 });
  },
  async scheduled(controller, env, ctx) {
    const stub = env.TRACKER.get(env.TRACKER.idFromName("default"));
    ctx.waitUntil(
      stub.fetch("https://tracker/tick", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scheduledTime: controller.scheduledTime })
      })
    );
  }
};
export {
  TrainerTrackerDO,
  worker_default as default
};
