# Your machines

Running code on another computer of the same account, and the folder picker a
controller may reach.

A signed-in account with cloud sync on can run a script on any computer
connected to the same account. Hook's desktop build is the host; Hook Workspace
and Hook on a phone run the same engine for their own conversations and
account-only code, but they are controllers, not machines another device can
name. They can send `code.run` to a host and stop a child there with
`agent.stop`. A sub-agent started inside a script sent to a host runs on that
host and syncs its own conversation. Hook Web is a controller too, and it also
puts a row of its own on the list — see **Hook Web** below.

- **A turn is never handed over by hand.** The composer used to offer another
  of the account's machines for the next message; it does not any more. A
  message a person writes starts its turn here, with no hidden `settings.json`
  value left to route it. The automatic take-over is untouched and is a
  different mechanism: when the machine holding a turn's lease stops renewing
  it (a locked phone, a quit, a crash), the relay offers the chat as
  `leaseExpired` and a host with this machine's copy takes it over — continuing
  an unfinished reply, or answering the message the dead machine never started
  — see [the relay protocol](relay-protocol.md). A turn the phone runs is
  mirrored to the chat's other devices while the lease is live, so the computer
  watching shows the same thinking and answer.
- **The list.** **Settings → Your machines** shows every machine Hook has seen:
  its editable name, platform, app version, whether it is online, and whether it
  accepts remote work. A machine appears while Hook is running on it; turning
  the last switch off stops it accepting commands without removing it.
- **Hook Web.** Hook in a browser tab is a controller, and a machine of its
  own on the list as well. A script that names another of the account's
  machines is sent that machine's `code.run` over the relay; one that names Hook
  Web runs in the tab, with the tab's account-only tools. The tab's project,
  folder and browser calls are forwarded to the machine that owns them, and one
  that names the tab itself gets a sentence saying so ("This machine has no
  browser to drive. Ask for a machine that runs Hook Browser."). The tab's row
  is named **Hook Web**, platform `web`, labelled **Browser tab**, with
  `can_host` false: no other device can run a script on it and no script can
  run coding agents on it. The row is there while a tab is open and gone when
  the last one closes; one browser profile is one device. Signed out, the tab's
  `machines.list` shows only itself.
- **Starting work.** The model calls `machines.list` and chooses: the machine
  the person named, the one this work ran on last, or the only one online. If
  none are on it says so and starts nothing; if several are possible it asks one
  short question with their names. `execute_code` names the machine for the
  whole script, even when there is only one, so the conversation records where
  each run happened. A sub-agent's `agents.spawn` runs on that same machine.
- **Work outside a project.** Not all work belongs in a project folder. The
  model walks a machine's directories with `folders.list` (directories only, one
  level per call, starred folders first) and passes the path to `cwd.set`, or to
  an `fs`/`shell` call in the script. The host resolves and validates the path;
  a folder that is not there is a sentence the agent can pass on. The folder is
  not account data beyond the transcript's directory tag.
- **Live.** A run on another machine publishes the same stream the local window
  draws: the answer, the code box, the status line. Close the laptop's window
  and the tray keeps Hook and its agents running; **Quit Hook** in the tray
  stops them. The phone can watch the same conversation and continue it by
  naming the same machine; a child's own turn stays on its host. The owner of a
  turn is the process running it, not the whole computer: Hook's window and
  Hook Browser's own host share one device id, so the lease names the process
  too — a message sent from one window is steered into the turn the other one
  runs, Stop from either reaches it, and the other window reads the turn as
  running elsewhere rather than starting a second engine.
- **Previews.** A preview served by a computer is opened through
  `<ticket>.preview.hookcode.io`, with the account service as the middleman. The
  machine dials out; nothing needs a forwarded port. The ticket is short-lived
  and only reaches the active preview for that conversation.
- **Reading a page.** A machine running Hook Browser can be read by a script
  that names it. `list_tabs`, `read_page` and `find_in_page` are ordinary
  functions inside `execute_code`; every tool names a tab by its short stable id
  from `list_tabs` (`t3`, not a strip position), with no implicit active tab.
  `screenshot_tab` captures that tab into the conversation as a picture the model
  can see; `wait_for_text` waits for text to appear or disappear;
  `browser_fill` replaces a field's whole content, `browser_type` types into
  it character by character, and `browser_upload` puts local files into a file
  input;
  `run_js` evaluates a script with the page helpers installed and
  `browser_cdp` sends one raw DevTools protocol command; `open_tab`,
  `show_tab`, `switch_tab`, `close_tab` and `navigate` are the strip, and
  `open_tab({ hidden: true })` opens a background tab outside it until
  `show_tab` reveals it. The machine with the browser answers
  (`docs/browser-host.md`, "Reading a page").
  `machines.list` marks the ones that can be read (`can_read_pages`). The browser
  is a controller, not a host, so `can_host` does not decide this: the relay lets
  the `browser.*` family target any device that advertises a browser. Only what
  a tool asked for crosses the relay — never a whole page — and slicing and
  searching happen on the machine that owns the tab.
- **Requirements.** Remote control needs a signed-in account and cloud sync
  on. Every account has both; there is no plan to buy. An account with the
  switch off can still run local code and cannot reach another machine.
- **Sub-agents.** A conversation can start a child on its own machine with
  `agents.spawn` inside `execute_code`; to start one on a PC while the parent is
  on a phone, send that `agents.spawn` inside a `code.run` to the PC. The child
  appears in the tree on every device; its host does not wake the parent's copy
  on another machine (`parent_owned = false`), so `agents.wait` in the remote
  script is how the caller gets the result. Stop a child from another device
  with `agent.stop`.

---

[Documentation](README.md) · [Hook](../README.md)
