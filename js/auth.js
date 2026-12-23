/* HomeSaver AI — Seamless Auto-Session & WebSocket Ticket Helper (No OTP Modal) */
(function (global) {
  "use strict";

  const TOKEN_KEY = "homesaver_api_token_v1";
  let cachedToken = "";
  let bootstrapPromise = null;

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
    // Pairing PIN / OTP modal disabled per user preference — auto-bootstrap instead
    return ensureAuth();
  }

  async function fetchAutoToken() {
    if (bootstrapPromise) return bootstrapPromise;
    bootstrapPromise = (async () => {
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
      return "";
    })().finally(() => {
      bootstrapPromise = null;
    });
    return bootstrapPromise;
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
          setToken("");
        } else {
          return cachedToken;
        }
      } catch (_) {
        return cachedToken;
      }
    }
    return fetchAutoToken();
  }

  async function authFetch(url, options) {
    if (!cachedToken) await ensureAuth();
    const opts = Object.assign({}, options || {});
    const headers = new Headers(opts.headers || {});
    if (cachedToken) headers.set("X-HomeSaver-Token", cachedToken);
    opts.headers = headers;

    let res = await fetch(url, opts);
    if (res.status === 401) {
      setToken("");
      const tok = await fetchAutoToken();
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
