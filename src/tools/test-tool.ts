import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { runCommand } from "../proc.js";

export const TEST_SERVER_NAME = "fixloop_tests";
export const TEST_TOOL_NAMES = [`mcp__${TEST_SERVER_NAME}__run_tests`];
const MAX_RUNS = 8;
const EXCERPT = 4000;

export type TestStatus = "passed" | "failed" | "not_run" | "timed_out" | "not_configured";

export interface TestOutcome {
  status: TestStatus;
  command: string | null;
  output_excerpt: string | null;
}

/** Runs only the test command from .fixloop.yml, with a scrubbed env and a timeout. */
export class TestRunner {
  runs = 0;
  constructor(
    private readonly workspace: string,
    private readonly command: string | undefined,
    private readonly timeoutMs: number,
  ) {}

  async run(): Promise<TestOutcome> {
    if (!this.command) return { status: "not_configured", command: null, output_excerpt: null };
    this.runs += 1;
    const r = await runCommand(this.command, [], { cwd: this.workspace, timeoutMs: this.timeoutMs, shell: true });
    const excerpt = r.output.slice(-EXCERPT);
    if (r.timedOut) return { status: "timed_out", command: this.command, output_excerpt: excerpt };
    return { status: r.code === 0 ? "passed" : "failed", command: this.command, output_excerpt: excerpt };
  }

  server() {
    return createSdkMcpServer({
      name: TEST_SERVER_NAME,
      version: "1.0.0",
      alwaysLoad: true,
      tools: [
        tool("run_tests", "Run the repository's configured test command and return the result (last 4 KB of output).", {}, async () => {
          if (this.runs >= MAX_RUNS) return { content: [{ type: "text" as const, text: `Test run limit (${MAX_RUNS}) reached. Finish with what you have.` }], isError: true };
          const r = await this.run();
          return { content: [{ type: "text" as const, text: `status: ${r.status}\ncommand: ${r.command ?? "(none configured)"}\n${r.output_excerpt ?? ""}` }] };
        }),
      ],
    });
  }
}
