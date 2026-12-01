import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { signatureKey, type Env, type Signer } from "./types";

const MAX_SIGNATURE_BYTES = 1024 * 1024;
// 簽名頁輸出最長邊 1200px，留一點餘裕；擋掉解壓後會吃光管理者瀏覽器記憶體的超大 PNG
const MAX_SIGNATURE_SIDE = 4000;
const ADMIN_COOKIE = "admin_session";
const ADMIN_SESSION_SECONDS = 12 * 60 * 60;
// 同一個 IP 在 15 分鐘內登入失敗 10 次就暫時鎖住
const LOGIN_WINDOW_SECONDS = 15 * 60;
const LOGIN_MAX_FAILURES = 10;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; " +
    "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

const app = new Hono<{ Bindings: Env }>();

// 所有請求（含靜態檔案，見 wrangler.jsonc 的 run_worker_first）都經過這裡：強制 HTTPS 並加上安全標頭
app.use("*", async (c, next) => {
  const url = new URL(c.req.url);
  // 本地開發沒有 HTTPS，.dev.vars 會把 FORCE_HTTPS 設成 false
  if (url.protocol === "http:" && c.env.FORCE_HTTPS === "true") {
    url.protocol = "https:";
    return c.redirect(url.toString(), 301);
  }
  await next();
  const res = new Response(c.res.body, c.res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
  if (url.protocol === "https:") res.headers.set("Strict-Transport-Security", "max-age=31536000");
  c.res = res;
});

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function newToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(16)));
}

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.byteLength !== bb.byteLength) return false;
  return crypto.subtle.timingSafeEqual(ab, bb);
}

// 簽名頁只顯示遮蔽後的姓名：王小明 → 王O明、王明 → 王O、John Smith → JOOn SOOOh
export function maskName(name: string): string {
  // 中文名常被打成「林 小 美」，先去掉空格再遮，免得每個字各自成一段而沒遮到
  const normalized = /\p{Script=Han}/u.test(name) ? name.replace(/\s+/g, "") : name.trim();
  return normalized
    .split(/(\s+)/)
    .map((part) => {
      const chars = Array.from(part);
      if (/^\s*$/.test(part) || chars.length < 2) return part;
      if (chars.length === 2) return `${chars[0]}O`;
      return chars[0] + "O".repeat(chars.length - 2) + chars[chars.length - 1];
    })
    .join("");
}

// PNG 開頭 8 bytes 是簽章，接著第一個 chunk 必須是 IHDR，寬高在 16–23 bytes（big-endian）
function isReasonablePng(bytes: Uint8Array): boolean {
  if (bytes.length < 33 || !PNG_MAGIC.every((b, i) => bytes[i] === b)) return false;
  if (String.fromCharCode(...bytes.slice(12, 16)) !== "IHDR") return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 && width <= MAX_SIGNATURE_SIDE && height <= MAX_SIGNATURE_SIDE;
}

function serveAsset(c: { env: Env; req: { url: string } }, path: string) {
  return c.env.ASSETS.fetch(new Request(new URL(path, c.req.url)));
}

// ---- Apps Script → Worker ----

function fromAppsScript(c: Context<{ Bindings: Env }>): boolean {
  const auth = c.req.header("Authorization") ?? "";
  return !!c.env.SHARED_SECRET && timingSafeEqual(auth, `Bearer ${c.env.SHARED_SECRET}`);
}

// 表單送出後建立（或取回）專屬連結
app.post("/api/invites", async (c) => {
  if (!fromAppsScript(c)) return c.json({ error: "unauthorized" }, 401);
  const body = await c.req.json<{ name?: string; email?: string }>().catch(() => ({}) as { name?: string; email?: string });
  const name = body.name?.trim();
  const email = body.email?.trim().toLowerCase();
  if (!name || !email || !email.includes("@")) return c.json({ error: "name and email are required" }, 400);

  // 同一個 Email 重複填表時沿用原本的 token，只更新姓名
  const row = await c.env.DB.prepare(
    `INSERT INTO signers (token, email, name, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET name = excluded.name
     RETURNING token`,
  )
    .bind(newToken(), email, name, new Date().toISOString())
    .first<{ token: string }>();

  return c.json({ token: row!.token, url: new URL(`/s/${row!.token}`, c.req.url).toString() });
});

