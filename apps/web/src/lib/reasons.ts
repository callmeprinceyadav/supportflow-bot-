/** Plain-language labels for the assistant's refusal reasons (analytics overview and the knowledge-gaps report). */
export const REASONS: Record<string, string> = {
  no_relevant_documents: "Nothing relevant in the documents", low_relevance: "Documents only loosely related", model_declined: "Documents found, but not enough to answer",
  no_knowledge_base: "No documents uploaded", knowledge_base_needs_reindex: "Documents need reprocessing", invalid_citation: "Answer cited a source that does not exist",
  no_citations: "Answer had no citation", unsupported_figures: "Answer contained a number not in the documents", invalid_model_output: "Unusable model output", provider_blocked: "Blocked by the AI provider",
  failed_verification: "Answer failed the fact check", invalid_answer: "Answer failed validation", prompt_leak: "Blocked: looked like a prompt leak",
};
