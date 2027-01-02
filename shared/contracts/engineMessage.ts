export interface EngineMessage {
  messageType: string;
  messageId: string;
  data: any;
  engineGeneration?: number;
  workspaceId?: string;
  schemaVersion?: number;
}
