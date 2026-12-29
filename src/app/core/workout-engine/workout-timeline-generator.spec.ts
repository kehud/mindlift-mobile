import { WORKOUT_TYPE_OPTIONS } from '../workout-setup/workout-setup-options';
import { WorkoutContentService } from './workout-content.service';
import type { WorkoutCueTemplate } from './models/workout-cue-template.models';
import type {
  WorkoutCue,
  WorkoutCueCategory,
  WorkoutTimeline,
} from './models/workout-timeline.models';
import {
  WORKOUT_CUE_INTERVAL_SECONDS_BY_LEVEL,
  WORKOUT_FIRST_MAIN_CUE_OFFSET_SECONDS,
  WORKOUT_MAIN_CUE_PATTERN,
  WORKOUT_MINIMUM_CUE_GAP_SECONDS,
} from './workout-timeline-generation.constants';
import {
  generateWorkoutTimeline,
} from './workout-timeline-generator';
import type { WorkoutTimelineGenerationInput } from './workout-timeline-generator';

describe('generateWorkoutTimeline', () => {
  for (const { value: workoutType } of WORKOUT_TYPE_OPTIONS) {
    it(`uses the local Hebrew calm opening recording for ${workoutType}`, () => {
      const templates = new WorkoutContentService().getCueTemplates();
      const input = createInput({ workoutType, language: 'he', coachingTone: 'calm' });
      const timeline = generateWorkoutTimeline(input, templates);
      const opening = getOpeningCue(timeline);
      const audio = timeline.audio[0];
      const fallbackTimeline = generateWorkoutTimeline(input, []);

      expect(opening.templateId).toMatch(/^female_relaxed_warmup_opening_/);
      expect(opening.text.length).toBeGreaterThan(0);
      expect(opening.channel).toBe('spoken');
      expect(opening.timing).toBe('before-step');
      expect(opening.offsetSeconds).toBe(0);
      expect(timeline.steps[0].type).toBe('warmup');
      expect(timeline.audio.length).toBe(4);
      expect(opening.audioId).toBeDefined();
      expect(audio).toEqual({
        id: opening.audioId!,
        role: 'voice',
        voiceKey: 'female',
        sourceUrl: `assets/audio/female/relaxed/warmup/opening/${opening.templateId}.m4a`,
        transcript: opening.text,
        cueId: opening.id,
      });
      expect(timeline.steps[0].audioIds).toEqual(timeline.audio.slice(0, 2).map(item => item.id));
      expect(getClosingCue(timeline)).toEqual(getClosingCue(fallbackTimeline));
      expect(timeline.completion.id).toBe(fallbackTimeline.completion.id);
      const guidance = timeline.completion.guidance ?? [];
      expect(guidance.length).toBe(3);
      ['closure', 'gratitude', 'movingon'].forEach((group, index) => {
        const { cue, audio } = guidance[index];
        expect(cue.templateId).toContain('cooldown_' + group);
        expect(cue.audioId).toBe(audio.id);
        expect(audio.sourceUrl).toContain('/cooldown/');
        expect(timeline.cues).not.toContain(cue);
      });
    });
  }

  for (const [seconds, offsets] of [
    [599, [0]], [600, [0, 29]], [899, [0, 43]], [900, [0, 29, 60]],
  ] as const) {
    it(`fits warmup recordings and gates the midpoint at ${seconds}s`, () => {
      const timeline = generateWorkoutTimeline(
        createInput({ language: 'he', coachingTone: 'calm', plannedDurationSeconds: seconds }),
        new WorkoutContentService().getCueTemplates(),
      );
      const warmup = timeline.cues.filter(cue => cue.stepId === timeline.steps[0].id);
      expect(warmup.map(cue => cue.offsetSeconds)).toEqual([...offsets]);
      const groups = ['opening', 'scanning', 'motivation'];
      const durations = [18, 20, 18];
      warmup.forEach((cue, index) => {
        expect(cue.templateId).toContain('warmup_' + groups[index]);
        const end = warmup[index + 1]?.offsetSeconds ?? timeline.steps[0].durationSeconds;
        expect(cue.offsetSeconds + durations[index]).toBeLessThanOrEqual(end);
      });
      const mid = getMainCues(timeline).filter(cue => cue.templateId?.includes('mid-workout'));
      expect(mid.map(cue => cue.offsetSeconds)).toEqual(seconds >= 600 ? [Math.floor(seconds / 2)] : []);
    });
  }

  it('replaces a nearby regular cue without shifting later regular cues', () => {
    const timeline = generateWorkoutTimeline(
      createInput({ language: 'he', coachingTone: 'calm', plannedDurationSeconds: 1500 }),
      new WorkoutContentService().getCueTemplates(),
    );
    const main = getMainCues(timeline);
    expect(main.map(cue => cue.offsetSeconds)).toEqual([150, 450, 750, 1050, 1350]);
    expect(main[2].templateId).toContain('mid-workout');
    const regular = main.filter(cue => cue.templateId?.startsWith('female_relaxed_workout_'));
    expect(regular.length).toBe(4);
    expect(new Set(regular.slice(0, 3).map(cue => cue.templateId)).size).toBe(3);
    expect(regular[3].templateId).not.toBe(regular[2].templateId);
  });

  it('drops the regular cue at 420s when halfway is 450s', () => {
    const timeline = generateWorkoutTimeline(
      createInput({ language: 'he', coachingTone: 'calm', plannedDurationSeconds: 900 }),
      new WorkoutContentService().getCueTemplates(),
    );
    expect(getMainCues(timeline).map(cue => cue.offsetSeconds)).toEqual([120, 450, 720]);
  });

  it('keeps the regular count when halfway is outside the minimum gap', () => {
    const timeline = generateWorkoutTimeline(
      createInput({ language: 'he', coachingTone: 'calm', plannedDurationSeconds: 1200 }),
      new WorkoutContentService().getCueTemplates(),
    );
    expect(getMainCues(timeline).map(cue => cue.offsetSeconds)).toEqual([120, 420, 600, 720]);
  });

  it('uses the goal without audio when even the fallback pool is empty', () => {
    const input = createInput({ language: 'unknown' as WorkoutTimelineGenerationInput['language'] });
    const timeline = generateWorkoutTimeline(input, []);
    expect(timeline.audio).toEqual([]);
    expect(timeline.cues.every(cue => cue.channel === 'visual' && cue.text === input.mainGoal)).toBeTrue();
  });

  it('omits unavailable guidance recordings without changing the timed workout', () => {
    const templates = new WorkoutContentService().getCueTemplates().map(template =>
      template.id.includes('gratitude') ? { ...template, audio: undefined } : template,
    );
    const input = createInput({ language: 'he', coachingTone: 'calm' });
    const timeline = generateWorkoutTimeline(input, templates);
    expect(timeline.completion.guidance?.map(item => item.cue.templateId)).toEqual([
      jasmine.stringMatching(/cooldown_closure/), jasmine.stringMatching(/cooldown_movingon/),
    ]);
    expect(timeline.totalDurationSeconds).toBe(600);
    expect(getClosingCue(timeline).offsetSeconds).toBe(600);
  });

  it('skips unavailable optional groups and retains regular fallback cues', () => {
    const input = createInput({ language: 'he', coachingTone: 'calm', plannedDurationSeconds: 900 });
    const templates = new WorkoutContentService().getCueTemplates().map(template => ({
      ...template, workoutTypes: ['legs'] as const,
    }));
    expect(generateWorkoutTimeline(input, templates)).toEqual(generateWorkoutTimeline(input, []));
  });

  for (const selection of [
    { language: 'en', coachingTone: 'calm' },
    { language: 'he', coachingTone: 'high-energy' },
  ] as const) {
    it(`preserves fallback behavior for ${selection.language} + ${selection.coachingTone}`, () => {
      const input = createInput(selection);
      const timeline = generateWorkoutTimeline(input, new WorkoutContentService().getCueTemplates());

      expect(timeline).toEqual(generateWorkoutTimeline(input, []));
      expect(timeline.audio).toEqual([]);
      expect(timeline.cues.every((cue) => cue.audioId === undefined)).toBeTrue();
    });
  }

  for (const [plannedDurationSeconds, warmupSeconds] of [
    [600, 60], [1200, 120], [1800, 180], [2700, 270], [607.9, 60], [30, 3], [0, 0],
  ]) {
    it(`splits ${plannedDurationSeconds} seconds into warm-up and workout without cooldown`, () => {
      const timeline = generateWorkoutTimeline(createInput({ plannedDurationSeconds }), []);
      const duration = Math.floor(plannedDurationSeconds);
      expect(timeline.steps.map((step) => ({
        type: step.type, title: step.title, start: step.startOffsetSeconds, duration: step.durationSeconds,
      }))).toEqual([
        { type: 'warmup', title: 'Warm-up', start: 0, duration: warmupSeconds },
        { type: 'work', title: 'Workout', start: warmupSeconds, duration: duration - warmupSeconds },
      ]);
      expect(timeline.totalDurationSeconds).toBe(duration);
      expect(getClosingCue(timeline).offsetSeconds).toBe(duration);
      expect(getClosingCue(timeline).stepId).toBe(timeline.steps[1].id);
      expect(getClosingCue(timeline).templateId).toBe('fallback-completion-reflection');
      expect(getMainCues(timeline).every((cue) => cue.offsetSeconds >= warmupSeconds)).toBeTrue();
    });
  }

  it('places the opening cue at 0', () => {
    const timeline = generateWorkoutTimeline(createInput(), createTemplates());

    expect(getOpeningCue(timeline).offsetSeconds).toBe(0);
  });

  it('places the completion cue at the planned end even for short workouts', () => {
    const timeline = generateWorkoutTimeline(
      createInput({ plannedDurationSeconds: 30 }),
      createTemplates(),
    );

    expect(getClosingCue(timeline).offsetSeconds).toBe(30);
  });

  it('produces no main cues for workouts up to 5 minutes', () => {
    const timeline = generateWorkoutTimeline(
      createInput({ plannedDurationSeconds: 5 * 60 }),
      createTemplates(),
    );

    expect(getMainCues(timeline)).toEqual([]);
  });

  it('produces exactly 1 main cue for 6-10 minute workouts', () => {
    const timeline = generateWorkoutTimeline(
      createInput({ plannedDurationSeconds: 10 * 60 }),
      createTemplates(),
    );

    expect(getMainCues(timeline).length).toBe(1);
  });

  it('produces no more than 3 main cues for 11-20 minute workouts', () => {
    const timeline = generateWorkoutTimeline(
      createInput({ durationMinutes: 20, plannedDurationSeconds: 20 * 60 }),
      createTemplates(),
    );
    const mainCues = getMainCues(timeline);

    expect(mainCues.length).toBe(3);
    expect(mainCues.length).toBeLessThanOrEqual(3);
  });

  it('uses frequency-based spacing above 20 minutes', () => {
    const timeline = generateWorkoutTimeline(
      createInput({ durationMinutes: 30, plannedDurationSeconds: 30 * 60 }),
      createTemplates(),
    );
    const mainCueOffsets = getMainCues(timeline).map((cue) => cue.offsetSeconds);

    expect(mainCueOffsets.length).toBeGreaterThan(3);

    for (let index = 1; index < mainCueOffsets.length; index += 1) {
      expect(mainCueOffsets[index] - mainCueOffsets[index - 1])
        .toBe(WORKOUT_CUE_INTERVAL_SECONDS_BY_LEVEL.medium);
    }
  });

  it('does not start main cues before the first-main-cue offset', () => {
    const timeline = generateWorkoutTimeline(
      createInput({ durationMinutes: 30, plannedDurationSeconds: 30 * 60 }),
      createTemplates(),
    );

    expect(getMainCues(timeline).every(
      (cue) => cue.offsetSeconds >= WORKOUT_FIRST_MAIN_CUE_OFFSET_SECONDS,
    )).toBeTrue();
  });

  it('respects the minimum cue gap', () => {
    const timeline = generateWorkoutTimeline(
      createInput({ durationMinutes: 30, plannedDurationSeconds: 30 * 60 }),
      createTemplates(),
    );
    const cueOffsets = timeline.cues.map((cue) => cue.offsetSeconds);

    for (let index = 1; index < cueOffsets.length; index += 1) {
      expect(cueOffsets[index] - cueOffsets[index - 1])
        .toBeGreaterThanOrEqual(WORKOUT_MINIMUM_CUE_GAP_SECONDS);
    }
  });

  it('follows the approved main cue category pattern', () => {
    const timeline = generateWorkoutTimeline(
      createInput({ durationMinutes: 30, plannedDurationSeconds: 30 * 60 }),
      createTemplates(),
    );
    const categories = getMainCues(timeline).map((cue) => cue.category);
    const expectedCategories = categories.map((_, index) => (
      WORKOUT_MAIN_CUE_PATTERN[index % WORKOUT_MAIN_CUE_PATTERN.length]
    ));

    expect(categories).toEqual(expectedCategories);
  });

  it('ignores disabled templates', () => {
    const timeline = generateWorkoutTimeline(
      createInput({ plannedDurationSeconds: 10 * 60 }),
      [
        createOpeningTemplate(),
        createMainTemplate('focus', 'disabled-main-focus', { enabled: false }),
        createClosingTemplate(),
      ],
    );

    expect(getMainCues(timeline)[0].templateId).toBe('fallback-main-focus');
  });

  it('filters templates by workout type and coaching tone', () => {
    const timeline = generateWorkoutTimeline(
      createInput({ plannedDurationSeconds: 10 * 60 }),
      [
        createOpeningTemplate(),
        createMainTemplate('focus', 'wrong-workout-type', { workoutTypes: ['legs'] }),
        createMainTemplate('focus', 'wrong-coaching-tone', { coachingTones: ['calm'] }),
        createMainTemplate('focus', 'matching-focus-template'),
        createClosingTemplate(),
      ],
    );

    expect(getMainCues(timeline)[0].templateId).toBe('matching-focus-template');
  });

  it('uses fallback templates when no caller template matches', () => {
    const timeline = generateWorkoutTimeline(
      createInput({ plannedDurationSeconds: 10 * 60 }),
      [],
    );

    expect(timeline.cues.every((cue) => cue.templateId?.startsWith('fallback-'))).toBeTrue();
  });

  it('shuffles each new workout independently while keeping IDs stable for identical selections', () => {
    const random = spyOn(Math, 'random').and.returnValue(0);
    const input = createInput({ timelineId: undefined });
    const templates = [createOpeningTemplate(), { ...createOpeningTemplate(), id: 'second-opening' }];
    const first = generateWorkoutTimeline(input, templates);
    random.and.returnValue(0.99);
    const second = generateWorkoutTimeline(input, templates);

    expect(getOpeningCue(first).templateId).not.toBe(getOpeningCue(second).templateId);
    expect(first.id).toBe(second.id);
    expect(first.steps.map(step => step.id)).toEqual(second.steps.map(step => step.id));
    expect(first.completion).toEqual(second.completion);
    expect(generateWorkoutTimeline(input, templates)).toEqual(second);
  });

  it('reshuffles exhausted groups and prevents a repeat across the boundary', () => {
    // Keep A,B,C, then shuffle to C,B,A and swap the repeated C with B.
    spyOn(Math, 'random').and.returnValues(0.99, 0.99, 0, 0.99, 0);
    const templates = ['a', 'b', 'c'].map(id => createMainTemplate('motivation', id, {
      slot: 'encouragement',
    }));
    const timeline = generateWorkoutTimeline(createInput({ plannedDurationSeconds: 1800 }), templates);

    expect(getMainCues(timeline).map(cue => cue.templateId)).toEqual(['a', 'b', 'c', 'b', 'c', 'a']);
    expect(templates.map(template => template.id)).toEqual(['a', 'b', 'c']);
  });

  it('produces the same timeline for single-template groups', () => {
    const input = createInput({ durationMinutes: 30, plannedDurationSeconds: 30 * 60 });
    const templates = createTemplates();

    expect(generateWorkoutTimeline(input, templates))
      .toEqual(generateWorkoutTimeline(input, templates));
  });

  it('does not mutate input or templates', () => {
    const input = createInput({ durationMinutes: 30, plannedDurationSeconds: 30 * 60 });
    const templates = createTemplates();
    const inputBefore = JSON.stringify(input);
    const templatesBefore = JSON.stringify(templates);

    generateWorkoutTimeline(input, templates);

    expect(JSON.stringify(input)).toBe(inputBefore);
    expect(JSON.stringify(templates)).toBe(templatesBefore);
  });

  it('reuses templates only after the matching pool is exhausted', () => {
    const timeline = generateWorkoutTimeline(
      createInput({ timelineId: 'template-reuse', durationMinutes: 30, plannedDurationSeconds: 30 * 60 }),
      [
        createOpeningTemplate(),
        createMainTemplate('focus', 'main-focus-a'),
        createMainTemplate('focus', 'main-focus-b'),
        createMainTemplate('mental'),
        createMainTemplate('motivation'),
        createMainTemplate('reflection'),
        createClosingTemplate(),
      ],
    );
    const focusTemplateIds = getMainCues(timeline)
      .filter((cue) => cue.category === 'focus')
      .map((cue) => cue.templateId);

    expect(focusTemplateIds.length).toBeGreaterThanOrEqual(3);
    expect(focusTemplateIds[0]).not.toBe(focusTemplateIds[1]);
    expect(focusTemplateIds[2]).toBe(focusTemplateIds[0]);
  });
});

