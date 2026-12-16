/* Picks the host integration for where the plugin is running:
 *   CEP extension (Premiere before 25.6, and later)  → cep/*.js: ExtendScript bridge, Node files and network
 *   UXP plugin (Premiere 25.6+)                      → lib/host.js, lib/io-uxp.js, lib/premiere.js
 * Modules load on first use, because the UXP entry points must be registered before anything slow. */

const isCep = typeof window !== "undefined" && !!window.__adobe_cep__;
const cache = {};
const pick = (name, load) => (name in cache ? cache[name] : (cache[name] = load()));

module.exports = {
  isCep,
  get host() { return pick("host", () => (isCep ? require("../cep/host.js") : require("./host.js"))); },
  get io() { return pick("io", () => (isCep ? require("../cep/io.js") : require("./io-uxp.js"))); },
  get premiere() { return pick("premiere", () => (isCep ? require("../cep/premiere.js") : require("./premiere.js"))); },
};
