// The product name is not final. Change it here only.
export const PRODUCT = {
  name: "Fixloop",
  slug: "fixloop",
  branchPrefix: "fixloop/",
  configFile: ".fixloop.yml",
  workflowFile: "fixloop.yml",
  /** Prefix of the read-only database login that db_setup creates (customer-visible). */
  dbRole: "chattaloop_readonly",
} as const;
