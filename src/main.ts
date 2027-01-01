import { dirname, join } from "node:path";
import * as core from "@actions/core";
import { ApiError, FixloopApi } from "./api.js";
import { CONTRACT_VERSION, type FailureCategory, type ResultBody, type TaskPayload } from "./contract.js";
import { hideSecretFiles, PathGuard } from "./guards/paths.js";
import { InputError, readInputs, type Inputs } from "./inputs.js";
import { runConnectionTest } from "./modes/connection-test.js";
import { runDbSetup } from "./modes/db-setup.js";
import { runInvestigate } from "./modes/investigate.js";
import { runFix } from "./modes/fix.js";
import { PRODUCT } from "./product.js";
import { addSecret, redact } from "./redact.js";
import { BUILTIN_PROTECTED_PATHS, loadRepoConfig, RepoConfigError } from "./repo-config.js";
import { Reporter } from "./reporter.js";
import { checkoutSystem, systemProtectedPaths, type SystemCheckout } from "./system.js";

// Entry point (Plan §8.4): inputs -> OIDC exchange -> task -> agent -> result.

export interface MainDeps {
  env?: NodeJS.ProcessEnv;
  getIdToken?: (audience: string) => Promise<string>;
  api?: FixloopApi;
  runTask?: (payload: TaskPayload, ctx: TaskContext) => Promise<ResultBody>;
}

export interface TaskContext {
  inputs: Inputs;
  workspace: string;
  reporter: Reporter;
}

async function defaultRunTask(payload: TaskPayload, ctx: TaskContext): Promise<ResultBody> {
  const { inputs, workspace, reporter } = ctx;
  const attempt = payload.task.attempt;
  // No agent and no code: only the database login is made here.
  if (payload.task.type === "db_setup") return await runDbSetup(payload, { ownerUrl: inputs.dbOwnerUrl });
  let config;
  try {
    config = await loadRepoConfig(workspace);
  } catch (err) {
    if (err instanceof RepoConfigError) return { attempt, outcome: "failed", failure: { category: "invalid_input", summary: err.message } };
    throw err;
  }
  const guard = new PathGuard(workspace, { writeProtected: [...BUILTIN_PROTECTED_PATHS, ...config.protected_paths, ...systemProtectedPaths()] });

  // Hub mode: the system's other repos, before secret files are set aside (theirs are too).
  let checkouts: SystemCheckout[] = [];
  if (payload.system?.hub && payload.task.type !== "connection_test") {
    if (!inputs.hubToken) {
      reporter.event("warning", "This repo is in a system with hub access, but hub-token is empty: only this repo is readable. Run `npx fixloop hub-app` or add FIXLOOP_HUB_TOKEN.");
    } else {
      const out = await checkoutSystem(workspace, inputs.hubToken, payload.system);
      checkouts = out.cloned;
      if (out.cloned.length) reporter.event("progress", `Checked out ${out.cloned.length} other repo(s) of ${payload.system.name}`);
      for (const f of out.failed) reporter.event("warning", `Could not check out ${f.fullName}: ${f.error}`);
    }
  }

  // Secret-looking files leave the checkout while the agent runs, so no tool can surface them.
  const stash = join(process.env.RUNNER_TEMP ?? dirname(workspace), `fixloop-stash-${payload.task.id}-${attempt}`);
  const hidden = await hideSecretFiles(workspace, stash);
  if (hidden.hidden.length) reporter.event("progress", `Set aside ${hidden.hidden.length} secret-looking file(s) for this run`);
  try {
    switch (payload.task.type) {
      case "investigate":
        return await runInvestigate(payload, { workspace, auth: inputs.modelAuth, databaseUrl: inputs.databaseUrl, databases: inputs.databases, logSecrets: inputs.logSecrets, checkouts, config, guard, reporter });
      case "connection_test":
        return await runConnectionTest(payload, { workspace, auth: inputs.modelAuth, databaseUrl: inputs.databaseUrl, config, guard });
      case "fix":
        return await runFix(payload, {
          workspace,
          auth: inputs.modelAuth,
          githubToken: inputs.githubToken,
          hubToken: inputs.hubToken,
          checkouts,
          config,
          guard,
          reporter,
          restoreHidden: hidden.restore,
        });
    }
  } finally {
    await hidden.restore();
  }
}

