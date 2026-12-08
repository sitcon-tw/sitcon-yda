/**
 * 青志獎同意書簽名：Google 表單回應試算表的 Apps Script（容器綁定）
 *
 * 1. 表單送出 → 跟 Worker 取得專屬簽名連結 → 用執行 setup 的帳號的 Gmail 寄給填表人（可指定寄件別名）
 * 2. 每 5 分鐘向 Worker 拉取新的簽名狀態，寫回這份試算表
 *    （試算表在共用雲端硬碟裡時，Apps Script 不能部署成網頁應用程式，所以由這邊主動拉）
 * 3. 試算表上方的「青志獎」選單可以寄提醒信給已填表、還沒簽名的人；另外每三天晚上 8 點自動提醒一次
 *
 * 指令碼屬性（專案設定 → 指令碼屬性）：
 *   WORKER_URL     Worker 的網址，例：https://sign.example.org
 *   SHARED_SECRET  與 Worker 的 SHARED_SECRET 相同
 *   MAIL_FROM      （選填）寄件地址，必須是執行 setup 那個帳號在 Gmail「以這個地址寄送郵件」設定好的別名；
 *                  沒設定就用帳號本身的地址寄出
 */

const CONFIG = {
  // 表單題目（試算表欄位標題）
  NAME_HEADER: '姓名',
  // 表單「收集電子郵件地址」產生的欄位，或自訂的 Email 題目；依序找第一個存在的
  EMAIL_HEADERS: ['電子郵件地址', 'Email Address', 'Email', 'E-mail'],
  // 由這支程式維護的欄位，沒有的話會自動加在最右邊
  COLUMNS: {
    link: '簽名連結',
    mail: '寄信狀態',
    status: '簽名狀態',
    signedAt: '簽名時間',
    seq: '同意書格子',
    reminder: '提醒紀錄',
  },
  MAIL_SUBJECT: '【SITCON】青志獎個人資料同意書線上簽名',
  REMIND_SUBJECT: '【SITCON】提醒：青志獎同意書還沒完成簽名',
  MAIL_SENDER_NAME: 'SITCON 學生計算機年會',
  // 手動提醒：同一個人在這段時間內不會重複收到，避免不小心按兩次
  REMIND_MIN_HOURS: 24,
  // 自動提醒：每幾天、幾點執行；這段時間內收過提醒（包含手動）的人這次跳過
  AUTO_REMIND_EVERY_DAYS: 3,
  AUTO_REMIND_HOUR: 20,
  AUTO_REMIND_MIN_HOURS: 60,
};

const MAIL_SENT_PREFIX = '已寄送';

/** 第一次使用時手動執行一次：建立觸發條件與欄位。 */
function setup() {
  checkMailFrom_();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('onFormSubmit').forSpreadsheet(ss).onFormSubmit().create();
  // Gmail 有每日寄信上限，寄失敗的會在之後自動重寄
  ScriptApp.newTrigger('sendPending').timeBased().everyHours(1).create();
  ScriptApp.newTrigger('syncStatus').timeBased().everyMinutes(5).create();
  createAutoRemindTrigger_();
  getColumns_(getResponseSheet_());
}

/** 收件結束後執行，停止自動提醒（其他觸發條件不受影響）。要恢復就執行 startAutoRemind。 */
function stopAutoRemind() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'autoRemind')
    .forEach((t) => ScriptApp.deleteTrigger(t));
}

function startAutoRemind() {
  stopAutoRemind();
  createAutoRemindTrigger_();
}

function createAutoRemindTrigger_() {
  ScriptApp.newTrigger('autoRemind')
    .timeBased()
    .everyDays(CONFIG.AUTO_REMIND_EVERY_DAYS)
    .atHour(CONFIG.AUTO_REMIND_HOUR)
    .create();
}

/** 開啟試算表時加上選單（簡單觸發條件，不用另外設定）。 */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('青志獎')
    .addItem('寄提醒信給已填表、未簽名的人', 'remindUnsignedFromMenu')
    .addItem('立即同步簽名狀態', 'syncStatus')
    .addToUi();
}

function onFormSubmit(e) {
  const sheet = e.range.getSheet();
  withLock_(() => processRow_(sheet, e.range.getRow()));
}

/** 補寄所有還沒寄出的連結（也可以手動執行，例如表單在安裝前就有回應時）。 */
function sendPending() {
  withLock_(() => {
    const sheet = getResponseSheet_();
    const cols = getColumns_(sheet);
    const last = sheet.getLastRow();
    if (last < 2) return;
    const mail = sheet.getRange(2, cols.mail, last - 1, 1).getValues();
    for (let i = 0; i < mail.length; i++) {
      if (String(mail[i][0]).indexOf(MAIL_SENT_PREFIX) !== 0) {
        if (!processRow_(sheet, i + 2)) break; // 額度用完就等下一輪
      }
    }
  });
}

