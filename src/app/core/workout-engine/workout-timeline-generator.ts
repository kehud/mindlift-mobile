import type { MindLiftLanguage } from '../i18n/language-direction.service';
import { WORKOUT_TYPE_OPTIONS } from '../workout-setup/workout-setup-options';
import type {
  CoachingTone,
  WorkoutDuration,
  WorkoutType,
} from '../workout-setup/workout-setup-options';
import type {
  WorkoutCueTemplate,
  WorkoutCueTemplateSlot,
} from './models/workout-cue-template.models';
import type {
  WorkoutAudio,
  WorkoutCue,
  WorkoutCueCategory,
  WorkoutStep,
  WorkoutStepType,
  WorkoutTimeline,
  WorkoutTimelineId,
} from './models/workout-timeline.models';
import {
  WORKOUT_CUE_INTERVAL_SECONDS_BY_LEVEL,
  WORKOUT_FIRST_MAIN_CUE_OFFSET_SECONDS,
  WORKOUT_MAIN_CUE_DURATION_RULES,
  WORKOUT_MAIN_CUE_PATTERN,
  WORKOUT_MIDPOINT_MIN_SECONDS,
  WORKOUT_MINIMUM_CUE_GAP_SECONDS,
  WORKOUT_WARMUP_CUES,
  WORKOUT_WARMUP_DURATION_RATIO,
} from './workout-timeline-generation.constants';
import type { WorkoutCueIntervalLevel } from './workout-timeline-generation.constants';
import { FALLBACK_CUE_TEMPLATES } from './workout-timeline-fallbacks';

export interface WorkoutTimelineGenerationInput {
  timelineId?: WorkoutTimelineId;
  workoutType: WorkoutType;
  durationMinutes: WorkoutDuration;
  plannedDurationSeconds: number;
  coachingTone: CoachingTone;
  language: MindLiftLanguage;
  mainGoal: string;
  title?: string;
  cueIntervalLevel?: WorkoutCueIntervalLevel;
  createdAt?: Date;
}

interface CuePlan {
  role: 'guidance' | 'opening' | 'warmup' | 'main' | 'midpoint' | 'closing';
  stepId: string;
  stepType: WorkoutStepType;
  slot: WorkoutCueTemplateSlot;
  category: WorkoutCueCategory;
  offsetSeconds: number;
  order: number;
}

interface GeneratedCue {
  cue: WorkoutCue;
  audio?: WorkoutAudio;
}

const DEFAULT_CUE_INTERVAL_LEVEL: WorkoutCueIntervalLevel = 'medium';
const TEMPLATE_VARIABLE_PATTERN = /\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}/g;

