#!/usr/bin/env node

import { startMcpServer } from "./mcp/server.js";
import { runCli } from "./cli/index.js";
import {
  parseGlobalOptions,
  createStorageEngine,
  createSyncRegistry,
  loadDefaultLocalOnly,
  getMcpHelpText,
} from "./bootstrap.js";

async function main() {
  const args = process.argv.slice(2);
  const { storagePath, configPath, filteredArgs } = parseGlobalOptions(args);
  const command = filteredArgs[0];

  if (
    command === "mcp" &&
    (filteredArgs.includes("--help") || filteredArgs.includes("-h"))
  ) {
    console.log(getMcpHelpText());
    process.exit(0);
  }

  const storage = createStorageEngine(storagePath, configPath);
  const { syncRegistry, syncConfig } = await createSyncRegistry(
    storage.getIdentifier(),
    configPath,
  );

  const defaultLocalOnly = loadDefaultLocalOnly(
    storage.getIdentifier(),
    configPath,
  );

  if (command === "mcp") {
    await startMcpServer(storage, syncRegistry, syncConfig, undefined, {
      defaultLocalOnly,
    });
  } else {
    await runCli(filteredArgs, {
      storage,
      syncRegistry,
      syncConfig,
      defaultLocalOnly,
    });
  }
}

main().catch((err) => {
  console.error("Error:", err);
  process.exit(1);
});
