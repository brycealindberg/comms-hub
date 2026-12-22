#!/usr/bin/env node
import { runCli } from "./cli.ts";

const controller = new AbortController();
const onSignal = (): void => {
  controller.abort();
};

process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

const exitCode = await runCli(process.argv.slice(2), {
  env: process.env,
  signal: controller.signal,
  io: {
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
    stdin: process.stdin,
  },
});

process.off("SIGINT", onSignal);
process.off("SIGTERM", onSignal);
process.exitCode = exitCode;
