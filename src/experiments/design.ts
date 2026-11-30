export type ExperimentalDesign = "A" | "B" | "C";

export function parseExperimentalDesign(value: string | undefined): ExperimentalDesign {
  if (value === undefined || value === "B") return "B";
  if (value === "A") return "A";
  if (value === "C") return "C";
  throw new Error(`RESEARCH_DESIGN must be A, B, or C; received ${JSON.stringify(value)}.`);
}
