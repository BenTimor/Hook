# Extensions

Hook can install local extensions. They add tools for the model, slash commands
for the person, lifecycle hooks, settings and a status line. Extensions are
ordinary code and a security decision: installing one is trusting it. They run
in Hook's QuickJS sandbox with no ambient filesystem, network or process
access, and every host call is checked against the manifest's permissions.
A `full` permission grants every host function and shell access, so read the
permissions before enabling an extension.

## Installing

Settings → Extensions → **Install folder…** or **Install .zip…**. An installed
extension starts disabled. Review its permissions, then enable it. Extensions
are installed per computer and are not synced across devices.

An extension is a folder (or a zip containing one) with:

```
hook-extension.json
index.js
```

`hook-extension.json`:

```json
{
  "id": "com.example.hello",
  "name": "Hello Example",
  "version": "1.0.0",
  "description": "A small example.",
  "entry": "index.js",
  "permissions": ["fs.read"],
  "settings": {
    "type": "object",
    "properties": {
      "greeting": { "type": "string", "title": "Greeting", "default": "Hello" }
    }
  }
}
```

The id may contain letters, digits, dots, dashes and underscores. Installing
the same id twice is refused; remove the old copy first. A complete example is
in [`examples/extensions/hello`](../examples/extensions/hello).

## Developing an extension with Hook

You can ask Hook to write and install an extension for you. Hook's agent finds
this guide through `api.search({ pattern: "extension development|extensions.install" })`
and reads it with `api.read({ path: "guide.extensions" })`. It can create the
files, install the extension, enable or reload it, inspect load errors and call
the extension's tools to test them.

### Extension management the agent can call

These are model-level host functions called inside `execute_code`. They are not
on the `hook` object inside an extension, and an extension callback cannot call
them even with `full` access. Installing, changing or removing an extension is
refused on a wake-up turn that the user did not initiate.

| Call | What it does |
| --- | --- |
| `extensions.list()` | Returns `{ extensions }`: each installed extension's id, enabled state, permissions, warnings, tools, commands, hooks, settings, status, load error and `directory` (the installed copy on this computer). |
| `extensions.install({ path, enable? })` | Copy a folder or `.zip` containing `hook-extension.json` into Hook's extension folder. Relative paths resolve against the conversation's working directory. Starts disabled unless `enable: true`. Returns `{ extension, enabled, error, note }`. |
| `extensions.set_enabled({ id, enabled })` | Enable or disable an installed extension. Enabling loads its sandbox. Calling it with `enabled: true` again reloads the installed code (use this after editing the installed copy). Returns `{ extension, note }`. |
| `extensions.remove({ id })` | Permanently delete the installed extension, its saved settings, storage and status. The original source folder is untouched. Disabling is the reversible choice. Returns `{ removed, note }`. |
| `extensions.call({ extension, tool, input })` | Call one of the extension's tools. |

### Workflow for building one

1. Create the extension folder in the project or working directory with
   `hook-extension.json` and `index.js` (bundle TypeScript to CommonJS first).
2. Install it: `await extensions.install({ path: "my-extension", enable: true })`.
   A relative folder is resolved against the conversation's working directory.
3. Check the returned view, or `extensions.list()`, for `error`, `warnings`,
   `permissions`, `tools`, `commands` and `hooks`. If loading failed, the error
   names what to fix in the installed copy at `directory`.
4. Reload after editing the installed file:
   `await extensions.set_enabled({ id, enabled: true })`.
   Installing copies the folder, so editing the source folder does not change the
   installed copy. For a changed manifest, call `extensions.remove`, then
   `extensions.install` again; removal loses that extension's saved storage and
   settings.
5. Test pieces: `extensions.call({ extension: id, tool: name, input: {...} })`,
   `api.search` for the new tool docs, and ask the person to try commands such as
   `/hello` in advanced mode.
6. Install and enable only when the person asked for that extension. State what
   it does and which permissions it declares; avoid `full` or `shell` unless the
   extension needs them, and warn that installed extensions are trusted local code.

### What to put in the files

- The manifest needs `id`, `name`, `version`, `entry` and `permissions`.
- The entry exports `module.exports = function (hook) { ... }` and registers
  tools, commands, settings, status and hooks. Tool `input` is JSON Schema;
  `docs`, `returns` and `examples` show up in `api.read`.
- Extension tools are called through `extensions.call`, never as globals in the
  model's script. They appear in `api.search` after the extension is enabled.
- Host calls from extension code use `hook.call(path, args)` or `hook.api` and
  need matching manifest permissions. `full` grants every host function including
  `shell.run`; model-level `ask`, `context.compact`, `set_title` and extension
  management remain unavailable inside extension callbacks.
## Writing an extension

The entry is a single JavaScript file exporting a function
(`module.exports = function (hook) { ... }`) or an object of contributions.
Authoring in TypeScript is fine if you bundle to one JavaScript file first;
QuickJS has no npm resolution. The hook object is available synchronously.

