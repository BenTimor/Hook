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

const calendarDay = new Intl.DateTimeFormat("en-US", {
  year: "numeric", month: "short", day: "numeric", timeZone: "UTC",
});
const calendarMonth = new Intl.DateTimeFormat("en-US", {
  year: "numeric", month: "long", timeZone: "UTC",
});
const activationPercent = new Intl.NumberFormat("en-US", {
  style: "percent", maximumFractionDigits: 1,
});
let providerActivation = null;

function providerPeriodLabel(period, view) {
  const start = new Date(period.start);
  if (view === "monthly") return calendarMonth.format(start);
  if (view === "weekly") {
    const lastDay = new Date(Date.parse(period.end) - 1);
    return calendarDay.formatRange(start, lastDay);
  }
  return calendarDay.format(start);
}

function activationRate(rate) {
  return rate === null ? "—" : activationPercent.format(rate);
}

function weeklyActivationStatus(period, target) {
  const { rate } = period.accounts;
  if (rate === null) return "No eligible accounts";
  if (period.inProgress) return rate >= target ? "At goal so far" : "Below goal so far";
  return rate >= target ? "Met" : "Missed";
}

const PROVIDER_FAILURE_LABELS = {
  auth: "API key or access refused",
  unreachable: "Provider unreachable",
  http: "Provider returned an HTTP error",
  bad_response: "No usable model list",
  invalid_configuration: "Invalid connection details",
  save_failed: "Could not save the provider",
  unknown: "Reason unavailable",
};

function renderWeeklyProviderFunnel(accounts, funnel) {
  if (!funnel) return;
  const stages = [
    ["Eligible accounts", accounts.eligible],
    ["Reached provider setup", funnel.reached],
    ["Attempted to connect", funnel.attempted],
    ["Hit a connection error", funnel.failed],
    ["Connected a first provider", accounts.connected],
  ];
  $("#provider-funnel-stages").replaceChildren(table(
    [{ label: "Stage" }, { label: "Accounts", num: true }, { label: "% of eligible", num: true }],
    stages.map(([label, count]) => [label, fmt(count), activationRate(accounts.eligible ? count / accounts.eligible : null)]),
  ));
  const errors = $("#provider-funnel-errors");
  if (funnel.failureReasons.length) {
    errors.replaceChildren(table(
      [{ label: "Error reason" }, { label: "Accounts", num: true }, { label: "Still unconnected", num: true }],
      funnel.failureReasons.map(({ reason, accounts, unconnected }) => [
        PROVIDER_FAILURE_LABELS[reason] ?? PROVIDER_FAILURE_LABELS.unknown, fmt(accounts), fmt(unconnected),
      ]),
    ));
  } else {
    errors.replaceChildren(el("p", { class: "hint", text: "No connection errors reported this week." }));
  }
  $("#provider-activation-funnel").hidden = false;
}

function renderProviderActivation() {
  if (!providerActivation) return;
  const { views, weeklyTarget } = providerActivation;
  const currentWeek = views.weekly[0];
  const { accounts } = currentWeek;
  $("#provider-activation-kpi").replaceChildren(
    tile(
      `${providerPeriodLabel(currentWeek, "weekly")} · Week in progress`,
      activationRate(accounts.rate),
      `${fmt(accounts.connected)} of ${fmt(accounts.eligible)} eligible accounts connected · ${weeklyActivationStatus(currentWeek, weeklyTarget)}`,
    ),
    tile("Weekly goal", activationRate(weeklyTarget), "First personal provider connections"),
  );
  renderWeeklyProviderFunnel(accounts, providerActivation.weeklyFunnel);

  const view = $("#provider-activation-view").value;
  const columns = [
    { label: "Period" },
    { label: "Eligible accounts", num: true },
    { label: "Connected", num: true },
    { label: "Rate", num: true },
  ];
  if (view === "weekly") columns.push({ label: "Weekly goal" });
  columns.push({ label: "Anonymous installs", num: true });
  $("#provider-activation-history").replaceChildren(table(columns, views[view].map((period) => {
    const { accounts, anonymous } = period;
    const label = providerPeriodLabel(period, view);
    const row = [
      period.inProgress ? `${label} · In progress` : label,
      fmt(accounts.eligible),
      fmt(accounts.connected),
      activationRate(accounts.rate),
    ];
    if (view === "weekly") row.push(weeklyActivationStatus(period, weeklyTarget));
    row.push(`${fmt(anonymous.connected)} / ${fmt(anonymous.eligible)} · ${activationRate(anonymous.rate)}`);
    return row;
  })));
}

