#!/usr/bin/env node
import { runIoClean } from '../.harness/src/maintenance/io-clean.mjs';

try { runIoClean(process.argv.slice(2)); } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
