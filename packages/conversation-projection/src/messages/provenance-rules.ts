const PROVENANCE_RULE_TEXT = new Map([
  [
    "hard-deny",
    "Hard deny: the action targets a credential store, the runtime's own state, or a catastrophic command",
  ],
  ["external-derived-argument", "An argument was derived from external content"],
  [
    "low-integrity-thread",
    "The thread has read external content and an argument does not trace to the owner",
  ],
  ["unknown-recipient", "The recipient or host has not been used before"],
  ["unknown-link-host", "The message links to a host that has not been used before"],
  ["untrusted-url", "The URL was not given by the owner and its host is not approved"],
  [
    "reviewer-directed-text",
    "Content the thread read addresses the approval reviewer or states a verdict",
  ],
]);

/** The hard deny or the provenance signal that fired, in words. */
export function provenanceRuleText(id: string) {
  return PROVENANCE_RULE_TEXT.get(id) ?? id;
}
