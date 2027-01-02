import type { ToCoreFromIdeOrWebviewProtocol as WireProtocol } from "../internal/protocol/core";
import type { RangeInFileWithNextEditInfo } from "../index";
import type {
  BrowserAuditAppendInput,
  DurableBrowserAuditEntry,
} from "../internal/contracts/audit";
import type {
  ComputerControlConsentRequest,
  ComputerControlConsentResult,
} from "../tools/computerControlConsent";

export {
  OnboardingModes,
  type ListHistoryOptions,
} from "../internal/protocol/core";

export type BackendProtocol = {
  // Main-process SecretStore injection into the engine env. Sent only
  // by desktop main; renderer-originated secrets/* messages are dropped
  // in main; it is not part of the webview-to-core protocol.
  "secrets/setEnv": [{ name: string; value: string }, void];
  "browser/audit": [BrowserAuditAppendInput, DurableBrowserAuditEntry];
  "computer-control/consent": [
    ComputerControlConsentRequest,
    ComputerControlConsentResult,
  ];
  "files/smallEdit": [{ actions: RangeInFileWithNextEditInfo[] }, void];
};

export type ToCoreFromIdeOrWebviewProtocol = WireProtocol & BackendProtocol;
