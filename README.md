# SITCON 青志獎線上簽名系統

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)
![Google Apps Script](https://img.shields.io/badge/Google-Apps%20Script-4285F4?logo=google&logoColor=white)

讓上百位工作人員線上簽署教育部青年發展署「青志獎」的《個人資料同意書暨切結書》。填完 Google 表單後自動收到專屬簽名連結，簽完的簽名會依序合併進官方 PDF 的成員表格，不用再傳紙本。

## 功能

- **專屬簽名連結**：填完 Google 表單後自動寄出，每人一個連結，可隨時回來重簽
- **兩種簽名方式**：直接在手機、平板或電腦上手寫，或上傳簽名照片（瀏覽器內自動去背、裁切）
- **自動合併 PDF**：依簽名先後填進官方同意書的 140 格，超過時照原表格樣式自動補頁
- **狀態回寫試算表**：簽名狀態、時間、格子編號自動寫回表單回應試算表
- **提醒未簽名**：每三天自動寄提醒信給已填表、還沒簽名的人，也可以從試算表選單手動寄
- **管理頁**：查看簽名進度、一鍵下載合併後的 PDF
- **隱私保護**：簽名頁只顯示遮蔽後的姓名（王O明），也不會顯示已送出的簽名

## 運作方式

```mermaid
sequenceDiagram
    participant F as Google 表單
    participant G as Apps Script
    participant W as Cloudflare Worker
    participant U as 簽署者
    participant A as 管理者

    F->>G: 表單送出
    G->>W: POST /api/invites
    W-->>G: 專屬連結
    G->>U: 用 Gmail 寄出連結
    U->>W: 開啟連結、手寫或上傳簽名
    W->>W: 簽名存 R2、狀態存 D1
    loop 每 5 分鐘
        G->>W: GET /api/status
        G->>G: 寫回試算表
        G->>W: POST /api/status/ack
    end
    A->>W: 管理頁下載 PDF（在瀏覽器合併）
```

簽名狀態由 Apps Script 定時向 Worker 拉取，而不是 Worker 推送過去。這是因為放在共用雲端硬碟的 Apps Script 無法部署成網頁應用程式。

## 技術架構

| 元件 | 用途 |
| --- | --- |
| [Cloudflare Workers](https://workers.cloudflare.com/) + [Hono](https://hono.dev/) | API、簽名頁、管理頁 |
| [Cloudflare D1](https://developers.cloudflare.com/d1/) | 簽署者資料、簽名順序 |
| [Cloudflare R2](https://developers.cloudflare.com/r2/) | 簽名圖檔 |
| [pdf-lib](https://pdf-lib.js.org/) | 在管理者瀏覽器把簽名疊到 PDF 上 |
| Google Forms + Apps Script | 收集資料、寄送連結、回寫試算表 |

整套系統在 Cloudflare 免費方案的額度內就能運作。

## 部署

### 需求

- Node.js 20 以上
- Cloudflare 帳號（需開通 R2），以及託管在 Cloudflare 的網域
- Google 帳號（建議用 Google Workspace，每日寄信額度較高）

### 1. 部署 Cloudflare Worker

```sh
cd worker
npm install
cp wrangler.example.jsonc wrangler.jsonc     # 填入自己的網域（routes）

npx wrangler login
npx wrangler d1 create yda-signature         # 把輸出的 database_id 填進 wrangler.jsonc
npx wrangler r2 bucket create yda-signatures
npm run db:migrate:remote

openssl rand -base64 32                      # 產生 SHARED_SECRET，等一下 Apps Script 也要用
npx wrangler secret put SHARED_SECRET
npx wrangler secret put ADMIN_PASSWORD
npm run deploy
```

### 2. 設定 Google 表單與 Apps Script

1. 建立 Google 表單，至少要有「姓名」題目，並開啟「收集電子郵件地址」
2. 打開表單的回應試算表 →「擴充功能」→「Apps Script」
3. 貼上 [`apps-script/Code.gs`](apps-script/Code.gs)；在專案設定勾選「顯示 appsscript.json」，貼上 [`apps-script/appsscript.json`](apps-script/appsscript.json)
4. 在「專案設定」→「指令碼屬性」填入設定（見下方[設定](#設定)）
5. 執行一次 `setup` 函式並授權
6. 自己填一次表單，確認收到信、簽名後幾分鐘內試算表有更新

## 設定

### Worker

| 名稱 | 類型 | 說明 |
| --- | --- | --- |
| `SHARED_SECRET` | Secret | 與 Apps Script 共用的密鑰 |
| `ADMIN_PASSWORD` | Secret | 管理頁登入密碼 |
| `SIGNING_CLOSED` | 變數 | 設為 `"true"` 停止收簽名 |
| `FORCE_HTTPS` | 變數 | 將 `http://` 轉到 `https://`，本地開發設為 `false` |

### Apps Script 指令碼屬性

| 名稱 | 必填 | 說明 |
| --- | --- | --- |
| `WORKER_URL` | ✓ | Worker 的網址，例如 `https://sign.example.org` |
| `SHARED_SECRET` | ✓ | 與 Worker 相同 |
| `MAIL_FROM` | | 寄件地址。必須是執行 `setup` 的帳號在 Gmail「以這個地址寄送郵件」設定好的別名 |

表單欄位名稱不同時，修改 `Code.gs` 開頭的 `CONFIG`。

## 使用

| 要做的事 | 方法 |
| --- | --- |
| 查看進度、下載 PDF | 開啟 `https://<網域>/admin`，用 `ADMIN_PASSWORD` 登入 |
| 補寄沒寄出的信 | 每小時自動補寄，也可以手動執行 `sendPending` |
| 重寄給某個人 | 在試算表選取那一列，執行 `resendSelectedRow` |
| 立即同步簽名狀態 | 試算表選單「青志獎」→「立即同步簽名狀態」 |
| 提醒還沒簽名的人 | 試算表選單「青志獎」→「寄提醒信給已填表、未簽名的人」。同一個人 24 小時內不會重複收到 |
| 自動提醒 | `setup` 會建立每三天晚上 8 點的自動提醒，60 小時內收過提醒的人會跳過。收件結束後執行 `stopAutoRemind` 停止，`startAutoRemind` 恢復 |
| 截止收簽名 | 把 `SIGNING_CLOSED` 設成 `"true"` 後重新部署 |

Apps Script 會在試算表右側新增「簽名連結」「寄信狀態」「簽名狀態」「簽名時間」「同意書格子」「提醒紀錄」六個欄位。

## 本地開發

```sh
cd worker
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

模擬 Apps Script 建立一個簽名連結：

```sh
curl -X POST http://localhost:8787/api/invites \
  -H 'Authorization: Bearer dev-shared-secret' \
  -H 'Content-Type: application/json' \
  -d '{"name":"測試","email":"test@example.com"}'
```

## 專案結構

```
.
├── apps-script/
│   ├── Code.gs                 # 表單送出、寄信、同步簽名狀態
│   └── appsscript.json
└── worker/
    ├── src/index.ts            # API 路由與安全機制
    ├── migrations/             # D1 資料表
    ├── public/
    │   ├── sign.html / sign.js # 簽名頁（手寫、上傳、去背）
    │   ├── admin-ui.html       # 管理頁
    │   ├── export.js           # 合併 PDF，含同意書表格的格線座標
    │   └── consent.pdf         # 青志獎同意書
    └── wrangler.example.jsonc
```

## 授權

程式碼以 [MIT License](LICENSE) 授權。

`worker/public/consent.pdf` 是教育部青年發展署的官方表單，不在此授權範圍內。
