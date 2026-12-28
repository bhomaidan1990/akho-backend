import type {
  FromIdeProtocol as FromIde,
  ToCoreProtocol as ToCore,
} from "../internal/protocol/index";
import type { BackendProtocol } from "./core";

export type {
  FromWebviewProtocol,
  IProtocol,
  ToIdeProtocol,
  ToWebviewProtocol,
  FromCoreProtocol,
} from "../internal/protocol/index";

export type FromIdeProtocol = FromIde & BackendProtocol;
export type ToCoreProtocol = ToCore & BackendProtocol;