/** 強制重寄某一列（在試算表選取該列後執行）。 */
function resendSelectedRow() {
  const sheet = SpreadsheetApp.getActiveSheet();
  const row = sheet.getActiveRange().getRow();
  if (row < 2) return;
  const cols = getColumns_(sheet);
  sheet.getRange(row, cols.mail).setValue('');
  withLock_(() => processRow_(sheet, row));
}

/** 處理一列：取得連結並寄信。回傳 false 表示寄信額度用完。 */
function processRow_(sheet, row) {
  const cols = getColumns_(sheet);
  const width = sheet.getLastColumn();
  const values = sheet.getRange(row, 1, 1, width).getValues()[0];
  const name = String(values[cols.name - 1]).trim();
  const email = String(values[cols.email - 1]).trim();
  if (!name || !email) {
    sheet.getRange(row, cols.mail).setValue('缺少姓名或 Email');
    return true;
  }

  let link = String(values[cols.link - 1]).trim();
  if (!link) {
    try {
      link = createInvite_(name, email);
    } catch (err) {
      sheet.getRange(row, cols.mail).setValue('待寄送（' + err.message + '）');
      return true;
    }
    sheet.getRange(row, cols.link).setValue(link);
    if (!values[cols.status - 1]) sheet.getRange(row, cols.status).setValue('未簽名');
  }

  if (MailApp.getRemainingDailyQuota() < 1) {
    sheet.getRange(row, cols.mail).setValue('待寄送（今日 Gmail 額度已用完）');
    return false;
  }
  try {
    sendMail_(email, CONFIG.MAIL_SUBJECT, mailText_(name, link), mailHtml_(name, link));
    sheet.getRange(row, cols.mail).setValue(MAIL_SENT_PREFIX + ' ' + formatTime_(new Date()));
    return true;
  } catch (err) {
    sheet.getRange(row, cols.mail).setValue('待寄送（' + err.message + '）');
    return !/quota|limit|額度/i.test(err.message);
  }
}

function createInvite_(name, email) {
  return workerFetch_('post', '/api/invites', { name: name, email: email }).url;
}

function workerFetch_(method, path, body) {
  const props = PropertiesService.getScriptProperties();
  const options = {
    method: method,
    headers: { Authorization: 'Bearer ' + props.getProperty('SHARED_SECRET') },
    muteHttpExceptions: true,
  };
  if (body) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(body);
  }
  const res = UrlFetchApp.fetch(props.getProperty('WORKER_URL').replace(/\/+$/, '') + path, options);
  if (res.getResponseCode() !== 200) {
    throw new Error('Worker ' + path + ' 失敗：' + res.getResponseCode() + ' ' + res.getContentText());
  }
  return JSON.parse(res.getContentText());
}

/** 向 Worker 拉取還沒寫進試算表的簽名狀態並寫入（觸發條件每 5 分鐘執行，也可以手動執行）。 */
function syncStatus() {
  const pending = workerFetch_('get', '/api/status').signers;
  if (!pending.length) return;

  withLock_(() => {
    const sheet = getResponseSheet_();
    const cols = getColumns_(sheet);
    const last = sheet.getLastRow();
    if (last < 2) return;

    // 依連結結尾的 token 找列；同一個 Email 重複填表會拿到同一個連結，每一列都更新
    const rowsByToken = {};
    sheet.getRange(2, cols.link, last - 1, 1).getValues().forEach((r, i) => {
      const token = String(r[0]).split('/s/')[1];
      if (token) (rowsByToken[token] = rowsByToken[token] || []).push(i + 2);
    });

    const acked = [];
    pending.forEach((s) => {
      const rows = rowsByToken[s.token];
      if (!rows) return; // 列被刪掉了，就不回報，Worker 會一直留著待同步
      rows.forEach((row) => {
        sheet.getRange(row, cols.status).setValue(s.signCount > 1 ? '已簽名（重簽 ' + (s.signCount - 1) + ' 次）' : '已簽名');
        sheet.getRange(row, cols.signedAt).setValue(formatTime_(new Date(s.signedAt)));
        sheet.getRange(row, cols.seq).setValue(s.seq);
      });
      acked.push({ token: s.token, signCount: s.signCount });
    });
    SpreadsheetApp.flush();
    if (acked.length) workerFetch_('post', '/api/status/ack', { items: acked });
  });
}

// ---- 提醒未簽名 ----

