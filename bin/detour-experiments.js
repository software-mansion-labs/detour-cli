#!/usr/bin/env node
"use strict";

async function run() {
  const { main } = require("../dist/cli/index.js");
  await main(process.argv.slice(2));
}

run().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
});
