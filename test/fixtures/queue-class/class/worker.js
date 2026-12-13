// A queue consumer on a class default export (a WorkerEntrypoint, what Alchemy's Effect bridge exports): queue() is on the
// prototype, so the runtime has to call it on an instance. It threw TypeError on every delivery before the embedded transport did.
import { WorkerEntrypoint } from "cloudflare:workers";
export default class extends WorkerEntrypoint {
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/enqueue") {
      await this.env.JOBS.send({ id: url.searchParams.get("id") || "a" });
      return new Response("queued\n");
    }
    if (url.pathname === "/seen") {
      const list = await this.env.KV.list();
      return new Response(JSON.stringify(list.keys.map((k) => k.name)) + "\n");
    }
    return new Response("ok\n");
  }
  async queue(batch) {
    for (const m of batch.messages) {
      await this.env.KV.put(
        "seen:" + m.body.id,
        JSON.stringify({ queue: batch.queue, attempts: m.attempts, size: batch.messages.length, instance: this instanceof WorkerEntrypoint }),
      );
    }
  }
}
