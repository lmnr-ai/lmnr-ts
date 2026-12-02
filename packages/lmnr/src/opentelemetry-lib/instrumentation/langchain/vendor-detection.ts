const DEFAULT_VENDOR = "langchain";

/**
 * Lower-cased class-name substrings → `gen_ai.system` vendor, in priority
 * order (`AzureChatOpenAI` must match azure before openai).
 */
const VENDOR_RULES: [patterns: string[], vendor: string][] = [
  [["azure"], "azure.ai.openai"],
  [["openai"], "openai"],
  [["bedrock", "aws"], "aws.bedrock"],
  [["anthropic"], "anthropic"],
  [["vertex"], "gcp.vertex_ai"],
  [["google", "gemini"], "gcp.gen_ai"],
  [["cohere"], "cohere"],
  [["huggingface"], "hugging_face"],
  [["ollama"], "ollama"],
  [["together"], "together_ai"],
  [["replicate"], "replicate"],
  [["fireworks"], "fireworks"],
  [["groq"], "groq"],
  [["mistral"], "mistral_ai"],
];

// LangChain's `ls_provider` values that differ from the provider names in
// Laminar's model prices.
export const LS_PROVIDER_ALIASES: Record<string, string> = {
  amazon_bedrock: "bedrock",
  google_vertexai: "vertex_ai",
  google_genai: "gemini",
};

/**
 * The `gen_ai.system` vendor of a LangChain model call: the `ls_provider` its
 * metadata carries (what LangSmith's cost tracking reads, and the LangSmith
 * bridge), else a guess from the model's class name. `ls_provider` keys
 * Laminar's prices; the class guess gives dotted names (`aws.bedrock`) that
 * app-server's cost lookup cuts at the first dot.
 */
export const vendorOf = (
  metadata: Record<string, any> | undefined,
  className?: string,
): string => {
  const lsProvider = metadata?.ls_provider;
  if (typeof lsProvider === "string" && lsProvider) {
    return LS_PROVIDER_ALIASES[lsProvider] ?? lsProvider;
  }
  return detectVendorFromClass(className);
};

/**
 * Map a LangChain model class name (e.g. `ChatOpenAI`) onto the
 * `gen_ai.system` vendor string, or `"langchain"` when unknown.
 */
export const detectVendorFromClass = (className?: string): string => {
  if (!className) {
    return DEFAULT_VENDOR;
  }
  const lower = className.toLowerCase();
  for (const [patterns, vendor] of VENDOR_RULES) {
    if (patterns.some((pattern) => lower.includes(pattern))) {
      return vendor;
    }
  }
  return DEFAULT_VENDOR;
};
