CREATE TABLE signers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- 第一次送出簽名時決定，對應同意書上的格子編號，重簽不變
  seq INTEGER UNIQUE,
  signed_at TEXT,
  sign_count INTEGER NOT NULL DEFAULT 0,
  -- 0 表示簽名狀態還沒成功回寫到 Google 試算表
  sheet_synced INTEGER NOT NULL DEFAULT 1
);
