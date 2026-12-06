// Interface the local dev servers bind to (issue #69): loopback unless
// TOOLBOX_HOST names another address. An empty or whitespace value is
// "unset", because Node's listen() treats an empty host as all
// interfaces, which would put the seeded dev tokens on the LAN.
export function resolveDevHost(env) {
  return env?.TOOLBOX_HOST?.trim() || "127.0.0.1";
}