export function generateWorkoutTimeline(
  input: Readonly<WorkoutTimelineGenerationInput>,
  templates: readonly WorkoutCueTemplate[],
): WorkoutTimeline {
  const plannedDurationSeconds = normalizeDurationSeconds(input.plannedDurationSeconds);
  const cueIntervalSeconds = WORKOUT_CUE_INTERVAL_SECONDS_BY_LEVEL[
    input.cueIntervalLevel ?? DEFAULT_CUE_INTERVAL_LEVEL
  ];
  const warmupDurationSeconds = Math.floor(plannedDurationSeconds * WORKOUT_WARMUP_DURATION_RATIO);
  const timelineId = input.timelineId ?? createStableId('timeline', [
    input.workoutType,
    input.durationMinutes,
    plannedDurationSeconds,
    input.coachingTone,
    input.language,
    input.mainGoal,
    input.title ?? '',
  ]);
  const title = input.title ?? `${getWorkoutTypeLabel(input.workoutType)} Workout`;
  const stepIds = {
    opening: createStableId('step', [timelineId, 'opening', 0]),
    workout: createStableId('step', [timelineId, 'workout', 1]),
  };
  const templatePools = new Map<string, TemplatePool>();
  const hasTemplate = (criteria: CueCriteria) => getMatchingTemplates(templates, criteria, input).length > 0;
  const warmup = WORKOUT_WARMUP_CUES.filter(({ minSeconds, slot, category }) =>
    plannedDurationSeconds >= minSeconds
    && (slot === 'intro' || hasTemplate({ stepType: 'warmup', slot, category })),
  );
  // Share silence between recordings and leave one equal pause before work.
  const playbackSeconds = warmup.reduce((sum, cue) => sum + cue.duration, 0);
  const pause = Math.max(0, warmupDurationSeconds - playbackSeconds) / warmup.length;
  let nextStart = 0;
  const warmupCues = warmup.map(({ slot, category, duration }, order) => {
    const offsetSeconds = Math.floor(nextStart);
    nextStart += duration + pause;
    return buildCue({
      role: order === 0 ? 'opening' : 'warmup',
      stepId: stepIds.opening,
      stepType: 'warmup',
      slot, category, offsetSeconds, order,
    }, input, timelineId, templates, templatePools);
  });

  const regular: CueCriteria = { stepType: 'work', slot: 'encouragement', category: 'motivation' };
  const midpoint: CueCriteria = { stepType: 'work', slot: 'boost', category: 'motivation' };
  const useRegular = hasTemplate(regular);
  const includeMidpoint = plannedDurationSeconds >= WORKOUT_MIDPOINT_MIN_SECONDS && hasTemplate(midpoint);
  const halfway = Math.floor(plannedDurationSeconds / 2);
  const offsets = getMainCueOffsets(plannedDurationSeconds, cueIntervalSeconds, warmupDurationSeconds);
  const plans: CuePlan[] = [];
  offsets.forEach((offsetSeconds, index) => {
    if (includeMidpoint && Math.abs(offsetSeconds - halfway) < WORKOUT_MINIMUM_CUE_GAP_SECONDS) {
      return;
    }
    plans.push({
      role: 'main',
      stepId: stepIds.workout,
      stepType: 'work',
      slot: useRegular ? regular.slot : 'step-instruction',
      category: useRegular ? regular.category : WORKOUT_MAIN_CUE_PATTERN[index % WORKOUT_MAIN_CUE_PATTERN.length],
      offsetSeconds,
      order: index + 1,
    });
  });
  if (includeMidpoint) {
    plans.push({
      ...midpoint, role: 'midpoint', stepId: stepIds.workout, offsetSeconds: halfway, order: 0,
    });
    plans.sort((a, b) => a.offsetSeconds - b.offsetSeconds);
  }
  const mainCues = plans.map(plan => buildCue(plan, input, timelineId, templates, templatePools));
  const closingCue = buildCue({
    role: 'closing',
    stepId: stepIds.workout,
    stepType: 'work',
    slot: 'completion',
    category: 'reflection',
    offsetSeconds: plannedDurationSeconds,
    order: offsets.length + 1,
  }, input, timelineId, templates, templatePools);
  const guidanceSlots = ['transition', 'step-instruction', 'completion'] as const;
  const recordings = templates.filter(template => template.audio?.sourceUrl && template.channel === 'spoken');
  const guidance: { cue: WorkoutCue; audio: WorkoutAudio }[] = [];
  guidanceSlots.forEach((slot: WorkoutCueTemplateSlot, order: number) => {
    const { cue, audio } = buildCue({
      role: 'guidance', stepId: stepIds.workout, stepType: 'cooldown', slot,
      category: 'reflection', offsetSeconds: plannedDurationSeconds, order,
    }, input, timelineId, recordings, templatePools);
    if (audio) {
      guidance.push({ cue, audio });
    }
  });
  const cueResults = [...warmupCues, ...mainCues, closingCue];
  const workoutDurationSeconds = plannedDurationSeconds - warmupDurationSeconds;

  return {
    id: timelineId,
    version: 1,
    source: 'generated',
    workoutType: input.workoutType,
    durationMinutes: input.durationMinutes,
    coachingTone: input.coachingTone,
    language: input.language,
    title,
    mainGoal: input.mainGoal,
    totalDurationSeconds: plannedDurationSeconds,
    steps: [
      createStep(
        stepIds.opening,
        'warmup',
        'Warm-up',
        'Prepare for the workout.',
        0,
        warmupDurationSeconds,
        warmupCues,
      ),
      createStep(
        stepIds.workout,
        'work',
        'Workout',
        `Work toward ${input.mainGoal}.`,
        warmupDurationSeconds,
        workoutDurationSeconds,
        [...mainCues, closingCue],
      ),
    ],
    cues: cueResults.map((result) => result.cue),
    audio: getCueAudio(cueResults),
    boosts: [],
    completion: {
      ...(guidance.length ? { guidance } : {}),
      id: createStableId('completion', [timelineId, plannedDurationSeconds]),
      status: 'completed',
      title: 'Workout complete',
      summary: `Finished ${title} for ${input.mainGoal}.`,
      cueIds: [closingCue.cue.id],
      audioIds: getCueAudioIds([closingCue]),
    },
    createdAt: new Date(input.createdAt?.getTime() ?? 0),
  };
}

