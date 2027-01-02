import type { BaseSessionMetadata, Session } from "../../index";
import type { ListHistoryOptions } from "../../internal/protocol/core";
import type {
  SessionExportFormat,
  SessionSearchResult,
} from "../../util/sessionSearchExport";

export interface ConversationStore {
  list(options: ListHistoryOptions): BaseSessionMetadata[];
  load(id: string): Session;
  delete(id: string): void;
  clearAll(): void;
  search(
    query: string,
    limit?: number,
    workspaceKey?: string,
  ): SessionSearchResult[];
  export(
    id: string,
    format: SessionExportFormat,
  ): { filename: string; content: string };
}

export class ConversationService {
  constructor(private readonly store: ConversationStore) {}

  list(query: ListHistoryOptions | undefined): BaseSessionMetadata[] {
    return this.store.list(query ?? {}).slice(0, query?.limit ?? 100);
  }

  load(id: string): Session {
    return this.store.load(id);
  }

  delete(id: string): void {
    this.store.delete(id);
  }

  clear(): void {
    this.store.clearAll();
  }

  search(query: string, limit?: number): SessionSearchResult[] {
    return this.store.search(query, limit);
  }

  export(
    id: string,
    format: SessionExportFormat,
  ): { filename: string; content: string } {
    return this.store.export(id, format);
  }
}
