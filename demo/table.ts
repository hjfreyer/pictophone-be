import type { Json, Key, Schema, Tx } from "../src";

// Dining philosophers. Each one can change which forks they want, a blocked one
// queues for their forks, and whoever frees a fork feeds the queue.
//
//   pN.state   "thinking", "hungry" or "eating"
//   pN.wants   the forks pN will pick up next time
//   pN.holds   the forks pN has
//   fN.holder  who has the fork, or null
//   fN.waiting who is queueing for it, first come first

const PHILOSOPHERS = ["p1", "p2", "p3", "p4", "p5"];
const FORKS = ["f1", "f2", "f3", "f4", "f5"];

export const KEYS: Key[] = [
  ...PHILOSOPHERS.flatMap((p) => [`${p}.state`, `${p}.wants`, `${p}.holds`]),
  ...FORKS.flatMap((f) => [`${f}.holder`, `${f}.waiting`]),
];

/** What a key holds before anything writes it. */
export function initial(key: Key): Json {
  const [owner, field] = key.split(".") as [string, string];
  if (field === "state") return "thinking";
  if (field === "holder") return null;
  if (field !== "wants") return [];
  const seat = PHILOSOPHERS.indexOf(owner);
  return [FORKS[seat]!, FORKS[(seat + 1) % FORKS.length]!];
}

/** Whether a delta from outside is one the handlers below can run. */
export function isValid(type: unknown, body: unknown): body is Record<string, Json> {
  if (typeof body !== "object" || body === null) return false;
  const { p, f, forks } = body as Record<string, unknown>;
  if (type === "Revoke") return FORKS.includes(f as string);
  if (!PHILOSOPHERS.includes(p as string)) return false;
  if (type !== "SetForks") return type === "Eat" || type === "Done";
  return (
    Array.isArray(forks) &&
    new Set(forks).size === forks.length &&
    forks.every((fork) => FORKS.includes(fork))
  );
}

async function read<T extends Json>(tx: Tx, key: Key): Promise<T> {
  return ((await tx.read(key)) ?? initial(key)) as T;
}

async function firstTaken(tx: Tx, forks: string[]): Promise<string | undefined> {
  for (const f of forks) {
    if ((await read<string | null>(tx, `${f}.holder`)) !== null) return f;
  }
  return undefined;
}

async function pickUp(tx: Tx, p: string, forks: string[]): Promise<void> {
  for (const f of forks) {
    tx.write(`${f}.holder`, p);
    await leaveQueue(tx, p, f);
  }
  tx.write(`${p}.holds`, forks);
  tx.write(`${p}.state`, "eating");
}

async function leaveQueue(tx: Tx, p: string, f: string): Promise<void> {
  const queue = await read<string[]>(tx, `${f}.waiting`);
  if (queue.includes(p)) tx.write(`${f}.waiting`, queue.filter((other) => other !== p));
}

/** Frees everything p holds and feeds whoever that lets eat. */
async function putDown(tx: Tx, p: string): Promise<string[]> {
  const forks = await read<string[]>(tx, `${p}.holds`);
  for (const f of forks) tx.write(`${f}.holder`, null);
  tx.write(`${p}.holds`, []);
  tx.write(`${p}.state`, "thinking");

  const fed: string[] = [];
  for (const f of forks) {
    for (const next of await read<string[]>(tx, `${f}.waiting`)) {
      if (fed.includes(next)) continue;
      const wants = await read<string[]>(tx, `${next}.wants`);
      if (!wants.includes(f)) {
        await leaveQueue(tx, next, f); // They changed their mind while waiting.
      } else if ((await firstTaken(tx, wants)) === undefined) {
        await pickUp(tx, next, wants);
        fed.push(next);
      }
    }
  }
  return fed;
}

export const table: Schema = {
  handlers: {
    async SetForks({ body }, tx): Promise<Json> {
      const { p, forks } = body as { p: string; forks: string[] };
      tx.write(`${p}.wants`, forks);
      return { ok: true };
    },

    async Eat({ body }, tx): Promise<Json> {
      const { p } = body as { p: string };
      if ((await read(tx, `${p}.state`)) === "eating") return { ok: false, why: "already eating" };
      const wants = await read<string[]>(tx, `${p}.wants`);
      if (wants.length === 0) return { ok: false, why: "wants no forks" };
      const taken = await firstTaken(tx, wants);
      if (taken === undefined) {
        await pickUp(tx, p, wants);
        return { ok: true };
      }
      tx.write(`${p}.state`, "hungry");
      for (const f of wants) {
        const queue = await read<string[]>(tx, `${f}.waiting`);
        if (!queue.includes(p)) tx.write(`${f}.waiting`, [...queue, p]);
      }
      return { ok: false, why: `${taken} is taken` };
    },

    async Done({ body }, tx): Promise<Json> {
      const { p } = body as { p: string };
      if ((await read(tx, `${p}.state`)) !== "eating") return { ok: false, why: "was not eating" };
      return { ok: true, fed: await putDown(tx, p) };
    },

    async Revoke({ body }, tx): Promise<Json> {
      const { f } = body as { f: string };
      const holder = await read<string | null>(tx, `${f}.holder`);
      if (holder === null) return { ok: false, why: "fork was free" };
      return { ok: true, from: holder, fed: await putDown(tx, holder) };
    },
  },

  mightTouch({ type, body }, key) {
    const { p } = body as { p?: string };
    const [owner, field] = key.split(".");
    if (type === "SetForks") return key === `${p}.wants`;
    if (field === "wants") return false;
    if (type === "Eat") return owner === p || field === "holder" || field === "waiting";
    return true; // Freeing a fork can feed anyone.
  },
};
