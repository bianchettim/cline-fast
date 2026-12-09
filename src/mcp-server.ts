import { runClineFastCli } from "./cli-runner.js";
import {
  createClineFastServer,
  parseMcpServerCliArgs,
  printMcpServerHelp,
} from "./mcp-server-core.js";
import { terminateActiveChildren } from "./utils/exec-utils.js";

export {
  ALL_MCP_TOOLS,
  createClineFastServer,
  parseMcpServerCliArgs,
  printMcpServerHelp,
  type ClineFastMcpToolName,
  type ClineFastServerOptions,
} from "./mcp-server-core.js";

function main(): void {
  if (process.argv[2] === "--cli") {
    void runClineFastCli(process.argv.slice(3))
      .then((code) => {
        process.exitCode = code;
      })
      .catch((err) => {
        process.stderr.write(
          `Error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        process.exitCode = 1;
      });
    return;
  }

  const cliParsed = parseMcpServerCliArgs(process.argv.slice(2), process.env);
  if (!cliParsed.ok) {
    process.stderr.write(`Error: ${cliParsed.error}\n`);
    process.exitCode = 1;
    return;
  }
  if (cliParsed.help) {
    printMcpServerHelp();
    return;
  }

  const server = createClineFastServer({
    profile: cliParsed.profile,
    contextProfile: cliParsed.contextProfile,
    toolProfile: cliParsed.toolProfile,
    schemaCompat: cliParsed.schemaCompat,
    maxBytes: cliParsed.maxBytes,
    codeMode: cliParsed.codeMode,
    tools: cliParsed.tools,
  });
  let flushing = false;
  const exitImmediately = () => {
    terminateActiveChildren();
    process.exit(0);
  };
  const flushAndExit = () => {
    if (flushing) return;
    flushing = true;
    const failsafe = setTimeout(() => {
      terminateActiveChildren();
      process.exit(0);
    }, 150);
    failsafe.unref();
    try {
      process.stdout.end(() => {
        terminateActiveChildren();
        process.exit(0);
      });
    } catch {
      terminateActiveChildren();
      process.exit(0);
    }
  };
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (
      flushing ||
      err.code === "EPIPE" ||
      err.code === "EOF" ||
      err.code === "ECONNRESET" ||
      err.code === "ERR_STREAM_DESTROYED" ||
      err.code === "ERR_STREAM_WRITE_AFTER_END"
    ) {
      exitImmediately();
    }
  });
  process.on("SIGINT", exitImmediately);
  process.on("SIGTERM", exitImmediately);
  if (process.platform === "win32") {
    process.on("SIGBREAK", exitImmediately);
  }
  server.listen(process.stdin, process.stdout, flushAndExit);
}

main();
