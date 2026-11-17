-- сервер 1.3.99: п.16 (отставание архива, «оновлення не вдалося») и Telegram-бот. ДО выкладки кода:
--   npx wrangler d1 execute reddit-tagger --remote --file migrate-1.3.99.sql
ALTER TABLE verdicts ADD COLUMN upd_fail INTEGER;
CREATE TABLE IF NOT EXISTS archive_state (id INTEGER PRIMARY KEY, newest INTEGER, measured INTEGER);
CREATE TABLE IF NOT EXISTS tg_wait (  -- кто ждёт результата проверки в боте (chat_id — только до ответа)
  chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, user TEXT NOT NULL, lang TEXT, t INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);
CREATE INDEX IF NOT EXISTS tg_wait_user ON tg_wait(user);
CREATE TABLE IF NOT EXISTS tg_state (  -- чат по хешу: язык, ожидание текста «повідомити про помилку», лимит запросов
  chat TEXT PRIMARY KEY, lang TEXT, report_user TEXT, report_until INTEGER, hits INTEGER, hits_t INTEGER
);
CREATE TABLE IF NOT EXISTS tg_reports (  -- сообщения об ошибке для владельца (без chat id)
  id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT, text TEXT NOT NULL, t INTEGER NOT NULL, done INTEGER
);
