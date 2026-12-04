// GET /tools: the module-enablement page. Public shell (like /health and
// /auth/verify are public): the page itself contains no user data. Page
// JS loads the caller's modules from GET /api/v1/modules in one of two
// ways, in order:
//   1. The browser session, when the user is signed in (the session
//      cookie rides along on same-origin fetches automatically; the
//      page never reads or writes it directly).
//   2. A bearer token pasted into the form or supplied in the URL
//      fragment (#token=..., which browsers never send to the server
//      and which the verify page's "Choose your tools" link supplies).
// A pasted/fragment token is kept in a JS variable only — never stored
// anywhere. Without a session or a valid token the API returns 401 and
// the page just shows the paste field.

export function handleToolsPage() {
  return new Response(TOOLS_PAGE_HTML, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

const TOOLS_PAGE_HTML = `<!doctype html>
<html><head><title>Toolbox — Choose your tools</title></head>
<body style="font-family: system-ui, sans-serif; line-height: 1.5; max-width: 40rem; margin: 2rem auto; padding: 0 1rem;">
<h1>Choose your tools</h1>
<p>Toolbox only exposes the tools you enable here. Enabled modules appear
in your assistant's tool list and their data endpoints open up; disabled
modules are completely hidden. You can change this at any time.</p>
<div id="auth">
<p>If you are signed in on this browser, your tools load automatically.
Otherwise paste the access token from your sign-in page. It is kept in
this page's memory only — never stored, never sent anywhere except the
Toolbox API.</p>
<p><label>Access token<br>
<input id="token" type="text" size="60" autocomplete="off" spellcheck="false"
style="font-family: ui-monospace, monospace; max-width: 100%;"></label></p>
<p><button id="load" type="button">Load my tools</button></p>
</div>
<p id="status" role="alert" style="color: #b00020;"></p>
<div id="modules"></div>
<script>
"use strict";
let token = "";
const statusEl = document.getElementById("status");
const authEl = document.getElementById("auth");
const modulesEl = document.getElementById("modules");

function setStatus(msg) { statusEl.textContent = msg || ""; }

async function api(method, body) {
  const headers = {};
  if (token) headers.authorization = "Bearer " + token;
  // Marks page-originated writes so the API accepts the browser session
  // for them (CSRF guard); harmless when a token is used instead.
  if (method !== "GET") headers["x-toolbox-page"] = "1";
  const init = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch("/api/v1/modules", init);
  let data = null;
  try { data = await res.json(); } catch (e) { /* non-JSON response */ }
  if (!res.ok) {
    const err = new Error((data && data.error && data.error.message) || ("request failed (" + res.status + ")"));
    err.status = res.status;
    throw err;
  }
  return data;
}

function render(modules) {
  modulesEl.textContent = "";
  for (const m of modules) {
    const label = document.createElement("label");
    label.style.display = "block";
    label.style.margin = "0.75rem 0";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = m.enabled;
    box.addEventListener("change", async () => {
      box.disabled = true;
      try {
        const r = await api("PATCH", { key: m.key, enabled: box.checked });
        box.checked = r.module.enabled;
        setStatus("");
      } catch (e) {
        box.checked = !box.checked;
        setStatus("Could not save that change: " + e.message);
      }
      box.disabled = false;
    });
    const name = document.createElement("strong");
    name.textContent = m.name;
    label.append(box, " ", name, document.createTextNode(
      " — " + m.description + (m.implemented ? "" : " (coming soon)")));
    modulesEl.append(label);
  }
}

async function load() {
  setStatus("");
  try {
    const data = await api("GET");
    authEl.style.display = "none";
    render(data.modules);
  } catch (e) {
    modulesEl.textContent = "";
    authEl.style.display = "";
    if (e.status !== 401) {
      setStatus("Could not load your tools: " + e.message);
    } else if (token) {
      setStatus("That token was not accepted. Paste the token from your sign-in page and try again.");
    }
    // With no token, a 401 just means "not signed in on this browser":
    // leave the paste field showing, with no error.
  }
}

document.getElementById("load").addEventListener("click", () => {
  token = document.getElementById("token").value.trim();
  if (token) load();
  else setStatus("Paste your access token first.");
});

const frag = new URLSearchParams(location.hash.slice(1));
if (frag.get("token")) {
  token = frag.get("token");
  load();
} else {
  // No token supplied: try the browser session.
  load();
}
</script>
</body></html>`;
