(() => {
  "use strict";

  const token = decodeURIComponent(location.pathname.split("/").filter(Boolean).pop() || "");
  const $ = (id) => document.getElementById(id);

  const OUTPUT_MAX_SIDE = 1200;
  const UPLOAD_WORK_MAX_SIDE = 1600;

  let mode = "draw";
  let currentBlob = null;

  // ---------- 狀態載入 ----------

  async function load() {
    let info;
    try {
      const res = await fetch(`/api/sign/${encodeURIComponent(token)}`, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      info = await res.json();
    } catch (err) {
      $("loading").hidden = true;
      $("error").hidden = false;
      if (!(err instanceof Error && err.message === "404")) {
        $("error-text").textContent = "暫時無法載入，請稍後重新整理頁面。";
      }
      return;
    }
    $("loading").hidden = true;
    $("app").hidden = false;
    $("name").textContent = info.name;
    renderStatus(info);
    if (info.closed) {
      $("closed").hidden = false;
    } else {
      $("sign-form").hidden = false;
      $("form-title").textContent = info.signed ? "重新簽名" : "簽名";
      setCellNumber(info.seq);
      pad.resize();
    }
  }

  // 預覽格的編號寬度跟 export.js 的 numberWidth 一樣依位數變化
  function setCellNumber(seq) {
    const label = seq ? String(seq) : "#";
    $("cell-no").textContent = `${label}.`;
    $("cell-no").style.width = `${((11 + 6 * label.length) / 94.5) * 100}%`;
  }

  function renderStatus(info) {
    if (!info.signed) return;
    $("status").hidden = false;
    const time = new Date(info.signedAt).toLocaleString("zh-TW", { hour12: false });
    $("status-text").textContent = `同意書第 ${info.seq} 格・最後更新 ${time}`;
  }

  // ---------- 手寫簽名板 ----------

  const pad = (() => {
    const canvas = $("pad");
    const ctx = canvas.getContext("2d");
    const strokes = []; // 每筆是 [{x, y, w}]，座標用 CSS px
    let current = null;
    let cssW = 0;
    let cssH = 0;

    function lineWidth(e) {
      // 有壓力感應（觸控筆）就用壓力，否則固定粗細
      // 簽名縮進同意書小格子後線條會變細，所以畫粗一點
      const base = Math.max(5, cssW / 65);
      return e.pointerType === "pen" && e.pressure > 0 ? base * (0.6 + e.pressure) : base;
    }

    function drawStroke(c, pts, scale) {
      c.lineCap = "round";
      c.lineJoin = "round";
      c.strokeStyle = "#111";
      c.fillStyle = "#111";
      if (pts.length === 1) {
        c.beginPath();
        c.arc(pts[0].x * scale, pts[0].y * scale, (pts[0].w * scale) / 2, 0, Math.PI * 2);
        c.fill();
        return;
      }
      // 以中點做二次曲線平滑，每段用自己的粗細
      for (let i = 1; i < pts.length; i++) {
        const p0 = pts[i - 1];
        const p1 = pts[i];
        const prevMid = i > 1 ? mid(pts[i - 2], p0) : p0;
        const nextMid = mid(p0, p1);
        c.beginPath();
        c.lineWidth = ((p0.w + p1.w) / 2) * scale;
        c.moveTo(prevMid.x * scale, prevMid.y * scale);
        c.quadraticCurveTo(p0.x * scale, p0.y * scale, nextMid.x * scale, nextMid.y * scale);
        if (i === pts.length - 1) c.lineTo(p1.x * scale, p1.y * scale);
        c.stroke();
      }
    }

    const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

    function redraw() {
      const dpr = window.devicePixelRatio || 1;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const s of strokes) drawStroke(ctx, s, dpr);
      $("pad-wrap").classList.toggle("has-ink", strokes.length > 0);
    }

    function resize() {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width) return;
      // 尺寸改變時把既有筆畫等比例縮放
      if (cssW && rect.width !== cssW) {
        const k = rect.width / cssW;
        for (const s of strokes) for (const p of s) { p.x *= k; p.y *= k; p.w *= k; }
      }
      cssW = rect.width;
      cssH = rect.height;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      redraw();
    }

    function point(e) {
      const rect = canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top, w: lineWidth(e) };
    }

    canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      document.documentElement.classList.add("signing");
      current = [point(e)];
      strokes.push(current);
      redraw();
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!current) return;
      e.preventDefault();
      const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      for (const ev of events) current.push(point(ev));
      redraw();
    });
    const end = () => {
      document.documentElement.classList.remove("signing");
      if (!current) return;
      current = null;
      onChange();
    };
    // iOS Safari 只擋 pointer 事件還是會觸發長按選取和放大鏡，觸控事件也要攔下
    const blockTouch = (e) => e.preventDefault();
    canvas.addEventListener("touchstart", blockTouch, { passive: false });
    canvas.addEventListener("touchmove", blockTouch, { passive: false });
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);

    $("pad-undo").addEventListener("click", () => { strokes.pop(); redraw(); onChange(); });
    $("pad-clear").addEventListener("click", () => { strokes.length = 0; redraw(); onChange(); });
    // 排版切換、旋轉螢幕都會改變簽名板大小
    if (window.ResizeObserver) new ResizeObserver(resize).observe(canvas);
    else window.addEventListener("resize", resize);

    function onChange() {
      if (mode === "draw") updateFromDraw();
    }

    // 輸出透明背景、裁掉空白的 PNG
    function exportCanvas() {
      if (!strokes.length) return null;
      const scale = Math.min(3, OUTPUT_MAX_SIDE / cssW);
      const out = document.createElement("canvas");
      out.width = Math.round(cssW * scale);
      out.height = Math.round(cssH * scale);
      const c = out.getContext("2d");
      for (const s of strokes) drawStroke(c, s, scale);
      return trim(out);
    }

    return { resize, exportCanvas };
  })();

  // ---------- 上傳圖檔與去背 ----------

  const upload = {
    source: null, // 縮小後的原圖 canvas
    hasAlpha: false,
  };

  async function loadImage(file) {
    if (window.createImageBitmap) {
      try {
        return await createImageBitmap(file, { imageOrientation: "from-image" });
      } catch (_) { /* 退回 <img> */ }
    }
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("decode")); };
      img.src = url;
    });
  }

  async function handleFile(file) {
    if (!file) return;
    showError("");
    let img;
    try {
      img = await loadImage(file);
    } catch (_) {
      showError("無法讀取這個圖檔，請改用 PNG 或 JPG。");
      return;
    }
    const w = img.width;
    const h = img.height;
    const k = Math.min(1, UPLOAD_WORK_MAX_SIDE / Math.max(w, h));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w * k));
    c.height = Math.max(1, Math.round(h * k));
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    upload.source = c;
    upload.hasAlpha = detectTransparency(c);
    // 已經是透明背景的 PNG 預設不去背
    $("bg-remove").checked = !upload.hasAlpha;
    $("upload-tools").hidden = false;
    updateFromUpload();
  }

  function detectTransparency(c) {
    const { data } = c.getContext("2d").getImageData(0, 0, c.width, c.height);
    let transparent = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] < 250) transparent++;
    return transparent > data.length / 4 / 20;
  }

  function rotateSource() {
    const src = upload.source;
    if (!src) return;
    const c = document.createElement("canvas");
    c.width = src.height;
    c.height = src.width;
    const ctx = c.getContext("2d");
    ctx.translate(c.width, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(src, 0, 0);
    upload.source = c;
    updateFromUpload();
  }

  // 拍照的紙張亮度不均勻，所以用區塊最亮值估計每個位置的「紙色」，再看每個像素比紙色暗多少
  function removeBackground(src, threshold) {
    const w = src.width;
    const h = src.height;
    const ctx = src.getContext("2d");
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    const lum = new Float32Array(w * h);
    for (let i = 0, j = 0; j < lum.length; i += 4, j++) {
      lum[j] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    }

    const block = Math.max(16, Math.round(Math.max(w, h) / 40));
    const bw = Math.ceil(w / block);
    const bh = Math.ceil(h / block);
    const bg = new Float32Array(bw * bh);
    for (let by = 0; by < bh; by++) {
      for (let bx = 0; bx < bw; bx++) {
        // 取區塊內第 90 百分位亮度，避免單一反光點
        const vals = [];
        for (let y = by * block; y < Math.min(h, (by + 1) * block); y += 2) {
          for (let x = bx * block; x < Math.min(w, (bx + 1) * block); x += 2) vals.push(lum[y * w + x]);
        }
        vals.sort((a, b) => a - b);
        bg[by * bw + bx] = vals[Math.floor(vals.length * 0.9)] || 255;
      }
    }
    // 粗筆畫可能佔滿整個區塊，用鄰近區塊的最大值補回紙色
    const bg2 = new Float32Array(bg.length);
    for (let by = 0; by < bh; by++) {
      for (let bx = 0; bx < bw; bx++) {
        let m = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const x = bx + dx;
          const y = by + dy;
          if (x >= 0 && y >= 0 && x < bw && y < bh) m = Math.max(m, bg[y * bw + x]);
        }
        bg2[by * bw + bx] = m;
      }
    }

    const sample = (x, y) => {
      // 區塊中心之間做雙線性內插
      const fx = Math.min(Math.max(x / block - 0.5, 0), bw - 1);
      const fy = Math.min(Math.max(y / block - 0.5, 0), bh - 1);
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const x1 = Math.min(x0 + 1, bw - 1);
      const y1 = Math.min(y0 + 1, bh - 1);
      const tx = fx - x0;
      const ty = fy - y0;
      const a = bg2[y0 * bw + x0] * (1 - tx) + bg2[y0 * bw + x1] * tx;
      const b = bg2[y1 * bw + x0] * (1 - tx) + bg2[y1 * bw + x1] * tx;
      return a * (1 - ty) + b * ty;
    };

    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    const octx = out.getContext("2d");
    const res = octx.createImageData(w, h);
    const r = res.data;
    const soft = 0.12;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const j = y * w + x;
        const i = j * 4;
        const paper = Math.max(sample(x, y), 1);
        const darkness = (paper - lum[j]) / paper;
        let a = (darkness - threshold) / soft;
        a = a <= 0 ? 0 : a >= 1 ? 1 : a * a * (3 - 2 * a);
        // 以紙色做白平衡，讓墨水顏色接近原本的筆色
        const gain = 255 / paper;
        r[i] = Math.min(255, d[i] * gain * 0.85);
        r[i + 1] = Math.min(255, d[i + 1] * gain * 0.85);
        r[i + 2] = Math.min(255, d[i + 2] * gain * 0.85);
        r[i + 3] = Math.round(a * (d[i + 3] / 255) * 255);
      }
    }
    octx.putImageData(res, 0, 0);
    return out;
  }

  let uploadTimer = 0;
  function updateFromUpload() {
    clearTimeout(uploadTimer);
    uploadTimer = setTimeout(() => {
      if (!upload.source) return setResult(null);
      const removing = $("bg-remove").checked;
      $("threshold-row").hidden = !removing;
      const processed = removing ? removeBackground(upload.source, Number($("threshold").value)) : upload.source;
      const trimmed = trim(processed);
      if (!trimmed) {
        setResult(null);
        showError("沒有偵測到簽名，請調低去背強度，或換一張對比更清楚的照片。");
        return;
      }
      showError("");
      setResult(trimmed);
    }, 60);
  }

  // ---------- 共用：裁切與輸出 ----------

  function trim(canvas) {
    const w = canvas.width;
    const h = canvas.height;
    const { data } = canvas.getContext("2d").getImageData(0, 0, w, h);
    let minX = w, minY = h, maxX = -1, maxY = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (data[(y * w + x) * 4 + 3] > 24) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return null;
    const pad = Math.round(Math.max(maxX - minX, maxY - minY) * 0.03) + 2;
    minX = Math.max(0, minX - pad);
    minY = Math.max(0, minY - pad);
    maxX = Math.min(w - 1, maxX + pad);
    maxY = Math.min(h - 1, maxY + pad);
    const cw = maxX - minX + 1;
    const ch = maxY - minY + 1;
    const k = Math.min(1, OUTPUT_MAX_SIDE / Math.max(cw, ch));
    const out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(cw * k));
    out.height = Math.max(1, Math.round(ch * k));
    const ctx = out.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(canvas, minX, minY, cw, ch, 0, 0, out.width, out.height);
    return out;
  }

  let resultSeq = 0;
  function setResult(canvas) {
    const mySeq = ++resultSeq;
    if (!canvas) {
      currentBlob = null;
      $("preview").hidden = true;
      refreshSubmit();
      return;
    }
    canvas.toBlob((blob) => {
      if (mySeq !== resultSeq) return;
      currentBlob = blob;
      const img = $("preview-img");
      if (img.dataset.url) URL.revokeObjectURL(img.dataset.url);
      img.dataset.url = URL.createObjectURL(blob);
      img.src = img.dataset.url;
      $("preview").hidden = false;
      refreshSubmit();
    }, "image/png");
  }

  function updateFromDraw() {
    setResult(pad.exportCanvas());
  }

  function refreshSubmit() {
    const consent = $("consent").checked;
    $("submit").disabled = !(currentBlob && consent);
    const hint = !consent && !currentBlob ? "請先勾選同意並簽名" : !consent ? "請先勾選上方的「我已詳細閱讀、瞭解並同意上述內容」" : !currentBlob ? "請先簽名" : "";
    $("submit-hint").textContent = hint;
    $("submit-hint").hidden = !hint;
  }

  function showError(msg) {
    $("form-error").textContent = msg;
    $("form-error").hidden = !msg;
  }

  // ---------- 事件 ----------

  // 平板以上直接展開同意書全文
  const wide = window.matchMedia("(min-width: 600px)");
  const syncConsentText = () => { if (wide.matches) $("consent-text").open = true; };
  wide.addEventListener("change", syncConsentText);
  syncConsentText();

  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      mode = tab.dataset.mode;
      document.querySelectorAll(".tab").forEach((t) => t.setAttribute("aria-selected", String(t === tab)));
      $("mode-draw").hidden = mode !== "draw";
      $("mode-upload").hidden = mode !== "upload";
      showError("");
      if (mode === "draw") {
        pad.resize();
        updateFromDraw();
      } else {
        updateFromUpload();
      }
    });
  });

  $("file").addEventListener("change", (e) => handleFile(e.target.files[0]));
  const drop = $("drop");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("over");
    handleFile(e.dataTransfer.files[0]);
  });
  $("bg-remove").addEventListener("change", updateFromUpload);
  $("threshold").addEventListener("input", updateFromUpload);
  $("rotate").addEventListener("click", rotateSource);
  $("consent").addEventListener("change", refreshSubmit);

  $("sign-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!currentBlob || !$("consent").checked) return;
    const btn = $("submit");
    btn.disabled = true;
    btn.textContent = "送出中…";
    showError("");
    const body = new FormData();
    body.append("consent", "yes");
    body.append("signature", currentBlob, "signature.png");
    try {
      const res = await fetch(`/api/sign/${encodeURIComponent(token)}`, { method: "POST", body });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const messages = {
          closed: "簽名已截止。",
          too_large: "簽名檔太大，請換一張較小的圖片。",
          consent_required: "請先勾選同意。",
        };
        throw new Error(messages[data.error] || "送出失敗，請稍後再試。");
      }
      $("sign-form").hidden = true;
      $("done").hidden = false;
      renderStatus({ signed: true, seq: data.seq, signedAt: data.signedAt });
      $("done").scrollIntoView({ behavior: "smooth", block: "center" });
    } catch (err) {
      showError(err.message);
      btn.disabled = false;
    } finally {
      btn.textContent = "送出簽名";
    }
  });

  load();
})();