async function loadProviderActivation() {
  try {
    const response = await fetch("/api/admin/provider-activation", { credentials: "same-origin" });
    if (!response.ok) throw new Error("provider activation");
    providerActivation = await response.json();
    renderProviderActivation();
  } catch {
    $("#provider-activation-history").textContent = "Could not load provider connections.";
  }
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

const EVENT_LABELS = {
  app_opened: "Opened the app",
  app_resumed: "Came back to the app",
  sign_in_started: "Sign-in started",
  sign_in_finished: "Signed in",
  sign_in_failed: "Sign-in failed",
  local_chosen: "Chose local mode (no account)",
  local_signed_in: "Local mode → signed in",
  onboarding_step: "Onboarding step",
  byok_saved: "Saved a personal endpoint",
  byok_removed: "Removed a personal endpoint",
  byok_setup_opened: "Opened provider setup",
  byok_connect_started: "Attempted to connect a provider",
  byok_connect_failed: "Personal endpoint failed to connect",
  byok_turn: "Personal endpoint answered a turn",
  byok_models_loaded: "Loaded personal endpoint models",
  model_chosen: "Chose a chat model",
  thinking_chosen: "Chose a thinking level",
  sync_enabled: "Turned sync on",
  sync_disabled: "Turned sync off",
  turn_refused: "A turn was refused",
  turn_replied: "A turn was answered",
};

const eventLabel = (kind) => EVENT_LABELS[kind] ?? String(kind ?? "—");

function usd(micros) {
  const value = Number(micros || 0) / 1e6;
  return `${value > 0 ? "+" : ""}$${value.toFixed(2)}`;
}

function personButton(subject, who) {
  const button = el("button", { class: "link", type: "button", text: who });
  button.addEventListener("click", () => void openUser(subject));
  return button;
}

function timelineText(item) {
  switch (item.kind) {
    case "signup":
      return `Signed up on the ${item.plan} plan`;
    case "event":
      return `${eventLabel(item.event)}${item.detail ? ` (${item.detail})` : ""} · ${text(item.product)}${item.appVersion ? ` ${item.appVersion}` : ""}`;
    case "device":
      return `Device: ${item.name} · ${text(item.product)} ${text(item.platform)} ${text(item.appVersion)}`;
    case "chat":
      return `Chat updated: ${item.title} · ${fmt(item.messages)} messages`;
    case "credit":
      return `Credit movement ${usd(item.deltaMicros)}${item.note ? ` · ${item.note}` : ""}`;
    case "provider":
      return `Personal endpoint: ${item.name || "(unnamed)"}${item.model ? ` · ${item.model}` : ""}`;
    default:
      return String(item.kind ?? "—");
  }
}

function feedText(item) {
  switch (item.kind) {
    case "signup":
      return `Signed up · ${item.plan} plan`;
    case "device":
      return `New device: ${item.name} · ${text(item.product)} ${text(item.platform)} ${text(item.appVersion)}`;
    case "usage":
      return `${fmt(item.requests)} model request${Number(item.requests) === 1 ? "" : "s"} · ${fmt(item.promptTokens)} in / ${fmt(item.completionTokens)} out (${item.day})`;
    case "credit":
      return `Credit movement ${usd(item.deltaMicros)}${item.note ? ` · ${item.note}` : ""}`;
    case "report":
      return `Reported AI output · ${item.reason} · ${item.status}`;
    default:
      return `${eventLabel(item.event)}${item.detail ? ` (${item.detail})` : ""} · ${text(item.product)}${item.appVersion ? ` ${item.appVersion}` : ""}`;
  }
}

function renderLately(data) {
  const box = $("#lately");
  if (!data.items.length) {
    box.replaceChildren(el("p", { class: "empty", text: "Nothing in this window." }));
    return;
  }
  box.replaceChildren(
    el(
      "ul",
      { class: "feed" },
      data.items.map((item) =>
        el("li", {}, [
          el("span", { class: "when", text: when(item.at) }),
          el("span", { class: "who" }, [personButton(item.subject, item.who)]),
          el("span", { class: "what", text: feedText(item) }),
        ]),
      ),
    ),
  );
}

function renderUsers(data) {
  const box = $("#users");
  const table_ = table(
    [
      { label: "Email" },
      { label: "Name" },
      { label: "Plan" },
      { label: "Joined" },
      { label: "Last active" },
      { label: "Devices", num: true },
      { label: "Chats", num: true },
      { label: "Requests", num: true },
      { label: "Events", num: true },
    ],
    data.users.map((user) => [
      `${user.email}${user.isOwner ? " (owner)" : ""}`,
      text(user.name),
      user.plan,
      when(user.joinedAt),
      when(user.lastActive),
      fmt(user.devices),
      fmt(user.chats),
      fmt(user.requests),
      fmt(user.events),
    ]),
  );
  const rows = Array.from(table_.querySelectorAll("tbody tr"));
  rows.forEach((row, index) => {
    const user = data.users[index];
    if (!user) return;
    row.classList.add("clickable");
    row.title = "Open this person's journey";
    row.addEventListener("click", () => void openUser(user.subject));
  });
  box.replaceChildren(table_);
}

function detailTile(label, value, sub) {
  return tile(label, value, sub);
}

let detailSubject = null;

function closeUser() {
  detailSubject = null;
  const box = $("#user-detail");
  box.hidden = true;
  box.replaceChildren();
}

async function openUser(subject) {
  const box = $("#user-detail");
  detailSubject = subject;
  box.hidden = false;
  box.replaceChildren(el("p", { class: "empty", text: "Loading…" }));
  box.scrollIntoView({ block: "nearest" });
  let data;
  try {
    const response = await fetch(
      `/api/admin/user?subject=${encodeURIComponent(subject)}`,
      { credentials: "same-origin" },
    );
    if (!response.ok) throw new Error("bad status");
    data = await response.json();
  } catch {
    if (detailSubject === subject) {
      box.replaceChildren(el("p", { class: "empty", text: "Could not load this account." }));
    }
    return;
  }
  if (detailSubject !== subject) return;
  box.replaceChildren(renderUserDetail(data));
}

function renderUserDetail(data) {
  const user = data.user;
  const close = el("button", { class: "button ghost", type: "button", text: "Close" });
  close.addEventListener("click", closeUser);
  const head = el("div", { class: "detail-head" }, [
    el("div", {}, [
      el("h3", { text: `${user.email}${user.name ? ` · ${user.name}` : ""}` }),
      el(
        "div",
        {
          class: "hint",
          text: `${user.plan} plan${user.isOwner ? " · owner" : ""} · joined ${when(user.joinedAt)} · last active ${when(user.lastActive)} · onboarding ${text(user.onboardingStep)}${user.onboardedAt ? " (completed " + when(user.onboardedAt) + ")" : ""}`,
        },
      ),
    ]),
    close,
  ]);

  const tiles = el("div", { class: "tiles detail-tiles" }, [
    detailTile("Devices", fmt(user.devices), user.devices ? (data.devices.slice(0, 3).map((d) => d.name).join(", ")) : "never installed"),
    detailTile("Chats synced", fmt(user.chats), user.chats ? `last ${when(data.chats[0]?.updatedAt)}` : "none"),
    detailTile("Model requests", fmt(user.requests), user.requests ? `${fmt(user.inputTokens)} in / ${fmt(user.outputTokens)} out` : "none"),
    detailTile("Personal endpoints", fmt(user.providers), user.providers ? "own provider" : "none"),
    detailTile("Credits", usd(user.creditsMicros), "balance"),
  ]);

  const timeline = el("ol", { class: "timeline" },
    data.timeline.length
      ? data.timeline.map((item) =>
          el("li", {}, [
            el("span", { class: "when", text: when(item.at) }),
            el("span", { class: "what", text: timelineText(item) }),
          ]),
        )
      : [el("li", { class: "empty", text: "No activity yet." })],
  );

  const devicesTable = table(
    [
      { label: "Device" },
      { label: "Product" },
      { label: "Platform" },
      { label: "App" },
      { label: "First seen" },
      { label: "Last seen" },
    ],
    data.devices.map((d) => [
      d.name,
      text(d.product),
      `${text(d.platform)} ${d.arch ? `(${d.arch})` : ""}`,
      text(d.appVersion),
      when(d.createdAt),
      when(d.lastSeenAt),
    ]),
  );

  const providers = data.providers.length
    ? table(
        [{ label: "Endpoint" }, { label: "Model" }, { label: "Models", num: true }, { label: "Updated" }],
        data.providers.map((p) => [text(p.name), text(p.model), fmt(p.models), when(p.updatedAt)]),
      )
    : el("p", { class: "empty", text: "No personal endpoint." });

  const usageByModel = data.usage.byModel.length
    ? table(
        [
          { label: "Model" },
          { label: "Requests", num: true },
          { label: "Input tokens", num: true },
          { label: "Output tokens", num: true },
          { label: "Last" },
        ],
        data.usage.byModel.map((m) => [m.model, fmt(m.requests), fmt(m.promptTokens), fmt(m.completionTokens), when(m.last)]),
      )
    : el("p", { class: "empty", text: "No model requests." });

  const usageByDay = data.usage.byDay.length
    ? table(
        [
          { label: "Day" },
          { label: "Requests", num: true },
          { label: "Input tokens", num: true },
          { label: "Output tokens", num: true },
        ],
        data.usage.byDay.map((d) => [d.day, fmt(d.requests), fmt(d.promptTokens), fmt(d.completionTokens)]),
      )
    : el("p", { class: "empty", text: "No requests in the last 30 days." });

  const chats = data.chats.length
    ? table(
        [{ label: "Chat" }, { label: "Messages", num: true }, { label: "Updated" }],
        data.chats.map((c) => [c.title, fmt(c.messages), when(c.updatedAt)]),
      )
    : el("p", { class: "empty", text: "No synced chats." });

  const events = data.clientEvents.length
    ? table(
        [
          { label: "When" },
          { label: "Event" },
          { label: "Detail" },
          { label: "Product" },
          { label: "App" },
        ],
        data.clientEvents.map((e) => [when(e.createdAt), eventLabel(e.kind), text(e.detail), text(e.product), text(e.appVersion)]),
      )
    : el("p", { class: "empty", text: "No client events." });

  const ledger = data.ledger.length
    ? table(
        [{ label: "When" }, { label: "Amount", num: true }, { label: "Kind" }, { label: "Note" }],
        data.ledger.map((l) => [when(l.createdAt), usd(l.deltaMicros), l.kind, text(l.note)]),
      )
    : el("p", { class: "empty", text: "No credit movements." });

  return el("div", { class: "detail" }, [
    head,
    tiles,
    el("h4", { text: "Journey" }),
    timeline,
    el("div", { class: "two" }, [
      el("div", {}, [el("h4", { text: "Devices" }), devicesTable]),
      el("div", {}, [el("h4", { text: "Personal endpoints" }), providers]),
    ]),
    el("div", { class: "two" }, [
      el("div", {}, [el("h4", { text: "Usage by model" }), usageByModel]),
      el("div", {}, [el("h4", { text: "Usage by day (30 days)" }), usageByDay]),
    ]),
    el("h4", { text: "Chats" }),
    chats,
    el("h4", { text: "Client events" }),
    events,
    el("h4", { text: "Credit ledger" }),
    ledger,
  ]);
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

const exclusionInput = $("#analytics-exclusion-emails");
let savedExclusions = new Set();

function renderExclusions(emails) {
  savedExclusions = new Set(emails.map((email) => email.toLowerCase()));
  exclusionInput.value = emails.join("\n");
}

async function saveExclusions() {
  const controls = $("#analytics-exclusions-controls");
  if (controls.disabled) return;
  const emails = new Set(exclusionInput.value.split(/[,\n]/).map((email) => email.trim().toLowerCase()).filter(Boolean));
  const exclude = [...emails].filter((email) => !savedExclusions.has(email));
  const include = [...savedExclusions].filter((email) => !emails.has(email));
  const status = $("#analytics-exclusions-status");
  if (!exclude.length && !include.length) {
    status.textContent = "No changes to save.";
    return;
  }
  controls.disabled = true;
  status.textContent = "Saving…";
  try {
    const response = await fetch("/api/admin/analytics-exclusions", {
      method: "PUT",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ exclude, include }),
    });
    const data = await response.json();
    if (!response.ok) {
      status.textContent = data?.error?.message ?? "Could not save exclusions. Try again.";
      return;
    }
    renderExclusions(data.excludedEmails);
    closeUser();
    await load();
    status.textContent = "Exclusions saved.";
  } catch {
    status.textContent = "Could not save exclusions. Try again.";
  } finally {
    controls.disabled = false;
    exclusionInput.focus();
  }
}

$("#analytics-exclusions-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void saveExclusions();
});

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
    renderExclusions(data.excludedEmails ?? []);
    await Promise.all([loadProviderActivation(), loadUsers(), loadLately()]);
  } catch {
    note.textContent = "Could not reach the account service.";
    note.hidden = false;
    $("#app").hidden = true;
  }
}

async function loadUsers() {
  const response = await fetch("/api/admin/users", { credentials: "same-origin" });
  if (!response.ok) throw new Error("users");
  renderUsers(await response.json());
}

let latelyRequest = 0;
async function loadLately() {
  const request = ++latelyRequest;
  try {
    const hours = $("#lately-hours").value;
    const response = await fetch(`/api/admin/lately?hours=${encodeURIComponent(hours)}`, {
      credentials: "same-origin",
    });
    if (!response.ok) throw new Error("lately");
    const data = await response.json();
    if (request === latelyRequest) renderLately(data);
  } catch {
    if (request === latelyRequest) $("#lately").textContent = "Could not load recent activity.";
  }
}

$("#lately-hours").addEventListener("change", () => void loadLately());
$("#provider-activation-view").addEventListener("change", renderProviderActivation);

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
  $("#analytics-exclusions-controls").disabled = false;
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
