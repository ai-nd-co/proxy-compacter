// Loaded into the proxy with --import: every background rename waits, as on a busy disk (a synchronous one does not).
import fs from 'node:fs';

const rename = fs.promises.rename;
const wait = Number(process.env.TEST_RENAME_DELAY_MS) || 0;
fs.promises.rename = async (...a) => { await new Promise((r) => setTimeout(r, wait)); return rename(...a); };
