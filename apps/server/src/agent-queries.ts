/**
 * The assistants' running queries, by tool call id, so a person can stop one query without
 * stopping the whole run. Stopping the run (the chat's Stop button) aborts the tool's own signal,
 * which stops its query too.
 */
export class AgentQueries {
  private readonly running = new Map<string, AbortController>();

  /** Registers a query. The signal aborts when the run stops or the person stops this query. */
  start(toolCallId: string, runSignal?: AbortSignal): { signal: AbortSignal; done: () => void } {
    const controller = new AbortController();
    this.running.set(toolCallId, controller);
    const onRunAbort = () => controller.abort();
    if (runSignal?.aborted) controller.abort();
    else runSignal?.addEventListener("abort", onRunAbort, { once: true });
    return {
      signal: controller.signal,
      done: () => {
        runSignal?.removeEventListener("abort", onRunAbort);
        if (this.running.get(toolCallId) === controller) this.running.delete(toolCallId);
      },
    };
  }

  /** Stops one query. False when it is not running (any more). */
  stop(toolCallId: string): boolean {
    const controller = this.running.get(toolCallId);
    if (!controller) return false;
    controller.abort();
    this.running.delete(toolCallId);
    return true;
  }
}

/** What the model reads when the person stopped its query: not an error to retry. */
export const STOPPED_TEXT =
  "The person stopped this query before it finished. Do not run it again as it is. If you still need the answer, say so and suggest a cheaper query (a narrower filter, a partition column, a LIMIT), or carry on without it.";

/** The one registry both assistants and the API share. */
export const agentQueries = new AgentQueries();
