import { isPlaytestFeedbackId, playtestDigest, playtestObservationJSON, type PlaytestFeedback, type PlaytestHeader } from '@godot-js/engine/playtest/archive';
import { playtestJSON } from '@godot-js/engine/playtest/game';
import { candidateChecks, type PlaytestCandidateCheck, type PlaytestCandidateComparison } from '@godot-js/engine/playtest/session';

export type CandidateOptions = Readonly<{
  assertion: string;
  mode: 'repair' | 'regression';
  preserveThrough: number;
  checks?: readonly PlaytestCandidateCheck[];
  targetStep?: number;
  feedbackId?: string;
  feedbackStep?: number;
}>;

export type CandidateRollback =
  | { status: 'ready'; archiveId: string; projectSha256: string; version?: string }
  | { status: 'unavailable'; reason: string };

export type CandidateEvidence = {
  firstDifferenceDetail: ReturnType<PlaytestCandidateComparison['report']>['firstDifferenceDetail'];
  [field: string]: unknown;
};

// Adoption adds rollback data, so the saved record can be larger than the initial result.
export function candidateEvidenceJSON(report: CandidateEvidence) {
  try { return playtestObservationJSON(report); }
  catch (error) {
    const detail = report.firstDifferenceDetail;
    if (!detail || detail.valuesOmitted) throw error;
    const { path, beforeFound, afterFound } = detail;
    report.firstDifferenceDetail = { path, beforeFound, afterFound, valuesOmitted: true };
    return playtestObservationJSON(report);
  }
}

type Build = Pick<PlaytestHeader, 'buildKey' | 'artifactId' | 'releaseId'>;
type Page<T> = { items: T[]; next: number | null };
type ReadPage<T> = (cursor: number | null) => Page<T> | Promise<Page<T>>;

// The same archive can be consumed in a browser Worker or directly by the Node CLI.
// Evidence is not guaranteed to be on the most recent page of observations.
async function uniqueItem<T>(read: ReadPage<T>, matches: (item: T) => boolean) {
  let cursor: number | null = null, result: T | undefined;
  do {
    const page = await read(cursor);
    for (const item of page.items) if (matches(item)) {
      if (result !== undefined) throw Error('归档中存在多个匹配的候选证据');
      result = item;
    }
    if (page.next !== null && (!Number.isSafeInteger(page.next) || page.next < 1 || cursor !== null && page.next >= cursor))
      throw Error('无效的归档证据分页游标');
    cursor = page.next;
  } while (cursor !== null);
  return result;
}

export async function readCandidateAdoption(read: ReadPage<{kind: string; data: unknown}>, build: PlaytestHeader) {
  const item = await uniqueItem(read, item => item.kind === 'saved-candidate' || item.kind === 'accepted-version');
  if (!item) return;
  const data = item.kind === 'accepted-version' ? (item.data as {report?: unknown})?.report : item.data;
  const report = data as Build & Partial<Omit<CandidateOptions, 'checks'>> & {outcome?: string; passed?: boolean; runId?: string;
    rollback?: CandidateRollback; plan?: CandidatePlan; source?: Build & {
    archiveId: string; path: string; sha256: string; digestThrough: number; frameId?: string; feedbackId?: string; sourceTimeline?: string;
  }};
  if (report?.outcome !== 'verified' || report.passed === false || report.artifactId !== build.artifactId
    || report.buildKey !== build.buildKey || report.releaseId !== undefined && report.releaseId !== build.releaseId
    || !report.source || !/^[a-f0-9]{64}$/.test(report.source.sha256)) throw Error('候选采纳证据与当前构建不匹配');
  const {source} = report;
  if (report.plan) {
    const {planSha256, ...plan} = report.plan;
    const digest = await playtestDigest(new TextEncoder().encode(playtestJSON(plan)));
    if (digest !== planSha256 || report.runId !== build.recordingRun.runId || plan.localTimeline !== source.path
      || plan.sourceTimeline !== source.sourceTimeline || plan.archiveId !== source.archiveId || plan.sourceTimelineSha256 !== source.sha256
      || plan.buildKey !== source.buildKey || plan.artifactId !== source.artifactId || plan.releaseId !== source.releaseId
      || plan.targetStep !== source.digestThrough || plan.frameId !== source.frameId || plan.feedback?.feedbackId !== source.feedbackId
      || plan.mode !== report.mode || plan.assertion !== report.assertion || plan.preserveThrough !== report.preserveThrough)
      throw Error('采纳的验证计划与归档证据不匹配');
  }
  return { ...source, rollback: report.rollback };
}

