export class AgentSession {
  private controllers = new Map<string, AbortController>();

  add(id: string): AbortController {
    const controller = new AbortController();
    this.controllers.set(id, controller);
    controller.signal.addEventListener("abort", () => {
      this.controllers.delete(id);
    });
    return controller;
  }

  abort(id: string): void {
    this.controllers.get(id)?.abort();
  }

  delete(id: string): void {
    this.controllers.delete(id);
  }

  get size(): number {
    return this.controllers.size;
  }
}