// 共用雲端硬碟裡的 Apps Script 不能部署成網頁應用程式，所以改由 Apps Script 定時來拉還沒寫進試算表的簽名狀態
app.get("/api/status", async (c) => {
  if (!fromAppsScript(c)) return c.json({ error: "unauthorized" }, 401);
  const { results } = await c.env.DB.prepare(
    "SELECT token, seq, signed_at AS signedAt, sign_count AS signCount FROM signers WHERE sheet_synced = 0",
  ).all();
  return c.json({ signers: results });
});

// Apps Script 寫進試算表後回報；sign_count 不同表示期間又重簽了，留給下一輪
app.post("/api/status/ack", async (c) => {
  if (!fromAppsScript(c)) return c.json({ error: "unauthorized" }, 401);
  const body = await c.req.json<{ items?: { token: string; signCount: number }[] }>().catch(() => ({}) as { items?: undefined });
  const items = (body.items ?? []).filter((i) => typeof i?.token === "string" && Number.isInteger(i.signCount));
  if (items.length) {
    const stmt = c.env.DB.prepare("UPDATE signers SET sheet_synced = 1 WHERE token = ? AND sign_count = ?");
    await c.env.DB.batch(items.map((i) => stmt.bind(i.token, i.signCount)));
  }
  return c.json({ ok: true, acked: items.length });
});

// ---- 簽署者 ----

app.get("/s/:token", (c) => serveAsset(c, "/sign"));

async function findByToken(env: Env, token: string) {
  return env.DB.prepare("SELECT * FROM signers WHERE token = ?").bind(token).first<Signer>();
}

app.get("/api/sign/:token", async (c) => {
  const signer = await findByToken(c.env, c.req.param("token"));
  if (!signer) return c.json({ error: "not_found" }, 404);
  return c.json({
    name: maskName(signer.name),
    signed: signer.signed_at !== null,
    signedAt: signer.signed_at,
    seq: signer.seq,
    closed: c.env.SIGNING_CLOSED === "true",
  });
});

// 已送出的簽名不提供給簽名頁讀回，連結外洩時才不會連簽名一起外洩；只有管理頁讀得到
app.post("/api/sign/:token", async (c) => {
  if (c.env.SIGNING_CLOSED === "true") return c.json({ error: "closed" }, 403);
  const signer = await findByToken(c.env, c.req.param("token"));
  if (!signer) return c.json({ error: "not_found" }, 404);

  // 先看 Content-Length，不讓超大請求進到 formData 解析
  if (Number(c.req.header("Content-Length") ?? 0) > MAX_SIGNATURE_BYTES + 64 * 1024) {
    return c.json({ error: "too_large" }, 413);
  }
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("signature");
  if (form?.get("consent") !== "yes") return c.json({ error: "consent_required" }, 400);
  if (!(file instanceof File)) return c.json({ error: "signature_required" }, 400);
  if (file.size > MAX_SIGNATURE_BYTES) return c.json({ error: "too_large" }, 413);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!isReasonablePng(bytes)) return c.json({ error: "not_png" }, 400);

  await c.env.SIGNATURES.put(signatureKey(signer.id), bytes, { httpMetadata: { contentType: "image/png" } });

  // 序號只在第一次簽名時配發；D1 依序執行單一語句，MAX+1 不會撞號
  const updated = await c.env.DB.prepare(
    `UPDATE signers
     SET seq = COALESCE(seq, (SELECT COALESCE(MAX(seq), 0) + 1 FROM signers)),
         signed_at = ?, sign_count = sign_count + 1, sheet_synced = 0
     WHERE id = ?
     RETURNING *`,
  )
    .bind(new Date().toISOString(), signer.id)
    .first<Signer>();

  return c.json({ ok: true, seq: updated!.seq, signedAt: updated!.signed_at });
});

// ---- 管理 ----

