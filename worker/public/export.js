// 在管理者的瀏覽器裡合併 PDF。Workers 免費方案每個請求只有 10ms CPU、50 個子請求，
// 放在 Worker 上做，一百多張簽名會超過限制，所以改成前端用 pdf-lib 產生。
(() => {
  "use strict";

  const { PDFDocument, StandardFonts, rgb } = window.PDFLib;

  // 從 consent.pdf 量出的表格格線（PDF 座標，單位 pt，原點在左下）
  const COLUMN_XS = [68.12, 162.62, 257.38, 352.12, 446.62, 541.38];
  const ROW_YS_BY_PAGE = [
    // 第 2 頁：1–50
    { pageIndex: 1, ys: [510.0, 469.88, 429.38, 389.12, 348.88, 308.62, 268.12, 228.0, 187.62, 147.38, 107.12] },
    // 第 3 頁：51–135
    {
      pageIndex: 2,
      ys: [785.12, 744.62, 704.38, 664.12, 623.88, 583.62, 543.12, 502.88, 462.62, 422.38, 382.12, 341.62, 301.38, 261.12, 220.62, 180.5, 140.12, 99.88],
    },
    // 第 4 頁：136–140
    { pageIndex: 3, ys: [785.12, 744.62] },
  ];

  // 從 consent.pdf 量的編號右緣：1 位數約 14pt、2 位數 20pt、3 位數 26pt，再留 3pt 間距
  const numberWidth = (seq) => 11 + 6 * String(seq).length;
  const PADDING = 2.5;
  const CONCURRENCY = 6;
  // 頁尾頁碼的範圍（各頁位置相同），拿掉第 3 頁時用來把第 4 頁的「4」換成第 3 頁的「3」
  const PAGE_NUMBER_BOX = { left: 296, bottom: 33, right: 313, top: 49 };
  const TABLE_ONLY_PAGE = 2;

  function templateCells(doc) {
    const cells = [];
    for (const { pageIndex, ys } of ROW_YS_BY_PAGE) {
      const page = doc.getPage(pageIndex);
      for (let r = 0; r + 1 < ys.length; r++) {
        for (let col = 0; col + 1 < COLUMN_XS.length; col++) {
          cells.push({
            page,
            x: COLUMN_XS[col],
            y: ys[r + 1],
            width: COLUMN_XS[col + 1] - COLUMN_XS[col],
            height: ys[r] - ys[r + 1],
          });
        }
      }
    }
    return cells;
  }

  // 超過 140 人時，照原表格樣式在第 4 頁後面補頁（「不敷使用者請自行延伸」）
  async function extensionCells(doc, firstNumber, count) {
    const font = await doc.embedFont(StandardFonts.TimesRoman);
    const { width, height } = doc.getPage(3).getSize();
    const rowHeight = 40.3;
    const top = 785.12;
    const rowsPerPage = Math.floor((top - 99.88) / rowHeight);
    const cells = [];
    let pageInsertAt = 4;
    let page = null;
    let row = 0;

    for (let i = 0; i < count; i++) {
      const col = i % 5;
      if (col === 0) {
        if (!page || row === rowsPerPage) {
          page = doc.insertPage(pageInsertAt++, [width, height]);
          row = 0;
        }
        row++;
      }
      const x = COLUMN_XS[col];
      const y = top - row * rowHeight;
      const w = COLUMN_XS[col + 1] - x;
      page.drawRectangle({ x, y, width: w, height: rowHeight, borderColor: rgb(0.25, 0.25, 0.25), borderWidth: 0.6 });
      page.drawText(`${firstNumber + i}.`, { x: x + 4.5, y: y + rowHeight / 2 - 4, size: 11.5, font });
      cells.push({ page, x, y, width: w, height: rowHeight });
    }
    return cells;
  }

  // 簽名檔是使用者上傳的，pdf-lib 遇到格式正確但內容壞掉的 PNG 會卡進無窮迴圈。
  // 先交給瀏覽器內建的解碼器讀一次再重新輸出 PNG，壞檔會在這裡直接失敗，pdf-lib 只會拿到瀏覽器自己產生的檔案。
  async function sanitizePng(bytes) {
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    bitmap.close();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("re-encode failed");
    return blob.arrayBuffer();
  }

  // 人數不到 140 時，把整列都用不到的格子連同格線一起蓋白；最後一列沒填滿的格子保留
  async function trimUnusedRows(doc, usedCells) {
    const white = rgb(1, 1, 1);
    const left = COLUMN_XS[0] - 2;
    const right = COLUMN_XS[COLUMN_XS.length - 1] + 2;
    const usedRows = Math.ceil(usedCells / 5);
    const pagesInUse = new Set();
    let rowIndex = 0;

    for (const { pageIndex, ys } of ROW_YS_BY_PAGE) {
      for (let r = 0; r + 1 < ys.length; r++, rowIndex++) {
        if (rowIndex < usedRows) {
          pagesInUse.add(pageIndex);
          continue;
        }
        // 每頁的第一列連上框線一起蓋；其他列保留上一列的底線
        const top = r === 0 ? ys[r] + 2 : ys[r] - 0.5;
        const bottom = ys[r + 1] - 2;
        doc.getPage(pageIndex).drawRectangle({ x: left, y: bottom, width: right - left, height: top - bottom, color: white });
      }
    }

    // 第 3 頁只有表格，整頁用不到就拿掉，並把第 4 頁的頁碼換成原本第 3 頁的「3」
    if (!pagesInUse.has(TABLE_ONLY_PAGE)) {
      const box = PAGE_NUMBER_BOX;
      const pageNumber = await doc.embedPage(doc.getPage(TABLE_ONLY_PAGE), box);
      const lastPage = doc.getPage(TABLE_ONLY_PAGE + 1);
      lastPage.drawRectangle({ x: box.left, y: box.bottom, width: box.right - box.left, height: box.top - box.bottom, color: white });
      lastPage.drawPage(pageNumber, { x: box.left, y: box.bottom });
      doc.removePage(TABLE_ONLY_PAGE);
    }
  }

  async function fetchBytes(url) {
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) throw new Error(`${url} → ${res.status}`);
    return res.arrayBuffer();
  }

  // 同時下載幾張簽名，onProgress(完成數, 總數)
  async function fetchSignatures(signers, onProgress) {
    const out = new Array(signers.length);
    let next = 0;
    let done = 0;
    async function worker() {
      while (next < signers.length) {
        const i = next++;
        const s = signers[i];
        out[i] = await fetchBytes(`/admin/api/signers/${s.id}/signature?v=${s.sign_count}`);
        onProgress(++done, signers.length);
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    return out;
  }

  async function buildConsentPdf(signers, onProgress) {
    const signed = signers.filter((s) => s.seq).sort((a, b) => a.seq - b.seq);
    const [template, images] = await Promise.all([fetchBytes("/consent.pdf"), fetchSignatures(signed, onProgress)]);
    const doc = await PDFDocument.load(template);

    const cells = templateCells(doc);
    const maxSeq = signed.at(-1)?.seq ?? 0;
    if (maxSeq > cells.length) {
      cells.push(...(await extensionCells(doc, cells.length + 1, maxSeq - cells.length)));
    }

    // 讀不了的簽名圖（例如偽造的 PNG）跳過並回報，不讓整份 PDF 失敗
    const skipped = [];
    for (let i = 0; i < signed.length; i++) {
      const seq = signed[i].seq;
      let image;
      try {
        image = await doc.embedPng(await sanitizePng(images[i]));
      } catch (err) {
        skipped.push(signed[i]);
        continue;
      }
      const cell = cells[seq - 1];

      const left = numberWidth(seq);
      const boxW = cell.width - left - PADDING;
      const boxH = cell.height - PADDING * 2;
      const scale = Math.min(boxW / image.width, boxH / image.height);
      const w = image.width * scale;
      const h = image.height * scale;
      // 簽名緊接在編號後面，跟紙本上簽名的位置一樣
      cell.page.drawImage(image, {
        x: cell.x + left,
        y: cell.y + (cell.height - h) / 2,
        width: w,
        height: h,
      });
    }

    // 最後才刪減，因為拿掉第 3 頁後頁面索引會改變
    if (maxSeq < cells.length) await trimUnusedRows(doc, maxSeq);

    return { bytes: await doc.save(), skipped };
  }

  window.buildConsentPdf = buildConsentPdf;
})();