/** 選單用：先列出人數，確認後才寄。 */
function remindUnsignedFromMenu() {
  const ui = SpreadsheetApp.getUi();
  try {
    syncStatus(); // 先更新狀態，避免提醒到剛簽完的人
  } catch (err) {
    ui.alert('同步簽名狀態失敗，請稍後再試：' + err.message);
    return;
  }
  const targets = withLock_(() => findReminderTargets_());
  if (!targets.length) {
    ui.alert('目前沒有需要提醒的人（已填表、未簽名，且 ' + CONFIG.REMIND_MIN_HOURS + ' 小時內沒提醒過）。');
    return;
  }
  const answer = ui.alert(
    '寄提醒信',
    '要寄提醒信給 ' + targets.length + ' 位已填表、還沒簽名的人嗎？\n\n' +
      targets.slice(0, 15).map((t) => t.name).join('、') + (targets.length > 15 ? ' 等' : ''),
    ui.ButtonSet.OK_CANCEL,
  );
  if (answer !== ui.Button.OK) return;
  const result = remindUnsigned();
  ui.alert(
    '已寄出 ' + result.sent + ' 封提醒信' +
      (result.failed ? '，' + result.failed + ' 封失敗（原因寫在「提醒紀錄」欄）' : '') +
      (result.quotaExceeded ? '。今日 Gmail 額度已用完，剩下的明天再寄' : '') + '。',
  );
}

/** 定時觸發條件執行：先同步狀態，再提醒最近沒收過提醒的人。 */
function autoRemind() {
  syncStatus();
  remindUnsigned(CONFIG.AUTO_REMIND_MIN_HOURS);
}

/** 寄提醒信給已填表、還沒簽名，而且 minHours 小時內沒收過提醒的人。 */
function remindUnsigned(minHours) {
  return withLock_(() => {
    const sheet = getResponseSheet_();
    const cols = getColumns_(sheet);
    const result = { sent: 0, failed: 0, quotaExceeded: false };

    findReminderTargets_(minHours).forEach((t) => {
      if (result.quotaExceeded) return;
      if (MailApp.getRemainingDailyQuota() < 1) {
        result.quotaExceeded = true;
        return;
      }
      let record;
      try {
        sendMail_(t.email, CONFIG.REMIND_SUBJECT, remindText_(t.name, t.link), remindHtml_(t.name, t.link));
        record = '已提醒 ' + (t.count + 1) + ' 次｜最後 ' + formatTime_(new Date());
        result.sent++;
      } catch (err) {
        record = (t.count ? '已提醒 ' + t.count + ' 次｜' : '') + '提醒失敗：' + err.message;
        result.failed++;
        if (/quota|limit|額度/i.test(err.message)) result.quotaExceeded = true;
      }
      t.rows.forEach((row) => sheet.getRange(row, cols.reminder).setValue(record));
    });
    return result;
  });
}

/** 找出要提醒的人：已寄過簽名連結、還沒簽名、minHours 小時內沒提醒過。同一個連結只寄一次。 */
function findReminderTargets_(minHours) {
  const sheet = getResponseSheet_();
  const cols = getColumns_(sheet);
  const last = sheet.getLastRow();
  if (last < 2) return [];
  const values = sheet.getRange(2, 1, last - 1, sheet.getLastColumn()).getValues();
  const cutoff = Date.now() - (minHours || CONFIG.REMIND_MIN_HOURS) * 3600 * 1000;
  const byLink = {};

  values.forEach((r, i) => {
    const link = String(r[cols.link - 1]).trim();
    const mailed = String(r[cols.mail - 1]).indexOf(MAIL_SENT_PREFIX) === 0;
    const signed = String(r[cols.status - 1]).indexOf('已簽名') === 0;
    if (!link || !mailed || signed) return;

    const record = String(r[cols.reminder - 1]);
    const count = Number((record.match(/已提醒 (\d+) 次/) || [])[1] || 0);
    const lastAt = (record.match(/最後 (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/) || [])[1];
    if (lastAt && new Date(lastAt.replace(' ', 'T') + '+08:00').getTime() > cutoff) return;

    // 同一個 Email 重複填表會有多列共用一個連結，以最後一列的姓名和 Email 為準
    const t = (byLink[link] = byLink[link] || { link: link, rows: [], count: 0 });
    t.rows.push(i + 2);
    t.name = String(r[cols.name - 1]).trim();
    t.email = String(r[cols.email - 1]).trim();
    t.count = Math.max(t.count, count);
  });
  return Object.keys(byLink).map((k) => byLink[k]);
}

// ---- 工具 ----

function sendMail_(to, subject, text, html) {
  const options = { htmlBody: html, name: CONFIG.MAIL_SENDER_NAME };
  const from = checkMailFrom_();
  if (from) options.from = from;
  GmailApp.sendEmail(to, subject, text, options);
}

// 別名沒設定好時 GmailApp 會改用帳號本身的地址寄出，所以寄信前先擋下來。回傳要用的寄件地址（沒設定 MAIL_FROM 時為空）
function checkMailFrom_() {
  const from = (PropertiesService.getScriptProperties().getProperty('MAIL_FROM') || '').trim();
  if (!from) return '';
  const aliases = GmailApp.getAliases().map((a) => a.toLowerCase());
  if (aliases.indexOf(from.toLowerCase()) === -1) {
    throw new Error(
      Session.getEffectiveUser().getEmail() + ' 的 Gmail 沒有 ' + from +
        ' 這個寄件別名，請到 Gmail 設定 →「帳戶」→「以這個地址寄送郵件」新增並完成驗證',
    );
  }
  return from;
}

function getResponseSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  // 連結表單的回應工作表
  const sheet = ss.getSheets().filter((s) => s.getFormUrl())[0];
  if (!sheet) throw new Error('找不到連結 Google 表單的工作表');
  return sheet;
}

