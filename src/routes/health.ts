import { Hono } from "hono";

/** Cloud Run and uptime checks call this. It must stay fast and dependency-free. */
export const health = new Hono();

health.get("/", (c) => c.json({ status: "ok" }));
