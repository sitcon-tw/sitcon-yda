(() => {
  "use strict";
  const error = new URLSearchParams(location.search).get("error");
  if (!error) return;
  const el = document.getElementById("error");
  if (error === "locked") el.textContent = "錯誤次數太多，請 15 分鐘後再試。";
  el.hidden = false;
})();
