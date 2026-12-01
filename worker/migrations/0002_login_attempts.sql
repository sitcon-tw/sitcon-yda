-- 管理頁登入失敗次數，用來擋暴力猜密碼
CREATE TABLE login_attempts (
  ip TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  failures INTEGER NOT NULL
);
