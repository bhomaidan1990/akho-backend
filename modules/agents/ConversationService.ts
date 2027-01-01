export interface ConversationStore {
  list(query: any): any[];
  load(id: string): any;
  delete(id: string): void;
  clearAll(): void;
  search(query: string, limit?: number): any;
  export(id: string, format?: string): any;
}

export class ConversationService {
  constructor(private readonly store: ConversationStore) {}

  list(query: { limit?: number } | undefined): any[] {
    return this.store.list(query).slice(0, query?.limit ?? 100);
  }

  load(id: string): any {
    return this.store.load(id);
  }

  delete(id: string): void {
    this.store.delete(id);
  }

  clear(): void {
    this.store.clearAll();
  }

  search(query: string, limit?: number): any {
    return this.store.search(query, limit);
  }

  export(id: string, format?: string): any {
    return this.store.export(id, format);
  }
}