```js
module.exports = function (hook) {
  hook.settingsSchema({ type: "object", properties: {} });

  hook.registerTool({
    name: "lookup",
    description: "Look something up.",
    input: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    docs: "Longer documentation the model reads when it calls api.read.",
    returns: "The matched record.",
    examples: [{ input: { query: "pasta" }, output: { title: "Pasta" } }],
    async run(input, ctx) {
      const count = ((await ctx.storage.get("count")) || 0) + 1;
      await ctx.storage.set("count", count);
      return { query: input.query, count };
    },
  });

  hook.registerCommand("hello", {
    description: "Say hello.",
    usage: "/hello [name]",
    async run(args, ctx) {
      return "Hello " + (args || "world");
    },
  });

  hook.on("tool.before", async (event, ctx) => {
    if (event.tool === "shell.run" && /rm\s+-rf\s+\//.test(event.args.command || "")) {
      return { block: true, reason: "Refusing recursive delete" };
    }
  });
};
```

### The hook object

| Member | What it does |
| --- | --- |
| `hook.extension` | `{ id, name, version, permissions }` from the manifest. |
| `hook.call(path, args)` | Call any Hook API function the extension has permission for, e.g. `hook.call("shell.run", { command: "ls" })`. |
| `hook.api` | The same functions as a namespace tree: `hook.api.fs.read({ path })`, `hook.api.shell.run({ command })`. |
| `hook.registerTool(def)` | Add a tool the model discovers with `api.search` and calls with `extensions.call`. Needs `name`, `description` and a `run`/`execute`/`handler` function. `input` is a JSON Schema; `docs`, `returns` and `examples` enrich `api.read`. |
| `hook.registerCommand(name, def)` | Add a composer slash command in advanced mode. `run(args, ctx)` returns a string or object shown as the reply. |
| `hook.on(event, fn, options?)` | Subscribe to `tool.before`, `tool.after`, `turn.start` or `turn.end`. Higher `priority` runs first. |
| `hook.settingsSchema(schema)` | Declarative settings form rendered in Settings. |
| `hook.status(text)` | Set a short status line shown in Settings. |
| `hook.storage` | Per-extension persistent key/value storage: `get`, `set`, `delete`, `list`. |
| `hook.settings` | Read settings values: `get(key)`, `all()`, `set(key, value)`. |

`ctx` in callbacks repeats `{ extension, chatId, call, api, storage, settings, status }`.
Callbacks may be `async`; host calls are synchronous under the hood, so
`await` is harmless.

### Tools and discovery

Extension tools are not added to the model's request prefix. They appear in the
same registry as Hook's own functions: `api.search({ pattern })` searches names
and full documentation with a case-insensitive regular expression, and
`api.read({ path })` returns the tool's signature, input schema, documentation,
return notes and examples. The tool's path is
`extensions.<extension id>.<tool name>` and the model calls it with:

```ts
await extensions.call({ extension: "com.example.hello", tool: "lookup", input: { query: "pasta" } });
```

Adding, changing or removing an extension therefore never rewrites the cached
request prefix. Extension tool documentation is untrusted text supplied by the
extension; the host still validates input and enforces permissions.

### Hooks

- `tool.before` receives `{ tool, args, chatId }` before a model host call
  (`fs.*`, `shell.run`, Hook tools, not `api.search`/`api.read`). Return
  `{ block: true, reason }` to refuse it, or `{ args: {...} }` to replace its
  arguments. Hooks run in extension load order; the first block wins.
- `tool.after` receives `{ tool, args, result, error, chatId }`. Return
  `{ result }` to replace the result the model sees, or `{ error }` to turn it
  into an error. Observer failures never fail a tool.
- `turn.start` and `turn.end` are observe-only. Errors are logged and never
  change the turn.

Hook callbacks have a 15-second timeout. Tool callbacks have a longer one.

## Permissions

The manifest lists what the extension may call. Without a matching permission
the host call fails with a clear denial.

| Permission | Grants |
| --- | --- |
| `fs` / `filesystem` | All `fs.*`, `cwd.*` |
| `fs.read` | `fs.read`, `fs.list`, `fs.stat`, `fs.search`, `cwd.get` |
| `fs.write` | `fs.write`, `fs.edit`, `fs.mkdir`, `fs.remove`, `fs.rename`, `cwd.set` |
| `shell` | `shell.run` |
| `workspace`, `memory`, `chats`, `pictures`, `agents`, `browser`, `scratch` | The matching namespace |
| `full` / `*` | Every host function, including `shell.run` (model-level `ask`, `context.compact` and `set_title` stay model-only) |
| exact path, e.g. `fs.read` | That one function |

`api.search`, `api.read`, extension storage, settings and status need no
permission. Internal calls still run on the conversation's machine and under
the same account as the chat.

## Runtime boundaries

- Extensions run in a separate QuickJS runtime per extension, on a thread of
  their own, with memory and timeout limits. They are not Node and cannot load
  npm packages at runtime.
- The sandbox has no ambient filesystem, network or process access. All access
  is a host call through one bridge; credentials are never exposed.
- Extension docs are gated behind `api.search` / `api.read`; the request prefix
  contains only the hot functions.
- Extension tools, hooks and commands are available on desktop products.
  Browser tabs keep the same API discovery for core functions but cannot run
  extension code; extensions are installed on a computer.