# 青志獎同意書線上簽名

讓 SITCON 工作人員線上簽「青志獎 個人資料同意書暨切結書」，系統再把所有簽名依序疊到原始 PDF 的成員格子裡。

```
Google 表單 ─送出→ Apps Script ─POST /api/invites→ Cloudflare Worker（建立專屬 token）
                        │
                        └─ 從執行 setup 的帳號的 Gmail 寄出專屬連結 https://<網域>/s/<token>

使用者開連結 → 手寫或上傳簽名（瀏覽器內去背、裁切）→ POST /api/sign/<token>
                                         │
                                         └─ 簽名 PNG 存 R2、序號與時間存 D1

Apps Script 每 5 分鐘 ─GET /api/status→ 拿到新的簽名狀態 → 寫進試算表 ─POST /api/status/ack→ Worker 標記已同步

管理頁 /admin → 查看進度、下載合併後 PDF（在瀏覽器用 pdf-lib 疊到 consent.pdf 的格子上）
```

- 格子序號依「第一次送出簽名」的先後決定，之後用同一個連結重簽只會換掉簽名、序號不變
- 簽名頁只顯示遮蔽後的姓名（王O明），也不會顯示已送出的簽名，連結外洩時不會洩漏簽名；簽名只有管理頁（密碼登入）看得到
- 超過 140 人時，PDF 會在第 4 頁後面照原表格樣式自動補頁
- 試算表的簽名狀態最多晚 5 分鐘更新。試算表在共用雲端硬碟裡時，Apps Script 不能部署成網頁應用程式，所以由 Apps Script 主動來拉，而不是 Worker 推過去

## 安全設計

- 所有請求先經過 Worker：`http://` 一律轉到 `https://`，並加上 CSP、HSTS、`X-Frame-Options: DENY`、`nosniff`、`no-referrer` 等標頭
- 簽名連結的 token 是 128-bit 亂數；簽名頁只顯示遮蔽後的姓名，也不提供讀回已送出的簽名
- 上傳只收 1MB 以內、寬高 4000px 以內的 PNG；管理頁合併前會先用瀏覽器解碼再重新輸出，避免壞掉的 PNG 讓 pdf-lib 卡死
- 管理頁：密碼登入（HttpOnly、SameSite=Strict cookie），同一個 IP 15 分鐘內失敗 10 次會鎖住；正式環境另外用 Cloudflare Access 保護 `/admin*`
- Apps Script 和 Worker 之間用 `SHARED_SECRET` 驗證，所有 SQL 都是參數化查詢

**信任範圍**：能看到表單回應試算表的人看得到每個人的簽名連結；能編輯 Apps Script 的人看得到 `SHARED_SECRET`。這兩者都只該開給籌備團隊。

## 目錄

| 路徑 | 內容 |
| --- | --- |
| `worker/src/index.ts` | API 路由（Hono） |
| `worker/public/export.js` | 在管理者瀏覽器合併 PDF，含從原始 PDF 量出的格線座標 |
| `worker/public/` | 簽名頁、管理頁、同意書 `consent.pdf`（官方表單，第 2 頁換成勾選「社會青年組」的版本） |
| `apps-script/` | 表單回應試算表綁定的 Apps Script |

## 部署

### 1. Cloudflare Worker

```sh
cd worker
npm install
cp wrangler.example.jsonc wrangler.jsonc    # 填入自己的網域（routes）
npx wrangler d1 create yda-signature        # 把輸出的 database_id 填進 wrangler.jsonc
npx wrangler r2 bucket create yda-signatures
npm run db:migrate:remote

openssl rand -base64 32                     # 產生 SHARED_SECRET
npx wrangler secret put SHARED_SECRET
npx wrangler secret put ADMIN_PASSWORD
npm run deploy
```

`wrangler.jsonc` 不進版控：先 `cp wrangler.example.jsonc wrangler.jsonc`，再填入自己的網域（`routes`）和 `database_id`。範本預設關閉 `*.workers.dev` 網址，只用自訂網域。

### 2. Google 表單與 Apps Script

1. 表單至少要有「姓名」題目，並開啟「收集電子郵件地址」（欄位名稱不同的話，改 `Code.gs` 的 `CONFIG`）
2. 在表單的回應試算表開「擴充功能 → Apps Script」，貼上 `apps-script/Code.gs`；在專案設定勾選「顯示 appsscript.json」，貼上 `apps-script/appsscript.json`
3. 專案設定 → 指令碼屬性，新增：
   - `WORKER_URL`：Worker 的網址，例如 `https://sign.example.org`
   - `SHARED_SECRET`：跟 Worker 一樣的值
4. 選 `setup` 函式執行一次並授權，會建立「表單送出」「每小時補寄」「每 5 分鐘同步簽名狀態」三個觸發條件，並在試算表右邊加上狀態欄位。不需要部署成網頁應用程式
5. 自己填一次表單，確認收到信；簽名後等幾分鐘（或手動執行 `syncStatus`），確認試算表的「簽名狀態」有更新

試算表會多出這幾欄：簽名連結、寄信狀態、簽名狀態、簽名時間、同意書格子。

### 寄信額度

用 `GmailApp` 從執行 `setup` 的帳號的 Gmail 寄出，要用其他寄件地址（例如團隊信箱），在指令碼屬性加上 `MAIL_FROM`。這個地址要先在那個帳號的 Gmail 設定 →「帳戶」→「以這個地址寄送郵件」加好並驗證，否則 `setup` 會直接報錯。寄信額度算在執行 `setup` 的帳號上。一般 Gmail 帳號每天上限約 100 封，Google Workspace 約 1500 封。超過額度的那幾列會標成「待寄送」，每小時的觸發條件會自動補寄。要重寄給某個人，在試算表選取那一列，然後在 Apps Script 執行 `resendSelectedRow`。

## 管理

- 進度與簽名：`https://<worker>/admin`，輸入 `ADMIN_PASSWORD` 登入，12 小時內不用重新登入
- 合併後 PDF：管理頁的「下載 PDF」，在瀏覽器裡產生（Workers 免費方案的 CPU 和子請求限制不夠在 Worker 上合併一百多張簽名）
- 截止收簽名：`wrangler.jsonc` 的 `SIGNING_CLOSED` 改成 `"true"` 後重新部署

## 本地開發

```sh
cd worker
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev

# 模擬 Apps Script 建立連結
curl -X POST localhost:8787/api/invites \
  -H 'Authorization: Bearer dev-shared-secret' -H 'Content-Type: application/json' \
  -d '{"name":"測試","email":"test@example.com"}'
```
