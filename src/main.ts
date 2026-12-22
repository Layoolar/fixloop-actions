import * as core from "@actions/core";
import { PRODUCT } from "./product.js";

async function main(): Promise<void> {
  core.info(`${PRODUCT.name} action: scaffold only (implemented in Phase 6).`);
}

main().catch((err: unknown) => {
  core.setFailed(err instanceof Error ? err.message : String(err));
});
