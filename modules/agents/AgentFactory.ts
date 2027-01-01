export function createAgent<T>(factory: () => T): T {
  return factory();
}
