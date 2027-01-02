import { AgentExecutor } from "./AgentExecutor";
import { AgentLifecycle } from "./AgentLifecycle";
import { AgentSession } from "./AgentSession";

export interface AgentComponents {
  session: AgentSession;
  executor: AgentExecutor;
  lifecycle: AgentLifecycle;
}

export interface AgentFactoryOptions {
  onLifecycleError: (error: unknown) => void;
}

export function createAgentComponents(
  options: AgentFactoryOptions,
): AgentComponents {
  const session = new AgentSession();
  return {
    session,
    executor: new AgentExecutor(session),
    lifecycle: new AgentLifecycle(options.onLifecycleError),
  };
}
