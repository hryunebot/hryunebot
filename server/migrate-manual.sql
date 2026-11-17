-- п.11: ручные решения владельца — причина и метки «как было» (видно только владельцу, наружу не отдаётся)
CREATE TABLE IF NOT EXISTS verdict_manual (user TEXT PRIMARY KEY, reason TEXT, prev_tags TEXT, t INTEGER NOT NULL);
