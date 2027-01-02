export interface ContextWindowInput {
  configured?: number;
  perSlot?: number;
  trained?: number;
  override?: number;
}

export interface ContextWindow {
  effective?: number;
  trained?: number;
}

export function resolveContextWindow(input: ContextWindowInput): ContextWindow {
  const validPerSlot =
    Number.isSafeInteger(input.perSlot) && input.perSlot! > 0
      ? input.perSlot
      : undefined;
  const configured = input.override ?? input.configured;
  let effective: number | undefined;
  if (configured === undefined) effective = validPerSlot;
  else
    effective =
      validPerSlot === undefined
        ? configured
        : Math.min(configured, validPerSlot);
  if (effective !== undefined && input.trained !== undefined)
    effective = Math.min(effective, input.trained);
  return { effective, trained: input.trained };
}

export function effectiveContextLength(
  configured: number | undefined,
  perSlot: number | undefined,
): number | undefined {
  return resolveContextWindow({ configured, perSlot }).effective;
}
