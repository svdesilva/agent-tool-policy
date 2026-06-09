import { readFile } from "node:fs/promises";
import YAML from "yaml";
import { z } from "zod";

const policySchema = z.object({
  version: z.literal(1),
  metadata: z.object({
    name: z.string().min(1),
    owner: z.string().min(1),
  }),
  defaults: z.object({
    denyToolNameRegex: z.array(z.string()).default([]),
  }),
  tools: z
    .array(
      z.object({
        name: z.string().min(1),
        requiresApproval: z.boolean(),
        rateLimitPerMinute: z.number().int().positive().optional(),
        approverRoles: z.array(z.string()).optional(),
      }),
    )
    .min(1),
  escalation: z.object({
    onPolicyDeny: z.string().min(1),
    onRateLimit: z.string().min(1).optional(),
  }),
});

const main = async (): Promise<void> => {
  const filePath = process.argv[2] ?? "policies/default.example.yaml";
  const raw = await readFile(filePath, "utf8");
  const parsed: unknown = YAML.parse(raw);
  const result = policySchema.safeParse(parsed);
  if (!result.success) {
    console.error(result.error.flatten());
    process.exitCode = 1;
    return;
  }
  console.log(`OK — policy '${result.data.metadata.name}' validates (${result.data.tools.length} tools).`);
};

await main();