function createStep(
  id: string,
  type: WorkoutStepType,
  title: string,
  instructions: string,
  startOffsetSeconds: number,
  durationSeconds: number,
  cueResults: readonly GeneratedCue[],
): WorkoutStep {
  return {
    id,
    type,
    title,
    instructions,
    startOffsetSeconds,
    durationSeconds,
    cueIds: cueResults.map((result) => result.cue.id),
    audioIds: getCueAudioIds(cueResults),
    completion: {
      type: 'duration',
      targetSeconds: durationSeconds,
    },
  };
}

function buildCue(
  plan: CuePlan,
  input: Readonly<WorkoutTimelineGenerationInput>,
  timelineId: WorkoutTimelineId,
  templates: readonly WorkoutCueTemplate[],
  templatePools: Map<string, TemplatePool>,
): GeneratedCue {
  const template = selectTemplate(plan, input, templates, templatePools);
  const cueId = createStableId('cue', [
    timelineId,
    plan.role,
    plan.order,
    plan.category,
    plan.offsetSeconds,
    template?.id,
  ]);
  const text = template ? renderTemplateText(template, input, plan.category) : input.mainGoal;
  const audio = template?.audio?.sourceUrl
    ? {
      id: createStableId('audio', [timelineId, cueId, template.id]),
      role: template.audio.role,
      ...(template.audio.voiceKey !== undefined ? { voiceKey: template.audio.voiceKey } : {}),
      sourceUrl: template.audio.sourceUrl,
      transcript: text,
      cueId,
    }
    : undefined;

  return {
    cue: {
      id: cueId,
      stepId: plan.stepId,
      templateId: template?.id,
      category: plan.category,
      channel: template?.channel ?? 'visual',
      timing: template?.timing ?? 'during-step',
      priority: template?.priority ?? 'normal',
      text,
      offsetSeconds: plan.offsetSeconds,
      audioId: audio?.id,
    },
    audio,
  };
}

interface TemplatePool {
  items: WorkoutCueTemplate[];
  next: number;
}

function selectTemplate(
  plan: CuePlan,
  input: Readonly<WorkoutTimelineGenerationInput>,
  templates: readonly WorkoutCueTemplate[],
  templatePools: Map<string, TemplatePool>,
): WorkoutCueTemplate | undefined {
  const key = getTemplateSelectionKey(plan, input);
  let pool = templatePools.get(key);
  if (!pool) {
    const matches = getMatchingTemplates(templates, plan, input);
    const eligible = matches.length ? matches : getMatchingTemplates(FALLBACK_CUE_TEMPLATES, plan, input);
    if (!eligible.length) {
      return undefined;
    }
    pool = { items: [...eligible], next: 0 };
    templatePools.set(key, pool);
  }

  const { items, next } = pool;
  if (next === 0 || next === items.length) {
    const previous = items[next - 1];
    for (let index = items.length - 1; index > 0; index--) {
      const other = Math.floor(Math.random() * (index + 1));
      [items[index], items[other]] = [items[other], items[index]];
    }
    if (items.length > 1 && items[0].id === previous?.id) {
      const other = 1 + Math.floor(Math.random() * (items.length - 1));
      [items[0], items[other]] = [items[other], items[0]];
    }
    pool.next = 0;
  }
  return items[pool.next++];
}

type CueCriteria = Pick<CuePlan, 'stepType' | 'slot' | 'category'>;

