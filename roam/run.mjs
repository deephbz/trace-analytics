// The study command as the plugin's server starts it: a process of its own, because a plugin's server code may name
// only files of its own folder, and because reading months of logs must not load the server. It ends with its server:
// the server holds this process's input open, so the input's end means that the server is gone.
process.stdin.on("end", () => process.exit(1)).on("error", () => process.exit(1)).resume();
process.stdin.unref();
await import("../bin/trace-analytics.mjs");
