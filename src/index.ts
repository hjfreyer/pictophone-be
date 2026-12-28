export { DeltaShard } from "./delta-shard";
export { KeyShard } from "./key-shard";
export { Watcher } from "./watcher";
export { Store } from "./store";
export { Integrator, type Handler, type Schema, type Tx } from "./integrator";
export type * from "./types";

/**
 * GET /db/<name>/watch opens a websocket. Send {"watch": [keys]} or
 * {"unwatch": [keys]}. It answers {"key", "version"} for each watched key, once
 * straight away and then whenever the key changes.
 *
 * There is no authentication yet, so don't deploy this route as it stands.
 */
export default {
  async fetch(request, env) {
    const match = new URL(request.url).pathname.match(/^\/db\/([^/]+)\/watch$/);
    if (!match) return new Response("Not found", { status: 404 });
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected a websocket", { status: 426 });
    }
    const forwarded = new Request(request);
    forwarded.headers.set("X-Dolt-Db", decodeURIComponent(match[1]!));
    return env.WATCHERS.get(env.WATCHERS.newUniqueId()).fetch(forwarded);
  },
} satisfies ExportedHandler<Env>;
