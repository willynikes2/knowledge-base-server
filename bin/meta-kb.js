#!/usr/bin/env node
import { startMeta } from '../src/meta/main.js';
startMeta().then(s => console.log(`[meta-kb] listening on ${JSON.stringify(s.address())}`)).catch(e => { console.error(`[meta-kb] ${e.message}`); process.exit(1); });
