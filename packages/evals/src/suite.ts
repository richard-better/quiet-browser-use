type EvalGrader<Case, Collection, Context, Grade> = {
  id: string;
  grade(input: { case: Case; collection: Collection; context: Context }): Grade | Promise<Grade>;
};

/** A suite's collection function and its free deterministic and paid judge graders. */
export type EvalSuiteDefinition<
  Case,
  Collection,
  CollectionContext,
  CodeContext,
  CodeGrade,
  JudgeContext,
  JudgeGrade,
> = {
  id: string;
  cases: readonly Case[];
  comparison?: { primaryMetric: string; guardrails: readonly string[]; minimumScenarios: number };
  collect(entry: Case, context: CollectionContext): Collection | Promise<Collection>;
  codeGraders: readonly EvalGrader<Case, Collection, CodeContext, CodeGrade>[];
  judgeGraders: readonly EvalGrader<Case, Collection, JudgeContext, JudgeGrade>[];
};
