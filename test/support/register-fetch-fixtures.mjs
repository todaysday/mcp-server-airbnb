import { register } from "node:module";

// Loaded only by the integration test's child process. Production code has no
// mock transport flag or environment-based bypass.
register("./fetch-fixture-loader.mjs", import.meta.url);
