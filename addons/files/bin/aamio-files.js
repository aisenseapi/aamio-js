#!/usr/bin/env node
// aamio-files: send one small file to a confirmed aamio partner, or take one after your own yes or a rule you wrote.
// aamio-files --help says how.
import { main } from "../src/transfer.js";

process.exitCode = await main(process.argv.slice(2));
