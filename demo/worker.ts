import dolt, { Integrator, Store, Watcher, type Delta } from "../src";
import { initial, isValid, KEYS, table } from "./table";

export { DeltaShard, KeyShard } from "../src";

class TableWatcher extends Watcher {
  protected override schema = table;
}
// Same name as the class it extends, so this can be deployed over a bare dolt Worker.
export { TableWatcher as Watcher };

/**
 * The page is served from public/, and /db/<name>/watch by dolt itself. This adds:
 *
 *   GET  /db/<name>/read?key=...   values of keys, from one consistent cut
 *   GET  /db/<name>/pending        deltas nothing has needed yet
 *   POST /db/<name>/append         {id, type, body, after}, safe to repeat
 *   POST /db/<name>/outcome        {id}, seals the delta if it has to
 *
 * There is no authentication. Anyone who can reach it can play at any table.
 */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const [, db, action] = url.pathname.match(/^\/db\/([^/]+)\/(\w+)$/) ?? [];
    if (!db || !action) return new Response("Not found", { status: 404 });
    const store = new Store(env, decodeURIComponent(db));
    const integrator = new Integrator(store, table);

    switch (`${request.method} ${action}`) {
      case "GET read": {
        const keys = url.searchParams.getAll("key");
        if (!keys.every((key) => KEYS.includes(key))) return badRequest("Unknown key");
        const { values, asOf } = await integrator.read(keys);
        return Response.json({
          values: Object.fromEntries([...values].map(([key, value]) => [key, value ?? initial(key)])),
          deltas: (await Promise.all(asOf.map((id) => store.getDelta(id)))).map(describe),
        });
      }
      case "GET pending":
        return Response.json((await store.pending()).map(describe));
      case "POST append": {
        const { id, type, body, after = [] } = await json(request);
        if (typeof id !== "string" || !isValid(type, body) || !isIds(after)) {
          return badRequest("Not a delta this table knows");
        }
        await integrator.append({ id, type: type as string, body, after });
        return Response.json(describe(await store.getDelta(id)));
      }
      case "POST outcome": {
        const { id } = await json(request);
        if (typeof id !== "string") return badRequest("Expected an id");
        await integrator.outcome(id);
        return Response.json(describe(await store.getDelta(id)));
      }
      default:
        return dolt.fetch(request, env);
    }
  },
} satisfies ExportedHandler<Env>;

function describe({ id, type, body, sealed }: Delta) {
  return { id, type, body, result: sealed?.result ?? null };
}

function isIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((id) => typeof id === "string");
}

function badRequest(why: string): Response {
  return new Response(why, { status: 400 });
}

async function json(request: Request): Promise<Record<string, unknown>> {
  const value = await request.json().catch(() => null);
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}
