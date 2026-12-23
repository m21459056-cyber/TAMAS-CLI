#!/usr/bin/env node
const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  console.error(`TAMAS CLI requires Node.js 22 or newer (found ${process.versions.node}).`);
  process.exit(1);
}
const { main } = await import('./main.js');
await main(process.argv);
