import type { Json, Schema, Tx } from "../src";

// Dining philosophers, where each philosopher can change which forks they want.
const DEFAULT_FORKS: Record<string, string[]> = {
  p1: ["f1", "f2"],
  p2: ["f2", "f3"],
  p3: ["f3", "f1"],
};

async function forksOf(p: string, tx: Tx): Promise<string[]> {
  return ((await tx.read(`${p}.wants`)) as string[] | undefined) ?? DEFAULT_FORKS[p]!;
}

export const philosophers: Schema = {
  handlers: {
    async SetForks({ body }, tx) {
      const { p, forks } = body as { p: string; forks: string[] };
      tx.write(`${p}.wants`, forks);
      return null;
    },
    async Eat({ body }, tx): Promise<Json> {
      const { p } = body as { p: string };
      const forks = await forksOf(p, tx);
      const blockedBy: string[] = [];
      for (const fork of forks) {
        if ((await tx.read(`${fork}.holder`)) ?? null) blockedBy.push(fork);
      }
      if (blockedBy.length > 0) return { ok: false, blockedBy };
      for (const fork of forks) tx.write(`${fork}.holder`, p);
      return { ok: true };
    },
    async Think({ body }, tx) {
      const { p } = body as { p: string };
      for (const fork of await forksOf(p, tx)) {
        if ((await tx.read(`${fork}.holder`)) === p) tx.write(`${fork}.holder`, null);
      }
      return null;
    },
  },
  mightTouch({ type, body }, key) {
    const { p } = body as { p: string } & Record<string, Json>;
    return type === "SetForks" ? key === `${p}.wants` : key.endsWith(".holder");
  },
};
