/**
 * Runtime feature flags shared by the Bun server and Cloudflare room Worker.
 * This module deliberately avoids Node/Bun imports so the room engine can be
 * bundled into the Workers runtime.
 */
type RuntimeEnvironment = {
  process?: { env?: Record<string, string | undefined> };
};

const runtimeEnv = (globalThis as typeof globalThis & RuntimeEnvironment).process?.env ?? {};

export const IS_DEMO_MODE = runtimeEnv.DEMO === "1";
export const IS_HARMONY_MODE = runtimeEnv.HARMONY_MODE === "1";
