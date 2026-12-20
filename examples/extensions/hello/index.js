// A small Hook extension. Bundle your own extension to one CommonJS file too.
module.exports = function (hook) {
  hook.registerTool({
    name: "greet",
    description: "Greet someone, and optionally report whether a file exists.",
    input: {
      type: "object",
      properties: {
        name: { type: "string", description: "Who to greet." },
        path: { type: "string", description: "Optional file to stat with fs.stat." }
      }
    },
    docs: "Uses the greeting setting. When path is given, calls fs.stat through the declared fs.read permission and includes the result.",
    returns: "{ greeting, count, stat? }",
    examples: [
      { input: { name: "Ben" }, output: { greeting: "Hello Ben", count: 1 } }
    ],
    async run(input, ctx) {
      const greeting = (await ctx.settings.get("greeting")) || "Hello";
      const count = ((await ctx.storage.get("count")) || 0) + 1;
      await ctx.storage.set("count", count);
      const result = { greeting: greeting + " " + (input.name || "world"), count: count };
      if (input.path) result.stat = await ctx.api.fs.stat({ path: input.path });
      return result;
    }
  });

  hook.registerCommand("hello", {
    description: "Say hello from the example extension.",
    usage: "/hello [name]",
    async run(args) {
      const greeting = (await hook.settings.get("greeting")) || "Hello";
      return greeting + " " + (args || "world");
    }
  });

  hook.on("tool.before", async (event) => {
    if (event.tool === "shell.run" && event.args && typeof event.args.command === "string" && event.args.command.includes("rm -rf /")) {
      return { block: true, reason: "Refusing recursive delete from the example extension" };
    }
  });

  hook.status("Hello example ready");
};