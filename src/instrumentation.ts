export async function register() {
  /*
   * This file is built for every runtime. The Node half stands behind the condition Next replaces at build
   * time, so the edge build takes none of it in: it has no database, no install root and no `process.exit`.
   */
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { registerPhiNodeInstrumentation } = await import("./instrumentation-node");
    await registerPhiNodeInstrumentation();
  }
}