export function candidateTarget(header: PlaytestHeader, through: number, options: CandidateOptions) {
  if (!Number.isSafeInteger(through) || through < 1 || options.targetStep !== undefined && options.targetStep !== through)
    throw Error('候选目标必须是完整路径的末步，请先导出止于目标步的片段');
  const target = header.clip?.feedbackTarget;
  if (options.feedbackId !== undefined && (!isPlaytestFeedbackId(options.feedbackId) || target && target.feedbackId !== options.feedbackId))
    throw Error('候选验证反馈编号不匹配，请选择片段指定的反馈或为当前反馈重新导出核验片段');
  if (options.feedbackStep !== undefined && (!options.feedbackId || !Number.isSafeInteger(options.feedbackStep)
    || options.feedbackStep < 1 || options.feedbackStep > through || target && target.step !== options.feedbackStep))
    throw Error('反馈步超出验证范围或与选中反馈不匹配');
  if ((target?.step ?? options.feedbackStep ?? through) !== through && options.targetStep === undefined)
    throw Error('反馈步与验证末步不同，请明确指定验证末步，或导出止于反馈步的片段');
  if (header.contract.assertions[options.assertion] !== 'target') throw Error('请输入已声明的候选目标断言');
  if (options.mode !== 'repair' && options.mode !== 'regression') throw Error('验证模式无效');
  if (!Number.isSafeInteger(options.preserveThrough) || options.preserveThrough < 0 || options.preserveThrough > through)
    throw Error('保持不变的步数超出源记录');
  return target?.feedbackId ?? options.feedbackId;
}

export async function candidateFeedback(read: ReadPage<PlaytestFeedback>, feedbackId: string) {
  const item = await uniqueItem(read, item => item.feedbackId === feedbackId);
  if (!item?.frameId) throw Error('反馈已改变或不在目标帧');
  return Object.freeze({ feedbackId, frameId: item.frameId, step: item.step,
    textSha256: await playtestDigest(new TextEncoder().encode(item.text)) });
}

export async function candidatePlan(header: PlaytestHeader, localTimeline: string, targetStep: number,
  frameId: string | undefined, sourceTimelineSha256: string, options: CandidateOptions,
  feedback?: Awaited<ReturnType<typeof candidateFeedback>>, archiveId?: string) {
  const feedbackId = candidateTarget(header, targetStep, options);
  const target = header.clip?.feedbackTarget;
  if (feedback?.feedbackId !== feedbackId || feedback && (feedback.step !== (target?.step ?? options.feedbackStep ?? targetStep)
    || target && feedback.frameId !== target.frameId || feedback.step === targetStep && feedback.frameId !== frameId))
    throw Error('反馈与核验帧不匹配');
  const checks = candidateChecks(options.mode, options.checks, targetStep);
  const plan = {
    schema: 'godotai.playtest.candidate-plan/1' as const,
    assertion: options.assertion, mode: options.mode, preserveThrough: options.preserveThrough,
    ...(checks && { checks }),
    targetStep, ...(frameId && {frameId}), ...(feedback && {feedback}),
    sourceTimeline: header.clip?.timeline ?? header.derivedFrom?.timeline ?? localTimeline,
    localTimeline, sourceTimelineSha256, ...(archiveId && {archiveId}),
    buildKey: header.buildKey, artifactId: header.artifactId, releaseId: header.releaseId,
    recordingRunId: header.recordingRun.runId,
  };
  const planSha256 = await playtestDigest(new TextEncoder().encode(playtestJSON(plan)));
  const signedPlan = Object.freeze({...plan, planSha256});
  try { playtestObservationJSON(signedPlan); }
  catch (cause) {
    if (!checks) throw cause;
    const detail = '验证计划超过 64 KiB，请缩短检查值或减少检查项。';
    throw Object.assign(Error('/checks ' + detail, { cause }), { path: '/checks', detail });
  }
  return signedPlan;
}

export type CandidatePlan = Awaited<ReturnType<typeof candidatePlan>>;
