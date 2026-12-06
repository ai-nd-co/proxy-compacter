#!/usr/bin/env node
// `proxy-compacter install | uninstall | start | stop | restart | status | doctor | run | env | wrap` (see src/cli.mjs)
import { main } from '../src/cli.mjs';

const code = await main(process.argv.slice(2));
if (typeof code === 'number') process.exitCode = code;