/** 依欄位標題找出欄號（1-based），程式維護的欄位不存在時自動新增。 */
function getColumns_(sheet) {
  const lastCol = Math.max(sheet.getLastColumn(), 1);
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(String);
  const find = (h) => headers.indexOf(h) + 1;

  const cols = { name: find(CONFIG.NAME_HEADER) };
  if (!cols.name) throw new Error('找不到「' + CONFIG.NAME_HEADER + '」欄位');
  cols.email = CONFIG.EMAIL_HEADERS.map(find).filter((c) => c > 0)[0];
  if (!cols.email) throw new Error('找不到 Email 欄位：' + CONFIG.EMAIL_HEADERS.join(' / '));

  Object.keys(CONFIG.COLUMNS).forEach((key) => {
    let col = find(CONFIG.COLUMNS[key]);
    if (!col) {
      col = headers.length + 1;
      sheet.getRange(1, col).setValue(CONFIG.COLUMNS[key]);
      headers.push(CONFIG.COLUMNS[key]);
    }
    cols[key] = col;
  });
  return cols;
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function formatTime_(date) {
  return Utilities.formatDate(date, 'Asia/Taipei', 'yyyy-MM-dd HH:mm:ss');
}

function mailText_(name, link) {
  return [
    name + ' 你好：',
    '',
    'SITCON 正在報名教育部青年發展署「青志獎」，需要每位工作人員簽署「個人資料同意書暨切結書」。',
    '請打開下面的專屬連結，閱讀同意書後直接手寫簽名或上傳簽名圖檔：',
    '',
    link,
    '',
    '這個連結只屬於你，請不要轉寄給別人。送出後如果想修改，再打開同一個連結重新簽名即可。',
    '',
    'SITCON 學生計算機年會',
  ].join('\n');
}

function mailHtml_(name, link) {
  return mailLayout_(
    name,
    '<p>SITCON 正在報名教育部青年發展署「青志獎」，需要每位工作人員簽署「個人資料同意書暨切結書」。請打開下面的專屬連結，閱讀同意書後直接手寫簽名或上傳簽名圖檔。</p>',
    link,
  );
}

function remindText_(name, link) {
  return [
    name + ' 你好：',
    '',
    '你已經填寫青志獎的個資表單，但「個人資料同意書暨切結書」還沒完成簽名。',
    '請打開下面的專屬連結完成簽名，只要一兩分鐘：',
    '',
    link,
    '',
    '如果最近已經簽好了，可以忽略這封信。這個連結只屬於你，請不要轉寄給別人。',
    '',
    'SITCON 學生計算機年會',
  ].join('\n');
}

function remindHtml_(name, link) {
  return mailLayout_(
    name,
    '<p>你已經填寫青志獎的個資表單，但「個人資料同意書暨切結書」<strong>還沒完成簽名</strong>。請打開下面的專屬連結完成簽名，只要一兩分鐘。</p>',
    link,
    '如果最近已經簽好了，可以忽略這封信。',
  );
}

function mailLayout_(name, intro, link, note) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  return (
    '<div style="font-family:system-ui,-apple-system,\'PingFang TC\',\'Noto Sans TC\',sans-serif;line-height:1.7;color:#1d1d1b;max-width:560px">' +
    '<p>' + esc(name) + ' 你好：</p>' +
    intro +
    '<p style="margin:24px 0"><a href="' + esc(link) + '" style="background:#1f5f8b;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:600">前往簽名</a></p>' +
    '<p style="color:#6b6a64;font-size:14px">按鈕無法使用時，請複製這個網址：<br>' + esc(link) + '</p>' +
    '<p style="color:#6b6a64;font-size:14px">' + (note ? note : '') + '這個連結只屬於你，請不要轉寄給別人。送出後如果想修改，再打開同一個連結重新簽名即可。</p>' +
    '<p>SITCON 學生計算機年會</p>' +
    '</div>'
  );
}
