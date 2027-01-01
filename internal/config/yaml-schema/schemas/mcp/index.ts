import z from "zod";
import { requestOptionsSchema } from "../../schemas/models.js";

const mcpSessionRecoveryMetadataSchema = z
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
  .strict();
export const mcpSessionRecoverySchema = z.union([
  z.literal(false),
  mcpSessionRecoveryMetadataSchema,
]);

export const mcpInferenceSchema = z.object({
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
const baseMcpServerSchema = z.object({
  inference: mcpInferenceSchema.optional(),
  name: z.string(),
  serverName: z.string().optional(),
  faviconUrl: z.string().optional(),
  sourceFile: z.string().optional(), // Added during loading
  sourceSlug: z.string().optional(), // Added during loading
  connectionTimeout: z.number().gt(0).optional(),
  sessionRecovery: mcpSessionRecoverySchema.optional(),
});

const stdioMcpServerSchema = baseMcpServerSchema.extend({
  command: z.string(),
  type: z.literal("stdio").optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
});
export type StdioMcpServer = z.infer<typeof stdioMcpServerSchema>;

const sseOrHttpMcpServerSchema = baseMcpServerSchema.extend({
  url: z.string(), // .url() fails with e.g. IP addresses
  type: z.union([z.literal("sse"), z.literal("streamable-http")]).optional(),
  apiKey: z.string().optional(),
  requestOptions: requestOptionsSchema.optional(),
});
export type SseMcpServer = z.infer<typeof sseOrHttpMcpServerSchema>;
export type HttpMcpServer = z.infer<typeof sseOrHttpMcpServerSchema>;

export const mcpServerSchema = z.union([
  stdioMcpServerSchema,
  sseOrHttpMcpServerSchema,
]);
export type MCPServer = z.infer<typeof mcpServerSchema>;

export const partialMcpServerSchema = z.union([
  stdioMcpServerSchema.partial(),
  sseOrHttpMcpServerSchema.partial(),
]);
