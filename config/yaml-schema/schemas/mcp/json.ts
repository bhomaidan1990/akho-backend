import z from "zod";

// This is the schema for an entry in e.g. Claude Desktop, Claude code mcp config
// Continue extension: declared session recovery metadata (issue 440).
const mcpSessionRecoveryJsonSchema = z.union([
  z.literal(false),
  z
    .object({
      initTool: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
      initArguments: z.record(z.string(), z.unknown()).optional(),
      sessionIdResultField: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
        .optional(),
      sessionBoundTools: z
        .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/))
        .min(1)
        .optional(),
    })
    .strict(),
]);

const mcpInferenceJsonSchema = z.object({
  kind: z.literal("local-swarm"),
  endpointId: z.string().min(1).max(300).optional(),
  deviceId: z.string().min(1).max(200).optional(),
  instanceId: z.string().min(1).max(200).optional(),
  modelId: z.string().min(1).max(300).optional(),
  backend: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/).optional(),
  capacity: z.number().int().positive().max(64).optional(),
  parallelSlots: z.number().int().positive().max(64).optional(),
  devices: z.array(z.object({
    id: z.string().min(1).max(200),
    resourceId: z.string().min(1).max(300).optional(),
    name: z.string().max(200).optional(),
    capacity: z.number().int().positive().max(64).optional(),
    parallelSlots: z.number().int().positive().max(64).optional(),
    vramFreeMiB: z.number().nonnegative().max(1048576).optional(),
    vramTotalMiB: z.number().positive().max(1048576).optional(),
  }).strict()).max(64).optional(),
}).strict();
const httpOrSseMcpJsonSchema = z.object({
  inference: mcpInferenceJsonSchema.optional(),
  sessionRecovery: mcpSessionRecoveryJsonSchema.optional(),
  type: z.union([z.literal("sse"), z.literal("http")]).optional(),
  url: z.string(), // .url() fails with e.g. IP addresses
  headers: z.record(z.string(), z.string()).optional(),
});
export type HttpMcpJsonConfig = z.infer<typeof httpOrSseMcpJsonSchema>;
export type SseMcpJsonConfig = z.infer<typeof httpOrSseMcpJsonSchema>;

const stdioMcpJsonSchema = z.object({
  sessionRecovery: mcpSessionRecoveryJsonSchema.optional(),
  type: z.literal("stdio").optional(),
  command: z.string(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  envFile: z.string().optional(),
  // Continue extension: Claude-style JSON has no cwd, but servers added
  // through the MCP manager GUI may set one.
  cwd: z.string().optional(),
}).strict();
export type StdioMcpJsonConfig = z.infer<typeof stdioMcpJsonSchema>;

export const mcpServersJsonSchema = z.union([
  httpOrSseMcpJsonSchema,
  stdioMcpJsonSchema,
]);
export type McpJsonConfig = z.infer<typeof mcpServersJsonSchema>;

export const mcpServersRecordSchema = z.record(
  z.string(),
  mcpServersJsonSchema,
);
export type McpServersJsonConfigRecord = z.infer<typeof mcpServersRecordSchema>;

export const claudeDesktopLikeConfigFileSchema = z.object({
  mcpServers: mcpServersRecordSchema,
});
export type McpServersJsonConfigFile = z.infer<
  typeof claudeDesktopLikeConfigFileSchema
>;

export const claudeCodeLikeConfigFileSchema = z.object({
  mcpServers: mcpServersRecordSchema.optional(),
  projects: z.record(
    z.string(),
    z.object({
      mcpServers: mcpServersRecordSchema.optional(),
    }),
  ),
});
export type claudeCodeLikeConfigFileSchema = z.infer<
  typeof claudeCodeLikeConfigFileSchema
>;
