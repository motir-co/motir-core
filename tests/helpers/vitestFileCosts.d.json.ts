// The type of the Vitest leg cost table, so the checker never parses its ~4,300
// keys (MOTIR-12526). `tsconfig.base.json` explains why a JSON file is priced by
// its size (MOTIR-8405); `scripts/ci/vitestFileCosts.ts`'s `renderCostsJson`
// writes the file this declares.
declare const fileCosts: {
  generatedBy: string;
  generatedOn: string;
  runIds: number[];
  defaultSeconds: number;
  overheadSeconds: number;
  files: Record<string, number>;
};
export default fileCosts;