export async function main(deps: MainDeps = {}): Promise<{ ok: boolean; summary: string }> {
  let inputs: Inputs;
  try {
    inputs = readInputs(deps.env ?? process.env);
  } catch (err) {
    const msg = err instanceof InputError ? err.message : `Could not read inputs: ${(err as Error).message}`;
    core.setFailed(msg);
    return { ok: false, summary: msg };
  }
  const workspace = (deps.env ?? process.env).GITHUB_WORKSPACE ?? process.cwd();
  const api = deps.api ?? new FixloopApi({ baseUrl: inputs.apiUrl });

  // 1. OIDC exchange. Without it we can't report anything; the workflow_run webhook tells Fixloop.
  let trialError = "";
  try {
    const getIdToken = deps.getIdToken ?? ((aud: string) => core.getIDToken(aud));
    let oidc: string;
    try {
      oidc = await getIdToken(inputs.apiUrl);
    } catch {
      throw new Error("Could not get a GitHub OIDC token. The job needs `permissions: id-token: write`.");
    }
    core.setSecret(oidc);
    const trialPass = inputs.modelAuth.kind === "trial" ? inputs.modelAuth.pass : undefined;
    const out = await api.exchange(oidc, { taskId: inputs.taskId, attempt: inputs.attempt, mode: inputs.mode, ...(trialPass ? { proxyPass: trialPass } : {}) });
    if (trialPass) {
      if (out.modelToken) {
        core.setSecret(out.modelToken);
        addSecret(out.modelToken);
        // The base URL comes from this job's own api-url input, never from the server's answer.
        inputs = { ...inputs, modelAuth: { kind: "proxy_key", value: out.modelToken, baseUrl: `${inputs.apiUrl}/api/model` } };
      } else {
        trialError = out.modelError ?? "The trial pass was not accepted.";
      }
    }
  } catch (err) {
    const msg = redact(err instanceof ApiError && err.status === 409 ? `This attempt is no longer current (${err.message})` : (err as Error).message);
    core.setFailed(msg);
    return { ok: false, summary: msg };
  }

  const reporter = new Reporter(api, inputs.taskId, inputs.attempt);
  let result: ResultBody;
  try {
    if (trialError) throw Object.assign(new Error(trialError), { category: "model_auth_failed" });
    const payload = await api.getTask(inputs.taskId);
    if (payload.contractVersion !== CONTRACT_VERSION) {
      reporter.event("warning", `Contract version ${payload.contractVersion} differs from the Action's ${CONTRACT_VERSION}; consider upgrading the Action`);
    }
    if (payload.task.mode !== inputs.mode) throw Object.assign(new Error(`Task mode is ${payload.task.mode}, job mode is ${inputs.mode}`), { category: "invalid_input" });
    reporter.event("progress", `${PRODUCT.name} ${payload.task.type} started in ${payload.repository.fullName}`);
    result = await (deps.runTask ?? defaultRunTask)(payload, { inputs, workspace, reporter });
  } catch (err) {
    const category = ((err as { category?: FailureCategory }).category ?? "internal") as FailureCategory;
    result = { attempt: inputs.attempt, outcome: "failed", failure: { category, summary: redact((err as Error).message).slice(0, 1500) } };
  }

  await reporter.flush();
  try {
    const out = await api.postResult(inputs.taskId, result);
    if (out.duplicate) core.info("Result was already recorded for this attempt");
  } catch (err) {
    const msg = `Could not post the result: ${redact((err as Error).message)}`;
    core.setFailed(msg);
    return { ok: false, summary: msg };
  }

  if (result.outcome === "succeeded") {
    core.info(`${PRODUCT.name}: task finished`);
    return { ok: true, summary: "succeeded" };
  }
  const summary = `${result.outcome}: ${result.failure.category}: ${result.failure.summary}`;
  core.setFailed(summary);
  return { ok: false, summary };
}

// Run only when executed as the bundled entry point, not when imported by tests.
if (process.env.FIXLOOP_ACTION_ENTRY === "1" || process.argv[1]?.endsWith("index.mjs")) {
  main().catch((err: unknown) => core.setFailed(redact(err instanceof Error ? err.message : String(err))));
}
