// A queue consumer on a plain object default export: the shape that always worked.
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/enqueue") {
      await env.JOBS.send({ id: url.searchParams.get("id") || "a" });
      return new Response("queued\n");
    }
    if (url.pathname === "/seen") {
      const list = await env.KV.list();
      return new Response(JSON.stringify(list.keys.map((k) => k.name)) + "\n");
    }
    return new Response("ok\n");
  },
  async queue(batch, env) {
    for (const m of batch.messages) {
      await env.KV.put("seen:" + m.body.id, JSON.stringify({ queue: batch.queue, attempts: m.attempts, size: batch.messages.length }));
    }
  },
};