// 登入後發一個「到期時間.HMAC」的 cookie，金鑰用 ADMIN_PASSWORD，改密碼就會讓舊的登入失效
async function hmac(key: string, data: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(data))));
}

async function isAdmin(c: Context<{ Bindings: Env }>): Promise<boolean> {
  const value = getCookie(c, ADMIN_COOKIE);
  if (!value || !c.env.ADMIN_PASSWORD) return false;
  const [exp, sig] = value.split(".");
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  return timingSafeEqual(sig, await hmac(c.env.ADMIN_PASSWORD, `admin:${exp}`));
}

app.get("/admin", async (c) => serveAsset(c, (await isAdmin(c)) ? "/admin-ui" : "/admin-login"));

app.post("/admin/login", async (c) => {
  const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
  const now = Math.floor(Date.now() / 1000);
  const attempt = await c.env.DB.prepare("SELECT window_start, failures FROM login_attempts WHERE ip = ?")
    .bind(ip)
    .first<{ window_start: number; failures: number }>();
  if (attempt && now - attempt.window_start < LOGIN_WINDOW_SECONDS && attempt.failures >= LOGIN_MAX_FAILURES) {
    return c.redirect("/admin?error=locked", 303);
  }

  const form = await c.req.formData().catch(() => null);
  const password = String(form?.get("password") ?? "");
  if (!c.env.ADMIN_PASSWORD || !timingSafeEqual(password, c.env.ADMIN_PASSWORD)) {
    // 超過時間窗就從 1 重新計算
    await c.env.DB.prepare(
      `INSERT INTO login_attempts (ip, window_start, failures) VALUES (?1, ?2, 1)
       ON CONFLICT(ip) DO UPDATE SET
         failures = CASE WHEN ?2 - window_start >= ?3 THEN 1 ELSE failures + 1 END,
         window_start = CASE WHEN ?2 - window_start >= ?3 THEN ?2 ELSE window_start END`,
    )
      .bind(ip, now, LOGIN_WINDOW_SECONDS)
      .run();
    return c.redirect("/admin?error=1", 303);
  }
  await c.env.DB.prepare("DELETE FROM login_attempts WHERE ip = ?").bind(ip).run();
  const exp = Math.floor(Date.now() / 1000) + ADMIN_SESSION_SECONDS;
  setCookie(c, ADMIN_COOKIE, `${exp}.${await hmac(c.env.ADMIN_PASSWORD, `admin:${exp}`)}`, {
    path: "/admin",
    httpOnly: true,
    secure: new URL(c.req.url).protocol === "https:",
    sameSite: "Strict",
    maxAge: ADMIN_SESSION_SECONDS,
  });
  return c.redirect("/admin", 303);
});

app.post("/admin/logout", (c) => {
  deleteCookie(c, ADMIN_COOKIE, { path: "/admin" });
  return c.redirect("/admin", 303);
});

app.use("/admin/*", async (c, next) => {
  if (!(await isAdmin(c))) return c.json({ error: "unauthorized" }, 401);
  await next();
});

app.get("/admin/api/signers", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, email, name, created_at, seq, signed_at, sign_count, sheet_synced FROM signers ORDER BY seq IS NULL, seq, id",
  ).all();
  return c.json({ signers: results, closed: c.env.SIGNING_CLOSED === "true" });
});

app.get("/admin/api/signers/:id/signature", async (c) => {
  const obj = await c.env.SIGNATURES.get(signatureKey(Number(c.req.param("id"))));
  if (!obj) return c.json({ error: "not_found" }, 404);
  return new Response(obj.body, { headers: { "Content-Type": "image/png", "Cache-Control": "private, no-store" } });
});

// 管理頁的 HTML 只能經由 /admin 取得（那裡會檢查登入），不讓人直接開靜態檔
const ADMIN_PAGES = new Set(["/admin-ui", "/admin-ui.html", "/admin-login", "/admin-login.html"]);

// 其餘路徑交給靜態檔案
app.all("*", (c) => (ADMIN_PAGES.has(new URL(c.req.url).pathname) ? c.notFound() : c.env.ASSETS.fetch(c.req.raw)));

export default app;
