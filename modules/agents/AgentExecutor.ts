import { AgentSession } from "./AgentSession";

export class AgentExecutor {
  constructor(private readonly session = new AgentSession()) {}

  async execute<T>(
    id: string,
    run: (signal: AbortSignal) => Promise<T> | T,
  ): Promise<T> {
    const controller = this.session.add(id);
    try {
      return await run(controller.signal);
    } finally {
      if (!controller.signal.aborted) controller.abort();
    }
  }

  cancel(id: string): void {
    this.session.abort(id);
  }
}