function getMatchingTemplates(
  templates: readonly WorkoutCueTemplate[],
  plan: CueCriteria,
  input: Readonly<WorkoutTimelineGenerationInput>,
): readonly WorkoutCueTemplate[] {
  return templates
    .filter((template) => (
      template.enabled
      && template.slot === plan.slot
      && template.category === plan.category
      && template.workoutTypes.includes(input.workoutType)
      && template.coachingTones.includes(input.coachingTone)
      && template.languages.includes(input.language)
      && template.stepTypes.includes(plan.stepType)
    ))
    .slice()
    .sort((first, second) => first.id.localeCompare(second.id));
}

function getTemplateSelectionKey(
  plan: CuePlan,
  input: Readonly<WorkoutTimelineGenerationInput>,
): string {
  return [
    plan.slot,
    plan.stepType,
    plan.category,
    input.workoutType,
    input.coachingTone,
    input.language,
  ].join('|');
}

function getMainCueOffsets(
  plannedDurationSeconds: number,
  cueIntervalSeconds: number,
  warmupDurationSeconds: number,
): readonly number[] {
  const cueLimit = getMainCueLimit(plannedDurationSeconds);

  if (cueLimit === 0) {
    return [];
  }

  const intervalSeconds = Math.max(cueIntervalSeconds, WORKOUT_MINIMUM_CUE_GAP_SECONDS);
  const latestOffsetSeconds = plannedDurationSeconds - WORKOUT_MINIMUM_CUE_GAP_SECONDS;
  const offsets: number[] = [];

  for (
    let offsetSeconds = Math.max(WORKOUT_FIRST_MAIN_CUE_OFFSET_SECONDS, warmupDurationSeconds);
    offsetSeconds <= latestOffsetSeconds;
    offsetSeconds += intervalSeconds
  ) {
    offsets.push(offsetSeconds);
  }

  return cueLimit === null ? offsets : offsets.slice(0, cueLimit);
}

function getMainCueLimit(plannedDurationSeconds: number): number | null {
  const durationMinutes = Math.ceil(plannedDurationSeconds / 60);
  const rule = WORKOUT_MAIN_CUE_DURATION_RULES.find((durationRule) => (
    durationMinutes >= durationRule.minDurationMinutes
    && (durationRule.maxDurationMinutes === null || durationMinutes <= durationRule.maxDurationMinutes)
  ));

  if (!rule || rule.mode === 'none') {
    return 0;
  }

  if (rule.mode === 'fixed-count') {
    return rule.mainCueCount;
  }

  if (rule.mode === 'max-count') {
    return rule.maxMainCueCount;
  }

  return null;
}

function renderTemplateText(
  template: WorkoutCueTemplate,
  input: Readonly<WorkoutTimelineGenerationInput>,
  category: WorkoutCueCategory,
): string {
  const values: Record<string, string> = {
    category,
    coachingTone: input.coachingTone,
    durationMinutes: String(input.durationMinutes),
    language: input.language,
    mainGoal: input.mainGoal,
    plannedDurationSeconds: String(normalizeDurationSeconds(input.plannedDurationSeconds)),
    workoutType: input.workoutType,
  };

  return template.text.replace(TEMPLATE_VARIABLE_PATTERN, (_match, variableName: string) => {
    const templateVariable = template.variables.find((variable) => variable.name === variableName);

    return values[variableName] ?? templateVariable?.fallbackText ?? '';
  });
}

function getWorkoutTypeLabel(workoutType: WorkoutType): string {
  return WORKOUT_TYPE_OPTIONS.find((option) => option.value === workoutType)?.label ?? workoutType;
}

function getCueAudio(cueResults: readonly GeneratedCue[]): readonly WorkoutAudio[] {
  return cueResults
    .map((result) => result.audio)
    .filter((audio): audio is WorkoutAudio => audio !== undefined);
}

function getCueAudioIds(cueResults: readonly GeneratedCue[]): readonly string[] {
  return getCueAudio(cueResults).map((audio) => audio.id);
}

function normalizeDurationSeconds(durationSeconds: number): number {
  return Math.max(0, Math.floor(durationSeconds));
}

function createStableId(prefix: string, parts: readonly unknown[]): string {
  return `${prefix}-${stableNumber(parts.join('|')).toString(36)}`;
}

function stableNumber(value: string): number {
  let hash = 2166136261;

  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }

  return hash >>> 0;
}
