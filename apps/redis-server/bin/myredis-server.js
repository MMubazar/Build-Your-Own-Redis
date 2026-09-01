#!/usr/bin/env node
import { main } from '../src/index.js';

// `main` resolves with an exit code rather than calling `process.exit` itself, so
// the same function is usable from tests without terminating the runner.
const code = await main();
if (code !== 0) process.exit(code);
