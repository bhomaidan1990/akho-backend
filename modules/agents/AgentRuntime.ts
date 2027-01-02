import type { IProtocol } from "../../internal/protocol";
import type { IMessenger } from "../../internal/protocol/messenger";

export type AgentMessenger<
  ToProtocol extends IProtocol,
  FromProtocol extends IProtocol,
> = Pick<IMessenger<ToProtocol, FromProtocol>, "invoke" | "send">;

export class AgentRuntime<
  ToProtocol extends IProtocol,
  FromProtocol extends IProtocol,
> {
  constructor(
    private readonly messenger: AgentMessenger<ToProtocol, FromProtocol>,
  ) {}

  invoke<T extends keyof ToProtocol>(
    messageType: T,
    data: ToProtocol[T][0],
  ): ToProtocol[T][1] {
    return this.messenger.invoke(messageType, data);
  }

  send<T extends keyof FromProtocol>(
    messageType: T,
    data: FromProtocol[T][0],
    messageId?: string,
  ): string {
    return this.messenger.send(messageType, data, messageId);
  }
}
