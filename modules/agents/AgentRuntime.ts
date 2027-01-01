export interface AgentMessenger {
  invoke(messageType: never, data: never): unknown;
  send(messageType: never, data: never, messageId?: string): string;
}

export class AgentRuntime<M extends AgentMessenger> {
  constructor(private readonly messenger: M) {}

  invoke<T extends Parameters<M["invoke"]>[0]>(
    messageType: T,
    data: Parameters<M["invoke"]>[1],
  ): ReturnType<M["invoke"]> {
    return this.messenger.invoke(
      messageType as never,
      data as never,
    ) as ReturnType<M["invoke"]>;
  }

  send<T extends Parameters<M["send"]>[0]>(
    messageType: T,
    data: Parameters<M["send"]>[1],
    messageId?: string,
  ): string {
    return this.messenger.send(messageType as never, data as never, messageId);
  }
}
