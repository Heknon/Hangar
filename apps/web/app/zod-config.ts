import { config } from "zod";

// The broker's CSP has no 'unsafe-eval'. Zod decides on its `new Function` fast path when a schema is
// built, so this must run before any schema module (imported first in main.tsx).
config({ jitless: true });
