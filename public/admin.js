// Hook's private analytics panel: /admin on hookcode.io.
// Reads /api/admin/overview, which answers only the two owner accounts.
// Strings from the API (names, emails, kinds) are always written with
// textContent, never as HTML.

const $ = (selector) => document.querySelector(selector);

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (key === "text") node.textContent = value;
    else if (key === "class") node.className = value;
    else if (key === "attrs") for (const [k, v] of Object.entries(value)) node.setAttribute(k, v);
    else node[key] = value;
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const fmt = (n) =>
  n === null || n === undefined || n === "" ? "—" : Number(n).toLocaleString("en-US");

const text = (v) =>
  v === null || v === undefined || v === "" ? "—" : String(v);

function when(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function cacheShare(hit, miss) {
  const total = Number(hit) + Number(miss);
  return total > 0 ? `${((Number(hit) / total) * 100).toFixed(1)}%` : "—";
}

function table(headers, rows) {
  const thead = el(
    "thead",
    {},
    [
      el(
        "tr",
        {},
        headers.map((header) =>
          el("th", header.num ? { class: "num", text: header.label } : { text: header.label }),
        ),
      ),
    ],
  );
  const tbody = el("tbody");
  if (!rows.length) {
    tbody.append(
      el("tr", {}, [
        el("td", { class: "empty", text: "Nothing yet.", colSpan: headers.length }),
      ]),
    );
  }
  for (const row of rows) {
    tbody.append(
      el(
        "tr",
        {},
        row.map((cell, index) =>
          el("td", headers[index].num ? { class: "num" } : {}, [
            document.createTextNode(String(cell)),
          ]),
        ),
      ),
    );
  }
  return el("table", {}, [thead, tbody]);
}

function tile(label, value, sub) {
  return el("div", { class: "tile" }, [
    el("div", { class: "label", text: label }),
    el("div", { class: "value", text: value }),
    el("div", { class: "sub", text: sub }),
  ]);
}

function render(data) {
  const { accounts, devices, usage, funnel } = data;

  const tiles = $("#tiles");
  tiles.replaceChildren(
    tile(
      "Accounts",
      fmt(accounts.total),
      `${fmt(accounts.new7)} new in 7 days · ${fmt(accounts.new30)} in 30 · ${accounts.byPlan
        .map((row) => `${row.plan} ${fmt(row.accounts)}`)
        .join(" / ")}`,
    ),
    tile(
      "Devices",
      fmt(devices.total),
      `${fmt(devices.owners)} owners · ${fmt(devices.seen7)} seen in 7 days · ${devices.byPlatform
        .map((row) => `${text(row.platform)} ${fmt(row.devices)}`)
        .join(" / ")}`,
    ),
    tile(
      "Model requests",
      fmt(usage.requests),
      `${fmt(usage.last7)} in 7 days · ${fmt(usage.accounts)} accounts · last ${when(usage.last_request)}`,
    ),
    tile(
      "Input tokens",
      fmt(usage.input_tokens),
      `${fmt(usage.output_tokens)} out · ${cacheShare(usage.cache_hit, usage.cache_miss)} cached`,
    ),
  );

  const steps = [
    ["Signed up", funnel.accounts],
    ["Installed a device", funnel.installed],
    ["Synced a chat", funnel.synced_chats],
    ["Added a provider", funnel.providers],
    ["Used a model", funnel.model_users],
    ["Active in last 7 days", funnel.active7],
    ["Sent a client event", funnel.with_client_events],
  ];
  const max = Math.max(1, ...steps.map(([, count]) => Number(count) || 0));
  $("#funnel").replaceChildren(
    ...steps.map(([name, count]) =>
      el("li", {}, [
        el("span", { class: "name", text: name }),
        el("span", { class: "bar" }, [
          el("span", { attrs: { style: `width: ${Math.round(((Number(count) || 0) / max) * 100)}%` } }),
        ]),
        el("span", { class: "count", text: fmt(count) }),
      ]),
    ),
  );

  $("#signups").replaceChildren(
    table(
      [{ label: "Day" }, { label: "Accounts", num: true }],
      data.accounts.signupsByDay.map((row) => [row.day, fmt(row.accounts)]),
    ),
  );

  $("#usage").replaceChildren(
    table(
      [{ label: "Metric" }, { label: "Value", num: true }],
      [
        ["Requests", fmt(usage.requests)],
        ["Requests, 7 days", fmt(usage.last7)],
        ["Accounts", fmt(usage.accounts)],
        ["Input tokens", fmt(usage.input_tokens)],
        ["Output tokens", fmt(usage.output_tokens)],
        ["Cache hit", cacheShare(usage.cache_hit, usage.cache_miss)],
        ["Last request", when(usage.last_request)],
      ],
    ),
  );

  $("#client-events").replaceChildren(
    table(
      [
        { label: "Kind" },
        { label: "Detail" },
        { label: "Events", num: true },
        { label: "People", num: true },
        { label: "Last" },
      ],
      data.clientEvents.map((row) => [
        row.kind,
        text(row.detail),
        fmt(row.events),
        fmt(row.people),
        when(row.last),
      ]),
    ),
  );

  $("#anonymous-events").replaceChildren(
    table(
      [
        { label: "Mode" },
        { label: "Product" },
        { label: "Kind" },
        { label: "Detail" },
        { label: "Events", num: true },
        { label: "Devices", num: true },
        { label: "Last" },
      ],
      data.anonymousEvents.map((row) => [
        row.mode,
        row.product,
        row.kind,
        text(row.detail),
        fmt(row.events),
        fmt(row.devices),
        when(row.last),
      ]),
    ),
  );

  $("#recent").replaceChildren(
    table(
      [
        { label: "Email" },
        { label: "Name" },
        { label: "Plan" },
        { label: "Joined" },
        { label: "Devices", num: true },
        { label: "Chats", num: true },
        { label: "Requests", num: true },
      ],
      data.recentAccounts.map((row) => [
        row.email,
        text(row.name),
        row.plan,
        when(row.joined_at),
        fmt(row.devices),
        fmt(row.chats),
        fmt(row.requests),
      ]),
    ),
  );
}

let profile = null;

function showSignIn(show) {
  $("#signin").hidden = !show;
}

function paintAccount() {
  const box = $("#account");
  box.replaceChildren();
  if (!profile) return;
  box.append(el("span", { text: profile.email ?? "" }));
  const out = el("button", { class: "button", type: "button", text: "Sign out" });
  out.addEventListener("click", async () => {
    await fetch("/api/waitlist/logout", { method: "POST" }).catch(() => {});
    location.reload();
  });
  box.append(out);
}

async function load() {
  const note = $("#note");
  try {
    const response = await fetch("/api/admin/overview", { credentials: "same-origin" });
    if (!response.ok) {
      let message = "Could not load analytics.";
      try {
        const body = await response.json();
        message = body?.error?.message ?? message;
      } catch {
        // Keep the generic sentence.
      }
      note.textContent =
        response.status === 403
          ? `This view is only for Hook's two owners (signed in as ${profile?.email ?? "this account"}).`
          : message;
      note.hidden = false;
      $("#app").hidden = true;
      return;
    }
    note.hidden = true;
    const data = await response.json();
    showSignIn(false);
    $("#app").hidden = false;
    render(data);
  } catch {
    note.textContent = "Could not reach the account service.";
    note.hidden = false;
  }
}

async function boot() {
  try {
    const response = await fetch("/api/waitlist/status", { credentials: "same-origin" });
    const status = await response.json();
    profile = status.profile ?? null;
  } catch {
    profile = null;
  }
  paintAccount();
  if (!profile) {
    $("#app").hidden = true;
    showSignIn(true);
    return;
  }
  showSignIn(false);
  await load();
}

$("#google").addEventListener("click", async () => {
  const button = $("#google");
  button.disabled = true;
  button.textContent = "Opening Google…";
  const note = $("#note");
  try {
    const response = await fetch("/api/waitlist/google", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "onboarding", next: "/admin" }),
    });
    if (!response.ok) throw new Error("signin");
    const body = await response.json();
    if (body.url) {
      location.assign(body.url);
      return;
    }
    if (body.authenticated) {
      location.reload();
      return;
    }
    throw new Error("signin");
  } catch {
    button.disabled = false;
    button.textContent = "Sign in with Google";
    note.textContent = "Could not open Google sign-in. Try again.";
    note.hidden = false;
  }
});

void boot();
