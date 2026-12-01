(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const fmt = (iso) => (iso ? new Date(iso).toLocaleString("zh-TW", { hour12: false }) : "");
  const LABELS = ["格子", "姓名", "Email", "狀態", "簽名", "最後簽名時間", "簽名次數", "試算表"];

  function cell(text) {
    const td = document.createElement("td");
    td.textContent = text ?? "";
    return td;
  }

  function tag(text, kind) {
    const td = document.createElement("td");
    const span = document.createElement("span");
    span.className = `tag ${kind}`;
    span.textContent = text;
    td.append(span);
    return td;
  }

  let signers = [];

  async function load() {
    let closed;
    try {
      const res = await fetch("/admin/api/signers", { cache: "no-store" });
      if (res.status === 401) return location.reload(); // 登入過期，回到登入頁
      if (!res.ok) throw new Error(String(res.status));
      ({ signers, closed } = await res.json());
    } catch (err) {
      $("stats").textContent = `載入失敗（${err.message}），請重新整理`;
      return;
    }
    const signed = signers.filter((s) => s.signed_at);
    $("export").disabled = signed.length === 0;
    $("stats").textContent = `已簽 ${signed.length} / ${signers.length} 人`;
    $("closed").hidden = !closed;

    const rows = signers.map((s) => {
      const tr = document.createElement("tr");
      tr.append(cell(s.seq ?? "—"), cell(s.name), cell(s.email));
      tr.append(s.signed_at ? tag("已簽名", "ok") : tag("未簽名", "wait"));
      const imgTd = document.createElement("td");
      if (s.signed_at) {
        const img = document.createElement("img");
        img.loading = "lazy";
        img.alt = `${s.name} 的簽名`;
        img.src = `/admin/api/signers/${s.id}/signature?v=${s.sign_count}`;
        imgTd.append(img);
      }
      tr.append(imgTd, cell(fmt(s.signed_at)), cell(s.sign_count || ""));
      tr.append(!s.signed_at ? cell("") : s.sheet_synced ? tag("已同步", "ok") : tag("待同步", "wait"));
      // 手機版排成卡片時用來顯示欄位名稱
      [...tr.children].forEach((td, i) => (td.dataset.label = LABELS[i]));
      return tr;
    });
    $("rows").replaceChildren(...rows);
  }

  $("export").addEventListener("click", async () => {
    const btn = $("export");
    btn.disabled = true;
    try {
      const { bytes, skipped } = await window.buildConsentPdf(signers, (done, total) => {
        btn.textContent = `下載簽名 ${done}/${total}`;
      });
      btn.textContent = "產生中…";
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = "青志獎_個人資料同意書暨切結書_簽名.pdf";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      if (skipped.length) {
        alert(`以下簽名檔無法讀取，PDF 中留白：\n${skipped.map((s) => `第 ${s.seq} 格 ${s.name}（${s.email}）`).join("\n")}`);
      }
    } catch (err) {
      alert(`產生 PDF 失敗：${err.message}`);
    } finally {
      btn.textContent = "下載 PDF";
      btn.disabled = false;
    }
  });

  load();
})();
