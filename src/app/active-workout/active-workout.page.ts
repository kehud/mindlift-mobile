import { Component, computed, effect, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { AlertController } from '@ionic/angular';

import { LanguageDirectionService } from '../core/i18n/language-direction.service';
import type { WorkoutEngineRuntimeSnapshot } from '../core/workout-engine/models/workout-engine-runtime.models';
import type { WorkoutStep } from '../core/workout-engine/models/workout-timeline.models';
import { WorkoutEngineService } from '../core/workout-engine/workout-engine.service';
import { WorkoutHistoryService } from '../core/workout-history/workout-history.service';
import { WorkoutSession } from '../core/workout-session/workout-session.model';
import { WorkoutSessionService } from '../core/workout-session/workout-session.service';

interface ActiveCueContent {
  title: string;
  text: string;
}

@Component({
  selector: 'app-active-workout',
  templateUrl: 'active-workout.page.html',
  styleUrls: ['active-workout.page.scss'],
  standalone: false,
})
export class ActiveWorkoutPage {
  private readonly alertController = inject(AlertController);
  private readonly router = inject(Router);
  private readonly workoutEngine = inject(WorkoutEngineService);
  private readonly workoutHistory = inject(WorkoutHistoryService);
  private readonly workoutSessionService = inject(WorkoutSessionService);

  private readonly language = inject(LanguageDirectionService).language;
  readonly guidanceCue = this.workoutSessionService.guidanceCue;
  readonly skipLabel = computed(() => this.language() === 'he' ? 'דילוג לסיכום' : 'Skip to Summary');
  readonly completedLabel = computed(() => this.language() === 'he' ? 'האימון הסתיים' : 'Workout complete');

  private historyWrite: Promise<void> | null = null;
  private navigatingToSummary = false;
  private finishWorkoutPromise: Promise<void> | null = null;
  private readonly sessionState = signal<WorkoutSession | null>(null);

  readonly session = this.sessionState.asReadonly();
  readonly snapshot = this.workoutEngine.snapshot;
  readonly isLoading = signal(true);
  readonly hasSession = computed(() => this.session() !== null);
  readonly isPaused = computed(() => this.snapshot()?.status === 'paused');
  readonly isCompleted = computed(() => this.snapshot()?.status === 'completed');
  readonly progress = computed(() => {
    const session = this.session();
    const snapshot = this.snapshot();
    const totalSeconds = session?.timeline.totalDurationSeconds ?? 0;

    if (!snapshot || totalSeconds <= 0) {
      return 0;
    }

    return Math.min(Math.max(snapshot.elapsedSeconds / totalSeconds, 0), 1);
  });
  readonly progressPercent = computed(() => Math.round(this.progress() * 100));
  readonly remainingTime = computed(() => this.formatDuration(this.snapshot()?.remainingSeconds ?? 0));
  readonly elapsedTime = computed(() => this.formatDuration(this.snapshot()?.elapsedSeconds ?? 0));
  readonly activeStep = computed(() => this.getActiveStep(this.session(), this.snapshot()));
  readonly cueContent = computed<ActiveCueContent>(() => {
    const snapshot = this.snapshot();
    const guidance = this.guidanceCue();
    if (guidance) {
      return { title: this.completedLabel(), text: guidance.text };
    }
    const step = this.activeStep();
    const cue = snapshot?.currentCue;

    if (snapshot?.status === 'paused') {
      return {
        title: step?.title ?? 'Workout paused',
        text: 'Take a breath. Resume when you are ready.',
      };
    }

    if (cue) {
      return {
        title: step?.title ?? 'MindLift cue',
        text: cue.text,
      };
    }

    return {
      title: step?.title ?? 'Getting started',
      text: step?.instructions ?? 'Your next cue will appear here.',
    };
  });

  private readonly automaticCompletionEffect = effect(() => {
    const snapshot = this.snapshot();

    if (
      !this.isLoading()
      && snapshot?.status === 'completed'
      && snapshot.completionReason === 'timeline_completed'
    ) {
      // Apply completion even if this effect runs before the session audio effect.
      this.finalizeSession();
      if (!this.guidanceCue()) {
        void this.finishWorkout();
      }
    }
  });

  async ionViewWillEnter(): Promise<void> {
    this.navigatingToSummary = false;
    this.finishWorkoutPromise = null;
    this.historyWrite = null;
    this.isLoading.set(true);

    const session = await this.workoutSessionService.initializeFromSetup();

    this.sessionState.set(session);
    this.isLoading.set(false);

    if (!session) {
      await this.router.navigateByUrl('/workout-setup', { replaceUrl: true });
    }
  }

  skipGuidance(): void {
    this.workoutSessionService.skipGuidance();
  }

  togglePause(): void {
    if (this.isPaused()) {
      this.workoutEngine.resume();
      return;
    }

    this.workoutEngine.pause();
  }

  finishWorkout(): Promise<void> {
    if (this.finishWorkoutPromise) {
      return this.finishWorkoutPromise;
    }

    this.finishWorkoutPromise = this.completeAndNavigate().catch((error: unknown) => {
      this.finishWorkoutPromise = null;
      throw error;
    });

    return this.finishWorkoutPromise;
  }

  async canLeaveActiveWorkout(): Promise<boolean> {
    if (this.guidanceCue()) {
      this.skipGuidance();
      return false;
    }
    if (!this.shouldConfirmWorkoutExit()) {
      return true;
    }

    const alert = await this.alertController.create({
      header: 'End workout?',
      message: 'Your active workout is still running.',
      buttons: [
        {
          text: 'Stay',
          role: 'cancel',
        },
        {
          text: 'Discard',
          role: 'destructive',
          handler: () => {
            this.workoutSessionService.clearSession();
            this.sessionState.set(null);
          },
        },
      ],
    });

    await alert.present();

    const { role } = await alert.onDidDismiss();

    return role === 'destructive';
  }

  private finalizeSession(): void {
    if (!this.historyWrite) {
      const session = this.workoutSessionService.completeCurrentSession();
      this.sessionState.set(session);
      this.historyWrite = this.saveHistory(session);
    }
  }

  private async completeAndNavigate(): Promise<void> {
    this.finalizeSession();
    // Guidance can finish or be skipped even while an offline history write is pending.
    if (!this.session()?.timeline?.completion.guidance?.length || this.snapshot()?.completionReason !== 'timeline_completed') {
      await this.historyWrite;
    }
    await this.navigateToSummary();
  }

  private async saveHistory(session: WorkoutSession | null): Promise<void> {
    if (session?.status === 'completed' && !this.workoutSessionService.isHistorySaved()) {
      try {
        await this.workoutHistory.saveCompletedWorkout(session);
        this.workoutSessionService.markHistorySaved(session);
      } catch (error) {
        console.error('Unable to save workout history.', error);
      }
    }
  }

  private getActiveStep(
    session: WorkoutSession | null,
    snapshot: WorkoutEngineRuntimeSnapshot | null,
  ): WorkoutStep | null {
    if (!session || !snapshot?.activeStepId) {
      return null;
    }

    return session.timeline.steps.find((step) => step.id === snapshot.activeStepId) ?? null;
  }

  private formatDuration(value: number): string {
    const totalSeconds = Math.max(0, Math.floor(value));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;

    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
  }

  private async navigateToSummary(): Promise<void> {
    if (this.navigatingToSummary) {
      return;
    }

    this.navigatingToSummary = true;

    await this.router.navigateByUrl('/summary');
  }

  private shouldConfirmWorkoutExit(): boolean {
    if (this.navigatingToSummary || this.finishWorkoutPromise) {
      return false;
    }

    const status = this.snapshot()?.status;

    return this.session() !== null
      && (status === 'running' || status === 'paused' || status === 'boosting');
  }
}
