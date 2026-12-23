/* HomeSaver AI — Client Authentication, Pairing PIN Modal & WS Ticket Helper (C-02, M-11) */
(function (global) {
  "use strict";

  const TOKEN_KEY = "homesaver_api_token_v1";
  let cachedToken = "";
  let pairingPromise = null;

  try {
    cachedToken = localStorage.getItem(TOKEN_KEY) || "";
  } catch (_) {}

  function getToken() {
    return cachedToken;
  }

  function setToken(tok) {
    cachedToken = String(tok || "").trim();
    try {
      if (cachedToken) localStorage.setItem(TOKEN_KEY, cachedToken);
      else localStorage.removeItem(TOKEN_KEY);
    } catch (_) {}
  }

  function showPairingModal() {
    if (pairingPromise) return pairingPromise;
    pairingPromise = new Promise((resolve) => {
      let overlay = document.getElementById("hsPairingModal");
      if (!overlay) {
        overlay = document.createElement("div");
        overlay.id = "hsPairingModal";
        overlay.setAttribute("role", "dialog");
        overlay.setAttribute("aria-modal", "true");
        overlay.setAttribute("aria-labelledby", "hsPairTitle");
        overlay.style.cssText =
          "position:fixed;inset:0;z-index:99999;background:rgba(15,23,42,0.72);display:flex;align-items:center;justify-content:center;padding:16px;backdrop-filter:blur(6px);";
        overlay.innerHTML = `
          <div style="background:#fff;color:#1e293b;border-radius:16px;max-width:380px;width:100%;padding:22px;box-shadow:0 20px 50px rgba(0,0,0,0.3);font-family:system-ui,sans-serif;">
            <h2 id="hsPairTitle" style="margin:0 0 8px;font-size:18px;">Pair This Device</h2>
            <p style="margin:0 0 14px;font-size:13px;color:#475569;line-height:1.5;">
              Enter the 6-digit Pairing PIN shown in the HomeSaver server console on your PC to authorize remote access.
            </p>
            <input id="hsPairPinInput" type="password" inputmode="numeric" autocomplete="one-time-code" placeholder="6-digit Pairing PIN"
              style="width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #cbd5e1;border-radius:10px;font-size:16px;margin-bottom:10px;" />
            <div id="hsPairErr" style="color:#dc2626;font-size:12px;min-height:18px;margin-bottom:10px;"></div>
            <button id="hsPairSubmit" type="button"
              style="width:100%;padding:11px;border:none;border-radius:10px;background:#0f766e;color:#fff;font-weight:700;font-size:14px;cursor:pointer;">
              Unlock Dashboard
            </button>
          </div>
        `;
        document.body.appendChild(overlay);
      }
      overlay.style.display = "flex";
      const input = document.getElementById("hsPairPinInput");
      const errEl = document.getElementById("hsPairErr");
      const btn = document.getElementById("hsPairSubmit");
      if (input) {
        input.value = "";
        setTimeout(() => input.focus(), 50);
      }
      if (errEl) errEl.textContent = "";

      const submit = async () => {
        const val = (input ? input.value : "").trim();
        if (!val) {
          if (errEl) errEl.textContent = "Please enter the Pairing PIN.";
          return;
        }
        try {
          const payload = val.length <= 8 ? { pin: val } : { token: val };
          const res = await fetch("/api/auth/pair", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const data = await res.json();
          if (res.ok && data.token) {
            setToken(data.token);
            overlay.style.display = "none";
            pairingPromise = null;
            resolve(data.token);
          } else {
            if (errEl) errEl.textContent = data.error || "Invalid PIN. Try again.";
          }
        } catch (_) {
          if (errEl) errEl.textContent = "Server unreachable. Check connection.";
        }
      };

      if (btn) btn.onclick = submit;
      if (input) {
        input.onkeydown = (e) => {
          if (e.key === "Enter") submit();
        };
      }
    });
    return pairingPromise;
  }

  async function ensureAuth() {
    if (cachedToken) {
      try {
        const chk = await fetch("/api/auth/status", {
          headers: { "X-HomeSaver-Token": cachedToken },
        });
        if (chk.ok) {
          const data = await chk.json();
          if (data && data.authenticated) return cachedToken;
          // Only clear token when server explicitly confirms it is invalid
          setToken("");
        } else {
          return cachedToken;
        }
      } catch (_) {
        // Keep cached token across transient network/server restarts
        return cachedToken;
      }
    }
    // Attempt seamless localhost bootstrap (only succeeds from 127.0.0.1 / ::1)
    try {
      const boot = await fetch("/api/auth/local-bootstrap");
      if (boot.ok) {
        const bdata = await boot.json();
        if (bdata && bdata.token) {
          setToken(bdata.token);
          return bdata.token;
        }
      }
    } catch (_) {}

    return showPairingModal();
  }

  async function authFetch(url, options) {
    const opts = Object.assign({}, options || {});
    const headers = new Headers(opts.headers || {});
    if (cachedToken) headers.set("X-HomeSaver-Token", cachedToken);
    opts.headers = headers;

    let res = await fetch(url, opts);
    if (res.status === 401) {
      setToken("");
      const tok = await ensureAuth();
      if (tok) {
        headers.set("X-HomeSaver-Token", tok);
        opts.headers = headers;
        res = await fetch(url, opts);
      }
    }
    return res;
  }

  async function getWsTicket() {
    const res = await authFetch("/api/auth/ws-ticket", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    if (!res.ok) return "";
    const data = await res.json();
    return (data && data.ticket) || "";
  }

  global.HomeSaverAuth = {
    getToken,
    setToken,
    ensureAuth,
    authFetch,
    getWsTicket,
    showPairingModal,
  };
})(window);
