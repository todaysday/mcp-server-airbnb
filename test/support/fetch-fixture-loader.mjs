const fixtureModule = new URL("./fetch-fixtures.mjs", import.meta.url).href;

export function resolve(specifier, context, nextResolve) {
  // The fixture module imports node-fetch's real Response/Headers classes, but
  // every application import receives its deterministic, network-free fetch.
  if (specifier === "node-fetch" && context.parentURL !== fixtureModule) {
    return { url: fixtureModule, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
