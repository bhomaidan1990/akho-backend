export interface LifecycleComponent {
  start(): Promise<unknown> | unknown;
}

export class AgentLifecycle {
  constructor(private readonly onError: (error: unknown) => void) {}

  start(component: LifecycleComponent | undefined): void {
    if (!component) return;
    void Promise.resolve(component.start()).catch(this.onError);
  }
}
