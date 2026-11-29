import { GlobalRegistrator } from "@happy-dom/global-registrator";

/** The console's tests render React into a DOM: happy-dom's, registered as the globals before any test file loads. */
GlobalRegistrator.register({ url: "http://127.0.0.1/" });