function createInput(
  overrides: Partial<WorkoutTimelineGenerationInput> = {},
): WorkoutTimelineGenerationInput {
  return {
    timelineId: 'test-timeline',
    workoutType: 'full-body',
    durationMinutes: 10,
    plannedDurationSeconds: 10 * 60,
    coachingTone: 'high-energy',
    language: 'en',
    mainGoal: 'stay focused',
    title: 'Test Workout',
    cueIntervalLevel: 'medium',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function createTemplates(): readonly WorkoutCueTemplate[] {
  return [
    createOpeningTemplate(),
    createMainTemplate('focus'),
    createMainTemplate('mental'),
    createMainTemplate('motivation'),
    createMainTemplate('reflection'),
    createClosingTemplate(),
  ];
}

function createOpeningTemplate(): WorkoutCueTemplate {
  return createTemplate({
    id: 'opening-template',
    slot: 'intro',
    stepTypes: ['warmup'],
    category: 'focus',
    timing: 'before-step',
    priority: 'high',
  });
}

function createClosingTemplate(): WorkoutCueTemplate {
  return createTemplate({
    id: 'closing-template',
    slot: 'completion',
    stepTypes: ['work'],
    category: 'reflection',
    timing: 'before-step',
    priority: 'high',
  });
}

function createMainTemplate(
  category: WorkoutCueCategory,
  id = `main-${category}-template`,
  overrides: Partial<WorkoutCueTemplate> = {},
): WorkoutCueTemplate {
  return createTemplate({
    id,
    slot: 'step-instruction',
    stepTypes: ['work'],
    category,
    ...overrides,
  });
}

function createTemplate(
  overrides: Partial<WorkoutCueTemplate> & Pick<
    WorkoutCueTemplate,
    'category' | 'id' | 'slot' | 'stepTypes'
  >,
): WorkoutCueTemplate {
  return {
    enabled: true,
    workoutTypes: ['full-body'],
    coachingTones: ['high-energy'],
    languages: ['en'],
    channel: 'visual',
    timing: 'during-step',
    priority: 'normal',
    text: `Cue from ${overrides.id}`,
    variables: [],
    ...overrides,
  };
}

function getOpeningCue(timeline: WorkoutTimeline): WorkoutCue {
  return getCueById(timeline, timeline.steps[0].cueIds[0]);
}

function getMainCues(timeline: WorkoutTimeline): readonly WorkoutCue[] {
  return timeline.steps[1].cueIds
    .filter((cueId) => !timeline.completion.cueIds.includes(cueId))
    .map((cueId) => getCueById(timeline, cueId));
}

function getClosingCue(timeline: WorkoutTimeline): WorkoutCue {
  return getCueById(timeline, timeline.completion.cueIds[0]);
}

function getCueById(timeline: WorkoutTimeline, cueId: string): WorkoutCue {
  const cue = timeline.cues.find((candidate) => candidate.id === cueId);

  expect(cue).toBeDefined();

  return cue as WorkoutCue;
}
